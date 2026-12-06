import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { clearRuntimeInfo, readRuntimeInfo, runtimeFilePath, writeRuntimeInfo } from '../../src/infra/runtime-file.js';
import type { RuntimeInfo } from '../../src/shared/types.js';
import { makeTempDir } from '../helpers.js';

const info: RuntimeInfo = { pid: 1234, port: 43900, masterToken: 'tok', startedAt: '2026-12-06T00:00:00.000Z' };

test('runtime.json：写、读、清除往返（只用临时目录，不碰真实数据目录）', async (t) => {
  const dir = await makeTempDir(t);
  assert.equal(await readRuntimeInfo(dir), null);
  await writeRuntimeInfo(info, dir);
  assert.deepEqual(await readRuntimeInfo(dir), info);
  await clearRuntimeInfo(dir);
  assert.equal(await readRuntimeInfo(dir), null);
  await clearRuntimeInfo(dir);
});

test('runtime.json：字段不全或损坏视同未运行', async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(runtimeFilePath(dir), JSON.stringify({ pid: 1, port: 2 }), 'utf8');
  assert.equal(await readRuntimeInfo(dir), null);
  await fs.writeFile(runtimeFilePath(dir), '{"pid":', 'utf8');
  assert.equal(await readRuntimeInfo(dir), null);
});
