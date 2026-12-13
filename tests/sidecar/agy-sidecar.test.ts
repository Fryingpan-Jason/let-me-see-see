// Antigravity 侧栏 sidecar：令牌校验、Host 白名单、页面转发（只看 antigravity 任务、去掉禁止嵌入头）、按钮转发、Daemon 未运行时的等待页。

import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAgySidecar, embeddableCsp, isLoopbackHost, type DaemonTarget } from '../../src/sidecar/agy-sidecar.js';
import { startTestServer } from '../server-harness.js';

async function startSidecar(t: TestContext, findDaemon: () => Promise<DaemonTarget | null>, token = 'tok-123') {
  const sc = createAgySidecar({ port: 0, token, findDaemon });
  await new Promise<void>((r) => sc.listen(0, '127.0.0.1', () => r()));
  const port = (sc.address() as { port: number }).port;
  sc.setPort(port);
  t.after(() => new Promise<void>((r) => sc.close(() => r())));
  const req = (method: string, p: string, o: { headers?: Record<string, string>; body?: unknown } = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; body: any }>((resolve, reject) => {
      const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
      const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...o.headers } }, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (d: string) => (text += d));
        res.on('end', () => {
          let body: unknown = null;
          try {
            body = JSON.parse(text);
          } catch {
            body = null;
          }
          resolve({ status: res.statusCode!, headers: res.headers, text, body });
        });
      });
      r.on('error', reject);
      r.end(payload);
    });
  return { port, req };
}

test('sidecar 转发面板页：只看 antigravity 任务，去掉禁止嵌入头，保留脚本哈希 CSP，不泄露主令牌', async (t) => {
  const s = await startTestServer(t);
  await s.working();
  const agy = await s.req('POST', '/api/tasks', { body: { harness: 'claude', cwd: 'D:/work/agy', prompt: 'x', master_host: 'antigravity' } });
  assert.equal(agy.status, 200, agy.text);
  const sc = await startSidecar(t, async () => ({ port: s.port, masterToken: s.token }));

  const page = await sc.req('GET', '/?token=tok-123');
  assert.equal(page.status, 200);
  assert.equal(page.headers['x-frame-options'], undefined);
  const csp = String(page.headers['content-security-policy']);
  assert.doesNotMatch(csp, /frame-ancestors/);
  assert.match(csp, /script-src 'sha256-/);
  assert.match(csp, /connect-src 'self'/);
  const boot = JSON.parse(/id="lmss-boot">([\s\S]*?)<\/script>/.exec(page.text)![1]!);
  assert.equal(boot.host_filter, 'antigravity');
  assert.deepEqual(boot.tasks.map((x: { task_id: string }) => x.task_id), [agy.body.task_id]);
  assert.ok(!page.text.includes(s.token), '页面里绝不出现主令牌');
});

test('sidecar 按钮转发：必须带对令牌；对了就以主令牌转给 Daemon', async (t) => {
  const s = await startTestServer(t);
  await s.working();
  const sc = await startSidecar(t, async () => ({ port: s.port, masterToken: s.token }));
  const call = { name: 'app_snapshot', args: { host: 'antigravity' } };
  assert.equal((await sc.req('POST', '/api/panel/call', { body: call })).status, 401, '没令牌');
  assert.equal((await sc.req('POST', '/api/panel/call', { body: call, headers: { 'X-Sidecar-Token': 'wrong' } })).status, 401, '错令牌');
  const ok = await sc.req('POST', '/api/panel/call', { body: call, headers: { 'X-Sidecar-Token': 'tok-123' } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.host_name, 'Antigravity');
  const bad = await sc.req('POST', '/api/panel/call', { body: { name: 'nope' }, headers: { 'X-Sidecar-Token': 'tok-123' } });
  assert.equal(bad.status, 404, 'Daemon 的错误原样带回');
  assert.equal((await sc.req('GET', '/api/panel/call', { headers: { 'X-Sidecar-Token': 'tok-123' } })).status, 405);
});

test('sidecar 没配令牌时 /api 一律拒绝；伪造 Host 拒绝；未知路径 404', async (t) => {
  const sc = await startSidecar(t, async () => null, '');
  assert.equal((await sc.req('POST', '/api/panel/call', { body: { name: 'app_snapshot' }, headers: { 'X-Sidecar-Token': '' } })).status, 401);
  assert.equal((await sc.req('GET', '/', { headers: { Host: 'evil.example' } })).status, 403);
  assert.equal((await sc.req('GET', '/app.js')).status, 404);
});

test('Daemon 未运行：页面给自动刷新的等待页，按钮返回 503', async (t) => {
  const sc = await startSidecar(t, async () => null);
  const page = await sc.req('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.text, /请双击打开「让我看看」\(lmss\.exe\)/);
  assert.match(page.text, /http-equiv="refresh"/);
  const r = await sc.req('POST', '/api/panel/call', { body: { name: 'app_snapshot' }, headers: { 'X-Sidecar-Token': 'tok-123' } });
  assert.equal(r.status, 503);
  assert.match(r.body.error, /请双击打开「让我看看」\(lmss\.exe\)/);
});

test('isLoopbackHost：回环主机名任意端口放行（Antigravity 代理），外站域名一律拒绝', () => {
  for (const h of ['127.0.0.1:1234', 'localhost:9', 'localhost', '[::1]:80', 'sidecar.localhost:5000']) assert.ok(isLoopbackHost(h), h);
  for (const h of ['', 'evil.example', 'evil.example:58744', '127.0.0.1.evil.com:1', 'localhost.evil.com', '10.0.0.1:80']) assert.ok(!isLoopbackHost(h), h);
});

test('embeddableCsp 只去掉 frame-ancestors', () => {
  assert.equal(embeddableCsp("default-src 'none'; script-src 'sha256-x'; frame-ancestors 'none'; base-uri 'none'"), "default-src 'none'; script-src 'sha256-x'; base-uri 'none'");
});
