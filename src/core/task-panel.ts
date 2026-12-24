// Layer 4：面板接手与单聊（方案 A：严格单写者）——停下来让我聊、人类回合、交还给主控、面板详情。
// 允许导入：../shared/types.js、../shared/protocol-utils.js、../adapters/adapter.js、./state-machine.js、
//           ./panel-timeline.js、./task-input.js、./task-context.js、./task-turns.js、./task-native.js、./task-process.js。
//
// 运行中绝不插话；人类回合不计往返轮数；交还读回官方结论等外部 I/O 一律在锁外，
// 回到锁内后按 handoffEpoch 校验期间没被再次接手，并重新读取卡片。

import type { HandbackPackage, PanelTurnItem, TaskRecord, TaskState } from '../shared/types.js';
import { truncateText } from '../shared/protocol-utils.js';
import { extractLatestAssistantText } from '../adapters/adapter.js';
import { transition } from './state-machine.js';
import { buildSyncMessage, firstUnsyncedTurnId } from './panel-timeline.js';
import { assertHarnessEnabled, parseNonEmpty, parseTaskId, taskAttachments, TaskError } from './task-input.js';
import { clearTakeover, isPanelTurn, SUMMARY_CHARS, transitionCtx, type TaskContext } from './task-context.js';
import type { TaskTurns } from './task-turns.js';
import type { TaskNativeOps } from './task-native.js';
import type { TaskProcess } from './task-process.js';

const MAX_HUMAN_NOTE_CHARS = 2000;
/** 单条人类消息上限：超了直接拒绝，保证收下的原话能逐字交还。 */
export const MAX_HUMAN_TEXT_CHARS = 20_000;

export const NO_NEW_TURN_NOTE = '（接手期间没有新回合）';

export interface HandbackResult {
  taskId: string;
  state: TaskState;
  handbackId: string;
  handbackPackage: HandbackPackage;
  syncMessage: string;
}

/** 面板已持有的时间线前缀（增量拉取用）：同一份时间线（timelineKey）的前 count 个回合，最后一个的 id 为 lastId。 */
export interface KnownTurns {
  timelineKey: string;
  count: number;
  lastId: string;
}

export interface PanelTaskDetail {
  task: Omit<TaskRecord, 'ownerToken'>;
  initialPrompt: string;
  /** 时间线从第 turnsFrom 个回合起的部分；turnsFrom 为 0 即完整时间线。 */
  turns: PanelTurnItem[];
  turnsFrom: number;
  /** 当前时间线的标识：Daemon 重启或时间线重建后会变，面板据此丢弃旧缓存。 */
  timelineKey: string;
  firstUnsyncedTurnId: string | null;
  handbackPreview: HandbackPackage | null;
  conflicts: string[];
  latestSeq: number;
}

export class TaskPanel {
  constructor(
    private readonly ctx: TaskContext,
    private readonly turns: TaskTurns,
    private readonly native: TaskNativeOps,
    private readonly lifecycle: TaskProcess,
  ) {}

  /**
   * 用户显式介入（「停下来让我聊」）：运行中的回合先优雅打断；任务进入 takeover_done(panel)，锁住主控。
   * 停的是自己的人类回合时只停那一轮。
   */
  async panelTakeover(rawTaskId: string): Promise<{ taskId: string; state: TaskState; interruptedMidTurn: boolean }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const added = await this.turns.scanPanelTurn(id);
    return ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      const rt = ctx.runtime(id);
      const prev = task.state;
      const done = () => ({ taskId: id, state: task.state, interruptedMidTurn: task.interruptedMidTurn === true });
      if (isPanelTurn(task)) {
        await this.turns.stopHumanTurn(task, rt, added);
        return done();
      }
      if (prev !== 'working' && prev !== 'starting') assertHarnessEnabled(task.harness, ctx.config.get().enabledHarnesses);
      if (prev === 'takeover_done' && task.takeoverChannel === 'panel') return done();

      const interrupting = prev === 'working' || prev === 'starting';
      ctx.apply(task, 'panel_takeover');
      if (interrupting) ctx.retireHandle(id, rt, true);
      const fromTakeover = prev === 'takeover_done'; // 从终端接手态（或旧数据）切过来
      this.enterPanelChannel(task, fromTakeover);
      if (fromTakeover) task.terminalUsed = true;
      if (interrupting) task.interruptedMidTurn = true;
      delete task.archived;
      const turnFields = interrupting ? this.turns.endTurn(rt, { interrupted: true }) : {};
      clearTimeout(rt.idleTimer);
      ctx.flushTouched(task, rt);
      await ctx.save(task);
      if (!fromTakeover) await ctx.emit(task, 'user_takeover', turnFields);
      ctx.armIdleRecycle(id, rt);
      if (interrupting) this.turns.afterTurnScan(id, task.cwd);
      return done();
    });
  }

  /**
   * 用户在面板里给子代理发一句话。只在 idle 或面板接手态放行（运行中禁止插话）；经同一个 adapter.sendTurn 转发，
   * 不计无人值守往返轮数；回合结束后回到 takeover_done(panel)，主控一直锁着，直到用户显式交还。
   */
  async sendHumanTurn(rawTaskId: string, message: string, attachments?: unknown): Promise<{ taskId: string; state: TaskState }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const before = ctx.loadTask(id);
    assertHarnessEnabled(before.harness, ctx.config.get().enabledHarnesses);
    assertCanChat(before);
    const files = await taskAttachments(before.cwd, attachments);
    const text = parseNonEmpty(message, 'text') + files.suffix;
    if (text.length > MAX_HUMAN_TEXT_CHARS) throw new TaskError('invalid_input', `单条消息最多 ${MAX_HUMAN_TEXT_CHARS} 字，请分开发`);
    if (this.native.needsUnarchive(id)) await this.native.ensureNativeUnarchived(id);
    await ctx.tracker.markBaseline(before.cwd).catch(() => undefined); // 本轮改动的起点

    for (;;) {
      await ctx.closingProcs.get(id); // 旧进程还没退干净就不开新的写入方
      const result = await ctx.withTaskLock(id, async () => {
        if (ctx.closingProcs.has(id)) return null;
        const task = ctx.loadTask(id);
        assertHarnessEnabled(task.harness, ctx.config.get().enabledHarnesses);
        assertCanChat(task);
        const rt = ctx.runtime(id);
        const entering = task.state === 'idle';
        if (entering) this.enterPanelChannel(task, false);
        ctx.apply(task, 'human_turn_start');
        delete task.lastError;
        delete task.archived;
        task.stalledWarning = false;
        task.lastActivityAt = ctx.iso();
        clearTimeout(rt.idleTimer);
        const turn = this.turns.beginTurn(task, rt, 'human', text, files.images); // 须在写事件之前：时间线回填不能把本轮算两遍
        task.unsyncedHumanFromSeq ??= ctx.events.getLatestSeq();
        task.unsyncedHumanTurns = (task.unsyncedHumanTurns ?? 0) + 1;
        await ctx.save(task);
        if (entering) await ctx.emit(task, 'user_takeover');
        await ctx.emit(task, 'human_message', { actor: 'human', userText: text });

        if (rt.handle) {
          const h = rt.handle;
          h.sendTurn(text, files.images).catch((e: Error) => {
            ctx.log(`任务 #${id} 发送人类回合失败，强杀进程交给退出回调处理：${e.message}`);
            void h.forceKill().catch(() => undefined);
          });
          ctx.armWatchdog(id, rt);
        } else {
          const err = await this.lifecycle.startProcess(task, rt, ctx.getAdapter(task.harness), text, task.sessionId, files.images);
          if (err) await this.turns.endHumanTurn(task, rt, turn, 'turn_failed', { error: err }, []);
        }
        return { taskId: id, state: task.state };
      });
      if (result) return result;
    }
  }

  /**
   * 交还给主控（带可选备注）。
   * - 纯面板接手：按 takeoverStartSeq 从事件流精确切出人类原话与子代理回复（completeness=complete）。
   * - 动用过原生终端（或旧数据）：锁外调官方接口读回最新结论，如实标 best_effort / possibly_incomplete；
   *   读回失败则留在原态、记 lastError 并报错（可重试交还或再次接手）。
   */
  async handback(rawTaskId: string, humanNote?: string): Promise<HandbackResult> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const note = humanNote?.trim() ? truncateText(humanNote.trim(), MAX_HUMAN_NOTE_CHARS).text : undefined;

    const snap = await ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      const r = transition(task.state, 'handback_succeeded', transitionCtx(task));
      if (!r.ok) throw new TaskError('invalid_state', `任务 #${id} 当前不能交还：${r.reason}`);
      if (!task.sessionId) throw new TaskError('invalid_state', `任务 #${id} 没有会话，无法读回结论`);
      return { task, epoch: ctx.runtime(id).handoffEpoch, panelOnly: task.takeoverChannel === 'panel' && !task.terminalUsed };
    });

    let latest: string | null = null;
    let terminalDiff: string[] = [];
    if (!snap.panelOnly) {
      assertHarnessEnabled(snap.task.harness, ctx.config.get().enabledHarnesses);
      try {
        const profileDir = ctx.profileDir(snap.task);
        const history = await ctx.getAdapter(snap.task.harness).readHistory({
          cwd: snap.task.cwd,
          sessionId: snap.task.sessionId!,
          ...(profileDir ? { profileDir } : {}),
        });
        latest = extractLatestAssistantText(history);
      } catch (err) {
        const msg = `读取终端里的最新结论失败：${(err as Error).message}`;
        await ctx.withTaskLock(id, async () => {
          const t = ctx.loadTask(id);
          t.lastError = msg;
          await ctx.save(t);
        });
        throw new TaskError('readback_failed', `${msg}（可稍后再点「交给主控继续」，或「点开亲自聊」）`);
      }
      terminalDiff = await ctx.tracker.refreshWorkspaceDiff(snap.task.cwd, id, ctx.activeIn(snap.task.cwd)).catch(() => []);
    }

    return ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      const rt = ctx.runtime(id);
      if (rt.handoffEpoch !== snap.epoch) throw new TaskError('invalid_state', `任务 #${id} 在交还期间又被接手了，请重试`);
      const pkg = this.turns.buildHandback(task, `hb_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`, note, terminalDiff);
      ctx.apply(task, 'handback_succeeded');

      let body: string;
      if (snap.panelOnly) {
        const last = pkg.humanTurns.at(-1)?.childFinal;
        body = last ?? `${NO_NEW_TURN_NOTE}${task.lastTurnSummary ? `\n${task.lastTurnSummary}` : ''}`;
      } else {
        const before = rt.lastReplyBeforeTakeover?.trim() ?? null;
        const noNewTurn = latest === null || (before !== null && latest === before);
        body = noNewTurn ? `${NO_NEW_TURN_NOTE}${latest ? `\n${latest}` : ''}` : latest!;
        if (noNewTurn) pkg.completeness = 'possibly_incomplete';
        if (latest) task.lastTurnSummary = truncateText(latest, SUMMARY_CHARS).text;
        rt.lastFullReply = latest;
      }
      const reply = truncateText(body, ctx.config.get().maxWaitTextChars);

      const syncMessage = buildSyncMessage(task, pkg, snap.panelOnly ? task.lastTurnSummary : reply.text);
      task.autoRounds = 0;
      task.detachMode = false;
      task.stalledWarning = false;
      clearTakeover(task);
      task.lastHandbackId = pkg.handbackId;
      delete task.lastError;
      task.lastActivityAt = ctx.iso();
      rt.lastReplyBeforeTakeover = null;
      rt.terminalLaunched = false;
      await ctx.save(task);
      await ctx.emit(task, 'handback_completed', {
        replyText: reply.text,
        ...(reply.truncated ? { truncated: true } : {}),
        ...(note ? { humanNote: note } : {}),
        handbackId: pkg.handbackId,
        handbackPackage: pkg,
      });
      ctx.armIdleRecycle(id, rt);
      return { taskId: id, state: task.state, handbackId: pkg.handbackId, handbackPackage: pkg, syncMessage };
    });
  }

  /** 面板单任务详情（只读、绝不含 ownerToken）。 */
  async getPanelTaskDetail(rawTaskId: string, known?: KnownTurns): Promise<PanelTaskDetail> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    return ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      const all = this.turns.timeline(task, ctx.runtime(id));
      const timelineKey = timelineKeyOf(all);
      const turnsFrom = stablePrefix(all, timelineKey, known);
      const { ownerToken: _owner, ...safe } = task;
      return {
        task: safe,
        initialPrompt: task.initialPrompt ?? '',
        turns: structuredClone(all.slice(turnsFrom)), // 面板已持有的不变前缀不再重复复制与传输
        turnsFrom,
        timelineKey,
        firstUnsyncedTurnId: task.unsyncedHumanFromSeq == null ? null : firstUnsyncedTurnId(all, task.unsyncedHumanTurns ?? 0),
        handbackPreview: task.takeoverChannel === 'panel' ? this.turns.buildHandback(task, 'preview', undefined, []) : null,
        conflicts: task.possibleConflicts,
        latestSeq: ctx.events.getLatestSeq(),
      };
    });
  }

  /** keepStart：从另一种接手方式切过来时保留原起点与打断标记。 */
  private enterPanelChannel(task: TaskRecord, keepStart: boolean): void {
    task.takeoverChannel = 'panel';
    if (!keepStart || task.takeoverStartSeq == null) task.takeoverStartSeq = this.ctx.events.getLatestSeq();
    if (!keepStart) {
      task.terminalUsed = false;
      task.interruptedMidTurn = false;
    }
    task.lastActivityAt = this.ctx.iso();
  }
}

function assertCanChat(task: TaskRecord): void {
  if (task.state === 'idle' || (task.state === 'takeover_done' && task.takeoverChannel === 'panel')) return;
  const why =
    task.state === 'working' || task.state === 'starting'
      ? '子代理正在运行，运行中不能插话；请先点「停下来让我聊」'
      : task.state === 'takeover_done'
        ? '当前是终端接手态，请先点「停下来让我聊」切到面板'
        : task.state === 'paused_round_limit' || task.state === 'quota_exhausted'
          ? '请先点「停下来让我聊」接手'
          : `当前状态（${task.state}）不能发消息`;
  throw new TaskError('invalid_state', `任务 #${task.id}：${why}`);
}

// ───────────────────────────── 增量时间线 ─────────────────────────────

/** 每份时间线数组一个随机标识（数组只在运行态首次建立时创建，之后原地追加）。 */
const timelineKeys = new WeakMap<PanelTurnItem[], string>();

function timelineKeyOf(turns: PanelTurnItem[]): string {
  let key = timelineKeys.get(turns);
  if (!key) {
    key = `tl_${Math.random().toString(36).slice(2, 10)}`;
    timelineKeys.set(turns, key);
  }
  return key;
}

/**
 * 面板已持有、且之后不会再变的回合数。最后两个回合永远重发：回合收尾后的锁外差量扫描
 * 可能晚到并给“上一个”回合补改动文件；更早且已结束的回合只读不改。任何一项对不上就整份重发。
 */
function stablePrefix(turns: PanelTurnItem[], timelineKey: string, known: KnownTurns | undefined): number {
  if (!known || known.timelineKey !== timelineKey) return 0;
  const n = Math.floor(known.count);
  if (!(n > 0) || n > turns.length - 2 || turns[n - 1]!.id !== known.lastId) return 0;
  for (let i = 0; i < n; i++) if (turns[i]!.completedAt == null) return 0;
  return n;
}
