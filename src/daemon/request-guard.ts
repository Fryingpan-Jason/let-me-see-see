// Layer 5：请求准入——三种路由鉴权（bearer / browser / either）。
// 允许导入：node:http（仅类型）、./http-util.js（仅类型）、./http-types.js（仅类型）。
//
// - authorized：Bearer 路由只检 Host + Bearer；浏览器路由免登录，对非 GET/HEAD 强检同源 Origin，GET 带了 Origin 也检；either 两种凭证任一即可。
// - Host 白名单校验本身在路由入口（router / ws-hub）里做，这里校验路由凭证。

import type http from 'node:http';
import type { Auth } from './http-util.js';
import type { HttpServerDeps } from './http-types.js';

export interface RequestGuard {
  authorized(req: http.IncomingMessage, method: string, auth: Auth): boolean;
}

export function createRequestGuard(deps: Pick<HttpServerDeps, 'guard'>): RequestGuard {
  const { guard } = deps;
  return {
    authorized(req, method, auth) {
      const host = req.headers.host;
      if (auth !== 'browser' && guard.verifyBearerRequest(host, req.headers.authorization)) return true;
      if (auth === 'bearer') return false;
      const requireOrigin = method !== 'GET' && method !== 'HEAD';
      return guard.verifyBrowserRequest(host, req.headers.origin, requireOrigin);
    },
  };
}
