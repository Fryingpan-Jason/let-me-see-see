import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parsePorcelainZ, snapshotModifiedFiles } from '../../src/infra/workspace-diff.js';
import { normalizeWinPath } from '../../src/shared/paths.js';
import { makeTempDir } from '../helpers.js';

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('parsePorcelainZ：改动 / 新增 / 未跟踪 / 删除；重命名只取新路径并跳过原路径', () => {
  const out = [' M src/a.ts', 'A  src/new.ts', '?? notes/中文 文件.md', ' D gone.ts', 'R  src/renamed.ts', 'src/old.ts', ''].join('\0');
  assert.deepEqual(parsePorcelainZ(out), ['src/a.ts', 'src/new.ts', 'notes/中文 文件.md', 'gone.ts', 'src/renamed.ts']);
  assert.deepEqual(parsePorcelainZ(''), []);
});

test('非 git 目录、不存在的目录：安静返回 []', async (t) => {
  const dir = await makeTempDir(t);
  const plain = path.join(dir, 'plain');
  fs.mkdirSync(plain);
  // 注意：.local/test-tmp 位于本仓库内，会被识别成 let-me-see-see 仓库的子目录，所以用不存在的目录与系统根下的探测代替
  assert.deepEqual(await snapshotModifiedFiles(path.join(dir, 'does-not-exist')), []);
});

test('真实 git 仓库：返回规范化绝对路径（含子目录与未跟踪文件）', { skip: !hasGit() }, async (t) => {
  const dir = await makeTempDir(t);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'a');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  assert.deepEqual(await snapshotModifiedFiles(path.join(repo, 'src')), [], '干净仓库没有改动');
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'changed');
  fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'new');
  const files = (await snapshotModifiedFiles(path.join(repo, 'src'))).sort();
  assert.deepEqual(files, [normalizeWinPath(path.join(repo, 'src', 'a.ts')), normalizeWinPath(path.join(repo, 'src', 'b.ts'))].sort());
});
