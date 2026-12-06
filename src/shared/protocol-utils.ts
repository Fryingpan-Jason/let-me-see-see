// 蓝图 #3 · Layer 0：流式 JSON 行切分、容错解析、长文本截断、子进程干净环境、MSVC 参数转义基准。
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
 * 子进程不得继承的 API Key 类变量：AgentHub 只经各家订阅登录态驱动官方进程，
 * 残留的 Key 会让官方 CLI 静默改走 API 计费账号（decisions.md 第 6 行）。
 */
export const STRIPPED_CHILD_ENV_KEYS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
];

/**
 * 基于副本构造子进程环境（绝不修改 baseEnv / process.env）：
 * 删除 API Key 类变量 → 合并 extra → 最后强制 AGENTHUB_CHILD="1"（extra 也无法覆盖）。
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
  deleteKeyCaseInsensitive(env, 'AGENTHUB_CHILD');
  env.AGENTHUB_CHILD = '1';
  return env;
}

function deleteKeyCaseInsensitive(env: NodeJS.ProcessEnv, key: string): void {
  const upper = key.toUpperCase();
  for (const k of Object.keys(env)) {
    if (k.toUpperCase() === upper) delete env[k];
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
