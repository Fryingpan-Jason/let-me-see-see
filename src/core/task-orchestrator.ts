// Layer 4：主控回合（S4 / S5）——spawn / reply（含空闲回收后的自动 resume）/ cancel / abort / claim /
// transcript，以及网页按钮 [继续放行] / [重试]。
// 允许导入：../shared/types.js、../shared/paths.js、../shared/protocol-utils.js、../infra/security.js、
//           ../adapters/adapter.js（仅类型）、./panel-timeline.js、./task-input.js、./task-context.js、
//           ./task-turns.js、./task-native.js、./task-process.js。
//
// 改状态的操作都在 withTaskLock 里重新读取卡片后再校验；要等旧进程退净（closingProcs）或原生取消归档的，
// 一律先在锁外等，进锁后再确认一次（单写者）。

import type { HandbackPackage, TaskRecord, TaskState, TranscriptMessage } from '../shared/types.js';
import { normalizeTaskId } from '../shared/paths.js';
import { truncateText } from '../shared/protocol-utils.js';
import { deriveConversationOwnerToken } from '../infra/security.js';
import type { HarnessAdapter } from '../adapters/adapter.js';
import { sliceHumanTurns } from './panel-timeline.js';
import {
  assertHarnessEnabled,
  MAX_NAME_CHARS,
  MAX_OWNER_TOKEN_CHARS,
  newOwnerToken,
  parseCwd,
  parseEffort,
  parseHarness,
  parseNonEmpty,
  parseOwnerToken,
  parseTaskId,
  taskAttachments,
  TaskError,
} from './task-input.js';
import { clearTakeover, isPanelTurn, type TaskContext } from './task-context.js';
import type { TaskTurns } from './task-turns.js';
import type { TaskNativeOps } from './task-native.js';
import type { TaskProcess } from './task-process.js';

const MAX_TRANSCRIPT_PAGE = 200;

/** 只在发给适配器时拼接，时间线与事件始终保留主控原文。 */
function promptForDelivery(task: TaskRecord): string {
  return task.retryAuthWrapper ? `${task.retryAuthWrapper}\n\n${task.lastPrompt}` : task.lastPrompt;
}

export interface SpawnInput {
  harness: string;
  cwd: string;
  prompt: string;
  attachments?: unknown;
  ownerToken?: string;
  ownerLabel?: string;
  name?: string;
  model?: string;
  effort?: string;
  profile?: string;
  parentTaskId?: string;
  fast?: boolean;
  strictConfig?: boolean;
  /** 创建任务时固定，旧任务缺省沿用原有写权限。 */
  readOnly?: boolean;
  masterHost?: string;
  masterSessionId?: string;
  conversationId?: string;
  conversationTitle?: string;
}

export interface ReplyResult {
  taskId: string;
  state: TaskState;
  unsyncedHumanChat?: HandbackPackage;
}

export interface SpawnResult {
  taskId: string;
  ownerToken: string;
  state: TaskState;
  latestSeq: number;
}

export class TaskOrchestrator {
  constructor(
    private readonly ctx: TaskContext,
    private readonly turns: TaskTurns,
    private readonly native: TaskNativeOps,
    private readonly lifecycle: TaskProcess,
  ) {}

  async spawn(input: SpawnInput): Promise<SpawnResult> {
    const ctx = this.ctx;
    const harness = parseHarness(input.harness);
    assertHarnessEnabled(harness, ctx.config.get().enabledHarnesses);
    if (input.readOnly && harness === 'agy') {
      throw new TaskError('invalid_input', 'Antigravity 暂不支持只读任务，请用 Codex 或 Claude Code。');
    }
    const cwd = parseCwd(input.cwd);
    const files = await taskAttachments(cwd, input.attachments);
    const prompt = parseNonEmpty(input.prompt, 'prompt') + files.suffix;
    const rawConversationId = input.conversationId?.trim();
    const conversationId = rawConversationId ? truncateText(rawConversationId, MAX_OWNER_TOKEN_CHARS).text : undefined;
    const rawConversationTitle = input.conversationTitle?.trim();
    const conversationTitle = rawConversationTitle ? truncateText(rawConversationTitle, MAX_NAME_CHARS).text : undefined;
    const ownerToken =
      input.ownerToken !== undefined
        ? parseOwnerToken(input.ownerToken)
        : rawConversationId
          ? deriveConversationOwnerToken(rawConversationId)
          : newOwnerToken();
    let adapter: HarnessAdapter;
    try {
      adapter = ctx.getAdapter(harness);
    } catch (err) {
      throw new TaskError('invalid_input', (err as Error).message);
    }

    const id = ctx.registry.allocateNumericId();
    // 目录空闲期间的人工修改不应算给新任务。已有任务时保留它正在使用的基线。
    const baseline = ctx.activeIn(cwd).length ? ctx.tracker.ensureBaseline(cwd) : ctx.tracker.markBaseline(cwd);
    void baseline.catch(() => undefined);
    const at = ctx.iso();
    const task: TaskRecord = {
      id,
      name: input.name ? truncateText(input.name.trim(), MAX_NAME_CHARS).text : `${harness}-${id}`,
      harness,
      profile: input.profile?.trim() || 'default',
      cwd,
      ...(input.model ? { model: input.model.trim() } : {}),
      ...(input.effort ? { effort: parseEffort(input.effort) } : {}),
      fast: input.fast === true,
      ...(input.readOnly ? { readOnly: true } : {}),
      ...(input.strictConfig === true ? { strictConfig: true } : {}),
      ...(input.masterHost?.trim() ? { masterHost: truncateText(input.masterHost.trim(), MAX_NAME_CHARS).text } : {}),
      ...(input.masterSessionId?.trim() ? { masterSessionId: truncateText(input.masterSessionId.trim(), MAX_OWNER_TOKEN_CHARS).text } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(conversationTitle ? { conversationTitle } : {}),
      sessionId: null,
      ownerToken,
      ...(input.ownerLabel ? { ownerLabel: truncateText(input.ownerLabel.trim(), MAX_NAME_CHARS).text } : {}),
      parentTaskId: input.parentTaskId ? normalizeTaskId(input.parentTaskId) : null,
      state: 'starting',
      detachMode: false,
      stalledWarning: false,
      autoRounds: 0,
      initialPrompt: prompt,
      lastPrompt: prompt,
      ...(files.paths.length ? { lastAttachments: files.paths } : {}),
      lastTurnSummary: '',
      touchedFiles: [],
      possibleConflicts: [],
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
    };

    return ctx.withTaskLock(id, async () => {
      const wrapper = task.readOnly
        ? '【让我看看 只读任务】仅查看工作目录内的材料并回复。禁止写入、提交、安装、外发、付费操作或申请扩权。'
        : ctx.config.get().authWrapperPrompt.trim();
      if (wrapper) task.retryAuthWrapper = wrapper;
      await ctx.save(task);
      const rt = ctx.runtime(id);
      this.turns.beginTurn(task, rt, 'orchestrator', prompt, files.images);
      const err = await this.lifecycle.startProcess(task, rt, adapter, promptForDelivery(task), null, files.images);
      if (err) {
        ctx.apply(task, 'start_failed');
        task.lastError = err;
        await ctx.save(task);
        await ctx.emit(task, 'failed', { error: err, ...this.turns.endTurn(rt, { error: err }) });
      }
      return { taskId: id, ownerToken, state: task.state, latestSeq: ctx.events.getLatestSeq() };
    });
  }

  async reply(rawTaskId: string, ownerToken: string, message: string, attachments?: unknown): Promise<ReplyResult> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const before = ctx.loadTask(id);
    assertOwner(before, ownerToken);
    assertHarnessEnabled(before.harness, ctx.config.get().enabledHarnesses);
    const files = await taskAttachments(before.cwd, attachments);
    const text = parseNonEmpty(message, 'message') + files.suffix;
    if (this.native.needsUnarchive(id)) {
      await this.native.ensureNativeUnarchived(id);
    }
    for (;;) {
      const closing = ctx.closingProcs.get(id); // 旧进程还没退干净就不开新的写入方
      if (closing) await closing;
      const result = await ctx.withTaskLock(id, async () => (ctx.closingProcs.has(id) ? null : this.replyInLock(id, ownerToken, text, files)));
      if (result) return result;
    }
  }

  /**
   * 锁内的主控回合。用户在面板里聊过还没同步时：纯面板接手（没在跑、没动过原生终端）自动解锁，
   * 把那段私聊随本次返回带给主控，杜绝信息断层。
   */
  private async replyInLock(id: string, ownerToken: string, text: string, files: Awaited<ReturnType<typeof taskAttachments>>): Promise<ReplyResult> {
    const ctx = this.ctx;
    const task = ctx.loadTask(id);
    assertOwner(task, ownerToken);
    assertHarnessEnabled(task.harness, ctx.config.get().enabledHarnesses);
    assertNotPanelTurn(task);
    let chat: HandbackPackage | undefined;
    if (task.unsyncedHumanFromSeq != null) {
      const lockedByPanel = task.state === 'takeover_done' && task.takeoverChannel === 'panel' && !task.terminalUsed;
      if (lockedByPanel || task.state === 'idle') {
        chat = this.turns.unsyncedChat(task);
        if (lockedByPanel) {
          ctx.apply(task, 'handback_succeeded');
          task.autoRounds = 0;
        }
        clearTakeover(task);
      }
    }
    ctx.apply(task, 'reply');
    delete task.lastError;
    delete task.archived;
    task.lastPrompt = text;
    if (files.paths.length) task.lastAttachments = files.paths;
    else delete task.lastAttachments;
    task.stalledWarning = false;
    task.lastActivityAt = ctx.iso();
    const rt = ctx.runtime(id);
    clearTimeout(rt.idleTimer);
    this.turns.beginTurn(task, rt, 'orchestrator', text, files.images);
    await ctx.save(task);

    if (rt.handle) {
      const h = rt.handle;
      h.sendTurn(text, files.images).catch((e: Error) => {
        ctx.log(`任务 #${id} 发送回合失败，强杀进程交给退出回调处理：${e.message}`);
        void h.forceKill().catch(() => undefined);
      });
      ctx.armWatchdog(id, rt);
    } else {
      // 后台进程已被空闲回收（或尚未挂载）：按 session_id 无感 resume，并把这条消息作为首轮发出
      const err = await this.lifecycle.startProcess(task, rt, ctx.getAdapter(task.harness), text, task.sessionId, files.images);
      if (err) {
        ctx.apply(task, 'turn_failed');
        task.lastError = err;
        await ctx.save(task);
        await ctx.emit(task, 'turn_failed', { error: err, ...this.turns.endTurn(rt, { error: err }) });
      }
    }
    return { taskId: id, state: task.state, ...(chat ? { unsyncedHumanChat: chat } : {}) };
  }

  /**
   * 打断当前回合并回 idle（会话保留）。working 时退役当前进程（interrupt → 关闭），代际号 +1 让迟到的回合结果作废；
   * 下次 reply 按 session_id 自动 resume，彻底避免“上一回合的结果被当成新回合”的竞态。
   */
  async cancel(rawTaskId: string, ownerToken: string): Promise<{ taskId: string; state: TaskState }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    return ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      assertOwner(task, ownerToken);
      assertNotPanelTurn(task);
      return this.cancelInLock(task, '主控取消了尚未完成的启动');
    });
  }

  /** 网页 [中止]：与 cancel 同语义，但由用户发起，不要求 owner_token；停的是人类回合时仍保持接手态。 */
  async abort(rawTaskId: string): Promise<{ taskId: string; state: TaskState }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const added = await this.turns.scanPanelTurn(id);
    return ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      if (isPanelTurn(task)) return this.turns.stopHumanTurn(task, ctx.runtime(id), added);
      return this.cancelInLock(task, '用户在状态页中止了尚未完成的启动');
    });
  }

  private async cancelInLock(task: TaskRecord, failedReason: string): Promise<{ taskId: string; state: TaskState }> {
    const ctx = this.ctx;
    const prev = task.state;
    ctx.apply(task, 'cancel');
    if (task.state === prev) return { taskId: task.id, state: prev }; // 幂等：无运行中回合
    const rt = ctx.runtime(task.id);
    ctx.retireHandle(task.id, rt, true);
    this.turns.endTurn(rt, { interrupted: true });
    if (task.state !== 'failed') delete task.lastError; // 落到 failed 时下面会写入新的原因
    task.lastActivityAt = ctx.iso();
    task.stalledWarning = false;
    await ctx.save(task);
    if (task.state === 'failed') await ctx.emit(task, 'failed', { error: failedReason });
    return { taskId: task.id, state: task.state };
  }

  /** 随时允许认领（不猜原对话是否关闭）；认领成功后向【原】归属方写入 claimed 事件。 */
  async claim(rawTaskId: string, ownerToken?: string, ownerLabel?: string, masterHost?: string): Promise<{ taskId: string; ownerToken: string; state: TaskState }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const next = ownerToken === undefined || ownerToken === '' ? newOwnerToken() : parseOwnerToken(ownerToken);
    return ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      const prevOwner = task.ownerToken;
      if (ownerLabel !== undefined) task.ownerLabel = truncateText(ownerLabel.trim(), MAX_NAME_CHARS).text;
      if (prevOwner === next) {
        if (ownerLabel !== undefined) await ctx.save(task);
        return { taskId: id, ownerToken: next, state: task.state };
      }
      task.ownerToken = next;
      if (masterHost?.trim()) task.masterHost = truncateText(masterHost.trim(), MAX_NAME_CHARS).text;
      task.lastActivityAt = ctx.iso();
      await ctx.save(task);
      await ctx.emit(task, 'claimed', {}, prevOwner);
      return { taskId: id, ownerToken: next, state: task.state };
    });
  }

  /**
   * 只读翻历史（走官方接口，要等外部 I/O，所以不进锁）。tail：只取最后 N 条（忽略 offset）；
   * unsyncedOnly：只取主控还没同步到的面板私聊。两者都不改任何任务状态。
   */
  async transcript(
    rawTaskId: string,
    offset = 0,
    limit = 50,
    opts: { tail?: number; unsyncedOnly?: boolean } = {},
  ): Promise<{ taskId: string; total: number; offset: number; messages: TranscriptMessage[]; unsyncedTurns?: number }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const task = ctx.loadTask(id);
    let all: TranscriptMessage[];
    let unsyncedTurns: number | undefined;
    if (opts.unsyncedOnly) {
      const from = task.unsyncedHumanFromSeq;
      const turns = from == null ? [] : sliceHumanTurns(ctx.taskEvents(id, from));
      const running = isPanelTurn(task);
      unsyncedTurns = turns.length;
      all = turns.flatMap((t, i): TranscriptMessage[] => [
        { role: 'user', blocks: [{ type: 'text', text: t.text }] },
        { role: 'assistant', blocks: [{ type: 'text', text: running && i === turns.length - 1 ? '（这一轮还在进行中）' : t.childFinal }] },
      ]);
    } else {
      assertHarnessEnabled(task.harness, ctx.config.get().enabledHarnesses);
      if (!task.sessionId) throw new TaskError('invalid_state', `任务 #${id} 尚未建立会话，没有历史可读`);
      const profileDir = ctx.profileDir(task);
      all = await ctx.getAdapter(task.harness).readHistory({
        cwd: task.cwd,
        sessionId: task.sessionId,
        ...(profileDir ? { profileDir } : {}),
      });
    }
    const clamp = (n: number): number => Math.min(Math.max(1, Math.floor(n)), MAX_TRANSCRIPT_PAGE);
    const tail = opts.tail === undefined ? null : clamp(opts.tail);
    const from = tail === null ? Math.max(0, Math.floor(offset)) : Math.max(0, all.length - tail);
    return {
      taskId: id,
      total: all.length,
      offset: from,
      messages: all.slice(from, from + (tail ?? clamp(limit))),
      ...(unsyncedTurns === undefined ? {} : { unsyncedTurns }),
    };
  }

  /** 任务自己的工作目录。 */
  taskCwd(rawTaskId: string): string {
    return this.ctx.loadTask(parseTaskId(rawTaskId)).cwd;
  }

  // ───────────────────────────── 网页按钮：继续放行 / 重试 ─────────────────────────────

  /** 网页 [继续放行]：paused_round_limit → idle，轮数清零，发 resumed_by_user。 */
  async resumeRoundLimit(rawTaskId: string): Promise<{ taskId: string; state: TaskState }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    return ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      ctx.apply(task, 'resume_round_limit');
      delete task.lastError;
      task.autoRounds = 0;
      task.lastActivityAt = ctx.iso();
      await ctx.save(task);
      await ctx.emit(task, 'resumed_by_user');
      ctx.armIdleRecycle(id, ctx.runtime(id));
      return { taskId: id, state: task.state };
    });
  }

  /** 网页 [重试]：按本轮实际派发内容重发；后台进程已回收则自动 resume。 */
  async retryQuota(rawTaskId: string): Promise<{ taskId: string; state: TaskState }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const before = ctx.loadTask(id);
    assertHarnessEnabled(before.harness, ctx.config.get().enabledHarnesses);
    const files = await taskAttachments(before.cwd, before.lastAttachments);
    if (this.native.needsUnarchive(id)) await this.native.ensureNativeUnarchived(id);
    await ctx.closingProcs.get(id); // 旧进程还没退干净就不开新的写入方
    return ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      assertHarnessEnabled(task.harness, ctx.config.get().enabledHarnesses);
      const rt = ctx.runtime(id);
      ctx.apply(task, 'retry_quota');
      delete task.lastError;
      task.stalledWarning = false;
      task.lastActivityAt = ctx.iso();
      clearTimeout(rt.idleTimer);
      delete task.archived;
      const prompt = promptForDelivery(task);
      this.turns.beginTurn(task, rt, 'orchestrator', task.lastPrompt, files.images);
      await ctx.save(task);
      if (rt.handle) {
        const h = rt.handle;
        h.sendTurn(prompt, files.images).catch((e: Error) => {
          ctx.log(`任务 #${id} 重试发送失败，强杀进程交给退出回调处理：${e.message}`);
          void h.forceKill().catch(() => undefined);
        });
        ctx.armWatchdog(id, rt);
      } else {
        const err = await this.lifecycle.startProcess(task, rt, ctx.getAdapter(task.harness), prompt, task.sessionId, files.images);
        if (err) {
          ctx.apply(task, 'turn_failed');
          task.lastError = err;
          await ctx.save(task);
          await ctx.emit(task, 'turn_failed', { error: err, ...this.turns.endTurn(rt, { error: err }) });
        }
      }
      return { taskId: id, state: task.state };
    });
  }
}

function assertOwner(task: TaskRecord, ownerToken: string): void {
  if (typeof ownerToken !== 'string' || ownerToken !== task.ownerToken) {
    throw new TaskError('owner_mismatch', '归属不匹配，请先调用 claim 认领任务');
  }
}

function assertNotPanelTurn(task: TaskRecord): void {
  if (isPanelTurn(task)) throw new TaskError('invalid_state', `任务 #${task.id} 当前不能执行该操作：用户接手中`);
}
