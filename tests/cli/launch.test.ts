// src/cli/launch.ts 桌面启动器状态机全分支单测（100% 依赖注入，不弹真实浏览器、不碰真实进程）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RuntimeInfo } from '../../src/shared/types.js';
import { CLI_EXIT_FOCUS_WINDOW, runLaunch, type LaunchIo } from '../../src/cli/launch.js';
import { runCli } from '../../src/cli/index.js';

function makeIo(): { io: LaunchIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    out,
    err,
  };
}

const FAKE_RT: RuntimeInfo = {
  pid: 9999,
  port: 43900,
  masterToken: 'tok_fake_master_1234567890',
  startedAt: '2026-12-12T00:00:00.000Z',
};

test('runLaunch：Daemon 离线时自动拉起并接受并发赢家 RuntimeInfo（无需 pid 等于 childPid）；--background 静默退出 0', async () => {
  const { io, out, err } = makeIo();
  let checks = 0;
  let spawned = 0;
  const opened: string[] = [];

  const code = await runLaunch(['--background'], io, {
    dataDir: 'D:\\fake-data',
    timeoutMs: 5000,
    pollIntervalMs: 5,
    sleep: async () => undefined,
    liveRuntime: async () => {
      checks += 1;
      // 第 1 次离线，拉起后第 3 次看到另一个并发赢家 pid=9999 上线
      return checks >= 3 ? FAKE_RT : null;
    },
    spawnDaemon: async () => {
      spawned += 1;
      return { pid: 1234, breakawaySucceeded: true };
    },
    openWindow: (u) => {
      opened.push(u);
      return 'app';
    },
  });

  assert.equal(code, 0);
  assert.equal(spawned, 1);
  assert.deepEqual(opened, [], '--background 绝不弹窗');
  assert.deepEqual(out, []);
  assert.deepEqual(err, []);
});

test('runLaunch：启动超时输出 LMSS_ERROR 与 LMSS_LOG_DIR 并以 1 退出；非法参数以 2 退出', async () => {
  const { io, out } = makeIo();
  const code = await runLaunch([], io, {
    dataDir: 'D:\\fake-log-dir',
    timeoutMs: 0,
    pollIntervalMs: 1,
    sleep: async () => undefined,
    liveRuntime: async () => null,
    spawnDaemon: async () => ({ pid: 1234, breakawaySucceeded: true }),
  });
  assert.equal(code, 1);
  assert.deepEqual(out, [
    'LMSS_ERROR=启动「让我看看」后台服务超时（端口可能被占用）',
    'LMSS_LOG_DIR=D:\\fake-log-dir',
  ]);

  const bad = makeIo();
  assert.equal(await runLaunch(['--bogus'], bad.io), 2);
  assert.match(bad.err[0] ?? '', /未知参数/);
});

test('runLaunch 前台路径矩阵：未完成向导 vs 已完成向导 × 有无已有窗口 × --setup', async () => {
  const runCase = async (
    args: string[],
    wizardDone: boolean,
    panelOpenResult: string = 'need_open',
  ) => {
    const { io } = makeIo();
    const opened: string[] = [];
    const panelRequests: Array<{ setup: boolean; openLocally: boolean }> = [];
    const code = await runLaunch(args, io, {
      dataDir: 'D:\\fake-data',
      liveRuntime: async () => FAKE_RT,
      fetchSummary: async () => ({ wizard_done: wizardDone }),
      requestPanelOpen: async (_rt, opts) => {
        panelRequests.push(opts);
        return panelOpenResult;
      },
      openWindow: (url) => {
        opened.push(url);
        return 'app';
      },
    });
    return { code, opened, panelRequests };
  };

  // 1. 首次启动（!wizard_done）且无窗口 → 直接开 /?setup=1，退出码 0
  const c1 = await runCase([], false);
  assert.equal(c1.code, 0);
  assert.deepEqual(c1.opened, ['http://127.0.0.1:43900/?setup=1']);

  // 2. 已完成向导（wizard_done）且无窗口 → 直接开 /，退出码 0
  const c2 = await runCase([], true);
  assert.equal(c2.code, 0);
  assert.deepEqual(c2.opened, ['http://127.0.0.1:43900/']);

  // 3. 已完成向导且 --window-found → 直接返回 10 让 lmss.exe 前置已有窗口，不重复开窗
  const c3 = await runCase(['--window-found'], true);
  assert.equal(c3.code, CLI_EXIT_FOCUS_WINDOW);
  assert.deepEqual(c3.opened, []);

  // 4. 未完成向导且 --window-found：若总面板在线（reused）→ 通知弹向导并返回 10 前置；若 need_open → 开 /?setup=1 返回 0
  const c4a = await runCase(['--window-found'], false, 'reused');
  assert.equal(c4a.code, CLI_EXIT_FOCUS_WINDOW);
  assert.deepEqual(c4a.panelRequests, [{ setup: true, openLocally: true }]);
  assert.deepEqual(c4a.opened, []);

  const c4b = await runCase(['--window-found'], false, 'need_open');
  assert.equal(c4b.code, 0);
  assert.deepEqual(c4b.opened, ['http://127.0.0.1:43900/?setup=1']);

  // 5. 显式 --setup：reused 且 --window-found 返回 10；否则均打开 /?setup=1 返回 0
  const c5a = await runCase(['--setup', '--window-found'], true, 'reused');
  assert.equal(c5a.code, CLI_EXIT_FOCUS_WINDOW);
  assert.deepEqual(c5a.opened, []);

  const c5b = await runCase(['--setup'], true, 'reused');
  assert.equal(c5b.code, 0);
  assert.deepEqual(c5b.opened, ['http://127.0.0.1:43900/?setup=1']);

  const c5c = await runCase(['--setup', '--window-found'], true, 'need_open');
  assert.equal(c5c.code, 0);
  assert.deepEqual(c5c.opened, ['http://127.0.0.1:43900/?setup=1']);
});

test('runCli 分发：launch 走 runLaunch（未知参数返 2）；ui 拒绝非法参数返 2', async () => {
  const io1 = makeIo();
  assert.equal(await runCli(['launch', '--unknown-flag'], io1.io), 2);
  const io2 = makeIo();
  assert.equal(await runCli(['ui', '--bogus'], io2.io), 2);
});
