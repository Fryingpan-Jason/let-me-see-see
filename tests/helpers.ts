// 测试公共工具：临时目录一律放仓库 .local/test-tmp/（项目规则：临时文件只放 .local/），用完即删。

import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';

/** 仓库根目录：本文件编译后位于 dist-tests/tests/helpers.js。 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 找一个本机空闲端口（监听 0 再关掉）。 */
export async function getFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

/**
 * 给 LMSS_DATA_DIR 用的临时数据目录：resolveDataDir 禁止指向任何 .local 目录（防自举泄露主令牌），
 * 所以这类测试只能放系统临时目录，用完即删。
 */
export async function makeDataDir(t: TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lmss-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
}

export async function makeTempDir(t: TestContext, prefix = 'case-'): Promise<string> {
  const base = path.join(REPO_ROOT, '.local', 'test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, prefix));
  // 刚被杀的进程若以此目录为 cwd，Windows 会短暂占用目录（EBUSY），故带重试。
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
}

/** 接手参数测试只在临时目录查找文件，不启动 CLI，也不改进程 PATH。 */
export async function makeAttachFixture(t: TestContext, name: string) {
  const dir = await makeTempDir(t, 'attach-');
  const exe = path.join(dir, name);
  await fs.writeFile(exe, '');
  return { dir, exe, lookupEnv: { PATH: dir } };
}
