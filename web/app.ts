// 蓝图 #25 · 极简状态页（requirements §5.3 严格 5 块）：
// ① 最近活动任务列表（分组置顶 + 分页）② 折叠式实时事件流 ③ 底部文件改动 / 可能冲突条
// ④ 按许可矩阵动态显示的顶部操作栏 ⑤ 极简设置抽屉。
// 不做：归档分组、网页内聊天、Diff 审阅器、多账号切换。所有外部文本一律 textContent，绝不拼 innerHTML。

import {
  ApiError,
  actionsFor,
  connectUi,
  getConfig,
  listTasks,
  mergeHistory,
  patchConfig,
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

const GROUPS: Array<{ title: string; match: (t: TaskView) => boolean }> = [
  { title: '异常待处理', match: (t) => ['failed', 'quota_exhausted', 'paused_round_limit'].includes(t.state) || t.stalled_warning },
  { title: '运行中', match: (t) => t.state === 'starting' || t.state === 'working' },
  { title: '接手中 / 待交还', match: (t) => ['handing_off', 'takeover', 'takeover_done', 'detached'].includes(t.state) },
  { title: '空闲', match: () => true },
];

const STATE_TEXT: Record<string, string> = {
  starting: '启动中',
  working: '运行中',
  idle: '空闲',
  paused_round_limit: '已暂停（达往返上限）',
  quota_exhausted: '额度用尽',
  handing_off: '交接中',
  takeover: '接手中',
  takeover_done: '接手结束·待交还',
  detached: '已彻底接管',
  failed: '启动失败',
};

function dotColor(t: TaskView): string {
  if (t.state === 'failed' || t.state === 'quota_exhausted' || t.possible_conflicts.length > 0) return 'red';
  if (t.stalled_warning || t.state === 'paused_round_limit') return 'yellow';
  if (t.state === 'working' || t.state === 'starting') return 'green';
  return 'gray';
}

function renderList(): void {
  const root = $('task-groups');
  root.replaceChildren();
  const sorted = [...tasks.values()].sort((a, b) => (a.last_activity_at < b.last_activity_at ? 1 : -1));
  const placed = new Set<string>();
  for (const g of GROUPS) {
    const items = sorted.filter((t) => !placed.has(t.task_id) && g.match(t));
    if (items.length === 0) continue;
    const box = el('div', 'group');
    box.append(el('h3', '', `${g.title}（${items.length}）`));
    for (const t of items) {
      placed.add(t.task_id);
      const row = el('div', `task${t.task_id === selected ? ' selected' : ''}`);
      row.append(el('span', `dot ${dotColor(t)}`), el('span', 'name', `${t.display_id} ${t.name}`), el('span', 'badge', t.harness));
      const meta = [STATE_TEXT[t.state] ?? t.state, t.owner_label ?? '', `已运行 ${since(t.created_at)}`].filter(Boolean).join(' · ');
      row.append(el('span', 'meta', meta));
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
  $('d-title').textContent = `${t.display_id} ${t.name} · ${t.harness}${t.model ? ` · ${t.model}` : ''}`;
  $('d-state').textContent = `${STATE_TEXT[t.state] ?? t.state}${t.detach_mode ? '（彻底接管）' : ''}${t.stalled_warning ? ' · ⚠ 长时间无活动' : ''} · ${t.cwd}`;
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
  for (const a of actionsFor(t.state, t.detach_mode)) {
    const b = el('button', a.kind ?? '', a.label) as HTMLButtonElement;
    b.type = 'button';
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
  turn_completed: '回合结束',
  turn_failed: '回合失败',
  handback_completed: '已交还给主控',
  user_takeover: '用户接手',
  user_detached: '用户彻底接管',
  claimed: '已被其他对话认领',
  watchdog_timeout: '长时间无活动（看门狗告警）',
  round_limit_reached: '达到无人值守往返上限，已暂停',
  quota_exhausted: '额度用尽',
  interrupted_by_restart: 'Daemon 重启打断了当前回合',
  interrupted_by_stop: 'agenthub stop 中止了当前回合',
  resumed_by_user: '用户已放行',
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
  if (e.conflict_files?.length) d.append(el('pre', '', `可能冲突：\n${e.conflict_files.join('\n')}`));
  li.append(d);
  return li;
}

function workItem(g: Extract<StreamItem, { kind: 'work' }>): HTMLElement {
  const li = el('li');
  const d = el('details');
  const secs = Math.max(1, Math.round((g.lastAt - g.startedAt) / 1000));
  const last = g.activities.at(-1)?.summary ?? (g.textTail ? '正在输出…' : '工作中…');
  d.append(el('summary', '', `Worked for ${secs}s › ${last}`));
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
  summary.textContent = `改动文件 ${t.touched_files_count}${conflicts.size ? ` · ⚠ 可能冲突 ${conflicts.size}` : ''}`;
  summary.className = conflicts.size ? 'has-conflict' : '';
  const list = $('files-list');
  list.replaceChildren();
  const files = [...new Set([...t.possible_conflicts, ...t.touched_files])];
  for (const f of files) list.append(el('li', conflicts.has(f) ? 'conflict' : '', conflicts.has(f) ? `${f}（可能冲突）` : f));
}

// ───────────────────────────── 实时推送 ─────────────────────────────

function onUi(m: UiMessage): void {
  if (m.kind === 'task_updated') {
    tasks.set(m.task.task_id, m.task);
    renderList();
    if (m.task.task_id === selected) renderDetail();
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
  void runAction(selected, { label: '交还给主控', action: 'handback', body: note ? { human_note: note } : {} });
};

connectUi(onUi, (up) => {
  const c = $('conn');
  c.textContent = up ? '实时连接正常' : '实时连接已断开，正在重连…';
  c.className = `conn ${up ? 'ok' : 'down'}`;
  if (up) {
    // 每次（重）连上都重新拉一遍列表与当前任务的历史，补上断线期间错过的变化
    loadedHistory.clear();
    void loadMore(true);
    if (selected) void select(selected);
  }
});
setInterval(() => renderList(), 30_000); // 刷新“已运行 X 分钟”
