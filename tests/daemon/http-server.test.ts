// http-server：鉴权矩阵（Host / Bearer / Origin）、spawn → wait → reply → claim 全链路（假适配器）、
// wait 的 still_running / cursor_expired / 断连注销、浏览器免登录通道、配置读写、stop 回调。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createHttpServer } from '../../src/daemon/http-server.js';
import { LocalAuthGuard } from '../../src/infra/security.js';
import { TaskManager, type StopReport } from '../../src/core/task-manager.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { EventStore } from '../../src/store/event-store.js';
import { RegistryStore } from '../../src/store/registry-store.js';
import { FakeAdapter } from '../fakes.js';
import { getFreePort, makeTempDir } from '../helpers.js';

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: any;
  text: string;
}

interface Ctx {
  port: number;
  token: string;
  guard: LocalAuthGuard;
  adapter: FakeAdapter;
  events: EventStore;
  tm: TaskManager;
  stopCalls: number;
  respondedCalls: number;
  stopDelayMs: number;
  req(method: string, p: string, o?: { token?: string | null; origin?: string; host?: string; body?: unknown }): Promise<Res>;
}

async function setup(t: TestContext): Promise<Ctx> {
  const dir = await makeTempDir(t);
  const config = new ConfigStore(path.join(dir, 'config.json'));
  await config.load();
  await config.patch({ defaultWaitTimeoutSec: 1 });
  const registry = new RegistryStore(path.join(dir, 'registry.json'));
  await registry.load();
  const events = new EventStore({ eventsPath: path.join(dir, 'e.jsonl'), metaPath: path.join(dir, 'm.json'), retention: () => ({ maxTotal: 100, days: 7 }) });
  await events.load();
  const adapter = new FakeAdapter();
  const tm = new TaskManager({ registry, events, config, getAdapter: () => adapter });
  const port = await getFreePort();
  const guard = new LocalAuthGuard(port);
  const ctx = { stopCalls: 0, respondedCalls: 0, stopDelayMs: 0 } as Ctx;
  const server = createHttpServer({
    port,
    startedAt: '2026-12-06T00:00:00.000Z',
    guard,
    tm,
    registry,
    events,
    config,
    appRoot: path.join(dir, 'no-app'),
    onStopRequested: async (): Promise<StopReport> => {
      ctx.stopCalls += 1;
      if (ctx.stopDelayMs > 0) await new Promise((r) => setTimeout(r, ctx.stopDelayMs));
      return { gracefulClosed: 2, forceKilled: 1, remainingPids: [] };
    },
    onStopResponded: () => {
      ctx.respondedCalls += 1;
    },
    log: () => undefined,
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  t.after(async () => {
    tm.clearAllTimers();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  Object.assign(ctx, {
    port,
    token: guard.getMasterToken(),
    guard,
    adapter,
    events,
    tm,
    req(method: string, p: string, o: { token?: string | null; origin?: string; host?: string; body?: unknown } = {}) {
      return new Promise<Res>((resolve, reject) => {
        const headers: Record<string, string> = { Host: o.host ?? `127.0.0.1:${port}` };
        const token = o.token === undefined ? guard.getMasterToken() : o.token;
        if (token) headers.Authorization = `Bearer ${token}`;
        if (o.origin) headers.Origin = o.origin;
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
  });
  return ctx;
}

test('鉴权：伪造 Host 一律 403；Bearer 缺失或错误 401；health 正常', async (t) => {
  const c = await setup(t);
  assert.equal((await c.req('GET', '/api/health', { host: 'evil.com' })).status, 403);
  assert.equal((await c.req('GET', '/api/health', { host: `localhost:${c.port + 1}` })).status, 403);
  assert.equal((await c.req('GET', '/api/health', { token: null })).status, 401);
  assert.equal((await c.req('GET', '/api/health', { token: 'wrong' })).status, 401);
  const ok = await c.req('GET', '/api/health', { host: `localhost:${c.port}` });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.port, c.port);
  assert.equal(ok.headers['x-frame-options'], 'DENY');
  assert.equal((await c.req('GET', '/api/nope')).status, 404);
  assert.equal((await c.req('DELETE', '/api/health')).status, 405);
});

test('派发只读请求：拒绝非布尔值，专用路由不可降级', async (t) => {
  const c = await setup(t);
  const input = { harness: 'claude', cwd: 'D:\\work', prompt: '核对' };
  for (const read_only of ['false', 1, null]) {
    const bad = await c.req('POST', '/api/tasks', { body: { ...input, read_only } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /read_only/);
  }
  assert.equal(c.adapter.handles.length, 0);
  for (const [route, flag] of [['/api/tasks/read-only', false], ['/api/tasks', true]] as const) {
    const r = await c.req('POST', route, { body: { ...input, read_only: flag } });
    assert.equal(r.status, 200);
    assert.equal(r.body.read_only, true);
    assert.equal(c.adapter.last.opts.readOnly, true);
  }
});

test('spawn → wait → reply → wait：snake_case 契约、status_url 纯净无令牌、任务编号兼容 #1', async (t) => {
  const c = await setup(t);
  const s = await c.req('POST', '/api/tasks', { body: { harness: 'claude', cwd: 'D:\\work', prompt: '干活', name: 'w' } });
  assert.equal(s.status, 200);
  assert.deepEqual(Object.keys(s.body).sort(), ['display_id', 'latest_seq', 'owner_token', 'state', 'status_url', 'task_id']);
  assert.equal(s.body.status_url, `http://127.0.0.1:${c.port}/`);
  assert.ok(!s.body.status_url.includes(c.token));
  const own = s.body.owner_token;
  const h = c.adapter.last;
  h.cb.onSessionReady(h.generation, 'sess');

  const waiting = c.req('GET', `/api/events/wait?owner_token=${own}&after_seq=0&timeout_seconds=5`);
  await new Promise((r) => setTimeout(r, 50));
  h.cb.onTurnCompleted(h.generation, '完成');
  const w = await waiting;
  assert.equal(w.body.status, 'ok');
  assert.deepEqual(w.body.events.map((e: any) => [e.type, e.task_id, e.display_id, e.reply_text]), [['turn_completed', '1', '#1', '完成']]);
  assert.equal(w.body.events[0].owner_token, undefined, '事件视图不回传 owner_token');

  const st = await c.req('GET', `/api/tasks?task_id=%231`);
  assert.equal(st.body.tasks[0].state, 'idle');
  assert.equal(st.body.tasks[0].owner_token, undefined, '任务视图不含 owner_token');
  assert.equal(st.body.latest_seq, 1);

  assert.equal((await c.req('POST', '/api/tasks/1/reply', { body: { owner_token: 'own_x', message: 'x' } })).status, 403);
  const rep = await c.req('POST', '/api/tasks/1/reply', { body: { owner_token: own, message: '再来' } });
  assert.deepEqual(rep.body, { task_id: '1', state: 'working' });
  const busy = await c.req('POST', '/api/tasks/1/reply', { body: { owner_token: own, message: '再来' } });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'invalid_state');
});

test('wait：超时返回 still_running；游标超前返回 cursor_expired；缺 owner/task_ids 400；客户端断开后注销 waiter', async (t) => {
  const c = await setup(t);
  const still = await c.req('GET', '/api/events/wait?owner_token=own_nobody&after_seq=0&timeout_seconds=0.1');
  assert.deepEqual(still.body, { status: 'still_running', events: [], last_seq: 0, has_more: false });
  const exp = await c.req('GET', '/api/events/wait?owner_token=own_a&after_seq=99');
  assert.equal(exp.body.status, 'cursor_expired');
  assert.equal(exp.body.message, '游标过期，请调用 status 同步');
  assert.equal((await c.req('GET', '/api/events/wait?after_seq=0')).status, 400);

  // 公开分组号 owner_group 当令牌传：所有收 owner_token 的接口都立刻 400，不空等、也不会拿它当新任务的归属
  const grp = 'grp_0123456789abcdef';
  for (const [method, p, body] of [
    ['GET', `/api/events/wait?owner_token=${grp}&timeout_seconds=30`, undefined],
    ['GET', `/api/tasks?owner_token=${grp}`, undefined],
    ['POST', '/api/tasks', { harness: 'claude', cwd: 'D:\\w', prompt: 'x', owner_token: grp }],
    ['POST', '/api/tasks/1/reply', { message: 'x', owner_token: grp }],
    ['POST', '/api/tasks/1/cancel', { owner_token: grp }],
    ['POST', '/api/tasks/1/claim', { owner_token: grp }],
  ] as const) {
    const bad = await c.req(method, p, body ? { body } : {});
    assert.equal(bad.status, 400, p);
    assert.match(bad.body.error, /不是 owner_token/, p);
  }

  const r = http.request({ host: '127.0.0.1', port: c.port, path: '/api/events/wait?owner_token=own_a&timeout_seconds=30', headers: { Host: `127.0.0.1:${c.port}`, Authorization: `Bearer ${c.token}` } });
  r.on('error', () => undefined);
  r.end();
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(c.events.pendingWaiterCount(), 1);
  r.destroy();
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(c.events.pendingWaiterCount(), 0, '主控断开后 waiter 立即注销');
});

test('claim：新 owner_token 生效，原归属方收到 claimed', async (t) => {
  const c = await setup(t);
  const s = await c.req('POST', '/api/tasks', { body: { harness: 'claude', cwd: 'D:\\w', prompt: 'x' } });
  const cl = await c.req('POST', '/api/tasks/1/claim', { body: { owner_label: '新窗口' } });
  assert.match(cl.body.owner_token, /^own_/);
  const w = await c.req('GET', `/api/events/wait?owner_token=${s.body.owner_token}&after_seq=0&timeout_seconds=1`);
  assert.deepEqual(w.body.events.map((e: any) => e.type), ['claimed']);
});

test('浏览器免登录：直接打开状态页与读列表；跨站 Origin / 伪造 Host 拒绝且无 CORS 头；Bearer 接口仍不放行', async (t) => {
  const c = await setup(t);
  const origin = `http://127.0.0.1:${c.port}`;
  const anon = { token: null } as const;
  const home = await c.req('GET', '/', anon);
  assert.equal(home.status, 200);
  assert.doesNotMatch(home.text, /请先登录|lmss ui/);
  const list = await c.req('GET', '/api/tasks', anon);
  assert.equal(list.status, 200);
  assert.equal(list.headers['access-control-allow-origin'], undefined);
  for (const p of ['/', '/panel', '/api/tasks', '/api/config']) {
    assert.equal((await c.req('GET', p, { ...anon, origin: 'http://evil.com' })).status, 403, `${p} 带错误 Origin`);
    assert.equal((await c.req('GET', p, { ...anon, host: `evil.com:${c.port}` })).status, 403, `${p} 伪造 Host`);
  }
  assert.equal((await c.req('OPTIONS', '/api/config', { ...anon, origin: 'http://evil.com' })).headers['access-control-allow-origin'], undefined);
  // 与浏览器通道隔离：哪怕 Origin 正确，没有主令牌也一律 401
  const bearerOnly: Array<[string, string]> = [
    ['GET', '/api/health'],
    ['GET', '/api/events/wait?owner_token=own_a'],
    ['GET', '/api/tasks/1/attach-spec'],
    ['POST', '/api/tasks'],
    ['POST', '/api/tasks/1/reply'],
    ['POST', '/api/tasks/1/cancel'],
    ['POST', '/api/tasks/1/claim'],
    ['POST', '/api/daemon/stop'],
  ];
  for (const [method, p] of bearerOnly) {
    assert.equal((await c.req(method, p, { ...anon, origin })).status, 401, `${method} ${p}`);
  }
  assert.equal(c.stopCalls, 0);
  assert.equal((await c.req('GET', '/auth/callback?code=x', anon)).status, 404, '登录码入口已删除');
  assert.equal((await c.req('POST', '/api/auth/login-code')).status, 404);
});

test('配置：免登录浏览器通道 PATCH 须带同源 Origin，程序通道带主令牌也可写；越界值 400', async (t) => {
  const c = await setup(t);
  const origin = `http://127.0.0.1:${c.port}`;
  const anon = { token: null } as const;
  assert.equal((await c.req('GET', '/api/config', anon)).body.autoRoundLimit, 6);
  assert.equal((await c.req('PATCH', '/api/config', { ...anon, body: { autoRoundLimit: 3 } })).status, 403, '缺 Origin');
  assert.equal((await c.req('PATCH', '/api/config', { ...anon, origin: 'http://evil.com', body: { autoRoundLimit: 3 } })).status, 403);
  const byBearer = await c.req('PATCH', '/api/config', { body: { autoRoundLimit: 4 } });
  assert.equal(byBearer.status, 200, '程序通道（主令牌）可写，供 lmss setup/enable 单写者使用');
  assert.equal(byBearer.body.autoRoundLimit, 4);
  const ok = await c.req('PATCH', '/api/config', { ...anon, origin, body: { autoRoundLimit: 3 } });
  assert.equal(ok.body.autoRoundLimit, 3);
  assert.equal((await c.req('PATCH', '/api/config', { ...anon, origin, body: { autoRoundLimit: 0 } })).status, 400);
});

test('daemon/stop：Bearer 调用后返回统计；坏 JSON 400', async (t) => {
  const c = await setup(t);
  const r = await c.req('POST', '/api/daemon/stop');
  assert.deepEqual(r.body, { graceful_closed: 2, force_killed: 1, remaining_pids: [] });
  assert.equal(c.stopCalls, 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(c.respondedCalls, 1, '响应发完触发一次收尾');
  const bad = await new Promise<number>((resolve) => {
    const rq = http.request({ host: '127.0.0.1', port: c.port, method: 'POST', path: '/api/tasks', headers: { Host: `127.0.0.1:${c.port}`, Authorization: `Bearer ${c.token}` } }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    rq.end('{not json');
  });
  assert.equal(bad, 400);
});

test('daemon/stop：停机进行中客户端提前断开，收尾照样触发且只触发一次', async (t) => {
  const c = await setup(t);
  c.stopDelayMs = 200;
  const rq = http.request({ host: '127.0.0.1', port: c.port, method: 'POST', path: '/api/daemon/stop', headers: { Host: `127.0.0.1:${c.port}`, Authorization: `Bearer ${c.token}` } });
  rq.on('error', () => undefined);
  rq.end();
  await new Promise((r) => setTimeout(r, 50));
  rq.destroy();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(c.stopCalls, 1);
  assert.equal(c.respondedCalls, 1);
});
