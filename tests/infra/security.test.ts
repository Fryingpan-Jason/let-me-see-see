import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalAuthGuard, ONE_TIME_CODE_TTL_MS } from '../../src/infra/security.js';

const PORT = 43900;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;

function cookieOf(guard: LocalAuthGuard): string {
  const setCookie = guard.consumeOneTimeCode(guard.issueOneTimeCode());
  assert.ok(setCookie);
  return setCookie.split(';')[0]!;
}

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

test('Cookie：同源通过；跨站 Origin、伪造 Host、缺 Cookie 拒绝', () => {
  const g = new LocalAuthGuard(PORT);
  const cookie = `theme=dark; ${cookieOf(g)}`;
  assert.ok(g.verifyCookieRequest(HOST, undefined, cookie, false), '同源 GET 不带 Origin 放行');
  assert.ok(g.verifyCookieRequest(HOST, ORIGIN, cookie, true), '非 GET 带正确 Origin 放行');
  assert.equal(g.verifyCookieRequest(HOST, undefined, cookie, true), false, '非 GET 缺 Origin 拒绝');
  assert.equal(g.verifyCookieRequest(HOST, 'http://evil.com', cookie, true), false, '跨站 Origin 拒绝');
  assert.equal(g.verifyCookieRequest(HOST, 'http://evil.com', cookie, false), false, 'GET 带了错误 Origin 也拒绝');
  assert.equal(g.verifyCookieRequest(HOST, 'null', cookie, true), false);
  assert.equal(g.verifyCookieRequest('evil.com:43900', ORIGIN, cookie, true), false, 'DNS 重绑定 Host 拒绝');
  assert.equal(g.verifyCookieRequest(HOST, ORIGIN, 'ah_session=wrong', true), false);
  assert.equal(g.verifyCookieRequest(HOST, ORIGIN, undefined, true), false);
  assert.equal(new LocalAuthGuard(PORT).verifyCookieRequest(HOST, ORIGIN, cookie, true), false, '重启后旧 Cookie 作废');
});

test('一次性登录码：只能用一次、15 秒过期、Set-Cookie 属性齐全', () => {
  let now = 1_000_000;
  const g = new LocalAuthGuard(PORT, () => now);
  const code = g.issueOneTimeCode();
  const setCookie = g.consumeOneTimeCode(code);
  assert.match(setCookie ?? '', /^ah_session=[\w-]+; HttpOnly; SameSite=Strict; Path=\/$/);
  assert.equal(g.consumeOneTimeCode(code), null, '重放拒绝');

  const late = g.issueOneTimeCode();
  now += ONE_TIME_CODE_TTL_MS;
  assert.equal(g.consumeOneTimeCode(late), null, '过期拒绝');
  assert.equal(g.consumeOneTimeCode('never-issued'), null);
});
