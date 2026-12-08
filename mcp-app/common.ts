// MCP Apps 前端公共部分：DOM 小工具、内联 SVG 图标、状态与模型文案、宿主主题适配。
// 只用 createElement / createElementNS + textContent 建界面；构建时与页面脚本拼进同一个单文件 HTML（scripts/build-mcp-app.mjs）。

import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps/app-with-deps';

export interface TaskView {
  task_id: string;
  display_id?: string;
  name: string;
  harness: string;
  cwd: string;
  session_id: string | null;
  master_host?: string | null;
  model: string | null;
  effort: string | null;
  fast?: boolean;
  resolved_model: string | null;
  display_model?: string | null;
  resolved_effort: string | null;
  resolved_fast: boolean | null;
  state: string;
  takeover_channel: string | null;
  interrupted_mid_turn?: boolean;
  unsynced_human_turns: number;
  archived: boolean;
  stalled_warning: boolean;
  last_error: string | null;
  possible_conflicts: string[];
  touched_files?: string[];
  initial_prompt_preview?: string;
  last_activity_at: string;
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// ───────────── 图标（24×24 线性，currentColor 描边） ─────────────

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS: Record<string, string[]> = {
  copy: ['M9 9h10v10H9z', 'M5 15V5h10'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  more: ['M12 5.5h.01', 'M12 12h.01', 'M12 18.5h.01'],
  chevron: ['M9.5 6l6 6-6 6'],
  down: ['M6 9.5l6 6 6-6'],
  send: ['M12 19V5', 'M6 11l6-6 6 6'],
  stop: ['M8 8h8v8H8z'],
  sync: ['M4 12a8 8 0 0 1 13.7-5.6L20 8.5', 'M20 4v4.5h-4.5', 'M20 12a8 8 0 0 1-13.7 5.6L4 15.5', 'M4 20v-4.5h4.5'],
  archive: ['M4 5h16v4H4z', 'M5.5 9v10h13V9', 'M10 13h4'],
  unarchive: ['M4 5h16v4H4z', 'M5.5 9v10h13V9', 'M12 17v-5', 'M9.5 14.5L12 12l2.5 2.5'],
  trash: ['M4.5 7h15', 'M10 7V4.5h4V7', 'M6.5 7l1 12.5h9l1-12.5', 'M10.5 11v5', 'M13.5 11v5'],
  file: ['M7 3.5h7l4 4v13H7z', 'M14 3.5v4h4'],
  folder: ['M3.5 6.5h6l2 2h9v10h-17z'],
  alert: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
  pause: ['M9 6v12', 'M15 6v12'],
  play: ['M8 5.5l11 6.5-11 6.5z'],
  retry: ['M4.5 12a7.5 7.5 0 1 0 2.2-5.3', 'M4.5 4.5v4h4'],
  spark: ['M12 3.5l1.9 5.6 5.6 1.9-5.6 1.9L12 18.5l-1.9-5.6L4.5 11l5.6-1.9z'],
  bolt: ['M13 3L5.5 13.5H12L11 21l7.5-10.5H12z'],
  lock: ['M6.5 11h11v9h-11z', 'M9 11V8a3 3 0 0 1 6 0v3'],
  eye: ['M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z', 'M12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z'],
  x: ['M6.5 6.5l11 11', 'M17.5 6.5l-11 11'],
  arrow: ['M5 12h13', 'M13 7l5 5-5 5'],
};

export function icon(name: keyof typeof ICONS | string, className = ''): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `icon ${className}`.trim());
  for (const d of ICONS[name] ?? []) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

// ───────────── 状态 ─────────────

/** 状态圆点的颜色类别。 */
export function tone(state: string, stalled = false): 'busy' | 'alert' | 'yours' | 'idle' | 'off' {
  if (stalled || state === 'failed' || state === 'quota_exhausted' || state === 'paused_round_limit') return 'alert';
  if (state === 'starting' || state === 'working' || state === 'handing_off') return 'busy';
  if (state === 'takeover' || state === 'takeover_done' || state === 'detached') return 'yours';
  if (state === 'cancelled' || state === 'aborted') return 'off';
  return 'idle';
}

export function dot(state: string, stalled = false): HTMLElement {
  const node = el('span', `dot ${tone(state, stalled)}`);
  node.setAttribute('aria-hidden', 'true');
  return node;
}

const STATE_TEXT: Record<string, string> = {
  starting: '启动中',
  working: '干活中',
  handing_off: '交接中',
  idle: '待命',
  takeover: '终端接手中',
  takeover_done: '你聊过',
  detached: '已转原生终端',
  paused_round_limit: '轮数用尽',
  quota_exhausted: '额度用尽',
  failed: '出错',
};
export const stateText = (state: string): string => STATE_TEXT[state] ?? state;

const HARNESS_NAME: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity', antigravity: 'Antigravity' };
export const harnessName = (h: string): string => HARNESS_NAME[h.toLowerCase()] ?? h;

/** 真实模型信息：优先官方人类可读显示名 display_model，其次 resolved_model；还没回报时用入参兜底并标“启动中”。 */
export function modelInfo(t: Partial<TaskView> & { harness: string }): { model: string; effort: string | null; fast: boolean; pending: boolean } {
  const display = t.display_model || t.resolved_model;
  if (display) return { model: display, effort: t.resolved_effort ?? t.effort ?? null, fast: t.resolved_fast === true, pending: false };
  return { model: t.model || harnessName(t.harness), effort: t.effort ?? null, fast: t.fast === true, pending: true };
}

export const taskName = (t: { name?: string | null }): string => t.name?.trim() || '未命名会话';

export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(s)) return '';
  if (s < 45) return '刚刚';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} 分钟前`;
  if (s < 86_400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 172_800) return '昨天';
  return `${Math.floor(s / 86_400)} 天前`;
}

/** 建 App 并跟随宿主明暗主题与配色变量（缺的变量由 styles.css 兜底）。调用方挂完回调后自己 connect。 */
export function createApp(name: string, autoResize: boolean, onContext: () => void = () => undefined): { app: App; connect: () => Promise<void> } {
  const app = new App({ name, version: '0.1.0' }, {}, { autoResize });
  const apply = (): void => {
    const context = app.getHostContext();
    if (context?.theme) applyDocumentTheme(context.theme);
    if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
    onContext();
  };
  app.onhostcontextchanged = apply;
  return {
    app,
    connect: async () => {
      await app.connect();
      apply();
    },
  };
}
