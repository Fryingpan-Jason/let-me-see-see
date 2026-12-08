// MCP Apps 前端公共部分：DOM 小工具、状态文案、宿主主题适配。
// 只用 createElement + textContent 建界面；构建时与页面脚本拼进同一个单文件 HTML（scripts/build-mcp-app.mjs）。

import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps/app-with-deps';

export interface TaskView {
  task_id: string;
  name: string;
  harness: string;
  model: string | null;
  effort: string | null;
  cwd: string;
  state: string;
  takeover_channel: string | null;
  stalled_warning: boolean;
  archived: boolean;
  last_error: string | null;
  possible_conflicts: string[];
  last_activity_at: string;
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function badge(task: { harness: string; model?: string | null; effort?: string | null }): HTMLElement {
  return el('span', 'badge', [task.harness, task.model, task.effort].filter(Boolean).join(' · '));
}

export function title(task: { task_id: string; name?: string | null }): string {
  return `#${task.task_id}${task.name ? ` ${task.name}` : ''}`;
}

/** 状态圆点的颜色类别。 */
export function tone(state: string, stalled = false): 'busy' | 'alert' | 'yours' | 'idle' {
  if (stalled || state === 'failed' || state === 'quota_exhausted' || state === 'paused_round_limit') return 'alert';
  if (state === 'starting' || state === 'working' || state === 'handing_off') return 'busy';
  if (state === 'takeover' || state === 'takeover_done' || state === 'detached') return 'yours';
  return 'idle';
}

export function dot(state: string, stalled = false): HTMLElement {
  return el('span', `dot ${tone(state, stalled)}`);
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
