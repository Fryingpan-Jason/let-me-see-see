// Layer 5：请求分发——子代理拦截、Host 白名单、/api/ 路由匹配与鉴权、面板网页入口。
// 允许导入：node:http（仅类型）、../core/task-manager.js、./http-types.js（仅类型）、./http-util.js、./request-guard.js（仅类型）、./panel-page.js（仅类型）。
//
// - 每个请求先过子代理来源检查，再校验 Host 白名单；/api/ 之外只有 GET /open-panel 与 GET|HEAD / 和 /panel，其余一律 404。
// - /api/ 路径：没匹配到 404「没有这个接口」；路径对但方法不对 405；凭证不对 bearer 路由 401、其余 403（Origin 不在白名单）。
// - 路由里抛出的错误统一经 toHttpError 映射；5xx 记日志，TaskError 额外带 code。

import type http from 'node:http';
import { TaskError } from '../core/task-manager.js';
import type { HttpServerDeps } from './http-types.js';
import { sendJson, toHttpError, type Route } from './http-util.js';
import type { RequestGuard } from './request-guard.js';
import type { PanelPages } from './panel-page.js';

export function createRequestHandler(
  deps: Pick<HttpServerDeps, 'guard' | 'log'>,
  routes: Route[],
  requests: RequestGuard,
  pages: PanelPages,
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  const { guard } = deps;

  return async function handle(req, res) {
    const denied = await requests.rejectChild(req);
    if (res.destroyed) return;
    if (denied) {
      sendJson(res, denied.status, { error: denied.message });
      return;
    }
    const host = req.headers.host;
    if (!guard.validateHostHeader(host)) {
      sendJson(res, 403, { error: 'Host 不在白名单' });
      return;
    }
    const url = new URL(req.url ?? '/', `http://${host}`);
    const method = req.method ?? 'GET';

    if (url.pathname.startsWith('/api/')) {
      const matched = routes.filter((r) => r.pattern.test(url.pathname));
      if (matched.length === 0) {
        sendJson(res, 404, { error: '没有这个接口' });
        return;
      }
      const route = matched.find((r) => r.method === method);
      if (!route) {
        sendJson(res, 405, { error: `不支持 ${method}` });
        return;
      }
      if (!requests.authorized(req, method, route.auth)) {
        if (route.auth === 'bearer') sendJson(res, 401, { error: '未授权' });
        else sendJson(res, 403, { error: 'Origin 不在白名单' });
        return;
      }
      const params = route.pattern.exec(url.pathname)!.slice(1);
      try {
        await route.handler({ req, res, url, params });
      } catch (err) {
        const { status, message } = toHttpError(err);
        if (status >= 500) deps.log(`接口 ${method} ${url.pathname} 出错：${(err as Error).stack ?? message}`);
        if (!res.headersSent) sendJson(res, status, { error: message, ...(err instanceof TaskError ? { code: err.code } : {}) });
      }
      return;
    }

    // 聊天卡片「打开面板」：宿主用默认浏览器打开这个地址（ui/open-link），Daemon 再开面板小窗。
    if (method === 'GET' && url.pathname === '/open-panel') {
      pages.serveOpenPanel(req, res, url, host);
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && url.pathname === '/favicon.ico') {
      await pages.serveFavicon(req, res, host);
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && (url.pathname === '/' || url.pathname === '/panel')) {
      await pages.servePanelPage(req, res, url, host);
      return;
    }

    sendJson(res, 404, { error: '没有这个地址' });
  };
}
