// 测试公共工具：临时目录一律放仓库 .local/test-tmp/（项目规则：临时文件只放 .local/），用完即删。

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';

/** 仓库根目录：本文件编译后位于 dist-tests/tests/helpers.js。 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function makeTempDir(t: TestContext, prefix = 'case-'): Promise<string> {
  const base = path.join(REPO_ROOT, '.local', 'test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, prefix));
  // 刚被杀的进程若以此目录为 cwd，Windows 会短暂占用目录（EBUSY），故带重试。
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
}
