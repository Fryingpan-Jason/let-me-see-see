// Layer 0：流式 JSON 行切分、容错解析、长文本截断、子进程干净环境、MSVC 参数转义基准。
// 允许导入：无（Buffer、TextDecoder、NodeJS.ProcessEnv 均为全局）。

/**
 * 把任意切分的字节流还原成完整行（按 "\n" 切，去掉行尾 "\r"，跳过空行）。
 * 用流式 TextDecoder 处理跨块的多字节 UTF-8 字符。
 * 末尾没有换行的残余不会回调：三家协议都是以 "\n" 结尾的 NDJSON / JSONL。
 */
export function createLineSplitter(onLine: (line: string) => void): (chunk: Buffer | string) => void {
  const decoder = new TextDecoder('utf-8');
  let pending = '';
  return (chunk: Buffer | string): void => {
    pending += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let nl = pending.indexOf('\n');
    while (nl !== -1) {
      let line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.trim() !== '') onLine(line);
      nl = pending.indexOf('\n');
    }
  };
}

/** 单行 JSON 容错解析：坏行返回原文而不抛错（防 Claude #49640 rate_limit_event 切碎 NDJSON 导致整条流崩溃）。 */
export function safeParseJsonLine(line: string): { ok: true; value: unknown } | { ok: false; raw: string } {
  try {
    return { ok: true, value: JSON.parse(line) as unknown };
  } catch {
    return { ok: false, raw: line };
  }
}

/** 超过 maxChars（按 UTF-16 码元计）时截断；不把代理对劈成两半。 */
export function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxChars));
  if (text.length <= limit) return { text, truncated: false };
  let end = limit;
  const last = text.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

/**
 * 子进程不得继承的 API Key 类变量：let-me-see-see 只经各家订阅登录态驱动官方进程，
 * 残留的 Key 会让官方 CLI 静默改走 API 计费账号。
 */
export const STRIPPED_CHILD_ENV_KEYS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'DEEPSEEK_API_KEY', // dsh 先认环境变量里的密钥；去掉才走 DSH 自己保存的登录态
];

/** 判断当前进程是否处于子代理环境（优先认 LMSS_CHILD，过渡期兼容检测旧 AGENTHUB_CHILD）。 */
export function isChildProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.LMSS_CHILD === '1' || env.AGENTHUB_CHILD === '1';
}

/**
 * 基于副本构造子进程环境（绝不修改 baseEnv / process.env）：
 * 删除 API Key 类变量 → 合并 extra → 最后强制 LMSS_CHILD="1"（extra 也无法覆盖）。
 * Windows 环境变量名大小写不敏感，但普通对象敏感，所以按名字不分大小写去重。
 */
export function buildCleanChildEnv(baseEnv: NodeJS.ProcessEnv, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) env[k] = v;
  }
  for (const key of STRIPPED_CHILD_ENV_KEYS) deleteKeyCaseInsensitive(env, key);
  for (const [k, v] of Object.entries(extra ?? {})) {
    deleteKeyCaseInsensitive(env, k);
    env[k] = v;
  }
  deleteKeyCaseInsensitive(env, 'LMSS_CHILD');
  env.LMSS_CHILD = '1';
  return env;
}

function deleteKeyCaseInsensitive(env: NodeJS.ProcessEnv, key: string): void {
  const upper = key.toUpperCase();
  for (const k of Object.keys(env)) {
    if (k.toUpperCase() === upper) delete env[k];
  }
}

// ───────────────────────────── JSONL 请求 / 响应配对（Codex app-server 与 agy ACP 共用） ─────────────────────────────

export interface RpcErrorBody {
  code: number;
  message: string;
  data?: unknown;
}

export class RpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

export interface JsonRpcPeerOptions {
  /** true：每条消息带 "jsonrpc":"2.0"（agy ACP）；false：不带（Codex app-server，实测不接受该字段）。 */
  jsonrpc: boolean;
  onNotification: (method: string, params: unknown) => void;
  /** 对端发来的请求（如权限请求）；返回值作为 result，抛错或返回 undefined 则回 -32601。 */
  onRequest?: (method: string, params: unknown) => unknown;
}

/**
 * 传输无关的 JSON-RPC 风格对端：调用方把每个已解析对象交给 handle()，用 write 发出一行。
 * 纯逻辑、零导入，单测可直接驱动。
 */
export class JsonRpcPeer {
  private nextId = 1;
  private readonly pending = new Map<number | string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(
    private readonly write: (line: string) => void,
    private readonly opts: JsonRpcPeerOptions,
  ) {}

  public request<T = unknown>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时（${timeoutMs}ms 无响应）`));
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.(); // 超时计时不单独撑住进程（进程寿命由子进程与服务决定）
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        this.send({ id, method, ...(params !== undefined ? { params } : {}) });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  public notify(method: string, params?: unknown): void {
    this.send({ method, ...(params !== undefined ? { params } : {}) });
  }

  /** 进程退出等情况：让所有在等响应的请求立即失败。 */
  public failAll(err: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  public handle(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const m = raw as { id?: number | string; method?: unknown; params?: unknown; result?: unknown; error?: RpcErrorBody };
    const hasId = m.id !== undefined && m.id !== null;
    if (hasId && typeof m.method !== 'string') {
      const p = this.pending.get(m.id!);
      if (!p) return;
      this.pending.delete(m.id!);
      clearTimeout(p.timer);
      if (m.error) p.reject(new RpcError(m.error.code, m.error.message, m.error.data));
      else p.resolve(m.result);
      return;
    }
    if (typeof m.method !== 'string') return;
    if (hasId) {
      let result: unknown;
      try {
        result = this.opts.onRequest?.(m.method, m.params);
      } catch {
        result = undefined;
      }
      try {
        this.send(result === undefined ? { id: m.id, error: { code: -32601, message: `不支持的请求：${m.method}` } } : { id: m.id, result });
      } catch {
        /* 对端已关闭 stdin：忽略写失败，绝不让异常击穿 stdout 的 data 回调 */
      }
      return;
    }
    this.opts.onNotification(m.method, m.params);
  }

  private send(obj: Record<string, unknown>): void {
    this.write(JSON.stringify(this.opts.jsonrpc ? { jsonrpc: '2.0', ...obj } : obj));
  }
}

/**
 * 按 MSVC CRT / CommandLineToArgvW 规则转义单个参数。
 * 仅作 TS 侧基准对照与测试参考；真实转义在 native/job-guard.c 里做，并做端到端测试（S2）。
 * 规则：不含空白和双引号的非空参数原样返回；否则整体加双引号，
 * 紧挨双引号的反斜杠加倍再加一个转义反斜杠，末尾反斜杠加倍。
 */
export function escapeWinMsvcArg(arg: string): string {
  if (arg !== '' && !/[ \t\n\v"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
    } else {
      out += '\\'.repeat(backslashes) + ch;
    }
    backslashes = 0;
  }
  out += '\\'.repeat(backslashes * 2) + '"';
  return out;
}
