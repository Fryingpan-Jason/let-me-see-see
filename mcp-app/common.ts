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
  owner_label?: string | null;
  conversation_id?: string | null;
  conversation_title?: string | null;
  owner_group?: string;
  model: string | null;
  effort: string | null;
  fast?: boolean;
  read_only?: boolean;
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
  available?: boolean;
  unavailable_reason?: string | null;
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
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number }>();

  const post = (msg: Record<string, unknown>): void => {
    window.parent?.postMessage(msg, '*');
  };

  const request = <T = unknown>(method: string, params: Record<string, unknown>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const polling = method === 'ui/initialize' || params.name === 'app_snapshot';
      const timer = window.setTimeout(() => {
        pending.delete(id);
        reject(new Error('宿主未响应 ' + (params.name ?? method) + (polling ? '' : '，请先核实操作结果')));
      }, polling ? 15_000 : 90_000);
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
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
      const id = typeof msg.id === 'string' && /^[1-9]\d*$/.test(msg.id) ? Number(msg.id) : msg.id;
      if (typeof id !== 'number') return;
      const slot = pending.get(id);
      if (!slot) return;
      window.clearTimeout(slot.timer);
      pending.delete(id);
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

// 彩色品牌图标在 assets/brand-icons/svg/，品牌与宿主元数据构建时由 scripts/build-mcp-app.mjs 从 dist/shared/harnesses.js 注入。
// 用 <img> 而不是内联 SVG：图标内部的渐变 / 滤镜 id 不会在页面里重名打架。
declare const BRAND_SVG: Record<string, string>;
declare const HARNESS_DISPLAY_NAMES: Record<string, string>;
declare const HARNESS_BRANDS: Record<string, string>;
declare const MASTER_HOSTS: Array<{ key: string; host: string; label: string; brand: string }>;
declare const APP_ICON_URI: string;

export function appIcon(className = ''): HTMLImageElement {
  const img = document.createElement('img');
  img.src = APP_ICON_URI;
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  img.className = `app-icon ${className}`.trim();
  return img;
}

export function brandKey(harness: string): string {
  const h = harness.trim().toLowerCase();
  const mapped = Object.hasOwn(HARNESS_BRANDS, h) ? HARNESS_BRANDS[h] : undefined;
  const key = mapped ?? h;
  return key && Object.hasOwn(BRAND_SVG, key) ? key : 'other';
}

export function brandIcon(harness: string, className = ''): HTMLImageElement | SVGSVGElement {
  const key = brandKey(harness);
  if (key === 'other') return icon('spark', `brand-icon ${className}`.trim());
  const img = document.createElement('img');
  img.src = BRAND_SVG[key]!;
  img.alt = '';
  img.className = `brand-icon ${key} ${className}`.trim();
  return img;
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

export const harnessName = (h: string): string => {
  const key = h.trim().toLowerCase();
  return (Object.hasOwn(HARNESS_DISPLAY_NAMES, key) ? HARNESS_DISPLAY_NAMES[key] : undefined) ?? h;
};

export function modelInfo(t: Partial<TaskView> & { harness: string }): { model: string; effort: string | null; fast: boolean; pending: boolean } {
  const display = t.display_model || t.resolved_model;
  if (display) return { model: display, effort: t.resolved_effort ?? t.effort ?? null, fast: t.resolved_fast === true, pending: false };
  return { model: t.model || harnessName(t.harness), effort: t.effort ?? null, fast: t.fast === true, pending: true };
}

export const taskName = (t: { name?: string | null }): string => t.name?.trim() || '未命名会话';
