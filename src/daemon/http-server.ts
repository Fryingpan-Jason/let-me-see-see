// 蓝图 #21 · Layer 5：只听 127.0.0.1 的本地门面——组合根，把鉴权、面板网页（/ 与 /panel）、REST API、两路 WebSocket（/ws/ui、/ws/attach/:id）接成一个 http.Server。
// 允许导入：node:http、./http-types.js、./http-util.js、./http-views.js、./request-guard.js、./ws-hub.js、./panel-windows.js、./panel-actions.js、
//           ./panel-page.js、./api-routes.js、./router.js。
//
// - 本文件只做组装与对外导出（createHttpServer / statusUrl / 视图函数 / 常量均沿用原路径）；具体职责见各子模块（蓝图 #21a–#21j）：
//   http-types（类型）、http-util（无状态工具）、http-views（snake_case 视图）、request-guard（准入）、ws-hub（WebSocket）、
//   panel-windows（小窗存活与节流）、panel-actions（面板动作与快照）、panel-page（网页入口）、api-routes（REST 路由表）、router（分发）。
// - 对 registry-store 严格只读（只服务列表查询）；任何状态变更一律经 TaskManager。
// - 每个请求先校验 Host 白名单；Bearer 路由只检 Host + Bearer；浏览器路由免登录，对非 GET/HEAD 与 WS 强检同源 Origin，
//   GET 带了 Origin 也检；绝不返回 CORS 放行头。接手类控制接口（handoff / handback / resume-limit / retry / abort）两种凭证任一即可。
// - 对外 JSON 一律 snake_case；任务视图不含 owner_token（列表浏览器免登录可读，避免泄露归属令牌）。
// - 注入了 childGuard 时，每个 HTTP 请求与 WS 升级先查来源：来自活动子代理进程组一律 403（持有主令牌也不例外）。
// - WebSocket 实例只留在 ws-hub（核心层只认字符串 connId）；推给浏览器的消息一律经 taskView / eventView 脱敏。

import http from 'node:http';
import { statusUrl, type AgentHubHttpServer, type HttpServerDeps } from './http-types.js';
import { sendJson } from './http-util.js';
import { createRequestGuard } from './request-guard.js';
import { createWsHub } from './ws-hub.js';
import { createPanelWindows } from './panel-windows.js';
import { createPanelActions } from './panel-actions.js';
import { createPanelPages } from './panel-page.js';
import { createApiRoutes } from './api-routes.js';
import { createRequestHandler } from './router.js';

export { statusUrl };
export type { AgentHubHttpServer, HttpServerDeps };
export { CHILD_FORBIDDEN_MESSAGE } from './request-guard.js';
export { WS_CLOSE_DAEMON_STOPPING } from './ws-hub.js';
export { eventView, handbackView, taskView, uiView } from './http-views.js';

export function createHttpServer(deps: HttpServerDeps): AgentHubHttpServer {
  const requests = createRequestGuard(deps);
  const hub = createWsHub(deps, requests);
  const windows = createPanelWindows(deps, hub.uiClientCount);
  const actions = createPanelActions(deps, windows);
  const pages = createPanelPages(deps, windows, actions.panelSnapshot);
  const handle = createRequestHandler(deps, createApiRoutes(deps, actions, windows), requests, pages);

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((err: Error) => {
      deps.log(`HTTP 处理异常：${err.stack ?? err.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: '内部错误' });
      else res.destroy();
    });
  });
  server.requestTimeout = 0; // wait 长轮询最长 MAX_WAIT_SEC，由路由自己控时
  server.on('upgrade', hub.onUpgrade);

  const result = server as AgentHubHttpServer;
  result.closeWebSockets = hub.closeWebSockets;
  return result;
}
