// 蓝图 #18 · Layer 4：表驱动“交通规则”——每种状态下哪个动作合法、该变到哪个状态。
// 允许导入：../shared/types.js。
// 与 docs/requirements.md §4（状态图 + 状态 × 操作许可矩阵 + 重启恢复规则）1:1 对应；穷举测试见 tests/core/state-machine.test.ts。

import type { TaskState } from '../shared/types.js';

export type StateAction =
  | 'session_started'
  | 'start_failed'
  | 'turn_completed'
  | 'turn_reached_round_limit'
  | 'turn_failed'
  | 'quota_exhausted'
  | 'reply'
  | 'cancel'
  | 'handoff_start'
  | 'detach_start'
  | 'attach_connected'
  | 'attach_failed_or_timeout'
  | 'attach_disconnected'
  | 'handback_succeeded'
  | 'resume_round_limit'
  | 'retry_quota'
  | 'daemon_restart'
  | 'daemon_stop';

export const STATE_ACTIONS: readonly StateAction[] = [
  'session_started',
  'start_failed',
  'turn_completed',
  'turn_reached_round_limit',
  'turn_failed',
  'quota_exhausted',
  'reply',
  'cancel',
  'handoff_start',
  'detach_start',
  'attach_connected',
  'attach_failed_or_timeout',
  'attach_disconnected',
  'handback_succeeded',
  'resume_round_limit',
  'retry_quota',
  'daemon_restart',
  'daemon_stop',
];

export const TASK_STATES: readonly TaskState[] = [
  'starting',
  'working',
  'idle',
  'paused_round_limit',
  'quota_exhausted',
  'handing_off',
  'takeover',
  'takeover_done',
  'detached',
  'failed',
];

export interface TransitionCtx {
  hasSessionId: boolean;
  detachMode: boolean;
}

export type TransitionResult = { ok: true; nextState: TaskState } | { ok: false; reason: string };

type Rule = TaskState | ((ctx: TransitionCtx) => TransitionResult);

const ok = (nextState: TaskState): TransitionResult => ({ ok: true, nextState });
const no = (reason: string): TransitionResult => ({ ok: false, reason });

/** 接手相关的退出目标：普通接手回 takeover_done，彻底接管回 detached。 */
const exitTakeover = (ctx: TransitionCtx): TransitionResult => ok(ctx.detachMode ? 'detached' : 'takeover_done');

/** 有会话才能落回可继续的状态，否则只能 failed（requirements §4 语义约定①）。 */
const sessionOr = (withSession: Rule) => (ctx: TransitionCtx): TransitionResult =>
  ctx.hasSessionId ? (typeof withSession === 'function' ? withSession(ctx) : ok(withSession)) : ok('failed');

/** 仅 detach=false 时可升级为彻底接管，状态本身不变。 */
const upgradeToDetach = (state: TaskState) => (ctx: TransitionCtx): TransitionResult =>
  ctx.detachMode ? no('已是彻底接管') : ok(state);

/** 每个状态下 reply / cancel 被拒时给主控看的原因（requirements §4 矩阵原文）。 */
const REPLY_REJECT: Record<TaskState, string> = {
  starting: '启动中',
  working: '运行中',
  idle: '',
  paused_round_limit: '待用户放行',
  quota_exhausted: '额度耗尽，须用户点重试或接手',
  handing_off: '用户接手中',
  takeover: '用户接手中',
  takeover_done: '等待用户交还',
  detached: '用户已彻底接管',
  failed: '尚未建立会话',
};

const CANCEL_REJECT: Partial<Record<TaskState, string>> = {
  handing_off: '用户接手中',
  takeover: '用户接手中',
  takeover_done: '等待用户交还',
  detached: '用户已彻底接管',
};

const TABLE: Record<TaskState, Partial<Record<StateAction, Rule>>> = {
  starting: {
    session_started: 'working',
    start_failed: 'failed',
    cancel: sessionOr('idle'),
    daemon_restart: sessionOr('idle'),
    daemon_stop: sessionOr('idle'),
  },
  working: {
    turn_completed: 'idle',
    turn_reached_round_limit: 'paused_round_limit',
    turn_failed: 'idle',
    quota_exhausted: 'quota_exhausted',
    cancel: 'idle',
    handoff_start: 'handing_off',
    detach_start: 'handing_off',
    daemon_restart: 'idle',
    daemon_stop: 'idle',
  },
  // D1（Aaron 2026-12-06 拍板）：idle / paused_round_limit / quota_exhausted 点 [彻底接管] 统一先进 handing_off(detach=true)
  // 再弹原生 CLI；只有 takeover_done 点 [彻底接管] 直接进 detached、不再弹窗。
  idle: {
    reply: 'working',
    cancel: 'idle',
    handoff_start: 'handing_off',
    detach_start: 'handing_off',
    daemon_restart: 'idle',
    daemon_stop: 'idle',
  },
  paused_round_limit: {
    resume_round_limit: 'idle',
    cancel: 'paused_round_limit',
    handoff_start: 'handing_off',
    detach_start: 'handing_off',
    daemon_restart: 'paused_round_limit',
    daemon_stop: 'paused_round_limit',
  },
  quota_exhausted: {
    retry_quota: 'working',
    cancel: 'quota_exhausted',
    handoff_start: 'handing_off',
    detach_start: 'handing_off',
    daemon_restart: 'quota_exhausted',
    daemon_stop: 'quota_exhausted',
  },
  handing_off: {
    attach_connected: 'takeover',
    attach_failed_or_timeout: exitTakeover,
    detach_start: upgradeToDetach('handing_off'),
    daemon_restart: sessionOr(exitTakeover),
    daemon_stop: sessionOr(exitTakeover),
  },
  takeover: {
    attach_disconnected: exitTakeover,
    attach_failed_or_timeout: exitTakeover,
    detach_start: upgradeToDetach('takeover'),
    daemon_restart: 'takeover', // 原生终端仍独立运行，进入重连窗口
    daemon_stop: 'takeover',
  },
  takeover_done: {
    handback_succeeded: 'idle',
    handoff_start: 'handing_off',
    detach_start: 'detached',
    daemon_restart: 'takeover_done',
    daemon_stop: 'takeover_done',
  },
  detached: {
    handback_succeeded: 'idle',
    detach_start: 'handing_off', // [再次接手]（detach=true）
    daemon_restart: 'detached',
    daemon_stop: 'detached',
  },
  failed: {
    cancel: 'failed',
    daemon_restart: 'failed',
    daemon_stop: 'failed',
  },
};

/** 纯函数查表；不在表里的组合一律拒绝并给出原因。 */
export function transition(state: TaskState, action: StateAction, ctx: TransitionCtx): TransitionResult {
  const rule = TABLE[state][action];
  if (rule === undefined) return no(rejectReason(state, action));
  return typeof rule === 'function' ? rule(ctx) : ok(rule);
}

function rejectReason(state: TaskState, action: StateAction): string {
  if (action === 'reply') return REPLY_REJECT[state];
  if (action === 'cancel') return CANCEL_REJECT[state] ?? `状态 ${state} 不允许取消`;
  if ((action === 'handoff_start' || action === 'detach_start') && state === 'starting') return '启动中，暂不能接手';
  if ((action === 'handoff_start' || action === 'detach_start') && state === 'failed') return '尚未建立会话，无法接手';
  return `状态 ${state} 不接受动作 ${action}`;
}
