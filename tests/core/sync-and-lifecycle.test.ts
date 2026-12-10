// 同步给主控、reply 自动补齐未同步私聊、原生归档 / 删除、运行参数持久化。假适配器，经真实 HTTP。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { NativeSessionResult, SessionRef } from '../../src/adapters/adapter.js';
import { startTestServer, type TestServer } from '../server-harness.js';
import { buildSyncMessage } from '../../src/core/panel-timeline.js';

async function waitFor(cond: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function finish(s: TestServer, id: string, text: string): Promise<void> {
  await s.settle(id);
  s.adapter.last.cb.onTurnCompleted(s.adapter.last.generation, text);
  await waitFor(() => s.registry.getTask(id)!.state !== 'working');
  await s.settle(id);
}

/** 主控首轮已完成、停在 idle 的任务。 */
async function idleTask(t: TestContext) {
  const s = await startTestServer(t);
  const { taskId, ownerToken } = await s.working();
  await finish(s, taskId, '主控首轮结论');
  const chat = async (text: string, answer: string): Promise<void> => {
    const r = await s.req('POST', `/api/tasks/${taskId}/human-turn`, { body: { text } });
    assert.equal(r.status, 200, r.text);
    await finish(s, taskId, answer);
  };
  const reply = (message: string) => s.req('POST', `/api/tasks/${taskId}/reply`, { body: { message, owner_token: ownerToken } });
  return { s, id: taskId, owner: ownerToken, chat, reply };
}

test('同步给主控：一条消息说清话、结论与改动；清掉未同步标记、回 idle、仍写 handback_completed', async (t) => {
  const { s, id, chat } = await idleTask(t);
  const from = s.events.getLatestSeq();
  await chat('换成方案 B', '已换成 B');
  await chat('再补个测试', '补好了');
  assert.deepEqual([s.registry.getTask(id)!.unsyncedHumanFromSeq, s.registry.getTask(id)!.unsyncedHumanTurns], [from, 2]);

  const r = await s.req('POST', `/api/tasks/${id}/sync-to-master`, { token: null, origin: s.origin, body: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.state, 'idle');
  const message = r.body.sync_message as string;
  for (const piece of ['无需再 wait', '我：换成方案 B\n它：已换成 B', '我：再补个测试\n它：补好了', '改动：无']) {
    assert.ok(message.includes(piece), piece);
  }
  assert.ok(!message.includes('主控首轮结论'), '只带面板里聊的那段');
  const task = s.registry.getTask(id)!;
  assert.deepEqual([task.unsyncedHumanFromSeq, task.unsyncedHumanTurns, task.takeoverChannel], [null, 0, null]);
  const events = s.events.query({ taskIds: [id], afterSeq: 0, limit: 100 });
  assert.equal(events.status === 'ok' && events.events.at(-1)!.type, 'handback_completed');
  assert.equal((await s.req('POST', `/api/tasks/${id}/sync-to-master`, { body: {} })).status, 409, '没有可同步的就拒绝');
});

test('忘记同步：主控 reply 自动解锁，响应里带上那段私聊；只带一次', async (t) => {
  const { s, id, chat, reply } = await idleTask(t);
  await chat('接口名改成 sync', '改好了');
  assert.equal(s.registry.getTask(id)!.state, 'takeover_done');

  const wrong = await s.req('POST', `/api/tasks/${id}/reply`, { body: { message: 'x', owner_token: 'own_wrong' } });
  assert.equal(wrong.status, 403);
  assert.equal(s.registry.getTask(id)!.unsyncedHumanTurns, 1, '归属不对不会消费记录');

  const r = await reply('继续下一步');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body, {
    task_id: id,
    state: 'working',
    unsynced_human_chat: { interrupted_mid_turn: false, human_turns: [{ text: '接口名改成 sync', child_final: '改好了', files: [] }], workspace_diff: [] },
  });
  assert.equal(s.adapter.last.sent.at(-1), '继续下一步');
  await finish(s, id, '好');
  assert.deepEqual((await reply('再来')).body, { task_id: id, state: 'working' });
});

test('只叫停、没聊过，或私聊回合还在跑：主控 reply 仍被拒', async (t) => {
  const { s, id, reply } = await idleTask(t);
  assert.equal((await s.req('POST', `/api/tasks/${id}/panel-takeover`, { body: {} })).status, 200);
  assert.equal((await reply('x')).status, 409);
  assert.equal((await s.req('POST', `/api/tasks/${id}/human-turn`, { body: { text: '慢慢想' } })).status, 200);
  assert.equal((await reply('x')).status, 409);
  assert.equal(s.registry.getTask(id)!.unsyncedHumanTurns, 1);
});

test('运行参数落盘并透出；fast 与主控信息经 POST /api/tasks 传到适配器', async (t) => {
  const s = await startTestServer(t);
  const r = await s.req('POST', '/api/tasks', { body: { harness: 'claude', cwd: 'D:\\work\\proj', prompt: 'x', fast: true, master_host: 'codex', master_session_id: 'm-1' } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([s.adapter.last.opts.fast, s.adapter.last.opts.name], [true, 'claude-1']);
  s.adapter.last.cb.onRuntimeInfo!(s.adapter.last.generation, { model: 'GPT-6-Luna', effort: 'low', fast: true });
  await s.settle('1');
  const view = (await s.req('GET', '/api/tasks?task_id=1')).body.tasks[0];
  assert.deepEqual([view.fast, view.resolved_model, view.resolved_effort, view.resolved_fast, view.master_host], [true, 'GPT-6-Luna', 'low', true, 'codex']);
  assert.equal(s.registry.getTask('1')!.masterSessionId, 'm-1');
  assert.equal((await s.req('GET', '/api/tasks?task_id=1&owner_token=own_other')).status, 404, '带归属查别人的任务当不存在');
  assert.equal((await s.req('POST', '/api/tasks', { body: { harness: 'claude', cwd: 'D:\\w', prompt: 'x', fast: 'yes' } })).status, 400);
});

/** 给假适配器装上原生会话能力，记录调用。 */
function withNative(s: TestServer, result: () => NativeSessionResult = () => ({ ok: true })) {
  const calls: string[] = [];
  Object.assign(s.adapter, {
    async archiveSession(o: SessionRef & { archived: boolean }) {
      calls.push(`${o.archived ? 'archive' : 'unarchive'} ${o.sessionId}`);
      return result();
    },
    async deleteSession(o: SessionRef) {
      calls.push(`delete ${o.sessionId}`);
      return result();
    },
  });
  return calls;
}

test('原生归档：同步到 CLI；续聊前自动取消；原生失败只告知、不挡本地状态', async (t) => {
  const { s, id, reply } = await idleTask(t);
  let ok = true;
  const calls = withNative(s, () => (ok ? { ok: true } : { ok: false, note: 'codex archive 失败' }));
  const archived = await s.req('POST', `/api/tasks/${id}/archive`, { body: { archived: true } });
  assert.deepEqual(archived.body, { task_id: id, archived: true, native_synced: true });
  assert.equal(s.registry.getTask(id)!.nativeArchived, true);

  assert.equal((await reply('返工')).status, 200);
  assert.deepEqual(calls, [`archive sess-${id}`, `unarchive sess-${id}`]);
  assert.equal(s.registry.getTask(id)!.nativeArchived, undefined);
  await finish(s, id, '好');

  ok = false;
  const failed = await s.req('POST', `/api/tasks/${id}/archive`, { body: { archived: true } });
  assert.equal(failed.body.native_synced, false);
  assert.match(failed.body.note, /codex archive 失败/);
  assert.equal(s.registry.getTask(id)!.archived, true);
});

test('删除：只认主令牌；运行中先停进程；走原生删除后从登记表移除、编号不复用', async (t) => {
  const s = await startTestServer(t);
  const calls = withNative(s);
  const { taskId } = await s.working();
  const running = s.adapter.last;
  assert.equal((await s.req('POST', `/api/tasks/${taskId}/delete`, { token: null, origin: s.origin, body: {} })).status, 401);
  const r = await s.req('POST', `/api/tasks/${taskId}/delete`, { body: {} });
  assert.deepEqual(r.body, { task_id: taskId, deleted: true, native_deleted: true });
  assert.deepEqual([running.interrupted, running.closed], [1, 1]);
  assert.deepEqual(calls, [`delete sess-${taskId}`]);
  assert.equal(s.registry.getTask(taskId), undefined);
  assert.equal((await s.req('GET', `/api/tasks/${taskId}/panel-detail`)).status, 404);
  assert.equal((await s.req('POST', `/api/tasks/${taskId}/delete`, { body: {} })).status, 404);
  assert.notEqual((await s.working()).taskId, taskId);
});

test('删除：原生失败照样移除并给出会话号；原生终端开着时拒绝', async (t) => {
  const { s, id } = await idleTask(t);
  withNative(s, () => ({ ok: false, note: 'agy conversations clean 超时' }));
  assert.equal((await s.req('POST', `/api/tasks/${id}/handoff`, { body: { detach: false } })).status, 200);
  assert.equal((await s.req('POST', `/api/tasks/${id}/delete`, { body: {} })).status, 409);
  await s.settle(id);
  await s.tm.onAttachConnected(id, 'c1');
  await s.tm.onAttachDisconnected(id, 'c1');
  const r = await s.req('POST', `/api/tasks/${id}/delete`, { body: {} });
  assert.deepEqual([r.status, r.body.native_deleted], [200, false]);
  assert.match(r.body.note, new RegExp(`超时（会话号 sess-${id}`));
  assert.equal(s.registry.getTask(id), undefined);
});

test('buildSyncMessage：一行标题 + 我/它 成对 + 改动；提醒合成一行', () => {
  const pkg = { handbackId: 'h', completeness: 'complete' as const, interruptedMidTurn: false, humanTurns: [{ text: '改成88', childFinal: '记住了，暗号现在是 88。', files: [] }], workspaceDiff: [], transcriptRef: { taskId: '25', fromSeq: 0 } };
  assert.equal(
    buildSyncMessage({ id: '25', name: 'chat-only-code-gbc' }, pkg, ''),
    '【AgentHub 同步】#25「chat-only-code-gbc」（task_id=25，无需再 wait）\n\n我：改成88\n它：记住了，暗号现在是 88。\n\n改动：无',
  );
  const messy = { ...pkg, humanNote: '接着做', humanTurns: [], workspaceDiff: ['a.ts', 'b.ts'], interruptedMidTurn: true, completeness: 'best_effort' as const, truncated: true };
  assert.equal(
    buildSyncMessage({ id: '3', name: 'x' }, messy, '做完了'),
    '【AgentHub 同步】#3「x」（task_id=3，无需再 wait）\n备注：接着做\n\n面板里没有新对话。它最近的结论：做完了\n\n改动：a.ts、b.ts\n注意：中途被叫停，原任务可能没做完；记录可能不完整，请核对工作区；内容过长已截断，全文用 transcript 查',
  );
});
