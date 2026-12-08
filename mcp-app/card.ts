// 聊天里的内联卡：零依赖 SEP-1865 JSON-RPC 客户端（< 15 KB），交代派给谁、用什么模型、干什么；点击通知侧边栏定位该任务。

import { applyThemeContext, brandIcon, dot, el, icon, modelInfo, taskName, type HostThemeContext } from './common.js';

interface CardData {
  task_id?: string;
  name?: string;
  harness?: string;
  model?: string | null;
  effort?: string | null;
  fast?: boolean;
  resolved_model?: string | null;
  display_model?: string | null;
  resolved_effort?: string | null;
  resolved_fast?: boolean | null;
  state?: string;
  prompt_preview?: string;
}

interface ToolInputParams {
  arguments?: Record<string, unknown>;
}

interface ToolResultParams {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

// ───────────── 极简零依赖 SEP-1865 postMessage JSON-RPC 客户端 ─────────────

const PROTOCOL_VERSION = '2026-01-26';

interface MiniClient {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
}

function createMiniClient(handlers: {
  onToolInput: (params: ToolInputParams) => void;
  onToolResult: (params: ToolResultParams) => void;
}): MiniClient {
  let nextId = 1;
  let initialized = false;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const post = (msg: Record<string, unknown>): void => {
    window.parent?.postMessage(msg, '*');
  };

  const request = (method: string, params: Record<string, unknown>): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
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

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window.parent || !event.data || typeof event.data !== 'object') return;
    const msg = event.data as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
    if (msg.id !== undefined && !msg.method) {
      const slot = pending.get(msg.id);
      if (!slot) return;
      pending.delete(msg.id);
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
    if (msg.method === 'ui/notifications/tool-input') handlers.onToolInput((msg.params ?? {}) as ToolInputParams);
    else if (msg.method === 'ui/notifications/tool-result') handlers.onToolResult((msg.params ?? {}) as ToolResultParams);
    else if (msg.method === 'ui/notifications/host-context-changed') applyThemeContext(msg.params as HostThemeContext);
  });

  void request('ui/initialize', {
    appInfo: { name: 'agenthub-card', version: '0.1.0' },
    appCapabilities: {},
    protocolVersion: PROTOCOL_VERSION,
  })
    .then((res) => {
      const init = res as { hostContext?: HostThemeContext } | undefined;
      applyThemeContext(init?.hostContext);
      notify('ui/notifications/initialized', {});
      initialized = true;
      startAutoResize();
    })
    .catch(() => undefined);

  return {
    callTool: async (name, args) => {
      if (!initialized) return undefined;
      return request('tools/call', { name, arguments: args });
    },
  };
}

// ───────────── 卡片视图与交互 ─────────────

const root = document.getElementById('root')!;
let data: CardData = {};
let error = '';
let feedback = '';
let feedbackTimer: number | undefined;

function selectInPanel(): void {
  if (error || !data.task_id) return;
  feedback = '已通知右侧面板切换 · 如未展开可点下方 ↗ 打开';
  render();
  window.clearTimeout(feedbackTimer);
  feedbackTimer = window.setTimeout(() => {
    feedback = '';
    render();
  }, 3600);
  void client.callTool('app_select_task', { task_id: data.task_id }).catch(() => undefined);
}

function render(): void {
  const clickable = !error && Boolean(data.task_id);
  const card = el('div', error ? 'card failed' : clickable ? 'card clickable' : 'card');
  if (clickable) {
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.title = '通知右侧 AgentHub 面板定位此子代理';
    card.onclick = selectInPanel;
    card.onkeydown = (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      selectInPanel();
    };
  }

  const mark = el('div', 'card-mark');
  const markGlyph = error ? icon('alert') : data.harness ? brandIcon(data.harness) : icon('spark');
  mark.append(markGlyph, dot(error ? 'failed' : data.task_id ? (data.state ?? 'starting') : 'starting'));

  const body = el('div', 'card-body');
  const line = el('div', 'card-line');
  line.append(el('strong', 'card-name ellipsis', data.name?.trim() ? taskName(data) : '子代理'));
  if (data.harness) {
    const info = modelInfo({ ...data, harness: data.harness });
    line.append(el('span', 'card-model ellipsis', info.model));
    if (info.effort) line.append(el('span', 'tag', info.effort));
    if (info.fast) line.append(el('span', 'tag fast', 'Fast'));
  }
  const status = el('span', 'card-status', error ? '派发失败' : data.task_id ? '已派发' : '派发中…');
  line.append(status);
  const subText = error || feedback || data.prompt_preview?.replace(/\s+/g, ' ') || '';
  const subCls = error ? 'card-sub error ellipsis' : feedback ? 'card-sub feedback ellipsis' : 'card-sub ellipsis';
  body.append(line, el('div', subCls, subText));

  card.append(mark, body);
  if (!error) {
    const hint = el('div', 'card-hint');
    hint.append(el('span', '', clickable ? '点击定位到右侧面板' : '右侧 AgentHub 面板查看'));
    card.append(hint);
  }
  root.replaceChildren(card);
}

const client = createMiniClient({
  onToolInput(params) {
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
    data = {
      ...data,
      harness: str(args.harness) ?? '',
      name: str(args.name) ?? '',
      model: str(args.model),
      effort: str(args.effort),
      fast: args.fast === true,
      prompt_preview: (str(args.prompt) ?? '').slice(0, 160),
    };
    render();
  },
  onToolResult(result) {
    if (result.isError) {
      const first = result.content?.[0];
      error = first?.type === 'text' && first.text ? first.text.slice(0, 160) : '没有拿到结果';
    } else if (result.structuredContent) {
      const next = result.structuredContent as CardData;
      data = { ...data, ...next, model: next.model ?? data.model ?? null, effort: next.effort ?? data.effort ?? null };
    }
    render();
  },
});

render();
