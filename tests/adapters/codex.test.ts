// Codex 适配器纯逻辑：TOML 小节严格匹配、启动参数、app-server 通知翻译、thread/read 映射、attach 规格。
// 通知形状取自 codex-cli 0.174.0 实测（.local/probes/s7-codex-result.json）与 .local/codex-schema/。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeAttachFixture } from '../helpers.js';
import { buildCodexArgs, CodexAdapter, turnStartParams, codexThreadToTranscript, createCodexEventHandler, findDisabledMcpSections, hasMcpSection, type CodexTurnState } from '../../src/adapters/codex.js';
import type { AdapterCallbacks } from '../../src/adapters/adapter.js';

function recorder() {
  const calls: Array<[string, ...unknown[]]> = [];
  const rec = (name: string) => (...args: unknown[]) => void calls.push([name, ...args.slice(1)]);
  const cb: AdapterCallbacks = {
    onSessionReady: rec('session'),
    onTextDelta: rec('delta'),
    onActivity: rec('activity'),
    onFileTouched: rec('file'),
    onTurnCompleted: rec('done'),
    onQuotaExhausted: rec('quota'),
    onProcessExited: rec('exit'),
  };
  return { cb, calls };
}

test('hasMcpSection / findDisabledMcpSections：只认 [mcp_servers.lmss] 与过渡期 [mcp_servers.agenthub] 小节，不误命中项目信任节或同名前缀', () => {
  const yesLmss = ['[mcp_servers.lmss]', '  [ mcp_servers . "lmss" ]  # 注释', "[mcp_servers.'lmss']", '[mcp_servers.lmss.env]', 'x = 1\n[mcp_servers.lmss]\ncommand = "node"'];
  const noLmss = [
    "[projects.'d:\\code\\lmss']\ntrust_level = \"trusted\"",
    '[mcp_servers.lmss2]',
    '[mcp_servers.other]\nname = "lmss"',
    '# [mcp_servers.lmss]',
    'mcp_servers_lmss = true',
    '',
  ];
  for (const t of yesLmss) {
    assert.equal(hasMcpSection(t, 'lmss'), true, t);
    assert.deepEqual(findDisabledMcpSections(t), ['lmss'], t);
  }
  for (const t of noLmss) {
    assert.equal(hasMcpSection(t, 'lmss'), false, t);
    assert.deepEqual(findDisabledMcpSections(t), [], t);
  }
  assert.deepEqual(findDisabledMcpSections('[mcp_servers.agenthub]\ncommand = "node"'), ['agenthub']);
  assert.deepEqual(findDisabledMcpSections('[mcp_servers.lmss]\n[mcp_servers.agenthub]'), ['lmss', 'agenthub']);
});

test('buildCodexArgs：仅在小节存在时加 -c mcp_servers.<name>.enabled=false（C2：无小节时传会 exit 1）', () => {
  assert.deepEqual(buildCodexArgs([]), ['app-server', '--stdio']);
  assert.deepEqual(buildCodexArgs(['lmss']), ['-c', 'mcp_servers.lmss.enabled=false', 'app-server', '--stdio']);
  assert.deepEqual(buildCodexArgs(['lmss', 'agenthub']), ['-c', 'mcp_servers.lmss.enabled=false', '-c', 'mcp_servers.agenthub.enabled=false', 'app-server', '--stdio']);
});

function handler() {
  const { cb, calls } = recorder();
  const state: CodexTurnState = { activeTurnId: null, turnText: '' };
  return { on: createCodexEventHandler(3, cb, 'd:\\work', state), calls, state };
}

test('正常回合：turn/started 记回合号，delta 逐段上屏，turn/completed 取 final_answer 文本', () => {
  const h = handler();
  h.on('turn/started', { threadId: 'th', turn: { id: 't1' } });
  assert.equal(h.state.activeTurnId, 't1');
  h.on('item/agentMessage/delta', { threadId: 'th', turnId: 't1', itemId: 'm', delta: 'MAN' });
  h.on('item/agentMessage/delta', { threadId: 'th', turnId: 't1', itemId: 'm', delta: 'GO-3' });
  h.on('turn/completed', {
    threadId: 'th',
    turn: { id: 't1', status: 'completed', error: null, items: [{ type: 'agentMessage', text: '想一想', phase: 'commentary' }, { type: 'agentMessage', text: 'MANGO-3', phase: 'final_answer' }] },
  });
  assert.deepEqual(h.calls, [['delta', 'MAN'], ['delta', 'GO-3'], ['done', 'MANGO-3', 'success']]);
  assert.equal(h.state.activeTurnId, null);
});

test('工具：命令执行报活动（非零退出码算失败）；fileChange 完成后记改动文件（相对路径按 cwd 解析并规范化）', () => {
  const h = handler();
  h.on('item/started', { item: { type: 'commandExecution', command: 'npm test', status: 'inProgress' } });
  h.on('item/completed', { item: { type: 'commandExecution', command: 'npm test', status: 'completed', exitCode: 1 } });
  h.on('item/completed', { item: { type: 'fileChange', status: 'completed', changes: [{ path: 'src\\a.ts', kind: { type: 'update' } }, { path: 'D:/work/b.ts', kind: { type: 'add' } }] } });
  h.on('item/completed', { item: { type: 'fileChange', status: 'failed', changes: [{ path: 'c.ts', kind: { type: 'add' } }] } });
  assert.deepEqual(h.calls.map((c) => c.slice(0, 4)), [
    ['activity', '执行命令 npm test', 'shell', 'started'],
    ['activity', '执行命令 npm test', 'shell', 'failed'],
    ['activity', '修改文件 2 个', 'apply_patch', 'completed'],
    ['file', 'd:\\work\\src\\a.ts'],
    ['file', 'd:\\work\\b.ts'],
    ['activity', '修改文件 1 个', 'apply_patch', 'failed'],
  ]);
});

test('额度用尽：turn 失败且 codexErrorInfo 属额度类 → onQuotaExhausted；会重试的 error 通知不算；其他失败 / 打断按回合结束上报', () => {
  {
    const h = handler();
    h.on('error', { error: { message: 'busy', codexErrorInfo: 'serverOverloaded' }, willRetry: true, threadId: 'th', turnId: 't' });
    h.on('turn/completed', { turn: { id: 't', status: 'completed', items: [{ type: 'agentMessage', text: 'ok' }] } });
    assert.deepEqual(h.calls, [['done', 'ok', 'success']], '会重试的错误不影响最终成功');
  }
  for (const info of ['usageLimitExceeded', 'rateLimitExceeded', 'serverOverloaded']) {
    const h = handler();
    h.on('turn/completed', { turn: { id: 't', status: 'failed', items: [], error: { message: 'limit', codexErrorInfo: info } } });
    assert.equal(h.calls[0]![0], 'quota', info);
  }
  {
    const h = handler();
    h.on('turn/completed', { turn: { id: 't', status: 'failed', items: [], error: { message: 'sandbox denied', codexErrorInfo: 'sandboxError' } } });
    assert.deepEqual(h.calls, [['done', '[Codex 回合以错误结束：sandbox denied]', 'error']]);
  }
  {
    const h = handler();
    h.on('item/agentMessage/delta', { delta: '1\n2\n' });
    h.on('turn/completed', { turn: { id: 't', status: 'interrupted', items: [] } });
    assert.deepEqual(h.calls.at(-1), ['done', '[Codex 回合被打断]\n1\n2', 'cancelled']);
  }
});

test('turnStartParams：effort 只放在 turn/start（schema TurnStartParams.effort）；未指定不带该字段', () => {
  assert.deepEqual(turnStartParams('th', '干活', 'medium'), { threadId: 'th', input: [{ type: 'text', text: '干活' }], serviceTier: 'default', effort: 'medium' });
  assert.deepEqual(turnStartParams('th', '干活'), { threadId: 'th', input: [{ type: 'text', text: '干活' }], serviceTier: 'default' });
});

test('finalText 只认本轮最终 agentMessage：turn.items 为空时，中间 commentary 的流式增量不混进结论', () => {
  const done = { turn: { id: 't', status: 'completed', items: [], itemsView: 'notLoaded' } };
  {
    const h = handler();
    h.on('item/agentMessage/delta', { itemId: 'c', delta: '我先看看目录。' });
    h.on('item/completed', { item: { type: 'agentMessage', id: 'c', text: '我先看看目录。', phase: 'commentary' } });
    h.on('item/agentMessage/delta', { itemId: 'f', delta: '改好了' });
    h.on('item/completed', { item: { type: 'agentMessage', id: 'f', text: '改好了', phase: 'final_answer' } });
    h.on('turn/completed', done);
    assert.deepEqual(h.calls.at(-1), ['done', '改好了', 'success']);
    // 下一回合不带上一回合的残留
    h.on('item/agentMessage/delta', { itemId: 'n', delta: '第二轮' });
    h.on('turn/completed', done);
    assert.deepEqual(h.calls.at(-1), ['done', '第二轮', 'success']);
  }
  {
    const h = handler(); // 没有 phase 标记：取最后一条消息
    h.on('item/agentMessage/delta', { itemId: 'a', delta: '过程说明' });
    h.on('item/agentMessage/delta', { itemId: 'b', delta: '结' });
    h.on('item/agentMessage/delta', { itemId: 'b', delta: '论' });
    h.on('turn/completed', done);
    assert.deepEqual(h.calls.at(-1), ['done', '结论', 'success']);
  }
});

test('不是当前回合的 turn/completed 被忽略', () => {
  const h = handler();
  h.on('turn/started', { turn: { id: 'cur' } });
  h.on('turn/completed', { turn: { id: 'old', status: 'completed', items: [{ type: 'agentMessage', text: '旧' }] } });
  assert.deepEqual(h.calls, []);
});

test('codexThreadToTranscript：用户 / 助手 / 推理 / 命令 / 改文件映射为统一历史', () => {
  const msgs = codexThreadToTranscript({
    turns: [
      {
        items: [
          { type: 'userMessage', content: [{ type: 'text', text: '记住 MANGO-3' }] },
          { type: 'reasoning', summary: ['先想想'], content: [] },
          { type: 'commandExecution', command: 'dir', aggregatedOutput: 'a.txt', exitCode: 0 },
          { type: 'fileChange', status: 'completed', changes: [{ path: 'a.ts' }] },
          { type: 'agentMessage', text: 'MANGO-3' },
        ],
      },
    ],
  });
  assert.deepEqual(msgs[0], { role: 'user', blocks: [{ type: 'text', text: '记住 MANGO-3' }] });
  assert.deepEqual(msgs[1], { role: 'assistant', blocks: [{ type: 'thinking', text: '先想想' }] });
  assert.equal(msgs[2]!.blocks[0]!.type, 'tool_use');
  assert.deepEqual(msgs.at(-1), { role: 'assistant', blocks: [{ type: 'text', text: 'MANGO-3' }] });
  assert.deepEqual(codexThreadToTranscript(null), []);
});

test('buildAttachSpec：原生 codex.exe resume <threadId>，全自动 + 工作区可写，注入 LMSS_CHILD=1 与 profile 的 CODEX_HOME', { skip: process.platform !== 'win32' }, async (t) => {
  const { dir, exe, lookupEnv } = await makeAttachFixture(t, 'codex.exe');
  const spec = new CodexAdapter().buildAttachSpec({ taskId: '4', cwd: 'd:\\w', sessionId: 'th-1', profileDir: dir }, lookupEnv);
  assert.equal(spec.exe, exe);
  assert.deepEqual(spec.args.slice(-6), ['resume', 'th-1', '-a', 'never', '-s', 'workspace-write']);
  assert.deepEqual(spec.envExtra, { LMSS_CHILD: '1', CODEX_HOME: dir });
  assert.equal(new CodexAdapter().supportsMultiProfile, true);
});
