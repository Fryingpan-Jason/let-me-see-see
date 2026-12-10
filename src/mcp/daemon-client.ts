// 蓝图 #23b · Layer 5：MCP 侧的 Daemon 本地 HTTP 客户端——runtime.json 寻址、带主令牌调用、查询串与面板地址。
// 允许导入：../infra/runtime-file.js。
//
// - 每次调用现读 runtime.json，Daemon 重启换了端口 / 令牌也能自动跟上。
// - 没有 runtime.json 或连接被拒一律抛 DaemonNotRunning（由 tool-util 转成“AgentHub 未运行”提示）；绝不暗中拉起 Daemon（decisions 第 35 行）。
// - 主控取消（MCP notifications/cancelled）与超时任一触发即断开本地 HTTP，Daemon 随即注销等待者。

import { readRuntimeInfo } from '../infra/runtime-file.js';

/** MCP 侧只给 HTTP 请求留出比 wait 服务端超时更长的余量。 */
export const FETCH_TIMEOUT_GRACE_MS = 15_000;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

export class DaemonNotRunning extends Error {}

/** 经 runtime.json 找到 Daemon，带主令牌调本地 HTTP。 */
export async function callDaemon(
  method: 'GET' | 'POST',
  pathAndQuery: string,
  body?: unknown,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  cancel?: AbortSignal,
): Promise<unknown> {
  const rt = await readRuntimeInfo();
  if (!rt) throw new DaemonNotRunning();
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${rt.port}${pathAndQuery}`, {
      method,
      headers: { Authorization: `Bearer ${rt.masterToken}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      // 主控取消（MCP notifications/cancelled）与超时任一触发即断开本地 HTTP，Daemon 随即注销等待者
      signal: cancel ? AbortSignal.any([cancel, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if ((err as Error).name === 'TimeoutError') throw new Error('等待 AgentHub 响应超时');
    if (cancel?.aborted) throw new Error('调用已被主控取消');
    throw new DaemonNotRunning(); // 连接被拒：runtime.json 残留但 Daemon 已不在
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : `AgentHub 返回 HTTP ${res.status}`);
  return json;
}

export function query(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** 面板页面本身的地址（给有内置浏览器的主控直接打开）；Daemon 没在跑返回 null。 */
export async function panelPageUrl(host: string, taskId: string | null): Promise<string | null> {
  const rt = await readRuntimeInfo().catch(() => null);
  if (!rt) return null;
  const q = new URLSearchParams();
  if (host) q.set('host', host);
  if (taskId) q.set('task', taskId);
  const qs = q.toString();
  return `http://127.0.0.1:${rt.port}/${qs ? `?${qs}` : ''}`;
}

/** Daemon 的本机地址前缀（端口取自 runtime.json）；Daemon 没在跑返回 null。 */
export async function daemonOrigin(): Promise<string | null> {
  const rt = await readRuntimeInfo().catch(() => null);
  return rt ? `http://127.0.0.1:${rt.port}` : null;
}
