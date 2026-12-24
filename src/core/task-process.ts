// Layer 4：后台进程生命周期——启动 / resume 进程、适配器回调落位、重启恢复与 lmss stop。
// 允许导入：../shared/types.js、../shared/protocol-utils.js、../shared/model-catalog.js、../adapters/adapter.js（仅类型）、
//           ./state-machine.js、./panel-timeline.js、./task-context.js、./task-turns.js、./task-handoff.js。
//
// 适配器回调全部进锁 + 代际校验：gen !== rt.generation 的迟到回调直接丢弃；进锁后重新读取卡片。
// handing_off 期间自然结束的回合一律丢弃；onProcessExited（当代）是弹原生终端的【唯一拉起点】。

import type { HarnessType, TaskRecord } from '../shared/types.js';
import { truncateText } from '../shared/protocol-utils.js';
import { formatDisplayModel, splitAgyModel } from '../shared/model-catalog.js';
import type { AdapterCallbacks, InputImage, HarnessAdapter, RunningSessionHandle } from '../adapters/adapter.js';
import { transition } from './state-machine.js';
import { addTurnFiles, appendStep, appendStream, appendThinking } from './panel-timeline.js';
import { isPanelTurn, SUMMARY_CHARS, transitionCtx, type TaskContext, type TaskRuntime } from './task-context.js';
import type { TaskTurns } from './task-turns.js';
import type { TaskHandoff } from './task-handoff.js';

/** lmss stop 时每个后台进程的优雅关闭时限，超时即经 Job Object 强杀。 */
const STOP_GRACE_MS = 3000;

export interface StopReport {
  gracefulClosed: number;
  forceKilled: number;
  remainingPids: number[];
}

export class TaskProcess {
  constructor(
    private readonly ctx: TaskContext,
    private readonly turns: TaskTurns,
    private readonly handoff: TaskHandoff,
    private readonly onSessionModelsReady?: (harness: HarnessType) => void,
  ) {}

  /** 锁内调用：代际 +1 后启动（或 resume）一个后台进程。返回 null 表示成功，否则为错误描述。 */
  async startProcess(
    task: TaskRecord,
    rt: TaskRuntime,
    adapter: HarnessAdapter,
    prompt: string,
    resumeSessionId: string | null,
    images?: InputImage[],
  ): Promise<string | null> {
    rt.generation += 1;
    rt.pendingTouched.clear();
    const cfg = this.ctx.config.get();
    const profileDir = this.ctx.profileDir(task);
    try {
      rt.handle = await adapter.startSession(
        {
          cwd: task.cwd,
          taskId: task.id,
          initialPrompt: prompt,
          ...(images?.length ? { images } : {}),
          resumeSessionId,
          ...(task.model ? { model: task.model } : {}),
          ...(task.effort ? { effort: task.effort } : {}),
          fast: task.fast === true,
          readOnly: task.readOnly === true,
          ...(task.strictConfig ? { strictConfig: true } : {}),
          name: task.name,
          ...(profileDir ? { profileDir } : {}),
          agyDisableDefaultCustomizations: cfg.agyDisableDefaultCustomizations,
        },
        rt.generation,
        this.callbacksFor(task.id),
      );
      this.ctx.armWatchdog(task.id, rt);
      return null;
    } catch (err) {
      rt.handle = null;
      return `启动 ${task.harness} 失败：${(err as Error).message}`;
    }
  }

  // ───────────────────────────── 适配器回调（全部进锁 + 代际校验） ─────────────────────────────

  private callbacksFor(taskId: string): AdapterCallbacks {
    const ctx = this.ctx;
    const turns = this.turns;
    const run = (gen: number, label: string, fn: (task: TaskRecord, rt: TaskRuntime) => Promise<void> | void): void => {
      void ctx
        .withTaskLock(taskId, async () => {
          const rt = ctx.runtime(taskId);
          if (gen !== rt.generation) return; // 旧代际迟到回调：直接丢弃
          await fn(ctx.loadTask(taskId), rt);
        })
        .catch((e: Error) => ctx.log(`任务 #${taskId} 处理 ${label} 回调出错：${e.message}`));
    };

    return {
      onSessionReady: (gen, sessionId) =>
        run(gen, 'onSessionReady', async (task) => {
          const changed = task.sessionId !== sessionId;
          task.sessionId = sessionId;
          if (task.state === 'starting') ctx.apply(task, 'session_started');
          else if (!changed) return;
          await ctx.save(task);
          this.onSessionModelsReady?.(task.harness);
        }),

      onRuntimeInfo: (gen, info) =>
        run(gen, 'onRuntimeInfo', async (task) => {
          const effort = info.effort ?? (task.harness === 'agy' && info.model ? splitAgyModel(info.model).effort : undefined);
          const next = {
            ...(info.model ? { resolvedModel: info.model, displayModel: info.displayModel ?? formatDisplayModel(task.harness, info.model) } : {}),
            ...(effort ? { resolvedEffort: effort } : {}),
            ...(info.fast !== undefined ? { resolvedFast: info.fast } : {}),
          };
          if (Object.entries(next).every(([k, v]) => task[k as keyof typeof next] === v)) return;
          Object.assign(task, next);
          await ctx.save(task);
        }),

      onConfigCheck: (gen, check) =>
        run(gen, 'onConfigCheck', async (task) => {
          if (JSON.stringify(task.configCheck) === JSON.stringify(check)) return;
          task.configCheck = check;
          await ctx.save(task);
        }),

      onThinking: (gen, text) =>
        run(gen, 'onThinking', (task, rt) => {
          if (rt.turn) appendThinking(rt.turn, text);
          if (task.state === 'working') ctx.armWatchdog(taskId, rt);
        }),

      onTextDelta: (gen, text) =>
        run(gen, 'onTextDelta', async (task, rt) => {
          if (rt.turn) appendStream(rt.turn, text);
          if (task.state === 'working') ctx.armWatchdog(taskId, rt);
          if (task.stalledWarning) {
            task.stalledWarning = false;
            await ctx.save(task);
          }
          ctx.uiBroadcast({ kind: 'text_delta', taskId, text });
        }),

      onActivity: (gen, summary, toolName, status, detail) =>
        run(gen, 'onActivity', async (task, rt) => {
          if (rt.turn) appendStep(rt.turn, { ...(toolName !== undefined ? { toolName } : {}), summary, status: status ?? 'started', at: ctx.iso() });
          if (task.state === 'working') ctx.armWatchdog(taskId, rt);
          if (task.stalledWarning) {
            task.stalledWarning = false;
            await ctx.save(task);
          }
          ctx.uiBroadcast({
            kind: 'activity',
            taskId,
            summary,
            ...(toolName !== undefined ? { toolName } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(detail !== undefined ? { detail } : {}),
            timestamp: ctx.iso(),
          });
        }),

      onFileTouched: (gen, normalizedPath) =>
        run(gen, 'onFileTouched', (_task, rt) => {
          rt.pendingTouched.add(normalizedPath);
          if (rt.turn) addTurnFiles(rt.turn, [normalizedPath]);
        }),

      onTurnCompleted: (gen, finalText, rawOutcome) =>
        run(gen, 'onTurnCompleted', async (task, rt) => {
          if (task.state !== 'working') {
            ctx.log(`任务 #${taskId} 在 ${task.state} 态收到回合结束，按规则丢弃`); // 含 handing_off 期间自然结束的回合
            return;
          }
          clearTimeout(rt.watchdogTimer);
          const outcome = rawOutcome ?? 'unknown';
          if (isPanelTurn(task)) {
            const turn = rt.turn ?? turns.beginTurn(task, rt, 'human', '');
            if (rt.finishingTurn === turn) return;
            rt.finishingTurn = turn;
            turns.finishHumanTurn(taskId, task.cwd, turn, finalText, outcome);
            return;
          }
          // 出错 / 取消的回合照旧计入无人值守轮数：反复失败时也会停在上限，不会无限重试
          const fields = turns.endTurn(rt, { finalText, outcome });
          ctx.flushTouched(task, rt);
          const cfg = ctx.config.get();
          const reply = truncateText(finalText, cfg.maxWaitTextChars);
          task.autoRounds += 1;
          task.lastTurnSummary = truncateText(finalText.trim(), SUMMARY_CHARS).text;
          task.stalledWarning = false;
          task.lastActivityAt = ctx.iso();
          rt.lastFullReply = finalText;
          const conflicts = ctx.tracker.conflictsFor(task.cwd, task.id);
          task.possibleConflicts = conflicts;
          const hitLimit = task.autoRounds >= cfg.autoRoundLimit;
          ctx.apply(task, hitLimit ? 'turn_reached_round_limit' : 'turn_completed');
          await ctx.save(task);
          await ctx.emit(task, hitLimit ? 'round_limit_reached' : 'turn_completed', {
            ...fields,
            outcome,
            replyText: reply.text,
            ...(reply.truncated ? { truncated: true } : {}),
            ...(conflicts.length > 0 ? { conflictFiles: conflicts } : {}),
          });
          ctx.armIdleRecycle(taskId, rt);
          turns.afterTurnScan(task.id, task.cwd); // 锁外：git 差量补抓 + 刷新同目录各任务的冲突标记
        }),

      onQuotaExhausted: (gen, reason) =>
        run(gen, 'onQuotaExhausted', async (task, rt) => {
          if (task.state !== 'working') return;
          clearTimeout(rt.watchdogTimer);
          if (isPanelTurn(task)) {
            await turns.endHumanTurn(task, rt, rt.turn ?? turns.beginTurn(task, rt, 'human', ''), 'quota_exhausted', { error: reason }, []);
            return;
          }
          const fields = turns.endTurn(rt, { error: reason });
          ctx.flushTouched(task, rt);
          ctx.apply(task, 'quota_exhausted');
          task.lastError = reason;
          task.lastActivityAt = ctx.iso();
          await ctx.save(task);
          await ctx.emit(task, 'quota_exhausted', { ...fields, error: reason });
          ctx.armIdleRecycle(taskId, rt);
        }),

      onProcessExited: (gen, exitCode, expected, stderrTail) => {
        ctx.retiring.delete(`${taskId}:${gen}`);
        run(gen, 'onProcessExited', async (task, rt) => {
          rt.handle = null;
          clearTimeout(rt.watchdogTimer);
          clearTimeout(rt.idleTimer);
          const why = `进程退出（退出码 ${exitCode ?? '无'}）${stderrTail ? `：${truncateText(stderrTail.trim(), 1000).text}` : ''}`;
          if (task.state === 'starting' && !task.sessionId) {
            ctx.apply(task, 'start_failed');
            task.lastError = why;
            await ctx.save(task);
            await ctx.emit(task, 'failed', { ...turns.endTurn(rt, { error: why }), error: why });
          } else if (isPanelTurn(task) && !expected) {
            if (rt.turn && rt.finishingTurn === rt.turn) return; // 结果已到手，等收尾即可
            await turns.endHumanTurn(task, rt, rt.turn ?? turns.beginTurn(task, rt, 'human', ''), 'turn_failed', { error: why }, []);
          } else if (task.state === 'working' && !expected) {
            const fields = turns.endTurn(rt, { error: why });
            ctx.flushTouched(task, rt);
            ctx.apply(task, 'turn_failed');
            task.lastError = why;
            task.lastActivityAt = ctx.iso();
            await ctx.save(task);
            await ctx.emit(task, 'turn_failed', { ...fields, error: why });
          } else if (task.state === 'handing_off') {
            // 【唯一拉起点】后台进程（当代）退出后才弹原生 CLI，保证同一会话任何时刻只有一个写入方
            clearTimeout(rt.handoffInterruptTimer);
            this.handoff.launchTerminalOnce(task.id, rt);
          }
        });
      },
    };
  }

  // ───────────────────────────── 重启恢复与停机 ─────────────────────────────

  /**
   * Daemon 启动时调用：
   * working → idle + interrupted_by_restart；starting → 有会话 idle + interrupted_by_restart / 无会话 failed + failed；
   * handing_off → 按 detachMode 转 takeover_done / detached（无会话 failed）；takeover → 进入重连窗口，超时按 detachMode 落位。
   */
  async recoverAfterRestart(): Promise<void> {
    const ctx = this.ctx;
    for (const snapshot of ctx.allTasks()) {
      await ctx.withTaskLock(snapshot.id, async () => {
        const task = ctx.loadTask(snapshot.id);
        const prev = task.state;
        const panelTurn = isPanelTurn(task);
        const r = transition(prev, 'daemon_restart', transitionCtx(task));
        if (!r.ok) return;
        const rt = ctx.runtime(task.id);
        if (prev === 'takeover') {
          rt.inRestartReconnectWindow = true;
          rt.handoffEpoch += 1;
          this.handoff.armAttachReconnectTimeout(task.id, rt);
          return;
        }
        if (r.nextState === prev) return;
        task.state = r.nextState;
        task.stalledWarning = false; // 离开 working 后不残留看门狗告警
        task.lastActivityAt = ctx.iso();
        if (prev === 'handing_off' && r.nextState !== 'failed') task.lastError = '「让我看看」重启打断了打开终端，需要的话再点一次「点开亲自聊」';
        if (panelTurn) task.interruptedMidTurn = true;
        const turnFields = prev === 'working' ? this.turns.interruptedTurnFields(task, rt) : {};
        await ctx.save(task);
        if (r.nextState === 'idle' || panelTurn) await ctx.emit(task, 'interrupted_by_restart', { error: '最后一轮因 Daemon 重启未完成', ...turnFields });
        else if (r.nextState === 'failed') await ctx.emit(task, 'failed', { error: 'Daemon 重启时任务尚未建立会话' });
      });
    }
  }

  /**
   * lmss stop：清定时器 → 退役全部后台进程并发优雅关闭（超时强杀）→
   * 逐个进锁把 working / starting 落位并写事件 → 核对后台进程零残留 → 返回统计。接手中的原生终端不受影响。
   */
  async gracefulStopAll(): Promise<StopReport> {
    const ctx = this.ctx;
    ctx.clearAllTimers();
    const closing: RunningSessionHandle[] = [];
    for (const [id, rt] of ctx.runtimes) {
      await ctx.withTaskLock(id, async () => {
        if (!rt.handle) return;
        const h = rt.handle;
        rt.handle = null;
        rt.generation += 1; // 旧进程的一切回调从此作废
        h.markExpectedExit();
        closing.push(h);
      });
    }
    closing.push(...ctx.retiring.values());
    ctx.retiring.clear();

    const outcomes = await Promise.all(
      closing.map(async (h) => {
        let timer: NodeJS.Timeout | undefined;
        const graceful = await Promise.race([
          h.closeGracefully().then(
            () => true,
            () => false,
          ),
          new Promise<boolean>((r) => (timer = setTimeout(() => r(false), STOP_GRACE_MS))),
        ]);
        clearTimeout(timer);
        if (graceful) return 'graceful' as const;
        await h.forceKill().catch(() => undefined);
        return 'forced' as const;
      }),
    );

    for (const snapshot of ctx.allTasks()) {
      await ctx.withTaskLock(snapshot.id, async () => {
        const task = ctx.loadTask(snapshot.id);
        const prev = task.state;
        const panelTurn = isPanelTurn(task);
        const r = transition(prev, 'daemon_stop', transitionCtx(task));
        if (!r.ok || r.nextState === prev) return;
        task.state = r.nextState;
        if (panelTurn) task.interruptedMidTurn = true;
        const turnFields = prev === 'working' ? this.turns.interruptedTurnFields(task, ctx.runtime(task.id)) : {};
        task.stalledWarning = false; // 离开 working 后不残留看门狗告警
        task.lastActivityAt = ctx.iso();
        await ctx.save(task);
        if (r.nextState === 'idle' || panelTurn) await ctx.emit(task, 'interrupted_by_stop', { error: '当前回合因 lmss stop 被中止', ...turnFields });
        else if (r.nextState === 'failed') await ctx.emit(task, 'failed', { error: 'lmss stop 时任务尚未建立会话' });
      });
    }
    ctx.clearAllTimers();

    const remainingPids = closing.map((h) => h.pid).filter((pid): pid is number => pid !== undefined && isPidAlive(pid));
    return {
      gracefulClosed: outcomes.filter((o) => o === 'graceful').length,
      forceKilled: outcomes.filter((o) => o === 'forced').length,
      remainingPids,
    };
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
