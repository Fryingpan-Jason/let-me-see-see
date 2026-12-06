// 蓝图 #25 · 状态页与 Daemon 的通信层：同源 fetch（HttpOnly Cookie 自动带上；浏览器对非 GET 自动带 Origin）
// 与 WS /ws/ui 实时推送（断线指数退避重连）。只用浏览器原生 API，零依赖。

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
  /** [交还给主控]：先展开可选备注确认条 */
  needsNote?: boolean;
}

const TAKE = (label = '接手'): ActionButton => ({ label, action: 'handoff', body: { detach: false } });
const DETACH = (label = '彻底接管'): ActionButton => ({ label, action: 'handoff', body: { detach: true } });
const HANDBACK: ActionButton = { label: '交还给主控', action: 'handback', kind: 'primary', needsNote: true };
const ABORT: ActionButton = { label: '中止', action: 'abort', kind: 'danger' };

/**
 * 顶部操作栏：严格按 requirements §4 许可矩阵“网页可用主操作”列（含 D1 拍板）。
 * 纯函数，便于单测与矩阵逐行对照。
 */
export function actionsFor(state: TaskState, detachMode: boolean): ActionButton[] {
  switch (state) {
    case 'starting':
      return [ABORT];
    case 'working':
      return [TAKE(), DETACH(), ABORT];
    case 'idle':
      return [TAKE(), DETACH()];
    case 'paused_round_limit':
      return [{ label: '继续放行', action: 'resume-limit', kind: 'primary' }, TAKE(), DETACH()];
    case 'quota_exhausted':
      return [{ label: '重试', action: 'retry', kind: 'primary' }, TAKE(), DETACH()];
    case 'handing_off':
    case 'takeover':
      return detachMode ? [] : [DETACH()];
    case 'takeover_done':
      return [HANDBACK, TAKE('再次接手'), DETACH()];
    case 'detached':
      return [HANDBACK, DETACH('再次接手')];
    case 'failed':
      return [];
  }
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
