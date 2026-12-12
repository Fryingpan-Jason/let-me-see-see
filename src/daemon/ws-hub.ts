// Layer 5：WebSocket 中枢——浏览器推送通道（/ws/ui）与原生终端 attach 通道（/ws/attach/:id）。
// 允许导入：node:http（仅类型）、node:crypto、ws、./http-types.js（仅类型）、./http-views.js、./request-guard.js（仅类型）。
//
// - WebSocket 实例只留在本层（uiClients / attachWsMap），核心层只认字符串 connId；推给浏览器的消息一律经 uiView 脱敏。
// - 升级流程：先查子代理来源，再校验 Host；/ws/ui 强检同源 Origin（防跨站 WebSocket 劫持），/ws/attach 只认 Bearer。
// - 心跳每 30 秒 ping 一次，清理半开连接（浏览器睡眠、网线拔掉之类）；停机时 stopping 置位，attach 断开不再改任务状态。

import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HttpServerDeps } from './http-types.js';
import { uiView } from './http-views.js';
import type { RequestGuard } from './request-guard.js';

const WS_PING_MS = 30_000;
/** 停机关闭 attach 长连接用的关闭码：attach 端据此知道是 Daemon 停了，继续后台重连、不打扰原生 CLI。 */
export const WS_CLOSE_DAEMON_STOPPING = 1001;

type UpgradeSocket = Parameters<WebSocketServer['handleUpgrade']>[1];

export interface WsHub {
  /** 当前连着的浏览器状态页数（spawn 自动弹窗判断用）。 */
  uiClientCount(): number;
  /** 向所有已连接的独立面板广播一条控制或脱敏消息（如 { kind: 'open_setup' }）。 */
  broadcastUi(payload: Record<string, unknown>): void;
  /** 挂到 http.Server 的 'upgrade' 事件上。 */
  onUpgrade(req: http.IncomingMessage, socket: UpgradeSocket, head: Buffer): void;
  closeWebSockets(): void;
}

export function createWsHub(deps: Pick<HttpServerDeps, 'guard' | 'log' | 'tm'>, requests: RequestGuard): WsHub {
  const { tm, guard } = deps;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const uiClients = new Set<WebSocket>();
  const attachWsMap = new Map<string, WebSocket>(); // connId -> WebSocket（核心层只认 connId）
  let stopping = false;

  const broadcastUi = (payload: Record<string, unknown>): void => {
    if (uiClients.size === 0) return;
    const text = JSON.stringify(payload);
    for (const ws of uiClients) if (ws.readyState === ws.OPEN) ws.send(text);
  };

  tm.setUiBroadcast((msg) => {
    if (uiClients.size === 0) return;
    broadcastUi(uiView(msg));
  });
  tm.setDisconnectAttachConn((connId) => attachWsMap.get(connId)?.close(4000, 'disconnected by daemon'));

  // 心跳：清理半开的 WebSocket（浏览器睡眠、网线拔掉之类），避免泄漏
  const alive = new WeakMap<WebSocket, boolean>();
  const pinger = setInterval(() => {
    for (const ws of [...uiClients, ...attachWsMap.values()]) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, WS_PING_MS);
  pinger.unref();
  const track = (ws: WebSocket): void => {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
  };

  async function handleUpgrade(req: http.IncomingMessage, socket: UpgradeSocket, head: Buffer): Promise<void> {
    const denied = await requests.rejectChild(req);
    if (denied) return rejectUpgrade(socket, denied.status, denied.status === 403 ? 'Forbidden' : 'Service Unavailable');
    const host = req.headers.host;
    if (!guard.validateHostHeader(host)) return rejectUpgrade(socket, 403, 'Forbidden');
    const pathname = new URL(req.url ?? '/', `http://${host}`).pathname;
    if (stopping) return rejectUpgrade(socket, 503, 'Service Unavailable');

    if (pathname === '/ws/ui') {
      // 浏览器通道：Host + 强检 Origin（防跨站 WebSocket 劫持）
      if (!guard.verifyBrowserRequest(host, req.headers.origin, true)) return rejectUpgrade(socket, 403, 'Forbidden');
      wss.handleUpgrade(req, socket, head, (ws) => {
        uiClients.add(ws);
        track(ws);
        ws.on('close', () => uiClients.delete(ws));
        ws.on('error', () => ws.terminate());
        ws.on('message', () => undefined); // 浏览器只收不发
      });
      return;
    }

    const m = /^\/ws\/attach\/(\d+)$/.exec(pathname);
    if (m) {
      if (!guard.verifyBearerRequest(host, req.headers.authorization)) return rejectUpgrade(socket, 401, 'Unauthorized');
      const taskId = m[1]!;
      if (!(await tm.canAcceptAttach(taskId).catch(() => false))) return rejectUpgrade(socket, 409, 'Conflict');
      wss.handleUpgrade(req, socket, head, (ws) => {
        const connId = randomUUID();
        track(ws);
        ws.on('error', () => ws.terminate());
        tm.onAttachConnected(taskId, connId).then(
          () => {
            // 竞态：等待落盘的几毫秒里客户端已断开，此后 'close' 不会再触发——就地补一次断开处理，防 attachConnId 泄漏
            if (ws.readyState !== ws.OPEN) {
              if (!stopping) void tm.onAttachDisconnected(taskId, connId).catch((e: Error) => deps.log(`attach 断开处理出错：${e.message}`));
              return;
            }
            attachWsMap.set(connId, ws);
            ws.on('close', () => {
              attachWsMap.delete(connId);
              if (!stopping) void tm.onAttachDisconnected(taskId, connId).catch((e: Error) => deps.log(`attach 断开处理出错：${e.message}`));
            });
            // 确认帧：attach 端收到后才允许启动原生 CLI（防双开同写会话）
            ws.send(JSON.stringify({ type: 'accepted', task_id: taskId }));
          },
          (e: Error) => ws.close(4409, truncateReason(e.message)),
        );
      });
      return;
    }
    rejectUpgrade(socket, 404, 'Not Found');
  }

  return {
    uiClientCount: () => uiClients.size,
    broadcastUi,
    onUpgrade(req, socket, head) {
      socket.on('error', () => socket.destroy()); // 升级前的异步校验期间对端复位，不能让异常冒泡
      void handleUpgrade(req, socket, head).catch((err: Error) => {
        deps.log(`WebSocket 升级异常：${err.stack ?? err.message}`);
        rejectUpgrade(socket, 500, 'Internal Server Error');
      });
    },
    closeWebSockets() {
      stopping = true; // 停机期间 attach 断开不改任务状态：原生终端仍在，下次启动进入重连窗口
      clearInterval(pinger);
      for (const ws of uiClients) ws.close(WS_CLOSE_DAEMON_STOPPING, 'daemon stopping');
      for (const ws of attachWsMap.values()) ws.close(WS_CLOSE_DAEMON_STOPPING, 'daemon stopping');
    },
  };
}

/** 拒绝 WebSocket 升级：用 end() 把状态行完整送达客户端再关（write + destroy 会在客户端读到之前就重置连接）。 */
function rejectUpgrade(socket: { end(s: string): unknown }, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** WebSocket 关闭原因最长 123 字节（UTF-8）。 */
function truncateReason(reason: string): string {
  let r = reason;
  while (Buffer.byteLength(r) > 120) r = r.slice(0, -1);
  return r;
}
