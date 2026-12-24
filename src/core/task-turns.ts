// Layer 4：回合与时间线——开 / 收回合、人类回合收尾、分层交还包、回合后的工作区差量扫描。
// 允许导入：../infra/reference-images.js、../adapters/adapter.js（仅类型）、../shared/types.js、../shared/protocol-utils.js、./panel-timeline.js、./task-context.js。
//
// 锁内方法（beginTurn / endTurn / endHumanTurn / stopHumanTurn 等）只能在 withTaskLock 里调用；
// finishHumanTurn / afterTurnScan 自己在锁外抓差量，再逐个进锁并重新读取卡片。

import { nativeReference } from '../infra/reference-images.js';
import type { InputImage } from '../adapters/adapter.js';
import type { HandbackPackage, HubEvent, PanelTurnItem, TakeoverChannel, TaskRecord, TaskState, TurnActor, TurnOutcome } from '../shared/types.js';
import { truncateText } from '../shared/protocol-utils.js';
import { addTurnFiles, closeTurn, fitHandbackBudget, newTurn, rebuildTimeline, sliceHumanTurns, turnEventFields } from './panel-timeline.js';
import { isPanelTurn, SUMMARY_CHARS, type TaskContext, type TaskRuntime } from './task-context.js';

const HUMAN_STOPPED = '用户停下了这一轮';

type TurnResult = { finalText?: string; error?: string; interrupted?: boolean; outcome?: TurnOutcome };

export class TaskTurns {
  constructor(private readonly ctx: TaskContext) {}

  // ───────────────────────────── 时间线 ─────────────────────────────

  timeline(task: TaskRecord, rt: TaskRuntime): PanelTurnItem[] {
    return (rt.timeline ??= rebuildTimeline(task, this.ctx.taskEvents(task.id, 0)));
  }

  beginTurn(task: TaskRecord, rt: TaskRuntime, actor: TurnActor, prompt: string, images?: InputImage[]): PanelTurnItem {
    rt.turn = newTurn(this.timeline(task, rt), actor, prompt, this.ctx.iso());
    if (images?.length) rt.turn.inputImages = images.map(i => nativeReference('input:' + task.id, i.data, i.mimeType)).join('');
    rt.finishingTurn = null;
    return rt.turn;
  }

  /** 结束进行中的回合，返回要附在结束事件上的字段（没有进行中的回合则为空）。 */
  endTurn(rt: TaskRuntime, result: TurnResult): Partial<HubEvent> {
    const turn = rt.turn;
    if (!turn) return {};
    rt.turn = null;
    addTurnFiles(turn, rt.pendingTouched);
    closeTurn(turn, this.ctx.iso(), result);
    return turnEventFields(turn);
  }

  /** 重启 / 停机打断的回合：内存里没有时，从任务卡片与事件日志找回指令原文。 */
  interruptedTurnFields(task: TaskRecord, rt: TaskRuntime): Partial<HubEvent> {
    if (rt.turn) return this.endTurn(rt, { interrupted: true });
    if (task.takeoverChannel !== 'panel') return { actor: 'orchestrator', userText: task.lastPrompt };
    const sent = this.ctx.taskEvents(task.id, task.takeoverStartSeq ?? 0).filter((e) => e.type === 'human_message').at(-1);
    return { actor: 'human', userText: sent?.userText ?? '' };
  }

  // ───────────────────────────── 交还包 ─────────────────────────────

  buildHandback(task: TaskRecord, handbackId: string, humanNote: string | undefined, terminalDiff: string[]): HandbackPackage {
    const start = task.takeoverStartSeq ?? null;
    const lost = start !== null && start + 1 < this.ctx.events.getMinRetainedSeq(); // 接手起点之后的事件已被裁剪
    const humanTurns = start === null ? [] : sliceHumanTurns(this.ctx.taskEvents(task.id, start));
    const channel: TakeoverChannel | null = task.takeoverChannel ?? null;
    let completeness: HandbackPackage['completeness'] = 'complete';
    if (channel === null || start === null || lost) completeness = 'possibly_incomplete';
    else if (channel === 'terminal' || task.terminalUsed) completeness = 'best_effort';
    return fitHandbackBudget(
      {
        handbackId,
        completeness,
        interruptedMidTurn: task.interruptedMidTurn === true,
        ...(humanNote ? { humanNote } : {}),
        humanTurns,
        workspaceDiff: [...new Set([...humanTurns.flatMap((t) => t.files), ...terminalDiff])],
        transcriptRef: { taskId: task.id, fromSeq: start ?? 0 },
      },
      this.ctx.config.get().maxWaitTextChars,
    );
  }

  /** 主控还没同步到的面板私聊（reply 自动解锁时随返回带给主控）：与交还包同一份数据。 */
  unsyncedChat(task: TaskRecord): HandbackPackage {
    return this.buildHandback({ ...task, takeoverStartSeq: task.unsyncedHumanFromSeq ?? null, takeoverChannel: 'panel' }, 'unsynced', undefined, []);
  }

  // ───────────────────────────── 人类回合收尾 ─────────────────────────────

  /** 人类回合进行中时先在锁外抓一次工作区差量（停下这一轮也要记得它改过什么）。 */
  async scanPanelTurn(taskId: string): Promise<string[]> {
    const task = this.ctx.registry.getTask(taskId);
    if (!task || !isPanelTurn(task)) return [];
    return this.ctx.tracker.refreshWorkspaceDiff(task.cwd, taskId, this.ctx.activeIn(task.cwd)).catch(() => []);
  }

  async stopHumanTurn(task: TaskRecord, rt: TaskRuntime, added: string[]): Promise<{ taskId: string; state: TaskState }> {
    const turn = rt.turn ?? this.beginTurn(task, rt, 'human', '');
    this.ctx.retireHandle(task.id, rt, true);
    task.interruptedMidTurn = true;
    await this.endHumanTurn(task, rt, turn, 'turn_failed', { error: HUMAN_STOPPED, interrupted: true }, added);
    return { taskId: task.id, state: task.state };
  }

  /** 锁内：结束一个人类回合，回到面板接手态（不增加往返轮数、不通知主控 wait）。 */
  async endHumanTurn(
    task: TaskRecord,
    rt: TaskRuntime,
    turn: PanelTurnItem,
    type: 'turn_completed' | 'turn_failed' | 'quota_exhausted',
    result: TurnResult,
    added: string[],
  ): Promise<void> {
    const ctx = this.ctx;
    clearTimeout(rt.watchdogTimer);
    addTurnFiles(turn, [...rt.pendingTouched, ...added]);
    ctx.flushTouched(task, rt);
    task.touchedFiles = [...new Set([...task.touchedFiles, ...added])];
    task.possibleConflicts = ctx.tracker.conflictsFor(task.cwd, task.id);
    ctx.apply(task, 'human_turn_end');
    task.stalledWarning = false;
    task.lastActivityAt = ctx.iso();
    if (result.error !== undefined) task.lastError = result.error;
    if (result.finalText !== undefined) {
      task.lastTurnSummary = truncateText(result.finalText.trim(), SUMMARY_CHARS).text;
      rt.lastFullReply = result.finalText;
    }
    rt.finishingTurn = null;
    const fields = this.endTurn(rt, result);
    const reply = result.finalText === undefined ? null : truncateText(result.finalText, ctx.config.get().maxWaitTextChars);
    await ctx.save(task);
    await ctx.emit(task, type, {
      ...fields,
      actor: 'human',
      ...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
      ...(reply ? { replyText: reply.text, ...(reply.truncated ? { truncated: true } : {}) } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    });
    ctx.armIdleRecycle(task.id, rt);
  }

  /** 人类回合出结果：锁外抓工作区差量（Codex 用 shell 写文件不报工具事件），再进锁收尾。 */
  finishHumanTurn(taskId: string, cwd: string, turn: PanelTurnItem, finalText: string, outcome?: TurnOutcome): void {
    const ctx = this.ctx;
    void (async () => {
      const added = await ctx.tracker.refreshWorkspaceDiff(cwd, taskId, ctx.activeIn(cwd)).catch(() => []);
      await ctx.withTaskLock(taskId, async () => {
        const task = ctx.loadTask(taskId);
        const rt = ctx.runtime(taskId);
        if (rt.turn !== turn || !isPanelTurn(task)) return; // 期间被停下或停机了
        await this.endHumanTurn(task, rt, turn, 'turn_completed', { finalText, ...(outcome !== undefined ? { outcome } : {}) }, added);
      });
    })().catch((e: Error) => ctx.log(`任务 #${taskId} 收尾人类回合出错：${e.message}`));
  }

  // ───────────────────────────── 回合后扫描 ─────────────────────────────

  /** 回合收尾后锁外执行：git 差量补抓（只在同目录无别的任务在跑时归属），再逐个进锁刷新同目录任务的冲突标记。 */
  afterTurnScan(taskId: string, cwd: string): void {
    const ctx = this.ctx;
    void (async () => {
      const last = ctx.runtime(taskId).timeline?.at(-1);
      const added = await ctx.tracker.refreshWorkspaceDiff(cwd, taskId, ctx.activeIn(cwd));
      if (last) addTurnFiles(last, added);
      for (const id of ctx.tracker.tasksIn(cwd)) {
        await ctx.withTaskLock(id, async () => {
          const task = ctx.registry.getTask(id);
          if (!task) return;
          let changed = false;
          if (id === taskId && added.length > 0) {
            const merged = [...new Set([...task.touchedFiles, ...added])];
            if (merged.length !== task.touchedFiles.length) {
              task.touchedFiles = merged;
              changed = true;
            }
          }
          const conflicts = ctx.tracker.conflictsFor(task.cwd, id);
          if (JSON.stringify(conflicts) !== JSON.stringify(task.possibleConflicts)) {
            task.possibleConflicts = conflicts;
            changed = true;
          }
          if (changed) await ctx.save(task);
        });
      }
    })().catch((e: Error) => ctx.log(`任务 #${taskId} 冲突扫描出错（忽略）：${e.message}`));
  }
}
