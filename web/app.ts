// 蓝图 #25 · 极简状态页（requirements §5.3 严格 5 块）：
// ① 最近活动任务列表（分组置顶 + 分页）② 折叠式实时事件流 ③ 底部文件改动 / 可能冲突条
// ④ 按状态动态显示的顶部操作栏 ⑤ 极简设置抽屉。
// 不做：归档分组、网页内聊天、Diff 审阅器、多账号切换。所有外部文本一律 textContent，绝不拼 innerHTML。
// 悬停提示：任意带 data-tip 的元素停 1 秒后在鼠标旁弹出说明（文案与计时在 api.ts）。

import {
  ApiError,
  CONFLICT_TIP,
  CONN_TIP_DOWN,
  CONN_TIP_UP,
  GROUPS,
  STALLED_TIP,
  STATE_LABELS,
  STATE_TIPS,
  TAKEOVER_HINT,
  TAKEOVER_HINT_TIP,
  actionTip,
  actionsFor,
  connectUi,
  createHoverTip,
  dotInfo,
  getConfig,
  listTasks,
  mergeHistory,
  patchConfig,
  placeTip,
  taskAction,
  taskEvents,
  type ActionButton,
  type EventView,
  type StreamItem,
  type TaskView,
  type UiMessage,
} from './api.js';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const tasks = new Map<string, TaskView>();
let nextBefore: string | null = null;
let selected: string | null = null;

/** 每个任务的事件流：历史事件 + 实时活动分组。 */
const streams = new Map<string, StreamItem[]>();
/** 已拉过历史的任务（不能用 streams.has 判断：点选前先收到的实时推送也会建流）。 */
const loadedHistory = new Set<string>();

// ───────────────────────────── ① 任务列表 ─────────────────────────────

function renderList(): void {
  const root = $('task-groups');
  root.replaceChildren();
  const sorted = [...tasks.values()].sort((a, b) => (a.last_activity_at < b.last_activity_at ? 1 : -1));
  const placed = new Set<string>();
  for (const g of GROUPS) {
    const items = sorted.filter((t) => !placed.has(t.task_id) && g.match(t));
    if (items.length === 0) continue;
    const box = el('div', 'group');
    const head = el('h3');
    head.append(el('span', `dot ${g.color}`), `${g.title}（${items.length}）`);
    box.append(tip(head, g.tip));
    for (const t of items) {
      placed.add(t.task_id);
      const row = el('div', `task${t.task_id === selected ? ' selected' : ''}`);
      const dot = dotInfo(t);
      row.append(tip(el('span', `dot ${dot.color}`), dot.tip), el('span', 'name', `${t.display_id} ${t.name}`), el('span', 'badge', t.harness));
      const meta = el('span', 'meta');
      const rest = [t.owner_label ?? '', `已运行 ${since(t.created_at)}`].filter(Boolean).join(' · ');
      meta.append(stateLabel(t.state), ` · ${rest}`);
      if (t.possible_conflicts.length > 0) meta.append(' · ', tip(el('span', 'conflict-mark', '⚠ 文件可能冲突'), CONFLICT_TIP));
      row.append(meta);
      row.onclick = () => void select(t.task_id);
      box.append(row);
    }
    root.append(box);
  }
  $('load-more').hidden = nextBefore === null;
}

async function loadMore(reset = false): Promise<void> {
  try {
    if (reset) {
      tasks.clear();
      nextBefore = null;
    }
    const page = await listTasks(nextBefore ?? undefined);
    for (const t of page.tasks) tasks.set(t.task_id, t);
    nextBefore = page.next_before;
    renderList();
    if (selected) renderDetail();
  } catch (err) {
    banner(`读取任务列表失败：${(err as Error).message}`);
  }
}

// ───────────────────────────── ④ 操作栏 + ② 事件流 + ③ 文件条 ─────────────────────────────

async function select(id: string): Promise<void> {
  selected = id;
  $('handback-box').hidden = true;
  renderList();
  renderDetail();
  if (!loadedHistory.has(id)) {
    try {
      const { events } = await taskEvents(id);
      loadedHistory.add(id);
      streams.set(id, mergeHistory(events, streams.get(id) ?? [])); // 按 seq 去重，保留未结束的 work 分组
      if (selected === id) renderStream();
    } catch (err) {
      banner(`读取事件失败：${(err as Error).message}`);
    }
  }
}

function renderDetail(): void {
  const t = selected ? tasks.get(selected) : undefined;
  $('empty').hidden = Boolean(t);
  $('task-detail').hidden = !t;
  if (!t) return;
  $('d-title').textContent = `${t.display_id} ${t.name} · ${[t.harness, t.model, t.effort].filter(Boolean).join(' · ')}`;
  const state = $('d-state');
  state.replaceChildren(stateLabel(t.state));
  if (t.stalled_warning) state.append(' · ', tip(el('span', '', '⚠ 长时间无活动'), STALLED_TIP));
  state.append(` · ${t.cwd}`);
  const errBox = $('d-error');
  errBox.hidden = !t.last_error;
  errBox.textContent = t.last_error ?? '';
  renderActions(t);
  renderStream();
  renderFiles(t);
}

function renderActions(t: TaskView): void {
  const box = $('actions');
  box.replaceChildren();
  const actions = actionsFor(t.state);
  // 任务状态变了、已经不能读回时收起备注确认条
  if (!actions.some((a) => a.needsNote)) $('handback-box').hidden = true;
  if (t.state === 'handing_off' || t.state === 'takeover') box.append(tip(el('span', 'hint', TAKEOVER_HINT), TAKEOVER_HINT_TIP));
  for (const a of actions) {
    const b = el('button', a.kind ?? '', a.label) as HTMLButtonElement;
    b.type = 'button';
    tip(b, actionTip(t.state, a));
    b.onclick = () => (a.needsNote ? openHandback() : void runAction(t.task_id, a, b));
    box.append(b);
  }
}

async function runAction(id: string, a: ActionButton, button?: HTMLButtonElement): Promise<void> {
  if (button) button.disabled = true;
  try {
    await taskAction(id, a.action, a.body ?? {});
    clearBanner();
  } catch (err) {
    banner(`${a.label}失败：${err instanceof ApiError ? err.message : String(err)}`);
  } finally {
    if (button) button.disabled = false;
  }
}

function openHandback(): void {
  $('handback-box').hidden = false;
  ($('handback-note') as HTMLInputElement).focus();
}

function renderStream(): void {
  const list = $('stream');
  list.replaceChildren();
  const items = selected ? (streams.get(selected) ?? []) : [];
  for (const item of items) list.append(item.kind === 'event' ? eventItem(item.event) : workItem(item));
  list.scrollTop = list.scrollHeight;
}

const EVENT_TEXT: Record<string, string> = {
  turn_completed: '这一轮干完了',
  human_message: '你在面板里说了一句',
  turn_failed: '这一轮出错了',
  handback_completed: '已交给主控继续',
  user_takeover: '你点开亲自聊了',
  user_detached: '你点开亲自聊了',
  claimed: '换了一个主控对话来管它',
  watchdog_timeout: '好一会儿没动静',
  round_limit_reached: '自动来回到上限，已暂停',
  quota_exhausted: '额度用尽',
  interrupted_by_restart: 'AgentHub 重启，打断了这一轮',
  interrupted_by_stop: 'AgentHub 退出，打断了这一轮',
  resumed_by_user: '你让主控继续了',
  failed: '启动失败',
};

function eventItem(e: EventView): HTMLElement {
  const li = el('li', ['turn_failed', 'failed', 'quota_exhausted', 'watchdog_timeout'].includes(e.type) ? 'event-bad' : 'event-turn');
  const d = el('details');
  const extra = e.error ?? (e.reply_text ? oneLine(e.reply_text) : '');
  d.append(el('summary', '', `${time(e.timestamp)} ${EVENT_TEXT[e.type] ?? e.type}${extra ? ` — ${extra}` : ''} ›`));
  if (e.human_note) d.append(el('pre', '', `用户备注：${e.human_note}`));
  if (e.reply_text) d.append(el('pre', '', e.reply_text + (e.truncated ? '\n…（已截断，完整内容见 transcript）' : '')));
  if (e.error) d.append(el('pre', '', e.error));
  if (e.conflict_files?.length) d.append(tip(el('pre', '', `可能冲突：\n${e.conflict_files.join('\n')}`), CONFLICT_TIP));
  li.append(d);
  return li;
}

function workItem(g: Extract<StreamItem, { kind: 'work' }>): HTMLElement {
  const li = el('li');
  const d = el('details');
  const secs = Math.max(1, Math.round((g.lastAt - g.startedAt) / 1000));
  const last = g.activities.at(-1)?.summary ?? (g.textTail ? '正在输出…' : '工作中…');
  d.append(el('summary', '', `干了 ${secs} 秒 › ${last}`));
  for (const a of g.activities) {
    d.append(el('div', `act${a.status === 'failed' ? ' failed' : ''}`, `${a.summary}${a.detail ? `  ${a.detail}` : ''}`));
  }
  if (g.textTail) d.append(el('pre', '', g.textTail));
  li.append(d);
  return li;
}

function renderFiles(t: TaskView): void {
  const conflicts = new Set(t.possible_conflicts);
  const summary = $('files-summary');
  summary.textContent = `改动文件 ${t.touched_files_count}${conflicts.size ? ` · ⚠ 文件可能冲突 ${conflicts.size}` : ''}`;
  summary.className = conflicts.size ? 'has-conflict' : '';
  tip(summary, conflicts.size ? '有文件可能和别的子代理改撞了（只是提醒）；点开看清单，提交前人工核对。' : '这个任务改过的文件；点一下展开清单。');
  const list = $('files-list');
  list.replaceChildren();
  const files = [...new Set([...t.possible_conflicts, ...t.touched_files])];
  for (const f of files) {
    const li = el('li', conflicts.has(f) ? 'conflict' : '', conflicts.has(f) ? `${f}（可能冲突）` : f);
    list.append(conflicts.has(f) ? tip(li, CONFLICT_TIP) : li);
  }
}

// ───────────────────────────── 实时推送 ─────────────────────────────

function onUi(m: UiMessage): void {
  if (m.kind === 'task_updated') {
    tasks.set(m.task.task_id, m.task);
    renderList();
    if (m.task.task_id === selected) renderDetail();
    return;
  }
  if (m.kind === 'task_deleted') {
    tasks.delete(m.task_id);
    streams.delete(m.task_id);
    if (m.task_id === selected) selected = null;
    renderList();
    renderDetail();
    return;
  }
  const id = m.kind === 'hub_event' ? m.event.task_id : m.task_id;
  const items = streams.get(id) ?? [];
  if (!streams.has(id)) streams.set(id, items);
  if (m.kind === 'hub_event') {
    items.push({ kind: 'event', event: m.event });
  } else {
    let g = items.at(-1);
    if (!g || g.kind !== 'work') {
      g = { kind: 'work', startedAt: Date.now(), lastAt: Date.now(), activities: [], textTail: '' };
      items.push(g);
    }
    g.lastAt = Date.now();
    if (m.kind === 'activity') g.activities.push({ summary: m.summary, status: m.status, detail: m.detail });
    else g.textTail = (g.textTail + m.text).slice(-600);
  }
  if (id === selected) renderStream();
}

// ───────────────────────────── ⑤ 设置抽屉 ─────────────────────────────

async function openSettings(): Promise<void> {
  try {
    const c = await getConfig();
    ($('s-wrapper') as HTMLTextAreaElement).value = c.authWrapperPrompt;
    ($('s-watchdog') as HTMLInputElement).value = String(c.watchdogMinutes);
    ($('s-rounds') as HTMLInputElement).value = String(c.autoRoundLimit);
    ($('s-idle') as HTMLInputElement).value = String(c.idleRecycleMinutes);
    ($('s-autoopen') as HTMLInputElement).checked = c.autoOpenUiOnSpawn;
    ($('s-login') as HTMLInputElement).checked = c.launchAtLogin;
    $('s-msg').hidden = true;
    $('settings').hidden = false;
  } catch (err) {
    banner(`读取设置失败：${(err as Error).message}`);
  }
}

async function saveSettings(): Promise<void> {
  const msg = $('s-msg');
  try {
    await patchConfig({
      authWrapperPrompt: ($('s-wrapper') as HTMLTextAreaElement).value,
      watchdogMinutes: Number(($('s-watchdog') as HTMLInputElement).value),
      autoRoundLimit: Number(($('s-rounds') as HTMLInputElement).value),
      idleRecycleMinutes: Number(($('s-idle') as HTMLInputElement).value),
      autoOpenUiOnSpawn: ($('s-autoopen') as HTMLInputElement).checked,
      launchAtLogin: ($('s-login') as HTMLInputElement).checked,
    });
    $('settings').hidden = true;
  } catch (err) {
    msg.hidden = false;
    msg.textContent = `保存失败：${(err as Error).message}`;
  }
}

// ───────────────────────────── 小工具与启动 ─────────────────────────────

function el(tag: string, cls = '', text?: string): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function tip<T extends HTMLElement>(e: T, text: string | undefined): T {
  if (text) e.dataset.tip = text;
  return e;
}

function stateLabel(state: TaskView['state']): HTMLElement {
  return tip(el('span', 'state-label', STATE_LABELS[state] ?? state), STATE_TIPS[state]);
}

// ───────────────────────────── 悬停提示 ─────────────────────────────

function tipOf(target: unknown): string | null {
  return target instanceof Element ? (target.closest<HTMLElement>('[data-tip]')?.dataset.tip ?? null) : null;
}

function installHoverTips(): void {
  const box = $('tip');
  const hover = createHoverTip({
    show(text, x, y) {
      box.textContent = text;
      box.style.left = '0px'; // 先归位再量尺寸，避免上次靠右的位置把框挤窄
      box.style.top = '0px';
      box.hidden = false;
      const r = box.getBoundingClientRect();
      const p = placeTip(x, y, r.width, r.height, document.documentElement.clientWidth, document.documentElement.clientHeight);
      box.style.left = `${p.left}px`;
      box.style.top = `${p.top}px`;
    },
    hide() {
      box.hidden = true;
    },
    tipAt: (x, y) => tipOf(document.elementFromPoint(x, y)),
    setTimer: (fn, ms) => window.setTimeout(fn, ms),
    clearTimer: (id) => window.clearTimeout(id),
  });
  document.addEventListener('mousemove', (e) => hover.move(e.clientX, e.clientY), { passive: true });
  document.addEventListener('mouseover', (e) => {
    hover.move(e.clientX, e.clientY);
    hover.over(tipOf(e.target));
  });
  document.documentElement.addEventListener('mouseleave', () => hover.leave());
  window.addEventListener('blur', () => hover.leave());
  // 用户的点击与滚动（滚轮 / 拖滚动条 / 键盘）。不听 scroll：事件流自动滚到底也会触发它
  for (const type of ['mousedown', 'wheel', 'touchstart', 'keydown']) {
    document.addEventListener(type, () => hover.dismiss(), { capture: true, passive: true });
  }
}

function banner(text: string): void {
  const b = $('banner');
  b.textContent = text;
  b.hidden = false;
}

function clearBanner(): void {
  $('banner').hidden = true;
}

function time(iso: string): string {
  return new Date(iso).toLocaleTimeString();
}

function since(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟`;
  return `${Math.round(s / 360) / 10} 小时`;
}

function oneLine(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 80 ? `${t.slice(0, 80)}…` : t;
}

installHoverTips();
$('load-more').onclick = () => void loadMore();
$('open-settings').onclick = () => void openSettings();
$('s-close').onclick = () => ($('settings').hidden = true);
$('s-save').onclick = () => void saveSettings();
$('handback-cancel').onclick = () => ($('handback-box').hidden = true);
$('handback-confirm').onclick = () => {
  if (!selected) return;
  const note = ($('handback-note') as HTMLInputElement).value.trim();
  $('handback-box').hidden = true;
  ($('handback-note') as HTMLInputElement).value = '';
  void runAction(selected, { label: '交给主控继续', action: 'handback', body: note ? { human_note: note } : {} });
};

connectUi(onUi, (up) => {
  const c = $('conn');
  c.textContent = up ? '实时连接正常' : '实时连接已断开，正在重连…';
  c.className = `conn ${up ? 'ok' : 'down'}`;
  tip(c, up ? CONN_TIP_UP : CONN_TIP_DOWN);
  if (up) {
    // 每次（重）连上都重新拉一遍列表与当前任务的历史，补上断线期间错过的变化
    loadedHistory.clear();
    void loadMore(true);
    if (selected) void select(selected);
  }
});
setInterval(() => renderList(), 30_000); // 刷新“已运行 X 分钟”
