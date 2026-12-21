import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConflictTracker } from '../../src/core/conflict-tracker.js';

test('交接时等上轮扫描结束再立基线，不阻塞其他目录，失败后仍可继续', async () => {
  let release!: (files: string[]) => void;
  const slow = new Promise<string[]>((r) => { release = r; });
  let n = 0;
  const tr = new ConflictTracker(async (cwd) => {
    if (cwd === 'e:\\other') return [];
    n++;
    if (n === 1) return slow;
    if (n === 2) return ['before'];
    if (n === 3) throw new Error('scan failed');
    return ['before', 'human'];
  });
  const previous = tr.refreshWorkspaceDiff('D:/work', '1', []);
  const entering = tr.markBaseline('d:\\work');
  await tr.markBaseline('e:\\other');
  assert.equal(n, 1);
  release([]);
  await Promise.all([previous, entering]);
  await assert.rejects(tr.markBaseline('D:/work'), /scan failed/);
  assert.deepEqual(await tr.refreshWorkspaceDiff('D:/work', '1', []), ['human']);
});

test('工具上报：同目录两家改同一文件才算冲突；路径写法不同也能识别；不同目录互不影响', () => {
  const tr = new ConflictTracker(async () => []);
  tr.recordToolFileTouch('D:/work', '1', 'd:\\work\\a.ts');
  assert.deepEqual(tr.conflictsFor('d:\\work', '1'), []);
  tr.recordToolFileTouch('d:\\work\\', '2', '/d:/work/a.ts');
  tr.recordToolFileTouch('d:\\work', '2', 'd:\\work\\b.ts');
  tr.recordToolFileTouch('e:\\other', '3', 'd:\\work\\a.ts');
  assert.deepEqual(tr.conflictsFor('d:\\work', '1'), ['d:\\work\\a.ts']);
  assert.deepEqual(tr.conflictsFor('d:\\work', '2'), ['d:\\work\\a.ts']);
  assert.deepEqual(tr.conflictsFor('e:\\other', '3'), []);
  assert.deepEqual(tr.tasksIn('D:/work').sort(), ['1', '2']);
});

test('git 差量：没有基线只建基线；同目录还有别的任务在跑时不归属；只有自己时把新冒出的改动归给自己', async () => {
  let files: string[] = ['d:\\work\\dirty-before.ts'];
  const tr = new ConflictTracker(async () => files);
  assert.deepEqual(await tr.refreshWorkspaceDiff('d:\\work', '1', ['1']), [], '首次只建基线，任务开始前的旧改动不算');
  files = [...files, 'd:\\work\\x.ts'];
  assert.deepEqual(await tr.refreshWorkspaceDiff('d:\\work', '1', ['1', '2']), [], '有别的任务同时在跑：不归属');
  files = [...files, 'd:\\work\\y.ts'];
  assert.deepEqual(await tr.refreshWorkspaceDiff('d:\\work', '1', ['1']), ['d:\\work\\y.ts']);
  assert.deepEqual(tr.touchedBy('d:\\work', '1'), ['d:\\work\\y.ts']);
});

test('ensureBaseline 只建一次；之后的差量以它为起点', async () => {
  let files = ['d:\\w\\old.ts'];
  const tr = new ConflictTracker(async () => files);
  await tr.ensureBaseline('d:\\w');
  files = ['d:\\w\\changed.ts'];
  await tr.ensureBaseline('d:\\w'); // 已有基线不覆盖
  files = ['d:\\w\\old.ts', 'd:\\w\\new.ts'];
  assert.deepEqual(await tr.refreshWorkspaceDiff('d:\\w', '9', []), ['d:\\w\\new.ts']);
});
