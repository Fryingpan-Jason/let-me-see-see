import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventStore, type EventRetention, type HubEventInput } from '../../src/store/event-store.js';
import { makeTempDir } from '../helpers.js';

interface Ctx {
  store: EventStore;
  eventsPath: string;
  metaPath: string;
  retention: EventRetention;
  clock: { now: number };
  reopen(): Promise<EventStore>;
}

async function setup(t: Parameters<typeof makeTempDir>[0], retention: EventRetention = { maxTotal: 5000, days: 7 }): Promise<Ctx> {
  const dir = await makeTempDir(t);
  const eventsPath = path.join(dir, 'events.jsonl');
  const metaPath = path.join(dir, 'events-meta.json');
  const clock = { now: Date.parse('2026-12-06T00:00:00.000Z') };
  const make = async () => {
    const s = new EventStore({ eventsPath, metaPath, retention: () => retention, now: () => clock.now });
    await s.load();
    return s;
  };
  return { store: await make(), eventsPath, metaPath, retention, clock, reopen: make };
}

const ev = (taskId = '1', ownerToken = 'own_a', extra: Partial<HubEventInput> = {}): HubEventInput => ({
  taskId,
  ownerToken,
  type: 'turn_completed',
  ...extra,
});

async function seqsOnDisk(file: string): Promise<number[]> {
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => (JSON.parse(l) as { seq: number }).seq);
}

test('append：全局递增编号、时间戳、落盘，重启后完整恢复', async (t) => {
  const c = await setup(t);
  const a = await c.store.append(ev('1', 'own_a', { replyText: '中文回复' }));
  const b = await c.store.append(ev('2'));
  assert.deepEqual([a.seq, b.seq], [1, 2]);
  assert.equal(a.timestamp, '2026-12-06T00:00:00.000Z');
  assert.deepEqual(await seqsOnDisk(c.eventsPath), [1, 2]);
  const again = await c.reopen();
  assert.equal(again.getLatestSeq(), 2);
  const r = again.query({ afterSeq: 0 });
  assert.equal(r.status, 'ok');
  assert.equal(r.status === 'ok' && r.events[0]!.replyText, '中文回复');
  assert.equal((await again.append(ev())).seq, 3);
});

test('崩溃不重号：裁剪掉全部事件后重启，编号从高水位继续', async (t) => {
  const c = await setup(t, { maxTotal: 100, days: 1 });
  for (let i = 0; i < 5; i++) await c.store.append(ev());
  c.clock.now += 2 * 24 * 60 * 60 * 1000; // 两天后，旧事件全部过期
  const sixth = await c.store.append(ev());
  assert.equal(sixth.seq, 6);
  assert.deepEqual(await seqsOnDisk(c.eventsPath), [6]);
  // 模拟“jsonl 被清空 / 丢失”的最坏情况：只剩 meta
  await fs.writeFile(c.eventsPath, '');
  const again = await c.reopen();
  assert.equal(again.getLatestSeq(), 6);
  assert.equal((await again.append(ev())).seq, 7);
});

test('崩溃一致性：meta 已写、jsonl 未来得及重写 → 以 meta 为准，旧行被过滤并清理', async (t) => {
  const c = await setup(t);
  const lines = Array.from({ length: 10 }, (_, i) =>
    JSON.stringify({ seq: i + 1, taskId: '1', ownerToken: 'own_a', type: 'turn_completed', timestamp: '2026-12-06T00:00:00.000Z' }),
  );
  await fs.writeFile(c.eventsPath, lines.join('\n') + '\n');
  await fs.writeFile(c.metaPath, JSON.stringify({ highWaterSeq: 10, minRetainedSeq: 6 }));
  const s = await c.reopen();
  assert.equal(s.getMinRetainedSeq(), 6);
  const r = s.query({ afterSeq: 0 });
  assert.deepEqual(r.status === 'ok' && r.events.map((e) => e.seq), [6, 7, 8, 9, 10]);
  assert.deepEqual(await seqsOnDisk(c.eventsPath), [6, 7, 8, 9, 10], '加载时把旧行清理掉');
  assert.equal((await s.append(ev())).seq, 11);
});

test('末尾残缺半行：加载时丢弃并重写干净文件，后续追加不会被污染', async (t) => {
  const c = await setup(t);
  await c.store.append(ev());
  await c.store.append(ev());
  await fs.appendFile(c.eventsPath, '{"seq":3,"taskId":"1","ow');
  const s = await c.reopen();
  assert.equal(s.getLatestSeq(), 2);
  await s.append(ev());
  assert.deepEqual(await seqsOnDisk(c.eventsPath), [1, 2, 3]);
  assert.equal((await c.reopen()).getLatestSeq(), 3);
});

test('按条数裁剪：超过上限加余量才裁，先写 meta 再重写 jsonl，二者一致', async (t) => {
  const c = await setup(t, { maxTotal: 100, days: 7 });
  for (let i = 0; i < 150; i++) await c.store.append(ev());
  assert.deepEqual(await seqsOnDisk(c.eventsPath), Array.from({ length: 150 }, (_, i) => i + 1), '未超过上限加余量（150）不裁剪');
  await c.store.append(ev());
  const onDisk = await seqsOnDisk(c.eventsPath);
  assert.equal(onDisk.length, 100);
  assert.deepEqual([onDisk[0], onDisk.at(-1)], [52, 151]);
  assert.deepEqual(JSON.parse(await fs.readFile(c.metaPath, 'utf8')), { highWaterSeq: 151, minRetainedSeq: 52 });
  assert.equal(c.store.getMinRetainedSeq(), 52);
});

test('cursor_expired：下一条已被裁剪或游标超前才算过期；边界值不误报', async (t) => {
  const c = await setup(t, { maxTotal: 100, days: 7 });
  for (let i = 0; i < 151; i++) await c.store.append(ev());
  // minRetainedSeq = 52
  assert.equal(c.store.query({ afterSeq: 50 }).status, 'cursor_expired');
  const edge = c.store.query({ afterSeq: 51 });
  assert.equal(edge.status, 'ok', 'afterSeq = min - 1：下一条 52 仍在，不算过期');
  assert.equal(edge.status === 'ok' && edge.events[0]!.seq, 52);
  assert.equal(c.store.query({ afterSeq: 0 }).status, 'ok', 'afterSeq = 0 表示从头读，永不过期');
  assert.deepEqual(c.store.query({ afterSeq: 152 }), { status: 'cursor_expired', latestSeq: 151 });
  assert.throws(() => c.store.query({ afterSeq: -1 }), RangeError);
});

test('query：owner / taskIds 过滤、读取不删除、limit 截断时游标停在最后一条', async (t) => {
  const c = await setup(t);
  await c.store.append(ev('1', 'own_a'));
  await c.store.append(ev('2', 'own_b'));
  await c.store.append(ev('3', 'own_a'));
  const mine = c.store.query({ ownerToken: 'own_a', afterSeq: 0 });
  assert.deepEqual(mine.status === 'ok' && mine.events.map((e) => e.seq), [1, 3]);
  assert.equal(mine.status === 'ok' && mine.lastSeq, 3);
  const byTask = c.store.query({ taskIds: ['2'], afterSeq: 0 });
  assert.deepEqual(byTask.status === 'ok' && byTask.events.map((e) => e.seq), [2]);
  assert.equal(byTask.status === 'ok' && byTask.lastSeq, 3, '无关事件也一并跳过');
  assert.equal(c.store.query({ ownerToken: 'own_a', afterSeq: 0 }).status === 'ok', true, '再读一次仍在');
  const page = c.store.query({ afterSeq: 0, limit: 2 });
  assert.deepEqual(page.status === 'ok' && [page.events.length, page.lastSeq, page.hasMore], [2, 2, true]);
});

test('waitForEvents：已有事件立即返回；无事件时挂起直到匹配事件，不被无关事件唤醒', async (t) => {
  const c = await setup(t);
  await c.store.append(ev('1', 'own_a'));
  const immediate = await c.store.waitForEvents({ ownerToken: 'own_a', afterSeq: 0, timeoutSec: 5 });
  assert.equal(immediate.status === 'ok' && immediate.events.length, 1);

  let settled = false;
  const pending = c.store.waitForEvents({ ownerToken: 'own_a', afterSeq: 1, timeoutSec: 5 }).then((r) => {
    settled = true;
    return r;
  });
  await c.store.append(ev('2', 'own_b'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(settled, false, '别人的事件不应唤醒');
  await c.store.append(ev('3', 'own_a'));
  const r = await pending;
  assert.deepEqual(r.status === 'ok' && r.events.map((e) => e.seq), [3]);
  assert.equal(c.store.pendingWaiterCount(), 0);
});

test('waitForEvents：先落盘后唤醒——被唤醒时事件已在磁盘上', async (t) => {
  const c = await setup(t);
  const woke = c.store.waitForEvents({ afterSeq: 0, timeoutSec: 5 }).then(async (r) => ({ r, disk: await seqsOnDisk(c.eventsPath) }));
  await c.store.append(ev());
  const { r, disk } = await woke;
  assert.deepEqual(r.status === 'ok' && r.events.map((e) => e.seq), [1]);
  assert.ok(disk.includes(1));
});

test('waitForEvents：多个 waiter 各自收到同一事件，互不吞', async (t) => {
  const c = await setup(t);
  const waits = Array.from({ length: 5 }, () => c.store.waitForEvents({ afterSeq: 0, timeoutSec: 5 }));
  await c.store.append(ev());
  for (const r of await Promise.all(waits)) assert.deepEqual(r.status === 'ok' && r.events.map((e) => e.seq), [1]);
  assert.equal(c.store.pendingWaiterCount(), 0);
});

test('waitForEvents：超时返回空结果并带 timedOut；signal 取消同样干净注销', async (t) => {
  const c = await setup(t);
  await c.store.append(ev('9', 'own_z'));
  const timedOut = await c.store.waitForEvents({ ownerToken: 'own_a', afterSeq: 0, timeoutSec: 0.05 });
  assert.deepEqual(timedOut, { status: 'ok', events: [], lastSeq: 1, hasMore: false, timedOut: true });
  const ac = new AbortController();
  const aborted = c.store.waitForEvents({ ownerToken: 'own_a', afterSeq: 1, timeoutSec: 30, signal: ac.signal });
  ac.abort();
  assert.equal((await aborted).status, 'ok');
  assert.equal(c.store.pendingWaiterCount(), 0);
  const preAborted = await c.store.waitForEvents({ ownerToken: 'own_a', afterSeq: 1, timeoutSec: 30, signal: ac.signal });
  assert.deepEqual(preAborted, { status: 'ok', events: [], lastSeq: 1, hasMore: false, timedOut: true }, '已取消的 signal 立即返回并带 timedOut');
  assert.equal(c.store.pendingWaiterCount(), 0);
});

test('压测：并发 300 次追加 + 反复裁剪，编号连续唯一、零自锁', async (t) => {
  const c = await setup(t, { maxTotal: 100, days: 7 });
  const all = await Promise.race([
    Promise.all(Array.from({ length: 300 }, (_, i) => c.store.append(ev(String((i % 3) + 1))))),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('超时，疑似自锁')), 20_000)),
  ]);
  assert.deepEqual(all.map((e) => e.seq).sort((a, b) => a - b), Array.from({ length: 300 }, (_, i) => i + 1));
  const disk = await seqsOnDisk(c.eventsPath);
  assert.equal(disk.at(-1), 300);
  assert.deepEqual(disk, Array.from({ length: disk.length }, (_, i) => disk[0]! + i), '磁盘上的事件连续');
  assert.equal((await c.reopen()).getLatestSeq(), 300);
});

test('query：二分定位游标后过滤结果与逐条扫描一致', async (t) => {
  const { store } = await setup(t);
  for (let i = 0; i < 120; i++) await store.append(ev(String((i % 3) + 1)));
  for (const afterSeq of [0, 1, 59, 60, 119, 120]) {
    const r = store.query({ afterSeq, taskIds: ['2'], limit: 1000 });
    assert.equal(r.status, 'ok');
    if (r.status !== 'ok') continue;
    const expected = Array.from({ length: 120 }, (_, i) => i + 1).filter((s) => s > afterSeq && (s - 1) % 3 === 1);
    assert.deepEqual(r.events.map((e) => e.seq), expected);
  }
});
