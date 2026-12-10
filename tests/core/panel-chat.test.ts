// 方案 A 严格单写者：面板接手 / 单聊 / 分层交还包 / 重启不丢 / 归档 / 工作区差量兜底。假适配器，不起任何真实 CLI。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { TaskError, TaskManager } from '../../src/core/task-manager.js';
import { ConflictTracker } from '../../src/core/conflict-tracker.js';
import { fitHandbackBudget } from '../../src/core/panel-timeline.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { EventStore } from '../../src/store/event-store.js';
import { RegistryStore } from '../../src/store/registry-store.js';
import type { HubConfig, HubEvent } from '../../src/shared/types.js';
import { FakeAdapter } from '../fakes.js';
import { makeDataDir, makeTempDir } from '../helpers.js';
import { startTestServer } from '../server-harness.js';

const CWD = 'D:\\work\\proj';

async function setup(t: TestContext, opts: { cfg?: Partial<HubConfig>; cwd?: string; tracker?: ConflictTracker } = {}) {
  const dir = await makeTempDir(t);
  const config = new ConfigStore(path.join(dir, 'config.json'));
  await config.load();
  if (opts.cfg) await config.patch(opts.cfg);
  const adapter = new FakeAdapter();
  const snapshot = { files: [] as string[] };
  const tracker = opts.tracker ?? new ConflictTracker(async () => snapshot.files);
  const cwd = opts.cwd ?? CWD;

  /** 按磁盘重新装一套 store + TaskManager，模拟 Daemon 重启。 */
  const boot = async () => {
    const registry = new RegistryStore(path.join(dir, 'registry.json'));
    await registry.load();
    const events = new EventStore({ eventsPath: path.join(dir, 'e.jsonl'), metaPath: path.join(dir, 'm.json'), retention: () => ({ maxTotal: 5000, days: 7 }) });
    await events.load();
    const tm = new TaskManager({ registry, events, config, getAdapter: () => adapter, conflictTracker: tracker, launchAttachTerminal: () => undefined });
    t.after(() => tm.clearAllTimers());
    return { registry, events, tm };
  };
  const h = {
    ...(await boot()),
    adapter,
    snapshot,
    async restart() {
      h.tm.clearAllTimers();
      Object.assign(h, await boot());
      await h.tm.recoverAfterRestart();
    },
    async settle() {
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setImmediate(r));
        await h.tm.drain('1');
      }
    },
    /** 派一个任务并让它就绪（working）。 */
    async working(prompt = '主控的首轮指令') {
      const r = await h.tm.spawn({ harness: 'claude', cwd, prompt });
      adapter.last.cb.onSessionReady(adapter.last.generation, 'sess-1');
      await h.settle();
      return r.ownerToken;
    },
    async finish(text: string) {
      adapter.last.cb.onTurnCompleted(adapter.last.generation, text);
      await h.settle();
      await waitFor(() => h.task().state !== 'working');
    },
    task: () => h.registry.getTask('1')!,
    allEvents(): HubEvent[] {
      const r = h.events.query({ taskIds: ['1'], afterSeq: 0, limit: 1000 });
      return r.status === 'ok' ? r.events : [];
    },
    /** 主控 wait 看得到的事件。 */
    masterTypes(): string[] {
      const r = h.events.query({ ownerToken: h.task().ownerToken, afterSeq: 0, excludeActor: 'human' });
      return r.status === 'ok' ? r.events.map((e) => e.type) : [];
    },
  };
  return h;
}

/** 回合收尾里有锁外的 git / stat，轮询等它落地。 */
async function waitFor(cond: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const invalid = (re: RegExp) => (err: unknown) => err instanceof TaskError && err.code === 'invalid_state' && re.test(err.message);

test('运行中禁止插话：working 时 sendHumanTurn 被拒且什么都没发给子代理', async (t) => {
  const h = await setup(t);
  await h.working();
  await assert.rejects(h.tm.sendHumanTurn('1', '插一句'), invalid(/运行中不能插话/));
  assert.equal(h.adapter.last.sent.length, 1);
  assert.equal(h.task().state, 'working');
  assert.deepEqual(h.allEvents(), []);
});

test('显式 panelTakeover：打断主控回合、锁住主控；旧回合的迟到结果被丢弃', async (t) => {
  const h = await setup(t);
  const owner = await h.working();
  const old = h.adapter.last;
  const r = await h.tm.panelTakeover('1');
  await h.settle();
  assert.deepEqual(r, { taskId: '1', state: 'takeover_done', interruptedMidTurn: true });
  assert.equal(old.interrupted, 1);
  assert.equal(old.closed, 1);
  assert.equal(h.task().takeoverChannel, 'panel');
  assert.equal(h.task().takeoverStartSeq, 0);
  old.cb.onTurnCompleted(old.generation, '迟到的结果');
  await h.settle();
  assert.deepEqual(h.masterTypes(), ['user_takeover']);
  await assert.rejects(h.tm.reply('1', owner, '主控插话'), invalid(/等待用户交还/));
  await assert.rejects(h.tm.cancel('1', owner), invalid(/等待用户交还/));
  // 幂等
  assert.equal((await h.tm.panelTakeover('1')).state, 'takeover_done');
  assert.deepEqual(h.masterTypes(), ['user_takeover']);
});

test('多轮单聊：同一进程 sendTurn、不计往返轮数、主控看不到过程、交还包逐字带回原话', async (t) => {
  const h = await setup(t, { cfg: { autoRoundLimit: 2 } });
  const owner = await h.working();
  await h.finish('主控回合的结论');
  assert.equal(h.task().autoRounds, 1);
  const proc = h.adapter.last;

  await h.tm.sendHumanTurn('1', '  换成方案 B\n保留空行  ');
  assert.equal(h.task().state, 'working');
  await assert.rejects(h.tm.sendHumanTurn('1', '又插一句'), invalid(/运行中不能插话/));
  await assert.rejects(h.tm.reply('1', owner, 'x'), invalid(/用户接手中/));
  await assert.rejects(h.tm.cancel('1', owner), invalid(/用户接手中/));
  proc.cb.onActivity(proc.generation, '修改文件', 'Edit', 'started');
  proc.cb.onActivity(proc.generation, '工具调用完成', undefined, 'completed');
  proc.cb.onFileTouched(proc.generation, 'd:\\work\\proj\\b.ts');
  proc.cb.onFileTouched(proc.generation, 'd:\\work\\proj\\b.ts'); // agy 同一文件会报两次
  await h.finish('已换成 B');
  assert.equal(h.task().state, 'takeover_done');
  assert.equal(h.task().takeoverChannel, 'panel');

  await h.tm.sendHumanTurn('1', '再补个测试');
  await h.finish('测试补好了');
  assert.deepEqual(proc.sent.slice(1), ['  换成方案 B\n保留空行  ', '再补个测试']);
  assert.equal(h.adapter.handles.length, 1, '复用同一个进程');
  assert.equal(h.task().autoRounds, 1, '人类回合不计轮数');
  assert.deepEqual(h.masterTypes(), ['turn_completed', 'user_takeover']);

  const detail = await h.tm.getPanelTaskDetail('1');
  assert.equal('ownerToken' in detail.task, false);
  assert.ok(!JSON.stringify(detail).includes(owner));
  assert.equal(detail.initialPrompt, '主控的首轮指令');
  assert.deepEqual(detail.turns.map((x) => [x.actor, x.finalText]), [['orchestrator', '主控回合的结论'], ['human', '已换成 B'], ['human', '测试补好了']]);
  assert.deepEqual(detail.turns[1]!.steps.map((s) => [s.toolName, s.status]), [['Edit', 'completed']]);
  assert.equal(detail.handbackPreview!.humanTurns.length, 2);

  const r = await h.tm.handback('1', '按 B 继续');
  const pkg = r.handbackPackage;
  assert.equal(r.state, 'idle');
  assert.equal(pkg.completeness, 'complete');
  assert.equal(pkg.interruptedMidTurn, false);
  assert.equal(pkg.humanNote, '按 B 继续');
  assert.deepEqual(pkg.humanTurns, [
    { text: '  换成方案 B\n保留空行  ', childFinal: '已换成 B', files: ['d:\\work\\proj\\b.ts'] },
    { text: '再补个测试', childFinal: '测试补好了', files: [] },
  ]);
  assert.deepEqual(pkg.workspaceDiff, ['d:\\work\\proj\\b.ts']);
  assert.deepEqual(pkg.transcriptRef, { taskId: '1', fromSeq: 1 });
  assert.deepEqual([h.task().autoRounds, h.task().takeoverChannel, h.task().takeoverStartSeq], [0, null, null]);
  const ev = h.allEvents().at(-1)!;
  assert.deepEqual([ev.type, ev.replyText, ev.handbackId], ['handback_completed', '测试补好了', r.handbackId]);
  assert.deepEqual(h.masterTypes(), ['turn_completed', 'user_takeover', 'handback_completed']);
});

test('Daemon 重启：接手起点与时间线不丢；跑到一半的人类回合回到接手态继续锁主控', async (t) => {
  const h = await setup(t);
  const owner = await h.working();
  await h.finish('主控结论');
  await h.tm.sendHumanTurn('1', '第一句');
  await h.finish('回应一');
  const startSeq = h.task().takeoverStartSeq;
  await h.tm.sendHumanTurn('1', '第二句（还没答完就重启）');
  await h.restart();

  assert.equal(h.task().state, 'takeover_done');
  assert.equal(h.task().takeoverStartSeq, startSeq);
  await assert.rejects(h.tm.cancel('1', owner), invalid(/等待用户交还/));
  assert.equal(h.task().unsyncedHumanTurns, 2);
  const detail = await h.tm.getPanelTaskDetail('1');
  assert.deepEqual(detail.turns.map((x) => [x.actor, x.prompt, x.finalText, x.interrupted]), [
    ['orchestrator', '主控的首轮指令', '主控结论', false],
    ['human', '第一句', '回应一', false],
    ['human', '第二句（还没答完就重启）', '', true],
  ]);

  // 进程没了：下一句按 session_id resume
  await h.tm.sendHumanTurn('1', '第三句');
  assert.equal(h.adapter.last.opts.resumeSessionId, 'sess-1');
  await h.finish('回应三');
  const pkg = (await h.tm.handback('1')).handbackPackage;
  assert.equal(pkg.completeness, 'complete');
  assert.equal(pkg.interruptedMidTurn, true);
  assert.deepEqual(pkg.humanTurns.map((x) => x.text), ['第一句', '第二句（还没答完就重启）', '第三句']);
  assert.match(pkg.humanTurns[1]!.childFinal, /这一轮没有完成/);
});

test('停下自己的人类回合：仍是接手态，不解锁主控', async (t) => {
  const h = await setup(t);
  await h.working();
  await h.finish('x');
  await h.tm.sendHumanTurn('1', '跑个很慢的事');
  assert.equal((await h.tm.abort('1')).state, 'takeover_done');
  await h.settle();
  assert.equal(h.task().takeoverChannel, 'panel');
  // 旧进程已退役：下一句换新进程 resume
  await h.tm.sendHumanTurn('1', '换个做法');
  assert.equal(h.adapter.handles.length, 2);
  await h.finish('好');
  assert.equal(h.task().state, 'takeover_done');
});

test('旧进程还没退干净时，下一句人类消息等它退出才启动新的写入方', async (t) => {
  const h = await setup(t);
  await h.working();
  const old = h.adapter.last;
  let release!: () => void;
  old.closeGracefully = () => new Promise<void>((r) => (release = r));
  await h.tm.panelTakeover('1');
  const sending = h.tm.sendHumanTurn('1', '接着聊');
  await h.settle();
  assert.equal(h.adapter.handles.length, 1, '旧进程未退出，绝不开第二个');
  release();
  await sending;
  assert.equal(h.adapter.handles.length, 2);
});

test('归档：只打标记并持久化；进行中不许归档；再次使用自动取消归档', async (t) => {
  const h = await setup(t);
  const owner = await h.working();
  await assert.rejects(h.tm.archiveTask('1'), invalid(/停下后才能归档/));
  await h.finish('x');
  assert.deepEqual(await h.tm.archiveTask('1'), { taskId: '1', archived: true, nativeSynced: false, note: 'claude CLI 没有原生归档，只在 AgentHub 里折叠' });
  assert.equal(h.registry.listTasks({ limit: 10, excludeArchived: true }).tasks.length, 0);
  assert.equal(h.registry.listTasks({ limit: 10 }).tasks.length, 1);
  await h.restart();
  assert.equal(h.task().archived, true);
  await h.tm.reply('1', owner, '返工');
  assert.notEqual(h.task().archived, true);
});

test('交还包预算：人类原话逐字不裁；其次是子代理回复（新的优先）；最后是文件清单', () => {
  const files = Array.from({ length: 60 }, (_, i) => `d:\\work\\proj\\file-${i}.ts`);
  const pkg = fitHandbackBudget(
    {
      handbackId: 'hb',
      completeness: 'complete',
      interruptedMidTurn: false,
      humanTurns: [
        { text: '甲'.repeat(600), childFinal: '旧'.repeat(900), files },
        { text: '乙'.repeat(600), childFinal: '新'.repeat(900), files: [] },
      ],
      workspaceDiff: files,
      transcriptRef: { taskId: '1', fromSeq: 0 },
    },
    2000,
  );
  assert.equal(pkg.humanTurns[0]!.text, '甲'.repeat(600));
  assert.equal(pkg.humanTurns[1]!.text, '乙'.repeat(600));
  assert.ok(pkg.humanTurns[1]!.childFinal.length >= 500);
  assert.ok(pkg.humanTurns[0]!.childFinal.length < pkg.humanTurns[1]!.childFinal.length);
  assert.ok(pkg.workspaceDiff.length >= 20 && pkg.workspaceDiff.length < 60);
  assert.equal(pkg.truncated, true);
});

test('workspace-diff 兜底：适配器没报文件事件（Codex 用 shell 写），新文件与“本来就脏的文件又被改”都能记到', async (t) => {
  const repo = await makeDataDir(t); // 系统临时目录：不能放进本仓库的忽略目录里
  execFileSync('git', ['init', '-q'], { cwd: repo });
  await fs.writeFile(path.join(repo, 'dirty.txt'), 'alpha');
  const h = await setup(t, { cwd: repo, tracker: new ConflictTracker() });
  await h.working();
  await h.finish('x');

  await h.tm.sendHumanTurn('1', '追加一行，再建个新文件');
  await fs.appendFile(path.join(repo, 'dirty.txt'), '\nbeta'); // 不触发 onFileTouched
  await fs.writeFile(path.join(repo, 'new.txt'), 'n');
  await h.finish('做完了');

  const pkg = (await h.tm.handback('1')).handbackPackage;
  const names = pkg.workspaceDiff.map((f) => path.basename(f)).sort();
  assert.deepEqual(names, ['dirty.txt', 'new.txt']);
  assert.equal(pkg.humanTurns[0]!.files.length, 2);
});

test('HTTP：面板接口只认 Bearer；wait 不推人类私聊；视图不泄露 owner_token', async (t) => {
  const s = await startTestServer(t);
  const { taskId, ownerToken } = await s.working();
  const base = `/api/tasks/${taskId}`;
  const routes: Array<[string, string]> = [
    ['POST', `${base}/panel-takeover`],
    ['POST', `${base}/human-turn`],
    ['GET', `${base}/panel-detail`],
    ['POST', `${base}/archive`],
  ];
  for (const [method, url] of routes) {
    assert.equal((await s.req(method, url, { token: null, origin: s.origin })).status, 401, `${method} ${url}`);
  }
  assert.equal((await s.req('POST', `${base}/human-turn`, { body: { text: '插话' } })).status, 409);
  const taken = await s.req('POST', `${base}/panel-takeover`);
  assert.deepEqual(taken.body, { task_id: taskId, state: 'takeover_done', interrupted_mid_turn: true });
  await s.settle(taskId);
  assert.equal((await s.req('POST', `${base}/human-turn`, { body: { text: '只给子代理看的话' } })).status, 200);
  s.adapter.last.cb.onSessionReady(s.adapter.last.generation, `sess-${taskId}`);
  await s.settle(taskId);
  s.adapter.last.cb.onTurnCompleted(s.adapter.last.generation, '子代理答复');
  await s.settle(taskId);
  await waitFor(() => s.registry.getTask(taskId)!.state === 'takeover_done');

  const wait = await s.req('GET', `/api/events/wait?owner_token=${ownerToken}&after_seq=0&timeout_seconds=0`);
  assert.deepEqual(wait.body.events.map((e: { type: string }) => e.type), ['user_takeover']);

  const detail = await s.req('GET', `${base}/panel-detail`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.body.task.takeover_channel, 'panel');
  assert.equal(detail.body.task.initial_prompt_preview, 'x');
  assert.equal(detail.body.turns.at(-1).final_text, '子代理答复');
  assert.ok(!detail.text.includes(ownerToken));

  const back = await s.req('POST', `${base}/handback`, { token: null, origin: s.origin, body: {} });
  assert.equal(back.status, 200, back.text);
  assert.equal(back.body.handback_package.human_turns[0].text, '只给子代理看的话');
  assert.equal(back.body.handback_id, back.body.handback_package.handback_id);

  assert.equal((await s.req('POST', `${base}/archive`, { body: {} })).body.archived, true);
  assert.equal((await s.req('GET', '/api/tasks?include_archived=0')).body.tasks.length, 0);
  assert.equal((await s.req('GET', '/api/tasks?include_archived=1')).body.tasks[0].archived, true);
});

test('面板增量详情：已持有的不变前缀不重发；最后两个回合、对不上的前缀与重启后的新时间线一律整份重发', async (t) => {
  const h = await setup(t);
  const owner = await h.working();
  await h.finish('第 1 轮');
  for (let i = 2; i <= 4; i++) {
    await h.tm.reply('1', owner, `第 ${i} 轮指令`);
    await h.settle();
    await h.finish(`第 ${i} 轮`);
  }
  const full = await h.tm.getPanelTaskDetail('1');
  assert.equal(full.turnsFrom, 0);
  assert.equal(full.turns.length, 4);
  const key = full.timelineKey;
  const ids = full.turns.map((x) => x.id);

  const inc = await h.tm.getPanelTaskDetail('1', { timelineKey: key, count: 2, lastId: ids[1]! });
  assert.equal(inc.turnsFrom, 2);
  assert.deepEqual(inc.turns.map((x) => x.id), ids.slice(2));
  assert.equal(inc.timelineKey, key);
  assert.equal(inc.firstUnsyncedTurnId, full.firstUnsyncedTurnId);

  for (const known of [
    { timelineKey: key, count: 3, lastId: ids[2]! }, // 最后两个回合永远重发
    { timelineKey: key, count: 2, lastId: ids[0]! }, // 前缀末尾对不上
    { timelineKey: 'tl_other', count: 2, lastId: ids[1]! }, // 别的时间线
    { timelineKey: key, count: 0, lastId: ids[0]! },
  ]) {
    const r = await h.tm.getPanelTaskDetail('1', known);
    assert.equal(r.turnsFrom, 0, JSON.stringify(known));
    assert.equal(r.turns.length, 4);
  }

  await h.restart();
  const after = await h.tm.getPanelTaskDetail('1', { timelineKey: key, count: 2, lastId: ids[1]! });
  assert.notEqual(after.timelineKey, key);
  assert.equal(after.turnsFrom, 0);
});
