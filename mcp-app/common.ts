// MCP Apps 前端公共部分：零依赖 SEP-1865 JSON-RPC 桥、DOM 小工具、内联 SVG 图标与品牌图标、状态与模型文案、宿主主题适配。
// 零外部依赖；只用 createElement / createElementNS + textContent 建界面；构建时与页面脚本拼进单文件 HTML（scripts/build-mcp-app.mjs）。

export interface TaskView {
  task_id: string;
  display_id?: string;
  name: string;
  harness: string;
  cwd: string;
  session_id: string | null;
  master_host?: string | null;
  conversation_id?: string | null;
  conversation_title?: string | null;
  owner_group?: string;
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

export interface HostThemeContext {
  theme?: string;
  displayMode?: string;
  styles?: { variables?: Record<string, string | undefined> };
  [key: string]: unknown;
}

export interface HostCapabilities {
  message?: Record<string, unknown>;
  updateModelContext?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ContentBlock {
  type: 'text';
  text: string;
}

export interface ToolInputParams {
  arguments?: Record<string, unknown>;
}

export interface ToolResultParams {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

export interface McpAppBridgeOptions {
  name: string;
  version: string;
  autoResize?: boolean;
  /** 页面支持的显示方式；宿主只会切到声明过的。 */
  displayModes?: string[];
}

export interface McpAppBridge {
  ontoolinput?: (params: ToolInputParams) => void;
  ontoolresult?: (params: ToolResultParams) => void;
  onhostcontextchanged?: (context: HostThemeContext | undefined) => void;
  connect(): Promise<void>;
  callServerTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<ToolResultParams>;
  sendMessage(params: { role: 'user'; content: ContentBlock[] }): Promise<{ isError?: boolean }>;
  /** SEP-1865 ui/open-link：请宿主在外部打开链接（宿主可拒绝）。 */
  openLink(url: string): Promise<{ isError?: boolean }>;
  updateModelContext(params: { content?: ContentBlock[]; structuredContent?: Record<string, unknown> }): Promise<unknown>;
  sendSizeChanged(params: { width?: number; height?: number }): void;
  getHostCapabilities(): HostCapabilities | undefined;
  getHostContext(): HostThemeContext | undefined;
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** 将宿主传来的明暗主题与 CSS 变量应用到文档根节点（card 与 panel 共用）。 */
export function applyThemeContext(context: HostThemeContext | undefined): void {
  if (!context) return;
  const root = document.documentElement;
  if (context.theme === 'dark' || context.theme === 'light') {
    root.setAttribute('data-theme', context.theme);
    root.style.colorScheme = context.theme;
  }
  const vars = context.styles?.variables;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      if (typeof v === 'string') root.style.setProperty(k, v);
    }
  }
}

// ───────────── 零依赖 SEP-1865 JSON-RPC 2.0 通信桥（card 与 panel 共用） ─────────────

const SEP_1865_PROTOCOL_VERSION = '2026-01-26';

export function createMcpAppBridge(opts: McpAppBridgeOptions): McpAppBridge {
  let nextId = 1;
  let initialized = false;
  let hostCapabilities: HostCapabilities | undefined;
  let hostContext: HostThemeContext | undefined;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const post = (msg: Record<string, unknown>): void => {
    window.parent?.postMessage(msg, '*');
  };

  const request = <T = unknown>(method: string, params: Record<string, unknown>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      post({ jsonrpc: '2.0', id, method, params });
    });

  const notify = (method: string, params: Record<string, unknown> = {}): void => {
    post({ jsonrpc: '2.0', method, params });
  };

  const startAutoResize = (): void => {
    let scheduled = false;
    let lastW = 0;
    let lastH = 0;
    const report = (): void => {
      if (scheduled) return;
      scheduled = true;
      window.requestAnimationFrame(() => {
        scheduled = false;
        const rootEl = document.documentElement;
        const prev = rootEl.style.height;
        rootEl.style.height = 'max-content';
        const h = Math.ceil(rootEl.getBoundingClientRect().height);
        rootEl.style.height = prev;
        const w = Math.ceil(window.innerWidth);
        if (w !== lastW || h !== lastH) {
          lastW = w;
          lastH = h;
          notify('ui/notifications/size-changed', { width: w, height: h });
        }
      });
    };
    report();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(report);
      ro.observe(document.documentElement);
      ro.observe(document.body);
    }
  };

  const bridge: McpAppBridge = {
    async connect(): Promise<void> {
      const res = (await request('ui/initialize', {
        appInfo: { name: opts.name, version: opts.version },
        appCapabilities: opts.displayModes ? { availableDisplayModes: opts.displayModes } : {},
        protocolVersion: SEP_1865_PROTOCOL_VERSION,
      })) as { hostCapabilities?: HostCapabilities; hostContext?: HostThemeContext } | undefined;
      hostCapabilities = res?.hostCapabilities;
      hostContext = res?.hostContext;
      applyThemeContext(hostContext);
      notify('ui/notifications/initialized', {});
      initialized = true;
      if (opts.autoResize) startAutoResize();
      bridge.onhostcontextchanged?.(hostContext);
    },
    callServerTool: async (params) => {
      if (!initialized) throw new Error('界面尚未完成初始化');
      return request<ToolResultParams>('tools/call', { name: params.name, arguments: params.arguments ?? {} });
    },
    sendMessage: async (params) => {
      if (!initialized) throw new Error('界面尚未完成初始化');
      return request<{ isError?: boolean }>('ui/message', params as unknown as Record<string, unknown>);
    },
    openLink: async (url) => {
      if (!initialized) throw new Error('界面尚未完成初始化');
      return request<{ isError?: boolean }>('ui/open-link', { url });
    },
    updateModelContext: async (params) => {
      if (!initialized) throw new Error('界面尚未完成初始化');
      return request('ui/update-model-context', params as unknown as Record<string, unknown>);
    },
    sendSizeChanged: (params) => notify('ui/notifications/size-changed', params as Record<string, unknown>),
    getHostCapabilities: () => hostCapabilities,
    getHostContext: () => hostContext,
  };

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window.parent || !event.data || typeof event.data !== 'object') return;
    const msg = event.data as { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
    if (msg.id !== undefined && !msg.method) {
      const slot = typeof msg.id === 'number' ? pending.get(msg.id) : undefined;
      if (!slot) return;
      pending.delete(msg.id as number);
      if (msg.error) slot.reject(new Error(msg.error.message || 'RPC error'));
      else slot.resolve(msg.result);
      return;
    }
    if (!msg.method) return;
    if (msg.id !== undefined) {
      if (msg.method === 'ping' || msg.method === 'ui/resource-teardown') {
        post({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
      return;
    }
    if (msg.method === 'ui/notifications/tool-input') {
      bridge.ontoolinput?.((msg.params ?? {}) as ToolInputParams);
    } else if (msg.method === 'ui/notifications/tool-result') {
      bridge.ontoolresult?.((msg.params ?? {}) as ToolResultParams);
    } else if (msg.method === 'ui/notifications/host-context-changed') {
      const patch = (msg.params ?? {}) as HostThemeContext;
      const nextStyles = patch.styles
        ? {
            ...hostContext?.styles,
            ...patch.styles,
            variables: { ...hostContext?.styles?.variables, ...patch.styles.variables },
          }
        : hostContext?.styles;
      hostContext = { ...hostContext, ...patch, ...(nextStyles ? { styles: nextStyles } : {}) };
      applyThemeContext(patch);
      bridge.onhostcontextchanged?.(hostContext);
    }
  });

  return bridge;
}

// ───────────── 图标（24×24 线性，currentColor 描边） ─────────────

export const SVG_NS = 'http://www.w3.org/2000/svg';
export const ICONS: Record<string, string[]> = {
  alert: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
  spark: ['M12 3.5l1.9 5.6 5.6 1.9-5.6 1.9L12 18.5l-1.9-5.6L4.5 11l5.6-1.9z'],
  external: ['M14 5h5v5', 'M19 5l-8 8', 'M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4'],
};

export function icon(name: string, className = ''): SVGSVGElement {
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

// ───────────── 品牌图标（纯内联 SVG：Claude / OpenAI Codex / Gemini Antigravity / DeepSeek Harness） ─────────────

const CLAUDE_RAYS =
  'M12 12L20.9 14.9M12 12L16.7 18.5M12 12L12 21.4M12 12L7.3 18.5M12 12L3.1 14.9M12 12L3.1 9.1M12 12L7.3 5.5M12 12L12 2.6M12 12L16.7 5.5M12 12L20.9 9.1';

const OPENAI_KNOT =
  'M22.28 9.82a5.98 5.98 0 0 0-.52-4.91 6.05 6.05 0 0 0-6.51-2.9A6.07 6.07 0 0 0 4.98 4.18a5.98 5.98 0 0 0-4 2.9 6.05 6.05 0 0 0 .74 7.1 5.98 5.98 0 0 0 .51 4.91 6.05 6.05 0 0 0 6.51 2.9 5.98 5.98 0 0 0 4.5 2.01 6.06 6.06 0 0 0 5.77-4.2 5.99 5.99 0 0 0 4-2.9 6.06 6.06 0 0 0-.73-7.08zm-9.02 12.61a4.48 4.48 0 0 1-2.88-1.04l.14-.08 4.78-2.76a.79.79 0 0 0 .39-.68v-6.74l2.02 1.17a.07.07 0 0 1 .04.05v5.58a4.5 4.5 0 0 1-4.49 4.5zm-9.66-4.13a4.47 4.47 0 0 1-.53-3.01l.14.09 4.78 2.75a.77.77 0 0 0 .78 0l5.84-3.37v2.33a.08.08 0 0 1-.03.06l-4.84 2.79a4.5 4.5 0 0 1-6.14-1.64zM2.34 7.9a4.49 4.49 0 0 1 2.37-1.97V11.6a.77.77 0 0 0 .39.68l5.81 3.35-2.02 1.17a.08.08 0 0 1-.07 0l-4.83-2.79A4.5 4.5 0 0 1 2.34 7.9zm16.6 3.86-5.84-3.37 2.02-1.16a.08.08 0 0 1 .07 0l4.83 2.79a4.49 4.49 0 0 1-.68 8.1v-5.68a.79.79 0 0 0-.4-.68zm2.01-3.02-.14-.09-4.77-2.78a.78.78 0 0 0-.79 0L9.41 9.23V6.9a.07.07 0 0 1 .03-.06l4.83-2.79a4.5 4.5 0 0 1 6.68 4.66zM8.31 12.86l-2.02-1.16a.08.08 0 0 1-.04-.06V6.07a4.5 4.5 0 0 1 7.38-3.45l-.14.08L8.7 5.46a.79.79 0 0 0-.39.68zm1.1-2.36 2.6-1.5 2.6 1.5v3l-2.6 1.5-2.6-1.5z';

/** 简笔鲸鱼（身体 + 镂空眼睛，evenodd）。 */
const DSH_WHALE =
  'M2.5 12.5C2.5 8.6 6.2 6 10.8 6c3.6 0 6.2 1.5 7.3 3.7.6-1.2 1.8-2.1 3.4-2.4-.6 1.3-.8 2.6-.5 3.8.4 1.4.2 2.7-.5 3.9C19 17.6 15.6 19.5 11 19.5c-5.1 0-8.5-3-8.5-7zM7.2 11.2a1.1 1.1 0 1 0 2.2 0a1.1 1.1 0 1 0-2.2 0z';

const GEMINI_STAR = 'M12 2C12.3 7.6 16.4 11.7 22 12C16.4 12.3 12.3 16.4 12 22C11.7 16.4 7.6 12.3 2 12C7.6 11.7 11.7 7.6 12 2Z';

export function brandKey(harness: string): 'claude' | 'codex' | 'agy' | 'dsh' | 'other' {
  const h = harness.trim().toLowerCase();
  if (h === 'claude') return 'claude';
  if (h === 'codex') return 'codex';
  if (h === 'agy' || h === 'antigravity') return 'agy';
  if (h === 'dsh' || h === 'deepseek') return 'dsh';
  return 'other';
}

export function brandIcon(harness: string, className = ''): SVGSVGElement {
  const key = brandKey(harness);
  if (key === 'other') return icon('spark', `brand-icon ${className}`.trim());
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `brand-icon ${key} ${className}`.trim());
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', key === 'claude' ? CLAUDE_RAYS : key === 'codex' ? OPENAI_KNOT : key === 'dsh' ? DSH_WHALE : GEMINI_STAR);
  if (key === 'dsh') p.setAttribute('fill-rule', 'evenodd');
  svg.append(p);
  if (key === 'claude') {
    const core = document.createElementNS(SVG_NS, 'circle');
    core.setAttribute('cx', '12');
    core.setAttribute('cy', '12');
    core.setAttribute('r', '2.3');
    svg.append(core);
  }
  return svg;
}

// ───────────── 状态与模型文案 ─────────────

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

const HARNESS_NAME: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity', antigravity: 'Antigravity', dsh: 'DeepSeek Harness' };
export const harnessName = (h: string): string => HARNESS_NAME[h.toLowerCase()] ?? h;

export function modelInfo(t: Partial<TaskView> & { harness: string }): { model: string; effort: string | null; fast: boolean; pending: boolean } {
  const display = t.display_model || t.resolved_model;
  if (display) return { model: display, effort: t.resolved_effort ?? t.effort ?? null, fast: t.resolved_fast === true, pending: false };
  return { model: t.model || harnessName(t.harness), effort: t.effort ?? null, fast: t.fast === true, pending: true };
}

export const taskName = (t: { name?: string | null }): string => t.name?.trim() || '未命名会话';
