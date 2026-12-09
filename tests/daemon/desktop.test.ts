// 桌面动作（弹浏览器、托盘图标、开机自启项）的接线：全部注入假实现，绝不真弹窗、不放图标、不改注册表。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon, type DesktopIntegration } from '../../src/daemon/main.js';
import { DEFAULT_CONFIG } from '../../src/shared/types.js';
import { REPO_ROOT, getFreePort } from '../helpers.js';
import { startTestServer } from '../server-harness.js';

async function boot(t: TestContext, config: Record<string, unknown>, desktop: (calls: unknown[][], dataDir: string) => DesktopIntegration) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-test-'));
  const port = await getFreePort();
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ ...DEFAULT_CONFIG, ...config, port }));
  const calls: unknown[][] = [];
  const daemon = await startDaemon({ dataDir, appRoot: path.join(REPO_ROOT, 'dist', 'mcp-app'), exit: () => undefined, desktop: desktop(calls, dataDir) });
  // 先停 Daemon 再删目录（停机时还要写 daemon.log），所以合在一个 after 里
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return { dataDir, port, calls };
}

const recorder = (calls: unknown[][]): DesktopIntegration => ({
  openUiUrl: (url) => void calls.push(['open', url]),
  launchTray: (info) => void calls.push(['tray', info]),
  setLaunchAtLogin: async (on) => void calls.push(['login', on]),
});

test('Daemon 静默启动：runtime.json 写好后只拉托盘（给 PID 与端口），不弹浏览器、不碰开机自启', { skip: Boolean(process.env.AGENTHUB_PORT) }, async (t) => {
  let runtimeReady = false;
  const { port, calls } = await boot(t, { autoOpenUiOnSpawn: true, launchAtLogin: true }, (c, dataDir) => ({
    ...recorder(c),
    launchTray: (info) => {
      runtimeReady = fs.existsSync(path.join(dataDir, 'runtime.json'));
      c.push(['tray', info]);
    },
  }));
  assert.ok(runtimeReady, '托盘的「退出」要靠 runtime.json 找到 Daemon');
  assert.deepEqual(calls, [['tray', { parentPid: process.pid, port }]]);
});

test('网页保存开机自启：经注入的实现写 / 删；本来就关时不碰注册表', { skip: Boolean(process.env.AGENTHUB_PORT) }, async (t) => {
  const { port, calls } = await boot(t, {}, recorder);
  const patch = async (body: Record<string, unknown>) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/config`, {
      method: 'PATCH',
      headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  calls.length = 0;
  await patch({ launchAtLogin: false, watchdogMinutes: 7 });
  assert.deepEqual(calls, []);
  assert.equal((await patch({ launchAtLogin: true })).body.launchAtLogin, true);
  await patch({ watchdogMinutes: 8 });
  assert.equal((await patch({ launchAtLogin: false })).body.launchAtLogin, false);
  assert.deepEqual(calls, [['login', true], ['login', false]]);
  assert.equal((await patch({ launchAtLogin: 'yes' })).status, 400);
  assert.equal(calls.length, 2, '非法值绝不碰注册表');
});

test('开机自启写失败或运行方式不支持：报错，开关退回原值', async (t) => {
  for (const setLaunchAtLogin of [async () => Promise.reject(new Error('拒绝访问')), undefined]) {
    const s = await startTestServer(t, setLaunchAtLogin ? { setLaunchAtLogin } : {});
    const web = { token: null, origin: s.origin };
    const r = await s.req('PATCH', '/api/config', { ...web, body: { launchAtLogin: true, watchdogMinutes: 9 } });
    assert.equal(r.status, 500);
    assert.match(r.body.error, /开机自启没有改成/);
    const c = await s.req('GET', '/api/config', web);
    assert.equal(c.body.launchAtLogin, false);
    assert.equal(c.body.watchdogMinutes, 9);
  }
});

test('Daemon 启动：托盘出错只记日志，Daemon 照常起来', { skip: Boolean(process.env.AGENTHUB_PORT) }, async (t) => {
  const { dataDir } = await boot(t, {}, (c) => ({
    ...recorder(c),
    launchTray: () => {
      throw new Error('boom-tray');
    },
  }));
  assert.ok(fs.existsSync(path.join(dataDir, 'runtime.json')));
  await new Promise((r) => setTimeout(r, 200));
  assert.match(fs.readFileSync(path.join(dataDir, 'daemon.log'), 'utf8'), /boom-tray/);
});
