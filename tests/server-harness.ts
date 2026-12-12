// S6 测试公共装置：进程内起一个真实 HTTP + WS 服务（假适配器、注入的终端拉起函数，绝不真弹窗），
// 并把 runtime.json 写进临时数据目录，让真实 CLI / MCP 子进程能经 LMSS_DATA_DIR 找到它。

import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createHttpServer, type LmssHttpServer } from '../src/daemon/http-server.js';
import type { SetupOptions } from '../src/setup/setup-service.js';
import { LocalAuthGuard } from '../src/infra/security.js';
import { writeRuntimeInfo } from '../src/infra/runtime-file.js';
import { TaskManager } from '../src/core/task-manager.js';
import { ConflictTracker } from '../src/core/conflict-tracker.js';
import { ConfigStore } from '../src/store/config-store.js';
import { EventStore } from '../src/store/event-store.js';
import { RegistryStore } from '../src/store/registry-store.js';
import { FakeAdapter } from './fakes.js';
import { REPO_ROOT, getFreePort, makeDataDir } from './helpers.js';

export interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: any;
  text: string;
}

export interface ReqOpts {
  token?: string | null;
  cookie?: string;
  origin?: string;
  host?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface TestServer {
  dataDir: string;
  port: number;
  token: string;
  origin: string;
  adapter: FakeAdapter;
  tm: TaskManager;
  registry: RegistryStore;
  events: EventStore;
  server: LmssHttpServer;
  launched: string[];
  req(method: string, p: string, o?: ReqOpts): Promise<Res>;
  /** 经 HTTP spawn 一个任务并让它就绪（working）。 */
  working(cwd?: string): Promise<{ taskId: string; ownerToken: string }>;
  settle(id: string): Promise<void>;
}

export async function startTestServer(
  t: TestContext,
  opts: {
    openUiUrl?: (url: string) => void;
    setLaunchAtLogin?: (enabled: boolean) => Promise<void>;
    openDirectory?: (dir: string) => void;
    setupOpts?: SetupOptions;
    childGuard?: { isChildConnection(remotePort: number | undefined): Promise<boolean> };
  } = {},
): Promise<TestServer> {
  const dataDir = await makeDataDir(t);
  const config = new ConfigStore(path.join(dataDir, 'config.json'));
  await config.load();
  await config.patch({ defaultWaitTimeoutSec: 1 });
  const registry = new RegistryStore(path.join(dataDir, 'registry.json'));
  await registry.load();
  const events = new EventStore({ eventsPath: path.join(dataDir, 'events.jsonl'), metaPath: path.join(dataDir, 'events-meta.json'), retention: () => ({ maxTotal: 5000, days: 7 }) });
  await events.load();
  const adapter = new FakeAdapter();
  const launched: string[] = [];
  const tm = new TaskManager({
    registry,
    events,
    config,
    getAdapter: () => adapter,
    conflictTracker: new ConflictTracker(async () => []),
    launchAttachTerminal: (id) => void launched.push(id),
    modelsCachePath: path.join(dataDir, 'models-cache.json'),
  });
  const port = await getFreePort();
  const guard = new LocalAuthGuard(port);
  const server = createHttpServer({
    port,
    startedAt: '2026-12-06T00:00:00.000Z',
    guard,
    tm,
    registry,
    events,
    config,
    dataDir,
    appRoot: path.join(REPO_ROOT, 'dist', 'mcp-app'), // npm test 先 build，真实状态页产物在这里
    onStopRequested: async () => ({ gracefulClosed: 0, forceKilled: 0, remainingPids: [] }),
    onStopResponded: () => undefined,
    log: () => undefined,
    ...(opts.setupOpts ? { setupOpts: opts.setupOpts } : {}),
    ...(opts.childGuard ? { childGuard: opts.childGuard } : {}),
    ...(opts.openUiUrl ? { openUiUrl: opts.openUiUrl } : {}),
    ...(opts.openDirectory ? { openDirectory: opts.openDirectory } : {}),
    ...(opts.setLaunchAtLogin ? { setLaunchAtLogin: opts.setLaunchAtLogin } : {}),
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  await writeRuntimeInfo({ pid: process.pid, port, masterToken: guard.getMasterToken(), startedAt: 'x' }, dataDir);
  t.after(async () => {
    tm.clearAllTimers();
    server.closeWebSockets();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const ts: TestServer = {
    dataDir,
    port,
    token: guard.getMasterToken(),
    origin: `http://127.0.0.1:${port}`,
    adapter,
    tm,
    registry,
    events,
    server,
    launched,
    req(method, p, o = {}) {
      return new Promise<Res>((resolve, reject) => {
        const headers: Record<string, string> = { Host: o.host ?? `127.0.0.1:${port}` };
        const token = o.token === undefined ? guard.getMasterToken() : o.token;
        if (token) headers.Authorization = `Bearer ${token}`;
        if (o.cookie) headers.Cookie = o.cookie;
        if (o.origin) headers.Origin = o.origin;
        Object.assign(headers, o.headers ?? {});
        const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
        if (payload) headers['Content-Type'] = 'application/json';
        const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
          let text = '';
          res.setEncoding('utf8').on('data', (d: string) => (text += d));
          res.on('end', () => {
            let body: unknown = null;
            try {
              body = JSON.parse(text);
            } catch {
              body = null;
            }
            resolve({ status: res.statusCode!, headers: res.headers, body, text });
          });
        });
        r.on('error', reject);
        if (payload) r.write(payload);
        r.end();
      });
    },
    async working(cwd = 'D:\\work\\proj') {
      const s = await ts.req('POST', '/api/tasks', { body: { harness: 'claude', cwd, prompt: 'x' } });
      assert.equal(s.status, 200, s.text);
      const h = adapter.last;
      h.cb.onSessionReady(h.generation, `sess-${s.body.task_id}`);
      await ts.settle(s.body.task_id);
      return { taskId: s.body.task_id, ownerToken: s.body.owner_token };
    },
    async settle(id) {
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setImmediate(r));
        await tm.drain(id);
      }
    },
  };
  return ts;
}
