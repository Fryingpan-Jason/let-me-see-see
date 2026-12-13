import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  buildCleanChildEnv,
  createLineSplitter,
  escapeWinMsvcArg,
  isChildProcess,
  safeParseJsonLine,
  truncateText,
} from '../../src/shared/protocol-utils.js';

test('createLineSplitter：跨块拼行、CRLF、空行', () => {
  const lines: string[] = [];
  const feed = createLineSplitter((l) => lines.push(l));
  feed('{"a":1}\n{"b"');
  feed(':2}\r\n\n  \n{"c":3}');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
  feed('\n');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}']);
});

test('createLineSplitter：多字节 UTF-8 被劈在两个 Buffer 之间', () => {
  const lines: string[] = [];
  const feed = createLineSplitter((l) => lines.push(l));
  const bytes = Buffer.from('{"t":"中文😀"}\n', 'utf8');
  for (let i = 0; i < bytes.length; i++) feed(bytes.subarray(i, i + 1));
  assert.deepEqual(lines, ['{"t":"中文😀"}']);
});

test('safeParseJsonLine：好行与坏行（#49640 切碎）', () => {
  assert.deepEqual(safeParseJsonLine('{"type":"x"}'), { ok: true, value: { type: 'x' } });
  assert.deepEqual(safeParseJsonLine('{"type":"rate_li'), { ok: false, raw: '{"type":"rate_li' });
  assert.deepEqual(safeParseJsonLine('mit_event"}'), { ok: false, raw: 'mit_event"}' });
});

test('truncateText：不超限原样、超限截断、不劈代理对', () => {
  assert.deepEqual(truncateText('abc', 3), { text: 'abc', truncated: false });
  assert.deepEqual(truncateText('abcdef', 3), { text: 'abc', truncated: true });
  assert.deepEqual(truncateText('a😀b', 2), { text: 'a', truncated: true });
  assert.deepEqual(truncateText('abc', -1), { text: '', truncated: true });
});

test('isChildProcess：优先认 LMSS_CHILD=1，过渡期兼容旧 AGENTHUB_CHILD=1', () => {
  assert.equal(isChildProcess({}), false);
  assert.equal(isChildProcess({ LMSS_CHILD: '1' }), true);
  assert.equal(isChildProcess({ AGENTHUB_CHILD: '1' }), true);
  assert.equal(isChildProcess({ LMSS_CHILD: '0' }), false);
});

test('buildCleanChildEnv：不改入参、删 Key（不分大小写）、强制 LMSS_CHILD=1', () => {
  const base: NodeJS.ProcessEnv = {
    Path: 'C:\\bin',
    ANTHROPIC_API_KEY: 'sk-1',
    openai_api_key: 'sk-2',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-x',
    lmss_child: '0',
    KEEP: 'yes',
  };
  const snapshot = { ...base };
  const env = buildCleanChildEnv(base, { EXTRA: 'e', LMSS_CHILD: '0', path: 'D:\\bin' });
  assert.deepEqual(base, snapshot, '入参不得被修改');
  assert.equal(env.LMSS_CHILD, '1');
  assert.equal(env.KEEP, 'yes');
  assert.equal(env.EXTRA, 'e');
  assert.equal(env.path, 'D:\\bin');
  assert.equal(env.Path, undefined, 'extra 的 path 应取代 base 的 Path，而不是并存');
  const lowerKeys = Object.keys(env).map((k) => k.toLowerCase());
  assert.ok(!lowerKeys.includes('anthropic_api_key'));
  assert.ok(!lowerKeys.includes('openai_api_key'));
  assert.ok(!lowerKeys.includes('claude_code_oauth_token'));
  assert.equal(lowerKeys.filter((k) => k === 'lmss_child').length, 1);
});

test('buildCleanChildEnv：不修改 process.env', () => {
  const before = JSON.stringify(process.env);
  buildCleanChildEnv(process.env, { X_LMSS_TEST: '1' });
  assert.equal(JSON.stringify(process.env), before);
});

const ESCAPE_CASES: Array<[string, string]> = [
  ['', '""'],
  ['plain', 'plain'],
  ['a b', '"a b"'],
  ['C:\\dir\\', 'C:\\dir\\'],
  ['C:\\my dir\\', '"C:\\my dir\\\\"'],
  ['a"b', '"a\\"b"'],
  ['a\\"b', '"a\\\\\\"b"'],
  ['{"mcpServers":{}}', '"{\\"mcpServers\\":{}}"'],
  ['tab\there', '"tab\there"'],
];

test('escapeWinMsvcArg：基准用例', () => {
  for (const [input, expected] of ESCAPE_CASES) {
    assert.equal(escapeWinMsvcArg(input), expected, `输入 ${JSON.stringify(input)}`);
  }
});

test('escapeWinMsvcArg：经真实 Windows 命令行解析往返（node.exe 用 MSVC CRT 解析 argv）', { skip: process.platform !== 'win32' }, () => {
  const args = [
    '',
    'plain',
    'a b',
    'C:\\my dir\\',
    'a"b',
    'a\\"b',
    '\\\\server\\share\\',
    '{"mcpServers":{}}',
    'x & y | z % ^ ;',
    '中文 参数',
    '"',
    '\\',
    ' ',
  ];
  const script = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
  const r = spawnSync(process.execPath, ['-e', script, ...args].map(escapeWinMsvcArg), {
    windowsVerbatimArguments: true,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), args);
});
