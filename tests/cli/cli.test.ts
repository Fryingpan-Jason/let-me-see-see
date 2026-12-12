// CLI：--version / --help、子代理模式拦截，以及真实 lmss start → 幂等 start → stop 的端到端
// （经 job-guard --detach-launch 独立拉起 dist/daemon/main.js；数据目录与端口都是临时的）。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, getFreePort, makeDataDir } from '../helpers.js';

const CLI = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');

function cli(args: string[], extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== 'LMSS_CHILD' && k.toUpperCase() !== 'AGENTHUB_CHILD') env[k] = v;
  Object.assign(env, extraEnv);
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

test('--version / --help 任何时候可用；LMSS_CHILD=1（或过渡期旧 AGENTHUB_CHILD=1）时其余子命令一律拒绝（含 stop）', () => {
  assert.deepEqual(cli(['--version']), { code: 0, out: '0.1.0', err: '' });
  assert.match(cli(['--help']).out, /lmss start/);
  for (const sub of ['setup', 'enable', 'disable', 'start', 'stop', 'ui', 'launch', 'attach', 'watch']) {
    const r = cli([sub], { LMSS_CHILD: '1' });
    assert.equal(r.code, 2, sub);
    assert.match(r.err, /禁止使用 lmss 子命令/);
  }
  assert.equal(cli(['start'], { AGENTHUB_CHILD: '1' }).code, 2, '过渡期兼容旧 AGENTHUB_CHILD');
  assert.equal(cli(['--version'], { LMSS_CHILD: '1' }).code, 0);
  assert.equal(cli(['bogus']).code, 2);
});

test('真实端到端：start 独立拉起 Daemon → 重复 start 幂等 → stop 优雅关闭并清 runtime.json', { skip: process.platform !== 'win32' }, async (t: TestContext) => {
  const dataDir = await makeDataDir(t);
  const port = await getFreePort();
  // LMSS_NO_DESKTOP：真实 Daemon，但绝不弹浏览器、绝不放托盘图标
  const env = { LMSS_DATA_DIR: dataDir, LMSS_PORT: String(port), LMSS_NO_DESKTOP: '1' };
  const runtimePath = path.join(dataDir, 'runtime.json');
  t.after(() => {
    // 兜底：测试中途失败也不留 Daemon
    if (fs.existsSync(runtimePath)) {
      const pid = (JSON.parse(fs.readFileSync(runtimePath, 'utf8')) as { pid: number }).pid;
      if (isAlive(pid)) process.kill(pid);
    }
  });

  assert.deepEqual(cli(['stop'], env), { code: 0, out: '「让我看看」未运行。', err: '' });
  assert.equal(cli(['ui'], env).code, 1, '未运行时 ui 报错');

  const started = cli(['start'], env);
  assert.equal(started.code, 0, started.err);
  assert.match(started.out, new RegExp(`「让我看看」已启动（pid \\d+）：http://127\\.0\\.0\\.1:${port}/`));
  const rt = JSON.parse(fs.readFileSync(runtimePath, 'utf8')) as { pid: number; port: number; masterToken: string };
  assert.equal(rt.port, port);
  assert.ok(rt.masterToken.length >= 40);
  assert.ok(isAlive(rt.pid), 'start 命令退出后 Daemon 继续存活');

  const health = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { Authorization: `Bearer ${rt.masterToken}` } });
  assert.equal(health.status, 200);
  assert.equal(((await health.json()) as { pid: number }).pid, rt.pid);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 401);

  const again = cli(['start'], env);
  assert.equal(again.code, 0);
  assert.match(again.out, new RegExp(`已在运行（pid ${rt.pid}）`));

  const stopped = cli(['stop'], env);
  assert.equal(stopped.code, 0, stopped.err);
  assert.equal(stopped.out, '「让我看看」已停止：正常关闭 0 个，强制结束 0 个后台子代理。');
  const deadline = Date.now() + 5000;
  while (isAlive(rt.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.equal(isAlive(rt.pid), false, 'Daemon 进程已退出');
  assert.equal(fs.existsSync(runtimePath), false, 'runtime.json 已清除');
  const log = fs.readFileSync(path.join(dataDir, 'daemon.log'), 'utf8');
  assert.match(log, /let-me-see-see Daemon 已启动/);
  assert.match(log, /let-me-see-see Daemon 已停止/);
  assert.ok(fs.existsSync(path.join(dataDir, 'config.json')), '首次启动写出默认 config.json');
});
