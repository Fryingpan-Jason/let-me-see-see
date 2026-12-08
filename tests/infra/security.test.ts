import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalAuthGuard } from '../../src/infra/security.js';

const PORT = 43900;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;

test('Host 白名单：只认 127.0.0.1 / localhost 加本端口', () => {
  const g = new LocalAuthGuard(PORT);
  assert.ok(g.validateHostHeader('127.0.0.1:43900'));
  assert.ok(g.validateHostHeader('LOCALHOST:43900'));
  for (const bad of [undefined, '', '127.0.0.1', '127.0.0.1:43901', 'evil.com:43900', '0.0.0.0:43900', '[::1]:43900']) {
    assert.equal(g.validateHostHeader(bad), false, `应拒绝 Host ${String(bad)}`);
  }
});

test('Bearer：无 Origin 通过；错令牌、伪造 Host 拒绝', () => {
  const g = new LocalAuthGuard(PORT);
  const auth = `Bearer ${g.getMasterToken()}`;
  assert.ok(g.verifyBearerRequest(HOST, auth));
  assert.equal(g.verifyBearerRequest('evil.com', auth), false);
  assert.equal(g.verifyBearerRequest(HOST, `Bearer ${g.getMasterToken()}x`), false);
  assert.equal(g.verifyBearerRequest(HOST, g.getMasterToken()), false);
  assert.equal(g.verifyBearerRequest(HOST, undefined), false);
  assert.equal(new LocalAuthGuard(PORT).verifyBearerRequest(HOST, auth), false, '另一次启动的令牌不通用');
});

test('浏览器通道：免登录，但跨站 Origin、伪造 Host、非 GET 缺 Origin 一律拒绝', () => {
  const g = new LocalAuthGuard(PORT);
  assert.ok(g.verifyBrowserRequest(HOST, undefined, false), '同源 GET 不带 Origin 放行');
  assert.ok(g.verifyBrowserRequest(HOST, ORIGIN, true), '非 GET 带正确 Origin 放行');
  assert.ok(g.verifyBrowserRequest(`localhost:${PORT}`, `http://localhost:${PORT}`, true));
  assert.equal(g.verifyBrowserRequest(HOST, undefined, true), false, '非 GET / WS 缺 Origin 拒绝');
  for (const bad of ['http://evil.com', 'null', '', `https://127.0.0.1:${PORT}`, `http://127.0.0.1:${PORT + 1}`]) {
    assert.equal(g.verifyBrowserRequest(HOST, bad, true), false, `非 GET 应拒绝 Origin ${bad}`);
    assert.equal(g.verifyBrowserRequest(HOST, bad, false), false, `GET 带了错误 Origin 也拒绝：${bad}`);
  }
  assert.equal(g.verifyBrowserRequest('evil.com:43900', ORIGIN, true), false, 'DNS 重绑定 Host 拒绝');
  assert.equal(g.verifyBrowserRequest(undefined, undefined, false), false);
});
