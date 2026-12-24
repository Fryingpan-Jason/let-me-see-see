// S6：接手 / 交还 / attach 准入与重连 / 网页按钮 / 可能冲突。假适配器 + 注入的终端拉起函数（绝不真弹窗）。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { copyFile, writeFile } from 'node:fs/promises';
import { NO_NEW_TURN_NOTE, TaskError, TaskManager } from '../../src/core/task-manager.js';
import { ConflictTracker } from '../../src/core/conflict-tracker.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { EventStore } from '../../src/store/event-store.js';
import { RegistryStore } from '../../src/store/registry-store.js';
import type { HubConfig, HubEvent, TranscriptMessage } from '../../src/shared/types.js';
import { FakeAdapter } from '../fakes.js';
import { makeTempDir } from '../helpers.js';

const CWD = 'D:\\work\\proj';

interface H {
  tm: TaskManager;
  adapter: FakeAdapter;
  registry: RegistryStore;
  events: EventStore;
  config: ConfigStore;
  launched: string[];
  launchError: { value: string | null };
  snapshot: { files: string[] };
  settle(id?: string): Promise<void>;
  eventsOf(id: string): HubEvent[];
  state(id?: string): string;
  newManager(): TaskManager;
}

async function setup(t: TestContext, cfg: Partial<HubConfig> = {}): Promise<H> {
  const dir = await makeTempDir(t);
  const config = new ConfigStore(path.join(dir, 'config.json'));
  await config.load();
  if (Object.keys(cfg).length) await config.patch(cfg);
  const registry = new RegistryStore(path.join(dir, 'registry.json'));
  await registry.load();
  const events = new EventStore({ eventsPath: path.join(dir, 'e.jsonl'), metaPath: path.join(dir, 'm.json'), retention: () => ({ maxTotal: 5000, days: 7 }) });
  await events.load();
  const adapter = new FakeAdapter();
  const launched: string[] = [];
  const launchError = { value: null as string | null };
  const snapshot = { files: [] as string[] };
  const tracker = new ConflictTracker(async () => snapshot.files);
  const make = () => {
    const m = new TaskManager({
      registry,
      events,
      config,
      getAdapter: () => adapter,
      conflictTracker: tracker,
      launchAttachTerminal: (id) => {
        if (launchError.value) throw new Error(launchError.value);
        launched.push(id);
      },
    });
    t.after(() => m.clearAllTimers());
    return m;
  };
  const tm = make();
  const h: H = {
    tm,
    adapter,
    registry,
    events,
    config,
    launched,
    launchError,
    snapshot,
    async settle(id = '1') {
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setImmediate(r));
        await h.tm.drain(id);
      }
    },
    eventsOf(id) {
      const r = events.query({ taskIds: [id], afterSeq: 0 });
      return r.status === 'ok' ? r.events : [];
    },
    state: (id = '1') => registry.getTask(id)!.state,
    newManager: make,
  };
  return h;
}

/** 启动一个任务并跑完第一轮，得到 idle（进程仍在）。 */
async function idleTask(h: H, reply = '第一轮结论'): Promise<string> {
  const r = await h.tm.spawn({ harness: 'claude', cwd: CWD, prompt: 'x' });
  const hd = h.adapter.last;
  hd.cb.onSessionReady(hd.generation, `sess-${r.taskId}`);
  await h.settle(r.taskId);
  hd.cb.onTurnCompleted(hd.generation, reply);
  await h.settle(r.taskId);
  return r.taskId;
}

const types = (h: H, id = '1') => h.eventsOf(id).map((e) => e.type);

test('working 点 [接手]：打断并关闭后台进程；终端只在进程退出（当代）时拉起一次，且不早于退出', async (t) => {
  const h = await setup(t);
  const id = await idleTask(h);
  const { ownerToken } = { ownerToken: h.registry.getTask(id)!.ownerToken };
  await h.tm.reply(id, ownerToken, '再干');
  const hd = h.adapter.last;
  hd.closeGracefully = async () => {
    hd.closed += 1; // 不立刻退出：模拟进程还在收尾
  };
  const r = await h.tm.handoff(id, false);
  assert.deepEqual(r, { taskId: id, state: 'handing_off', detachMode: false });
  await h.settle(id);
  assert.equal(hd.interrupted, 1);
  assert.equal(hd.closed, 1);
  assert.equal(hd.expected, true);
  assert.deepEqual(h.launched, [], '进程还没退出，绝不拉起终端');
  hd.cb.onTurnCompleted(hd.generation, '交接中自然结束的回合');
  hd.cb.onProcessExited(hd.generation, 1, true);
  hd.cb.onProcessExited(hd.generation, 1, true); // 重复退出回调：不得双开
  await h.settle(id);
  assert.deepEqual(h.launched, [id]);
  assert.deepEqual(types(h, id), ['turn_completed', 'user_takeover'], '交接中自然结束的回合不发给主控');
});

test('idle（进程已回收）点 [接手]：立即拉起终端；30 秒内 attach 没连上 → takeover_done 并记录原因', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup(t, { idleRecycleMinutes: 1, attachConnectTimeoutSec: 30 });
  const id = await idleTask(h);
  t.mock.timers.tick(60_000); // 空闲回收
  await h.settle(id);
  assert.equal(h.adapter.last.closed, 1);
  await h.tm.handoff(id, false);
  await h.settle(id);
  assert.deepEqual(h.launched, [id]);
  t.mock.timers.tick(30_000);
  await h.settle(id);
  assert.equal(h.state(id), 'takeover_done');
  assert.match(h.registry.getTask(id)!.lastError!, /30 秒内没有连上/);
});

test('有后台进程但打断后迟迟不退出：10 秒 handoffInterruptTimer 只强杀，强杀触发的退出回调才拉起终端', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup(t);
  const id = await idleTask(h);
  const hd = h.adapter.last;
  hd.closeGracefully = async () => undefined; // 永不退出
  await h.tm.handoff(id, false);
  await h.settle(id);
  assert.deepEqual(h.launched, []);
  t.mock.timers.tick(10_000);
  await h.settle(id);
  assert.equal(hd.killed, 1);
  assert.deepEqual(h.launched, [id]);
});

test('D1：takeover_done 点 [彻底接管] 直接 detached、不弹窗；idle 点 [彻底接管] 先进 handing_off(detach=true)', async (t) => {
  const h = await setup(t);
  const id = await idleTask(h);
  await h.tm.handoff(id, true);
  await h.settle(id);
  assert.equal(h.state(id), 'handing_off');
  assert.equal(h.registry.getTask(id)!.detachMode, true);
  h.adapter.last.cb.onProcessExited(h.adapter.last.generation, 0, true);
  await h.settle(id);
  assert.deepEqual(h.launched, [id]);
  await h.tm.onAttachConnected(id, 'c1');
  await h.tm.onAttachDisconnected(id, 'c1');
  assert.equal(h.state(id), 'detached', '彻底接管的终端关闭后进 detached');
  assert.deepEqual(types(h, id), ['turn_completed', 'user_detached'], 'user_detached 只发一次');

  const id2 = await idleTask(h);
  await h.tm.handoff(id2, false);
  h.adapter.last.cb.onProcessExited(h.adapter.last.generation, 0, true);
  await h.settle(id2);
  await h.tm.onAttachConnected(id2, 'c2');
  await h.tm.onAttachDisconnected(id2, 'c2');
  assert.equal(h.state(id2), 'takeover_done');
  const before = h.launched.length;
  const r = await h.tm.handoff(id2, true);
  assert.equal(r.state, 'detached');
  assert.equal(h.launched.length, before, 'takeover_done 点彻底接管不弹窗');
  assert.deepEqual(types(h, id2), ['turn_completed', 'user_takeover', 'user_detached']);
});

test('detached 点 [再次接手]（detach=true）：进 handing_off，但不重复发 user_detached', async (t) => {
  const h = await setup(t);
  const id = await idleTask(h);
  await h.tm.handoff(id, true);
  h.adapter.last.cb.onProcessExited(h.adapter.last.generation, 0, true);
  await h.settle(id);
  await h.tm.onAttachConnected(id, 'c1');
  await h.tm.onAttachDisconnected(id, 'c1');
  assert.equal(h.state(id), 'detached');
  const r = await h.tm.handoff(id, true);
  assert.deepEqual(r, { taskId: id, state: 'handing_off', detachMode: true });
  await h.settle(id);
  assert.deepEqual(h.launched, [id, id], '再次接手照常拉起终端');
  assert.deepEqual(types(h, id), ['turn_completed', 'user_detached'], 'user_detached 自始至终只发一次');
});

test('恢复类操作清掉残留的红色错误：再次接手、attach 连上、reply、继续放行、cancel', async (t) => {
  const h = await setup(t, { autoRoundLimit: 1 });
  h.launchError.value = '第一次拉起失败';
  const id = await idleTask(h); // autoRoundLimit=1 → paused_round_limit
  assert.equal(h.state(id), 'paused_round_limit');
  const setErr = async () => {
    const task = h.registry.getTask(id)!;
    task.lastError = '旧错误';
    await h.registry.upsertTask(task);
  };
  await setErr();
  await h.tm.resumeRoundLimit(id);
  assert.equal(h.registry.getTask(id)!.lastError, undefined, '继续放行清错误');

  h.adapter.last.cb.onProcessExited(h.adapter.last.generation, 0, true);
  await h.settle(id);
  await h.tm.handoff(id, false);
  await h.settle(id);
  assert.match(h.registry.getTask(id)!.lastError!, /第一次拉起失败/);
  h.launchError.value = null;
  await h.tm.handoff(id, false);
  assert.equal(h.registry.getTask(id)!.lastError, undefined, '再次接手清错误');
  await setErr();
  await h.tm.onAttachConnected(id, 'c');
  assert.equal(h.registry.getTask(id)!.lastError, undefined, 'attach 连上清错误');

  await h.tm.onAttachDisconnected(id, 'c');
  h.adapter.readHistory = async () => [];
  await h.tm.handback(id);
  await setErr();
  const owner = h.registry.getTask(id)!.ownerToken;
  await h.tm.reply(id, owner, '继续');
  assert.equal(h.registry.getTask(id)!.lastError, undefined, 'reply 清错误');
  await setErr();
  await h.tm.cancel(id, owner);
  assert.equal(h.registry.getTask(id)!.lastError, undefined, 'cancel 回 idle 清错误');
});

test('接手中升级为彻底接管：只升级 detachMode 并发唯一一次 user_detached；重复点被拒', async (t) => {
  const h = await setup(t);
  const id = await idleTask(h);
  await h.tm.handoff(id, false);
  h.adapter.last.cb.onProcessExited(h.adapter.last.generation, 0, true);
  await h.settle(id);
  await h.tm.onAttachConnected(id, 'c1');
  assert.equal(h.state(id), 'takeover');
  await assert.rejects(h.tm.handoff(id, false), /已在接手中/);
  const r = await h.tm.handoff(id, true);
  assert.deepEqual(r, { taskId: id, state: 'takeover', detachMode: true });
  await assert.rejects(h.tm.handoff(id, true), /已是彻底接管/);
  await h.tm.onAttachDisconnected(id, 'c1');
  assert.equal(h.state(id), 'detached');
  assert.deepEqual(types(h, id), ['turn_completed', 'user_takeover', 'user_detached']);
});

test('attach 准入：只在 handing_off 且无连接时放行；锁内二次校验防双开；旧连接迟到断开被忽略', async (t) => {
  const h = await setup(t);
  const id = await idleTask(h);
  assert.equal(await h.tm.canAcceptAttach(id), false, 'idle 不可 attach');
  await assert.rejects(h.tm.getAttachSpec(id), (e: unknown) => e instanceof TaskError && e.code === 'invalid_state');
  await h.tm.handoff(id, false);
  assert.equal(await h.tm.canAcceptAttach(id), true);
  const spec = await h.tm.getAttachSpec(id);
  assert.deepEqual(spec, { taskId: id, cwd: 'd:\\work\\proj', exe: 'C:\\fake\\claude.exe', args: ['--resume', `sess-${id}`], envExtra: { LMSS_CHILD: '1' } });
  await h.tm.onAttachConnected(id, 'first');
  await assert.rejects(h.tm.onAttachConnected(id, 'second'), /已有接手终端/);
  assert.equal(await h.tm.canAcceptAttach(id), false);
  await h.tm.onAttachDisconnected(id, 'stale-conn');
  assert.equal(h.state(id), 'takeover', '不是当前连接的断开不处理');
});

test('拉起终端失败：立刻转 takeover_done 并记录原因，可再次接手', async (t) => {
  const h = await setup(t);
  h.launchError.value = 'wt.exe 不存在';
  const id = await idleTask(h);
  h.adapter.last.cb.onProcessExited(h.adapter.last.generation, 0, true); // 先让进程没了
  await h.settle(id);
  await h.tm.handoff(id, false);
  await h.settle(id);
  assert.equal(h.state(id), 'takeover_done');
  assert.match(h.registry.getTask(id)!.lastError!, /拉起原生 CLI 终端失败：wt\.exe 不存在/);
  h.launchError.value = null;
  await h.tm.handoff(id, false);
  await h.settle(id);
  assert.deepEqual(h.launched, [id]);
});

function history(...replies: string[]): TranscriptMessage[] {
  return replies.map((text) => ({ role: 'assistant' as const, blocks: [{ type: 'text' as const, text }] }));
}

async function toTakeoverDone(h: H, id: string): Promise<void> {
  await h.tm.handoff(id, false);
  h.adapter.last.cb.onProcessExited(h.adapter.last.generation, 0, true);
  await h.settle(id);
  await h.tm.onAttachConnected(id, 'c');
  await h.tm.onAttachDisconnected(id, 'c');
}

test('交还：锁外读回最新结论 → idle、轮数清零、handback_completed 带回复与人类备注', async (t) => {
  const h = await setup(t);
  const id = await idleTask(h, '旧结论');
  await toTakeoverDone(h, id);
  h.adapter.readHistory = async () => history('旧结论', '用户在终端里改出来的新结论');
  const r = await h.tm.handback(id, '  我把方向改成了 B 方案  ');
  assert.deepEqual([r.taskId, r.state], [id, 'idle']);
  assert.equal(r.handbackPackage.completeness, 'best_effort', '终端接手只能靠历史读回，如实标注');
  const task = h.registry.getTask(id)!;
  assert.equal(task.lastHandbackId, r.handbackId);
  assert.equal(task.takeoverChannel, null);
  assert.equal(task.autoRounds, 0);
  assert.equal(task.detachMode, false);
  assert.equal(task.lastTurnSummary, '用户在终端里改出来的新结论');
  const ev = h.eventsOf(id).at(-1)!;
  assert.equal(ev.type, 'handback_completed');
  assert.equal(ev.replyText, '用户在终端里改出来的新结论');
  assert.equal(ev.humanNote, '我把方向改成了 B 方案');
  // 交还后 reply 自动 resume
  const resumed = await h.tm.reply(id, task.ownerToken, '继续');
  assert.equal(resumed.state, 'working');
  assert.equal(h.adapter.last.opts.resumeSessionId, `sess-${id}`);
});

test('交还：接手期间没有新回合时注明；读回失败留在原态并报 readback_failed，可重试', async (t) => {
  const h = await setup(t);
  const id = await idleTask(h, '唯一的结论');
  await toTakeoverDone(h, id);
  h.adapter.readHistory = async () => {
    throw new Error('会话文件被占用');
  };
  await assert.rejects(h.tm.handback(id), (e: unknown) => e instanceof TaskError && e.code === 'readback_failed');
  assert.equal(h.state(id), 'takeover_done');
  assert.match(h.registry.getTask(id)!.lastError!, /会话文件被占用/);
  h.adapter.readHistory = async () => history('唯一的结论');
  await h.tm.handback(id);
  const ev = h.eventsOf(id).at(-1)!;
  assert.equal(ev.replyText, `${NO_NEW_TURN_NOTE}\n唯一的结论`);
  assert.equal(h.registry.getTask(id)!.lastError, undefined, '交还成功清掉错误');
});

test('交还：读回期间任务又被接手（epoch 变化）→ 拒绝，不误转 idle', async (t) => {
  const h = await setup(t);
  const id = await idleTask(h);
  await toTakeoverDone(h, id);
  let release!: () => void;
  h.adapter.readHistory = () => new Promise<TranscriptMessage[]>((r) => (release = () => r(history('x'))));
  const pending = h.tm.handback(id);
  await h.settle(id);
  await h.tm.handoff(id, false); // 读回进行中用户又点了 [再次接手]
  release();
  await assert.rejects(pending, /交还期间又被接手/);
  assert.equal(h.state(id), 'handing_off');
});

test('图片附件重试前重新校验本地文件，失效时不发送，恢复后不重复路径', async t => {
  const h = await setup(t);
  const cwd = await makeTempDir(t);
  const file = path.join(cwd, 'preview.png');
  await copyFile('assets/icon-64.png', file);
  const { taskId } = await h.tm.spawn({ harness: 'claude', cwd, prompt: 'Inspect.', attachments: ['preview.png'] });
  const hd = h.adapter.last;
  hd.cb.onSessionReady(hd.generation, 'sess-1');
  hd.cb.onQuotaExhausted(hd.generation, '限额');
  await h.settle(taskId);
  await writeFile(file, 'not an image');
  await assert.rejects(h.tm.retryQuota(taskId), /附件不可用/);
  assert.equal(hd.sent.length, 1);
  await copyFile('assets/icon-64.png', file);
  hd.images = [];
  await h.tm.retryQuota(taskId);
  assert.equal(hd.images.length, 1);
  assert.equal(hd.sent[0], hd.sent[1]);
});

test('首轮限额重试：同进程和重启后都只带一次派发时的授权语，历史只显示原文', async (t) => {
  const h = await setup(t, { authWrapperPrompt: '  只读指定材料  ' });
  const { taskId: id } = await h.tm.spawn({ harness: 'claude', cwd: CWD, prompt: '核对结果' });
  const hd = h.adapter.last;
  const expected = '只读指定材料\n\n核对结果';
  assert.deepEqual(hd.sent, [expected]);
  hd.cb.onSessionReady(hd.generation, 'sess-1');
  hd.cb.onQuotaExhausted(hd.generation, '限额');
  await h.settle(id);
  await h.config.patch({ authWrapperPrompt: '已更换的全局授权语' });
  await h.tm.retryQuota(id);
  assert.deepEqual(hd.sent, [expected, expected]);

  hd.cb.onQuotaExhausted(hd.generation, '再次限额');
  hd.cb.onProcessExited(hd.generation, 0, true);
  await h.settle(id);
  assert.deepEqual(h.eventsOf(id).map((e) => e.userText), ['核对结果', '核对结果']);
  h.tm.clearAllTimers();
  await h.registry.load();
  const restarted = h.newManager();
  await restarted.recoverAfterRestart();
  await restarted.retryQuota(id);
  assert.equal(h.adapter.last.opts.resumeSessionId, 'sess-1');
  assert.deepEqual(h.adapter.last.sent, [expected]);
});

test('后续回合即使与首轮同文且轮数已清零，重试也不加首轮授权语', async (t) => {
  const h = await setup(t, { authWrapperPrompt: '仅用于首轮', autoRoundLimit: 1 });
  const id = await idleTask(h);
  await h.tm.resumeRoundLimit(id);
  await h.tm.reply(id, h.registry.getTask(id)!.ownerToken, 'x');
  const hd = h.adapter.last;
  hd.cb.onQuotaExhausted(hd.generation, '限额');
  await h.settle(id);
  await h.tm.retryQuota(id);
  assert.deepEqual(hd.sent, ['仅用于首轮\n\nx', 'x', 'x']);
});

test('未保存授权语的任务按原文重试，不套用当前配置', async (t) => {
  const h = await setup(t, { authWrapperPrompt: '  ' });
  const { taskId: id } = await h.tm.spawn({ harness: 'claude', cwd: CWD, prompt: '核对' });
  const hd = h.adapter.last;
  hd.cb.onSessionReady(hd.generation, 'sess-1');
  hd.cb.onQuotaExhausted(hd.generation, '限额');
  await h.settle(id);
  await h.config.patch({ authWrapperPrompt: '新授权语' });
  await h.tm.retryQuota(id);
  assert.deepEqual(hd.sent, ['核对', '核对']);
});

test('网页按钮：[继续放行] 清零轮数发 resumed_by_user；[重试] 重发 lastPrompt（无进程则 resume）；[中止] 免 owner_token', async (t) => {
  const h = await setup(t, { autoRoundLimit: 1 });
  const id = await idleTask(h);
  assert.equal(h.state(id), 'paused_round_limit');
  await h.tm.resumeRoundLimit(id);
  assert.equal(h.state(id), 'idle');
  assert.equal(h.registry.getTask(id)!.autoRounds, 0);
  assert.equal(types(h, id).at(-1), 'resumed_by_user');

  const owner = h.registry.getTask(id)!.ownerToken;
  await h.tm.reply(id, owner, '再来一轮');
  const hd = h.adapter.last;
  hd.cb.onQuotaExhausted(hd.generation, '额度用尽');
  await h.settle(id);
  await h.tm.retryQuota(id);
  assert.equal(h.state(id), 'working');
  assert.equal(hd.sent.at(-1), '再来一轮', '同进程原样重发');
  hd.cb.onQuotaExhausted(hd.generation, '又用尽了');
  await h.settle(id);
  hd.cb.onProcessExited(hd.generation, 0, true);
  await h.settle(id);
  await h.tm.retryQuota(id);
  assert.equal(h.adapter.last.opts.resumeSessionId, `sess-${id}`, '进程已没了就 resume');
  assert.deepEqual(h.adapter.last.sent, ['再来一轮']);

  const r = await h.tm.abort(id);
  assert.equal(r.state, 'idle');
  await assert.rejects(h.tm.resumeRoundLimit(id), /不能执行/);
});

test('重启后 takeover：进入重连窗口，attach 可重连；超时则按 detachMode 落位', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup(t, { attachConnectTimeoutSec: 30 });
  const id = await idleTask(h);
  await h.tm.handoff(id, false);
  h.adapter.last.cb.onProcessExited(h.adapter.last.generation, 0, true);
  await h.settle(id);
  await h.tm.onAttachConnected(id, 'c');
  assert.equal(h.state(id), 'takeover');

  const tm2 = h.newManager(); // 模拟 Daemon 重启
  await tm2.recoverAfterRestart();
  assert.equal(h.state(id), 'takeover');
  assert.equal(await tm2.canAcceptAttach(id), true, '重连窗口内允许 attach 重新连上');
  await tm2.onAttachConnected(id, 'c-again');
  t.mock.timers.tick(30_000);
  await tm2.drain(id);
  assert.equal(h.state(id), 'takeover', '已重连就不超时');

  const tm3 = h.newManager();
  await tm3.recoverAfterRestart();
  t.mock.timers.tick(30_000);
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await tm3.drain(id);
  }
  assert.equal(h.state(id), 'takeover_done', '重连窗口超时 → takeover_done');
});

test('可能冲突：同目录两个任务改到同一文件 → 回合事件带 conflictFiles，双方卡片都标红', async (t) => {
  const h = await setup(t);
  const a = await h.tm.spawn({ harness: 'claude', cwd: CWD, prompt: 'a' });
  const ha = h.adapter.last;
  ha.cb.onSessionReady(ha.generation, 'sa');
  const b = await h.tm.spawn({ harness: 'claude', cwd: 'd:/work/proj/', prompt: 'b' });
  const hb = h.adapter.last;
  hb.cb.onSessionReady(hb.generation, 'sb');
  await h.settle(a.taskId);
  await h.settle(b.taskId);

  ha.cb.onFileTouched(ha.generation, 'd:\\work\\proj\\src\\x.ts');
  ha.cb.onTurnCompleted(ha.generation, 'a 改了 x');
  await h.settle(a.taskId);
  assert.deepEqual(h.eventsOf(a.taskId).at(-1)!.conflictFiles, undefined, '只有一家改过，不算冲突');

  hb.cb.onFileTouched(hb.generation, 'D:/work/proj/src/x.ts');
  hb.cb.onFileTouched(hb.generation, 'd:\\work\\proj\\src\\y.ts');
  hb.cb.onTurnCompleted(hb.generation, 'b 也改了 x');
  await h.settle(b.taskId);
  await h.settle(a.taskId);
  assert.deepEqual(h.eventsOf(b.taskId).at(-1)!.conflictFiles, ['d:\\work\\proj\\src\\x.ts']);
  assert.deepEqual(h.registry.getTask(b.taskId)!.possibleConflicts, ['d:\\work\\proj\\src\\x.ts']);
  assert.deepEqual(h.registry.getTask(a.taskId)!.possibleConflicts, ['d:\\work\\proj\\src\\x.ts'], '另一方的卡片也被刷新');
});

test('没有终端界面的 harness（适配器不实现 buildAttachSpec）：[接手] 直接拒绝，任务原样不动', async (t) => {
  const h = await setup(t);
  const id = await idleTask(h);
  (h.adapter as { buildAttachSpec?: unknown }).buildAttachSpec = undefined;
  await assert.rejects(h.tm.handoff(id, false), (e: unknown) => e instanceof TaskError && e.code === 'invalid_input' && /面板/.test(e.message));
  assert.equal(h.state(id), 'idle');
  assert.deepEqual(h.launched, []);
  assert.ok(!types(h, id).includes('user_takeover'));
});
