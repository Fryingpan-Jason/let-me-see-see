// 蓝图 #25 · 状态页与 Daemon 的通信层：同源 fetch（免登录；浏览器对非 GET 自动带 Origin，Daemon 据此挡跨站）
// 与 WS /ws/ui 实时推送（断线指数退避重连）。另放可单测的纯逻辑：状态文案与分组、操作栏、悬停提示文案与计时。只用浏览器原生 API，零依赖。

export type TaskState =
  | 'starting' | 'working' | 'idle' | 'paused_round_limit' | 'quota_exhausted'
  | 'handing_off' | 'takeover' | 'takeover_done' | 'detached' | 'failed';

export interface TaskView {
  task_id: string;
  display_id: string;
  name: string;
  harness: string;
  profile: string;
  cwd: string;
  model: string | null;
  effort: string | null;
  state: TaskState;
  session_id: string | null;
  owner_label: string | null;
  detach_mode: boolean;
  stalled_warning: boolean;
  auto_rounds: number;
  last_turn_summary: string;
  last_error: string | null;
  touched_files_count: number;
  touched_files: string[];
  possible_conflicts: string[];
  created_at: string;
  updated_at: string;
  last_activity_at: string;
}

export interface EventView {
  seq: number;
  task_id: string;
  type: string;
  timestamp: string;
  reply_text?: string;
  truncated?: boolean;
  human_note?: string;
  conflict_files?: string[];
  error?: string;
}

export type UiMessage =
  | { kind: 'task_updated'; task: TaskView }
  | { kind: 'task_deleted'; task_id: string }
  | { kind: 'hub_event'; event: EventView }
  | { kind: 'activity'; task_id: string; summary: string; tool_name: string | null; status: string | null; detail: string | null; timestamp: string }
  | { kind: 'text_delta'; task_id: string; text: string };

/** 事件流条目：历史 / 实时事件，或一段实时“工作中”分组（工具活动 + 最近输出）。 */
export interface WorkGroup {
  kind: 'work';
  startedAt: number;
  lastAt: number;
  activities: Array<{ summary: string; status: string | null; detail: string | null }>;
  textTail: string;
}
export type StreamItem = { kind: 'event'; event: EventView } | WorkGroup;

/**
 * 把拉回的历史事件与“点选前已经收到的实时流”合并：历史在前，实时流里与历史 seq 重复的事件去掉，
 * 未结束的 work 分组原样保留在后面。纯函数，便于单测。
 */
export function mergeHistory(history: EventView[], live: StreamItem[]): StreamItem[] {
  const seen = new Set(history.map((e) => e.seq));
  const merged: StreamItem[] = history.map((event) => ({ kind: 'event', event }));
  for (const item of live) {
    if (item.kind === 'event') {
      if (seen.has(item.event.seq)) continue;
      seen.add(item.event.seq);
    }
    merged.push(item);
  }
  return merged;
}

export interface HubConfigView {
  authWrapperPrompt: string;
  watchdogMinutes: number;
  autoRoundLimit: number;
  idleRecycleMinutes: number;
  autoOpenUiOnSpawn: boolean;
  launchAtLogin: boolean;
  [key: string]: unknown;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, json.error ?? `HTTP ${res.status}`);
  return json as T;
}

export function listTasks(before?: string): Promise<{ tasks: TaskView[]; next_before: string | null }> {
  const q = new URLSearchParams({ limit: '30' });
  if (before) q.set('before', before);
  return request('GET', `/api/tasks?${q.toString()}`);
}

export function taskEvents(id: string): Promise<{ events: EventView[] }> {
  return request('GET', `/api/tasks/${encodeURIComponent(id)}/events?limit=200`);
}

export type ActionName = 'handoff' | 'handback' | 'resume-limit' | 'retry' | 'abort';

export function taskAction(id: string, action: ActionName, body: Record<string, unknown> = {}): Promise<{ state: TaskState }> {
  return request('POST', `/api/tasks/${encodeURIComponent(id)}/${action}`, body);
}

export interface ActionButton {
  label: string;
  action: ActionName;
  body?: Record<string, unknown>;
  kind?: 'primary' | 'danger';
  /** [交给主控继续]（读回终端结论时）：先展开可选备注确认条 */
  needsNote?: boolean;
}

const CHAT: ActionButton = { label: '点开亲自聊', action: 'handoff', body: { detach: false } };
const HANDBACK: ActionButton = { label: '交给主控继续', action: 'handback', kind: 'primary', needsNote: true };
const STOP: ActionButton = { label: '停下', action: 'abort', kind: 'danger' };

/**
 * 顶部操作栏。纯函数，便于单测逐个状态对照。
 * - 启动中还没有会话，接不了手，只能停下。
 * - 你在聊：没有按钮（只显示 TAKEOVER_HINT）。
 * - detached（旧数据里的“彻底接管”）与 takeover_done 在界面上同为“已暂停”；状态机只认 detach=true 再开终端。
 */
export function actionsFor(state: TaskState): ActionButton[] {
  switch (state) {
    case 'starting':
      return [STOP];
    case 'working':
      return [CHAT, STOP];
    case 'idle':
      return [CHAT];
    case 'paused_round_limit':
      return [{ label: '交给主控继续', action: 'resume-limit', kind: 'primary' }, CHAT];
    case 'quota_exhausted':
      return [{ label: '重试', action: 'retry', kind: 'primary' }, CHAT];
    case 'takeover_done':
      return [HANDBACK, CHAT];
    case 'detached':
      return [HANDBACK, { ...CHAT, body: { detach: true } }];
    case 'handing_off':
    case 'takeover':
    case 'failed':
      return [];
  }
}

export const TAKEOVER_HINT = '原生终端已打开，聊完直接关掉终端窗口即可';

export const STATE_LABELS: Record<TaskState, string> = {
  starting: '启动中',
  working: '干活中',
  idle: '待命',
  paused_round_limit: '达轮数上限暂停',
  quota_exhausted: '额度用尽',
  handing_off: '正在打开终端',
  takeover: '你在原生终端里聊',
  takeover_done: '已暂停',
  detached: '已暂停',
  failed: '启动失败',
};

type Attention = Pick<TaskView, 'state' | 'stalled_warning' | 'possible_conflicts'>;

export type DotColor = 'red' | 'yellow' | 'green' | 'blue' | 'orange' | 'white';

export interface TaskGroup {
  title: string;
  color: DotColor;
  tip: string;
  match: (t: Attention) => boolean;
}

/** 左侧列表分组，按顺序取第一个匹配的。 */
export const GROUPS: readonly TaskGroup[] = [
  {
    title: '需关注',
    color: 'yellow',
    tip: '启动失败、额度用尽、到轮数上限、长时间没动静或文件可能冲突的任务，需要你看一眼。',
    match: (t) => ['failed', 'quota_exhausted', 'paused_round_limit'].includes(t.state) || t.stalled_warning || t.possible_conflicts.length > 0,
  },
  { title: '干活中', color: 'green', tip: '正在启动或正在干活的任务，不用管。', match: (t) => t.state === 'starting' || t.state === 'working' },
  { title: '你在聊', color: 'blue', tip: '你正在原生终端里亲自聊的任务，主控碰不了。', match: (t) => t.state === 'handing_off' || t.state === 'takeover' },
  { title: '已暂停', color: 'orange', tip: '你关掉了接手终端的任务；主控被锁住，直到你点「交给主控继续」。', match: (t) => t.state === 'takeover_done' || t.state === 'detached' },
  { title: '待命', color: 'white', tip: '这一轮干完了，随时可以继续派活。', match: () => true },
];

// ───────────────────────────── 悬停提示：文案（是什么意思 + 点了有什么后果） ─────────────────────────────

const PAUSED_TIP = '你刚关掉接手终端，主控目前被锁住不能操作；想自己管就别管它，想让主控接着干就点「交给主控继续」。';

export const STATE_TIPS: Record<TaskState, string> = {
  starting: '正在拉起子代理、建立官方会话，稍等就好。',
  working: '子代理正在干活，干完会自动把结果交给主控。',
  idle: '这一轮干完了，随时可以继续派活。',
  paused_round_limit: '主控和子代理自动来回到了轮数上限，先停下等你看一眼；点「交给主控继续」才会接着干。',
  quota_exhausted: '这家账号的额度或限流到顶了，等恢复后点「重试」接着干。',
  handing_off: '正在停掉后台进程、打开原生终端，稍等几秒。',
  takeover: '你正在原生终端里亲自聊，这期间主控碰不了它；聊完直接关掉终端窗口。',
  takeover_done: PAUSED_TIP,
  detached: PAUSED_TIP,
  failed: '子代理没启动起来；看下方的错误原因，让主控重新派一次。',
};

export const STALLED_TIP = '好一会儿没有任何动静，可能卡住了；点开看看，必要时点「停下」。';
export const CONFLICT_TIP = '文件可能冲突：同一文件夹里另一个子代理也改过它；只是提醒，提交前请核对一下。';
export const TAKEOVER_HINT_TIP = '关掉终端窗口后任务保持暂停，主控不会主动碰它。';
export const CONN_TIP_UP = '网页和后台连着，状态会实时刷新。';
export const CONN_TIP_DOWN = '连不上后台（AgentHub 可能已退出），正在自动重连；页面上的内容可能是旧的。';

export function dotInfo(t: Attention): { color: DotColor; tip: string } {
  if (t.state === 'failed') return { color: 'red', tip: '红点：启动失败，点开看错误原因。' };
  if (t.state === 'quota_exhausted') return { color: 'red', tip: '红点：额度用尽，等恢复后点「重试」。' };
  if (t.possible_conflicts.length > 0) return { color: 'red', tip: '红点：有文件可能和别的子代理改撞了，提交前核对一下。' };
  if (t.stalled_warning) return { color: 'yellow', tip: '黄点：好一会儿没动静了，可能卡住了。' };
  switch (t.state) {
    case 'paused_round_limit':
      return { color: 'yellow', tip: '黄点：自动来回到上限了，等你点「交给主控继续」。' };
    case 'starting':
    case 'working':
      return { color: 'green', tip: '绿点：正在启动或干活，不用管。' };
    case 'handing_off':
    case 'takeover':
      return { color: 'blue', tip: '蓝点：你在原生终端里聊，主控碰不了它。' };
    case 'takeover_done':
    case 'detached':
      return { color: 'orange', tip: '橙点：已暂停，主控被锁住，等你决定。' };
    case 'idle':
      return { color: 'white', tip: '白点：待命，随时可以继续派活。' };
  }
}

/** 同一个按钮在不同状态下后果不同，按状态给准确说法。 */
export function actionTip(state: TaskState, button: Pick<ActionButton, 'action'>): string {
  switch (button.action) {
    case 'handback':
      return '读取你在终端里聊出的最新结论（可附一句备注）交还给主控，让主控接着往下做。';
    case 'resume-limit':
      return '把自动来回的轮数清零、回到待命，让主控接着派下一轮。';
    case 'retry':
      return '额度恢复后点它：把刚才没做成的那条指令原样重发给子代理。';
    case 'abort':
      return state === 'starting'
        ? '取消这次启动；如果官方会话还没建好，任务会记为启动失败，需要重新派。'
        : '立刻打断这一轮退回待命，但保留之前的对话记忆。';
    case 'handoff':
      if (state === 'takeover_done' || state === 'detached') return '重新弹出原生终端接回原会话继续聊；关掉后任务仍保持暂停。';
      if (state === 'working') return '暂停后台代理并弹出原生终端让你亲自接手；关掉终端后任务会保持暂停，主控不会主动碰它。';
      return '弹出原生终端让你亲自接手这段对话；关掉终端后任务会保持暂停，主控不会主动碰它。';
  }
}

// ───────────────────────────── 悬停提示：停 1 秒才弹的计时逻辑与定位 ─────────────────────────────

export const TIP_DELAY_MS = 1000;

export interface HoverTipDeps {
  show(text: string, x: number, y: number): void;
  hide(): void;
  /** 此刻鼠标位置下的提示文案（页面实时刷新会换掉元素，所以弹出前现查一次）。 */
  tipAt(x: number, y: number): string | null;
  setTimer(fn: () => void, ms: number): number;
  clearTimer(id: number): void;
}

export function createHoverTip(deps: HoverTipDeps): {
  move(x: number, y: number): void;
  over(text: string | null): void;
  dismiss(): void;
  leave(): void;
} {
  let x = 0;
  let y = 0;
  let current: string | null = null;
  let timer: number | null = null;
  const cancel = (): void => {
    if (timer !== null) deps.clearTimer(timer);
    timer = null;
    deps.hide();
  };
  return {
    move(nx, ny) {
      x = nx;
      y = ny;
    },
    over(text) {
      if (text === current) return; // 同一条提示内移动、或列表重绘换了元素：不重新计时
      cancel();
      current = text;
      if (text === null) return;
      timer = deps.setTimer(() => {
        timer = null;
        const now = deps.tipAt(x, y);
        current = now;
        if (now !== null) deps.show(now, x, y);
      }, TIP_DELAY_MS);
    },
    /** 点击 / 滚动 / 按键：立刻收起；鼠标移到别处之前不再弹同一条。 */
    dismiss: cancel,
    leave() {
      cancel();
      current = null;
    },
  };
}

/** 弹在鼠标右下方；会超出视口右 / 下边缘时翻到左侧 / 上方。 */
export function placeTip(x: number, y: number, width: number, height: number, viewW: number, viewH: number): { left: number; top: number } {
  const margin = 8;
  let left = x + 12;
  if (left + width > viewW - margin) left = x - 12 - width;
  let top = y + 18;
  if (top + height > viewH - margin) top = y - 12 - height;
  return { left: Math.max(margin, left), top: Math.max(margin, top) };
}

export function getConfig(): Promise<HubConfigView> {
  return request('GET', '/api/config');
}

export function patchConfig(patch: Partial<HubConfigView>): Promise<HubConfigView> {
  return request('PATCH', '/api/config', patch);
}

/** 连 WS /ws/ui；断线后 1s、2s、4s…（最多 15s）自动重连。返回停止函数。 */
export function connectUi(onMessage: (m: UiMessage) => void, onStatus: (up: boolean) => void): () => void {
  let ws: WebSocket | null = null;
  let delay = 1000;
  let stopped = false;
  const open = (): void => {
    ws = new WebSocket(`ws://${location.host}/ws/ui`);
    ws.onopen = () => {
      delay = 1000;
      onStatus(true);
    };
    ws.onmessage = (e) => {
      try {
        onMessage(JSON.parse(String(e.data)) as UiMessage);
      } catch {
        /* 忽略坏消息 */
      }
    };
    ws.onclose = () => {
      onStatus(false);
      if (stopped) return;
      setTimeout(open, delay);
      delay = Math.min(delay * 2, 15_000);
    };
  };
  open();
  return () => {
    stopped = true;
    ws?.close();
  };
}
