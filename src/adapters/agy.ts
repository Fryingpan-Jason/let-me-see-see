// Layer 3：跟官方 antigravity-cli.exe 讲标准 ACP（JSON-RPC 2.0），固定入口 acp --stdio，并统一路径格式。
// 允许导入：./adapter.js、../shared/*、../infra/job-object.js、../infra/win-process.js、../infra/reference-images.js、node:fs、node:os。
//
// 实测（S7，agy 1.5.25）：
// - C7：Scoop 转发壳 agy.exe 与解析出的真身 antigravity-cli.exe 行为一致；直连真身。
// - initialize 请求 protocolVersion 2 时服务端协商回 1、不报错——“v2 回落 v1”= 以服务端返回为准，报错才改用 1 重试。
// - agy acp 没有 --model 参数；模型经 session/set_config_option { configId: "model" } 设置（实测生效）。
//   带档位后缀的写法（gemini-4-hydrogen-low）会被拆成 model + thought_level；ACP sessionId 就是 conversations 的会话 id。
// - session/cancel 后 session/prompt 以 stopReason "cancelled" 返回；session/load 重放历史，session/resume 静默挂载。
// - 运行中经 job-guard 强杀后 session/resume 立即可续聊；presence/<id>.lock 没有因 ACP 会话产生或残留，也不阻塞 resume。

import fs from 'node:fs';
import os from 'node:os';
import type { AttachSpec, ConfigCheck, ModelOption, TranscriptBlock, TranscriptMessage, TurnOutcome } from '../shared/types.js';
import { formatDisplayModel, isAgyOrchestratorModel, splitAgyModel } from '../shared/model-catalog.js';
import { normalizeWinPath } from '../shared/paths.js';
import { buildCleanChildEnv, createLineSplitter, JsonRpcPeer, RpcError, safeParseJsonLine, truncateText } from '../shared/protocol-utils.js';
import { runInJob, spawnInJob, type GuardedProcess } from '../infra/job-object.js';
import { resolveRealExe, type ExeLookupEnv } from '../infra/win-process.js';
import { nativeReference, researchPrompt } from '../infra/reference-images.js';
import {
  deliveryPrompt,
  type InputImage,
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
/** 一个回合（session/prompt）最长等待；看门狗另行告警，这里只防永远挂起。 */
const PROMPT_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const READ_HISTORY_TIMEOUT_MS = 60_000;
const SESSION_COMMAND_TIMEOUT_MS = 10_000;
const FETCH_MODELS_TIMEOUT_MS = 15_000;
const AGY_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh'];
const AGY_LINE_SUFFIX = /^(.+)-(low|medium|high|xhigh)$/i;
const AGY_LABEL_SUFFIX = /\s*\((?:low|medium|high|xhigh)\)\s*$/i;

/** ACP ToolKind 里会改动文件的类别。 */
const FILE_WRITING_KINDS = new Set(['edit', 'delete', 'move']);
/** 协议已经明确报错时，允许在错误详情里查找限流标记。 */
const OVERLOAD_RE = /server_overloaded|overloaded|RESOURCE_EXHAUSTED|rate[ _-]?limit|\b429\b|quota exceeded|usage limit/i;
const OVERLOAD_MAX_CHARS = 400;

/** 过载通知有时以正常 end_turn 返回（acpx #850）。普通正文里的数字 429 或小数 0.429 不足以判定限流。 */
function isOverloadNotice(text: string): boolean {
  if (!text || text.length > OVERLOAD_MAX_CHARS) return false;
  const message = text.replace(/^(?:api )?error:\s*/i, '');
  if (/^HTTP 429$/i.test(message) || (message !== text && message === '429')) return true;
  if (/^(?:HTTP\s+)?429\s+(?:Too Many Requests|RESOURCE_EXHAUSTED|rate_limit_error)\b/i.test(message)) return true;
  if (/^(?:server_overloaded|RESOURCE_EXHAUSTED|rate_limit_error)(?:$|[.,:!\s])/i.test(message)) return true;
  if (/^(?:rate limit|quota|usage limit) (?:exceeded|reached)(?:$|[.,:!])/i.test(message)) return true;
  return /^(?:(?:the )?(?:model|server) is )?overloaded(?:$|[.,:!])/i.test(message);
}

export function buildAgyArgs(disableDefaultCustomizations: boolean): string[] {
  return ['acp', '--stdio', '--dangerously-skip-permissions', ...(disableDefaultCustomizations ? ['--include-default-customizations=false'] : [])];
}

export const CLIENT_CAPABILITIES = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };

/**
 * 会话建好后要设置的配置项：agy acp 没有 --model / --effort 参数，二者都经 session/set_config_option 设置。
 * 实测 configOptions 含 model 与 thought_level（low / medium / high / xhigh）；effort 映射到 thought_level，
 * 不支持的取值（如 max）由服务端拒绝，适配器只记一条失败活动、不中断会话。
 */
export function agyConfigUpdates(model?: string, effort?: string): Array<{ configId: string; value: string }> {
  return [...(model ? [{ configId: 'model', value: model }] : []), ...(effort ? [{ configId: 'thought_level', value: effort }] : [])];
}

/**
 * 对比请求的模型 / 强度和 agy 回报的实际值（#5）。只核实明确指定的项；什么都没指定时返回 null。
 * 模型比较基础 ID（`claude-opus-5-5-high` 拆成 `claude-opus-5-5` + `high`），强度取显式 effort 或模型后缀。
 */
export function checkAgyConfig(requested: { model?: string; effort?: string }, actual: RuntimeModelInfo, rejected: readonly string[]): ConfigCheck | null {
  const req = requested.model ? splitAgyModel(requested.model) : null;
  const reqEffort = requested.effort ?? req?.effort;
  if (!req && !reqEffort) return null;
  const act = actual.model ? splitAgyModel(actual.model) : null;
  const actEffort = actual.effort ?? act?.effort;
  const base: ConfigCheck = {
    status: 'ok',
    ...(requested.model ? { requestedModel: requested.model } : {}),
    ...(reqEffort ? { requestedEffort: reqEffort } : {}),
    ...(actual.model ? { actualModel: actual.model } : {}),
    ...(actEffort ? { actualEffort: actEffort } : {}),
  };
  if (rejected.length > 0) return { ...base, status: 'rejected', detail: rejected.join('；') };
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  const diffs: string[] = [];
  let missing = false;
  if (req) {
    if (!act) missing = true;
    else if (!same(req.base, act.base)) diffs.push(`模型请求 ${req.base}，实际 ${act.base}`);
  }
  if (reqEffort) {
    if (!actEffort) missing = true;
    else if (!same(reqEffort, actEffort)) diffs.push(`强度请求 ${reqEffort}，实际 ${actEffort}`);
  }
  if (diffs.length > 0) return { ...base, status: 'mismatch', detail: diffs.join('；') };
  if (missing) return { ...base, status: 'unverified', detail: 'agy 没有回报实际模型或强度' };
  return base;
}

/** 严格模式下拒绝发送任务的原因；不拦就返回 null。没回报实际值（unverified）只告警不拦：拿不到值不等于设错了。 */
export function strictConfigBlock(check: ConfigCheck | null): string | null {
  if (!check || (check.status !== 'rejected' && check.status !== 'mismatch')) return null;
  const what = check.status === 'rejected' ? `agy 拒绝了模型 / 强度设置：${check.detail ?? ''}` : `agy 回报的配置与请求不一致：${check.detail ?? ''}`;
  return `严格模式：${what}。任务没有发送；可改用清单里的模型重新 spawn，或去掉 strict_config 接受当前配置。`;
}

/** 万一仍收到权限请求（理论上 --dangerously-skip-permissions 下不会）：选第一个“允许”选项，与全自动语义一致。 */
export function answerPermissionRequest(params: unknown): unknown {
  const options = ((params as { options?: Array<{ optionId?: string; kind?: string }> } | null)?.options ?? []).filter((o) => o?.optionId);
  const allow = options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_always');
  return allow ? { outcome: { outcome: 'selected', optionId: allow.optionId } } : { outcome: { outcome: 'cancelled' } };
}

export function buildAgyDeleteArgs(sessionId: string): string[] {
  // 不带 id 的 clean 会按条件批量删，所以这里只放行单个 UUID
  if (!isSessionUuid(sessionId)) throw new Error(`会话号不是 UUID，拒绝执行：${JSON.stringify(sessionId)}`);
  return ['conversations', 'clean', '--yes', sessionId];
}

/** `agy models` 输出（`<id>\t<Display Name (Effort)>`）→ 按基础模型聚合、过滤 orchestrator 后的可选清单。 */
export function parseAgyModelsOutput(stdout: string): ModelOption[] {
  const byBase = new Map<string, { id: string; label: string; efforts: Set<string>; order: number }>();
  let order = 0;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const rawId = line.slice(0, tab).trim();
    const rawLabel = line.slice(tab + 1).trim();
    if (!rawId || isAgyOrchestratorModel(rawId)) continue;
    const m = AGY_LINE_SUFFIX.exec(rawId);
    const base = m ? m[1]! : rawId;
    const effort = m ? m[2]!.toLowerCase() : null;
    let entry = byBase.get(base);
    if (!entry) {
      const cleaned = rawLabel.replace(AGY_LABEL_SUFFIX, '').trim();
      const label = cleaned || formatDisplayModel('agy', base);
      entry = { id: base, label, efforts: new Set(), order: order++ };
      byBase.set(base, entry);
    }
    if (effort) entry.efforts.add(effort);
  }
  const rank = (id: string): number => {
    const s = id.toLowerCase();
    if (/^gemini-[\d.]+-hydrogen$/.test(s)) return 0;
    if (/^gemini-(?:[\d.]+-)?helium$/.test(s)) return 1;
    if (/^gemini-[\d.]+-neon$/.test(s)) return 2;
    if (/^gemini-[\d.]+-carbon$/.test(s)) return 3;
    if (s.startsWith('gemini-')) return 4;
    if (s.startsWith('claude-sonnet')) return 5;
    if (s.startsWith('claude-opus')) return 6;
    if (s.startsWith('claude-')) return 7;
    return 8;
  };
  return [...byBase.values()]
    .sort((a, b) => rank(a.id) - rank(b.id) || a.order - b.order)
    .map((e) => ({
      id: e.id,
      label: e.label,
      efforts: AGY_EFFORT_ORDER.filter((x) => e.efforts.has(x)),
    }));
}

/** session/new、session/resume、set_config_option 的响应或 config_option_update → 当前模型与思考档位。 */
export function agyRuntimeInfo(response: unknown): RuntimeModelInfo {
  const r = (response ?? {}) as { models?: { currentModelId?: unknown }; configOptions?: Array<{ id?: string; currentValue?: unknown }> };
  const value = (id: string): string | undefined => {
    const v = r.configOptions?.find((o) => o.id === id)?.currentValue;
    return typeof v === 'string' && v !== '' ? v : undefined;
  };
  const base = value('model');
  const effort = value('thought_level');
  const current = r.models?.currentModelId;
  const model = typeof current === 'string' && current !== '' ? current : base && effort ? `${base}-${effort}` : base;
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

// ───────────────────────────── 事件翻译（纯逻辑，单测直接喂） ─────────────────────────────

export interface AgyTurnState {
  sessionId: string | null;
  turnText: string;
  imageRefs?: string[];
}

/** session/update 通知 → 适配器回调（只处理本会话）。 */
export function createAgyUpdateHandler(generation: number, cb: AdapterCallbacks, state: AgyTurnState): (method: string, params: unknown) => void {
  return (method, raw) => {
    if (method !== 'session/update') return;
    const p = (raw ?? {}) as { sessionId?: string; update?: Record<string, any> };
    if (state.sessionId !== null && p.sessionId !== state.sessionId) return;
    const u = p.update ?? {};
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text' && typeof u.content.text === 'string') {
          state.turnText += u.content.text;
          cb.onTextDelta(generation, u.content.text);
        } else if (u.content?.type === 'image' && (state.imageRefs?.length ?? 0) < 16) {
          // 元数据前置，避免长正文截断图片引用。面板和事件日志都不写二进制。
          const ref = nativeReference(state.sessionId, u.content.data, u.content.mimeType);
          (state.imageRefs ??= []).push(ref);
          cb.onTextDelta(generation, ref);
        }
        return;
      case 'tool_call':
      case 'tool_call_update': {
        const status = u.status === 'completed' ? 'completed' : u.status === 'failed' ? 'failed' : 'started';
        const name = String(u.name ?? u.kind ?? 'tool');
        const detail = u.rawInput !== undefined ? truncateText(JSON.stringify(u.rawInput), DETAIL_CHARS).text : undefined;
        cb.onActivity(generation, String(u.title ?? `调用工具 ${name}`), name, status, detail);
        if (FILE_WRITING_KINDS.has(String(u.kind)) && status !== 'failed' && Array.isArray(u.locations)) {
          for (const loc of u.locations) if (typeof loc?.path === 'string' && loc.path !== '') cb.onFileTouched(generation, normalizeWinPath(loc.path));
        }
        return;
      }
      case 'agent_thought_chunk':
        if (u.content?.type === 'text' && typeof u.content.text === 'string') cb.onThinking?.(generation, u.content.text);
        return;
      case 'config_option_update': {
        const info = agyRuntimeInfo(u);
        if (info.model) cb.onRuntimeInfo?.(generation, info);
        return;
      }
      default:
        return; // usage_update、available_commands_update 等：忽略
    }
  };
}

/** session/prompt 返回（或报错）后决定上报回合结束还是额度用尽。 */
export function settleAgyTurn(generation: number, cb: AdapterCallbacks, state: AgyTurnState, outcome: { stopReason?: string } | Error): void {
  const text = ((state.imageRefs ?? []).join('') + state.turnText).trim();
  state.imageRefs = undefined;
  state.turnText = '';
  if (outcome instanceof Error) {
    if (OVERLOAD_RE.test(outcome.message)) cb.onQuotaExhausted(generation, `agy：${outcome.message}`);
    else cb.onTurnCompleted(generation, `[agy 回合以错误结束：${outcome.message}]${text ? `\n${text}` : ''}`, 'error');
    return;
  }
  const stop = outcome.stopReason ?? 'end_turn';
  if (stop === 'end_turn' && isOverloadNotice(text)) {
    cb.onQuotaExhausted(generation, `agy：${text}`); // 假 end_turn：正文其实是过载 / 限流报错
  } else if (stop === 'cancelled') {
    cb.onTurnCompleted(generation, `[agy 回合被取消]${text ? `\n${text}` : ''}`, 'cancelled');
  } else if (stop !== 'end_turn') {
    cb.onTurnCompleted(generation, `[agy 回合结束：${stop}]${text ? `\n${text}` : ''}`, agyStopOutcome(stop));
  } else {
    cb.onTurnCompleted(generation, text, 'success');
  }
}

/** ACP 的其余 stopReason：撞上 token / 轮数上限算没写完，模型拒答算出错，认不出的不猜。 */
function agyStopOutcome(stop: string): TurnOutcome {
  if (stop === 'max_tokens' || stop === 'max_turn_requests') return 'incomplete';
  if (stop === 'refusal') return 'error';
  return 'unknown';
}

/** session/load 重放的 session/update 序列 → 统一历史消息（同一角色的连续 chunk 合并成一条）。 */
export function acpReplayToTranscript(updates: Array<Record<string, any>>, sessionId?: string): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  const push = (role: 'user' | 'assistant', block: TranscriptBlock): void => {
    const last = out.at(-1);
    const lastBlock = last?.blocks.at(-1);
    if (last && last.role === role && lastBlock && lastBlock.type === block.type && (block.type === 'text' || block.type === 'thinking')) {
      (lastBlock as { text: string }).text += (block as { text: string }).text;
      return;
    }
    if (last && last.role === role && block.type !== 'text') {
      last.blocks.push(block);
      return;
    }
    out.push({ role, blocks: [block] });
  };
  for (const u of updates) {
    const text = u.content?.type === 'text' ? String(u.content.text ?? '') : '';
    switch (u.sessionUpdate) {
      case 'user_message_chunk':
        push('user', { type: 'text', text });
        break;
      case 'agent_message_chunk':
        push('assistant', { type: 'text', text: u.content?.type === 'image'
          ? nativeReference(sessionId ?? null, u.content.data, u.content.mimeType) : text });
        break;
      case 'agent_thought_chunk':
        push('assistant', { type: 'thinking', text });
        break;
      case 'tool_call':
        push('assistant', { type: 'tool_use', toolName: String(u.name ?? u.kind ?? 'tool'), detail: truncateText(String(u.title ?? ''), DETAIL_CHARS).text });
        break;
      default:
        break;
    }
  }
  return out;
}

// ───────────────────────────── 进程胶水 ─────────────────────────────

interface AgyProcess {
  guarded: GuardedProcess;
  peer: JsonRpcPeer;
  closed: Promise<void>;
  stderrTail: () => string;
}

function spawnAgy(cwd: string, disableCustom: boolean, onNotification: (m: string, p: unknown) => void, onExit: (code: number | null, extra?: string) => void): AgyProcess {
  const guarded = spawnInJob({ exe: resolveRealExe('agy'), args: buildAgyArgs(disableCustom), cwd, env: buildCleanChildEnv(process.env) });
  const child = guarded.child;
  const peer = new JsonRpcPeer(
    (line) => {
      if (child.stdin!.destroyed || child.stdin!.writableEnded) throw new Error('agy 进程的 stdin 已关闭');
      child.stdin!.write(line + '\n');
    },
    { jsonrpc: true, onNotification, onRequest: (method, params) => (method === 'session/request_permission' ? answerPermissionRequest(params) : undefined) },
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
    peer.failAll(new Error('agy 进程已退出'));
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

/** ACP 握手：先请求 v2（preview），服务端协商降级或报错时用 v1 重试。返回协商出的版本和输入能力。 */
export async function initializeAcp(peer: JsonRpcPeer) {
  const init = (protocolVersion: number) => peer.request<{
    protocolVersion?: number; agentCapabilities?: { promptCapabilities?: { image?: boolean } };
  }>('initialize', { protocolVersion, clientCapabilities: CLIENT_CAPABILITIES }, HANDSHAKE_TIMEOUT_MS);
  const result = await init(2).catch(err => {
    if (!(err instanceof RpcError)) throw err;
    return init(1);
  });
  return { version: result.protocolVersion ?? 1, image: result.agentCapabilities?.promptCapabilities?.image === true };
}

/** 严格模式拦下发送：进程带着这条原因退出（不冠「握手失败」）。 */
class StrictConfigError extends Error {}

async function closeProc(proc: AgyProcess): Promise<void> {
  proc.guarded.child.stdin!.end();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([proc.closed.then(() => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(true), GRACEFUL_CLOSE_WAIT_MS)))]);
  clearTimeout(timer);
  if (timedOut) await proc.guarded.forceKillTree();
}

export class AgyAdapter implements HarnessAdapter {
  public readonly harness = 'agy' as const;
  public readonly supportsMultiProfile = false; // agy 为单登录态

  public async startSession(opts: StartSessionOpts, generation: number, cb: AdapterCallbacks): Promise<RunningSessionHandle> {
    const state: AgyTurnState = { sessionId: null, turnText: '' };
    const onUpdate = createAgyUpdateHandler(generation, cb, state);
    let expectedExit = false;
    let handshakeError: string | undefined;
    let strictReason: string | undefined; // 放最前：上报时会截断，原因不能被 stderr 挤掉
    const proc = spawnAgy(opts.cwd, opts.agyDisableDefaultCustomizations === true, onUpdate, (code, extra) => {
      const tail = [strictReason, proc.stderrTail(), handshakeError, extra].filter(Boolean).join('\n').trim();
      cb.onProcessExited(generation, code, expectedExit, tail || undefined);
    });
    const { peer, guarded } = proc;

    let acceptsImages = false;
    const ready = (async () => {
      acceptsImages = (await initializeAcp(peer)).image;
      let runtime: RuntimeModelInfo = {};
      if (opts.resumeSessionId) {
        runtime = agyRuntimeInfo(await peer.request('session/resume', { sessionId: opts.resumeSessionId, cwd: opts.cwd, mcpServers: [] }, HANDSHAKE_TIMEOUT_MS));
        state.sessionId = opts.resumeSessionId;
      } else {
        const r = await peer.request<{ sessionId: string }>('session/new', { cwd: opts.cwd, mcpServers: [] }, HANDSHAKE_TIMEOUT_MS);
        state.sessionId = r.sessionId;
        runtime = agyRuntimeInfo(r);
      }
      const rejected: string[] = [];
      for (const u of agyConfigUpdates(opts.model, opts.effort)) {
        // 默认失败只告知、照常发送；严格模式在下面拦
        await peer.request('session/set_config_option', { sessionId: state.sessionId, ...u }, HANDSHAKE_TIMEOUT_MS).then(
          (r) => {
            const next = agyRuntimeInfo(r);
            if (next.model) runtime = next;
          },
          (e: Error) => {
            rejected.push(`${u.configId}=${u.value}：${e.message}`);
            cb.onActivity(generation, `设置 ${u.configId}=${u.value} 失败：${e.message}`, 'set_config_option', 'failed');
          },
        );
      }
      // 先报会话号：严格模式拦下时任务仍有会话，回到待命并发 turn_failed（新建与恢复同一条规则），而不是变成启动失败
      cb.onSessionReady(generation, state.sessionId!);
      if (runtime.model || runtime.effort) cb.onRuntimeInfo?.(generation, runtime);
      const check = checkAgyConfig({ ...(opts.model ? { model: opts.model } : {}), ...(opts.effort ? { effort: opts.effort } : {}) }, runtime, rejected);
      if (check) {
        cb.onConfigCheck?.(generation, check);
        if (check.status === 'mismatch' || check.status === 'unverified') {
          cb.onActivity(generation, check.status === 'mismatch' ? `配置与请求不一致：${check.detail}` : '没能核实实际模型 / 强度', 'set_config_option', 'failed');
        }
      }
      const block = opts.strictConfig ? strictConfigBlock(check) : null;
      if (block) throw new StrictConfigError(block);
      return runtime.model ?? opts.model;
    })();
    ready.catch((err: Error) => {
      if (err instanceof StrictConfigError) strictReason = err.message;
      else handshakeError = `agy 握手失败：${err.message}`;
      void guarded.forceKillTree();
    });

    // session/prompt 的响应就是回合结束；不 await 它，回合结束经 settleAgyTurn 上报
    const sendTurn = async (prompt: string, images: InputImage[] = []): Promise<void> => {
      const model = await ready;
      state.turnText = '';
      state.imageRefs = undefined;
      const text = researchPrompt(deliveryPrompt(prompt, opts), opts.taskId, model);
      const blocks = acceptsImages ? images.map(({ data, mimeType }) => ({ type: 'image', data, mimeType })) : [];
      peer
        .request<{ stopReason?: string }>('session/prompt', { sessionId: state.sessionId, prompt: [{ type: 'text', text }, ...blocks] }, PROMPT_TIMEOUT_MS)
        .then(
          (r) => settleAgyTurn(generation, cb, state, r ?? {}),
          (err: Error) => {
            if (err instanceof RpcError) {
              settleAgyTurn(generation, cb, state, err);
            } else if (!expectedExit) {
              // stdin 已断 / 回合超时：确保进程一定退出，由 onProcessExited 正常上报 turn_failed，绝不静默卡住
              void guarded.forceKillTree();
            }
          },
        );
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
        if (state.sessionId) peer.notify('session/cancel', { sessionId: state.sessionId });
      },
      async closeGracefully() {
        expectedExit = true;
        await closeProc(proc);
      },
      forceKill: () => guarded.forceKillTree(),
    };

    sendTurn(opts.initialPrompt, opts.images).catch(() => void guarded.forceKillTree());
    return handle;
  }

  /** 短命 acp：session/load 重放历史后关闭。 */
  public async readHistory(opts: { cwd: string; sessionId: string; profileDir?: string }): Promise<TranscriptMessage[]> {
    const updates: Array<Record<string, any>> = [];
    const proc = spawnAgy(
      opts.cwd,
      false,
      (method, params) => {
        const p = params as { sessionId?: string; update?: Record<string, any> } | null;
        if (method === 'session/update' && p?.sessionId === opts.sessionId && p.update) updates.push(p.update);
      },
      () => undefined,
    );
    try {
      await initializeAcp(proc.peer);
      await proc.peer.request('session/load', { sessionId: opts.sessionId, cwd: opts.cwd, mcpServers: [] }, READ_HISTORY_TIMEOUT_MS);
      return acpReplayToTranscript(updates, opts.sessionId);
    } catch (err) {
      throw new Error(`agy session/load 失败：${(err as Error).message}${proc.stderrTail() ? `（${proc.stderrTail().trim()}）` : ''}`);
    } finally {
      await closeProc(proc);
    }
  }

  public async deleteSession(opts: SessionRef): Promise<NativeSessionResult> {
    let args: string[];
    let exe: string;
    try {
      args = buildAgyDeleteArgs(opts.sessionId);
      exe = resolveRealExe('agy');
    } catch (err) {
      return { ok: false, note: (err as Error).message };
    }
    const cwd = fs.existsSync(opts.cwd) ? opts.cwd : os.homedir();
    const r = await runInJob({ exe, args, cwd, env: buildCleanChildEnv(process.env) }, SESSION_COMMAND_TIMEOUT_MS);
    if (r.code === 0) return { ok: true };
    return { ok: false, note: r.timedOut ? 'agy conversations clean 超时' : `agy conversations clean 失败：${truncateText(r.output || `退出码 ${r.code}`, 300).text}` };
  }

  /** 后台联网拉取 `agy models`（约 7 秒）；仅由 Daemon 后台缓存任务调用，失败返回空表。 */
  public async fetchModels(): Promise<ModelOption[]> {
    try {
      const exe = resolveRealExe('agy');
      const r = await runInJob({ exe, args: ['models'], cwd: os.homedir(), env: buildCleanChildEnv(process.env) }, FETCH_MODELS_TIMEOUT_MS, 64 * 1024);
      return r.code === 0 ? parseAgyModelsOutput(r.output) : [];
    } catch {
      return [];
    }
  }

  /** 交互式原生接手：agy --resume <sessionId> --dangerously-skip-permissions（实测 agy --help）。 */
  public buildAttachSpec(opts: { taskId: string; cwd: string; sessionId: string; profileDir?: string }, lookupEnv?: ExeLookupEnv): AttachSpec {
    return {
      taskId: opts.taskId,
      cwd: opts.cwd,
      exe: resolveRealExe('agy', lookupEnv),
      args: ['--resume', opts.sessionId, '--dangerously-skip-permissions'],
      envExtra: { LMSS_CHILD: '1' },
    };
  }
}
