// 穷举测试：requirements.md §4 的期望表在这里独立手写一遍（不从实现推导），
// 再遍历全部 10 状态 × 21 动作 × 4 种 ctx 组合，逐一比对。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATE_ACTIONS, TASK_STATES, transition, type StateAction, type TransitionCtx } from '../../src/core/state-machine.js';
import type { TaskState } from '../../src/shared/types.js';

type Expect = TaskState | null | ((ctx: TransitionCtx) => TaskState | null);

const back = (ctx: TransitionCtx): TaskState => (ctx.detachMode ? 'detached' : 'takeover_done');

/** 只列允许的组合；未列出的一律应被拒绝。null = 拒绝。 */
const SPEC: Partial<Record<TaskState, Partial<Record<StateAction, Expect>>>> = {
  starting: {
    panel_takeover: (c) => (c.hasSessionId ? 'takeover_done' : null),
    session_started: 'working', // 进程就绪并发出首轮
    start_failed: 'failed',
    cancel: (c) => (c.hasSessionId ? 'idle' : 'failed'), // 尚未拿到 session_id → failed
    daemon_restart: (c) => (c.hasSessionId ? 'idle' : 'failed'),
    daemon_stop: (c) => (c.hasSessionId ? 'idle' : 'failed'),
  },
  working: {
    turn_completed: 'idle',
    turn_reached_round_limit: 'paused_round_limit',
    turn_failed: 'idle', // 进程崩溃发 turn_failed
    quota_exhausted: 'quota_exhausted',
    cancel: 'idle',
    handoff_start: 'handing_off',
    detach_start: 'handing_off',
    panel_takeover: 'takeover_done',
    human_turn_end: 'takeover_done',
    daemon_restart: 'idle',
    daemon_stop: 'idle',
  },
  // D1（Aaron 2026-12-06）：idle / paused / quota 点 [彻底接管] 先进 handing_off(detach=true) 再弹原生 CLI
  idle: {
    panel_takeover: 'takeover_done',
    human_turn_start: 'working',
    reply: 'working',
    cancel: 'idle', // 幂等
    handoff_start: 'handing_off',
    detach_start: 'handing_off',
    daemon_restart: 'idle',
    daemon_stop: 'idle',
  },
  paused_round_limit: {
    panel_takeover: 'takeover_done',
    resume_round_limit: 'idle',
    cancel: 'paused_round_limit',
    handoff_start: 'handing_off',
    detach_start: 'handing_off',
    daemon_restart: 'paused_round_limit',
    daemon_stop: 'paused_round_limit',
  },
  quota_exhausted: {
    panel_takeover: 'takeover_done',
    retry_quota: 'working',
    cancel: 'quota_exhausted',
    handoff_start: 'handing_off',
    detach_start: 'handing_off',
    daemon_restart: 'quota_exhausted',
    daemon_stop: 'quota_exhausted',
  },
  handing_off: {
    attach_connected: 'takeover',
    attach_failed_or_timeout: back,
    detach_start: (c) => (c.detachMode ? null : 'handing_off'), // 仅 detach=false 可升级
    daemon_restart: (c) => (c.hasSessionId ? back(c) : 'failed'),
    daemon_stop: (c) => (c.hasSessionId ? back(c) : 'failed'),
  },
  takeover: {
    attach_disconnected: back,
    attach_failed_or_timeout: back, // 重启重连超时
    detach_start: (c) => (c.detachMode ? null : 'takeover'),
    daemon_restart: 'takeover',
    daemon_stop: 'takeover',
  },
  takeover_done: {
    panel_takeover: 'takeover_done',
    human_turn_start: 'working',
    handback_succeeded: 'idle',
    handoff_start: 'handing_off',
    detach_start: 'detached', // 只有 takeover_done 直接进 detached、不再弹窗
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

const CTXS: TransitionCtx[] = [
  { hasSessionId: false, detachMode: false },
  { hasSessionId: false, detachMode: true },
  { hasSessionId: true, detachMode: false },
  { hasSessionId: true, detachMode: true },
];

test('穷举：10 状态 × 21 动作 × 4 种上下文与 requirements §4 完全一致', () => {
  let checked = 0;
  const mismatches: string[] = [];
  for (const state of TASK_STATES) {
    for (const action of STATE_ACTIONS) {
      for (const ctx of CTXS) {
        const spec = SPEC[state]?.[action];
        const expected = spec === undefined ? null : typeof spec === 'function' ? spec(ctx) : spec;
        const actual = transition(state, action, ctx);
        const got = actual.ok ? actual.nextState : null;
        if (got !== expected) mismatches.push(`${state} + ${action} ${JSON.stringify(ctx)}：期望 ${expected}，实际 ${got}`);
        if (!actual.ok) assert.ok(actual.reason.length > 0, `${state}+${action} 拒绝时须给原因`);
        checked += 1;
      }
    }
  }
  assert.equal(checked, 10 * 21 * 4);
  assert.deepEqual(mismatches, []);
});

test('面板人类回合被重启 / 停机打断：回接手态而不是 idle（主控仍被锁住）', () => {
  const c = { hasSessionId: true, detachMode: false, panelTurn: true };
  for (const action of ['daemon_restart', 'daemon_stop'] as const) {
    assert.deepEqual(transition('working', action, c), { ok: true, nextState: 'takeover_done' });
  }
});

test('reply / cancel 被拒时返回矩阵原文原因，供主控阅读', () => {
  const c = { hasSessionId: true, detachMode: false };
  const reason = (s: TaskState, a: StateAction) => {
    const r = transition(s, a, c);
    return r.ok ? null : r.reason;
  };
  assert.equal(reason('working', 'reply'), '运行中');
  assert.equal(reason('starting', 'reply'), '启动中');
  assert.equal(reason('paused_round_limit', 'reply'), '待用户放行');
  assert.equal(reason('handing_off', 'reply'), '用户接手中');
  assert.equal(reason('takeover_done', 'cancel'), '等待用户交还');
  assert.equal(reason('detached', 'cancel'), '用户已彻底接管');
  assert.equal(reason('failed', 'reply'), '尚未建立会话');
});
