// 入站连接进程组守卫：真实命名 Job Object + job-guard.exe --conn-guard，拦子进程 / 孙进程的回环连接、放行外部连接。
// 依赖 scripts/build-job-guard.ps1 的产物 bin/job-guard.exe。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { observeJobs, ProcessGroupGuard, spawnInJob, type GuardedProcess } from '../../src/infra/job-object.js';
import { buildCleanChildEnv } from '../../src/shared/protocol-utils.js';
import { createHttpServer } from '../../src/daemon/http-server.js';
import { LocalAuthGuard } from '../../src/infra/security.js';
import { TaskManager } from '../../src/core/task-manager.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { EventStore } from '../../src/store/event-store.js';
import { RegistryStore } from '../../src/store/registry-store.js';
import { REPO_ROOT, getFreePort, makeDataDir, makeTempDir } from '../helpers.js';

const JOB_GUARD = path.join(REPO_ROOT, 'bin', 'job-guard.exe');
const skip = process.platform !== 'win32';

async function startServer(t: TestContext, guardOpts: { fake?: (port: number) => Promise<boolean> } = {}) {
  const dir = await makeDataDir(t);
  const config = new ConfigStore(path.join(dir, 'config.json'));
  await config.load();
  const registry = new RegistryStore(path.join(dir, 'registry.json'));
  await registry.load();
  const events = new EventStore({ eventsPath: path.join(dir, 'e.jsonl'), metaPath: path.join(dir, 'm.json'), retention: () => ({ maxTotal: 100, days: 1 }) });
  await events.load();
  const port = await getFreePort();
  const auth = new LocalAuthGuard(port);
  const logs: string[] = [];
  const childGuard = new ProcessGroupGuard({ port, jobGuardExe: JOB_GUARD, log: (m) => logs.push(m), ...(guardOpts.fake ? { checker: guardOpts.fake } : {}) });
  const unobserve = observeJobs(childGuard);
  const tm = new TaskManager({ registry, events, config });
  const server = createHttpServer({
    port,
    startedAt: 'x',
    guard: auth,
    tm,
    registry,
    events,
    config,
    childGuard,
    appRoot: path.join(REPO_ROOT, 'dist', 'mcp-app'),
    onStopRequested: async () => ({ gracefulClosed: 0, forceKilled: 0, remainingPids: [] }),
    onStopResponded: () => undefined,
    log: (m) => logs.push(m),
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  const jobs: GuardedProcess[] = [];
  t.after(async () => {
    for (const j of jobs) await j.forceKillTree();
    unobserve();
    childGuard.close();
    server.closeWebSockets();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { port, token: auth.getMasterToken(), childGuard, jobs, logs };
}

/** 子进程脚本：持有效主令牌访问 HTTP 与 WS 升级，把状态码逐行打印出来。 */
function clientScript(port: number, token: string, label: string): string {
  return `
const http = require('node:http');
const headers = { Authorization: 'Bearer ${token}', Origin: 'http://127.0.0.1:${port}' };
const get = (path, extra) => new Promise((resolve) => {
  const req = http.request({ host: '127.0.0.1', port: ${port}, path, headers: { ...headers, ...extra }, agent: false }, (res) => {
    let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => resolve([res.statusCode, body]));
  });
  req.on('upgrade', (res, socket) => { socket.destroy(); resolve([res.statusCode, '']); });
  req.on('error', (e) => resolve([0, e.message]));
  req.end();
});
(async () => {
  const [status, body] = await get('/api/health');
  const [ws] = await get('/ws/ui', { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' });
  console.log(JSON.stringify({ label: '${label}', status, ws, body }));
})();
`;
}

function health(port: number, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http
      .request({ host: '127.0.0.1', port, path: '/api/health', headers: { Authorization: `Bearer ${token}` }, agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      })
      .on('error', reject)
      .end();
  });
}

function lines<T>(g: GuardedProcess, count: number): Promise<T[]> {
  return new Promise((resolve, reject) => {
    let buf = '';
    let err = '';
    const timer = setTimeout(() => reject(new Error(`等待子进程输出超时：${buf}${err}`)), 30_000);
    g.child.stderr!.setEncoding('utf8').on('data', (d: string) => (err += d));
    g.child.stdout!.setEncoding('utf8').on('data', (d: string) => {
      buf += d;
      const got = buf.split('\n').filter((l) => l.trim() !== '');
      if (buf.endsWith('\n') && got.length >= count) {
        clearTimeout(timer);
        resolve(got.map((l) => JSON.parse(l) as T));
      }
    });
  });
}

interface Probe {
  label: string;
  status: number;
  ws: number;
  body: string;
}

test('子进程与孙进程即便持有效主令牌也被 403；外部进程照常放行', { skip }, async (t) => {
  const s = await startServer(t);
  const cwd = await makeTempDir(t);
  assert.equal(await health(s.port, s.token), 200, '没有活动笼子时零开销放行');
  assert.equal(s.childGuard.helperPid, undefined, '也不启动辅助进程');

  const script = `
${clientScript(s.port, s.token, 'child')}
require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(clientScript(s.port, s.token, 'grandchild'))}], { stdio: 'inherit' });
setInterval(() => {}, 1000);
`;
  const g = spawnInJob({ exe: process.execPath, args: ['-e', script], cwd, env: buildCleanChildEnv(process.env), jobGuardExe: JOB_GUARD });
  s.jobs.push(g);
  assert.match(g.jobName, /^Local\\AgentHubJob_\d+_\d+_[0-9a-f]{8}$/);
  const probes = await lines<Probe>(g, 2);
  assert.deepEqual(probes.map((p) => p.label).sort(), ['child', 'grandchild']);
  for (const p of probes) {
    assert.equal(p.status, 403, `${p.label} HTTP：${p.body} ${s.logs.join('; ')}`);
    assert.equal(p.ws, 403, `${p.label} WebSocket`);
    assert.match(p.body, /禁止子代理进程组访问 AgentHub/);
  }
  assert.equal(s.childGuard.activeJobCount, 1);
  assert.equal(await health(s.port, s.token), 200, '笼子外的进程（本测试进程）照常放行');
});

test('控制类端点放开主令牌后，子代理进程组持主令牌调 handback 等仍被 403', { skip }, async (t) => {
  const s = await startServer(t);
  const cwd = await makeTempDir(t);
  const script = `
const http = require('node:http');
const post = (name) => new Promise((resolve) => {
  const req = http.request({ host: '127.0.0.1', port: ${s.port}, method: 'POST', path: '/api/tasks/1/' + name, agent: false,
    headers: { Authorization: 'Bearer ${s.token}', Origin: 'http://127.0.0.1:${s.port}' } }, (res) => {
    let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => resolve({ name, status: res.statusCode, body }));
  });
  req.on('error', (e) => resolve({ name, status: 0, body: e.message }));
  req.end();
});
(async () => {
  for (const name of ['handback', 'handoff', 'resume-limit', 'retry', 'abort']) console.log(JSON.stringify(await post(name)));
})();
setInterval(() => {}, 1000);
`;
  const g = spawnInJob({ exe: process.execPath, args: ['-e', script], cwd, env: buildCleanChildEnv(process.env), jobGuardExe: JOB_GUARD });
  s.jobs.push(g);
  for (const r of await lines<{ name: string; status: number; body: string }>(g, 5)) {
    assert.equal(r.status, 403, `${r.name}：${r.body}`);
    assert.match(r.body, /禁止子代理进程组访问 AgentHub/);
  }
});

test('守卫登记着笼子时强杀仍能销毁整棵树（守卫不长期持有 Job 句柄），退出后自动注销', { skip }, async (t) => {
  const s = await startServer(t);
  const cwd = await makeTempDir(t);
  const script = `
const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
console.log(JSON.stringify({ pid: process.pid, child: c.pid }));
setInterval(() => {}, 1000);
`;
  const g = spawnInJob({ exe: process.execPath, args: ['-e', script], cwd, env: buildCleanChildEnv(process.env), jobGuardExe: JOB_GUARD });
  s.jobs.push(g);
  const [pids] = await lines<{ pid: number; child: number }>(g, 1);
  assert.equal(await health(s.port, s.token), 200); // 让守卫真正查过一次这个笼子
  assert.ok(s.childGuard.helperPid, '辅助进程在运行');
  await g.forceKillTree();
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const deadline = Date.now() + 5000;
  while ((alive(pids!.pid) || alive(pids!.child)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([alive(pids!.pid), alive(pids!.child)], [false, false]);
  assert.equal(s.childGuard.activeJobCount, 0);
});

test('辅助进程被杀后自动重启并重放登记；close 后辅助进程退出', { skip }, async (t) => {
  const port = await getFreePort();
  const guard = new ProcessGroupGuard({ port, jobGuardExe: JOB_GUARD });
  t.after(() => guard.close());
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  t.after(() => server.close());
  const accepted = new Promise<net.Socket>((r) => server.once('connection', r));
  const client = net.connect(port, '127.0.0.1');
  t.after(() => client.destroy());
  const sock = await accepted;
  t.after(() => sock.destroy());

  guard.registerJob('Local\\AgentHubJob_test_missing');
  assert.equal(await guard.isChildConnection(sock.remotePort), false);
  const first = guard.helperPid!;
  process.kill(first);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await guard.isChildConnection(sock.remotePort), false);
  const second = guard.helperPid!;
  assert.notEqual(second, first);
  assert.equal(await guard.isChildConnection(1), true, '查不到连接来源时不放行');
  guard.close();
  const deadline = Date.now() + 5000;
  const alive = (): boolean => {
    try {
      process.kill(second, 0);
      return true;
    } catch {
      return false;
    }
  };
  while (alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(), false, '零僵尸进程');
});

test('可注入假判定；判定出错时按 503 拒绝而不是放行', async (t) => {
  let mode: 'allow' | 'block' | 'error' = 'allow';
  const s = await startServer(t, {
    fake: async () => {
      if (mode === 'error') throw new Error('boom');
      return mode === 'block';
    },
  });
  s.childGuard.registerJob('fake-job');
  assert.equal(await health(s.port, s.token), 200);
  mode = 'block';
  assert.equal(await health(s.port, s.token), 403);
  mode = 'error';
  assert.equal(await health(s.port, s.token), 503);
  s.childGuard.unregisterJob('fake-job');
  assert.equal(await health(s.port, s.token), 200);
});
