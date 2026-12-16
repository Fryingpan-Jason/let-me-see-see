// Layer 4：原生终端接手（S6）——handoff / 彻底接管、attach 准入与长连接、终端拉起与连接等待定时器。
// 允许导入：../shared/types.js、./task-input.js、./task-context.js、./task-turns.js、./task-native.js。
//
// 单写者：有后台进程时只标 expectedExit 并关闭它，【绝不直接拉起终端】——唯一拉起点在
// onProcessExited（当代 generation，见 task-process.ts）调用的 launchTerminalOnce；无后台进程才立即拉起。
// 终端拉起与连接等待都带 handoffEpoch，迟到的结果进锁后比对不一致直接丢弃。

import type { AttachSpec, HubEvent, TaskRecord, TaskState } from '../shared/types.js';
import { assertHarnessEnabled, isHarnessId, parseTaskId, TaskError } from './task-input.js';
import type { TaskContext, TaskRuntime } from './task-context.js';
import type { TaskTurns } from './task-turns.js';
import type { TaskNativeOps } from './task-native.js';

export class TaskHandoff {
  constructor(
    private readonly ctx: TaskContext,
    private readonly turns: TaskTurns,
    private readonly native: TaskNativeOps,
  ) {}

  /**
   * 网页 [接手]（detach=false）/ [彻底接管]（detach=true）/ [再次接手]。
   * - D1：working / idle / paused_round_limit / quota_exhausted → handing_off（带 detachMode）；
   *   takeover_done + 彻底接管 → 直接 detached（只改标记、不弹窗）；detached + 再次接手 → handing_off(detach=true)。
   * - handing_off / takeover 且尚未彻底接管时点 [彻底接管]：只升级 detachMode 并发唯一一次 user_detached。
   * - 有后台进程：标 expectedExit 后打断并关闭；10 秒 handoffInterruptTimer 只负责 forceKill 兜底，
   *   【绝不直接拉起终端】——唯一拉起点在 onProcessExited（当代 generation）。无后台进程则立即拉起。
   */
  async handoff(rawTaskId: string, detach: boolean): Promise<{ taskId: string; state: TaskState; detachMode: boolean }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const before = ctx.loadTask(id);
    assertHarnessEnabled(before.harness, ctx.config.get().enabledHarnesses);
    if (before.readOnly) throw new TaskError('invalid_state', '只读任务不开放原生终端，请在面板中继续对话。');
    if (!ctx.getAdapter(before.harness).buildAttachSpec) {
      throw new TaskError('invalid_input', `任务 #${id} 的 harness 没有终端界面，不能转到原生终端；请在面板里点「接过来聊」直接接手`);
    }
    if (this.native.needsUnarchive(id)) await this.native.ensureNativeUnarchived(id);
    return ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      assertHarnessEnabled(task.harness, ctx.config.get().enabledHarnesses);
      const rt = ctx.runtime(id);
      const prev = task.state;

      if (prev === 'handing_off' || prev === 'takeover') {
        if (!detach) throw new TaskError('invalid_state', `任务 #${id} 已在接手中`);
        ctx.apply(task, 'detach_start'); // 已是彻底接管时被状态机拒绝，保证 user_detached 只发一次
        task.detachMode = true;
        task.lastActivityAt = ctx.iso();
        await ctx.save(task);
        await ctx.emit(task, 'user_detached');
        return { taskId: id, state: task.state, detachMode: true };
      }

      ctx.apply(task, detach ? 'detach_start' : 'handoff_start');
      task.stalledWarning = false;
      task.lastActivityAt = ctx.iso();
      if (task.state === 'detached') {
        task.detachMode = true;
        delete task.lastError;
        await ctx.save(task);
        await ctx.emit(task, 'user_detached');
        return { taskId: id, state: task.state, detachMode: true };
      }

      // 进入 handing_off
      if (task.takeoverStartSeq == null) task.takeoverStartSeq = ctx.events.getLatestSeq();
      task.takeoverChannel = 'terminal';
      task.terminalUsed = true;
      delete task.archived;
      let turnFields: Partial<HubEvent> = {};
      if (prev === 'working') {
        task.interruptedMidTurn = true;
        const human = rt.turn?.actor === 'human';
        const fields = this.turns.endTurn(rt, { interrupted: true });
        // 打断的是面板里的人类回合：单独补一条结束记录，交还时能对上号
        if (human) await ctx.emit(task, 'turn_failed', { ...fields, error: '切到原生终端，打断了这一轮' });
        else turnFields = fields;
      }
      this.turns.afterTurnScan(id, task.cwd); // 先把接手前的改动归属清楚并立基线，交还时的差量才只含终端里的改动
      rt.handoffEpoch += 1;
      rt.terminalLaunched = false;
      rt.lastReplyBeforeTakeover = rt.lastFullReply;
      task.detachMode = detach;
      delete task.lastError;
      clearTimeout(rt.watchdogTimer);
      clearTimeout(rt.idleTimer);
      ctx.flushTouched(task, rt);
      await ctx.save(task);
      // detached 点 [再次接手]：进入 detached 时已发过唯一一次 user_detached，不再重复
      if (prev !== 'detached') await ctx.emit(task, detach ? 'user_detached' : 'user_takeover', turnFields);

      const h = rt.handle;
      if (h) {
        h.markExpectedExit();
        const ms = ctx.config.get().handoffInterruptTimeoutSec * 1000;
        rt.handoffInterruptTimer = ctx.scheduleGuardedTimer(id, ms, rt, async () => {
          if (ctx.loadTask(id).state === 'handing_off' && rt.handle === h) {
            ctx.log(`任务 #${id} 打断 ${ms / 1000} 秒未退出，经 Job Object 强杀`);
            void h.forceKill().catch((e: Error) => ctx.log(`任务 #${id} 强杀失败：${e.message}`));
          }
        });
        const interruptFirst = prev === 'working';
        const close = async (): Promise<void> => {
          if (interruptFirst) await h.interrupt().catch((e: Error) => ctx.log(`任务 #${id} interrupt 失败（忽略）：${e.message}`));
          await h.closeGracefully();
        };
        void close().catch((e: Error) => ctx.log(`任务 #${id} 关闭后台进程失败（忽略）：${e.message}`));
      } else {
        this.launchTerminalOnce(id, rt);
      }
      return { taskId: id, state: task.state, detachMode: task.detachMode };
    });
  }

  /** attach-spec 与 WS /ws/attach 共用的准入：接手中（或重启重连窗口内的 takeover）且尚无终端连着。 */
  async canAcceptAttach(rawTaskId: string): Promise<boolean> {
    const id = parseTaskId(rawTaskId);
    return this.ctx.withTaskLock(id, async () => {
      const task = this.ctx.registry.getTask(id);
      return task !== undefined && attachAcceptable(task, this.ctx.runtime(id));
    });
  }

  /** 为 lmss attach 下发原生 CLI 的 exe / 参数 / cwd / 附加环境变量；不可准入抛 invalid_state（HTTP 409）。 */
  async getAttachSpec(rawTaskId: string): Promise<AttachSpec> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    return ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      if (!attachAcceptable(task, ctx.runtime(id))) {
        throw new TaskError('invalid_state', `任务 #${id} 当前不能接入接手终端（不在接手中，或已有终端连着）`);
      }
      if (!isHarnessId(task.harness)) {
        throw new TaskError('harness_unavailable', `不支持的子代理类型：${JSON.stringify(task.harness)}`);
      }
      const profileDir = ctx.profileDir(task);
      const adapter = ctx.getAdapter(task.harness);
      if (!adapter.buildAttachSpec) throw new TaskError('invalid_state', `任务 #${id} 的 harness 没有终端界面，只能在面板里接手`);
      return adapter.buildAttachSpec({
        taskId: id,
        cwd: task.cwd,
        sessionId: task.sessionId!,
        fast: task.fast === true,
        ...(profileDir ? { profileDir } : {}),
      });
    });
  }

  /** WS 接手长连接建立：锁内二次校验准入（防双开竞态），记 connId，handing_off → takeover。 */
  async onAttachConnected(rawTaskId: string, connId: string): Promise<void> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    await ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      const rt = ctx.runtime(id);
      if (!attachAcceptable(task, rt)) throw new TaskError('invalid_state', `任务 #${id} 已有接手终端连着或不在接手中`);
      clearTimeout(rt.attachWaitTimer);
      rt.inRestartReconnectWindow = false;
      rt.attachConnId = connId;
      if (task.state === 'handing_off') {
        ctx.apply(task, 'attach_connected');
        delete task.lastError;
        task.lastActivityAt = ctx.iso();
        await ctx.save(task);
      }
    });
  }

  /** WS 接手长连接断开（含用户关窗）：takeover → takeover_done / detached；绝不重复发 user_detached。 */
  async onAttachDisconnected(rawTaskId: string, connId: string): Promise<void> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    await ctx.withTaskLock(id, async () => {
      const rt = ctx.runtime(id);
      if (rt.attachConnId !== connId) return; // 旧连接迟到的断开：忽略
      rt.attachConnId = null;
      rt.terminalLaunched = false;
      const task = ctx.loadTask(id);
      if (task.state !== 'takeover') return;
      ctx.apply(task, 'attach_disconnected');
      task.lastActivityAt = ctx.iso();
      await ctx.save(task);
    });
  }

  // ───────────────────────────── 终端拉起与连接等待 ─────────────────────────────

  /** 锁内调用：幂等地（terminalLaunched）安排一次终端拉起；真正的 spawn 在锁外执行，失败再进锁落位。 */
  launchTerminalOnce(taskId: string, rt: TaskRuntime): void {
    const ctx = this.ctx;
    if (rt.terminalLaunched) return;
    rt.terminalLaunched = true;
    this.armAttachWait(taskId, rt);
    const epoch = rt.handoffEpoch;
    const launch = (): void => {
      try {
        ctx.launchTerminal(taskId);
      } catch (err) {
        const msg = `拉起原生 CLI 终端失败：${(err as Error).message}`;
        ctx.log(`任务 #${taskId} ${msg}`);
        void ctx
          .withTaskLock(taskId, async () => {
            const cur = ctx.runtime(taskId);
            const task = ctx.loadTask(taskId);
            if (cur.handoffEpoch !== epoch || task.state !== 'handing_off') return;
            clearTimeout(cur.attachWaitTimer);
            cur.terminalLaunched = false;
            ctx.apply(task, 'attach_failed_or_timeout');
            task.lastError = `${msg}，可再点一次「点开亲自聊」`;
            await ctx.save(task);
          })
          .catch((e: Error) => ctx.log(`任务 #${taskId} 处理终端拉起失败出错：${e.message}`));
      }
    };
    setImmediate(() => {
      const closing = ctx.closingProcs.get(taskId); // 刚退役的旧进程退干净再开终端
      if (closing) void closing.then(launch);
      else launch();
    });
  }

  /** 终端拉起后 N 秒内 attach 仍未连上：按 detachMode 转 takeover_done / detached（不重复发 user_detached）。 */
  private armAttachWait(taskId: string, rt: TaskRuntime): void {
    const ctx = this.ctx;
    clearTimeout(rt.attachWaitTimer);
    const sec = ctx.config.get().attachConnectTimeoutSec;
    rt.attachWaitTimer = ctx.scheduleGuardedTimer(taskId, sec * 1000, rt, async () => {
      const task = ctx.loadTask(taskId);
      if (task.state !== 'handing_off' || rt.attachConnId !== null) return;
      rt.terminalLaunched = false;
      ctx.apply(task, 'attach_failed_or_timeout');
      task.lastError = `原生终端 ${sec} 秒内没有连上，可再点一次「点开亲自聊」`;
      task.lastActivityAt = ctx.iso();
      await ctx.save(task);
    });
  }

  /** 重启后 takeover 的重连窗口：超时仍无 attach 连上，按 detachMode 转 takeover_done / detached（不重复发 user_detached）。 */
  armAttachReconnectTimeout(taskId: string, rt: TaskRuntime): void {
    const ctx = this.ctx;
    clearTimeout(rt.attachWaitTimer);
    const ms = ctx.config.get().attachConnectTimeoutSec * 1000;
    rt.attachWaitTimer = ctx.scheduleGuardedTimer(taskId, ms, rt, async () => {
      const task = ctx.loadTask(taskId);
      if (task.state !== 'takeover' || rt.attachConnId !== null) return;
      rt.inRestartReconnectWindow = false;
      ctx.apply(task, 'attach_failed_or_timeout');
      task.lastActivityAt = ctx.iso();
      await ctx.save(task);
    });
  }
}

function attachAcceptable(task: TaskRecord, rt: TaskRuntime): boolean {
  const inWindow = task.state === 'handing_off' || (task.state === 'takeover' && rt.inRestartReconnectWindow);
  return !task.readOnly && inWindow && rt.attachConnId === null && task.sessionId !== null;
}
