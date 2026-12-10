// 蓝图 #21e · Layer 5：面板小窗的存活追踪与自动 / 手动打开节流（只管“该不该弹窗”，不碰任务状态）。
// 允许导入：./http-types.js。
//
// - 按宿主记面板最近一次刷新（'' = 不分宿主的总面板）：判断某宿主的面板小窗 / 侧栏是否还开着。
// - pendingSelect：主控 open_panel / 聊天卡片点击要某宿主面板选中的任务，该宿主面板下一次快照带出后即清空（由 panel-actions 消费）。
// - 开窗只经注入的 openUiUrl；测试不传或传假函数，绝不弹窗。

import { statusUrl, type HttpServerDeps } from './http-types.js';

/** 新面板（轮询、不连 WS）最近这么久内调用过 /api/panel/call，就算“开着”，spawn 不再自动弹页。 */
const PANEL_ALIVE_MS = 20_000;
/** 手动开面板小窗的最小间隔（防连点、防外部页面刷窗）。 */
const MANUAL_OPEN_INTERVAL_MS = 3_000;
/** spawn 时自动打开状态页的最小间隔：防主控连着两次 spawn 弹出两个标签页。 */
const AUTO_OPEN_UI_INTERVAL_MS = 10_000;

export interface PanelWindows {
  /** 宿主名归一：trim + 小写，非字符串 = ''（不分宿主）。 */
  hostKey(h: unknown): string;
  /** 面板按宿主刷新了快照（含 GET / 与 /panel 页面加载）。 */
  markPanelSeen(h: unknown): void;
  /** 面板调用了别的 /api/panel/call 动作：只刷新“全局最近有面板活动”时间。 */
  touchPanelActivity(): void;
  /** 宿主 → 下一次快照要选中的任务 id。 */
  pendingSelect: Map<string, string>;
  /**
   * 打开面板小窗：该宿主的面板还开着（20 秒内刷新过）就不再开新的，只让它选中任务；
   * 否则开小窗（3 秒内只开一次，防连点 / 外部页面刷窗）。
   */
  openPanelWindow(task: string | null, host: string | undefined): 'reused' | 'opened' | 'throttled' | 'unavailable';
  /**
   * spawn 成功后：开关打开（默认关）、当前没有浏览器连着状态页、距上次自动弹窗超过 10 秒，就打开状态页。
   * 失败只记日志，绝不影响调用方。
   */
  maybeAutoOpenUi(): void;
}

export function createPanelWindows(
  deps: Pick<HttpServerDeps, 'port' | 'config' | 'log' | 'openUiUrl'>,
  uiClientCount: () => number,
): PanelWindows {
  const { config } = deps;
  let lastAutoOpenAt = -Infinity;
  let lastPanelSeenAt = -Infinity;
  const panelSeenByHost = new Map<string, number>();
  const pendingSelect = new Map<string, string>();
  let lastManualOpenAt = -Infinity;
  const hostKey = (h: unknown): string => (typeof h === 'string' ? h.trim().toLowerCase() : '');

  return {
    hostKey,
    pendingSelect,
    markPanelSeen(h) {
      lastPanelSeenAt = Date.now();
      panelSeenByHost.set(hostKey(h), lastPanelSeenAt);
    },
    touchPanelActivity() {
      lastPanelSeenAt = Date.now();
    },

    openPanelWindow(task, host) {
      const key = hostKey(host);
      // 不分宿主的总面板（托盘 / agenthub ui 打开的）也算：开着就让它选中，不再开新窗
      const keys = key ? [key, ''] : [''];
      if (task) for (const k of keys) pendingSelect.set(k, task);
      const now = Date.now();
      if (keys.some((k) => now - (panelSeenByHost.get(k) ?? -Infinity) < PANEL_ALIVE_MS)) return 'reused';
      if (!deps.openUiUrl) return 'unavailable';
      if (now - lastManualOpenAt < MANUAL_OPEN_INTERVAL_MS) return 'throttled';
      lastManualOpenAt = now;
      const q = new URLSearchParams();
      if (key) q.set('host', key);
      if (task) q.set('task', task);
      const qs = q.toString();
      deps.openUiUrl(statusUrl(deps.port) + (qs ? `?${qs}` : ''));
      return 'opened';
    },

    maybeAutoOpenUi() {
      const now = Date.now();
      if (!deps.openUiUrl || !config.get().autoOpenUiOnSpawn || uiClientCount() > 0 || now - lastPanelSeenAt < PANEL_ALIVE_MS) return;
      if (now - lastAutoOpenAt < AUTO_OPEN_UI_INTERVAL_MS) return;
      lastAutoOpenAt = now;
      try {
        deps.openUiUrl(statusUrl(deps.port));
      } catch (err) {
        deps.log(`自动打开状态页失败（不影响使用）：${(err as Error).message}`);
      }
    },
  };
}
