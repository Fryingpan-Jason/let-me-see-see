// Layer 3：跟官方原生 codex.exe 讲 app-server --stdio（JSONL，不带 "jsonrpc":"2.0"），关前先退订防漏内存。
// 允许导入：./adapter.js、../shared/*、../infra/job-object.js、../infra/win-process.js、node:fs、node:path、node:os。
//
// 实测（S7，codex-cli 0.174.0）：
// - C6：经 job-guard 直接拉起原生 codex.exe（不带 codex.js 注入的 CODEX_MANAGED_* 变量）全链路正常。
// - C2：配置里没有 [mcp_servers.lmss]（或旧 [mcp_servers.agenthub]）时传 -c mcp_servers.<name>.enabled=false，codex 报
//   “invalid transport in `mcp_servers.<name>`”并退出 1——所以只在该小节真实存在时才传。
// - thread/start 的 sandbox 取 kebab-case 枚举 "workspace-write"（响应里才是 workspaceWrite）。
// - 运行中经 job-guard 强杀后，新进程 thread/resume 立即可续聊且记得上下文。
// - 用户配置 service_tier="priority" 时，thread/start 传 serviceTier:"default" 能压回普通档（响应回显 default），
//   参数优先级高于 -c；"flex" 是另一个档位，不用。响应同时带真实 model / reasoningEffort / serviceTier。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AttachSpec, ModelOption, TranscriptBlock, TranscriptMessage } from '../shared/types.js';
import { normalizeWinPath } from '../shared/paths.js';
import { buildCleanChildEnv, createLineSplitter, JsonRpcPeer, RpcError, safeParseJsonLine, truncateText } from '../shared/protocol-utils.js';
import { runInJob, spawnInJob, type GuardedProcess } from '../infra/job-object.js';
import { resolveRealExe, type ExeLookupEnv } from '../infra/win-process.js';
import {
  isSessionUuid,
  type AdapterCallbacks,
  type HarnessAdapter,
  type NativeSessionResult,
  type RunningSessionHandle,
  type RuntimeModelInfo,
  type SessionRef,
  type StartSessionOpts,
} from './adapter.js';

const STDERR_TAIL_CHARS = 4000;
const GRACEFUL_CLOSE_WAIT_MS = 5000;
const DETAIL_CHARS = 300;
const HANDSHAKE_TIMEOUT_MS = 60_000;
const READ_HISTORY_TIMEOUT_MS = 60_000;
const SESSION_COMMAND_TIMEOUT_MS = 10_000;

/** 视为“额度用尽 / 过载”的 Codex 错误码（schema：CodexErrorInfo）。 */
const QUOTA_ERROR_CODES = new Set([
  'usageLimitExceeded',
  'rateLimitExceeded',
  'serverOverloaded',
  'sessionBudgetExceeded',
  'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
  'policyCapacityUnavailable',
]);
const QUOTA_TEXT_RE = /usage limit|rate[ _-]?limit|\b429\b|overloaded|quota/i;

// ───────────────────────────── 配置与参数 ─────────────────────────────

/**
 * 严格匹配 TOML 小节头 [mcp_servers.<name>]（含引号写法与 [mcp_servers.<name>.env] 这类子表——子表同样意味着条目存在），
 * 绝不泛搜名字（防误命中 [projects.'…\lmss'] 与 [mcp_servers.lmss2]）。
 */
export function hasMcpSection(tomlText: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `^[ \\t]*\\[[ \\t]*mcp_servers[ \\t]*\\.[ \\t]*(?:${escaped}|"${escaped}"|'${escaped}')[ \\t]*(?:\\.[^\\]\\r\\n]*)?\\][ \\t]*(?:#.*)?$`,
    'm',
  ).test(tomlText);
}

/** 默认只关 lmss / 旧 agenthub，只读任务关闭所有可识别的 MCP。 */
export function findDisabledMcpSections(tomlText: string, readOnly = false): string[] {
  if (readOnly) {
    // 只把简单标识符带入 -c，其他来源的 MCP 由握手阶段的实际清单拦截。
    const sections = tomlText.matchAll(/^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(["']?)([\w-]+)\1[ \t]*(?=[.\]])/gm);
    return [...new Set(Array.from(sections, (m) => m[2]!))];
  }
  return ['lmss', 'agenthub'].filter((name) => hasMcpSection(tomlText, name));
}

export function codexHome(profileDir: string | undefined, env: { CODEX_HOME?: string | undefined } = process.env): string {
  return profileDir ?? (env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex'));
}

/** 只读：对应 config.toml 里是否登记了 lmss / 旧 agenthub MCP（读不到返回空数组）。 */
export function codexDisabledMcpSections(home: string, readOnly = false): string[] {
  try {
    return findDisabledMcpSections(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'), readOnly);
  } catch {
    return [];
  }
}

function muteMcpArgs(sections: readonly string[]): string[] {
  return sections.flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]);
}

export function buildCodexArgs(disabledSections: readonly string[], readOnly = false): string[] {
  const off = readOnly ? ['apps', 'plugins', 'hooks', 'multi_agent', 'multi_agent_v2', 'skill_mcp_dependency_install'] : [];
  return [...muteMcpArgs(disabledSections), ...off.flatMap((key) => ['-c', `features.${key}=false`]), 'app-server', '--stdio'];
}

export const THREAD_DEFAULTS = { approvalPolicy: 'never', sandbox: 'workspace-write' } as const;

/** 默认显式压回普通档，不跟随用户配置里的 priority。 */
export function serviceTierFor(fast: boolean | undefined): 'priority' | 'default' {
  return fast === true ? 'priority' : 'default';
}

export function threadParams(cwd: string, opts: { model?: string; fast?: boolean; readOnly?: boolean }): Record<string, unknown> {
  return {
    cwd,
    ...THREAD_DEFAULTS,
    ...(opts.readOnly ? { sandbox: 'read-only' } : {}),
    serviceTier: serviceTierFor(opts.fast),
    ...(opts.model ? { model: opts.model } : {}),
  };
}

interface ThreadResponse {
  thread: { id: string };
  sandbox: { type: string };
  approvalPolicy: string;
}

/** 只读任务必须在首次发送前核对官方进程的实际回执，恢复旧会话也一样。 */
export function requireReadOnly(response: Pick<ThreadResponse, 'sandbox' | 'approvalPolicy'>): void {
  if (response.sandbox?.type !== 'readOnly' || response.approvalPolicy !== 'never') {
    throw new Error('Codex 未确认只读沙箱和禁止提权，任务未发送');
  }
}

interface McpInventory {
  data: { runtimeStatus: string | null }[];
  nextCursor: string | null;
}

export function requireDisabledMcp(inventory: McpInventory): void {
  if (inventory.nextCursor !== null || inventory.data.some((server) => server.runtimeStatus !== 'disabled')) {
    throw new Error('无法确认 Codex 的外部 MCP 工具已全部禁用，只读任务未发送');
  }
}

/** turn/start 参数：effort 只能放在 turn/start（schema：TurnStartParams.effort，“本回合及后续回合”生效；thread/start 没有该字段）。 */
export function turnStartParams(threadId: string | null, prompt: string, effort?: string, fast?: boolean): Record<string, unknown> {
  return { threadId, input: [{ type: 'text', text: prompt }], serviceTier: serviceTierFor(fast), ...(effort ? { effort } : {}) };
}

/** models_cache.json 里的原生显示名；读不懂或找不到返回 undefined。 */
export function codexDisplayName(cacheJson: string, slug: string): string | undefined {
  try {
    const models = (JSON.parse(cacheJson) as { models?: Array<{ slug?: string; display_name?: string }> }).models ?? [];
    return models.find((m) => m.slug === slug)?.display_name || undefined;
  } catch {
    return undefined;
  }
}

/** models_cache.json → 官方可见模型、用途说明、优先级与各自支持的思考档位；读不懂返回空表。 */
export function parseCodexModels(cacheJson: string): ModelOption[] {
  try {
    type Cached = {
      slug?: unknown;
      display_name?: unknown;
      visibility?: unknown;
      description?: unknown;
      priority?: unknown;
      supported_reasoning_levels?: Array<{ effort?: unknown }>;
    };
    const models = (JSON.parse(cacheJson) as { models?: Cached[] }).models ?? [];
    const parsed = models.flatMap((m, idx) => {
      if (typeof m.slug !== 'string' || m.slug === '' || m.visibility === 'hide') return [];
      const efforts = (m.supported_reasoning_levels ?? []).map((l) => l.effort).filter((e): e is string => typeof e === 'string');
      const description = typeof m.description === 'string' && m.description.trim() ? m.description.trim() : undefined;
      const priority = typeof m.priority === 'number' && Number.isFinite(m.priority) ? m.priority : undefined;
      return [
        {
          idx,
          opt: {
            id: m.slug,
            label: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.slug,
            efforts,
            ...(description ? { description } : {}),
            ...(priority !== undefined ? { priority } : {}),
          } satisfies ModelOption,
        },
      ];
    });
    parsed.sort((a, b) => (a.opt.priority ?? Number.MAX_SAFE_INTEGER) - (b.opt.priority ?? Number.MAX_SAFE_INTEGER) || a.idx - b.idx);
    return parsed.map((x) => x.opt);
  } catch {
    return [];
  }
}

/** thread/start、thread/resume 的响应 → 真实运行参数。回合级 effort 覆盖线程默认值。 */
export function codexRuntimeInfo(response: unknown, requestedEffort: string | undefined, displayName: (slug: string) => string | undefined): RuntimeModelInfo {
  const r = (response ?? {}) as { model?: unknown; reasoningEffort?: unknown; serviceTier?: unknown };
  const effort = requestedEffort ?? (typeof r.reasoningEffort === 'string' ? r.reasoningEffort : undefined);
  return {
    ...(typeof r.model === 'string' ? { model: r.model } : {}),
    ...(typeof r.model === 'string' && displayName(r.model) ? { displayModel: displayName(r.model)! } : {}),
    ...(effort ? { effort } : {}),
    ...(r.serviceTier !== undefined ? { fast: r.serviceTier === 'priority' || r.serviceTier === 'fast' } : {}),
  };
}

export function buildCodexSessionArgs(action: 'archive' | 'unarchive' | 'delete', sessionId: string, disabledSections: readonly string[]): string[] {
  if (!isSessionUuid(sessionId)) throw new Error(`会话号不是 UUID，拒绝执行：${JSON.stringify(sessionId)}`);
  const mute = muteMcpArgs(disabledSections);
  // delete 默认会交互确认；--force 只接受 UUID
  return [...mute, action, ...(action === 'delete' ? ['--force'] : []), sessionId];
}

// ───────────────────────────── 事件翻译（纯逻辑，单测直接喂） ─────────────────────────────

export interface CodexTurnState {
  activeTurnId: string | null;
  turnText: string; // 全部流式增量（含 commentary），只作最后兜底
  finalAnswer?: string; // phase=final_answer 的 agentMessage
  lastMessage?: { itemId: string; text: string }; // 本轮最后一条 agentMessage
}

/** 新回合从空白开始累计，不带上一回合的残留。 */
function resetTurnText(state: CodexTurnState): void {
  state.turnText = '';
  delete state.finalAnswer;
  delete state.lastMessage;
}

/** 把 app-server 的通知翻译成适配器回调。cwd 用于把相对路径解析成绝对路径。 */
export function createCodexEventHandler(
  generation: number,
  cb: AdapterCallbacks,
  cwd: string,
  state: CodexTurnState,
): (method: string, params: unknown) => void {
  let pendingQuota: string | null = null;
  const abs = (p: string): string => normalizeWinPath(path.win32.isAbsolute(p) ? p : path.win32.resolve(cwd, p));

  return (method, raw) => {
    const p = (raw ?? {}) as Record<string, any>;
    switch (method) {
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        if (typeof p.delta === 'string') cb.onThinking?.(generation, p.delta);
        return;
      case 'turn/started':
        if (typeof p.turn?.id === 'string') state.activeTurnId = p.turn.id;
        return;
      case 'item/agentMessage/delta':
        if (typeof p.delta === 'string') {
          state.turnText += p.delta;
          if (typeof p.itemId === 'string') {
            const same = state.lastMessage?.itemId === p.itemId;
            state.lastMessage = { itemId: p.itemId, text: (same ? state.lastMessage!.text : '') + p.delta };
          }
          cb.onTextDelta(generation, p.delta);
        }
        return;
      case 'item/started':
      case 'item/completed': {
        const item = p.item ?? {};
        const done = method === 'item/completed';
        const status = done ? (item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0) ? 'failed' : 'completed') : 'started';
        if (done && item.type === 'agentMessage' && typeof item.text === 'string') {
          state.lastMessage = { itemId: String(item.id ?? ''), text: item.text };
          if (item.phase === 'final_answer') state.finalAnswer = item.text;
        } else if (item.type === 'commandExecution') {
          cb.onActivity(generation, `执行命令 ${truncateText(String(item.command ?? ''), 80).text}`, 'shell', status, truncateText(String(item.command ?? ''), DETAIL_CHARS).text);
        } else if (item.type === 'fileChange') {
          const files: string[] = Array.isArray(item.changes) ? item.changes.map((c: any) => String(c?.path ?? '')).filter(Boolean) : [];
          cb.onActivity(generation, `修改文件 ${files.length} 个`, 'apply_patch', status, truncateText(files.join(', '), DETAIL_CHARS).text);
          if (done && status === 'completed') for (const f of files) cb.onFileTouched(generation, abs(f));
        } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
          const name = [item.server ?? item.namespace, item.tool].filter(Boolean).join('.');
          cb.onActivity(generation, `调用工具 ${name}`, name, status);
        } else if (item.type === 'webSearch' && !done) {
          cb.onActivity(generation, `联网搜索 ${truncateText(String(item.query ?? ''), 80).text}`, 'webSearch', 'started');
        }
        return;
      }
      case 'error': {
        const info = p.error?.codexErrorInfo;
        const msg = String(p.error?.message ?? '');
        if (p.willRetry !== true && ((typeof info === 'string' && QUOTA_ERROR_CODES.has(info)) || QUOTA_TEXT_RE.test(msg))) {
          pendingQuota = `Codex：${typeof info === 'string' ? info : ''} ${msg}`.trim();
        }
        return;
      }
      case 'turn/completed': {
        const turn = p.turn ?? {};
        if (state.activeTurnId !== null && turn.id !== undefined && turn.id !== state.activeTurnId) return; // 不是当前回合
        // 实测 turn/completed 的 items 常为空（itemsView=notLoaded），所以靠本轮的 item/completed 与增量认最终消息
        const finalText = agentText(turn.items) || (state.finalAnswer ?? state.lastMessage?.text ?? state.turnText).trim();
        const info = turn.error?.codexErrorInfo;
        const msg = String(turn.error?.message ?? '');
        state.activeTurnId = null;
        resetTurnText(state);
        if (turn.status === 'failed' && (pendingQuota !== null || (typeof info === 'string' && QUOTA_ERROR_CODES.has(info)) || QUOTA_TEXT_RE.test(msg))) {
          cb.onQuotaExhausted(generation, pendingQuota ?? `Codex：${typeof info === 'string' ? info : ''} ${msg}`.trim());
        } else if (turn.status === 'failed') {
          cb.onTurnCompleted(generation, `[Codex 回合以错误结束：${msg || 'unknown'}]${finalText ? `\n${finalText}` : ''}`, 'error');
        } else if (turn.status === 'interrupted') {
          cb.onTurnCompleted(generation, `[Codex 回合被打断]${finalText ? `\n${finalText}` : ''}`, 'cancelled');
        } else {
          cb.onTurnCompleted(generation, finalText, turn.status === 'completed' ? 'success' : 'unknown');
        }
        pendingQuota = null;
        return;
      }
      default:
        return; // thread/started、tokenUsage、rateLimits、hook/*、warning 等：忽略
    }
  };
}

/** 回合的最终回复：优先 phase=final_answer 的 agentMessage，否则取最后一条（中间的 commentary 不算结论）。 */
function agentText(items: unknown): string {
  if (!Array.isArray(items)) return '';
  const msgs = items.filter((i: any) => i?.type === 'agentMessage' && typeof i.text === 'string') as Array<{ text: string; phase?: string }>;
  const finals = msgs.filter((m) => m.phase === 'final_answer');
  return (finals.length ? finals : msgs.slice(-1)).map((m) => m.text).join('\n').trim();
}

/** thread/read({ includeTurns: true }) 的结果 → 统一历史消息。 */
export function codexThreadToTranscript(thread: unknown): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  const turns = (thread as { turns?: any[] } | null)?.turns ?? [];
  for (const turn of turns) {
    for (const item of turn?.items ?? []) {
      switch (item?.type) {
        case 'userMessage': {
          const text = (Array.isArray(item.content) ? item.content : []).filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('');
          out.push({ role: 'user', blocks: [{ type: 'text', text }] });
          break;
        }
        case 'agentMessage':
          out.push({ role: 'assistant', blocks: [{ type: 'text', text: String(item.text ?? '') }] });
          break;
        case 'reasoning': {
          const text = [...(item.summary ?? []), ...(item.content ?? [])].map((s: any) => (typeof s === 'string' ? s : (s?.text ?? ''))).join('\n');
          out.push({ role: 'assistant', blocks: [{ type: 'thinking', text }] });
          break;
        }
        case 'commandExecution':
          out.push({ role: 'assistant', blocks: toolBlocks('shell', String(item.command ?? ''), String(item.aggregatedOutput ?? ''), item.exitCode !== 0 && item.exitCode != null) });
          break;
        case 'fileChange':
          out.push({ role: 'assistant', blocks: toolBlocks('apply_patch', (item.changes ?? []).map((c: any) => c?.path).join(', '), String(item.status ?? ''), item.status === 'failed') });
          break;
        default:
          if (item?.type) out.push({ role: 'assistant', blocks: [{ type: 'other', detail: String(item.type) }] });
      }
    }
  }
  return out;
}

function toolBlocks(toolName: string, input: string, output: string, isError: boolean): TranscriptBlock[] {
  return [
    { type: 'tool_use', toolName, detail: truncateText(input, DETAIL_CHARS).text },
    { type: 'tool_result', toolName, isError, detail: truncateText(output, DETAIL_CHARS).text },
  ];
}

// ───────────────────────────── 进程胶水 ─────────────────────────────

interface CodexProcess {
  guarded: GuardedProcess;
  peer: JsonRpcPeer;
  closed: Promise<void>;
  stderrTail: () => string;
}

function spawnCodex(cwd: string, profileDir: string | undefined, onNotification: (m: string, p: unknown) => void, onExit: (code: number | null, extra?: string) => void, readOnly = false): CodexProcess {
  const home = codexHome(profileDir);
  const guarded = spawnInJob({
    exe: resolveRealExe('codex'),
    args: buildCodexArgs(codexDisabledMcpSections(home, readOnly), readOnly),
    cwd,
    env: buildCleanChildEnv(process.env, profileDir ? { CODEX_HOME: profileDir } : undefined),
  });
  const child = guarded.child;
  const peer = new JsonRpcPeer(
    (line) => {
      if (child.stdin!.destroyed || child.stdin!.writableEnded) throw new Error('codex 进程的 stdin 已关闭');
      child.stdin!.write(line + '\n');
    },
    { jsonrpc: false, onNotification, onRequest: () => undefined }, // approvalPolicy=never：不应有审批请求，来了一律拒
  );
  let tail = '';
  child.stdout!.on('data', createLineSplitter((line) => {
    const r = safeParseJsonLine(line);
    if (r.ok) peer.handle(r.value);
  }));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (tail = (tail + d).slice(-STDERR_TAIL_CHARS)));
  child.stdin!.on('error', () => undefined);
  let reported = false;
  const report = (code: number | null, extra?: string): void => {
    if (reported) return;
    reported = true;
    peer.failAll(new Error('codex 进程已退出'));
    onExit(code, extra);
  };
  const closed = new Promise<void>((resolve) => {
    child.once('close', (code) => {
      report(code);
      resolve();
    });
    child.once('error', (err) => {
      report(null, `启动失败：${err.message}`);
      resolve();
    });
  });
  return { guarded, peer, closed, stderrTail: () => tail };
}

function readDisplayName(home: string, slug: string): string | undefined {
  try {
    return codexDisplayName(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'), slug);
  } catch {
    return undefined;
  }
}

async function runSessionCommand(action: 'archive' | 'unarchive' | 'delete', opts: SessionRef): Promise<NativeSessionResult> {
  let args: string[];
  let exe: string;
  try {
    args = buildCodexSessionArgs(action, opts.sessionId, codexDisabledMcpSections(codexHome(opts.profileDir)));
    exe = resolveRealExe('codex');
  } catch (err) {
    return { ok: false, note: (err as Error).message };
  }
  const env = buildCleanChildEnv(process.env, opts.profileDir ? { CODEX_HOME: opts.profileDir } : undefined);
  // 原工作目录可能已经删掉：退回用户目录，会话命令按 id 找，不依赖 cwd
  const cwd = fs.existsSync(opts.cwd) ? opts.cwd : os.homedir();
  const r = await runInJob({ exe, args, cwd, env }, SESSION_COMMAND_TIMEOUT_MS);
  if (r.code === 0) return { ok: true };
  return { ok: false, note: r.timedOut ? `codex ${action} 超时` : `codex ${action} 失败：${truncateText(r.output || `退出码 ${r.code}`, 300).text}` };
}

async function initialize(peer: JsonRpcPeer): Promise<void> {
  await peer.request('initialize', { clientInfo: { name: 'lmss', version: '0.1.2' }, capabilities: { experimentalApi: true } }, HANDSHAKE_TIMEOUT_MS);
  peer.notify('initialized');
}

export class CodexAdapter implements HarnessAdapter {
  public readonly harness = 'codex' as const;
  public readonly supportsMultiProfile = true;

  public async startSession(opts: StartSessionOpts, generation: number, cb: AdapterCallbacks): Promise<RunningSessionHandle> {
    const state: CodexTurnState = { activeTurnId: null, turnText: '' };
    const onEvent = createCodexEventHandler(generation, cb, opts.cwd, state);
    let expectedExit = false;
    let handshakeError: string | undefined;
    const proc = spawnCodex(opts.cwd, opts.profileDir, onEvent, (code, extra) => {
      const tail = [proc.stderrTail(), handshakeError, extra].filter(Boolean).join('\n').trim();
      cb.onProcessExited(generation, code, expectedExit, tail || undefined);
    }, opts.readOnly);
    const { peer, guarded } = proc;
    let threadId: string | null = null;

    // 握手 → 建 / 续线程（锁外异步进行；失败就强杀，交给退出回调上报）
    const ready = (async () => {
      await initialize(peer);
      const params = threadParams(opts.cwd, opts);
      const r = opts.resumeSessionId
        ? await peer.request<ThreadResponse>('thread/resume', { threadId: opts.resumeSessionId, ...params }, HANDSHAKE_TIMEOUT_MS)
        : await peer.request<ThreadResponse>('thread/start', params, HANDSHAKE_TIMEOUT_MS);
      if (opts.readOnly) {
        requireReadOnly(r);
        const inventory = await peer.request<McpInventory>('mcpServerStatus/list', { threadId: r.thread.id }, HANDSHAKE_TIMEOUT_MS);
        requireDisabledMcp(inventory);
      }
      threadId = r.thread.id;
      cb.onSessionReady(generation, threadId);
      cb.onRuntimeInfo?.(generation, codexRuntimeInfo(r, opts.effort, (slug) => readDisplayName(codexHome(opts.profileDir), slug)));
    })();
    ready.catch((err: Error) => {
      handshakeError = `Codex 握手失败：${err.message}`;
      void guarded.forceKillTree();
    });

    const sendTurn = async (prompt: string): Promise<void> => {
      await ready;
      resetTurnText(state);
      const r = await peer.request<{ turn?: { id?: string } }>('turn/start', turnStartParams(threadId, prompt, opts.effort, opts.fast), HANDSHAKE_TIMEOUT_MS);
      if (r.turn?.id) state.activeTurnId = r.turn.id;
    };

    const handle: RunningSessionHandle = {
      generation,
      get pid() {
        return guarded.guardPid;
      },
      markExpectedExit() {
        expectedExit = true;
      },
      sendTurn,
      async interrupt() {
        if (!threadId || !state.activeTurnId) return;
        await peer.request('turn/interrupt', { threadId, turnId: state.activeTurnId }, 5000);
      },
      async closeGracefully() {
        expectedExit = true;
        // 必须先退订（openai/codex #16660：不退订会泄漏）
        if (threadId) await peer.request('thread/unsubscribe', { threadId }, 3000).catch(() => undefined);
        guarded.child.stdin!.end();
        let timer: NodeJS.Timeout | undefined;
        const timedOut = await Promise.race([
          proc.closed.then(() => false),
          new Promise<boolean>((r) => (timer = setTimeout(() => r(true), GRACEFUL_CLOSE_WAIT_MS))),
        ]);
        clearTimeout(timer);
        if (timedOut) await guarded.forceKillTree();
      },
      forceKill: () => guarded.forceKillTree(),
    };

    sendTurn(opts.initialPrompt).catch((err: Error) => {
      handshakeError ??= `Codex 首轮发送失败：${err.message}`; // 失败原因随退出回调一起上报，不丢
      void guarded.forceKillTree();
    });
    return handle;
  }

  /** 短命 app-server：thread/read({ includeTurns: true }) 读回完整历史后关闭。 */
  public async readHistory(opts: { cwd: string; sessionId: string; profileDir?: string }): Promise<TranscriptMessage[]> {
    let exitInfo = '';
    const proc = spawnCodex(opts.cwd, opts.profileDir, () => undefined, (code, extra) => {
      exitInfo = `退出码 ${code ?? '无'}${extra ? `，${extra}` : ''}`;
    });
    try {
      await initialize(proc.peer);
      const r = await proc.peer.request<{ thread: unknown }>('thread/read', { threadId: opts.sessionId, includeTurns: true }, READ_HISTORY_TIMEOUT_MS);
      return codexThreadToTranscript(r.thread);
    } catch (err) {
      const why = err instanceof RpcError ? err.message : (err as Error).message;
      throw new Error(`Codex thread/read 失败：${why}${exitInfo ? `（${exitInfo}；${proc.stderrTail().trim()}）` : ''}`);
    } finally {
      proc.guarded.child.stdin!.end();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([proc.closed, new Promise((r) => (timer = setTimeout(r, GRACEFUL_CLOSE_WAIT_MS)))]);
      clearTimeout(timer); // 不留 5 秒悬挂定时器
      await proc.guarded.forceKillTree();
    }
  }

  public archiveSession(opts: SessionRef & { archived: boolean }): Promise<NativeSessionResult> {
    return runSessionCommand(opts.archived ? 'archive' : 'unarchive', opts);
  }

  public deleteSession(opts: SessionRef): Promise<NativeSessionResult> {
    return runSessionCommand('delete', opts);
  }

  /** 交互式原生接手：codex resume <threadId>，与后台一致的“全自动 + 工作区可写”策略。 */
  public async listModels(opts: { profileDir?: string }): Promise<ModelOption[]> {
    try {
      return parseCodexModels(await fs.promises.readFile(path.join(codexHome(opts.profileDir), 'models_cache.json'), 'utf8'));
    } catch {
      return [];
    }
  }

  public buildAttachSpec(opts: { taskId: string; cwd: string; sessionId: string; profileDir?: string; fast?: boolean }, lookupEnv?: ExeLookupEnv): AttachSpec {
    const home = codexHome(opts.profileDir);
    return {
      taskId: opts.taskId,
      cwd: opts.cwd,
      exe: resolveRealExe('codex', lookupEnv),
      args: [
        ...muteMcpArgs(codexDisabledMcpSections(home)),
        ...(opts.fast ? [] : ['-c', 'service_tier="default"']),
        'resume',
        opts.sessionId,
        '-a',
        THREAD_DEFAULTS.approvalPolicy,
        '-s',
        THREAD_DEFAULTS.sandbox,
      ],
      envExtra: { LMSS_CHILD: '1', ...(opts.profileDir ? { CODEX_HOME: opts.profileDir } : {}) },
    };
  }
}
