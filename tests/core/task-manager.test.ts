// TaskManager 最小链路（S4）：用假适配器手动驱动回调，覆盖 spawn / reply / cancel、往返软上限、额度用尽、
// 进程崩溃、旧代际迟到回调、空闲回收后自动 resume、看门狗、启动失败、回复截断、锁内串行。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { TaskError, TaskManager } from '../../src/core/task-manager.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { EventStore } from '../../src/store/event-store.js';
import { RegistryStore } from '../../src/store/registry-store.js';
import type { HubEvent, HubConfig } from '../../src/shared/types.js';
import { FakeAdapter } from '../fakes.js';
import { makeTempDir } from '../helpers.js';

interface Harness {
  tm: TaskManager;
  adapter: FakeAdapter;
  registry: RegistryStore;
  events: EventStore;
  config: ConfigStore;
  logs: string[];
  settle(id?: string): Promise<void>;
  eventsOf(id: string): HubEvent[];
}

async function setup(t: TestContext, cfg: Partial<HubConfig> = {}): Promise<Harness> {
  const dir = await makeTempDir(t);
  const config = new ConfigStore(path.join(dir, 'config.json'));
  await config.load();
  if (Object.keys(cfg).length > 0) await config.patch(cfg);
  const registry = new RegistryStore(path.join(dir, 'registry.json'));
  await registry.load();
  const events = new EventStore({
    eventsPath: path.join(dir, 'events.jsonl'),
    metaPath: path.join(dir, 'events-meta.json'),
    retention: () => ({ maxTotal: 5000, days: 7 }),
  });
  await events.load();
  const adapter = new FakeAdapter();
  const logs: string[] = [];
  const tm = new TaskManager({ registry, events, config, getAdapter: () => adapter, log: (m) => logs.push(m) });
  t.after(() => tm.clearAllTimers());
  const settle = async (id = '1') => {
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setImmediate(r));
      await tm.drain(id);
    }
  };
  const eventsOf = (id: string) => {
    const r = events.query({ taskIds: [id], afterSeq: 0 });
    return r.status === 'ok' ? r.events : [];
  };
  return { tm, adapter, registry, events, config, logs, settle, eventsOf };
}

const CWD = 'D:\\work\\proj';

async function spawnWorking(h: Harness, ownerToken?: string) {
  const r = await h.tm.spawn({ harness: 'claude', cwd: CWD, prompt: '干活', ...(ownerToken ? { ownerToken } : {}) });
  h.adapter.last.cb.onSessionReady(h.adapter.last.generation, 'sess-1');
  await h.settle(r.taskId);
  return r;
}

test('spawn：立即返回、首轮拼入授权包装语；session 就绪转 working；回合结束转 idle 并写 turn_completed', async (t) => {
  const h = await setup(t);
  const r = await h.tm.spawn({ harness: 'claude', cwd: 'd:/work/proj/', prompt: '修 bug', name: 'fixer' });
  assert.equal(r.taskId, '1');
  assert.equal(r.state, 'starting');
  assert.match(r.ownerToken, /^own_[0-9a-f]{32}$/);
  const first = h.adapter.last;
  assert.equal(first.opts.cwd, CWD.replace('D:', 'd:'));
  assert.ok(first.sent[0]!.startsWith(h.config.get().authWrapperPrompt));
  assert.ok(first.sent[0]!.endsWith('\n\n修 bug'));
  assert.equal(first.opts.resumeSessionId, null);

  first.cb.onSessionReady(first.generation, 'sess-1');
  await h.settle();
  assert.equal(h.registry.getTask('1')!.state, 'working');
  assert.equal(h.registry.getTask('1')!.sessionId, 'sess-1');

  first.cb.onFileTouched(first.generation, 'd:\\work\\proj\\a.ts');
  first.cb.onTurnCompleted(first.generation, '修好了');
  await h.settle();
  const task = h.registry.getTask('1')!;
  assert.equal(task.state, 'idle');
  assert.equal(task.autoRounds, 1);
  assert.equal(task.lastTurnSummary, '修好了');
  assert.deepEqual(task.touchedFiles, ['d:\\work\\proj\\a.ts']);
  const evs = h.eventsOf('1');
  assert.deepEqual(evs.map((e) => [e.type, e.replyText, e.ownerToken]), [['turn_completed', '修好了', r.ownerToken]]);
});

test('spawn 入参校验：非法 harness、相对 cwd、空 prompt、坏 owner_token', async (t) => {
  const h = await setup(t);
  const bad = [
    { harness: 'gpt', cwd: CWD, prompt: 'x' },
    { harness: 'claude', cwd: 'relative\\dir', prompt: 'x' },
    { harness: 'claude', cwd: CWD, prompt: '   ' },
    { harness: 'claude', cwd: CWD, prompt: 'x', ownerToken: 'has space' },
  ];
  for (const input of bad) await assert.rejects(h.tm.spawn(input), (e: unknown) => e instanceof TaskError && e.code === 'invalid_input');
  assert.equal(h.adapter.handles.length, 0);
});

test('reply：归属不匹配被拒；运行中被拒；idle 时复用同一进程发出下一轮', async (t) => {
  const h = await setup(t);
  const { ownerToken } = await spawnWorking(h);
  await assert.rejects(h.tm.reply('1', ownerToken, '再来'), /运行中/);
  h.adapter.last.cb.onTurnCompleted(h.adapter.last.generation, '第一轮');
  await h.settle();
  await assert.rejects(h.tm.reply('#1', 'own_other', '再来'), /归属不匹配，请先调用 claim/);
  const r = await h.tm.reply('#1', ownerToken, '第二轮指令');
  assert.equal(r.state, 'working');
  assert.equal(h.adapter.handles.length, 1, '不重启进程');
  assert.deepEqual(h.adapter.last.sent.slice(1), ['第二轮指令']);
  assert.equal(h.registry.getTask('1')!.lastPrompt, '第二轮指令');
  await assert.rejects(h.tm.reply('99', ownerToken, 'x'), (e: unknown) => e instanceof TaskError && e.code === 'not_found');
});

test('往返软上限：达到 autoRoundLimit 转 paused_round_limit 并发 round_limit_reached（附本轮回复），reply 被拒', async (t) => {
  const h = await setup(t, { autoRoundLimit: 2 });
  const { ownerToken } = await spawnWorking(h);
  const hd = h.adapter.last;
  hd.cb.onTurnCompleted(hd.generation, '一');
  await h.settle();
  await h.tm.reply('1', ownerToken, '继续');
  hd.cb.onTurnCompleted(hd.generation, '二');
  await h.settle();
  assert.equal(h.registry.getTask('1')!.state, 'paused_round_limit');
  assert.deepEqual(h.eventsOf('1').map((e) => [e.type, e.replyText]), [['turn_completed', '一'], ['round_limit_reached', '二']]);
  await assert.rejects(h.tm.reply('1', ownerToken, '再继续'), /待用户放行/);
});

test('额度用尽：转 quota_exhausted 并发事件；reply 被拒', async (t) => {
  const h = await setup(t);
  const { ownerToken } = await spawnWorking(h);
  h.adapter.last.cb.onQuotaExhausted(h.adapter.last.generation, '额度用尽（five_hour）');
  await h.settle();
  const task = h.registry.getTask('1')!;
  assert.equal(task.state, 'quota_exhausted');
  assert.equal(task.lastError, '额度用尽（five_hour）');
  assert.deepEqual(h.eventsOf('1').map((e) => [e.type, e.error]), [['quota_exhausted', '额度用尽（five_hour）']]);
  await assert.rejects(h.tm.reply('1', ownerToken, 'x'), /额度耗尽/);
});

test('进程崩溃：working 中意外退出 → idle + turn_failed（可再 reply 自动 resume）；启动阶段退出 → failed + failed', async (t) => {
  const h = await setup(t);
  const { ownerToken } = await spawnWorking(h);
  h.adapter.last.cb.onProcessExited(h.adapter.last.generation, 3, false, 'boom');
  await h.settle();
  assert.equal(h.registry.getTask('1')!.state, 'idle');
  const ev = h.eventsOf('1')[0]!;
  assert.equal(ev.type, 'turn_failed');
  assert.match(ev.error!, /退出码 3.*boom/);

  await h.tm.reply('1', ownerToken, '重做');
  assert.equal(h.adapter.handles.length, 2);
  assert.equal(h.adapter.last.opts.resumeSessionId, 'sess-1', '按 session_id 自动 resume');
  assert.deepEqual(h.adapter.last.sent, ['重做'], 'resume 时不再拼授权包装语');

  await h.tm.spawn({ harness: 'claude', cwd: CWD, prompt: 'x' });
  h.adapter.last.cb.onProcessExited(h.adapter.last.generation, 1, false, 'not logged in');
  await h.settle('2');
  assert.equal(h.registry.getTask('2')!.state, 'failed');
  assert.deepEqual(h.eventsOf('2').map((e) => e.type), ['failed']);
});

test('启动即失败（找不到 exe 等）：failed + failed 事件', async (t) => {
  const h = await setup(t);
  h.adapter.failStart = '找不到 claude.exe';
  const r = await h.tm.spawn({ harness: 'claude', cwd: CWD, prompt: 'x' });
  assert.equal(r.state, 'failed');
  assert.match(h.registry.getTask('1')!.lastError!, /找不到 claude\.exe/);
  assert.deepEqual(h.eventsOf('1').map((e) => e.type), ['failed']);
});

test('cancel：working → idle，旧进程先 interrupt 再关闭；迟到的旧回合结果被丢弃，不污染下一轮', async (t) => {
  const h = await setup(t);
  const { ownerToken } = await spawnWorking(h);
  const old = h.adapter.last;
  const r = await h.tm.cancel('1', ownerToken);
  assert.equal(r.state, 'idle');
  await h.settle();
  assert.equal(old.interrupted, 1);
  assert.equal(old.closed, 1);
  assert.equal(old.expected, true);

  await h.tm.reply('1', ownerToken, '新指令');
  old.cb.onTurnCompleted(old.generation, '旧回合迟到的结果');
  await h.settle();
  assert.equal(h.registry.getTask('1')!.state, 'working', '旧代际结果不得结束新回合');
  assert.deepEqual(h.eventsOf('1'), []);
  h.adapter.last.cb.onTurnCompleted(h.adapter.last.generation, '新结果');
  await h.settle();
  assert.deepEqual(h.eventsOf('1').map((e) => e.replyText), ['新结果']);
});

test('cancel：starting → failed（发 failed）；idle 幂等；归属不匹配被拒', async (t) => {
  const h = await setup(t);
  const a = await h.tm.spawn({ harness: 'claude', cwd: CWD, prompt: 'x' });
  await assert.rejects(h.tm.cancel('1', 'own_x'), /归属不匹配/);
  assert.equal((await h.tm.cancel('1', a.ownerToken)).state, 'failed');
  assert.deepEqual(h.eventsOf('1').map((e) => e.type), ['failed']);

  const b = await spawnWorking(h);
  h.adapter.last.cb.onTurnCompleted(h.adapter.last.generation, 'done');
  await h.settle('2');
  const before = h.eventsOf('2').length;
  assert.equal((await h.tm.cancel('2', b.ownerToken)).state, 'idle');
  assert.equal(h.eventsOf('2').length, before, '幂等不发事件');
  assert.equal(h.adapter.last.closed, 0, '幂等不动进程');
});

test('只读任务拒绝 agy 和原生接手，回收后恢复会话仍为只读', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup(t, { idleRecycleMinutes: 1 });
  const input = { cwd: CWD, prompt: '审查', readOnly: true };
  await assert.rejects(h.tm.spawn({ ...input, harness: 'agy' }), /暂不支持只读/);
  assert.equal(h.adapter.handles.length, 0);
  const { taskId, ownerToken } = await h.tm.spawn({ ...input, harness: 'codex' });
  assert.equal(taskId, '1');
  const first = h.adapter.last;
  assert.equal(first.opts.readOnly, true);
  assert.match(first.sent[0]!, /只读任务/);
  assert.ok(!first.sent[0]!.includes(h.config.get().authWrapperPrompt));
  first.cb.onSessionReady(first.generation, 'review');
  await h.settle();
  first.cb.onTurnCompleted(first.generation, '完成');
  await h.settle();
  for (const detach of [true, false]) await assert.rejects(h.tm.handoff(taskId, detach), /只读任务/);
  t.mock.timers.tick(60_000);
  await h.settle();
  assert.equal(first.closed, 1);
  await h.tm.reply(taskId, ownerToken, '继续');
  assert.equal(h.adapter.last.opts.resumeSessionId, 'review');
  assert.equal(h.adapter.last.opts.readOnly, true);
});

test('空闲回收：idle 满 N 分钟关闭后台进程、状态不变；下次 reply 自动 resume', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup(t, { idleRecycleMinutes: 10 });
  const { ownerToken } = await spawnWorking(h);
  const first = h.adapter.last;
  first.cb.onTurnCompleted(first.generation, 'ok');
  await h.settle();
  t.mock.timers.tick(10 * 60_000 - 1);
  await h.settle();
  assert.equal(first.closed, 0, '未满时间不回收');
  t.mock.timers.tick(1);
  await h.settle();
  assert.equal(first.closed, 1);
  assert.equal(h.registry.getTask('1')!.state, 'idle', '回收不改状态');
  await h.tm.reply('1', ownerToken, '接着干');
  assert.equal(h.adapter.handles.length, 2);
  assert.equal(h.adapter.last.opts.resumeSessionId, 'sess-1');
});

test('看门狗：working 满 N 分钟无活动只告警一次（stalledWarning + watchdog_timeout），活动后重新计时', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup(t, { watchdogMinutes: 5 });
  await spawnWorking(h);
  const hd = h.adapter.last;
  t.mock.timers.tick(4 * 60_000);
  hd.cb.onActivity(hd.generation, '调用工具 Bash', 'Bash', 'started');
  await h.settle();
  t.mock.timers.tick(4 * 60_000);
  await h.settle();
  assert.deepEqual(h.eventsOf('1'), [], '有活动就重新计时');
  t.mock.timers.tick(60_000);
  await h.settle();
  assert.equal(h.registry.getTask('1')!.stalledWarning, true);
  assert.equal(h.registry.getTask('1')!.state, 'working', '只告警不强杀');
  t.mock.timers.tick(10 * 60_000);
  await h.settle();
  assert.deepEqual(h.eventsOf('1').map((e) => e.type), ['watchdog_timeout'], '同一次卡住只告警一次');
  assert.equal(hd.killed, 0);
  hd.cb.onActivity(hd.generation, '又动了');
  await h.settle();
  assert.equal(h.registry.getTask('1')!.stalledWarning, false);
});

test('看门狗告警后来了文字增量：告警标记清回 false 并落盘', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup(t, { watchdogMinutes: 5 });
  await spawnWorking(h);
  const hd = h.adapter.last;
  t.mock.timers.tick(5 * 60_000);
  await h.settle();
  assert.equal(h.registry.getTask('1')!.stalledWarning, true);
  hd.cb.onTextDelta(hd.generation, '我还在');
  await h.settle();
  assert.equal(h.registry.getTask('1')!.stalledWarning, false);
});

test('授权包装语为空白时不拼前导空行，首轮就是原始 prompt', async (t) => {
  const h = await setup(t, { authWrapperPrompt: '  \n ' });
  await h.tm.spawn({ harness: 'claude', cwd: CWD, prompt: '原样' });
  assert.deepEqual(h.adapter.last.sent, ['原样']);
});

test('回复截断：超过 maxWaitTextChars 截断并标 truncated，任务卡片摘要也限长', async (t) => {
  const h = await setup(t, { maxWaitTextChars: 500 });
  await spawnWorking(h);
  h.adapter.last.cb.onTurnCompleted(h.adapter.last.generation, '字'.repeat(1200));
  await h.settle();
  const ev = h.eventsOf('1')[0]!;
  assert.equal(ev.replyText!.length, 500);
  assert.equal(ev.truncated, true);
  assert.equal(h.registry.getTask('1')!.lastTurnSummary.length, 200);
});

test('发送失败（stdin 已断）：强杀进程交给退出回调 → turn_failed', async (t) => {
  const h = await setup(t);
  const { ownerToken } = await spawnWorking(h);
  const hd = h.adapter.last;
  hd.cb.onTurnCompleted(hd.generation, 'ok');
  await h.settle();
  hd.failSend = true;
  await h.tm.reply('1', ownerToken, 'x');
  await h.settle();
  assert.equal(hd.killed, 1);
  assert.equal(h.registry.getTask('1')!.state, 'idle');
  assert.deepEqual(h.eventsOf('1').map((e) => e.type), ['turn_completed', 'turn_failed']);
});

test('claim：随时可认领；不传 owner_token 则新发一个；claimed 事件写给【原】归属方，新归属方才能 reply', async (t) => {
  const h = await setup(t);
  const { ownerToken: oldOwner } = await spawnWorking(h);
  h.adapter.last.cb.onTurnCompleted(h.adapter.last.generation, 'ok');
  await h.settle();
  const c = await h.tm.claim('#1', undefined, '新对话');
  assert.match(c.ownerToken, /^own_/);
  assert.notEqual(c.ownerToken, oldOwner);
  assert.equal(h.registry.getTask('1')!.ownerLabel, '新对话');
  const forOld = h.events.query({ ownerToken: oldOwner, afterSeq: 0 });
  assert.deepEqual(forOld.status === 'ok' && forOld.events.map((e) => e.type), ['turn_completed', 'claimed']);
  await assert.rejects(h.tm.reply('1', oldOwner, 'x'), /归属不匹配/);
  assert.equal((await h.tm.reply('1', c.ownerToken, 'x')).state, 'working');
  const same = await h.tm.claim('1', c.ownerToken);
  assert.equal(same.ownerToken, c.ownerToken);
  assert.equal(h.eventsOf('1').filter((e) => e.type === 'claimed').length, 1, '认领给自己不重复发事件');
});

test('transcript：走适配器 readHistory 分页；无会话时报错', async (t) => {
  const h = await setup(t);
  await h.tm.spawn({ harness: 'claude', cwd: CWD, prompt: 'x' });
  await assert.rejects(h.tm.transcript('1'), /尚未建立会话/);
  h.adapter.last.cb.onSessionReady(h.adapter.last.generation, 'sess-1');
  await h.settle();
  h.adapter.readHistory = async () =>
    Array.from({ length: 5 }, (_, i) => ({ role: 'assistant' as const, blocks: [{ type: 'text' as const, text: `m${i}` }] }));
  const page = await h.tm.transcript('#1', 3, 10);
  assert.equal(page.total, 5);
  assert.deepEqual(page.messages.map((m) => (m.blocks[0] as { text: string }).text), ['m3', 'm4']);
});

test('重启恢复：working → idle + interrupted_by_restart；starting 无会话 → failed；idle 不变', async (t) => {
  const h = await setup(t);
  await spawnWorking(h); // #1 working
  await h.tm.spawn({ harness: 'claude', cwd: CWD, prompt: 'x' }); // #2 starting
  await spawnWorking(h); // #3 → idle
  h.adapter.last.cb.onTurnCompleted(h.adapter.last.generation, 'done');
  await h.settle('3');
  // 模拟 Daemon 重启：同一份磁盘数据，换一个全新的 TaskManager
  const tm2 = new TaskManager({ registry: h.registry, events: h.events, config: h.config, getAdapter: () => h.adapter });
  t.after(() => tm2.clearAllTimers());
  await tm2.recoverAfterRestart();
  assert.equal(h.registry.getTask('1')!.state, 'idle');
  assert.equal(h.registry.getTask('2')!.state, 'failed');
  assert.equal(h.registry.getTask('3')!.state, 'idle');
  assert.deepEqual(h.eventsOf('1').map((e) => e.type), ['interrupted_by_restart']);
  assert.deepEqual(h.eventsOf('2').map((e) => e.type), ['failed']);
  assert.deepEqual(h.eventsOf('3').map((e) => e.type), ['turn_completed']);
});

test('gracefulStopAll：关闭全部后台进程并统计；working → idle + interrupted_by_stop；迟到回调被丢弃', async (t) => {
  const h = await setup(t);
  await spawnWorking(h); // #1 working
  await spawnWorking(h); // #2 → idle（进程仍在，待回收）
  const second = h.adapter.last;
  second.cb.onTurnCompleted(second.generation, 'ok');
  await h.settle('2');
  const report = await h.tm.gracefulStopAll();
  assert.deepEqual(report, { gracefulClosed: 2, forceKilled: 0, remainingPids: [] });
  assert.ok(h.adapter.handles.every((x) => x.closed === 1 && x.expected));
  assert.equal(h.registry.getTask('1')!.state, 'idle');
  assert.equal(h.registry.getTask('2')!.state, 'idle');
  assert.deepEqual(h.eventsOf('1').map((e) => e.type), ['interrupted_by_stop']);
  assert.deepEqual(h.eventsOf('2').map((e) => e.type), ['turn_completed'], 'idle 任务不发停机事件');
  h.adapter.handles[0]!.cb.onTurnCompleted(h.adapter.handles[0]!.generation, '迟到');
  await h.settle();
  assert.deepEqual(h.eventsOf('1').map((e) => e.type), ['interrupted_by_stop']);
});

test('重启恢复与停机：离开 working 时清掉看门狗告警标记', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup(t, { watchdogMinutes: 5 });
  await spawnWorking(h); // #1
  await spawnWorking(h); // #2
  t.mock.timers.tick(5 * 60_000);
  await h.settle('1');
  await h.settle('2');
  assert.equal(h.registry.getTask('1')!.stalledWarning, true);
  assert.equal(h.registry.getTask('2')!.stalledWarning, true);
  const tm2 = new TaskManager({ registry: h.registry, events: h.events, config: h.config, getAdapter: () => h.adapter });
  t.after(() => tm2.clearAllTimers());
  await tm2.recoverAfterRestart();
  assert.equal(h.registry.getTask('1')!.state, 'idle');
  assert.equal(h.registry.getTask('1')!.stalledWarning, false, '重启后不残留告警');
  // 再造一个卡住的 working 任务，验证停机路径
  const tm3 = new TaskManager({ registry: h.registry, events: h.events, config: h.config, getAdapter: () => h.adapter });
  t.after(() => tm3.clearAllTimers());
  const r = await tm3.spawn({ harness: 'claude', cwd: CWD, prompt: 'x' });
  h.adapter.last.cb.onSessionReady(h.adapter.last.generation, 's3');
  await tm3.drain(r.taskId);
  await new Promise((res) => setImmediate(res));
  await tm3.drain(r.taskId);
  t.mock.timers.tick(5 * 60_000);
  for (let i = 0; i < 5; i++) {
    await new Promise((res) => setImmediate(res));
    await tm3.drain(r.taskId);
  }
  assert.equal(h.registry.getTask(r.taskId)!.stalledWarning, true);
  t.mock.timers.reset();
  await tm3.gracefulStopAll();
  assert.equal(h.registry.getTask(r.taskId)!.state, 'idle');
  assert.equal(h.registry.getTask(r.taskId)!.stalledWarning, false, '停机后不残留告警');
});

test('gracefulStopAll：优雅关闭超时的进程经 forceKill 强杀并计入 forceKilled', async (t) => {
  const h = await setup(t);
  await spawnWorking(h);
  const hd = h.adapter.last;
  hd.closeGracefully = () => new Promise<void>(() => undefined); // 永不结束
  const report = await h.tm.gracefulStopAll();
  assert.equal(report.forceKilled, 1);
  assert.equal(report.gracefulClosed, 0);
  assert.equal(hd.killed, 1);
});

test('锁内串行：对同一 idle 任务并发 reply，恰好一个成功，其余因“运行中”被拒', async (t) => {
  const h = await setup(t);
  const { ownerToken } = await spawnWorking(h);
  h.adapter.last.cb.onTurnCompleted(h.adapter.last.generation, 'ok');
  await h.settle();
  const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => h.tm.reply('1', ownerToken, `r${i}`)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected' && /运行中/.test(String(r.reason))).length, 4);
  assert.equal(h.adapter.last.sent.length, 2);
});
