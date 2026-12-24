// 面板后台通道：传输层（MCP Apps 桥 / Daemon 直连二选一）、严格串行的 call、快照应用与轮询、act 防连击。
// 与 list / render 互相引用（select、closeMenu、render）：全是函数声明，拼接后同一作用域内可互相调用，不依赖顺序。

import { createMcpAppBridge } from '../common.js';
import { ACTIVE, DIRECT, POLL_ACTIVE_MS, POLL_HIDDEN_MS, POLL_IDLE_MS, POLL_UPGRADE_MS, S, UPGRADE_TIMEOUT_MS, convOpenState, defaultSelection, directGroup, sidecarToken, type Detail, type Snapshot } from './state.js';
import { closeMenu, openMasterOf, select } from './list.js';
import { render } from './render.js';
import { toast } from './dom.js';
import { requestOpenSetupWizard } from './setup-wizard.js';
import { exitUpgradingTransition, maybeShowWhatsNew } from './update.js';

export const app = createMcpAppBridge({ name: 'lmss-panel', version: '0.1.3', autoResize: false, displayModes: ['inline', 'fullscreen'] });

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
        if (directGroup !== null) args = { ...args, owner_group: directGroup, host: S.directHost };
        let r: Response;
        try {
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          if (sidecarToken) headers['X-Sidecar-Token'] = sidecarToken;
          r = await fetch('/api/panel/call', { method: 'POST', headers, body: JSON.stringify({ name, args }) });
        } catch {
          throw new Error('连不上「让我看看」。请双击打开 lmss.exe 启动，页面会自动连上。');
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
        if (r.structuredContent != null) return r.structuredContent;
        // 宿主只转发文本时，app_* 的文本是同一份脱敏 JSON。
        const text = r.content?.find((item) => item.type === 'text')?.text;
        if (text) return JSON.parse(text);
        throw new Error('宿主没有返回 ' + name + ' 的结果');
      },
      canSync: () => Boolean(app.getHostCapabilities()?.message),
    };

export const hostCanMessage = (): boolean => transport.canSync();

export function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const scope = S.scopeId;
  const next = S.chain.then(async () => {
    if (scope !== S.scopeId) throw new Error('面板已切换对话');
    return (await transport.call(name, args)) as T;
  });
  S.chain = next.catch(() => undefined);
  return next;
}

/** 不经 S.chain 排队的直发调用（用于长耗时 app_start_update，避免阻塞后台 poll() 实时刷新下载进度）。 */
export async function callUnqueued<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  return (await transport.call(name, args)) as T;
}

async function refresh(): Promise<void> {
  const reqArgs: Record<string, unknown> = {};
  if (S.selected) Object.assign(reqArgs, { selected_task_id: S.selected }, knownTurnArgs(S.selected));
  if (S.directHost) reqArgs.host = S.directHost;
  const scope = S.scopeId;
  const snap = await call<Snapshot>('app_snapshot', reqArgs);
  if (scope === S.scopeId) await applySnapshot(snap);
}

/**
 * 增量拉取：告诉后端本地已持有哪段不会再变的回合前缀（开头连续已结束的回合，最后两个永远重拉），
 * 后端只回其后的部分。后端校验不过就回完整时间线，本地照单全收。
 */
function knownTurnArgs(taskId: string): Record<string, unknown> {
  const d = S.detail;
  if (!d || d.task.task_id !== taskId || !d.timeline_key) return {};
  let n = 0;
  while (n < d.turns.length - 2 && d.turns[n]!.completed_at) n++;
  return n > 0 ? { known_timeline: d.timeline_key, known_turns: n, known_turn_id: d.turns[n - 1]!.id } : {};
}

/** 把后端回的增量详情并回本地完整时间线；前缀对不上（理论上不会）返回 null，由调用方拉完整详情。 */
function mergeDetail(fresh: Detail): Detail | null {
  const from = fresh.turns_from ?? 0;
  const prev = S.detail;
  if (!prev || prev.task.task_id !== fresh.task.task_id || prev.timeline_key !== fresh.timeline_key || prev.turns.length < from) {
    return from ? null : fresh;
  }
  // 末尾两个回合会反复收到。保留未变化的已完成回合，避免每次流式刷新都重新加载上一轮图片。
  const tail = fresh.turns.map((turn, i) => {
    const old = prev.turns[from + i];
    return old?.completed_at && old.id === turn.id && JSON.stringify(old) === JSON.stringify(turn) ? old : turn;
  });
  return { ...fresh, turns: prev.turns.slice(0, from).concat(tail), turns_from: 0 };
}

async function fetchDetail(id: string): Promise<Detail> {
  const fresh = await call<Detail>('app_task_detail', { task_id: id, ...knownTurnArgs(id) });
  return mergeDetail(fresh) ?? (await call<Detail>('app_task_detail', { task_id: id }));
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
  if (typeof snap?.daemon_ok !== 'boolean' || (snap.daemon_ok && !Array.isArray(snap.tasks))) {
    throw new Error('没有收到有效的任务列表');
  }
  if (directGroup !== null) {
    // 升级期间旧 Daemon 可能返回整个宿主的任务，不让它们出现在本对话里。
    const tasks = (snap.tasks ?? []).filter((t) => t.owner_group === directGroup);
    const detail = snap.selected_detail;
    snap = { ...snap, tasks, conversations: [], mode: 'conversation',
      selected_detail: detail && tasks.some((t) => t.task_id === detail.task.task_id) ? detail : null };
  }
  if (S.upgradingTo) {
    if (snap.daemon_ok) {
      const verMatched = snap.update?.current_version === S.upgradingTo;
      const restarted = Boolean(S.upgradeOldStartedAt && snap.health?.started_at && snap.health.started_at !== S.upgradeOldStartedAt);
      if (verMatched || restarted) {
        location.reload();
        return;
      }
    }
    if (Date.now() - S.upgradeStartedAt >= UPGRADE_TIMEOUT_MS) {
      exitUpgradingTransition(true);
    } else {
      return;
    }
  }

  S.panelMode = snap.mode ?? (S.scopeId ? 'conversation' : 'host_tree');
  if (snap.host_name) S.hostName = snap.host_name;
  S.conversations = Array.isArray(snap.conversations) ? snap.conversations : [];
  S.daemonError = !snap.daemon_ok
    ? '连不上「让我看看」。请双击打开 lmss.exe 启动，页面会自动连上。'
    : snap.scope === 'expired'
      ? (snap.error ?? '这个面板绑定的对话已失效。')
      : '';
  if (S.daemonError) return render();
  S.receivedSnapshot = true;
  if (snap.health?.started_at) S.daemonStartedAt = snap.health.started_at;
  if (snap.onboarding !== undefined) S.onboarding = snap.onboarding;
  if (snap.update !== undefined) {
    // 刚发起 app_start_update 时若遇到在途旧快照（仍为 idle），保留本地乐观 downloading 态避免闪烁
    S.update =
      S.updateStarting && snap.update.phase === 'idle'
        ? { ...snap.update, phase: 'downloading', progress_percent: S.update?.progress_percent ?? null, error: null }
        : snap.update;
  }

  S.tasks = snap.tasks ?? [];
  if (snap.pending_select_task_id && S.tasks.some((t) => t.task_id === snap.pending_select_task_id)) {
    S.selected = snap.pending_select_task_id;
    openMasterOf(S.tasks.find((t) => t.task_id === S.selected)!);
  } else if (!S.selected || !S.tasks.some((t) => t.task_id === S.selected)) {
    S.selected = snap.selected_detail?.task.task_id ?? defaultSelection();
  }
  if (S.panelMode === 'host_tree' && S.selected && S.selected !== S.lastAutoExpandedTask) {
    S.lastAutoExpandedTask = S.selected;
    const hit = S.tasks.find((t) => t.task_id === S.selected);
    if (hit && !hit.archived) convOpenState.set(hit.owner_group || 'grp_unknown', true);
  }

  const id = S.selected;
  const merged = snap.selected_detail && snap.selected_detail.task.task_id === id ? mergeDetail(snap.selected_detail) : null;
  if (!id) {
    S.detail = null;
  } else if (merged) {
    S.detail = merged;
  } else {
    const fresh = await fetchDetail(id);
    if (id === S.selected) S.detail = fresh; // 请求在路上时用户可能已经换了任务
  }
  render();
  applyFollow();
  if (DIRECT && !sidecarToken) {
    let shouldOpenSetup = snap.pending_open_setup === true;
    if (!S.setupBootChecked) {
      S.setupBootChecked = true;
      const params = new URLSearchParams(location.search);
      const fromUrl = params.get('setup') === '1';
      if (fromUrl) {
        params.delete('setup');
        const qs = params.toString();
        window.history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
      }
      if (fromUrl || snap.onboarding?.wizard_done === false) shouldOpenSetup = true;
    }
    if (shouldOpenSetup) requestOpenSetupWizard();
  }
  maybeShowWhatsNew();
}

export async function poll(): Promise<void> {
  if (S.polling || !S.ready) return;
  S.polling = true;
  window.clearTimeout(S.timer);
  const before = S.selected;
  try {
    await refresh();
  } catch (err) {
    if (S.upgradingTo) {
      if (Date.now() - S.upgradeStartedAt >= UPGRADE_TIMEOUT_MS) {
        exitUpgradingTransition(true);
      }
    } else {
      S.daemonError = (err as Error).message + '。正在重试。' + (DIRECT ? '' : '也可以让主控在内置浏览器打开面板。');
      render();
    }
  } finally {
    S.polling = false;
    const fastUpgrade = Boolean(S.upgradingTo) || S.updateStarting || S.update?.phase === 'downloading' || S.update?.phase === 'restarting';
    const delay = fastUpgrade
      ? POLL_UPGRADE_MS
      : document.hidden
        ? POLL_HIDDEN_MS
        : S.tasks.some((t) => !t.archived && ACTIVE.includes(t.state))
          ? POLL_ACTIVE_MS
          : POLL_IDLE_MS;
    const again = S.nudgeAgain;
    S.nudgeAgain = false;
    window.clearTimeout(S.timer);
    S.timer = window.setTimeout(() => void poll(), S.upgradingTo ? delay : before === S.selected && !again ? delay : 0);
  }
}

/** 推送去抖：一串流式片段只触发一次提前刷新，且两次刷新至少间隔这么久。 */
const NUDGE_MS = 250;
/** /ws/ui 断线重连等待；从没连上过（如 Antigravity 侧栏的 sidecar 不转发 WS）连续失败这么多次就不再尝试，退回纯轮询。 */
const WS_RETRY_MS = 5000;
const WS_MAX_FAILS = 3;

interface PushMessage {
  kind?: string;
  task_id?: string;
  event?: { task_id?: string };
}

function parsePush(data: unknown): PushMessage | null {
  try {
    const v = JSON.parse(String(data)) as unknown;
    return typeof v === 'object' && v !== null ? (v as PushMessage) : null;
  } catch {
    return null;
  }
}

/** 有和面板相关的推送：去抖后提前拉一次快照（数据仍走同一条 app_snapshot，推送只缩短等待）。 */
function nudge(): void {
  if (S.nudgeTimer !== undefined || !S.ready || document.hidden) return;
  S.nudgeTimer = window.setTimeout(() => {
    S.nudgeTimer = undefined;
    if (S.polling) S.nudgeAgain = true;
    else void poll();
  }, NUDGE_MS);
}

/**
 * 独立网页面板订阅 Daemon 的 /ws/ui（同源、只收不发）：选中任务的流式输出、过程与状态变化，
 * 以及任务列表的增删改，都会让面板立刻刷新，不必等下一次 2 秒轮询。连不上就安静地退回纯轮询。
 */
export function subscribePush(): void {
  if (!DIRECT || sidecarToken || typeof WebSocket === 'undefined') return;
  let fails = 0;
  let everOpened = false;
  const connect = (): void => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/ui`);
    } catch {
      return;
    }
    ws.onopen = () => {
      everOpened = true;
      nudge(); // 断线期间可能错过推送：连上先补拉一次
    };
    ws.onmessage = (e: MessageEvent) => {
      const msg = parsePush(e.data);
      if (!msg) return;
      const taskId = msg.task_id ?? msg.event?.task_id;
      // 流式文本与过程只关心当前选中的任务；任务增删改与事件会改列表，一律刷新
      if ((msg.kind === 'text_delta' || msg.kind === 'activity') && taskId !== S.selected) return;
      nudge();
    };
    ws.onclose = () => {
      if (!everOpened && ++fails >= WS_MAX_FAILS) return; // 从没连上过：这个环境不通 WS，别再试
      window.setTimeout(connect, WS_RETRY_MS); // 连上过（Daemon 重启之类）：一直按间隔重连
    };
  };
  connect();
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
