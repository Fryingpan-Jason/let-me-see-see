// 真实 Job Object 内的请求与外部请求走同一套鉴权。
// 依赖 scripts/build-job-guard.ps1 的产物 bin/job-guard.exe。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawnInJob, type GuardedProcess } from '../../src/infra/job-object.js';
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

async function startServer(t: TestContext) {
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
  const tm = new TaskManager({ registry, events, config });
  const server = createHttpServer({
    port,
    startedAt: 'x',
    guard: auth,
    tm,
    registry,
    events,
    config,
    appRoot: path.join(REPO_ROOT, 'dist', 'mcp-app'),
    onStopRequested: async () => ({ gracefulClosed: 0, forceKilled: 0, remainingPids: [] }),
    onStopResponded: () => undefined,
    log: (m) => logs.push(m),
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  const jobs: GuardedProcess[] = [];
  t.after(async () => {
    for (const j of jobs) await j.forceKillTree();
    server.closeWebSockets();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { port, token: auth.getMasterToken(), jobs, logs };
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

test('子进程与孙进程通过标准鉴权，错误令牌仍被拒绝', { skip }, async (t) => {
  const s = await startServer(t);
  const cwd = await makeTempDir(t);
  assert.equal(await health(s.port, s.token), 200, '没有活动笼子时零开销放行');

  const script = `
${clientScript(s.port, s.token, 'child')}
require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(clientScript(s.port, s.token, 'grandchild'))}], { stdio: 'inherit' });
setInterval(() => {}, 1000);
`;
  const g = spawnInJob({ exe: process.execPath, args: ['-e', script], cwd, env: buildCleanChildEnv(process.env), jobGuardExe: JOB_GUARD });
  s.jobs.push(g);
  assert.match(g.jobName, /^Local\\LmssJob_\d+_\d+_[0-9a-f]{8}$/);
  const probes = await lines<Probe>(g, 2);
  assert.deepEqual(probes.map((p) => p.label).sort(), ['child', 'grandchild']);
  for (const p of probes) {
    assert.equal(p.status, 200);
    assert.equal(p.ws, 101);
  }
  assert.equal(await health(s.port, 'wrong'), 401);
});
