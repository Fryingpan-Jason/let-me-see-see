// agy 适配器纯逻辑：启动参数、ACP v2→v1 握手、session/update 翻译、假 end_turn 拦截、session/load 重放映射、attach 规格。
// 形状取自 agy 1.5.25 实测（.local/probes/s7-agy-result.json、.local/probe1_agy_codex.log）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { referenceAttachments, researchPrompt } from '../../src/infra/reference-images.js';
import { makeAttachFixture } from '../helpers.js';
import {
  acpReplayToTranscript,
  agyConfigUpdates,
  AgyAdapter,
  answerPermissionRequest,
  buildAgyArgs,
  checkAgyConfig,
  createAgyUpdateHandler,
  strictConfigBlock,
  initializeAcp,
  settleAgyTurn,
  type AgyTurnState,
} from '../../src/adapters/agy.js';
import { JsonRpcPeer } from '../../src/shared/protocol-utils.js';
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

const update = (sessionId: string, u: Record<string, unknown>) => ({ sessionId, update: u });

test('buildAgyArgs：固定 acp --stdio 全自动；开关打开才加 --include-default-customizations=false', () => {
  assert.deepEqual(buildAgyArgs(false), ['acp', '--stdio', '--dangerously-skip-permissions']);
  assert.deepEqual(buildAgyArgs(true), ['acp', '--stdio', '--dangerously-skip-permissions', '--include-default-customizations=false']);
});

test('initializeAcp：先请求 v2，服务端协商回 1 就用 1；v2 报错时改用 v1 重试', async () => {
  const run = async (respond: (msg: any) => any) => {
    const sent: any[] = [];
    const peer: JsonRpcPeer = new JsonRpcPeer((line) => {
      const msg = JSON.parse(line);
      sent.push(msg);
      queueMicrotask(() => peer.handle({ jsonrpc: '2.0', id: msg.id, ...respond(msg) }));
    }, { jsonrpc: true, onNotification: () => undefined });
    return { ...await initializeAcp(peer), sent };
  };
  const negotiated = await run(() => ({ result: { protocolVersion: 1 } }));
  assert.equal(negotiated.version, 1);
  assert.equal(negotiated.image, false);
  assert.equal((await run(() => ({ result: { agentCapabilities: { promptCapabilities: { image: true } } } }))).image, true);
  assert.deepEqual(negotiated.sent.map((m) => m.params.protocolVersion), [2], '实测：服务端直接协商回 1，不必重试');
  const fallback = await run((m) => (m.params.protocolVersion === 2 ? { error: { code: -32602, message: 'unsupported protocol version' } } : { result: { protocolVersion: 1 } }));
  assert.equal(fallback.version, 1);
  assert.deepEqual(fallback.sent.map((m) => m.params.protocolVersion), [2, 1]);
});

function handler(sessionId = 's1') {
  const { cb, calls } = recorder();
  const state: AgyTurnState = { sessionId, turnText: '' };
  return { on: createAgyUpdateHandler(7, cb, state), calls, state, cb };
}

test('Gemini 调研优先回图，保留明确限制且不替用户改授权', () => {
  const request = '只读，不写文件。';
  const prompt = researchPrompt(request, '27');
  assert.ok(prompt.startsWith(request));
  assert.match(prompt, /prefer images/);
  assert.equal(researchPrompt(request, '../27'), request);
  assert.equal(researchPrompt(request, '27', 'claude-sonnet-5-5'), request);
  assert.equal(researchPrompt(request, '27', 'gemini-helium-low'), prompt);
});

test('ACP 原生图片经过实时通知和重放交付，只传助手图片，不落入正文或其他会话', async () => {
  const data = (await readFile('assets/icon-64.png')).toString('base64');
  const frame = { sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/png', data } };
  const h = handler();
  h.on('session/update', update('other', frame));
  h.on('session/update', update('s1', { ...frame, sessionUpdate: 'agent_thought_chunk' }));
  h.on('session/update', update('s1', { ...frame, sessionUpdate: 'user_message_chunk' }));
  assert.equal(h.calls.length, 0);
  h.on('session/update', update('s1', frame));
  settleAgyTurn(7, h.cb, h.state, { stopReason: 'end_turn' });
  const text = String(h.calls.at(-1)?.[1]);
  assert.match(text, /^LMSS_IMAGE: acp:[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(h.calls).includes(data));
  assert.equal(h.state.imageRefs, undefined);
  const task = { cwd: '', sessionId: 's1', id: '27', harness: 'agy' };
  assert.equal((await referenceAttachments([{ task, text }])).image_attachments?.[0]?.data, data);
  assert.equal((await referenceAttachments([{ task: { ...task, sessionId: 's2' }, text }])).image_attachments?.[0]?.data, undefined);
  const transcript = acpReplayToTranscript([frame], 's1');
  const block = transcript[0]?.blocks[0];
  assert.ok(block?.type === 'text' && block.text.trim() === text);
});

test('session/update：文字分段上屏并累计；只处理本会话；思考块与用量更新忽略', () => {
  const h = handler();
  h.on('session/update', update('s1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PAPAYA' } }));
  h.on('session/update', update('s1', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' } }));
  h.on('session/update', update('other', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '别人的' } }));
  h.on('session/update', update('s1', { sessionUpdate: 'usage_update', used: 1 }));
  h.on('session/update', update('s1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '-5' } }));
  assert.deepEqual(h.calls, [['delta', 'PAPAYA'], ['delta', '-5']]);
  assert.equal(h.state.turnText, 'PAPAYA-5');
});

test('tool_call / tool_call_update：报活动；只有 edit / delete / move 记改动文件，路径去掉前导 "/" 并规范化', () => {
  const h = handler();
  const base = { toolCallId: 'c1', name: 'write_file', kind: 'edit', rawInput: { Path: 'd:\\w\\probe.txt' } };
  h.on('session/update', update('s1', { sessionUpdate: 'tool_call', ...base, status: 'in_progress', title: 'File probe.txt', locations: [{ path: 'd:\\w\\probe.txt' }] }));
  h.on('session/update', update('s1', { sessionUpdate: 'tool_call_update', ...base, status: 'completed', title: 'File /d:/w/probe.txt', locations: [{ path: '/d:/w/probe.txt' }] }));
  h.on('session/update', update('s1', { sessionUpdate: 'tool_call', toolCallId: 'c2', name: 'view_file', kind: 'read', status: 'completed', locations: [{ path: '/d:/w/readme.md' }] }));
  h.on('session/update', update('s1', { sessionUpdate: 'tool_call_update', toolCallId: 'c3', name: 'write_file', kind: 'edit', status: 'failed', locations: [{ path: '/d:/w/x.txt' }] }));
  assert.deepEqual(h.calls.map((c) => c.slice(0, 4)), [
    ['activity', 'File probe.txt', 'write_file', 'started'],
    ['file', 'd:\\w\\probe.txt'],
    ['activity', 'File /d:/w/probe.txt', 'write_file', 'completed'],
    ['file', 'd:\\w\\probe.txt'],
    ['activity', '调用工具 view_file', 'view_file', 'completed'], // 没有 title 时用“调用工具 <name>”；只读工具不记文件
    ['activity', '调用工具 write_file', 'write_file', 'failed'],
  ]);
});

test('settleAgyTurn：正常 end_turn；短正文是过载 / 限流的“假 end_turn”→ 额度用尽；长回答提到 429 不误判；取消与报错', () => {
  const settle = (text: string, outcome: { stopReason?: string } | Error) => {
    const h = handler();
    h.state.turnText = text;
    settleAgyTurn(7, h.cb, h.state, outcome);
    assert.equal(h.state.turnText, '', '每回合结束清空累计文本');
    return h.calls[0];
  };
  assert.deepEqual(settle('PAPAYA-5', { stopReason: 'end_turn' }), ['done', 'PAPAYA-5', 'success']);
  assert.equal(settle('Error: server_overloaded, please retry later', { stopReason: 'end_turn' })![0], 'quota');
  assert.equal(settle('429 Too Many Requests: RESOURCE_EXHAUSTED', { stopReason: 'end_turn' })![0], 'quota');
  assert.equal(settle(`HTTP 429 的含义是请求过多。${'详细解释'.repeat(120)}`, { stopReason: 'end_turn' })![0], 'done');
  assert.deepEqual(settle('1\n2', { stopReason: 'cancelled' }), ['done', '[agy 回合被取消]\n1\n2', 'cancelled']);
  assert.deepEqual(settle('', { stopReason: 'max_tokens' }), ['done', '[agy 回合结束：max_tokens]', 'incomplete']);
  assert.deepEqual(settle('', { stopReason: 'max_turn_requests' })![2], 'incomplete');
  assert.deepEqual(settle('', { stopReason: 'refusal' })![2], 'error');
  assert.deepEqual(settle('', { stopReason: 'something_new' })![2], 'unknown');
  assert.equal(settle('', new Error('model is overloaded'))![0], 'quota');
  assert.deepEqual(settle('', new Error('invalid session')), ['done', '[agy 回合以错误结束：invalid session]', 'error']);
});

test('checkAgyConfig / strictConfigBlock：只核实明确指定的项，拒绝 / 不一致拦、没回报只告警（#5）', () => {
  // 没指定什么都不核实
  assert.equal(checkAgyConfig({}, { model: 'gemini-4-neon-high' }, []), null);
  // 带档位后缀的模型：基础模型与档位都对上
  const ok = checkAgyConfig({ model: 'claude-opus-5-5-high' }, { model: 'claude-opus-5-5-high', effort: 'high' }, []);
  assert.equal(ok?.status, 'ok');
  assert.equal(ok?.requestedEffort, 'high');
  assert.equal(strictConfigBlock(ok), null);
  // 无版本号的 gemini-helium 带档位后缀同样能拆分核实
  const heliumOk = checkAgyConfig({ model: 'gemini-helium-high' }, { model: 'gemini-helium', effort: 'high' }, []);
  assert.equal(heliumOk?.status, 'ok');
  const heliumMismatch = checkAgyConfig({ model: 'gemini-helium-high' }, { model: 'gemini-helium-low' }, []);
  assert.equal(heliumMismatch?.status, 'mismatch');
  assert.match(heliumMismatch!.detail!, /强度请求 high，实际 low/);
  // 显式拒绝
  const rejected = checkAgyConfig({ model: 'gemini-9-x' }, {}, ['model=gemini-9-x：unknown model']);
  assert.equal(rejected?.status, 'rejected');
  assert.match(strictConfigBlock(rejected)!, /严格模式：agy 拒绝了模型 \/ 强度设置：model=gemini-9-x：unknown model/);
  // 回报不一致：模型不同，或强度不同
  const otherModel = checkAgyConfig({ model: 'claude-opus-5-5', effort: 'high' }, { model: 'gemini-4-hydrogen-high', effort: 'high' }, []);
  assert.equal(otherModel?.status, 'mismatch');
  assert.match(otherModel!.detail!, /模型请求 claude-opus-5-5，实际 gemini-4-hydrogen/);
  const otherEffort = checkAgyConfig({ model: 'gemini-4-neon-high' }, { model: 'gemini-4-neon-low' }, []);
  assert.equal(otherEffort?.status, 'mismatch');
  assert.match(otherEffort!.detail!, /强度请求 high，实际 low/);
  assert.match(strictConfigBlock(otherEffort)!, /^严格模式：agy 回报的配置与请求不一致/);
  // 设置没报错但没回报实际值：未核实，严格模式也不拦
  const unverified = checkAgyConfig({ model: 'gemini-4-neon', effort: 'high' }, {}, []);
  assert.equal(unverified?.status, 'unverified');
  assert.equal(strictConfigBlock(unverified), null);
});

test('settleAgyTurn：短回复里的数字和限流术语原样交付，服务端通知仍触发额度事件', () => {
  const h = handler();
  const settle = (text: string) => {
    h.state.turnText = text;
    settleAgyTurn(7, h.cb, h.state, { stopReason: 'end_turn' });
    return h.calls.at(-1);
  };
  for (const text of ['共 429 条记录。', 'p = 0.429', 'Error: 0.429', 'HTTP 429 的含义是请求过多。', '已修复 rate limit 日志', 'Use the overloaded method.']) {
    assert.deepEqual(settle(text), ['done', text, 'success']);
  }
  for (const text of ['RESOURCE_EXHAUSTED: quota exceeded', 'HTTP 429 Too Many Requests', 'Rate limit exceeded. Please retry.', 'API Error: 429', 'The model is overloaded.']) {
    assert.equal(settle(text)?.[0], 'quota', text);
  }
});

test('acpReplayToTranscript：session/load 重放的连续 chunk 按角色合并成消息', () => {
  const msgs = acpReplayToTranscript([
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '记住 ' } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'PAPAYA-5' } },
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '好的' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PAPAYA' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '-5' } },
    { sessionUpdate: 'tool_call', name: 'write_file', title: 'File a.txt' },
    { sessionUpdate: 'usage_update' },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '第二问' } },
  ]);
  assert.deepEqual(msgs, [
    { role: 'user', blocks: [{ type: 'text', text: '记住 PAPAYA-5' }] },
    { role: 'assistant', blocks: [{ type: 'thinking', text: '好的' }] },
    { role: 'assistant', blocks: [{ type: 'text', text: 'PAPAYA-5' }, { type: 'tool_use', toolName: 'write_file', detail: 'File a.txt' }] },
    { role: 'user', blocks: [{ type: 'text', text: '第二问' }] },
  ]);
});

test('agyConfigUpdates：model 与 effort 都经 session/set_config_option；effort 映射到 thought_level；都没给就不设', () => {
  assert.deepEqual(agyConfigUpdates('gemini-4-carbon', 'medium'), [
    { configId: 'model', value: 'gemini-4-carbon' },
    { configId: 'thought_level', value: 'medium' },
  ]);
  assert.deepEqual(agyConfigUpdates(undefined, 'high'), [{ configId: 'thought_level', value: 'high' }]);
  assert.deepEqual(agyConfigUpdates(), []);
});

test('权限请求兜底：选第一个“允许”选项，没有就取消', () => {
  assert.deepEqual(answerPermissionRequest({ options: [{ optionId: 'no', kind: 'reject_once' }, { optionId: 'yes', kind: 'allow_once' }] }), { outcome: { outcome: 'selected', optionId: 'yes' } });
  assert.deepEqual(answerPermissionRequest({ options: [{ optionId: 'no', kind: 'reject_once' }] }), { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(answerPermissionRequest(null), { outcome: { outcome: 'cancelled' } });
});

test('buildAttachSpec：两种 agy 程序名均可接手，参数和单登录态一致', { skip: process.platform !== 'win32' }, async (t) => {
  const a = new AgyAdapter();
  for (const name of ['agy.exe', 'antigravity-cli.exe']) {
    const { exe, lookupEnv } = await makeAttachFixture(t, name);
    const spec = a.buildAttachSpec({ taskId: '5', cwd: 'd:\\w', sessionId: 'sess-9' }, lookupEnv);
    assert.equal(spec.exe, exe);
    assert.deepEqual(spec.args, ['--resume', 'sess-9', '--dangerously-skip-permissions']);
    assert.deepEqual(spec.envExtra, { LMSS_CHILD: '1' });
  }
  assert.equal(a.supportsMultiProfile, false);
});
