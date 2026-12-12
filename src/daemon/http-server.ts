// Layer 5：只听 127.0.0.1 的本地门面——组合根，把鉴权、面板网页（/ 与 /panel）、REST API、接入向导 API、两路 WebSocket（/ws/ui、/ws/attach/:id）接成一个 http.Server。
// 允许导入：node:http、./http-types.js、./http-util.js、./http-views.js、./request-guard.js、./ws-hub.js、./panel-windows.js、./panel-actions.js、
//           ./panel-page.js、./api-routes.js、./setup-routes.js、./router.js。
//
// - 本文件只做组装与对外导出（createPlaceholderHttpServer / attachHttpServer / createHttpServer / statusUrl / 视图函数 / 常量均沿用原路径）；具体职责见各子模块：
//   http-types（类型）、http-util（无状态工具）、http-views（snake_case 视图）、request-guard（准入）、ws-hub（WebSocket）、
//   panel-windows（小窗存活与节流）、panel-actions（面板动作与快照）、panel-page（网页入口）、api-routes（REST 路由表）、setup-routes（向导路由与摘要缓存）、router（分发）。
// - 对 registry-store 严格只读（只服务列表查询）；任何状态变更一律经 TaskManager。
// - 每个请求先校验 Host 白名单；Bearer 路由只检 Host + Bearer；浏览器路由免登录，对非 GET/HEAD 与 WS 强检同源 Origin，
//   GET 带了 Origin 也检；绝不返回 CORS 放行头。接手类控制接口（handoff / handback / resume-limit / retry / abort）两种凭证任一即可。
// - 对外 JSON 一律 snake_case；任务视图不含 owner_token（列表浏览器免登录可读，避免泄露归属令牌）。
// - 注入了 childGuard 时，每个 HTTP 请求与 WS 升级先查来源：来自活动子代理进程组一律 403（持有主令牌也不例外）。
// - WebSocket 实例只留在 ws-hub（核心层只认字符串 connId）；推给浏览器的消息一律经 taskView / eventView 脱敏。

import http from 'node:http';
import { statusUrl, type LmssHttpServer, type HttpServerDeps, type SetupSummary } from './http-types.js';
import { sendJson } from './http-util.js';
import { createRequestGuard } from './request-guard.js';
import { createWsHub } from './ws-hub.js';
import { createPanelWindows } from './panel-windows.js';
import { createPanelActions } from './panel-actions.js';
import { createPanelPages } from './panel-page.js';
import { createApiRoutes } from './api-routes.js';
import { createSetupRoutes, createSetupSummaryCache } from './setup-routes.js';
import { createRequestHandler } from './router.js';

export { statusUrl, createSetupSummaryCache };
export type { LmssHttpServer, HttpServerDeps, SetupSummary };
export { CHILD_FORBIDDEN_MESSAGE } from './request-guard.js';
export { WS_CLOSE_DAEMON_STOPPING } from './ws-hub.js';
export { eventView, handbackView, taskView, uiView } from './http-views.js';

/**
 * 零写盘抢占端口期间的占位 HTTP 服务：
 * 在存储与路由尚未就绪期间，HTTP 请求统一回 503 starting，WebSocket 升级回 503 并销毁连接。
 */
export function createPlaceholderHttpServer(): http.Server {
  const server = http.createServer((_req, res) => {
    sendJson(res, 503, { error: 'starting', starting: true });
  });
  server.requestTimeout = 0;
  server.on('upgrade', (_req, socket) => {
    socket.on('error', () => undefined);
    socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    socket.destroy();
  });
  return server;
}

/** 将正式路由与 WebSocket 中枢挂载到已创建（或已抢占监听）的 http.Server 上。 */
export function attachHttpServer(server: http.Server, deps: HttpServerDeps): LmssHttpServer {
  server.removeAllListeners('request');
  server.removeAllListeners('upgrade');

  let effectiveDeps = deps;
  if (!deps.getSetupSummary || !deps.onSetupReport) {
    const fallbackCache = createSetupSummaryCache({
      ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
      ...(deps.setupOpts ? { setupOpts: deps.setupOpts } : {}),
      scanHosts: deps.setupOpts !== undefined,
    });
    effectiveDeps = {
      ...deps,
      getSetupSummary: deps.getSetupSummary ?? (() => fallbackCache.get()),
      onSetupReport: deps.onSetupReport ?? ((report) => fallbackCache.updateFromReport(report)),
    };
  }

  const requests = createRequestGuard(effectiveDeps);
  const hub = createWsHub(effectiveDeps, requests);
  const windows = createPanelWindows(effectiveDeps, hub.uiClientCount, hub.broadcastUi);
  const actions = createPanelActions(effectiveDeps, windows);
  const pages = createPanelPages(effectiveDeps, windows, actions.panelSnapshot);
  const routes = [
    ...createApiRoutes(effectiveDeps, actions, windows),
    ...createSetupRoutes(effectiveDeps, actions),
  ];
  const handle = createRequestHandler(effectiveDeps, routes, requests, pages);

  server.requestTimeout = 0; // wait 长轮询最长 MAX_WAIT_SEC，由路由自己控时
  server.on('request', (req, res) => {
    void handle(req, res).catch((err: Error) => {
      effectiveDeps.log(`HTTP 处理异常：${err.stack ?? err.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: '内部错误' });
      else res.destroy();
    });
  });
  server.on('upgrade', hub.onUpgrade);

  const result = server as LmssHttpServer;
  result.closeWebSockets = hub.closeWebSockets;
  return result;
}

export function createHttpServer(deps: HttpServerDeps): LmssHttpServer {
  return attachHttpServer(http.createServer(), deps);
}
