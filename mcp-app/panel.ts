// 右侧双列面板：左列是当前子代理的会话（标题 / 真实模型 / 对话流 / 唯一输入框），右列是本对话的全部子代理。
// 所有后台调用排成一条队（在途最多 1 个 callServerTool）；DOM 分区按内容签名重画，输入框常驻不重建（焦点与草稿不丢）。

import { ago, createApp, dot, el, harnessName, icon, modelInfo, stateText, taskName, type TaskView } from './common.js';

interface Step {
  tool_name: string | null;
  summary: string;
  status: string;
  at?: string;
}
interface Turn {
  id: string;
  actor: 'orchestrator' | 'human';
  prompt: string;
  steps: Step[];
  thinking?: string | null;
  streaming_text: string;
  final_text: string;
  files: string[];
  started_at: string;
  completed_at: string | null;
  interrupted: boolean;
  error: string | null;
}
interface Detail {
  task: TaskView;
  initial_prompt: string;
  turns: Turn[];
  conflicts?: string[];
  unsynced_human_turns?: number;
  first_unsynced_turn_id?: string | null;
}
interface ModelOption {
  id: string;
  label: string;
  efforts: string[];
}
interface ModelOptions {
  harness: string;
  can_switch: boolean;
  supports_fast: boolean;
  current: { model: string | null; display_model: string | null; effort: string | null; fast: boolean };
  models: ModelOption[];
}
interface Snapshot {
  daemon_ok: boolean;
  scope?: 'conversation' | 'global' | 'expired';
  error?: string;
  tasks?: TaskView[];
}

const POLL_ACTIVE_MS = 2000;
const POLL_IDLE_MS = 5000;
const POLL_HIDDEN_MS = 12_000;
const SCOPE_WAIT_MS = 2500;
const INLINE_HEIGHT_PX = 560;
const LONG_PROMPT_CHARS = 400;
const ACTIVE = ['starting', 'working', 'handing_off'];
const LOCK_TEXT = '子代理正在处理主控任务，为避免两边进度不同步，暂不接收插话。可等本轮完成后再聊，或直接告知主控调整。';

let tasks: TaskView[] = [];
let detail: Detail | null = null;
let selected: string | null = null;
let daemonError = '';
let acting = false;
let showArchived = false;
let timer: number | undefined;
/** 本面板绑定的对话（open_panel 返回）；空 = 全局只读总览。 */
let scopeId = '';
let scopeMode: 'conversation' | 'global' | 'expired' = 'global';
/** open_panel 的结果到了（或等够了）才开始拉快照，免得先闪一下全部任务。 */
let ready = false;
let polling = false;
let copiedFor = '';
/** 用户刚在输入框发送过消息时，等子代理回完自动把焦点平滑还回输入框。 */
let wantComposerFocus = false;
let lastCanChat = false;
const drafts = new Map<string, string>();
const openState = new Map<string, boolean>();
const signatures = new Map<Element, string>();

const readonly = (): boolean => scopeMode !== 'conversation';

const { app, connect } = createApp('agenthub-panel', false);

// ───────────── 后台调用（严格串行） ─────────────

let chain: Promise<unknown> = Promise.resolve();

function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const next = chain.then(async () => {
    const r = await app.callServerTool({ name, arguments: scopeId ? { ...args, scope_id: scopeId } : args });
    if (r.isError) {
      const first = r.content?.[0];
      throw new Error(first?.type === 'text' ? first.text : '操作失败');
    }
    return r.structuredContent as T;
  });
  chain = next.catch(() => undefined);
  return next;
}

async function refresh(): Promise<void> {
  const snap = await call<Snapshot>('app_snapshot');
  if (snap.scope) scopeMode = snap.scope;
  daemonError = !snap.daemon_ok ? '连不上 AgentHub。请在独立终端运行 agenthub start。' : snap.scope === 'expired' ? (snap.error ?? '这个面板绑定的对话已失效。') : '';
  if (daemonError) return render();
  tasks = snap.tasks ?? [];
  if (!selected || !tasks.some((t) => t.task_id === selected)) selected = defaultSelection();
  const id = selected;
  const fresh = id ? await call<Detail>('app_task_detail', { task_id: id }) : null;
  if (id === selected) detail = fresh; // 请求在路上时用户可能已经换了任务
  render();
}

async function poll(): Promise<void> {
  if (polling || !ready) return;
  polling = true;
  window.clearTimeout(timer);
  const before = selected;
  try {
    await refresh();
  } catch (err) {
    toast((err as Error).message, 'error');
  } finally {
    polling = false;
    const delay = document.hidden ? POLL_HIDDEN_MS : tasks.some((t) => !t.archived && ACTIVE.includes(t.state)) ? POLL_ACTIVE_MS : POLL_IDLE_MS;
    timer = window.setTimeout(() => void poll(), before === selected ? delay : 0);
  }
}

/** 用户点按钮：期间锁住全部操作按钮防连击，完事立刻刷新。 */
async function act(fn: () => Promise<void>): Promise<void> {
  if (acting) return;
  acting = true;
  closeMenu();
  render();
  try {
    await fn();
  } catch (err) {
    toast((err as Error).message, 'error');
  } finally {
    acting = false;
    render();
    void poll();
  }
}

const run = (tool: string, id: string, args: Record<string, unknown> = {}): void => void act(async () => void (await call(tool, { task_id: id, ...args })));

// ───────────── 轻提示 ─────────────

let toastTimer: number | undefined;
function toast(text: string, kind: 'ok' | 'error' = 'ok'): void {
  window.clearTimeout(toastTimer);
  toastEl.className = `toast ${kind}`;
  toastEl.replaceChildren(icon(kind === 'ok' ? 'check' : 'alert'), el('span', '', text));
  toastEl.hidden = false;
  toastTimer = window.setTimeout(() => (toastEl.hidden = true), kind === 'ok' ? 2400 : 6000);
}

// ───────────── 右列：会话清单 ─────────────

const GROUPS = ['需关注', '干活中', '等你同步', '待命'] as const;

function groupOf(t: TaskView): string {
  if (t.archived) return '已归档';
  if (t.stalled_warning || ['failed', 'quota_exhausted', 'paused_round_limit'].includes(t.state)) return '需关注';
  if (ACTIVE.includes(t.state)) return '干活中';
  if (['takeover', 'takeover_done', 'detached'].includes(t.state) || t.unsynced_human_turns > 0) return '等你同步';
  return '待命';
}

function defaultSelection(): string | null {
  for (const g of [...GROUPS, '已归档']) {
    const hit = tasks.find((t) => groupOf(t) === g);
    if (hit) return hit.task_id;
  }
  return null;
}

const norm = (p: string): string => p.replace(/[\\/]+$/, '').toLowerCase();
const siblingsRunning = (task: TaskView): TaskView[] =>
  tasks.filter((t) => t.task_id !== task.task_id && !t.archived && ACTIVE.includes(t.state) && norm(t.cwd) === norm(task.cwd));

function select(id: string): void {
  if (id === selected) return;
  selected = id;
  detail = null;
  wantComposerFocus = false;
  closeMenu();
  closeModelPop();
  render();
  void poll();
}

function rowNode(t: TaskView): HTMLElement {
  const row = el('div', t.task_id === selected ? 'row selected' : 'row');
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.title = `${taskName(t)}\n${stateText(t.state)} · ${t.cwd}`;
  row.append(dot(t.state, t.stalled_warning), el('span', 'row-name ellipsis', taskName(t)));
  if (t.unsynced_human_turns > 0) row.append(el('span', 'pill', String(t.unsynced_human_turns)));
  row.append(el('span', 'row-time', ago(t.last_activity_at)));
  if (!readonly()) {
    const more = el('button', 'kebab');
    more.title = '更多操作';
    more.setAttribute('aria-label', `「${taskName(t)}」的更多操作`);
    more.append(icon('more'));
    more.onclick = (e) => {
      e.stopPropagation();
      if (menuFor === t.task_id) closeMenu();
      else openMenu(t, more);
    };
    row.append(more);
  }
  row.onclick = () => select(t.task_id);
  row.onkeydown = (e) => {
    if (e.target !== row || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    select(t.task_id);
  };
  return row;
}

function renderList(): void {
  const live = GROUPS.map((g) => ({ g, items: tasks.filter((t) => groupOf(t) === g) })).filter((x) => x.items.length > 0);
  const archived = tasks.filter((t) => t.archived);
  const brief = (t: TaskView): unknown[] => [t.task_id, t.name, t.state, t.stalled_warning, t.unsynced_human_turns, ago(t.last_activity_at)];
  const key = JSON.stringify([selected, showArchived, readonly(), live.map((r) => [r.g, r.items.map(brief)]), archived.map(brief)]);
  paint(listEl, key, () => {
    const out: Node[] = [];
    const top = el('div', 'list-head');
    top.append(el('span', '', readonly() ? '全部子代理' : '本对话的子代理'));
    if (tasks.length) top.append(el('span', 'list-count', String(tasks.length - archived.length)));
    out.push(top);
    for (const { g, items } of live) {
      const group = el('div', 'group');
      group.append(el('div', 'group-label', g), ...items.map(rowNode));
      out.push(group);
    }
    if (archived.length > 0) {
      const group = el('div', showArchived ? 'group archived open' : 'group archived');
      const head = el('button', 'group-toggle');
      head.setAttribute('aria-expanded', String(showArchived));
      head.append(icon('chevron', 'turn-chev'), el('span', '', '已归档'), el('span', 'list-count', String(archived.length)));
      head.onclick = () => ((showArchived = !showArchived), render());
      group.append(head);
      if (showArchived) group.append(...archived.map(rowNode));
      out.push(group);
    }
    if (tasks.length === 0 && !daemonError) out.push(el('div', 'list-empty', '暂无子代理'));
    return out;
  });
}

// ───────────── 三点菜单与删除确认 ─────────────

let menuFor: string | null = null;

function menuItem(label: string, ico: string, onClick: () => void, danger = false): HTMLButtonElement {
  const b = el('button', danger ? 'menu-item danger' : 'menu-item');
  b.setAttribute('role', 'menuitem');
  b.append(icon(ico), el('span', '', label));
  b.disabled = acting;
  b.onclick = (e) => {
    e.stopPropagation();
    onClick();
  };
  return b;
}

function openMenu(t: TaskView, anchor: HTMLElement): void {
  menuFor = t.task_id;
  const id = t.task_id;
  menuEl.replaceChildren(
    t.archived
      ? menuItem('取消归档', 'unarchive', () => run('app_archive', id, { archived: false }))
      : menuItem('归档', 'archive', () => run('app_archive', id, { archived: true })),
    menuItem('删除', 'trash', () => (closeMenu(), confirmDelete(t)), true),
  );
  menuEl.hidden = false;
  const a = anchor.getBoundingClientRect();
  const m = menuEl.getBoundingClientRect();
  const left = Math.max(8, Math.min(a.right - m.width, window.innerWidth - m.width - 8));
  const below = a.bottom + 4 + m.height <= window.innerHeight - 8;
  menuEl.style.left = `${left}px`;
  menuEl.style.top = `${below ? a.bottom + 4 : Math.max(8, a.top - m.height - 4)}px`;
  anchor.classList.add('open');
  (menuEl.firstElementChild as HTMLElement | null)?.focus();
}

function closeMenu(): void {
  if (menuFor === null) return;
  menuFor = null;
  menuEl.hidden = true;
  for (const k of listEl.querySelectorAll('.kebab.open')) k.classList.remove('open');
}

function confirmDelete(t: TaskView): void {
  const h = t.harness.toLowerCase();
  const native =
    h === 'codex' || h === 'agy' || h === 'antigravity'
      ? `也会同步删除 ${harnessName(t.harness)} 原生 CLI 里的这段会话。`
      : `${harnessName(t.harness)} CLI 不支持单会话删除：这里只会从 AgentHub 移除，原生会话文件仍保留在本机。`;
  const card = el('div', 'dialog');
  card.setAttribute('role', 'alertdialog');
  card.setAttribute('aria-modal', 'true');
  const badge = el('div', 'dialog-icon');
  badge.append(icon('trash'));
  const body = el('div', 'dialog-body');
  body.append(el('div', 'dialog-title', `删除「${taskName(t)}」？`), el('p', '', '删除后不可恢复，这段会话的对话与执行过程都会消失。'), el('p', 'muted', native));
  if (ACTIVE.includes(t.state)) body.append(el('p', 'warn', '它还在运行，会先被终止。'));
  const cancel = el('button', 'btn', '取消');
  const ok = el('button', 'btn danger', '删除');
  const actions = el('div', 'dialog-actions');
  actions.append(cancel, ok);
  card.append(badge, body, actions);
  dialogEl.replaceChildren(card);
  dialogEl.hidden = false;
  const close = (): void => {
    dialogEl.hidden = true;
    dialogEl.replaceChildren();
  };
  dialogEl.onclick = (e) => e.target === dialogEl && close();
  cancel.onclick = close;
  ok.onclick = () => {
    close();
    void act(async () => {
      const r = await call<{ deleted: boolean; note?: string }>('app_delete', { task_id: t.task_id });
      if (selected === t.task_id) [selected, detail] = [null, null];
      tasks = tasks.filter((x) => x.task_id !== t.task_id);
      toast(r.note ? `已删除。${r.note}` : '已删除');
    });
  };
  cancel.focus();
}

// ───────────── 左列：标题区 ─────────────

function paint(host: Element, key: string, build: () => Node[]): boolean {
  if (signatures.get(host) === key) return false;
  signatures.set(host, key);
  host.replaceChildren(...build());
  return true;
}

function pillButton(label: string, ico: string, onClick: () => void, className = ''): HTMLButtonElement {
  const b = el('button', `btn ${className}`.trim());
  b.append(icon(ico), el('span', '', label));
  b.disabled = acting;
  b.onclick = onClick;
  return b;
}

function shortPath(p: string): string {
  if (p.length <= 44) return p;
  const parts = p.split(/[\\/]+/).filter(Boolean);
  const sep = p.includes('\\') ? '\\' : '/';
  return `…${sep}${parts.slice(-2).join(sep)}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // iframe 里剪贴板权限常被收走，走下面的兜底
  }
  const focused = document.activeElement as HTMLElement | null;
  const ta = el('textarea', 'offscreen');
  ta.value = text;
  ta.setAttribute('readonly', '');
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  focused?.focus?.();
  return ok;
}

let copyTimer: number | undefined;
function copySession(taskId: string, sessionId: string): void {
  void copyText(sessionId).then((ok) => {
    if (!ok) return toast('复制失败，请手动选中会话 ID', 'error');
    copiedFor = sessionId;
    render();
    window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => ((copiedFor = ''), render()), 1500);
    // 顺手回收空闲后台进程，避免用户在外部 CLI 打开同一 session_id 时双进程分叉
    void call<{ recycled: boolean; running: boolean }>('app_recycle_idle', { task_id: taskId })
      .then((r) => {
        if (r.running) toast('已复制 ID（任务运行中，请等本轮结束后再从外部 CLI 打开，避免会话分叉）');
      })
      .catch(() => undefined);
  });
}

function openFolder(taskId: string): void {
  void call<{ opened: boolean }>('app_open_folder', { task_id: taskId }).catch((err) => {
    toast((err as Error).message, 'error');
  });
}

// ───────────── 模型 / 思考强度切换浮层 ─────────────

let modelPopFor: string | null = null;
let modelPopAnchor: HTMLElement | null = null;
let modelPopData: ModelOptions | null = null;
let modelPopBusy = false;

function placePopover(pop: HTMLElement, anchor: HTMLElement): void {
  const a = anchor.getBoundingClientRect();
  const m = pop.getBoundingClientRect();
  const left = Math.max(8, Math.min(a.left, window.innerWidth - m.width - 8));
  const below = a.bottom + 6 + m.height <= window.innerHeight - 8;
  pop.style.left = `${left}px`;
  pop.style.top = `${below ? a.bottom + 6 : Math.max(8, a.top - m.height - 6)}px`;
}

function closeModelPop(): void {
  if (modelPopFor === null) return;
  modelPopFor = null;
  modelPopData = null;
  modelPopBusy = false;
  modelPopAnchor?.classList.remove('open');
  modelPopAnchor = null;
  modelPopEl.hidden = true;
  modelPopEl.replaceChildren();
}

function applyModelChange(taskId: string, patch: { model?: string; effort?: string; fast?: boolean }): void {
  if (modelPopBusy) return;
  modelPopBusy = true;
  renderModelPop();
  void call<{ current: ModelOptions['current'] }>('app_set_model', { task_id: taskId, ...patch })
    .then((r) => {
      if (modelPopData) modelPopData = { ...modelPopData, current: r.current };
      const label = [r.current.display_model ?? r.current.model, r.current.effort, r.current.fast ? 'Fast' : ''].filter(Boolean).join(' · ');
      toast(`已切换为 ${label}，下一轮生效`);
      void poll();
    })
    .catch((err) => {
      toast((err as Error).message, 'error');
    })
    .finally(() => {
      modelPopBusy = false;
      if (modelPopFor === taskId) renderModelPop();
    });
}

function renderModelPop(): void {
  const taskId = modelPopFor;
  if (!taskId) return;
  const data = modelPopData;
  if (!data) {
    modelPopEl.replaceChildren(el('div', 'pop-loading', '正在读取官方模型选项…'));
    if (modelPopAnchor) placePopover(modelPopEl, modelPopAnchor);
    return;
  }
  const out: Node[] = [];
  const curModel = data.current.model;
  const activeOption = data.models.find((m) => m.id === curModel) ?? data.models[0];

  const modelSec = el('div', 'pop-section');
  modelSec.append(el('div', 'pop-title', `${harnessName(data.harness)} 模型`));
  const modelList = el('div', 'pop-models');
  for (const m of data.models) {
    const active = m.id === curModel;
    const b = el('button', active ? 'pop-model active' : 'pop-model');
    b.disabled = modelPopBusy || !data.can_switch;
    b.append(el('span', 'ellipsis', m.label));
    if (active) b.append(icon('check'));
    b.onclick = () => {
      if (active) return;
      const keepEffort = data.current.effort && m.efforts.includes(data.current.effort) ? data.current.effort : undefined;
      applyModelChange(taskId, keepEffort ? { model: m.id, effort: keepEffort } : { model: m.id });
    };
    modelList.append(b);
  }
  modelSec.append(modelList);
  out.push(modelSec);

  const efforts = activeOption?.efforts ?? [];
  if (efforts.length > 0) {
    const effSec = el('div', 'pop-section');
    effSec.append(el('div', 'pop-title', '思考强度'));
    const effRow = el('div', 'pop-efforts');
    for (const ef of efforts) {
      const active = ef === data.current.effort;
      const b = el('button', active ? 'pop-effort active' : 'pop-effort', ef);
      b.disabled = modelPopBusy || !data.can_switch;
      b.onclick = () => {
        if (active) return;
        applyModelChange(taskId, { effort: ef });
      };
      effRow.append(b);
    }
    effSec.append(effRow);
    out.push(effSec);
  }

  if (data.supports_fast) {
    const fastSec = el('div', 'pop-section');
    const row = el('button', 'pop-fast-row');
    row.disabled = modelPopBusy || !data.can_switch;
    const lbl = el('span', 'pop-fast-label');
    lbl.append(icon('bolt'), el('span', '', 'Fast 模式（1.5×）'));
    const sw = el('span', data.current.fast ? 'switch on' : 'switch');
    row.append(lbl, sw);
    row.onclick = () => applyModelChange(taskId, { fast: !data.current.fast });
    fastSec.append(row);
    out.push(fastSec);
  }

  modelPopEl.replaceChildren(...out);
  if (modelPopAnchor) placePopover(modelPopEl, modelPopAnchor);
}

function openModelPop(task: TaskView, anchor: HTMLElement): void {
  closeMenu();
  if (modelPopFor === task.task_id) {
    closeModelPop();
    return;
  }
  modelPopFor = task.task_id;
  modelPopAnchor = anchor;
  modelPopData = null;
  anchor.classList.add('open');
  modelPopEl.hidden = false;
  renderModelPop();
  const id = task.task_id;
  void call<ModelOptions>('app_model_options', { task_id: id })
    .then((opts) => {
      if (modelPopFor !== id) return;
      modelPopData = opts;
      renderModelPop();
    })
    .catch((err) => {
      if (modelPopFor === id) closeModelPop();
      toast((err as Error).message, 'error');
    });
}

function renderHeader(task: TaskView): void {
  const info = modelInfo(task);
  const canSwitch = !readonly() && !ACTIVE.includes(task.state) && task.state !== 'takeover';
  const popOpen = modelPopFor === task.task_id;
  paint(headerEl, JSON.stringify([task.task_id, task.name, task.cwd, task.session_id, task.state, info, canSwitch, popOpen, copiedFor === task.session_id]), () => {
    const h = el('h1', 'title', taskName(task));
    h.title = taskName(task);
    const meta = el('div', 'meta');
    const modelWrap = canSwitch ? el('button', popOpen ? 'meta-model-btn open' : 'meta-model-btn') : el('span', 'meta-model-wrap');
    const model = el('span', 'meta-model');
    model.append(dot(task.state, task.stalled_warning), el('span', 'ellipsis', info.model));
    modelWrap.append(model);
    if (info.effort) modelWrap.append(el('span', 'tag', info.effort));
    if (info.fast) {
      const fast = el('span', 'tag fast');
      fast.append(icon('bolt'), el('span', '', 'Fast'));
      modelWrap.append(fast);
    }
    if (info.pending) modelWrap.append(el('span', 'tag soft', '启动中'));
    if (canSwitch) {
      modelWrap.append(icon('down', 'chev-down'));
      modelWrap.title = `${stateText(task.state)} · 点击切换模型或思考强度`;
      modelWrap.onclick = (e) => {
        e.stopPropagation();
        openModelPop(task, modelWrap);
      };
      if (popOpen) modelPopAnchor = modelWrap;
    } else {
      modelWrap.title = `${stateText(task.state)} · ${info.model}`;
    }
    meta.append(modelWrap);

    const cwd = el('button', 'meta-cwd');
    cwd.title = `点击打开文件夹：${task.cwd}`;
    cwd.append(icon('folder'), el('span', 'ellipsis', shortPath(task.cwd)));
    cwd.onclick = () => openFolder(task.task_id);
    meta.append(cwd);

    if (task.session_id) {
      const sid = task.session_id;
      const copied = copiedFor === sid;
      const session = el('button', copied ? 'session copied' : 'session');
      session.title = copied ? '已复制' : `复制会话 ID：${sid}`;
      session.append(el('span', 'session-id', sid), icon(copied ? 'check' : 'copy'));
      if (copied) session.append(el('span', 'session-done', '已复制'));
      session.onclick = () => copySession(task.task_id, sid);
      meta.append(session);
    }
    return [h, meta];
  });
}

function renderAlerts(task: TaskView): void {
  const id = task.task_id;
  const siblings = siblingsRunning(task);
  const key = JSON.stringify([id, task.state, task.last_error, task.stalled_warning, task.possible_conflicts, siblings.length, acting, readonly()]);
  paint(alertsEl, key, () => {
    const items: Node[] = [];
    const add = (kind: 'warn' | 'danger', ico: string, text: string, action?: HTMLButtonElement): void => {
      const bar = el('div', `alert ${kind}`);
      bar.append(icon(ico), el('span', 'alert-text', text));
      if (action && !readonly()) bar.append(action);
      items.push(bar);
    };
    if (task.state === 'paused_round_limit') {
      add('warn', 'pause', '已跑满自动轮数，暂停等你决定。', pillButton('继续跑 6 轮', 'play', () => run('app_resume_limit', id), 'small'));
    } else if (task.state === 'quota_exhausted') {
      add('warn', 'alert', task.last_error || '模型额度用尽，稍后可重试。', pillButton('重试', 'retry', () => run('app_retry', id), 'small'));
    } else if (task.state === 'failed') {
      add('danger', 'alert', task.last_error || '这次运行出错了。', pillButton('重试', 'retry', () => run('app_retry', id), 'small'));
    } else if (task.last_error) {
      add('danger', 'alert', task.last_error);
    }
    if (task.stalled_warning) add('warn', 'alert', '好一阵没有新动静了，可能卡住。');
    if (task.possible_conflicts.length > 0 && siblings.length === 0) {
      const files = task.possible_conflicts.slice(0, 3).join('、') + (task.possible_conflicts.length > 3 ? ` 等 ${task.possible_conflicts.length} 个` : '');
      add('warn', 'alert', `与同目录其他子代理可能改到同一文件：${files}`);
    }
    return items;
  });
  alertsEl.hidden = alertsEl.childElementCount === 0;
}

// ───────────── 左列：对话流 ─────────────

const CODE_LANG = /^[\w#+.-]{1,24}$/;

function inline(host: HTMLElement, line: string): void {
  for (const part of line.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)) {
    if (!part) continue;
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) host.append(el('code', 'inline-code', part.slice(1, -1)));
    else if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) host.append(el('strong', '', part.slice(2, -2)));
    else host.append(document.createTextNode(part));
  }
}

/** 极简 Markdown：代码块、行内代码、粗体、标题、列表。纯 DOM，绝不拼 HTML。 */
function richText(text: string): HTMLElement {
  const box = el('div', 'rich');
  text.split('```').forEach((part, i) => {
    if (i % 2 === 1) {
      const nl = part.indexOf('\n');
      const first = nl >= 0 ? part.slice(0, nl).trim() : '';
      const hasLang = nl >= 0 && CODE_LANG.test(first);
      const pre = el('pre', 'code-block');
      if (hasLang) pre.append(el('span', 'code-lang', first));
      pre.append(el('code', '', (hasLang ? part.slice(nl + 1) : part.replace(/^\n/, '')).replace(/\n$/, '')));
      box.append(pre);
      return;
    }
    for (const para of part.split(/\n{2,}/)) {
      if (!para.trim()) continue;
      const p = el('div', 'para');
      for (const raw of para.replace(/^\n+|\n+$/g, '').split('\n')) {
        const heading = /^#{1,4}\s+(.*)$/.exec(raw);
        const bullet = /^\s*[-*•]\s+(.*)$/.exec(raw);
        const line = el('div', heading ? 'ln heading' : bullet ? 'ln bullet' : 'ln');
        inline(line, heading ? heading[1]! : bullet ? bullet[1]! : raw);
        if (!raw) line.append(document.createTextNode(' '));
        p.append(line);
      }
      box.append(p);
    }
  });
  return box;
}

function duration(t: Turn): string {
  const end = t.completed_at ? Date.parse(t.completed_at) : Date.now();
  const s = Math.max(0, Math.round((end - Date.parse(t.started_at)) / 1000));
  if (!Number.isFinite(s)) return '';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function toggleable(key: string, node: HTMLElement, trigger: HTMLElement, openByDefault = false): void {
  const apply = (open: boolean): void => {
    node.classList.toggle('open', open);
    trigger.setAttribute('aria-expanded', String(open));
  };
  apply(openState.get(key) ?? openByDefault);
  trigger.onclick = () => {
    const open = !node.classList.contains('open');
    openState.set(key, open);
    apply(open);
  };
}

function senderNode(taskId: string, t: Turn, prompt: string): HTMLElement {
  const wrap = el('div', t.actor === 'human' ? 'sender human' : 'sender');
  wrap.append(el('div', 'sender-label', t.actor === 'human' ? '你' : '主控'));
  const bubble = el('div', 'bubble');
  bubble.append(el('div', 'bubble-text', prompt));
  if (prompt.length > LONG_PROMPT_CHARS) {
    bubble.classList.add('long');
    const more = el('button', 'bubble-more');
    const label = el('span', '', '展开全文');
    more.append(label, icon('chevron'));
    bubble.append(more);
    const key = `${taskId}/${t.id}/prompt`;
    toggleable(key, bubble, more);
    const sync = (): void => void (label.textContent = bubble.classList.contains('open') ? '收起' : '展开全文');
    sync();
    const inner = more.onclick;
    more.onclick = (e) => (inner?.call(more, e), sync());
  }
  wrap.append(bubble);
  return wrap;
}

function processNode(taskId: string, t: Turn, running: boolean): HTMLElement {
  const box = el('div', running ? 'process running' : 'process');
  const head = el('button', 'process-head');
  const parts = [running ? '正在思考与执行' : '思考与执行过程'];
  if (t.steps.length) parts.push(`${t.steps.length} 步`);
  const spent = duration(t);
  if (spent && !running) parts.push(spent);
  head.append(el('span', 'process-label', parts.join(' · ')), icon('chevron', 'turn-chev'));
  const body = el('div', 'process-body');
  if (t.thinking?.trim()) body.append(el('div', 'thinking', t.thinking.trim()));
  if (t.steps.length) {
    const list = el('ol', 'steps');
    for (const s of t.steps) {
      const li = el('li', `step ${s.status}`);
      const mark = el('span', 'step-mark');
      if (s.status === 'failed') mark.append(icon('x'));
      else if (s.status === 'started') mark.append(el('span', 'spinner'));
      else mark.append(icon('check'));
      li.append(mark);
      const text = el('span', 'step-text');
      if (s.tool_name) text.append(el('span', 'step-tool', s.tool_name));
      text.append(document.createTextNode(s.summary));
      li.append(text);
      list.append(li);
    }
    body.append(list);
  }
  box.append(head, body);
  toggleable(`${taskId}/${t.id}/process`, box, head);
  return box;
}

function filesNode(files: string[]): HTMLElement {
  const row = el('div', 'files');
  for (const f of files.slice(0, 12)) {
    const chip = el('span', 'file-chip');
    chip.title = f;
    chip.append(icon('file'), el('span', 'ellipsis', f.split(/[\\/]/).pop() || f));
    row.append(chip);
  }
  if (files.length > 12) row.append(el('span', 'file-chip more', `+${files.length - 12}`));
  return row;
}

function turnNode(taskId: string, t: Turn, prompt: string, live: boolean): HTMLElement {
  const box = el('section', 'turn');
  if (prompt) box.append(senderNode(taskId, t, prompt));
  const reply = el('div', 'reply');
  const running = !t.completed_at && !t.interrupted && !t.error && live;
  if (t.thinking?.trim() || t.steps.length) reply.append(processNode(taskId, t, running));
  const text = (t.completed_at ? t.final_text || t.streaming_text : t.streaming_text || t.final_text).trim();
  if (text) reply.append(richText(text));
  else if (running && !t.steps.length && !t.thinking) reply.append(el('div', 'shimmer', '思考中…'));
  if (t.files.length) reply.append(filesNode(t.files));
  if (t.error) reply.append(el('div', 'reply-error', t.error));
  if (t.interrupted) reply.append(el('div', 'reply-note', '本轮已中断'));
  if (reply.childElementCount) box.append(reply);
  return box;
}

const WAVE_NS = 'http://www.w3.org/2000/svg';
function waveLine(): SVGSVGElement {
  const svg = document.createElementNS(WAVE_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 120 8');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'unsynced-wave');
  const path = document.createElementNS(WAVE_NS, 'path');
  path.setAttribute('d', 'M0 4 Q 7.5 1.2 15 4 T 30 4 T 45 4 T 60 4 T 75 4 T 90 4 T 105 4 T 120 4');
  svg.append(path);
  return svg;
}

function unsyncedDivider(): HTMLElement {
  const row = el('div', 'unsynced-divider');
  row.append(waveLine(), el('span', 'unsynced-label', '以下对话信息主控暂未同步'), waveLine());
  return row;
}

function renderTimeline(d: Detail): void {
  const live = ACTIVE.includes(d.task.state);
  const firstUnsynced = d.first_unsynced_turn_id ?? null;
  const key = JSON.stringify([d.task.task_id, d.initial_prompt, d.turns, live, firstUnsynced]);
  if (signatures.get(timelineEl) === key) return;
  const switched = timelineEl.dataset.task !== d.task.task_id;
  const pinned = timelineEl.scrollHeight - timelineEl.scrollTop - timelineEl.clientHeight < 48;
  const keep = timelineEl.scrollTop;
  timelineEl.dataset.task = d.task.task_id;
  paint(timelineEl, key, () => {
    const id = d.task.task_id;
    const out: Node[] = [];
    if (d.turns.length === 0) {
      const ghost: Turn = { id: 'initial', actor: 'orchestrator', prompt: d.initial_prompt, steps: [], streaming_text: '', final_text: '', files: [], started_at: '', completed_at: null, interrupted: false, error: null };
      if (d.initial_prompt) out.push(turnNode(id, ghost, d.initial_prompt, false));
      out.push(el('div', live ? 'shimmer' : 'quiet', live ? '子代理准备中…' : '还没有可显示的过程。'));
    }
    d.turns.forEach((t, i) => {
      if (firstUnsynced && t.id === firstUnsynced) out.push(unsyncedDivider());
      // 首轮主控指令只在气泡里出现一次；轮次里没带就用 initial_prompt 补
      const prompt = t.prompt || (i === 0 && t.actor === 'orchestrator' ? d.initial_prompt : '');
      out.push(turnNode(id, t, prompt, live && i === d.turns.length - 1));
    });
    return out;
  });
  timelineEl.scrollTop = pinned || switched ? timelineEl.scrollHeight : keep;
}

// ───────────── 底部：唯一输入框 ─────────────

async function syncToMaster(id: string): Promise<void> {
  const r = await call<{ sync_message: string }>('app_sync_to_master', { task_id: id });
  const content = [{ type: 'text' as const, text: r.sync_message }];
  const host = app.getHostCapabilities();
  try {
    if (host?.message && !(await app.sendMessage({ role: 'user', content })).isError) return toast('已同步给主控');
    if (host?.updateModelContext) {
      await app.updateModelContext({ content });
      return toast('已同步给主控，回到对话发一句“继续”即可');
    }
  } catch {
    // 同步本身已成功，只是通知不到主控
  }
  toast('已同步。请回到主控对话告诉它继续', 'ok');
}

interface ComposerMode {
  canChat: boolean;
  placeholder: string;
  action?: { label: string; ico: string; tool: string };
}

function composerMode(task: TaskView): ComposerMode {
  const replying = task.state === 'working' && task.takeover_channel === 'panel';
  if (replying) return { canChat: false, placeholder: '正在思考回复…', action: { label: '停止', ico: 'stop', tool: 'app_abort' } };
  if (task.state === 'working' || task.state === 'starting') return { canChat: false, placeholder: LOCK_TEXT, action: { label: '中止', ico: 'stop', tool: 'app_panel_takeover' } };
  if (task.state === 'idle' || task.state === 'takeover_done') return { canChat: true, placeholder: `继续和「${taskName(task)}」聊…  Enter 发送 · Shift+Enter 换行` };
  if (task.state === 'paused_round_limit' || task.state === 'quota_exhausted') {
    return { canChat: false, placeholder: '任务已暂停。可在上方继续，或接过来直接聊。', action: { label: '接过来聊', ico: 'arrow', tool: 'app_panel_takeover' } };
  }
  if (task.state === 'handing_off') return { canChat: false, placeholder: '正在交接…' };
  if (task.state === 'takeover') return { canChat: false, placeholder: '你正在原生终端里和它对话；退出终端后可回到这里继续。' };
  if (task.state === 'detached') return { canChat: false, placeholder: '这个会话已转到原生终端。' };
  if (task.state === 'failed') return { canChat: false, placeholder: '会话没有建立起来，暂时无法对话。' };
  return { canChat: false, placeholder: '当前状态暂不可对话。' };
}

function renderComposer(d: Detail): void {
  const task = d.task;
  const id = task.task_id;
  const mode = composerMode(task);
  const unsynced = d.unsynced_human_turns ?? task.unsynced_human_turns ?? 0;
  const canSync = unsynced > 0 || task.state === 'takeover_done';
  const replying = task.state === 'working' && task.takeover_channel === 'panel';

  if (inputEl.dataset.task !== id) {
    inputEl.dataset.task = id;
    inputEl.value = drafts.get(id) ?? '';
    autosize();
  }
  const becameChat = mode.canChat && !lastCanChat;
  lastCanChat = mode.canChat;
  inputEl.disabled = !mode.canChat;
  inputEl.placeholder = mode.placeholder;
  boxEl.classList.toggle('locked', !mode.canChat);
  if (mode.canChat && !acting && wantComposerFocus && dialogEl.hidden && menuFor === null && modelPopFor === null) {
    if (becameChat) wantComposerFocus = false;
    if (becameChat || document.activeElement !== inputEl) {
      window.requestAnimationFrame(() => {
        if (!inputEl.disabled && dialogEl.hidden && menuFor === null && modelPopFor === null) inputEl.focus({ preventScroll: true });
      });
    }
  }

  const siblings = siblingsRunning(task);
  conflictEl.hidden = siblings.length === 0;
  if (siblings.length) {
    const names = siblings.slice(0, 2).map((s) => `「${taskName(s)}」`).join('');
    conflictEl.replaceChildren(el('span', 'conflict-dot'), el('span', 'ellipsis', `同目录还有 ${names}${siblings.length > 2 ? ` 等 ${siblings.length} 个` : ''}在跑，注意别互相覆盖文件`));
  }

  paint(actionsEl, JSON.stringify([id, mode.action, mode.canChat, canSync, unsynced, replying, acting]), () => {
    const out: Node[] = [];
    if (canSync) {
      const sync = el('button', 'btn sync');
      sync.title = '把你和它的私聊结论交给主控继续';
      sync.append(icon('sync'), el('span', '', '同步给主控'));
      if (unsynced > 0) sync.append(el('span', 'pill', `${unsynced} 轮`));
      sync.disabled = acting || replying;
      sync.onclick = () => void act(() => syncToMaster(id));
      out.push(sync);
    }
    if (mode.action) {
      const { label, ico, tool } = mode.action;
      out.push(pillButton(label, ico, () => run(tool, id), 'small quiet'));
    } else {
      out.push(sendEl);
    }
    return out;
  });
  sendEl.disabled = !mode.canChat || acting || inputEl.value.trim() === '';
}

function autosize(): void {
  inputEl.style.height = 'auto';
  inputEl.style.height = `${Math.min(inputEl.scrollHeight, 168)}px`;
}

function send(): void {
  const id = inputEl.dataset.task;
  const message = inputEl.value.trim();
  if (!id || !message || inputEl.disabled || acting || readonly()) return;
  wantComposerFocus = true;
  void act(async () => {
    await call('app_human_turn', { task_id: id, message });
    drafts.delete(id);
    if (inputEl.dataset.task === id) {
      inputEl.value = '';
      autosize();
    }
  });
}

// ───────────── 骨架与启动 ─────────────

const headerEl = el('header', 'head');
const alertsEl = el('div', 'alerts');
const timelineEl = el('div', 'timeline');
const toastEl = el('div', 'toast');
const conflictEl = el('div', 'conflict');
const inputEl = el('textarea', 'input');
const actionsEl = el('div', 'composer-actions');
const sendEl = el('button', 'send');
const boxEl = el('div', 'composer-box');
const composerEl = el('div', 'composer');
const readonlyEl = el('div', 'readonly');
const emptyEl = el('div', 'empty');
const mainEl = el('main', 'main');
const listEl = el('aside', 'list');
const menuEl = el('div', 'menu');
const modelPopEl = el('div', 'model-pop');
const dialogEl = el('div', 'overlay');

toastEl.hidden = true;
toastEl.setAttribute('role', 'status');
menuEl.hidden = true;
menuEl.setAttribute('role', 'menu');
modelPopEl.hidden = true;
modelPopEl.setAttribute('role', 'dialog');
dialogEl.hidden = true;
sendEl.title = '发送（Enter）';
sendEl.setAttribute('aria-label', '发送');
sendEl.append(icon('send'));
inputEl.rows = 1;
inputEl.maxLength = 20_000;
inputEl.oninput = () => {
  if (inputEl.dataset.task) drafts.set(inputEl.dataset.task, inputEl.value);
  sendEl.disabled = inputEl.disabled || acting || inputEl.value.trim() === '';
  autosize();
};
inputEl.onkeydown = (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  send();
};
sendEl.onclick = send;
boxEl.append(inputEl, actionsEl);
composerEl.append(conflictEl, boxEl);
readonlyEl.append(icon('eye'), el('span', '', '全局只读总览 · 到对应对话的 AgentHub 面板里才能聊天与操作'));
mainEl.append(emptyEl, headerEl, alertsEl, timelineEl, toastEl, composerEl, readonlyEl);
document.getElementById('root')!.replaceChildren(mainEl, listEl);
document.body.append(menuEl, modelPopEl, dialogEl);

document.addEventListener('pointerdown', (e) => {
  const target = e.target as Element | null;
  if (menuFor !== null && !menuEl.contains(target) && !target?.closest('.kebab')) closeMenu();
  if (modelPopFor !== null && !modelPopEl.contains(target) && !target?.closest('.meta-model-btn')) closeModelPop();
  if (wantComposerFocus && target && !boxEl.contains(target)) wantComposerFocus = false;
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!dialogEl.hidden) {
    dialogEl.hidden = true;
    dialogEl.replaceChildren();
  } else if (modelPopFor !== null) closeModelPop();
  else closeMenu();
});
window.addEventListener('resize', () => (closeMenu(), closeModelPop()));
listEl.addEventListener('scroll', closeMenu, { passive: true });

function renderEmpty(): void {
  const key = JSON.stringify([daemonError, selected, ready]);
  paint(emptyEl, key, () => {
    const mark = el('div', 'empty-mark');
    mark.append(icon(daemonError ? 'alert' : 'spark'));
    if (daemonError) return [mark, el('div', 'empty-title', '暂时连不上'), el('div', 'empty-sub', daemonError)];
    if (!ready || selected) return [el('div', 'shimmer', '读取中…')];
    return [mark, el('div', 'empty-title', '还没有子代理'), el('div', 'empty-sub', '让主控派一个任务，它会出现在这里。')];
  });
}

function render(): void {
  document.body.classList.toggle('is-readonly', readonly());
  renderList();
  const d = detail && detail.task.task_id === selected && !daemonError ? detail : null;
  emptyEl.hidden = d !== null;
  if (!d) renderEmpty();
  headerEl.hidden = timelineEl.hidden = d === null;
  composerEl.hidden = d === null || readonly();
  readonlyEl.hidden = d === null || !readonly();
  if (!d) {
    alertsEl.hidden = true;
    return;
  }
  renderHeader(d.task);
  renderAlerts(d.task);
  renderTimeline(d);
  if (!readonly()) renderComposer(d);
}

function preselect(value: unknown): void {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  select(String(value).replace(/^#/, ''));
}

function begin(): void {
  if (ready) return;
  ready = true;
  window.clearTimeout(timer);
  void poll();
}

app.ontoolinput = (params) => preselect(params.arguments?.task_id);
app.ontoolresult = (result) => {
  const data = result.structuredContent as { selected_task_id?: unknown; scope_id?: unknown } | undefined;
  const next = typeof data?.scope_id === 'string' ? data.scope_id : '';
  if (next !== scopeId) {
    scopeId = next;
    tasks = [];
    selected = null;
    detail = null;
  }
  scopeMode = scopeId ? 'conversation' : 'global';
  preselect(data?.selected_task_id);
  if (ready) void poll();
  else begin();
};
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void poll();
});

render();
void connect().then(() => {
  // 面板被内联在聊天里时给一个固定高度；在侧边栏里由宿主决定尺寸
  if (app.getHostContext()?.displayMode === 'inline') {
    document.documentElement.style.height = `${INLINE_HEIGHT_PX}px`;
    void app.sendSizeChanged({ height: INLINE_HEIGHT_PX });
  }
  // 正常情况下 open_panel 的结果会先到（带 scope_id）；宿主没转发结果时兜底按全局只读打开
  timer = window.setTimeout(begin, SCOPE_WAIT_MS);
});
