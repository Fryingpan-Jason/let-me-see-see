// 蓝图 #21d · Layer 5：请求准入——子代理进程组拦截与三种路由鉴权（bearer / browser / either）。
// 允许导入：node:http（仅类型）、./http-util.js（仅类型）、./http-types.js（仅类型）。
//
// - rejectChild：注入了 childGuard 时，来自活动子代理进程组的请求一律拒绝（持有主令牌也不例外）；查不清来源同样拒绝（503）。
// - authorized：Bearer 路由只检 Host + Bearer；浏览器路由免登录，对非 GET/HEAD 强检同源 Origin，GET 带了 Origin 也检；either 两种凭证任一即可。
// - Host 白名单校验本身在路由入口（router / ws-hub）里做，这里只负责上面两件事。

import type http from 'node:http';
import type { Auth } from './http-util.js';
import type { HttpServerDeps } from './http-types.js';

export const CHILD_FORBIDDEN_MESSAGE = '禁止子代理进程组访问 AgentHub';

export interface RequestGuard {
  /** null = 放行；否则是要回给对方的拒绝状态与原因。查不清来源时同样拒绝。 */
  rejectChild(req: http.IncomingMessage): Promise<{ status: 403 | 503; message: string } | null>;
  authorized(req: http.IncomingMessage, method: string, auth: Auth): boolean;
}

export function createRequestGuard(deps: Pick<HttpServerDeps, 'guard' | 'childGuard' | 'log'>): RequestGuard {
  const { guard } = deps;
  return {
    async rejectChild(req) {
      if (!deps.childGuard) return null;
      try {
        if (!(await deps.childGuard.isChildConnection(req.socket.remotePort))) return null;
      } catch (err) {
        deps.log(`连接来源核实失败：${(err as Error).message}`);
        return { status: 503, message: '无法核实连接来源，暂不放行（见 daemon.log）' };
      }
      deps.log(`已拦截来自子代理进程组的请求：${req.method} ${req.url}`);
      return { status: 403, message: CHILD_FORBIDDEN_MESSAGE };
    },

    authorized(req, method, auth) {
      const host = req.headers.host;
      if (auth !== 'browser' && guard.verifyBearerRequest(host, req.headers.authorization)) return true;
      if (auth === 'bearer') return false;
      const requireOrigin = method !== 'GET' && method !== 'HEAD';
      return guard.verifyBrowserRequest(host, req.headers.origin, requireOrigin);
    },
  };
}
