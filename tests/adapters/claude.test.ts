// Claude 适配器纯逻辑：参数组装、stream-json → 回调翻译、历史消息映射、extractLatestAssistantText。
// 行样例取自 C3 实测（.local/probes/c3-raw.jsonl）与阶段 1 打断实测（.local/probe2_interrupt.log）的真实形状。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeAttachFixture } from '../helpers.js';
import { ClaudeAdapter, buildClaudeArgs, createClaudeStreamParser, toTranscriptMessage, userTurnLine } from '../../src/adapters/claude.js';
import { extractLatestAssistantText, type AdapterCallbacks } from '../../src/adapters/adapter.js';
import { safeParseJsonLine } from '../../src/shared/protocol-utils.js';

function recorder(): { cb: AdapterCallbacks; calls: Array<[string, ...unknown[]]> } {
  const calls: Array<[string, ...unknown[]]> = [];
  const rec = (name: string) => (...args: unknown[]) => void calls.push([name, ...args]);
  return {
    calls,
    cb: {
      onSessionReady: rec('session'),
      onTextDelta: rec('delta'),
      onActivity: rec('activity'),
      onFileTouched: rec('file'),
      onTurnCompleted: rec('done'),
      onQuotaExhausted: rec('quota'),
      onProcessExited: rec('exit'),
    },
  };
}

const SID = '77caaabf-8ed5-4d11-b057-25fd9775d3d9';
const init = { type: 'system', subtype: 'init', session_id: SID, model: 'claude-opus-5-5', apiKeySource: 'none' };
const delta = (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, session_id: SID });
const allowed = { type: 'rate_limit_event', session_id: SID, rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1796596800 } };
const success = (result: string) => ({ type: 'result', subtype: 'success', is_error: false, result, session_id: SID, terminal_reason: 'completed' });

test('参数：全自动 + 继承 MCP 配置+ 新会话 / resume；prompt 绝不进参数', () => {
  const fresh = buildClaudeArgs(SID, false, 'opus');
  assert.deepEqual(fresh.slice(0, 2), ['-p', '--input-format']);
  assert.ok(fresh.includes('--dangerously-skip-permissions'));
  assert.ok(fresh.includes('--forward-subagent-text'));
  const image = { file: 'test.png', data: 'AA==', mimeType: 'image/png' };
  assert.deepEqual(JSON.parse(userTurnLine('Look', [image])).message.content[1], { type: 'image', source: { type: 'base64', data: 'AA==', media_type: 'image/png' } });
  assert.ok(!fresh.includes('--mcp-config') && !fresh.includes('--strict-mcp-config'));
  assert.deepEqual(fresh.slice(-4), ['--session-id', SID, '--model', 'opus']);
  assert.deepEqual(buildClaudeArgs(SID, false, 'opus', 'medium').slice(-4), ['--model', 'opus', '--effort', 'medium']);
  assert.ok(!buildClaudeArgs(SID, false).includes('--effort'), '未指定 effort 不传');
  const resumed = buildClaudeArgs(SID, true);
  assert.deepEqual(resumed.slice(-2), ['--resume', SID]);
  assert.ok(!resumed.includes('--session-id'));
  assert.deepEqual(JSON.parse(userTurnLine('第一行\n"引号"')), { type: 'user', message: { role: 'user', content: '第一行\n"引号"' } });
});

test('buildAttachSpec：交互式接手也全自动（--dangerously-skip-permissions）并注入 LMSS_CHILD=1', { skip: process.platform !== 'win32' }, async (t) => {
  const { exe, lookupEnv } = await makeAttachFixture(t, 'claude.exe');
  const spec = new ClaudeAdapter().buildAttachSpec({ taskId: '3', cwd: 'd:\\work', sessionId: SID }, lookupEnv);
  assert.deepEqual(spec.args, ['--dangerously-skip-permissions', '--resume', SID]);
  assert.equal(spec.exe, exe);
  assert.deepEqual(spec.envExtra, { LMSS_CHILD: '1' });
  assert.equal(spec.cwd, 'd:\\work');
});

test('正常回合：init 报 session、text_delta 逐段上屏、result 结束回合（取 result 文本）', () => {
  const { cb, calls } = recorder();
  const parse = createClaudeStreamParser(7, cb);
  for (const o of [init, { type: 'system', subtype: 'status', status: 'requesting' }, delta('O'), delta('K'),
    { type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } }, allowed, success('OK')]) parse(o);
  parse(init); // 同一进程重复 init 不重复上报
  assert.deepEqual(calls, [['session', 7, SID], ['delta', 7, 'O'], ['delta', 7, 'K'], ['done', 7, 'OK', 'success']]);
});

test('工具调用：报活动；只有写文件类工具记改动文件（路径规范化）；tool_result 报完成 / 失败', () => {
  const { cb, calls } = recorder();
  const parse = createClaudeStreamParser(1, cb);
  parse({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'D:/work/proj/src/a.ts', old_string: 'a', new_string: 'b' } },
    { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'D:/work/proj/README.md' } },
  ] } });
  parse({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, { type: 'tool_result', tool_use_id: 't2', content: 'x', is_error: true }] } });
  assert.deepEqual(calls.map((c) => c.slice(0, 4)), [
    ['activity', 1, 'D:/work/proj/src/a.ts', 'Edit'],
    ['file', 1, 'd:\\work\\proj\\src\\a.ts'],
    ['activity', 1, 'D:/work/proj/README.md', 'Read'],
    ['activity', 1, '工具调用完成', undefined],
    ['activity', 1, '工具调用失败', undefined],
  ]);
});

test('命令时间线只展示工具说明，不把命令参数落进摘要', () => {
  const { cb, calls } = recorder();
  const parse = createClaudeStreamParser(1, cb);
  parse({ type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'Bash', input: { command: 'echo private', description: '检查输出' } },
    { type: 'tool_use', name: 'Bash', input: { command: 'echo private' } },
  ] } });
  assert.deepEqual(calls.map((c) => c[2]), ['检查输出', '调用工具 Bash']);
});

test('打断后的 error_during_execution：照常作为回合结束上报（附错误说明），不误判额度用尽', () => {
  const { cb, calls } = recorder();
  const parse = createClaudeStreamParser(2, cb);
  parse({ type: 'control_response', response: { subtype: 'success', request_id: 'ah_1' } });
  parse({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', errors: ['[ede_diagnostic] stop_reason=tool_use'] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]![0], 'done');
  assert.match(String(calls[0]![2]), /^\[Claude 回合以错误结束：error_during_execution：\[ede_diagnostic\]/);
  assert.equal(calls[0]![3], 'error');
  // 撞上轮数上限：没写完，不算出错（#4）
  parse({ type: 'result', subtype: 'error_max_turns', is_error: true, result: '' });
  assert.equal(calls[1]![3], 'incomplete');
});

test('额度用尽：rate_limit_event status=rejected，或 is_error 结果里带 usage limit / 429 / overloaded', () => {
  {
    const { cb, calls } = recorder();
    const parse = createClaudeStreamParser(3, cb);
    parse({ ...allowed, rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1796596800 } });
    parse({ type: 'result', subtype: 'success', is_error: false, result: '' });
    assert.equal(calls[0]![0], 'quota');
    assert.match(String(calls[0]![2]), /five_hour.*2026-12-0/);
  }
  for (const text of ['Claude AI usage limit reached|1796596800', 'API Error: 429 rate_limit_error', 'API Error: 529 overloaded_error']) {
    const { cb, calls } = recorder();
    createClaudeStreamParser(4, cb)({ type: 'result', subtype: 'success', is_error: true, result: text });
    assert.equal(calls[0]![0], 'quota', text);
  }
  {
    const { cb, calls } = recorder();
    createClaudeStreamParser(5, cb)({ type: 'result', subtype: 'success', is_error: false, result: '文档里提到 429 状态码的含义是……' });
    assert.equal(calls[0]![0], 'done', '正常回复里出现 429 不算额度用尽');
  }
});

test('成功结果中引用限额文案不算额度用尽，独立的限额通知仍能识别', () => {
  const { cb, calls } = recorder();
  const parse = createClaudeStreamParser(5, cb);
  const text = '已修复 usage limit reached 文案的翻译问题';
  parse(success(text));
  assert.deepEqual(calls[0], ['done', 5, text, 'success']);
  parse(success('Claude AI usage limit reached|1796596800'));
  assert.equal(calls[1]?.[0], 'quota');
  parse(success('Usage limit reached'));
  assert.equal(calls[2]?.[0], 'quota');
});

test('result 无文本时退回本回合 assistant 文本；坏行（#49640 切碎）由 safeParseJsonLine 挡掉', () => {
  const { cb, calls } = recorder();
  const parse = createClaudeStreamParser(6, cb);
  parse({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '想想' }, { type: 'text', text: '答案' }] } });
  for (const line of ['{"type":"rate_li', 'mit_event"}']) {
    const r = safeParseJsonLine(line);
    if (r.ok) parse(r.value);
  }
  parse({ type: 'result', subtype: 'success', is_error: false });
  assert.deepEqual(calls, [['done', 6, '答案', 'success']]);
});

test('历史映射与 extractLatestAssistantText：跳过 thinking-only 与工具消息，取最后一条有文本的 assistant', () => {
  const msgs = [
    { type: 'user', message: { role: 'user', content: '暗号？' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'ALPHA-1' }] } },
    { type: 'user', message: { content: '/compact' } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '...' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'a.txt', is_error: false }] } },
  ].map((m) => toTranscriptMessage({ uuid: 'u', session_id: SID, parent_tool_use_id: null, parent_agent_id: null, ...m } as never));
  assert.deepEqual(msgs[0], { role: 'user', blocks: [{ type: 'text', text: '暗号？' }] });
  assert.deepEqual(msgs[4]!.blocks[0], { type: 'tool_use', toolName: 'Bash', detail: '{"command":"ls"}' });
  assert.equal(extractLatestAssistantText(msgs), 'ALPHA-1');
  assert.equal(extractLatestAssistantText([]), null);
});
