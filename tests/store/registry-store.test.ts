import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { RegistryError, RegistryStore } from '../../src/store/registry-store.js';
import type { TaskRecord } from '../../src/shared/types.js';
import { makeTempDir } from '../helpers.js';

function task(id: string, lastActivityAt: string, ownerToken = 'own_a'): TaskRecord {
  return {
    id,
    name: `t${id}`,
    harness: 'codex',
    profile: 'default',
    cwd: 'd:\\work',
    sessionId: null,
    ownerToken,
    parentTaskId: null,
    state: 'idle',
    detachMode: false,
    stalledWarning: false,
    autoRounds: 0,
    lastPrompt: '',
    lastTurnSummary: '',
    touchedFiles: [],
    possibleConflicts: [],
    createdAt: lastActivityAt,
    updatedAt: lastActivityAt,
    lastActivityAt,
  };
}

async function freshStore(t: Parameters<typeof makeTempDir>[0]): Promise<{ store: RegistryStore; file: string }> {
  const file = path.join(await makeTempDir(t), 'registry.json');
  const store = new RegistryStore(file);
  await store.load();
  return { store, file };
}

test('只读任务跨重启保留，拒绝损坏标记和不支持的渠道', async (t) => {
  const { store, file } = await freshStore(t);
  const record = { ...task('1', '2026-12-06T00:00:00.000Z'), readOnly: true };
  await store.upsertTask(record);
  const again = new RegistryStore(file);
  await again.load();
  assert.equal(again.getTask('1')!.readOnly, true);
  for (const bad of [{ readOnly: 'true' }, { readOnly: null }, { harness: 'agy' }]) {
    await fs.writeFile(file, JSON.stringify({ tasks: { '1': { ...record, ...bad } } }));
    await assert.rejects(new RegistryStore(file).load(), /readOnly/);
  }
});

test('allocateNumericId：从 "1" 连续递增，重启后接着往下编', async (t) => {
  const { store, file } = await freshStore(t);
  assert.deepEqual([store.allocateNumericId(), store.allocateNumericId()], ['1', '2']);
  await store.upsertTask(task('2', '2026-12-06T00:00:00.000Z'));
  const again = new RegistryStore(file);
  await again.load();
  assert.equal(again.allocateNumericId(), '3');
});

test('load：nextTaskNum 被改小或丢失时按最大编号自愈，杜绝重号', async (t) => {
  const file = path.join(await makeTempDir(t), 'registry.json');
  await fs.writeFile(file, JSON.stringify({ version: 1, nextTaskNum: 2, tasks: { '7': task('7', '2026-12-06T00:00:00.000Z') } }));
  const store = new RegistryStore(file);
  await store.load();
  assert.equal(store.allocateNumericId(), '8');
});

test('load：键与 id 不一致、非数字 id 拒绝', async (t) => {
  const dir = await makeTempDir(t);
  for (const [i, tasks] of [{ '1': task('2', 'x') }, { '#1': task('#1', 'x') }].entries()) {
    const file = path.join(dir, `r${i}.json`);
    await fs.writeFile(file, JSON.stringify({ version: 1, nextTaskNum: 1, tasks }));
    await assert.rejects(new RegistryStore(file).load(), RegistryError);
  }
});

test('upsertTask：非纯数字 id 拒绝；getTask 返回副本', async (t) => {
  const { store } = await freshStore(t);
  await assert.rejects(store.upsertTask(task('#1', 'x')), RegistryError);
  await store.upsertTask(task('1', '2026-12-06T00:00:00.000Z'));
  const copy = store.getTask('1')!;
  copy.state = 'failed';
  assert.equal(store.getTask('1')!.state, 'idle');
  assert.equal(store.getTask('99'), undefined);
});

test('upsertTask：并发写入全部落盘（最后一次落盘包含所有改动）', async (t) => {
  const { store, file } = await freshStore(t);
  await Promise.all(Array.from({ length: 30 }, (_, i) => store.upsertTask(task(String(i + 1), `2026-12-06T00:00:${String(i).padStart(2, '0')}.000Z`))));
  const again = new RegistryStore(file);
  await again.load();
  assert.equal(again.listTasks({ limit: 200 }).tasks.length, 30);
});

test('listTasks：按最近活动倒序、同刻按编号倒序、owner 过滤、before 分页走完不重不漏', async (t) => {
  const { store } = await freshStore(t);
  const same = '2026-12-06T01:00:00.000Z';
  await store.upsertTask(task('1', '2026-12-06T00:00:00.000Z'));
  await store.upsertTask(task('2', same));
  await store.upsertTask(task('3', same, 'own_b'));
  await store.upsertTask(task('4', '2026-12-06T02:00:00.000Z'));
  await store.upsertTask(task('5', '2026-12-05T00:00:00.000Z'));

  assert.deepEqual(store.listTasks({ limit: 10 }).tasks.map((x) => x.id), ['4', '3', '2', '1', '5']);
  assert.deepEqual(store.listTasks({ limit: 10, ownerToken: 'own_b' }).tasks.map((x) => x.id), ['3']);

  const seen: string[] = [];
  let before: string | undefined;
  for (;;) {
    const page = store.listTasks(before === undefined ? { limit: 2 } : { limit: 2, before });
    seen.push(...page.tasks.map((x) => x.id));
    if (page.nextBefore === null) break;
    before = page.nextBefore;
  }
  assert.deepEqual(seen, ['4', '3', '2', '1', '5']);
  assert.throws(() => store.listTasks({ limit: 2, before: 'garbage' }), RegistryError);
});

test('连续 upsert 合并写盘：每个 await 返回时磁盘都已包含该次改动，且写盘次数少于保存次数', async (t) => {
  const { store, file } = await freshStore(t);
  const spy = store as unknown as { serialize: () => string };
  const orig = spy.serialize.bind(store);
  let serializeCalls = 0;
  spy.serialize = () => {
    serializeCalls += 1;
    return orig();
  };
  await Promise.all(
    Array.from({ length: 20 }, async (_, i) => {
      const id = String(i + 1);
      await store.upsertTask(task(id, `2026-12-09T00:00:${String(i).padStart(2, '0')}.000Z`));
      const onDisk = JSON.parse(await fs.readFile(file, 'utf8')) as { tasks: Record<string, unknown> };
      assert.ok(onDisk.tasks[id], `await 返回时 #${id} 应已落盘`);
    }),
  );
  assert.ok(serializeCalls < 20, `应合并写盘，实际序列化 ${serializeCalls} 次`);
});

test('listAllTasks 返回全部副本并按活动时间倒序；findTaskIds 只读筛选', async (t) => {
  const { store } = await freshStore(t);
  for (let i = 1; i <= 450; i++) await store.upsertTask(task(String(i), `2026-12-09T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`));
  const all = store.listAllTasks();
  assert.equal(all.length, 450);
  assert.equal(all[0]!.id, '450');
  all[0]!.name = 'mutated';
  assert.notEqual(store.getTask('450')!.name, 'mutated');
  assert.deepEqual(store.findTaskIds((x) => Number(x.id) > 448).sort(), ['449', '450']);
});
