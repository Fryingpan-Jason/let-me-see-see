import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  appendJsonLineSerialized,
  appendLineUnqueued,
  enqueueFileOp,
  readJsonOrDefault,
  removeFile,
  writeFileAtomic,
  writeFileAtomicUnqueued,
} from '../../src/infra/atomic-fs.js';
import { makeTempDir } from '../helpers.js';

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时 ${ms}ms（疑似自锁）`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

test('enqueueFileOp：同键严格串行、按入队顺序执行', async () => {
  const order: number[] = [];
  let running = 0;
  const jobs = Array.from({ length: 20 }, (_, i) =>
    enqueueFileOp('k-serial', async () => {
      running += 1;
      assert.equal(running, 1, '同键不得并发');
      await new Promise((r) => setTimeout(r, Math.random() * 3));
      order.push(i);
      running -= 1;
      return i;
    }),
  );
  assert.deepEqual(await Promise.all(jobs), [...Array(20).keys()]);
  assert.deepEqual(order, [...Array(20).keys()]);
});

test('enqueueFileOp：前一个 op 失败不影响后续 op', async () => {
  const failed = enqueueFileOp('k-fail', async () => {
    throw new Error('boom');
  });
  const ok = enqueueFileOp('k-fail', async () => 'ok');
  await assert.rejects(failed, /boom/);
  assert.equal(await ok, 'ok');
});

test('writeFileAtomic：并发写同一文件，结果是完整的某一版，且不残留临时文件', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'nested', 'config.json');
  const payload = (i: number) => JSON.stringify({ i, filler: 'x'.repeat(20_000) });
  await Promise.all(Array.from({ length: 50 }, (_, i) => writeFileAtomic(file, payload(i))));
  const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as { i: number };
  assert.equal(parsed.i, 49, '串行队列下最后入队的写入应最后落盘');
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['config.json']);
});

test('appendJsonLineSerialized：并发追加零丢失、每行完整', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'events.jsonl');
  await Promise.all(Array.from({ length: 200 }, (_, i) => appendJsonLineSerialized(file, { seq: i + 1, t: '中文' })));
  const lines = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
  assert.equal(lines.length, 200);
  assert.deepEqual(
    lines.map((l) => (JSON.parse(l) as { seq: number }).seq),
    Array.from({ length: 200 }, (_, i) => i + 1),
  );
});

test('"events" 逻辑队列：追加与裁剪重写交错执行，零丢失、零自锁', async (t) => {
  const dir = await makeTempDir(t);
  const eventsPath = path.join(dir, 'events.jsonl');
  const metaPath = path.join(dir, 'events-meta.json');
  const KEEP = 10;
  let seq = 0;
  let kept: number[] = [];

  const appendOne = () =>
    enqueueFileOp('events', async () => {
      seq += 1;
      await appendLineUnqueued(eventsPath, JSON.stringify({ seq }));
      kept.push(seq);
      if (kept.length > KEEP * 2) {
        kept = kept.slice(-KEEP);
        await writeFileAtomicUnqueued(metaPath, JSON.stringify({ highWaterSeq: seq, minRetainedSeq: kept[0] }));
        await writeFileAtomicUnqueued(eventsPath, kept.map((s) => JSON.stringify({ seq: s })).join('\n') + '\n');
      }
    });

  await withTimeout(Promise.all(Array.from({ length: 100 }, appendOne)), 10_000, 'events 队列');
  const onDisk = (await fs.readFile(eventsPath, 'utf8'))
    .trimEnd()
    .split('\n')
    .map((l) => (JSON.parse(l) as { seq: number }).seq);
  assert.deepEqual(onDisk, kept);
  assert.equal(onDisk.at(-1), 100);
  const meta = await readJsonOrDefault<{ highWaterSeq: number; minRetainedSeq: number } | null>(metaPath, null);
  assert.ok(meta && meta.highWaterSeq <= 100 && meta.minRetainedSeq <= onDisk[0]!);
});

test('appendLineUnqueued：拒绝行内换行', async (t) => {
  const dir = await makeTempDir(t);
  await assert.rejects(appendLineUnqueued(path.join(dir, 'x.jsonl'), 'a\nb'), /换行/);
});

test('readJsonOrDefault：不存在给默认值、去 BOM、损坏抛错', async (t) => {
  const dir = await makeTempDir(t);
  assert.deepEqual(await readJsonOrDefault(path.join(dir, 'missing.json'), { d: 1 }), { d: 1 });
  const bom = path.join(dir, 'bom.json');
  await fs.writeFile(bom, '﻿{"a":1}', 'utf8');
  assert.deepEqual(await readJsonOrDefault(bom, null), { a: 1 });
  const bad = path.join(dir, 'bad.json');
  await fs.writeFile(bad, '{"a":', 'utf8');
  await assert.rejects(readJsonOrDefault(bad, null), /已损坏/);
});

test('removeFile：删除存在的文件，不存在不报错', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'r.json');
  await writeFileAtomic(file, '{}');
  await removeFile(file);
  await removeFile(file);
  await assert.rejects(fs.access(file));
});
