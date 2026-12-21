// Layer 5：MCP 侧的 Daemon 本地 HTTP 客户端——runtime.json 寻址、带主令牌调用、查询串、面板地址与毫秒级模型目录读取。
// 允许导入：../shared/types.js（仅类型）、../shared/harnesses.js、../infra/runtime-file.js、../infra/model-cache-file.js、../infra/config-file.js、../infra/security.js。
//
// - 每次调用现读 runtime.json，Daemon 重启换了端口 / 令牌也能自动跟上。
// - 没有 runtime.json 或连接被拒一律抛 DaemonNotRunning（由 tool-util 转成“「让我看看」未运行”提示）；绝不暗中拉起 Daemon。
// - 主控取消（MCP notifications/cancelled）与超时任一触发即断开本地 HTTP，Daemon 随即注销等待者。

import type { ModelCatalogSnapshot } from '../shared/types.js';
import { HARNESS_IDS, isHarnessId, type HarnessId } from '../shared/harnesses.js';
import { readRuntimeInfo } from '../infra/runtime-file.js';
import { modelCacheToSnapshot, readModelCache } from '../infra/model-cache-file.js';
import { readEnabledHarnesses } from '../infra/config-file.js';
import { ownerGroupOf } from '../infra/security.js';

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
    if ((err as Error).name === 'TimeoutError') throw new Error('等待「让我看看」响应超时');
    if (cancel?.aborted) throw new Error('调用已被主控取消');
    throw new DaemonNotRunning(); // 连接被拒：runtime.json 残留但 Daemon 已不在
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : `「让我看看」返回 HTTP ${res.status}`);
  return json;
}

export function query(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** 面板页面本身的地址（给有内置浏览器的主控直接打开）；Daemon 没在跑返回 null。 */
export async function panelPageUrl(host: string, taskId: string | null, ownerToken?: string): Promise<string | null> {
  const rt = await readRuntimeInfo().catch(() => null);
  if (!rt) return null;
  const q = new URLSearchParams();
  if (host) q.set('host', host);
  // 仅把公开的分组摘要交给浏览器，绝不把归属令牌或宿主线程号放进地址。
  if (ownerToken) q.set('group', ownerGroupOf(ownerToken));
  if (taskId) q.set('task', taskId);
  const qs = q.toString();
  return `http://127.0.0.1:${rt.port}/${qs ? `?${qs}` : ''}`;
}

/** Daemon 的本机地址前缀（端口取自 runtime.json）；Daemon 没在跑返回 null。 */
export async function daemonOrigin(): Promise<string | null> {
  const rt = await readRuntimeInfo().catch(() => null);
  return rt ? `http://127.0.0.1:${rt.port}` : null;
}

/**
 * 毫秒级读取各已启用子代理当前可见模型快照：优先问运行中的 Daemon（GET /api/models），
 * Daemon 未运行或超时则退回读本地 models-cache.json；两者都没有返回 undefined（由内建清单兜底）。
 */
export async function loadModelCatalog(timeoutMs = 250): Promise<Partial<ModelCatalogSnapshot> | undefined> {
  try {
    const res = (await callDaemon('GET', '/api/models', undefined, timeoutMs)) as { models?: Partial<ModelCatalogSnapshot> };
    if (res && typeof res.models === 'object' && res.models !== null) return res.models;
  } catch {
    // Daemon 没开或响应超时：退回毫秒级直读本地缓存文件
  }
  try {
    const cached = modelCacheToSnapshot(await readModelCache());
    if (Object.keys(cached).length > 0) return cached;
  } catch {
    // 读缓存失败也绝不挡 MCP 启动
  }
  return undefined;
}

/**
 * 毫秒级读取 spawn 描述所需的模型快照与已启用子代理列表：
 * 优先问运行中的 Daemon（GET /api/models）；离线或超时退回直读本地 models-cache.json 与 config.json。
 */
export async function loadSpawnCatalogState(
  timeoutMs = 250,
): Promise<{ catalog?: Partial<ModelCatalogSnapshot>; enabled: HarnessId[] }> {
  try {
    const res = (await callDaemon('GET', '/api/models', undefined, timeoutMs)) as {
      models?: Partial<ModelCatalogSnapshot>;
      enabled_harnesses?: unknown;
    };
    const catalog = res && typeof res.models === 'object' && res.models !== null ? res.models : undefined;
    const enabled = Array.isArray(res?.enabled_harnesses)
      ? [...new Set(res.enabled_harnesses.filter(isHarnessId))]
      : (await readEnabledHarnesses().catch(() => ({ enabled: [...HARNESS_IDS], explicit: false }))).enabled;
    return { ...(catalog ? { catalog } : {}), enabled };
  } catch {
    // Daemon 没开或响应超时：退回毫秒级直读本地缓存与配置
  }
  const [cached, cfg] = await Promise.all([
    readModelCache()
      .then((c) => {
        const snap = modelCacheToSnapshot(c);
        return Object.keys(snap).length > 0 ? snap : undefined;
      })
      .catch(() => undefined),
    readEnabledHarnesses().catch(() => ({ enabled: [...HARNESS_IDS], explicit: false })),
  ]);
  return { ...(cached ? { catalog: cached } : {}), enabled: cfg.enabled };
}
