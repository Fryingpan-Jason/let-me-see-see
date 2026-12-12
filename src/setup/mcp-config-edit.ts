// Layer 5：主控 MCP 配置文件纯字符串分类与无损编辑核心（JSON 保格式增改删 + Codex TOML 受管标记段字节级无损替换/剥离）。
// 允许导入：node:path。

import path from 'node:path';

export type HostConnectStatus =
  | 'not_detected'
  | 'not_connected'
  | 'connected'
  | 'stale'
  | 'connected_manual'
  | 'conflict_manual'
  | 'unreadable';

export interface McpExpectedTarget {
  nodeExe: string;
  mcpEntryJs: string;
}

export interface McpConfigClassification {
  status: Exclude<HostConnectStatus, 'not_detected'>;
  mcpConfigured: boolean;
  reason?: string;
}

export const CODEX_MANAGED_START = '# >>> lmss managed (do not edit inside markers)';
export const CODEX_MANAGED_END = '# <<< lmss managed';

const START_MARKER_RE = /^[ \t]*# >>> lmss managed\b/;
const END_MARKER_RE = /^[ \t]*# <<< lmss managed[ \t]*$/;

export function toForwardSlash(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Windows 路径等价判定：两边都必须是绝对路径（裸 "node" 返回 false），归一盘符大小写与正反斜杠后相等。 */
export function isSameWinPath(a: string, b: string): boolean {
  const ta = a.trim();
  const tb = b.trim();
  if (!path.win32.isAbsolute(ta) || !path.win32.isAbsolute(tb)) return false;
  return path.win32.resolve(ta).toLowerCase() === path.win32.resolve(tb).toLowerCase();
}

/** 判断 args 数组是否指向 lmss 自己的 MCP 入口（以 /dist/mcp/server.js 结尾或与当前 mcpEntryJs 等价）。 */
export function isLmssMcpArgs(args: unknown, expectedMcpEntryJs?: string): boolean {
  if (!Array.isArray(args)) return false;
  return args.some((item) => {
    if (typeof item !== 'string') return false;
    const norm = toForwardSlash(item.trim()).toLowerCase();
    if (norm.endsWith('/dist/mcp/server.js')) return true;
    return expectedMcpEntryJs !== undefined && isSameWinPath(item, expectedMcpEntryJs);
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface JsonFormatMeta {
  bom: boolean;
  indent: string;
  eol: '\r\n' | '\n';
  trailingNewline: boolean;
}

export function detectJsonFormat(rawText: string | null): JsonFormatMeta {
  if (rawText === null) {
    return { bom: false, indent: '  ', eol: '\n', trailingNewline: true };
  }
  const bom = rawText.charCodeAt(0) === 0xfeff;
  const body = bom ? rawText.slice(1) : rawText;
  const eol: '\r\n' | '\n' = body.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = /\r?\n$/.test(body);

  let indent = '  ';
  for (const line of body.split(/\r?\n/)) {
    const m = /^([ \t]+)\S/.exec(line);
    if (m?.[1]) {
      const ws = m[1];
      if (ws.startsWith('\t')) {
        indent = '\t';
      } else if (ws.startsWith('    ')) {
        indent = '    ';
      } else if (ws.startsWith('  ')) {
        indent = '  ';
      } else {
        indent = ws;
      }
      break;
    }
  }
  return { bom, indent, eol, trailingNewline };
}

function serializeWithFormat(root: Record<string, unknown>, fmt: JsonFormatMeta): string {
  let out = JSON.stringify(root, null, fmt.indent);
  if (fmt.eol === '\r\n') {
    out = out.replace(/\n/g, '\r\n');
  }
  if (fmt.trailingNewline) {
    out += fmt.eol;
  }
  if (fmt.bom) {
    out = '\uFEFF' + out;
  }
  return out;
}

/**
 * 分类 Claude (~/.claude.json) 或 Antigravity (~/.gemini/config/mcp_config.json) 的 JSON MCP 配置。
 * - rawText === null 表示文件不存在 → not_connected。
 * - JSON 损坏、顶层非对象、mcpServers 非对象 → unreadable。
 * - 存在 mcpServers.lmss 但 args 不含 /dist/mcp/server.js → conflict_manual。
 * - 指向 lmss 且 command/args 归一等于当前 expected → connected，否则 → stale。
 */
export function classifyJsonMcpConfig(
  rawText: string | null,
  expected: McpExpectedTarget,
): McpConfigClassification {
  if (rawText === null) {
    return { status: 'not_connected', mcpConfigured: false };
  }
  const body = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  let root: unknown;
  try {
    root = JSON.parse(body);
  } catch {
    return { status: 'unreadable', mcpConfigured: false, reason: 'JSON 格式无法解析' };
  }
  if (!isPlainObject(root)) {
    return { status: 'unreadable', mcpConfigured: false, reason: 'JSON 顶层不是对象' };
  }
  if (root.mcpServers !== undefined && !isPlainObject(root.mcpServers)) {
    return { status: 'unreadable', mcpConfigured: false, reason: 'mcpServers 字段不是对象' };
  }
  const servers = root.mcpServers;
  if (!servers || !Object.prototype.hasOwnProperty.call(servers, 'lmss')) {
    return { status: 'not_connected', mcpConfigured: false };
  }
  const entry = servers.lmss;
  if (!isPlainObject(entry)) {
    return { status: 'unreadable', mcpConfigured: true, reason: 'mcpServers.lmss 字段不是对象' };
  }
  if (!isLmssMcpArgs(entry.args, expected.mcpEntryJs)) {
    return {
      status: 'conflict_manual',
      mcpConfigured: true,
      reason: '已存在非 lmss 的同名 mcpServers.lmss 配置，不会覆盖或删除',
    };
  }
  const cmdOk = typeof entry.command === 'string' && isSameWinPath(entry.command, expected.nodeExe);
  const argsOk =
    Array.isArray(entry.args) &&
    entry.args.length === 1 &&
    typeof entry.args[0] === 'string' &&
    isSameWinPath(entry.args[0], expected.mcpEntryJs);
  if (cmdOk && argsOk) {
    return { status: 'connected', mcpConfigured: true };
  }
  return { status: 'stale', mcpConfigured: true, reason: '现有 lmss 路径已过期，需更新为当前路径' };
}

/**
 * 保格式增改 JSON 中的 mcpServers.lmss（保留原文件 BOM、缩进、EOL、末尾换行及其他全部顶层键与顺序）。
 * 遇到 unreadable 或 conflict_manual 直接抛错拒写。
 */
export function upsertJsonMcpLmss(
  rawText: string | null,
  expected: McpExpectedTarget,
  opts?: { slashPaths?: boolean },
): string {
  const cls = classifyJsonMcpConfig(rawText, expected);
  if (cls.status === 'unreadable' || cls.status === 'conflict_manual') {
    throw new Error(cls.reason ?? `配置文件处于 ${cls.status} 状态，已拒绝写入`);
  }
  const fmt = detectJsonFormat(rawText);
  const slashPaths = opts?.slashPaths ?? true;
  const root: Record<string, unknown> =
    rawText === null
      ? {}
      : (JSON.parse(rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText) as Record<string, unknown>);

  const servers: Record<string, unknown> = isPlainObject(root.mcpServers) ? { ...root.mcpServers } : {};
  servers.lmss = {
    command: slashPaths ? toForwardSlash(expected.nodeExe) : expected.nodeExe,
    args: [slashPaths ? toForwardSlash(expected.mcpEntryJs) : expected.mcpEntryJs],
  };
  root.mcpServers = servers;
  return serializeWithFormat(root, fmt);
}

/**
 * 保格式移除 JSON 中的 mcpServers.lmss（删后若 mcpServers 为空保留 {}，不触碰其他键）。
 * 若原文件不存在返回 null；若原本无 lmss 原样返回 rawText。
 */
export function removeJsonMcpLmss(
  rawText: string | null,
  expected: McpExpectedTarget,
): string | null {
  const cls = classifyJsonMcpConfig(rawText, expected);
  if (cls.status === 'unreadable' || cls.status === 'conflict_manual') {
    throw new Error(cls.reason ?? `配置文件处于 ${cls.status} 状态，已拒绝修改`);
  }
  if (rawText === null) return null;
  if (cls.status === 'not_connected') return rawText;

  const fmt = detectJsonFormat(rawText);
  const root = JSON.parse(rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText) as Record<string, unknown>;
  if (isPlainObject(root.mcpServers)) {
    const servers = { ...root.mcpServers };
    delete servers.lmss;
    root.mcpServers = servers;
  }
  return serializeWithFormat(root, fmt);
}

export function buildAgyConnectSnippet(nodeExe: string, mcpEntryJs: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        lmss: {
          command: toForwardSlash(nodeExe),
          args: [toForwardSlash(mcpEntryJs)],
        },
      },
    },
    null,
    2,
  );
}

// ---- Codex config.toml 分类与受管标记段无损编辑 ----

interface ScannedLine {
  start: number;
  text: string;
  eol: '\r\n' | '\n' | '';
  end: number;
}

function scanLines(body: string): ScannedLine[] {
  const lines: ScannedLine[] = [];
  let pos = 0;
  while (pos < body.length) {
    const nl = body.indexOf('\n', pos);
    if (nl === -1) {
      lines.push({ start: pos, text: body.slice(pos), eol: '', end: body.length });
      break;
    }
    if (nl > pos && body.charCodeAt(nl - 1) === 13) {
      lines.push({ start: pos, text: body.slice(pos, nl - 1), eol: '\r\n', end: nl + 1 });
    } else {
      lines.push({ start: pos, text: body.slice(pos, nl), eol: '\n', end: nl + 1 });
    }
    pos = nl + 1;
  }
  return lines;
}

function findMarkerPair(
  lines: readonly ScannedLine[],
): { kind: 'none' } | { kind: 'invalid' } | { kind: 'valid'; startIdx: number; endIdx: number } {
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!.text;
    if (START_MARKER_RE.test(text)) starts.push(i);
    if (END_MARKER_RE.test(text)) ends.push(i);
  }
  if (starts.length === 0 && ends.length === 0) return { kind: 'none' };
  if (starts.length !== 1 || ends.length !== 1 || starts[0]! >= ends[0]!) {
    return { kind: 'invalid' };
  }
  return { kind: 'valid', startIdx: starts[0]!, endIdx: ends[0]! };
}

const TOML_LMSS_TABLE_RE =
  /^[ \t]*\[\[?[ \t]*mcp_servers[ \t]*\.[ \t]*(?:lmss(?![A-Za-z0-9_-])|"lmss"|'lmss')[ \t]*(?:\]|\.)/;
const TOML_MCP_SERVERS_ROOT_TABLE_RE = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\][ \t]*(?:#.*)?$/;
const TOML_ROOT_DOTTED_LMSS_RE =
  /^[ \t]*mcp_servers[ \t]*\.[ \t]*(?:lmss(?![A-Za-z0-9_-])|"lmss"|'lmss')[ \t]*(?:\.|=)/;
const TOML_SUBKEY_LMSS_RE = /^[ \t]*(?:lmss(?![A-Za-z0-9_-])|"lmss"|'lmss')[ \t]*(?:\.|=)/;

function hasOutsideLmssDefinition(
  lines: readonly ScannedLine[],
  skipRange: { startIdx: number; endIdx: number } | null,
): boolean {
  let scope: 'root' | 'mcp_servers' | 'other' = 'root';
  for (let i = 0; i < lines.length; i++) {
    if (skipRange && i >= skipRange.startIdx && i <= skipRange.endIdx) continue;
    const text = lines[i]!.text;
    const trimmed = text.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('[')) {
      if (TOML_LMSS_TABLE_RE.test(text)) return true;
      scope = TOML_MCP_SERVERS_ROOT_TABLE_RE.test(text) ? 'mcp_servers' : 'other';
      continue;
    }
    if (scope === 'root' && TOML_ROOT_DOTTED_LMSS_RE.test(text)) return true;
    if (scope === 'mcp_servers' && TOML_SUBKEY_LMSS_RE.test(text)) return true;
  }
  return false;
}

function parseTomlStringLiteral(raw: string): { value: string; rest: string } | null {
  const s = raw.trimStart();
  if (s.startsWith("'")) {
    const close = s.indexOf("'", 1);
    if (close === -1) return null;
    return { value: s.slice(1, close), rest: s.slice(close + 1) };
  }
  if (s.startsWith('"')) {
    let out = '';
    let i = 1;
    while (i < s.length) {
      const ch = s[i]!;
      if (ch === '"') {
        return { value: out, rest: s.slice(i + 1) };
      }
      if (ch === '\\') {
        i += 1;
        if (i >= s.length) return null;
        const esc = s[i]!;
        switch (esc) {
          case '\\':
          case '"':
            out += esc;
            break;
          case 'n':
            out += '\n';
            break;
          case 'r':
            out += '\r';
            break;
          case 't':
            out += '\t';
            break;
          case 'u': {
            const hex = s.slice(i + 1, i + 5);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
            out += String.fromCodePoint(Number.parseInt(hex, 16));
            i += 4;
            break;
          }
          case 'U': {
            const hex = s.slice(i + 1, i + 9);
            if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
            out += String.fromCodePoint(Number.parseInt(hex, 16));
            i += 8;
            break;
          }
          default:
            return null;
        }
      } else {
        out += ch;
      }
      i += 1;
    }
    return null;
  }
  return null;
}

function isOnlyWhitespaceOrComment(rest: string): boolean {
  const t = rest.trimStart();
  return t === '' || t.startsWith('#');
}

function parseTomlSingleStringValue(raw: string): string | null {
  const parsed = parseTomlStringLiteral(raw);
  if (!parsed || !isOnlyWhitespaceOrComment(parsed.rest)) return null;
  return parsed.value;
}

function parseTomlStringArrayValue(raw: string): string[] | null {
  let s = raw.trimStart();
  if (!s.startsWith('[')) return null;
  s = s.slice(1);
  const items: string[] = [];
  for (;;) {
    s = s.trimStart();
    if (s.startsWith(']')) {
      return isOnlyWhitespaceOrComment(s.slice(1)) ? items : null;
    }
    const elem = parseTomlStringLiteral(s);
    if (!elem) return null;
    items.push(elem.value);
    s = elem.rest.trimStart();
    if (s.startsWith(',')) {
      s = s.slice(1);
      continue;
    }
    if (s.startsWith(']')) {
      return isOnlyWhitespaceOrComment(s.slice(1)) ? items : null;
    }
    return null;
  }
}

const TOML_EXACT_LMSS_HEADER_RE =
  /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:lmss|"lmss"|'lmss')[ \t]*\][ \t]*(?:#.*)?$/;
const TOML_SUB_LMSS_HEADER_RE =
  /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:lmss|"lmss"|'lmss')[ \t]*\./;

export function buildCodexConnectSnippet(nodeExe: string, mcpEntryJs: string): string {
  const escapedNode = nodeExe.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const argLiteral = mcpEntryJs.includes("'")
    ? `"${mcpEntryJs.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : `'${mcpEntryJs}'`;
  return `[mcp_servers.lmss]\ncommand = "${escapedNode}"\nargs = [${argLiteral}]\nenv_vars = ["LMSS_CHILD"]`;
}

function formatCodexManagedBlock(expected: McpExpectedTarget, eol: '\r\n' | '\n'): string {
  const snippet = buildCodexConnectSnippet(expected.nodeExe, expected.mcpEntryJs).replace(/\n/g, eol);
  return `${CODEX_MANAGED_START}${eol}${snippet}${eol}${CODEX_MANAGED_END}`;
}

/**
 * 分类 Codex (~/.codex/config.toml)：
 * - 标记不配对或多段 → unreadable；
 * - 标记外含 mcp_servers.lmss：若同时有标记段 → unreadable，无标记段 → connected_manual；
 * - 有唯一合法标记段：核对 command 与 args，匹配 → connected，否则 → stale。
 */
export function classifyCodexTomlConfig(
  rawText: string | null,
  expected: McpExpectedTarget,
): McpConfigClassification {
  if (rawText === null) {
    return { status: 'not_connected', mcpConfigured: false };
  }
  const body = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const lines = scanLines(body);
  const marker = findMarkerPair(lines);
  if (marker.kind === 'invalid') {
    return { status: 'unreadable', mcpConfigured: true, reason: 'config.toml 中的 lmss 标记段不完整或重复' };
  }

  const outsideFound = hasOutsideLmssDefinition(
    lines,
    marker.kind === 'valid' ? { startIdx: marker.startIdx, endIdx: marker.endIdx } : null,
  );
  if (outsideFound) {
    if (marker.kind === 'valid') {
      return {
        status: 'unreadable',
        mcpConfigured: true,
        reason: 'config.toml 在标记段内外同时存在 [mcp_servers.lmss] 定义',
      };
    }
    return { status: 'connected_manual', mcpConfigured: true };
  }

  if (marker.kind === 'none') {
    return { status: 'not_connected', mcpConfigured: false };
  }

  let sawLmssTable = false;
  let inLmssTable = false;
  let parsedCommand: string | null = null;
  let parsedArgs: string[] | null = null;

  for (let i = marker.startIdx + 1; i < marker.endIdx; i++) {
    const text = lines[i]!.text;
    const trimmed = text.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('[')) {
      if (TOML_EXACT_LMSS_HEADER_RE.test(text)) {
        sawLmssTable = true;
        inLmssTable = true;
        continue;
      }
      if (TOML_SUB_LMSS_HEADER_RE.test(text)) {
        inLmssTable = false;
        continue;
      }
      return {
        status: 'unreadable',
        mcpConfigured: true,
        reason: 'config.toml 的 lmss 标记段内包含其他非 lmss 配置表',
      };
    }

    if (!inLmssTable) continue;
    const kv = /^([A-Za-z0-9_-]+)[ \t]*=[ \t]*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1]!;
    const valRaw = kv[2]!;
    if (key === 'command') {
      parsedCommand = parseTomlSingleStringValue(valRaw);
    } else if (key === 'args') {
      parsedArgs = parseTomlStringArrayValue(valRaw);
    }
  }

  if (!sawLmssTable) {
    return { status: 'stale', mcpConfigured: true, reason: 'lmss 标记段内缺少 [mcp_servers.lmss]' };
  }

  const cmdOk = parsedCommand !== null && isSameWinPath(parsedCommand, expected.nodeExe);
  const argsOk =
    parsedArgs !== null &&
    parsedArgs.length === 1 &&
    isSameWinPath(parsedArgs[0]!, expected.mcpEntryJs);

  if (cmdOk && argsOk) {
    return { status: 'connected', mcpConfigured: true };
  }
  return { status: 'stale', mcpConfigured: true, reason: '现有 lmss 标记段路径已过期，需更新为当前路径' };
}

/**
 * 从 TOML 字符串中精确剥离受管标记段（及追加该段时补的那一个前置空行），用于 remove 及写后逐字节相等校验。
 * 若不存在标记段则原样返回；若标记段不合法则抛错。
 */
export function stripCodexManagedBlock(rawText: string): string {
  const hasBom = rawText.charCodeAt(0) === 0xfeff;
  const bom = hasBom ? '\uFEFF' : '';
  const body = hasBom ? rawText.slice(1) : rawText;
  const lines = scanLines(body);
  const marker = findMarkerPair(lines);
  if (marker.kind === 'none') return rawText;
  if (marker.kind === 'invalid') {
    throw new Error('config.toml 中的 lmss 标记段不完整或重复');
  }

  let cutStart = lines[marker.startIdx]!.start;
  const cutEnd = lines[marker.endIdx]!.end;

  if (marker.startIdx > 0 && lines[marker.startIdx - 1]!.text === '') {
    cutStart = lines[marker.startIdx - 1]!.start;
  } else if (
    marker.startIdx > 0 &&
    lines[marker.endIdx]!.eol === '' &&
    marker.endIdx === lines.length - 1
  ) {
    const prev = lines[marker.startIdx - 1]!;
    cutStart = prev.end - prev.eol.length;
  }

  return bom + body.slice(0, cutStart) + body.slice(cutEnd);
}

/**
 * 在 Codex config.toml 中新增或原位更新受管标记段。
 * 段外字节 100% 零改动；遇到 unreadable / connected_manual / conflict_manual 抛错拒写。
 */
export function upsertCodexMcpLmss(rawText: string | null, expected: McpExpectedTarget): string {
  const cls = classifyCodexTomlConfig(rawText, expected);
  if (
    cls.status === 'unreadable' ||
    cls.status === 'connected_manual' ||
    cls.status === 'conflict_manual'
  ) {
    throw new Error(cls.reason ?? `config.toml 处于 ${cls.status} 状态，已拒绝写入`);
  }

  if (rawText === null) {
    return formatCodexManagedBlock(expected, '\n') + '\n';
  }

  const hasBom = rawText.charCodeAt(0) === 0xfeff;
  const bom = hasBom ? '\uFEFF' : '';
  const body = hasBom ? rawText.slice(1) : rawText;
  const eol: '\r\n' | '\n' = body.includes('\r\n') ? '\r\n' : '\n';
  const block = formatCodexManagedBlock(expected, eol);

  const lines = scanLines(body);
  const marker = findMarkerPair(lines);
  if (marker.kind === 'invalid') {
    throw new Error('config.toml 中的 lmss 标记段不完整或重复');
  }

  if (marker.kind === 'valid') {
    const startOffset = lines[marker.startIdx]!.start;
    const endLine = lines[marker.endIdx]!;
    return bom + body.slice(0, startOffset) + block + endLine.eol + body.slice(endLine.end);
  }

  if (body === '') {
    return bom + block + eol;
  }
  if (/\r?\n$/.test(body)) {
    return bom + body + eol + block + eol;
  }
  return bom + body + eol + block;
}

/**
 * 从 Codex config.toml 中移除受管标记段（段外字节逐字节保持不变）。
 * 若文件不存在返回 null；若无标记段原样返回 rawText。
 */
export function removeCodexMcpLmss(
  rawText: string | null,
  expected: McpExpectedTarget,
): string | null {
  const cls = classifyCodexTomlConfig(rawText, expected);
  if (
    cls.status === 'unreadable' ||
    cls.status === 'connected_manual' ||
    cls.status === 'conflict_manual'
  ) {
    throw new Error(cls.reason ?? `config.toml 处于 ${cls.status} 状态，已拒绝修改`);
  }
  if (rawText === null) return null;
  if (cls.status === 'not_connected') return rawText;
  return stripCodexManagedBlock(rawText);
}
