// 面板后台通道：传输层（MCP Apps 桥 / Daemon 直连二选一）、严格串行的 call、快照应用与轮询、act 防连击。
// 与 list / render 互相引用（select、closeMenu、render）：全是函数声明，拼接后同一作用域内可互相调用，不依赖顺序。

import { createMcpAppBridge } from '../common.js';
import { ACTIVE, DIRECT, POLL_ACTIVE_MS, POLL_HIDDEN_MS, POLL_IDLE_MS, S, convOpenState, defaultSelection, sidecarToken, type Detail, type Snapshot } from './state.js';
import { closeMenu, select } from './list.js';
import { render } from './render.js';
import { toast } from './dom.js';

export const app = createMcpAppBridge({ name: 'agenthub-panel', version: '0.1.0', autoResize: false, displayModes: ['inline', 'fullscreen'] });

/**
 * 面板传输层（路线 B）：同一份页面跑在两种容器里。
 * - MCP Apps iframe：经宿主转发 callServerTool 到 MCP Server 的 app_* 工具（原路径不变）；
 * - Daemon 托管的独立网页（/ 或 /panel，页面里带首屏快照）：同源 POST /api/panel/call 直连 Daemon，不经宿主。
 */
export interface PanelTransport {
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
  /** 能否把“同步给主控”交出去（直连模式退化为复制到剪贴板）。 */
  canSync(): boolean;
}

const transport: PanelTransport = DIRECT
  ? {
      async call(name, args) {
        let r: Response;
        try {
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          if (sidecarToken) headers['X-Sidecar-Token'] = sidecarToken;
          r = await fetch('/api/panel/call', { method: 'POST', headers, body: JSON.stringify({ name, args }) });
        } catch {
          throw new Error('连不上 AgentHub。请在独立终端运行 agenthub start。');
        }
        const body = (await r.json().catch(() => ({}))) as { error?: string };
        if (!r.ok) throw new Error(body.error || `操作失败（${r.status}）`);
        return body;
      },
      canSync: () => true,
    }
  : {
      async call(name, args) {
        const r = await app.callServerTool({ name, arguments: S.scopeId ? { ...args, scope_id: S.scopeId } : args });
        if (r.isError) {
          const first = r.content?.[0];
          throw new Error(first?.type === 'text' ? first.text : '操作失败');
        }
        return r.structuredContent;
      },
      canSync: () => Boolean(app.getHostCapabilities()?.message),
    };

export const hostCanMessage = (): boolean => transport.canSync();

export function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const next = S.chain.then(async () => (await transport.call(name, args)) as T);
  S.chain = next.catch(() => undefined);
  return next;
}

async function refresh(): Promise<void> {
  const reqArgs: Record<string, unknown> = {};
  if (S.selected) reqArgs.selected_task_id = S.selected;
  if (S.directHost) reqArgs.host = S.directHost;
  await applySnapshot(await call<Snapshot>('app_snapshot', reqArgs));
}

export function applyFollow(): void {
  if (!S.followConvId || S.followConvId === S.followedConvId) return;
  const conv = S.conversations.find((c) => c.conversation_id === S.followConvId);
  if (!conv) return; // 本对话还没有子代理：等它出现在快照里再跟
  S.followedConvId = S.followConvId;
  for (const c of S.conversations) convOpenState.set(c.group_id, c.group_id === conv.group_id);
  const mine = S.tasks.filter((t) => (t.owner_group || 'grp_unknown') === conv.group_id && !t.archived);
  const pick = mine.find((t) => t.task_id === S.selected) ?? mine.find((t) => ACTIVE.includes(t.state)) ?? mine[0];
  if (pick && pick.task_id !== S.selected) select(pick.task_id);
  else render();
}

export async function applySnapshot(snap: Snapshot): Promise<void> {
  S.panelMode = snap.mode ?? (S.scopeId ? 'conversation' : 'host_tree');
  if (snap.host_name) S.hostName = snap.host_name;
  S.conversations = Array.isArray(snap.conversations) ? snap.conversations : [];
  S.daemonError = !snap.daemon_ok
    ? '连不上 AgentHub。请在独立终端运行 agenthub start。'
    : snap.scope === 'expired'
      ? (snap.error ?? '这个面板绑定的对话已失效。')
      : '';
  if (S.daemonError) return render();

  S.tasks = snap.tasks ?? [];
  if (snap.pending_select_task_id && S.tasks.some((t) => t.task_id === snap.pending_select_task_id)) {
    S.selected = snap.pending_select_task_id;
  } else if (!S.selected || !S.tasks.some((t) => t.task_id === S.selected)) {
    S.selected = snap.selected_detail?.task.task_id ?? defaultSelection();
  }
  if (S.panelMode === 'host_tree' && S.selected && S.selected !== S.lastAutoExpandedTask) {
    S.lastAutoExpandedTask = S.selected;
    const hit = S.tasks.find((t) => t.task_id === S.selected);
    if (hit && !hit.archived) convOpenState.set(hit.owner_group || 'grp_unknown', true);
  }

  const id = S.selected;
  if (!id) {
    S.detail = null;
  } else if (snap.selected_detail && snap.selected_detail.task.task_id === id) {
    S.detail = snap.selected_detail;
  } else {
    const fresh = await call<Detail>('app_task_detail', { task_id: id });
    if (id === S.selected) S.detail = fresh; // 请求在路上时用户可能已经换了任务
  }
  render();
  applyFollow();
}

export async function poll(): Promise<void> {
  if (S.polling || !S.ready) return;
  S.polling = true;
  window.clearTimeout(S.timer);
  const before = S.selected;
  try {
    await refresh();
  } catch (err) {
    toast((err as Error).message, 'error');
  } finally {
    S.polling = false;
    const delay = document.hidden ? POLL_HIDDEN_MS : S.tasks.some((t) => !t.archived && ACTIVE.includes(t.state)) ? POLL_ACTIVE_MS : POLL_IDLE_MS;
    S.timer = window.setTimeout(() => void poll(), before === S.selected ? delay : 0);
  }
}

/** 用户点按钮：期间锁住全部操作按钮防连击，完事立刻刷新。 */
export async function act(fn: () => Promise<void>): Promise<void> {
  if (S.acting) return;
  S.acting = true;
  closeMenu();
  render();
  try {
    await fn();
  } catch (err) {
    toast((err as Error).message, 'error');
  } finally {
    S.acting = false;
    render();
    void poll();
  }
}

export const run = (tool: string, id: string, args: Record<string, unknown> = {}): void => void act(async () => void (await call(tool, { task_id: id, ...args })));
