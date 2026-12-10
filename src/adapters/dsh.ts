// 蓝图 #16b · Layer 3：跟 DeepSeek Harness 桌面端自带的 CLI 讲标准 ACP（--profile acp），用 DSH 自己保存的登录态干活。
// 允许导入：./adapter.js、../shared/*、../infra/job-object.js、../infra/win-process.js、node:fs、node:os、node:path、node:zlib。
//
// 实测（2026-12-10，DSH 0.2.2-rc.5）：
// - headless profile 官方刻意关掉 credentials / authorization / deepseek-account，只认环境变量里的密钥；
//   acp profile 不关，沿用桌面端登录（账号余额或导入的 API key）——所以走 ACP（decisions 2026-12-10）。
// - 启动：DeepSeek Harness.exe --expose-internals <app.asar 内 dsh-desktop-host/lib/cli.js> --profile acp，
//   子进程环境 ELECTRON_RUN_AS_NODE=1（与官方 dsh.cmd 等价）；首次会在 ~/.dsh/profiles/acp 生成配置骨架。
// - initialize 回 protocolVersion 1；session/new 返回 UUID 会话号与 configOptions：model 的取值是 JSON 串
//   ["provider","model"]（按 provider 分组），reasoning_effort 为 off / low / high / max；session/set_config_option 立即生效。
// - 不逐字流式：agent_message_chunk 每一步只推一次定稿的整段（带 messageId）；tool_call / tool_call_update 实时，
//   更新里没有标题；工作目录内的读写不触发授权请求。ACP 不支持 session/load，历史从会话日志读。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { ModelOption, TranscriptBlock, TranscriptMessage } from '../shared/types.js';
import { normalizeWinPath, resolveDataDir } from '../shared/paths.js';
import { dshProviderTag, normalizeDshEffort } from '../shared/model-catalog.js';
import { buildCleanChildEnv, createLineSplitter, JsonRpcPeer, RpcError, safeParseJsonLine, truncateText } from '../shared/protocol-utils.js';
import { spawnInJob, type GuardedProcess } from '../infra/job-object.js';
import { clearDshSandboxMarks, dshCliEntry, dshSandboxKey, markDshSandboxDir, resolveRealExe, unmarkDshSandboxDir } from '../infra/win-process.js';
import type { AdapterCallbacks, HarnessAdapter, RunningSessionHandle, RuntimeModelInfo, StartSessionOpts } from './adapter.js';

const STDERR_TAIL_CHARS = 4000;
const GRACEFUL_CLOSE_WAIT_MS = 5000;
const DETAIL_CHARS = 300;
const HANDSHAKE_TIMEOUT_MS = 60_000;
/** 一个回合（session/prompt）最长等待；看门狗另行告警，这里只防永远挂起。 */
const PROMPT_TIMEOUT_MS = 6 * 60 * 60 * 1000;

export const CLIENT_CAPABILITIES = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };
/** 额度 / 余额 / 限流类报错（DSH 错误码 QUOTA、ACCOUNT_QUOTA，DeepSeek API 402 余额不足、429 限流）。 */
const QUOTA_RE = /quota|insufficient[ _]balance|余额不足|rate[ _-]?limit|\b429\b|\b402\b|overloaded/i;
/** 登录态类报错：提示用户去桌面端登录，而不是当成普通失败。 */
const AUTH_RE = /ACCOUNT_SIGN_IN_REQUIRED|ACCOUNT_TOKEN_INVALID|MISSING_CREDENTIAL|Authentication Fails|sign in to deepseek|\b401\b/i;
/** 会改文件的工具名（DSH 的 ACP 把所有工具都报成 kind "other"，只能按名字认）。 */
const WRITE_TOOL_RE = /write|edit|str_replace|patch|create|delete|move|rename/i;

export function dshHome(env: { DSH_HOME?: string | undefined } = process.env): string {
  return env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
}

/** DSH 的工作区列表按 cwd 原文记；盘符统一大写，免得和桌面端里打开的同一目录被当成两个工作区。 */
export function dshCwd(cwd: string): string {
  return cwd.replace(/^([a-z]):/, (_m, d: string) => `${d.toUpperCase()}:`);
}

export function buildDshArgs(exe: string, patchFile: string): string[] {
  return ['--expose-internals', dshCliEntry(exe), '--profile', 'acp', '--patch', patchFile];
}

// ───────────────────────────── 沙箱：工作区可写 + 不过问（decisions 2026-12-10 最后一条） ─────────────────────────────

export const DSH_PATCH_FILE_NAME = 'dsh-acp.patch.yml';

/**
 * 每次起 DSH 进程叠加的配置层：只改权限预设，工作目录内自动执行，越界写入由沙箱直接拒绝、不发授权请求。
 * 实测：不开沙箱时 DSH 的“询问”从不触发，所以不用 danger-full-access。
 */
export const DSH_PATCH_CONTENT = [
  '# AgentHub 生成，每次启动 dsh 子代理时用 --patch 叠加；不改 ~/.dsh 下任何文件。',
  '- id: permission',
  '  name: "@deepseek-ai/dsh-permission-presets"',
  '  config:',
  '    presets:',
  '      agenthub-workspace:',
  '        sandbox: workspace-write',
  '        approval: never',
  '    defaultPreset: agenthub-workspace',
  '',
].join('\n');

/** 把叠加文件写到 AgentHub 数据目录（内容相同就不重写），返回其路径。 */
export function ensureDshPatchFile(dataDir: string = resolveDataDir()): string {
  const file = path.join(dataDir, DSH_PATCH_FILE_NAME);
  let current: string | null = null;
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    current = null;
  }
  if (current !== DSH_PATCH_CONTENT) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, DSH_PATCH_CONTENT, 'utf8');
  }
  return file;
}

/**
 * 同一工作目录上还活着的 dsh 进程数。DSH 沙箱会在工作目录上留下持久标记，最后一个进程退出后才撕，
 * 免得撕掉别的 dsh 子代理正在用的沙箱授权。键与待清单相同（dshSandboxKey：规范化后的小写绝对路径）。
 */
const liveDshCwds = new Map<string, number>();

/** 登记一个 dsh 进程占用 cwd；返回的函数在进程退出时调用一次，返回 true 表示它是该目录最后一个。 */
export function holdDshCwd(cwd: string, live: Map<string, number> = liveDshCwds): () => boolean {
  const key = dshSandboxKey(cwd);
  live.set(key, (live.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return false;
    released = true;
    const left = (live.get(key) ?? 1) - 1;
    if (left > 0) {
      live.set(key, left);
      return false;
    }
    live.delete(key);
    return true;
  };
}

// ───────────────────────────── 模型与思考强度 ─────────────────────────────

export interface DshModelPick {
  provider: string;
  model: string;
  effort?: string;
}

/** 桌面端 profiles/desktop/cordis.patch.yml 里 agent-default-model 这一段（只读这三个字段，不碰凭证）；读不懂返回 null。 */
export function parseDesktopDefaultModel(yaml: string): DshModelPick | null {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((l) => /^-\s+id:\s*["']?agent-default-model["']?\s*(?:#.*)?$/.test(l));
  if (start < 0) return null;
  const f: Record<string, string> = {};
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break; // 下一个顶层条目
    const m = /^\s+(provider|model|reasoningEffort):\s*["']?([\w.\-]+)["']?\s*(?:#.*)?$/.exec(line);
    if (m) f[m[1]!] = m[2]!;
  }
  if (!f.provider || !f.model) return null;
  return { provider: f.provider, model: f.model, ...(f.reasoningEffort ? { effort: f.reasoningEffort } : {}) };
}

export function readDesktopDefaultModel(home: string = dshHome()): DshModelPick | null {
  try {
    return parseDesktopDefaultModel(fs.readFileSync(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8'));
  } catch {
    return null;
  }
}

/** AgentHub 的模型 ID `provider/model` ↔ ACP 取值 `["provider","model"]`。 */
export function parseDshModelId(id: string): { provider: string; model: string } | null {
  const i = id.indexOf('/');
  return i > 0 && i < id.length - 1 ? { provider: id.slice(0, i), model: id.slice(i + 1) } : null;
}

function parseAcpModelValue(value: unknown): { provider: string; model: string } | null {
  if (typeof value !== 'string') return null;
  try {
    const v = JSON.parse(value) as unknown;
    return Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string' ? { provider: v[0], model: v[1] } : null;
  } catch {
    return null;
  }
}

const acpModelValue = (p: { provider: string; model: string }): string => JSON.stringify([p.provider, p.model]);

interface AcpChoice {
  value?: unknown;
  name?: unknown;
  group?: unknown;
  options?: AcpChoice[];
}
interface AcpConfigOption {
  id?: unknown;
  currentValue?: unknown;
  options?: AcpChoice[];
}

function configOption(configOptions: unknown, id: string): AcpConfigOption | undefined {
  return Array.isArray(configOptions) ? (configOptions as AcpConfigOption[]).find((o) => o?.id === id) : undefined;
}

/** 选项可能分组（{ group, options: [...] }）也可能平铺。 */
function flatChoices(choices: AcpChoice[] | undefined): AcpChoice[] {
  return (choices ?? []).flatMap((c) => (Array.isArray(c?.options) ? c.options : [c]));
}

/** configOptions → 模型清单（`provider/model`，显示名带“账号 / API”后缀，账号在前）。 */
export function dshModelOptions(configOptions: unknown): ModelOption[] {
  const effortChoices = flatChoices(configOption(configOptions, 'reasoning_effort')?.options)
    .map((c) => c.value)
    .filter((v): v is string => typeof v === 'string');
  const efforts = effortChoices.length > 0 ? effortChoices : ['off', 'low', 'high', 'max'];
  const seen = new Set<string>();
  const out: ModelOption[] = [];
  for (const c of flatChoices(configOption(configOptions, 'model')?.options)) {
    const p = parseAcpModelValue(c.value);
    if (!p) continue;
    const id = `${p.provider}/${p.model}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: `${typeof c.name === 'string' && c.name ? c.name : p.model} · ${dshProviderTag(p.provider)}`, efforts: [...efforts] });
  }
  return out.sort((a, b) => Number(!a.id.startsWith('deepseek-account/')) - Number(!b.id.startsWith('deepseek-account/')));
}

/** configOptions → 当前真实模型（`provider/model`）、显示名与思考强度。 */
export function dshRuntimeInfo(configOptions: unknown): RuntimeModelInfo {
  const modelOpt = configOption(configOptions, 'model');
  const p = parseAcpModelValue(modelOpt?.currentValue);
  const effort = configOption(configOptions, 'reasoning_effort')?.currentValue;
  const info: RuntimeModelInfo = {};
  if (p) {
    info.model = `${p.provider}/${p.model}`;
    const name = flatChoices(modelOpt?.options).find((c) => c.value === modelOpt?.currentValue)?.name;
    info.displayModel = `${typeof name === 'string' && name ? name : p.model} · ${dshProviderTag(p.provider)}`;
  }
  if (typeof effort === 'string' && effort !== '') info.effort = effort;
  return info;
}

/**
 * 会话建好后要发的 session/set_config_option：指定了模型就用它（只写模型名时按桌面端的 provider、再按账号优先补全），
 * 没指定就跟随桌面端默认（desktop 为 null 表示续聊或读不到，保持会话现状）。与当前值相同的不发。
 */
export function dshConfigUpdates(configOptions: unknown, model: string | undefined, effort: string | undefined, desktop: DshModelPick | null): Array<{ configId: string; value: string }> {
  const out: Array<{ configId: string; value: string }> = [];
  const modelOpt = configOption(configOptions, 'model');
  let target: string | undefined;
  if (model?.trim()) {
    const full = parseDshModelId(model.trim());
    if (full) {
      target = acpModelValue(full);
    } else {
      const bare = model.trim();
      const offered = flatChoices(modelOpt?.options)
        .map((c) => parseAcpModelValue(c.value))
        .filter((p): p is { provider: string; model: string } => p !== null && p.model === bare);
      const pick = offered.find((p) => p.provider === desktop?.provider) ?? offered.find((p) => p.provider === 'deepseek-account') ?? offered[0];
      target = acpModelValue(pick ?? { provider: desktop?.provider ?? 'deepseek-account', model: bare });
    }
  } else if (desktop) {
    target = acpModelValue(desktop);
  }
  if (target && target !== modelOpt?.currentValue) out.push({ configId: 'model', value: target });
  const wanted = effort?.trim() ? normalizeDshEffort(effort) : !model?.trim() ? desktop?.effort : undefined;
  if (wanted && wanted !== configOption(configOptions, 'reasoning_effort')?.currentValue) out.push({ configId: 'reasoning_effort', value: wanted });
  return out;
}

/** 最近一次会话里看到的官方模型清单（listModels 用；没跑过会话时为空，由内建清单兜底）。 */
let knownModels: ModelOption[] = [];

function rememberModels(configOptions: unknown): void {
  const models = dshModelOptions(configOptions);
  if (models.length > 0) knownModels = models;
}

// ───────────────────────────── 事件翻译（纯逻辑，单测直接喂） ─────────────────────────────

export interface DshTurnState {
  sessionId: string | null;
  /** 本回合各步的定稿消息（按 messageId 合并）。 */
  messages: Array<{ id: string; text: string }>;
  /** toolCallId → { 标题, 写文件路径 }：tool_call_update 不带标题。 */
  tools: Map<string, { title: string; writes?: string }>;
}

export function newDshTurnState(): DshTurnState {
  return { sessionId: null, messages: [], tools: new Map() };
}

function writtenPath(title: string, rawInput: unknown): string | undefined {
  if (!WRITE_TOOL_RE.test(title) || typeof rawInput !== 'object' || rawInput === null) return undefined;
  const r = rawInput as Record<string, unknown>;
  const p = r.path ?? r.file_path ?? r.filePath ?? r.target;
  return typeof p === 'string' && p !== '' ? p : undefined;
}

/** session/update 通知 → 适配器回调（只处理本会话）。cwd 用于把相对路径解析成绝对路径。 */
export function createDshUpdateHandler(generation: number, cb: AdapterCallbacks, state: DshTurnState, cwd: string): (method: string, params: unknown) => void {
  const abs = (p: string): string => normalizeWinPath(path.win32.isAbsolute(p) ? p : path.win32.resolve(cwd, p));
  return (method, raw) => {
    if (method !== 'session/update') return;
    const p = (raw ?? {}) as { sessionId?: string; update?: Record<string, any> };
    if (state.sessionId !== null && p.sessionId !== state.sessionId) return;
    const u = p.update ?? {};
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        if (u.content?.type !== 'text' || typeof u.content.text !== 'string') return;
        const id = String(u.messageId ?? '');
        const last = state.messages.at(-1);
        if (last && last.id === id) {
          last.text += u.content.text;
          cb.onTextDelta(generation, u.content.text);
        } else {
          // 新的一步：和上一步的整段之间空一行，面板里不粘在一起
          cb.onTextDelta(generation, state.messages.length > 0 ? `\n\n${u.content.text}` : u.content.text);
          state.messages.push({ id, text: u.content.text });
        }
        return;
      }
      case 'agent_thought_chunk':
        if (u.content?.type === 'text' && typeof u.content.text === 'string') cb.onThinking?.(generation, u.content.text);
        return;
      case 'tool_call':
      case 'tool_call_update': {
        const id = String(u.toolCallId ?? '');
        const known = state.tools.get(id);
        const title = String(u.title ?? known?.title ?? u.kind ?? 'tool');
        const writes = writtenPath(title, u.rawInput) ?? known?.writes;
        state.tools.set(id, { title, ...(writes ? { writes } : {}) });
        const status = u.status === 'completed' ? 'completed' : u.status === 'failed' ? 'failed' : 'started';
        const detail = u.rawInput !== undefined ? truncateText(JSON.stringify(u.rawInput), DETAIL_CHARS).text : undefined;
        cb.onActivity(generation, `调用工具 ${title}`, title, status, detail);
        if (status === 'completed' && writes) cb.onFileTouched(generation, abs(writes));
        return;
      }
      case 'config_option_update': {
        rememberModels(u.configOptions);
        const info = dshRuntimeInfo(u.configOptions);
        if (info.model || info.effort) cb.onRuntimeInfo?.(generation, info);
        return;
      }
      default:
        return; // usage_update、session_info_update 等：忽略
    }
  };
}

/** 去掉 DSH 包在错误外面的“Internal error: turn failed:”。 */
function cleanError(message: string): string {
  return message.replace(/^Internal error:\s*/i, '').replace(/^turn failed:\s*/i, '').trim() || message;
}

/** DSH 同一会话只允许一个进程写（会话目录的命名信号量锁）；桌面端打开着这个会话时续聊会撞上（实测 2026-12-10）。 */
const SESSION_OWNED_RE = /already owned by an active write handle/i;

/**
 * DSH 的 JSON-RPC 错误转成给人看的话：只写“Internal error”时把 data.details 带上；
 * 会话被占用时直接说清楚是谁占着、怎么办。
 */
export function dshErrorText(err: Error): string {
  const details = err instanceof RpcError ? (err.data as { details?: unknown } | undefined)?.details : undefined;
  const raw = typeof details === 'string' && details.trim() && !err.message.includes(details) ? `${err.message}：${details.trim()}` : err.message;
  if (SESSION_OWNED_RE.test(raw)) {
    return '这个会话正被另一个 DeepSeek Harness 进程占用（多半是桌面端里正打开着它；DSH 同一会话同时只允许一处写入）。在桌面端切到别的会话或关掉它，再发一次';
  }
  return raw;
}

/** session/prompt 返回（或报错）后决定上报回合结束还是额度用尽。结论取最后一步的整段（前面几步多是过程说明）。 */
export function settleDshTurn(generation: number, cb: AdapterCallbacks, state: DshTurnState, outcome: { stopReason?: string } | Error): void {
  const texts = state.messages.map((m) => m.text.trim()).filter(Boolean);
  const text = texts.at(-1) ?? '';
  state.messages = [];
  state.tools.clear();
  const tail = text ? `\n${text}` : '';
  if (outcome instanceof Error) {
    const msg = cleanError(dshErrorText(outcome));
    if (QUOTA_RE.test(msg)) cb.onQuotaExhausted(generation, `DeepSeek Harness：${msg}`);
    else if (AUTH_RE.test(msg)) cb.onTurnCompleted(generation, `[DeepSeek Harness 回合以错误结束：${msg}。请打开 DeepSeek Harness 桌面端确认已登录（DeepSeek 账号或有效的 API key）]${tail}`);
    else cb.onTurnCompleted(generation, `[DeepSeek Harness 回合以错误结束：${msg}]${tail}`);
    return;
  }
  const stop = outcome.stopReason ?? 'end_turn';
  if (stop === 'end_turn') cb.onTurnCompleted(generation, text);
  else if (stop === 'cancelled') cb.onTurnCompleted(generation, `[DeepSeek Harness 回合被取消]${tail}`);
  else cb.onTurnCompleted(generation, `[DeepSeek Harness 回合结束：${stop}]${tail}`);
}

/** 授权请求一律拒绝。approval=never 下 DSH 不会来问（实测），这里只是兜底：来问的就是越界。 */
export function answerDshPermission(params: unknown): unknown {
  const options = ((params as { options?: Array<{ optionId?: string; kind?: string }> } | null)?.options ?? []).filter((o) => o?.optionId);
  const reject = options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always');
  return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } };
}

// ───────────────────────────── 会话日志 → 统一历史 ─────────────────────────────

const LOG_FILE_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;

/** 在 $DSH_HOME/sessions/<工作区>/ 下找 <id> 或 session-<id> 目录里版本最高的会话日志；找不到返回 null。 */
export function findDshSessionLog(home: string, sessionId: string): string | null {
  if (!/^[\w-]{1,128}$/.test(sessionId)) return null;
  const root = path.join(home, 'sessions');
  let workspaces: string[];
  try {
    workspaces = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const ws of workspaces) {
    for (const name of [sessionId, `session-${sessionId}`]) {
      const dir = path.join(root, ws, name);
      let files: string[];
      try {
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      const best = files
        .map((f) => ({ f, m: LOG_FILE_RE.exec(f) }))
        .filter((x): x is { f: string; m: RegExpExecArray } => x.m !== null)
        .sort((a, b) => Number(b.m[1] ?? 0) - Number(a.m[1] ?? 0))[0];
      if (best) return path.join(dir, best.f);
    }
  }
  return null;
}

export function readDshSessionLog(file: string): string {
  const buf = fs.readFileSync(file);
  if (!file.endsWith('.zstd')) return buf.toString('utf8');
  const decompress = (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }).zstdDecompressSync;
  if (!decompress) throw new Error('当前 Node 不支持 zstd 解压，读不了 DeepSeek Harness 会话日志');
  return decompress(buf).toString('utf8');
}

const textOf = (content: unknown): string =>
  Array.isArray(content) ? content.filter((c: any) => c?.type === 'text' && typeof c.text === 'string').map((c: any) => c.text as string).join('') : '';

/** 会话日志（每行一条事件）→ 统一历史消息；同一角色的连续块合并成一条。 */
export function dshLogToTranscript(log: string): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  const toolNames = new Map<string, string>();
  const push = (role: 'user' | 'assistant', blocks: TranscriptBlock[]): void => {
    if (blocks.length === 0) return;
    const last = out.at(-1);
    if (last && last.role === role && role === 'assistant') last.blocks.push(...blocks);
    else out.push({ role, blocks });
  };
  for (const line of log.split('\n')) {
    const r = safeParseJsonLine(line);
    if (!r.ok || typeof r.value !== 'object' || r.value === null) continue;
    const e = r.value as { type?: string; data?: Record<string, any>; surfaceOp?: string };
    const d = e.data ?? {};
    switch (e.type) {
      case 'user/message':
        if (d.source?.kind === 'user' || d.source === undefined) push('user', [{ type: 'text', text: textOf(d.content) }]);
        break;
      case 'assistant/message': {
        const blocks: TranscriptBlock[] = [];
        for (const c of Array.isArray(d.message?.content) ? d.message.content : []) {
          if (c?.type === 'reasoning' && typeof c.text === 'string' && c.text.trim()) blocks.push({ type: 'thinking', text: c.text });
          else if (c?.type === 'text' && typeof c.text === 'string') blocks.push({ type: 'text', text: c.text });
        }
        push('assistant', blocks);
        break;
      }
      case 'tool/call': {
        const name = String(d.name ?? 'tool');
        toolNames.set(String(d.callId ?? ''), name);
        push('assistant', [{ type: 'tool_use', toolName: name, detail: truncateText(String(d.arguments ?? ''), DETAIL_CHARS).text }]);
        break;
      }
      case 'tool/result': {
        if (e.surfaceOp !== undefined && e.surfaceOp !== 'append') break;
        const m = d.message ?? {};
        push('assistant', [{ type: 'tool_result', toolName: toolNames.get(String(m.toolCallId ?? '')) ?? 'tool', isError: m.isError === true, detail: truncateText(textOf(m.content), DETAIL_CHARS).text }]);
        break;
      }
      default:
        break;
    }
  }
  return out;
}

// ───────────────────────────── 进程胶水 ─────────────────────────────

interface DshProcess {
  guarded: GuardedProcess;
  peer: JsonRpcPeer;
  closed: Promise<void>;
  stderrTail: () => string;
}

function spawnDsh(cwd: string, onNotification: (m: string, p: unknown) => void, onRequest: (m: string, p: unknown) => unknown, onExit: (code: number | null, extra?: string) => void): DshProcess {
  const exe = resolveRealExe('dsh');
  const dataDir = resolveDataDir();
  // 先登记再起进程：Daemon 来不及撕（停机时还在跑、崩溃）的，下次启动由 sweepDshSandboxMarks 补清
  try {
    markDshSandboxDir(cwd, dataDir);
  } catch {
    /* 待清单写不进去也照常干活：只是这次漏清就要等下次在这个目录退出 */
  }
  const guarded = spawnInJob({ exe, args: buildDshArgs(exe, ensureDshPatchFile(dataDir)), cwd, env: buildCleanChildEnv(process.env, { ELECTRON_RUN_AS_NODE: '1' }) });
  const release = holdDshCwd(cwd);
  const child = guarded.child;
  const peer = new JsonRpcPeer(
    (line) => {
      if (child.stdin!.destroyed || child.stdin!.writableEnded) throw new Error('dsh 进程的 stdin 已关闭');
      child.stdin!.write(line + '\n');
    },
    { jsonrpc: true, onNotification, onRequest },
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
    peer.failAll(new Error('dsh 进程已退出'));
    onExit(code, extra);
    // 该目录最后一个 dsh 进程退出：撕掉沙箱留下的标记并注销待清单；失败不影响任务（留在待清单里，下次退出或下次启动再试）。
    // 撕的过程中又有新 dsh 进程进了这个目录就不注销，免得它留下的标记没人管
    if (release()) {
      void clearDshSandboxMarks(cwd).then(
        () => {
          try {
            if (!liveDshCwds.has(dshSandboxKey(cwd))) unmarkDshSandboxDir(cwd, dataDir);
          } catch {
            /* 注销失败无妨：下次启动补清时发现没标记（none）再注销 */
          }
        },
        () => undefined,
      );
    }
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

async function closeProc(proc: DshProcess): Promise<void> {
  proc.guarded.child.stdin!.end();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([proc.closed.then(() => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(true), GRACEFUL_CLOSE_WAIT_MS)))]);
  clearTimeout(timer);
  if (timedOut) await proc.guarded.forceKillTree();
}

export class DshAdapter implements HarnessAdapter {
  public readonly harness = 'dsh' as const;
  public readonly supportsMultiProfile = false; // 跟随 DSH 桌面端的单一登录态

  public async startSession(opts: StartSessionOpts, generation: number, cb: AdapterCallbacks): Promise<RunningSessionHandle> {
    const state = newDshTurnState();
    const onUpdate = createDshUpdateHandler(generation, cb, state, opts.cwd);
    const onRequest = (method: string, params: unknown): unknown => {
      if (method !== 'session/request_permission') return undefined;
      // 实测请求里的 toolCall 只带 toolCallId：标题从先到的 tool_call 里找
      const call = (params as { toolCall?: { toolCallId?: unknown; title?: unknown; rawInput?: unknown } } | null)?.toolCall;
      const known = state.tools.get(String(call?.toolCallId ?? ''))?.title;
      const title = typeof call?.title === 'string' && call.title ? call.title : (known ?? 'tool');
      const detail = call?.rawInput !== undefined ? truncateText(JSON.stringify(call.rawInput), DETAIL_CHARS).text : undefined;
      // 工具名单独用“授权”：同名会被面板合并进进行中的那一步，拒绝原因就看不到了
      cb.onActivity(generation, `已拒绝越界操作：${title}（超出工作目录，AgentHub 不放行）`, '授权', 'failed', detail);
      return answerDshPermission(params);
    };
    let expectedExit = false;
    let handshakeError: string | undefined;
    const cwd = dshCwd(opts.cwd);
    const proc = spawnDsh(cwd, onUpdate, onRequest, (code, extra) => {
      const tail = [proc.stderrTail(), handshakeError, extra].filter(Boolean).join('\n').trim();
      cb.onProcessExited(generation, code, expectedExit, tail || undefined);
    });
    const { peer, guarded } = proc;

    const ready = (async () => {
      await peer.request('initialize', { protocolVersion: 1, clientCapabilities: CLIENT_CAPABILITIES }, HANDSHAKE_TIMEOUT_MS);
      let r: { sessionId?: string; configOptions?: unknown };
      if (opts.resumeSessionId) {
        r = (await peer.request<typeof r>('session/resume', { sessionId: opts.resumeSessionId, cwd, mcpServers: [] }, HANDSHAKE_TIMEOUT_MS)) ?? {};
        state.sessionId = opts.resumeSessionId;
      } else {
        r = await peer.request<typeof r>('session/new', { cwd, mcpServers: [] }, HANDSHAKE_TIMEOUT_MS);
        if (typeof r?.sessionId !== 'string' || r.sessionId === '') throw new Error('session/new 没返回会话号');
        state.sessionId = r.sessionId;
      }
      let configOptions = r.configOptions;
      rememberModels(configOptions);
      // 续聊保持会话自己的模型，只套用明确指定的；新会话没指定就跟随桌面端默认
      const desktop = opts.resumeSessionId ? null : readDesktopDefaultModel();
      for (const u of dshConfigUpdates(configOptions, opts.model, opts.effort, desktop)) {
        // 失败只告知，不中断会话
        await peer.request<{ configOptions?: unknown }>('session/set_config_option', { sessionId: state.sessionId, ...u }, HANDSHAKE_TIMEOUT_MS).then(
          (res) => {
            if (res?.configOptions) configOptions = res.configOptions;
          },
          (e: Error) => cb.onActivity(generation, `设置 ${u.configId}=${u.value} 失败：${e.message}`, 'set_config_option', 'failed'),
        );
      }
      cb.onSessionReady(generation, state.sessionId);
      const info = dshRuntimeInfo(configOptions);
      if (info.model || info.effort) cb.onRuntimeInfo?.(generation, info);
    })();
    ready.catch((err: Error) => {
      handshakeError = `DeepSeek Harness 握手失败：${dshErrorText(err)}`;
      void guarded.forceKillTree();
    });

    // session/prompt 的响应就是回合结束；不 await 它，回合结束经 settleDshTurn 上报
    const sendTurn = async (prompt: string): Promise<void> => {
      await ready;
      state.messages = [];
      state.tools.clear();
      peer
        .request<{ stopReason?: string }>('session/prompt', { sessionId: state.sessionId, prompt: [{ type: 'text', text: prompt }] }, PROMPT_TIMEOUT_MS)
        .then(
          (res) => settleDshTurn(generation, cb, state, res ?? {}),
          (err: Error) => {
            if (err instanceof RpcError) {
              settleDshTurn(generation, cb, state, err);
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

    sendTurn(opts.initialPrompt).catch(() => void guarded.forceKillTree());
    return handle;
  }

  /** ACP 不支持 session/load：直接解析 DSH 的会话日志（只读）。 */
  public async readHistory(opts: { cwd: string; sessionId: string; profileDir?: string }): Promise<TranscriptMessage[]> {
    const file = findDshSessionLog(dshHome(), opts.sessionId);
    if (!file) throw new Error(`找不到 DeepSeek Harness 会话 ${opts.sessionId} 的日志（${path.join(dshHome(), 'sessions')}）`);
    return dshLogToTranscript(readDshSessionLog(file));
  }

  public async listModels(): Promise<ModelOption[]> {
    return knownModels.map((m) => ({ ...m, efforts: [...m.efforts] }));
  }
}
