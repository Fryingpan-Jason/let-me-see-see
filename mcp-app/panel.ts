// 右侧双列面板：左列是当前子代理的详情与单聊，右列是全部子代理会话。
// 所有后台调用排成一条队（在途最多 1 个 callServerTool）；DOM 分区按内容签名重画，输入框常驻不重建。

import { badge, createApp, dot, el, title, type TaskView } from './common.js';

interface Step {
  tool_name: string | null;
  summary: string;
  status: string;
}
interface Turn {
  id: string;
  actor: 'orchestrator' | 'human';
  prompt: string;
  steps: Step[];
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
  handback_preview: { human_turns: unknown[]; workspace_diff: string[] } | null;
}
interface Snapshot {
  daemon_ok: boolean;
  error?: string;
  tasks?: TaskView[];
}

const POLL_ACTIVE_MS = 2000;
const POLL_IDLE_MS = 5000;
const POLL_HIDDEN_MS = 12_000;
const INLINE_HEIGHT_PX = 560;
const ACTIVE = ['starting', 'working', 'handing_off'];

let tasks: TaskView[] = [];
let detail: Detail | null = null;
let selected: string | null = null;
let daemonError = '';
let notice = '';
let acting = false;
let showArchived = false;
let timer: number | undefined;
let polling = false;
const drafts = new Map<string, string>();
const notes = new Map<string, string>();
const openState = new Map<string, boolean>();
const signatures = new Map<Element, string>();

const { app, connect } = createApp('agenthub-panel', false);

// ───────────── 后台调用（严格串行） ─────────────

let chain: Promise<unknown> = Promise.resolve();

function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const next = chain.then(async () => {
    const r = await app.callServerTool({ name, arguments: args });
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
  daemonError = snap.daemon_ok ? '' : '连不上 AgentHub。请在独立终端运行 agenthub start。';
  if (!snap.daemon_ok) return render();
  tasks = snap.tasks ?? [];
  if (!selected || !tasks.some((t) => t.task_id === selected)) selected = defaultSelection();
  const id = selected;
  const fresh = id ? await call<Detail>('app_task_detail', { task_id: id }) : null;
  if (id === selected) detail = fresh; // 请求在路上时用户可能已经换了任务
  render();
}

async function poll(): Promise<void> {
  if (polling) return;
  polling = true;
  window.clearTimeout(timer);
  const before = selected;
  try {
    await refresh();
  } catch (err) {
    notice = (err as Error).message;
    render();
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
  notice = '';
  render();
  try {
    await fn();
  } catch (err) {
    notice = (err as Error).message;
  } finally {
    acting = false;
    render();
    void poll();
  }
}

// ───────────── 右列：任务清单 ─────────────

function groupOf(t: TaskView): string {
  if (t.archived) return '已归档';
  if (t.stalled_warning || ['failed', 'quota_exhausted', 'paused_round_limit'].includes(t.state)) return '需关注';
  if (ACTIVE.includes(t.state)) return '干活中';
  if (['takeover', 'takeover_done', 'detached'].includes(t.state)) return '等你交还';
  return '待命';
}
const GROUPS = ['需关注', '干活中', '等你交还', '待命', '已归档'];

function defaultSelection(): string | null {
  for (const g of GROUPS) {
    const hit = tasks.find((t) => groupOf(t) === g);
    if (hit) return hit.task_id;
  }
  return null;
}

function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

function siblingsRunning(task: TaskView): TaskView[] {
  const norm = (p: string): string => p.replace(/[\\/]+$/, '').toLowerCase();
  return tasks.filter((t) => t.task_id !== task.task_id && ACTIVE.includes(t.state) && norm(t.cwd) === norm(task.cwd));
}

function select(id: string): void {
  if (id === selected) return;
  selected = id;
  detail = null;
  notice = '';
  render();
  void poll();
}

function renderList(): void {
  const rows = GROUPS.map((g) => ({ g, items: tasks.filter((t) => groupOf(t) === g) })).filter((x) => x.items.length > 0);
  const key = JSON.stringify([selected, showArchived, rows.map((r) => [r.g, r.items.map((t) => [t.task_id, t.name, t.state, ago(t.last_activity_at), t.possible_conflicts.length])])]);
  paint(listEl, key, () => {
    const out: Node[] = [];
    for (const { g, items } of rows) {
      const archived = g === '已归档';
      const head = el(archived ? 'button' : 'div', 'group', archived ? `${showArchived ? '⌄' : '›'} ${g} ${items.length}` : g);
      if (archived) head.onclick = () => ((showArchived = !showArchived), render());
      out.push(head);
      if (archived && !showArchived) continue;
      for (const t of items) {
        const row = el('button', t.task_id === selected ? 'row selected' : 'row');
        row.title = `${title(t)}\n${t.cwd}`;
        row.append(dot(t.state, t.stalled_warning), el('span', 'ellipsis grow', title(t)), el('span', 'muted small', `${t.harness} ${ago(t.last_activity_at)}`));
        if (t.possible_conflicts.length > 0) row.append(el('span', 'warn small', '冲突'));
        row.onclick = () => select(t.task_id);
        out.push(row);
      }
    }
    return out;
  });
}

// ───────────── 左列：详情 ─────────────

function paint(host: Element, key: string, build: () => Node[]): void {
  if (signatures.get(host) === key) return;
  signatures.set(host, key);
  host.replaceChildren(...build());
}

function button(label: string, onClick: () => void, className = ''): HTMLButtonElement {
  const b = el('button', `btn ${className}`.trim(), label);
  b.disabled = acting;
  b.onclick = onClick;
  return b;
}

function action(label: string, tool: string, id: string, args: Record<string, unknown> = {}, className = ''): HTMLButtonElement {
  return button(label, () => void act(async () => void (await call(tool, { task_id: id, ...args }))), className);
}

function fold(key: string, summary: string, body: Node[], openByDefault = false): HTMLElement {
  const d = el('details', 'fold');
  d.open = openState.get(key) ?? openByDefault;
  d.ontoggle = () => void openState.set(key, d.open);
  d.append(el('summary', '', summary), ...body);
  return d;
}

function renderHeader(task: TaskView): void {
  const siblings = siblingsRunning(task);
  const key = JSON.stringify([task, siblings.map((s) => s.task_id), acting]);
  paint(headerEl, key, () => {
    const line = el('div', 'head-line');
    line.append(dot(task.state, task.stalled_warning), el('strong', 'ellipsis', title(task)), badge(task));
    if (siblings.length > 0) line.append(el('span', 'chip warn', `同目录还有 ${siblings.map((s) => `#${s.task_id}`).join(' ')} 在跑`));
    else if (task.possible_conflicts.length > 0) line.append(el('span', 'chip warn', `可能冲突 ${task.possible_conflicts.length} 个文件`));
    const id = task.task_id;
    const actions = el('div', 'actions');
    if (task.state === 'paused_round_limit') actions.append(action('继续跑 6 轮', 'app_resume_limit', id, {}, 'primary'));
    if (task.state === 'quota_exhausted') actions.append(action('重试', 'app_retry', id, {}, 'primary'));
    if (['working', 'idle', 'paused_round_limit', 'quota_exhausted', 'takeover_done'].includes(task.state)) {
      actions.append(action('原生终端', 'app_open_terminal', id));
    }
    if (task.state === 'working' || task.state === 'starting') actions.append(action('终止', 'app_abort', id));
    if (task.archived) actions.append(action('取消归档', 'app_archive', id, { archived: false }));
    else if (!ACTIVE.includes(task.state) && task.state !== 'takeover') actions.append(action('归档', 'app_archive', id, { archived: true }));
    const out: Node[] = [line, el('div', 'muted small ellipsis', task.cwd), actions];
    if (task.last_error) out.push(el('div', 'error small', task.last_error));
    return out;
  });
}

function turnNode(taskId: string, t: Turn): HTMLElement {
  const box = el('section', 'turn');
  const who = t.actor === 'human' ? '你' : '主控';
  const spent = t.completed_at ? `用时 ${ago(t.started_at, Date.parse(t.completed_at))}` : '进行中…';
  box.append(el('div', 'muted small', `${who} · ${spent}${t.interrupted ? ' · 已打断' : ''}`));
  if (t.prompt) box.append(el('div', t.actor === 'human' ? 'bubble' : 'quote', t.prompt));
  if (t.steps.length > 0) {
    const list = el('ul', 'steps');
    for (const s of t.steps) {
      const mark = s.status === 'failed' ? '✕ ' : s.status === 'started' ? '… ' : '✓ ';
      list.append(el('li', '', `${mark}${s.tool_name ? `${s.tool_name}：` : ''}${s.summary}`));
    }
    box.append(fold(`${taskId}/${t.id}/steps`, `执行过程（${t.steps.length} 步）`, [list]));
  }
  const reply = t.completed_at ? t.final_text : t.streaming_text;
  if (reply) box.append(el('div', 'reply', reply));
  if (t.error) box.append(el('div', 'error small', t.error));
  if (t.files.length > 0) {
    box.append(fold(`${taskId}/${t.id}/files`, `改动文件（${t.files.length}）`, t.files.map((f) => el('div', 'small file', f))));
  }
  return box;
}

function renderTimeline(d: Detail): void {
  const key = JSON.stringify([d.task.task_id, d.initial_prompt, d.turns]);
  const pinned = timelineEl.scrollHeight - timelineEl.scrollTop - timelineEl.clientHeight < 40;
  const switched = timelineEl.dataset.task !== d.task.task_id;
  if (signatures.get(timelineEl) === key) return;
  timelineEl.dataset.task = d.task.task_id;
  paint(timelineEl, key, () => {
    const out: Node[] = [];
    if (d.initial_prompt) out.push(fold(`${d.task.task_id}/prompt`, '主控指令', [el('div', 'quote', d.initial_prompt)]));
    out.push(...d.turns.map((t) => turnNode(d.task.task_id, t)));
    if (d.turns.length === 0) out.push(el('div', 'muted', '还没有可显示的过程。'));
    return out;
  });
  if (pinned || switched) timelineEl.scrollTop = timelineEl.scrollHeight;
}

// ───────────── 底部：严格单写者控制区 ─────────────

async function handback(id: string): Promise<void> {
  const note = notes.get(id)?.trim();
  const r = await call<{ wake_message: string }>('app_handback', { task_id: id, ...(note ? { human_note: note } : {}) });
  notes.delete(id);
  const content = [{ type: 'text' as const, text: r.wake_message }];
  const host = app.getHostCapabilities();
  try {
    if (host?.message && !(await app.sendMessage({ role: 'user', content })).isError) {
      notice = '已交还，并通知主控继续。';
      return;
    }
    if (host?.updateModelContext) {
      await app.updateModelContext({ content });
      notice = '已交还。回到主控对话发一句“继续”，它就能接上。';
      return;
    }
  } catch {
    // 交还本身已经成功，通知不到主控就退回手动提示
  }
  notice = `已交还。请回到主控对话告诉它：${r.wake_message}`;
}

function renderControls(d: Detail): void {
  const task = d.task;
  const id = task.task_id;
  const panel = task.takeover_channel === 'panel';
  const humanTurnRunning = task.state === 'working' && panel;
  const canChat = task.state === 'idle' || (task.state === 'takeover_done' && panel);
  const canHandback = task.state === 'takeover_done' || task.state === 'detached';
  const preview = d.handback_preview;
  const siblings = siblingsRunning(task);

  paint(barEl, JSON.stringify([id, task.state, panel, acting, preview?.human_turns.length, preview?.workspace_diff.length]), () => {
    if (canHandback) {
      const summary = preview
        ? `你聊了 ${preview.human_turns.length} 轮，改了 ${preview.workspace_diff.length} 个文件`
        : '你在原生终端里接手过这个子代理';
      const note = el('input', 'note');
      note.placeholder = '给主控的备注（可选）';
      note.maxLength = 2000;
      note.value = notes.get(id) ?? '';
      note.oninput = () => void notes.set(id, note.value);
      const row = el('div', 'bar-row');
      row.append(note, button('交给主控继续', () => void act(() => handback(id)), 'primary'));
      return [el('div', 'small', summary), row];
    }
    return [];
  });
  barEl.hidden = !canHandback;

  let reason = '';
  let takeover = '';
  if (humanTurnRunning) reason = '它正在回你…';
  else if (task.state === 'working' || task.state === 'starting') [reason, takeover] = ['主控任务运行中，暂不可插话', '停下来让我聊'];
  else if (task.state === 'handing_off') reason = '正在打开原生终端…';
  else if (task.state === 'takeover') reason = '你正在原生终端里聊；退出终端后可在这里交还';
  else if (task.state === 'takeover_done' && !panel) [reason, takeover] = ['刚才是在原生终端里接手的', '改在面板里聊'];
  else if (task.state === 'paused_round_limit' || task.state === 'quota_exhausted') [reason, takeover] = ['任务已停住', '停下来让我聊'];
  else if (task.state === 'detached') reason = '已彻底接管到原生终端';
  else if (task.state === 'failed') reason = '没有建立会话，无法对话';

  paint(blockedEl, JSON.stringify([id, reason, takeover, acting]), () => {
    const out: Node[] = [el('span', 'muted grow', reason)];
    if (takeover) out.push(action(takeover, 'app_panel_takeover', id, {}, 'primary'));
    if (humanTurnRunning) out.push(action('停下', 'app_abort', id));
    return out;
  });
  blockedEl.hidden = reason === '';

  targetEl.textContent = `发给 ${title(task)}（目录：${task.cwd}）`;
  conflictEl.textContent = siblings.length > 0 ? `⚠ 同目录的 ${siblings.map((s) => `#${s.task_id}`).join(' ')} 正在改文件，小心互相覆盖` : '';
  if (inputEl.dataset.task !== id) {
    inputEl.dataset.task = id;
    inputEl.value = drafts.get(id) ?? '';
  }
  inputEl.disabled = !canChat;
  sendEl.disabled = !canChat || acting || inputEl.value.trim() === '';
  composerEl.hidden = false;
}

function send(): void {
  const id = inputEl.dataset.task;
  const message = inputEl.value.trim();
  if (!id || !message || inputEl.disabled || acting) return;
  void act(async () => {
    await call('app_human_turn', { task_id: id, message });
    drafts.delete(id);
    if (inputEl.dataset.task === id) inputEl.value = '';
  });
}

// ───────────── 骨架与启动 ─────────────

const headerEl = el('header', 'head');
const timelineEl = el('div', 'timeline');
const barEl = el('div', 'handback');
const blockedEl = el('div', 'blocked');
const targetEl = el('div', 'muted small ellipsis');
const conflictEl = el('div', 'warn small');
const inputEl = el('textarea', 'input');
const sendEl = el('button', 'btn primary', '发送');
const composerEl = el('div', 'composer');
const inputRow = el('div', 'bar-row');
const noticeEl = el('div', 'notice small');
const emptyEl = el('div', 'empty muted');
const mainEl = el('main', 'main');
const listEl = el('aside', 'list');

inputEl.rows = 2;
inputEl.maxLength = 20_000;
inputEl.placeholder = 'Enter 发送，Shift+Enter 换行';
inputEl.oninput = () => {
  if (inputEl.dataset.task) drafts.set(inputEl.dataset.task, inputEl.value);
  sendEl.disabled = inputEl.disabled || acting || inputEl.value.trim() === '';
};
inputEl.onkeydown = (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  send();
};
sendEl.onclick = send;
composerEl.hidden = true;
inputRow.append(inputEl, sendEl);
composerEl.append(barEl, blockedEl, targetEl, conflictEl, inputRow);
mainEl.append(emptyEl, headerEl, timelineEl, noticeEl, composerEl);
document.getElementById('root')!.replaceChildren(mainEl, listEl);

function render(): void {
  renderList();
  noticeEl.textContent = daemonError || notice;
  noticeEl.hidden = noticeEl.textContent === '';
  const d = detail && detail.task.task_id === selected && !daemonError ? detail : null;
  emptyEl.hidden = d !== null;
  emptyEl.textContent = daemonError ? '' : selected ? '读取中…' : '还没有子代理。让主控派一个任务试试。';
  headerEl.hidden = timelineEl.hidden = d === null;
  if (!d) {
    composerEl.hidden = true;
    return;
  }
  renderHeader(d.task);
  renderTimeline(d);
  renderControls(d);
}

function preselect(value: unknown): void {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  select(String(value).replace(/^#/, ''));
}

app.ontoolinput = (params) => preselect(params.arguments?.task_id);
app.ontoolresult = (result) => preselect((result.structuredContent as { selected_task_id?: unknown } | undefined)?.selected_task_id);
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
  void poll();
});
