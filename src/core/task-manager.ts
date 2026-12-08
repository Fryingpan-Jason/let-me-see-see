// 蓝图 #20 · Layer 4：大管家——把任务卡片、状态机、定时器和适配器串在一起。
// 允许导入：../shared/*、../infra/win-process.js、../store/*、../adapters/adapter.js、../adapters/index.js、
//           ./state-machine.js、./conflict-tracker.js、./panel-timeline.js（绝不导入 ws / HTTP）。
//
// 三条铁律（design §4.1 / §4.2）：
// ① 所有改任务状态的入口——MCP 操作、适配器回调、全部定时器——都进同一把单任务锁 withTaskLock；
// ② 锁内只做「重读最新状态 → 查表校验 → 改状态 → 落盘 → 写事件 → 发起异步动作/设定时器」，绝不 await 外部等待；
// ③ 回调与定时器都带 generation（及 handoffEpoch），进锁后与当前运行态比对，不一致直接丢弃。
//
// S4：spawn / reply（含空闲回收后的自动 resume）/ cancel、往返软上限、额度用尽、空闲回收、看门狗。
// S5：claim / transcript / 重启恢复 / gracefulStopAll。
// S6：接手与交还（handoff / attach / handback）、网页按钮（继续放行 / 重试 / 中止）、可能冲突跟踪。
// 方案 A（严格单写者）：面板接手 / 面板单聊 / 分层交还包 / 时间线 / 归档。运行中绝不插话；人类回合不计往返轮数。

import {
  HARNESS_TYPES,
  type AttachSpec,
  type HandbackPackage,
  type HarnessType,
  type HubEventType,
  type HubEvent,
  type ModelOption,
  type PanelTurnItem,
  type TakeoverChannel,
  type TaskRecord,
  type TaskState,
  type TranscriptMessage,
  type TurnActor,
  type UiStreamMessage,
} from '../shared/types.js';
import { normalizeTaskId, normalizeWinPath, ValidationError } from '../shared/paths.js';
import { truncateText } from '../shared/protocol-utils.js';
import { BUILTIN_MODELS, formatDisplayModel, matchModelOption, splitAgyModel } from '../shared/model-catalog.js';
import type { ConfigStore } from '../store/config-store.js';
import type { EventStore } from '../store/event-store.js';
import type { RegistryStore } from '../store/registry-store.js';
import { launchAttachTerminal, resolveInstallLayout } from '../infra/win-process.js';
import { deriveConversationOwnerToken } from '../infra/security.js';
import {
  extractLatestAssistantText,
  type AdapterCallbacks,
  type HarnessAdapter,
  type NativeSessionResult,
  type RunningSessionHandle,
  type SessionRef,
} from '../adapters/adapter.js';
import { getAdapter as defaultGetAdapter } from '../adapters/index.js';
import { transition, type StateAction, type TransitionCtx } from './state-machine.js';
import { ConflictTracker } from './conflict-tracker.js';
import {
  addTurnFiles,
  appendStep,
  appendStream,
  appendThinking,
  buildSyncMessage,
  closeTurn,
  firstUnsyncedTurnId,
  fitHandbackBudget,
  newTurn,
  rebuildTimeline,
  sliceHumanTurns,
  turnEventFields,
} from './panel-timeline.js';

const SUMMARY_CHARS = 200;
const MAX_TRANSCRIPT_PAGE = 200;
/** agenthub stop 时每个后台进程的优雅关闭时限，超时即经 Job Object 强杀。 */
const STOP_GRACE_MS = 3000;
const MAX_NAME_CHARS = 64;
const MAX_OWNER_TOKEN_CHARS = 128;
const MAX_HUMAN_NOTE_CHARS = 2000;
/** 单条人类消息上限：超了直接拒绝，保证收下的原话能逐字交还。 */
export const MAX_HUMAN_TEXT_CHARS = 20_000;
const HUMAN_STOPPED = '用户停下了这一轮';
export interface CurrentModel {
  model: string | null;
  displayModel: string | null;
  effort: string | null;
  fast: boolean;
}

export interface ModelOptions {
  harness: HarnessType;
  current: CurrentModel;
  canSwitch: boolean;
  supportsFast: boolean;
  models: ModelOption[];
}

export const NO_NEW_TURN_NOTE = '（接手期间没有新回合）';

/** 后台正在干活或交接中：不能回收进程。 */
const BUSY: ReadonlySet<TaskState> = new Set(['starting', 'working', 'handing_off']);
/** 这些状态下不能换模型。 */
const NO_MODEL_SWITCH: ReadonlySet<TaskState> = new Set([...BUSY, 'takeover']);

/** 无回合运行、无人接手、可空闲回收后台进程的状态（requirements §4 矩阵“空闲 10 分钟回收”列）。 */
const RECYCLABLE: ReadonlySet<TaskState> = new Set(['idle', 'paused_round_limit', 'quota_exhausted']);

export type TaskErrorCode = 'not_found' | 'owner_mismatch' | 'invalid_state' | 'invalid_input' | 'readback_failed';

export class TaskError extends Error {
  constructor(
    public readonly code: TaskErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TaskError';
  }
}

export interface SpawnInput {
  harness: string;
  cwd: string;
  prompt: string;
  ownerToken?: string;
  ownerLabel?: string;
  name?: string;
  model?: string;
  effort?: string;
  profile?: string;
  parentTaskId?: string;
  fast?: boolean;
  masterHost?: string;
  masterSessionId?: string;
  conversationId?: string;
  conversationTitle?: string;
}

export interface UnsyncedHumanChat {
  turns: Array<{ user: string; assistant: string }>;
  changedFiles: string[];
  interruptedMidTurn: boolean;
  truncated?: boolean;
}

export interface ReplyResult {
  taskId: string;
  state: TaskState;
  unsyncedHumanChat?: UnsyncedHumanChat;
}

export interface SpawnResult {
  taskId: string;
  ownerToken: string;
  state: TaskState;
  latestSeq: number;
}

export interface HandbackResult {
  taskId: string;
  state: TaskState;
  handbackId: string;
  handbackPackage: HandbackPackage;
  syncMessage: string;
}

export interface PanelTaskDetail {
  task: Omit<TaskRecord, 'ownerToken'>;
  initialPrompt: string;
  turns: PanelTurnItem[];
  firstUnsyncedTurnId: string | null;
  handbackPreview: HandbackPackage | null;
  conflicts: string[];
  latestSeq: number;
}

export interface StopReport {
  gracefulClosed: number;
  forceKilled: number;
  remainingPids: number[];
}

export interface TaskManagerDeps {
  registry: RegistryStore;
  events: EventStore;
  config: ConfigStore;
  getAdapter?: (harness: HarnessType) => HarnessAdapter;
  now?: () => number;
  log?: (message: string) => void;
  /** 弹原生 CLI 接手终端；默认 win-process.launchAttachTerminal（测试注入假函数，绝不在屏幕上弹窗）。 */
  launchAttachTerminal?: (taskId: string) => void;
  conflictTracker?: ConflictTracker;
}

interface TaskRuntime {
  generation: number; // 每次 startSession 递增；主动退役进程时也递增，让旧回调全部作废
  handoffEpoch: number; // 每次进入 handing_off 或重启重连递增（S6）
  handle: RunningSessionHandle | null;
  attachConnId: string | null; // 仅存字符串 ID，WebSocket 留在 http-server（S6）
  inRestartReconnectWindow: boolean; // S5/S6
  terminalLaunched: boolean; // S6：幂等防双开原生 CLI 终端
  lastReplyBeforeTakeover: string | null; // 进入接手时的最近一次完整回复，交还时判断“接手期间有没有新回合”
  lastFullReply: string | null; // 本次 Daemon 运行期间最近一次回合的完整回复（不落盘）
  pendingTouched: Set<string>; // 回合内改动的文件，回合结束时并入任务卡片
  timeline: PanelTurnItem[] | null; // 结构化时间线（首次用到时按事件日志回填）
  turn: PanelTurnItem | null; // 进行中的回合
  finishingTurn: PanelTurnItem | null; // 人类回合已出结果、正在锁外扫工作区差量
  watchdogTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  handoffInterruptTimer?: NodeJS.Timeout; // S6
  attachWaitTimer?: NodeJS.Timeout; // S6
}

interface TimerGuard {
  generation: number;
  handoffEpoch: number;
}

export class TaskManager {
  private readonly runtimes = new Map<string, TaskRuntime>();
  private readonly taskLocks = new Map<string, Promise<unknown>>();
  /** 已被主动退役、正在关闭的旧进程（cancel / 空闲回收），stop 时兜底强杀。键："任务号:代际"。 */
  private readonly retiring = new Map<string, RunningSessionHandle>();
  /** 任务号 → 旧进程关闭完成的承诺：同一会话要换写入方前先等它（单写者）。 */
  private readonly closingProcs = new Map<string, Promise<void>>();
  /** 任务号 → 进行中的原生归档 / 取消归档：续聊前先等它落定。 */
  private readonly nativeOps = new Map<string, Promise<unknown>>();
  private readonly deleting = new Set<string>();
  private uiBroadcast: (msg: UiStreamMessage) => void = () => undefined;
  private disconnectAttachConn: (connId: string) => void = () => undefined;
  private readonly launchTerminal: (taskId: string) => void;
  private readonly tracker: ConflictTracker;
  private readonly getAdapter: (harness: HarnessType) => HarnessAdapter;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: TaskManagerDeps) {
    this.getAdapter = deps.getAdapter ?? defaultGetAdapter;
    this.tracker = deps.conflictTracker ?? new ConflictTracker();
    this.launchTerminal =
      deps.launchAttachTerminal ??
      ((taskId: string) => {
        const layout = resolveInstallLayout(process.argv[1]);
        launchAttachTerminal(layout.nodeExe, layout.cliEntryJs, taskId);
      });
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => undefined);
  }

  /** 由 L5 注入：把状态变化推给状态页。 */
  public setUiBroadcast(fn: (msg: UiStreamMessage) => void): void {
    this.uiBroadcast = fn;
  }

  /** 由 L5 注入：按字符串 connId 断开一条 attach 长连接（WebSocket 实例只留在 http-server）。 */
  public setDisconnectAttachConn(fn: (connId: string) => void): void {
    this.disconnectAttachConn = fn;
  }

  // ───────────────────────────── 对外操作（MCP / HTTP） ─────────────────────────────

  public async spawn(input: SpawnInput): Promise<SpawnResult> {
    const harness = parseHarness(input.harness);
    const cwd = parseCwd(input.cwd);
    const prompt = parseNonEmpty(input.prompt, 'prompt');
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
      adapter = this.getAdapter(harness);
    } catch (err) {
      throw new TaskError('invalid_input', (err as Error).message);
    }

    const id = this.deps.registry.allocateNumericId();
    void this.tracker.ensureBaseline(cwd).catch(() => undefined); // 冲突跟踪的 git 基线（锁外、失败忽略）
    const at = this.iso();
    const task: TaskRecord = {
      id,
      name: input.name ? truncateText(input.name.trim(), MAX_NAME_CHARS).text : `${harness}-${id}`,
      harness,
      profile: input.profile?.trim() || 'default',
      cwd,
      ...(input.model ? { model: input.model.trim() } : {}),
      ...(input.effort ? { effort: parseEffort(input.effort) } : {}),
      fast: input.fast === true,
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
      lastTurnSummary: '',
      touchedFiles: [],
      possibleConflicts: [],
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
    };

    return this.withTaskLock(id, async () => {
      await this.save(task);
      const rt = this.runtime(id);
      const wrapper = this.deps.config.get().authWrapperPrompt.trim();
      const wrapped = wrapper === '' ? prompt : `${wrapper}\n\n${prompt}`;
      this.beginTurn(task, rt, 'orchestrator', prompt);
      const err = await this.startProcess(task, rt, adapter, wrapped, null);
      if (err) {
        this.apply(task, 'start_failed');
        task.lastError = err;
        await this.save(task);
        await this.emit(task, 'failed', { error: err, ...this.endTurn(rt, { error: err }) });
      }
      return { taskId: id, ownerToken, state: task.state, latestSeq: this.deps.events.getLatestSeq() };
    });
  }

  public async reply(rawTaskId: string, ownerToken: string, message: string): Promise<ReplyResult> {
    const id = parseTaskId(rawTaskId);
    const text = parseNonEmpty(message, 'message');
    if (this.needsUnarchive(id)) {
      this.assertOwner(this.loadTask(id), ownerToken); // 归属不对就别去动原生会话
      await this.ensureNativeUnarchived(id);
    }
    for (;;) {
      const closing = this.closingProcs.get(id); // 旧进程还没退干净就不开新的写入方
      if (closing) await closing;
      const result = await this.withTaskLock(id, async () => (this.closingProcs.has(id) ? null : this.replyInLock(id, ownerToken, text)));
      if (result) return result;
    }
  }

  /**
   * 锁内的主控回合。用户在面板里聊过还没同步时：纯面板接手（没在跑、没动过原生终端）自动解锁，
   * 把那段私聊随本次返回带给主控，杜绝信息断层。
   */
  private async replyInLock(id: string, ownerToken: string, text: string): Promise<ReplyResult> {
    const task = this.loadTask(id);
    this.assertOwner(task, ownerToken);
    this.assertNotPanelTurn(task);
    let chat: UnsyncedHumanChat | undefined;
    if (task.unsyncedHumanFromSeq != null) {
      const lockedByPanel = task.state === 'takeover_done' && task.takeoverChannel === 'panel' && !task.terminalUsed;
      if (lockedByPanel || task.state === 'idle') {
        chat = this.unsyncedChat(task);
        if (lockedByPanel) {
          this.apply(task, 'handback_succeeded');
          task.autoRounds = 0;
        }
        clearTakeover(task);
      }
    }
    this.apply(task, 'reply');
    delete task.lastError;
    delete task.archived;
    task.lastPrompt = text;
    task.stalledWarning = false;
    task.lastActivityAt = this.iso();
    const rt = this.runtime(id);
    clearTimeout(rt.idleTimer);
    this.beginTurn(task, rt, 'orchestrator', text);
    await this.save(task);

    if (rt.handle) {
      const h = rt.handle;
      h.sendTurn(text).catch((e: Error) => {
        this.log(`任务 #${id} 发送回合失败，强杀进程交给退出回调处理：${e.message}`);
        void h.forceKill().catch(() => undefined);
      });
      this.armWatchdog(id, rt);
    } else {
      // 后台进程已被空闲回收（或尚未挂载）：按 session_id 无感 resume，并把这条消息作为首轮发出
      const err = await this.startProcess(task, rt, this.getAdapter(task.harness), text, task.sessionId);
      if (err) {
        this.apply(task, 'turn_failed');
        task.lastError = err;
        await this.save(task);
        await this.emit(task, 'turn_failed', { error: err, ...this.endTurn(rt, { error: err }) });
      }
    }
    return { taskId: id, state: task.state, ...(chat ? { unsyncedHumanChat: chat } : {}) };
  }

  private unsyncedChat(task: TaskRecord): UnsyncedHumanChat {
    const pkg = this.buildHandback({ ...task, takeoverStartSeq: task.unsyncedHumanFromSeq ?? null, takeoverChannel: 'panel' }, 'unsynced', undefined, []);
    return {
      turns: pkg.humanTurns.map((t) => ({ user: t.text, assistant: t.childFinal })),
      changedFiles: pkg.workspaceDiff,
      interruptedMidTurn: pkg.interruptedMidTurn,
      ...(pkg.truncated ? { truncated: true } : {}),
    };
  }

  /**
   * 打断当前回合并回 idle（会话保留）。working 时退役当前进程（interrupt → 关闭），代际号 +1 让迟到的回合结果作废；
   * 下次 reply 按 session_id 自动 resume，彻底避免“上一回合的结果被当成新回合”的竞态。
   */
  public async cancel(rawTaskId: string, ownerToken: string): Promise<{ taskId: string; state: TaskState }> {
    const id = parseTaskId(rawTaskId);
    return this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      this.assertOwner(task, ownerToken);
      this.assertNotPanelTurn(task);
      return this.cancelInLock(task, '主控取消了尚未完成的启动');
    });
  }

  /** 网页 [中止]：与 cancel 同语义，但由用户发起，不要求 owner_token；停的是人类回合时仍保持接手态。 */
  public async abort(rawTaskId: string): Promise<{ taskId: string; state: TaskState }> {
    const id = parseTaskId(rawTaskId);
    const added = await this.scanPanelTurn(id);
    return this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      if (isPanelTurn(task)) return this.stopHumanTurn(task, this.runtime(id), added);
      return this.cancelInLock(task, '用户在状态页中止了尚未完成的启动');
    });
  }

  private async cancelInLock(task: TaskRecord, failedReason: string): Promise<{ taskId: string; state: TaskState }> {
    const prev = task.state;
    this.apply(task, 'cancel');
    if (task.state === prev) return { taskId: task.id, state: prev }; // 幂等：无运行中回合
    const rt = this.runtime(task.id);
    this.retireHandle(task.id, rt, true);
    this.endTurn(rt, { interrupted: true });
    if (task.state !== 'failed') delete task.lastError; // 落到 failed 时下面会写入新的原因
    task.lastActivityAt = this.iso();
    task.stalledWarning = false;
    await this.save(task);
    if (task.state === 'failed') await this.emit(task, 'failed', { error: failedReason });
    return { taskId: task.id, state: task.state };
  }

  /** 随时允许认领（AgentHub 不猜原对话是否关闭）；认领成功后向【原】归属方写入 claimed 事件。 */
  public async claim(
    rawTaskId: string,
    ownerToken?: string,
    ownerLabel?: string,
    masterHost?: string,
  ): Promise<{ taskId: string; ownerToken: string; state: TaskState }> {
    const id = parseTaskId(rawTaskId);
    const next = ownerToken === undefined || ownerToken === '' ? newOwnerToken() : parseOwnerToken(ownerToken);
    return this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      const prevOwner = task.ownerToken;
      if (ownerLabel !== undefined) task.ownerLabel = truncateText(ownerLabel.trim(), MAX_NAME_CHARS).text;
      if (prevOwner === next) {
        if (ownerLabel !== undefined) await this.save(task);
        return { taskId: id, ownerToken: next, state: task.state };
      }
      task.ownerToken = next;
      if (masterHost?.trim()) task.masterHost = truncateText(masterHost.trim(), MAX_NAME_CHARS).text;
      task.lastActivityAt = this.iso();
      await this.save(task);
      await this.emit(task, 'claimed', {}, prevOwner);
      return { taskId: id, ownerToken: next, state: task.state };
    });
  }

  /** 分页读完整历史（走官方接口）。只读、要等外部 I/O，所以不进锁。 */
  /**
   * 只读翻历史。tail：只取最后 N 条（忽略 offset）；unsyncedOnly：只取主控还没同步到的面板私聊。
   * 两者都不改任何任务状态。
   */
  public async transcript(
    rawTaskId: string,
    offset = 0,
    limit = 50,
    opts: { tail?: number; unsyncedOnly?: boolean } = {},
  ): Promise<{ taskId: string; total: number; offset: number; messages: TranscriptMessage[]; unsyncedTurns?: number }> {
    const id = parseTaskId(rawTaskId);
    const task = this.loadTask(id);
    let all: TranscriptMessage[];
    let unsyncedTurns: number | undefined;
    if (opts.unsyncedOnly) {
      const from = task.unsyncedHumanFromSeq;
      const turns = from == null ? [] : sliceHumanTurns(this.taskEvents(id, from));
      const running = isPanelTurn(task);
      unsyncedTurns = turns.length;
      all = turns.flatMap((t, i): TranscriptMessage[] => [
        { role: 'user', blocks: [{ type: 'text', text: t.text }] },
        { role: 'assistant', blocks: [{ type: 'text', text: running && i === turns.length - 1 ? '（这一轮还在进行中）' : t.childFinal }] },
      ]);
    } else {
      if (!task.sessionId) throw new TaskError('invalid_state', `任务 #${id} 尚未建立会话，没有历史可读`);
      const profileDir = this.deps.config.get().profiles[task.harness][task.profile]?.configDir;
      all = await this.getAdapter(task.harness).readHistory({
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
  public taskCwd(rawTaskId: string): string {
    return this.loadTask(parseTaskId(rawTaskId)).cwd;
  }

  // ───────────────────────────── 空闲回收与换模型 ─────────────────────────────

  /**
   * 关掉空闲任务挂着的后台进程（会话号、状态、时间线原样保留），返回时进程已退出，
   * 用户可以放心在外部 CLI 里打开同一个会话。运行中的任务不动。
   */
  public async recycleIdleProcess(rawTaskId: string): Promise<{ taskId: string; recycled: boolean; running: boolean }> {
    const id = parseTaskId(rawTaskId);
    const result = await this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      if (BUSY.has(task.state)) return { taskId: id, recycled: false, running: true };
      const rt = this.runtime(id);
      const recycled = rt.handle !== null;
      if (recycled) this.retireHandle(id, rt, false);
      return { taskId: id, recycled, running: false };
    });
    if (!result.running) await this.closingProcs.get(id);
    return result;
  }

  public async modelOptions(rawTaskId: string): Promise<ModelOptions> {
    const id = parseTaskId(rawTaskId);
    const task = this.loadTask(id);
    const models = await this.listModels(task);
    return {
      harness: task.harness,
      current: currentModel(this.loadTask(id), models),
      canSwitch: !NO_MODEL_SWITCH.has(this.loadTask(id).state),
      supportsFast: task.harness === 'codex',
      models,
    };
  }

  /**
   * 空闲时换模型 / 思考强度 / fast。回收现有后台进程，下一回合按新参数 resume 原会话。
   * 换了模型而原档位不被支持时，落到新模型的最高档。
   */
  public async setModel(
    rawTaskId: string,
    input: { model?: string; effort?: string; fast?: boolean },
  ): Promise<{ taskId: string; current: CurrentModel; recycled: boolean }> {
    const id = parseTaskId(rawTaskId);
    if (input.model === undefined && input.effort === undefined && input.fast === undefined) {
      throw new TaskError('invalid_input', 'model / effort / fast 至少给一个');
    }
    const models = await this.listModels(this.loadTask(id));
    return this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      if (NO_MODEL_SWITCH.has(task.state)) throw new TaskError('invalid_state', `任务 #${id} 当前（${task.state}）不能换模型，请等它空闲`);
      if (input.fast === true && task.harness !== 'codex') throw new TaskError('invalid_input', `${task.harness} 不支持 fast`);

      const before = currentModel(task, models);
      const currentOption = models.find((m) => m.id === before.model);
      let wanted = input.model?.trim();
      let effort = input.effort === undefined ? undefined : parseEffort(input.effort);
      if (wanted !== undefined && task.harness === 'agy') {
        const split = splitAgyModel(wanted);
        wanted = split.base;
        effort ??= split.effort;
      }
      const target = wanted === undefined ? currentOption : models.find((m) => m.id === wanted);
      if (wanted !== undefined && !target) {
        throw new TaskError('invalid_input', `${task.harness} 没有模型 ${JSON.stringify(input.model)}（可选：${models.map((m) => m.id).join(' / ')}）`);
      }
      const allowed = target ? target.efforts : [...new Set(models.flatMap((m) => m.efforts))];
      if (effort !== undefined && !allowed.includes(effort)) {
        throw new TaskError('invalid_input', `${target?.id ?? task.harness} 不支持思考强度 ${effort}（可选：${allowed.join(' / ')}）`);
      }
      if (effort === undefined && target) {
        const keep = before.effort;
        effort = keep === null ? undefined : target.efforts.includes(keep) ? keep : target.efforts.at(-1);
      }

      if (target) {
        task.model = target.id;
        // 没换模型时保留 CLI 报过的全名；agy 的全名带档位后缀，改档位就得一起换掉
        if (target.id !== currentOption?.id || task.harness === 'agy' || !task.resolvedModel) {
          task.resolvedModel = target.id;
          task.displayModel = target.label;
        }
      }
      if (effort !== undefined) {
        task.effort = effort;
        task.resolvedEffort = effort;
      }
      if (input.fast !== undefined) {
        task.fast = input.fast;
        task.resolvedFast = input.fast;
      }

      const rt = this.runtime(id);
      const recycled = rt.handle !== null;
      if (recycled) this.retireHandle(id, rt, false);
      await this.save(task);
      return { taskId: id, current: currentModel(task, models), recycled };
    });
  }

  private async listModels(task: TaskRecord): Promise<ModelOption[]> {
    const profileDir = this.deps.config.get().profiles[task.harness][task.profile]?.configDir;
    const live = await this.getAdapter(task.harness)
      .listModels?.(profileDir ? { profileDir } : {})
      .catch(() => []);
    return live && live.length > 0 ? live : [...BUILTIN_MODELS[task.harness]];
  }

  /**
   * Daemon 启动时调用（requirements §4「Daemon 重启后的状态恢复规则」）：
   * working → idle + interrupted_by_restart；starting → 有会话 idle + interrupted_by_restart / 无会话 failed + failed；
   * handing_off → 按 detachMode 转 takeover_done / detached（无会话 failed）；takeover → 进入重连窗口，超时按 detachMode 落位。
   */
  public async recoverAfterRestart(): Promise<void> {
    for (const snapshot of this.allTasks()) {
      await this.withTaskLock(snapshot.id, async () => {
        const task = this.loadTask(snapshot.id);
        const prev = task.state;
        const panelTurn = isPanelTurn(task);
        const r = transition(prev, 'daemon_restart', transitionCtx(task));
        if (!r.ok) return;
        const rt = this.runtime(task.id);
        if (prev === 'takeover') {
          rt.inRestartReconnectWindow = true;
          rt.handoffEpoch += 1;
          this.armAttachReconnectTimeout(task.id, rt);
          return;
        }
        if (r.nextState === prev) return;
        task.state = r.nextState;
        task.stalledWarning = false; // 离开 working 后不残留看门狗告警
        task.lastActivityAt = this.iso();
        if (prev === 'handing_off' && r.nextState !== 'failed') task.lastError = 'AgentHub 重启打断了打开终端，需要的话再点一次「点开亲自聊」';
        if (panelTurn) task.interruptedMidTurn = true;
        const turnFields = prev === 'working' ? this.interruptedTurnFields(task, rt) : {};
        await this.save(task);
        if (r.nextState === 'idle' || panelTurn) await this.emit(task, 'interrupted_by_restart', { error: '最后一轮因 Daemon 重启未完成', ...turnFields });
        else if (r.nextState === 'failed') await this.emit(task, 'failed', { error: 'Daemon 重启时任务尚未建立会话' });
      });
    }
  }

  /**
   * agenthub stop（decisions 第 38 行）：清定时器 → 退役全部后台进程并发优雅关闭（超时强杀）→
   * 逐个进锁把 working / starting 落位并写事件 → 核对后台进程零残留 → 返回统计。接手中的原生终端不受影响。
   */
  public async gracefulStopAll(): Promise<StopReport> {
    this.clearAllTimers();
    const closing: RunningSessionHandle[] = [];
    for (const [id, rt] of this.runtimes) {
      await this.withTaskLock(id, async () => {
        if (!rt.handle) return;
        const h = rt.handle;
        rt.handle = null;
        rt.generation += 1; // 旧进程的一切回调从此作废
        h.markExpectedExit();
        closing.push(h);
      });
    }
    closing.push(...this.retiring.values());
    this.retiring.clear();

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

    for (const snapshot of this.allTasks()) {
      await this.withTaskLock(snapshot.id, async () => {
        const task = this.loadTask(snapshot.id);
        const prev = task.state;
        const panelTurn = isPanelTurn(task);
        const r = transition(prev, 'daemon_stop', transitionCtx(task));
        if (!r.ok || r.nextState === prev) return;
        task.state = r.nextState;
        if (panelTurn) task.interruptedMidTurn = true;
        const turnFields = prev === 'working' ? this.interruptedTurnFields(task, this.runtime(task.id)) : {};
        task.stalledWarning = false; // 离开 working 后不残留看门狗告警
        task.lastActivityAt = this.iso();
        await this.save(task);
        if (r.nextState === 'idle' || panelTurn) await this.emit(task, 'interrupted_by_stop', { error: '当前回合因 agenthub stop 被中止', ...turnFields });
        else if (r.nextState === 'failed') await this.emit(task, 'failed', { error: 'agenthub stop 时任务尚未建立会话' });
      });
    }
    this.clearAllTimers();

    const remainingPids = closing.map((h) => h.pid).filter((pid): pid is number => pid !== undefined && isPidAlive(pid));
    return {
      gracefulClosed: outcomes.filter((o) => o === 'graceful').length,
      forceKilled: outcomes.filter((o) => o === 'forced').length,
      remainingPids,
    };
  }

  // ───────────────────────────── 接手与交还（S6） ─────────────────────────────

  /**
   * 网页 [接手]（detach=false）/ [彻底接管]（detach=true）/ [再次接手]。
   * - D1：working / idle / paused_round_limit / quota_exhausted → handing_off（带 detachMode）；
   *   takeover_done + 彻底接管 → 直接 detached（只改标记、不弹窗）；detached + 再次接手 → handing_off(detach=true)。
   * - handing_off / takeover 且尚未彻底接管时点 [彻底接管]：只升级 detachMode 并发唯一一次 user_detached。
   * - 有后台进程：标 expectedExit 后打断并关闭；10 秒 handoffInterruptTimer 只负责 forceKill 兜底，
   *   【绝不直接拉起终端】——唯一拉起点在 onProcessExited（当代 generation）。无后台进程则立即拉起。
   */
  public async handoff(rawTaskId: string, detach: boolean): Promise<{ taskId: string; state: TaskState; detachMode: boolean }> {
    const id = parseTaskId(rawTaskId);
    if (this.needsUnarchive(id)) await this.ensureNativeUnarchived(id);
    return this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      const rt = this.runtime(id);
      const prev = task.state;

      if (prev === 'handing_off' || prev === 'takeover') {
        if (!detach) throw new TaskError('invalid_state', `任务 #${id} 已在接手中`);
        this.apply(task, 'detach_start'); // 已是彻底接管时被状态机拒绝，保证 user_detached 只发一次
        task.detachMode = true;
        task.lastActivityAt = this.iso();
        await this.save(task);
        await this.emit(task, 'user_detached');
        return { taskId: id, state: task.state, detachMode: true };
      }

      this.apply(task, detach ? 'detach_start' : 'handoff_start');
      task.stalledWarning = false;
      task.lastActivityAt = this.iso();
      if (task.state === 'detached') {
        task.detachMode = true;
        delete task.lastError;
        await this.save(task);
        await this.emit(task, 'user_detached');
        return { taskId: id, state: task.state, detachMode: true };
      }

      // 进入 handing_off
      if (task.takeoverStartSeq == null) task.takeoverStartSeq = this.deps.events.getLatestSeq();
      task.takeoverChannel = 'terminal';
      task.terminalUsed = true;
      delete task.archived;
      let turnFields: Partial<HubEvent> = {};
      if (prev === 'working') {
        task.interruptedMidTurn = true;
        const human = rt.turn?.actor === 'human';
        const fields = this.endTurn(rt, { interrupted: true });
        // 打断的是面板里的人类回合：单独补一条结束记录，交还时能对上号
        if (human) await this.emit(task, 'turn_failed', { ...fields, error: '切到原生终端，打断了这一轮' });
        else turnFields = fields;
      }
      this.afterTurnScan(id, task.cwd); // 先把接手前的改动归属清楚并立基线，交还时的差量才只含终端里的改动
      rt.handoffEpoch += 1;
      rt.terminalLaunched = false;
      rt.lastReplyBeforeTakeover = rt.lastFullReply;
      task.detachMode = detach;
      delete task.lastError;
      clearTimeout(rt.watchdogTimer);
      clearTimeout(rt.idleTimer);
      this.flushTouched(task, rt);
      await this.save(task);
      // detached 点 [再次接手]：进入 detached 时已发过唯一一次 user_detached，不再重复
      if (prev !== 'detached') await this.emit(task, detach ? 'user_detached' : 'user_takeover', turnFields);

      const h = rt.handle;
      if (h) {
        h.markExpectedExit();
        const ms = this.deps.config.get().handoffInterruptTimeoutSec * 1000;
        rt.handoffInterruptTimer = this.scheduleGuardedTimer(id, ms, rt, async () => {
          if (this.loadTask(id).state === 'handing_off' && rt.handle === h) {
            this.log(`任务 #${id} 打断 ${ms / 1000} 秒未退出，经 Job Object 强杀`);
            void h.forceKill().catch((e: Error) => this.log(`任务 #${id} 强杀失败：${e.message}`));
          }
        });
        const interruptFirst = prev === 'working';
        const close = async (): Promise<void> => {
          if (interruptFirst) await h.interrupt().catch((e: Error) => this.log(`任务 #${id} interrupt 失败（忽略）：${e.message}`));
          await h.closeGracefully();
        };
        void close().catch((e: Error) => this.log(`任务 #${id} 关闭后台进程失败（忽略）：${e.message}`));
      } else {
        this.launchTerminalOnce(id, rt);
      }
      return { taskId: id, state: task.state, detachMode: task.detachMode };
    });
  }

  /** attach-spec 与 WS /ws/attach 共用的准入：接手中（或重启重连窗口内的 takeover）且尚无终端连着。 */
  public async canAcceptAttach(rawTaskId: string): Promise<boolean> {
    const id = parseTaskId(rawTaskId);
    return this.withTaskLock(id, async () => {
      const task = this.deps.registry.getTask(id);
      return task !== undefined && this.attachAcceptable(task, this.runtime(id));
    });
  }

  /** 为 agenthub attach 下发原生 CLI 的 exe / 参数 / cwd / 附加环境变量；不可准入抛 invalid_state（HTTP 409）。 */
  public async getAttachSpec(rawTaskId: string): Promise<AttachSpec> {
    const id = parseTaskId(rawTaskId);
    return this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      if (!this.attachAcceptable(task, this.runtime(id))) {
        throw new TaskError('invalid_state', `任务 #${id} 当前不能接入接手终端（不在接手中，或已有终端连着）`);
      }
      const profileDir = this.deps.config.get().profiles[task.harness][task.profile]?.configDir;
      return this.getAdapter(task.harness).buildAttachSpec({
        taskId: id,
        cwd: task.cwd,
        sessionId: task.sessionId!,
        fast: task.fast === true,
        ...(profileDir ? { profileDir } : {}),
      });
    });
  }

  /** WS 接手长连接建立：锁内二次校验准入（防双开竞态），记 connId，handing_off → takeover。 */
  public async onAttachConnected(rawTaskId: string, connId: string): Promise<void> {
    const id = parseTaskId(rawTaskId);
    await this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      const rt = this.runtime(id);
      if (!this.attachAcceptable(task, rt)) throw new TaskError('invalid_state', `任务 #${id} 已有接手终端连着或不在接手中`);
      clearTimeout(rt.attachWaitTimer);
      rt.inRestartReconnectWindow = false;
      rt.attachConnId = connId;
      if (task.state === 'handing_off') {
        this.apply(task, 'attach_connected');
        delete task.lastError;
        task.lastActivityAt = this.iso();
        await this.save(task);
      }
    });
  }

  /** WS 接手长连接断开（含用户关窗）：takeover → takeover_done / detached；绝不重复发 user_detached。 */
  public async onAttachDisconnected(rawTaskId: string, connId: string): Promise<void> {
    const id = parseTaskId(rawTaskId);
    await this.withTaskLock(id, async () => {
      const rt = this.runtime(id);
      if (rt.attachConnId !== connId) return; // 旧连接迟到的断开：忽略
      rt.attachConnId = null;
      rt.terminalLaunched = false;
      const task = this.loadTask(id);
      if (task.state !== 'takeover') return;
      this.apply(task, 'attach_disconnected');
      task.lastActivityAt = this.iso();
      await this.save(task);
    });
  }

  // ───────────────────────────── 面板接手与单聊（方案 A：严格单写者） ─────────────────────────────

  /**
   * 用户显式介入（「停下来让我聊」）：运行中的回合先优雅打断；任务进入 takeover_done(panel)，锁住主控。
   * 停的是自己的人类回合时只停那一轮。
   */
  public async panelTakeover(rawTaskId: string): Promise<{ taskId: string; state: TaskState; interruptedMidTurn: boolean }> {
    const id = parseTaskId(rawTaskId);
    const added = await this.scanPanelTurn(id);
    return this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      const rt = this.runtime(id);
      const prev = task.state;
      const done = () => ({ taskId: id, state: task.state, interruptedMidTurn: task.interruptedMidTurn === true });
      if (isPanelTurn(task)) {
        await this.stopHumanTurn(task, rt, added);
        return done();
      }
      if (prev === 'takeover_done' && task.takeoverChannel === 'panel') return done();

      const interrupting = prev === 'working' || prev === 'starting';
      this.apply(task, 'panel_takeover');
      if (interrupting) this.retireHandle(id, rt, true);
      const fromTakeover = prev === 'takeover_done'; // 从终端接手态（或旧数据）切过来
      this.enterPanelChannel(task, fromTakeover);
      if (fromTakeover) task.terminalUsed = true;
      if (interrupting) task.interruptedMidTurn = true;
      delete task.archived;
      const turnFields = interrupting ? this.endTurn(rt, { interrupted: true }) : {};
      clearTimeout(rt.idleTimer);
      this.flushTouched(task, rt);
      await this.save(task);
      if (!fromTakeover) await this.emit(task, 'user_takeover', turnFields);
      this.armIdleRecycle(id, rt);
      if (interrupting) this.afterTurnScan(id, task.cwd);
      return done();
    });
  }

  /**
   * 用户在面板里给子代理发一句话。只在 idle 或面板接手态放行（运行中禁止插话）；经同一个 adapter.sendTurn 转发，
   * 不计无人值守往返轮数；回合结束后回到 takeover_done(panel)，主控一直锁着，直到用户显式交还。
   */
  public async sendHumanTurn(rawTaskId: string, message: string): Promise<{ taskId: string; state: TaskState }> {
    const id = parseTaskId(rawTaskId);
    const text = parseNonEmpty(message, 'text');
    if (text.length > MAX_HUMAN_TEXT_CHARS) throw new TaskError('invalid_input', `单条消息最多 ${MAX_HUMAN_TEXT_CHARS} 字，请分开发`);
    const before = this.loadTask(id);
    this.assertCanChat(before);
    if (this.needsUnarchive(id)) await this.ensureNativeUnarchived(id);
    await this.tracker.markBaseline(before.cwd).catch(() => undefined); // 本轮改动的起点

    for (;;) {
      await this.closingProcs.get(id); // 旧进程还没退干净就不开新的写入方
      const result = await this.withTaskLock(id, async () => {
        if (this.closingProcs.has(id)) return null;
        const task = this.loadTask(id);
        this.assertCanChat(task);
        const rt = this.runtime(id);
        const entering = task.state === 'idle';
        if (entering) this.enterPanelChannel(task, false);
        this.apply(task, 'human_turn_start');
        delete task.lastError;
        delete task.archived;
        task.stalledWarning = false;
        task.lastActivityAt = this.iso();
        clearTimeout(rt.idleTimer);
        const turn = this.beginTurn(task, rt, 'human', text); // 须在写事件之前：时间线回填不能把本轮算两遍
        task.unsyncedHumanFromSeq ??= this.deps.events.getLatestSeq();
        task.unsyncedHumanTurns = (task.unsyncedHumanTurns ?? 0) + 1;
        await this.save(task);
        if (entering) await this.emit(task, 'user_takeover');
        await this.emit(task, 'human_message', { actor: 'human', userText: text });

        if (rt.handle) {
          const h = rt.handle;
          h.sendTurn(text).catch((e: Error) => {
            this.log(`任务 #${id} 发送人类回合失败，强杀进程交给退出回调处理：${e.message}`);
            void h.forceKill().catch(() => undefined);
          });
          this.armWatchdog(id, rt);
        } else {
          const err = await this.startProcess(task, rt, this.getAdapter(task.harness), text, task.sessionId);
          if (err) await this.endHumanTurn(task, rt, turn, 'turn_failed', { error: err }, []);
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
  public async handback(rawTaskId: string, humanNote?: string): Promise<HandbackResult> {
    const id = parseTaskId(rawTaskId);
    const note = humanNote?.trim() ? truncateText(humanNote.trim(), MAX_HUMAN_NOTE_CHARS).text : undefined;

    const snap = await this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      const r = transition(task.state, 'handback_succeeded', transitionCtx(task));
      if (!r.ok) throw new TaskError('invalid_state', `任务 #${id} 当前不能交还：${r.reason}`);
      if (!task.sessionId) throw new TaskError('invalid_state', `任务 #${id} 没有会话，无法读回结论`);
      return { task, epoch: this.runtime(id).handoffEpoch, panelOnly: task.takeoverChannel === 'panel' && !task.terminalUsed };
    });

    let latest: string | null = null;
    let terminalDiff: string[] = [];
    if (!snap.panelOnly) {
      try {
        const profileDir = this.deps.config.get().profiles[snap.task.harness][snap.task.profile]?.configDir;
        const history = await this.getAdapter(snap.task.harness).readHistory({
          cwd: snap.task.cwd,
          sessionId: snap.task.sessionId!,
          ...(profileDir ? { profileDir } : {}),
        });
        latest = extractLatestAssistantText(history);
      } catch (err) {
        const msg = `读取终端里的最新结论失败：${(err as Error).message}`;
        await this.withTaskLock(id, async () => {
          const t = this.loadTask(id);
          t.lastError = msg;
          await this.save(t);
        });
        throw new TaskError('readback_failed', `${msg}（可稍后再点「交给主控继续」，或「点开亲自聊」）`);
      }
      terminalDiff = await this.tracker.refreshWorkspaceDiff(snap.task.cwd, id, this.activeIn(snap.task.cwd)).catch(() => []);
    }

    return this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      const rt = this.runtime(id);
      if (rt.handoffEpoch !== snap.epoch) throw new TaskError('invalid_state', `任务 #${id} 在交还期间又被接手了，请重试`);
      const pkg = this.buildHandback(task, `hb_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`, note, terminalDiff);
      this.apply(task, 'handback_succeeded');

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
      const reply = truncateText(body, this.deps.config.get().maxWaitTextChars);

      const syncMessage = buildSyncMessage(task, pkg, snap.panelOnly ? task.lastTurnSummary : reply.text);
      task.autoRounds = 0;
      task.detachMode = false;
      task.stalledWarning = false;
      clearTakeover(task);
      task.lastHandbackId = pkg.handbackId;
      delete task.lastError;
      task.lastActivityAt = this.iso();
      rt.lastReplyBeforeTakeover = null;
      rt.terminalLaunched = false;
      await this.save(task);
      await this.emit(task, 'handback_completed', {
        replyText: reply.text,
        ...(reply.truncated ? { truncated: true } : {}),
        ...(note ? { humanNote: note } : {}),
        handbackId: pkg.handbackId,
        handbackPackage: pkg,
      });
      this.armIdleRecycle(id, rt);
      return { taskId: id, state: task.state, handbackId: pkg.handbackId, handbackPackage: pkg, syncMessage };
    });
  }

  /**
   * 归档 / 取消归档（任务没有终点，再次 reply / 单聊 / 接手会自动取消）。CLI 有原生归档就顺手同步；
   * 原生失败只告知，不挡本地状态。
   */
  public async archiveTask(rawTaskId: string, archived = true): Promise<{ taskId: string; archived: boolean; nativeSynced: boolean; note?: string }> {
    const id = parseTaskId(rawTaskId);
    const task = await this.withTaskLock(id, async () => {
      const t = this.loadTask(id);
      if (archived && ['starting', 'working', 'handing_off', 'takeover'].includes(t.state)) {
        throw new TaskError('invalid_state', `任务 #${id} 还在进行中，停下后才能归档`);
      }
      t.archived = archived;
      await this.save(t);
      if (archived) this.retireHandle(id, this.runtime(id), false); // 后台进程还开着会话时不能归档它
      return t;
    });
    const done = (nativeSynced: boolean, note?: string) => ({ taskId: id, archived, nativeSynced, ...(note ? { note } : {}) });
    if (!task.sessionId) return done(false, '任务没有建立会话，只在 AgentHub 里归档');
    const adapter = this.getAdapter(task.harness);
    if (!adapter.archiveSession) return done(false, `${task.harness} CLI 没有原生归档，只在 AgentHub 里折叠`);

    const op = (async () => {
      await this.closingProcs.get(id);
      const r = await settleNative(adapter.archiveSession!({ ...this.sessionRef(task), archived }));
      if (r.ok) {
        await this.withTaskLock(id, async () => {
          const t = this.loadTask(id);
          if (archived) t.nativeArchived = true;
          else delete t.nativeArchived;
          await this.save(t);
        });
      }
      return r;
    })();
    this.nativeOps.set(id, op);
    try {
      const r = await op;
      if (r.ok) return done(true);
      this.log(`任务 #${id} 原生${archived ? '归档' : '取消归档'}失败：${r.note ?? '未知原因'}`);
      return done(false, `${r.note ?? '原生归档失败'}（AgentHub 里的状态已更新）`);
    } finally {
      if (this.nativeOps.get(id) === op) this.nativeOps.delete(id);
    }
  }

  /**
   * 永久删除：先停掉后台进程并等它退出，再用 CLI 的原生删除（没有就如实说明），最后从登记表移除。
   * 原生终端还开着时拒绝。
   */
  public async deleteTask(rawTaskId: string): Promise<{ taskId: string; deleted: true; nativeDeleted: boolean; note?: string }> {
    const id = parseTaskId(rawTaskId);
    const task = await this.withTaskLock(id, async () => {
      const t = this.loadTask(id);
      const rt = this.runtime(id);
      if (t.state === 'handing_off' || t.state === 'takeover' || rt.attachConnId !== null) {
        throw new TaskError('invalid_state', `任务 #${id} 的原生终端正开着，请先退出终端再删除`);
      }
      this.deleting.add(id); // 此后一切操作按“不存在”处理
      clearTimeout(rt.attachWaitTimer);
      clearTimeout(rt.handoffInterruptTimer);
      this.retireHandle(id, rt, true);
      rt.turn = null;
      return t;
    });
    try {
      await this.nativeOps.get(id)?.catch(() => undefined);
      await this.closingProcs.get(id);
      let native: NativeSessionResult = { ok: false, note: '任务没有建立会话，没有原生会话可删' };
      if (task.sessionId) {
        const adapter = this.getAdapter(task.harness);
        if (adapter.deleteSession) {
          native = await settleNative(adapter.deleteSession(this.sessionRef(task)));
          if (!native.ok) native.note = `${native.note ?? '原生删除失败'}（会话号 ${task.sessionId}，可稍后手动删除）；已从 AgentHub 移除`;
        } else {
          const label = task.harness === 'claude' ? 'Claude' : task.harness;
          native = { ok: false, note: `${label} CLI 不支持单会话删除，已从 AgentHub 移除` };
        }
      }
      await this.withTaskLock(id, async () => {
        await this.deps.registry.removeTask(id);
        this.runtimes.delete(id);
        this.tracker.forgetTask(task.cwd, id);
        this.uiBroadcast({ kind: 'task_deleted', taskId: id });
      });
      return { taskId: id, deleted: true, nativeDeleted: native.ok, ...(native.note ? { note: native.note } : {}) };
    } finally {
      this.deleting.delete(id);
    }
  }

  private sessionRef(task: TaskRecord): SessionRef {
    const profileDir = this.deps.config.get().profiles[task.harness][task.profile]?.configDir;
    return { cwd: task.cwd, sessionId: task.sessionId!, ...(profileDir ? { profileDir } : {}) };
  }

  private needsUnarchive(taskId: string): boolean {
    return this.nativeOps.has(taskId) || this.deps.registry.getTask(taskId)?.nativeArchived === true;
  }

  private async ensureNativeUnarchived(taskId: string): Promise<void> {
    await this.nativeOps.get(taskId)?.catch(() => undefined);
    const task = this.deps.registry.getTask(taskId);
    if (!task?.nativeArchived || !task.sessionId) return;
    const adapter = this.getAdapter(task.harness);
    if (!adapter.archiveSession) return;
    const r = await settleNative(adapter.archiveSession({ ...this.sessionRef(task), archived: false }));
    if (!r.ok) {
      this.log(`任务 #${taskId} 续聊前取消原生归档失败（仍尝试继续）：${r.note ?? ''}`);
      return;
    }
    await this.withTaskLock(taskId, async () => {
      const t = this.loadTask(taskId);
      delete t.nativeArchived;
      await this.save(t);
    });
  }

  /** 面板单任务详情（只读、绝不含 ownerToken）。 */
  public async getPanelTaskDetail(rawTaskId: string): Promise<PanelTaskDetail> {
    const id = parseTaskId(rawTaskId);
    return this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      const turns = structuredClone(this.timeline(task, this.runtime(id)));
      const { ownerToken: _owner, ...safe } = task;
      return {
        task: safe,
        initialPrompt: task.initialPrompt ?? '',
        turns,
        firstUnsyncedTurnId: task.unsyncedHumanFromSeq == null ? null : firstUnsyncedTurnId(turns, task.unsyncedHumanTurns ?? 0),
        handbackPreview: task.takeoverChannel === 'panel' ? this.buildHandback(task, 'preview', undefined, []) : null,
        conflicts: task.possibleConflicts,
        latestSeq: this.deps.events.getLatestSeq(),
      };
    });
  }

  private assertCanChat(task: TaskRecord): void {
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

  private assertNotPanelTurn(task: TaskRecord): void {
    if (isPanelTurn(task)) throw new TaskError('invalid_state', `任务 #${task.id} 当前不能执行该操作：用户接手中`);
  }

  /** keepStart：从另一种接手方式切过来时保留原起点与打断标记。 */
  private enterPanelChannel(task: TaskRecord, keepStart: boolean): void {
    task.takeoverChannel = 'panel';
    if (!keepStart || task.takeoverStartSeq == null) task.takeoverStartSeq = this.deps.events.getLatestSeq();
    if (!keepStart) {
      task.terminalUsed = false;
      task.interruptedMidTurn = false;
    }
    task.lastActivityAt = this.iso();
  }

  private buildHandback(task: TaskRecord, handbackId: string, humanNote: string | undefined, terminalDiff: string[]): HandbackPackage {
    const start = task.takeoverStartSeq ?? null;
    const lost = start !== null && start + 1 < this.deps.events.getMinRetainedSeq(); // 接手起点之后的事件已被裁剪
    const humanTurns = start === null ? [] : sliceHumanTurns(this.taskEvents(task.id, start));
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
      this.deps.config.get().maxWaitTextChars,
    );
  }

  /** 人类回合进行中时先在锁外抓一次工作区差量（停下这一轮也要记得它改过什么）。 */
  private async scanPanelTurn(taskId: string): Promise<string[]> {
    const task = this.deps.registry.getTask(taskId);
    if (!task || !isPanelTurn(task)) return [];
    return this.tracker.refreshWorkspaceDiff(task.cwd, taskId, this.activeIn(task.cwd)).catch(() => []);
  }

  private async stopHumanTurn(task: TaskRecord, rt: TaskRuntime, added: string[]): Promise<{ taskId: string; state: TaskState }> {
    const turn = rt.turn ?? this.beginTurn(task, rt, 'human', '');
    this.retireHandle(task.id, rt, true);
    task.interruptedMidTurn = true;
    await this.endHumanTurn(task, rt, turn, 'turn_failed', { error: HUMAN_STOPPED, interrupted: true }, added);
    return { taskId: task.id, state: task.state };
  }

  /** 锁内：结束一个人类回合，回到面板接手态（不增加往返轮数、不通知主控 wait）。 */
  private async endHumanTurn(
    task: TaskRecord,
    rt: TaskRuntime,
    turn: PanelTurnItem,
    type: 'turn_completed' | 'turn_failed' | 'quota_exhausted',
    result: { finalText?: string; error?: string; interrupted?: boolean },
    added: string[],
  ): Promise<void> {
    clearTimeout(rt.watchdogTimer);
    addTurnFiles(turn, [...rt.pendingTouched, ...added]);
    this.flushTouched(task, rt);
    task.touchedFiles = [...new Set([...task.touchedFiles, ...added])];
    task.possibleConflicts = this.tracker.conflictsFor(task.cwd, task.id);
    this.apply(task, 'human_turn_end');
    task.stalledWarning = false;
    task.lastActivityAt = this.iso();
    if (result.error !== undefined) task.lastError = result.error;
    if (result.finalText !== undefined) {
      task.lastTurnSummary = truncateText(result.finalText.trim(), SUMMARY_CHARS).text;
      rt.lastFullReply = result.finalText;
    }
    rt.finishingTurn = null;
    const fields = this.endTurn(rt, result);
    const reply = result.finalText === undefined ? null : truncateText(result.finalText, this.deps.config.get().maxWaitTextChars);
    await this.save(task);
    await this.emit(task, type, {
      ...fields,
      actor: 'human',
      ...(reply ? { replyText: reply.text, ...(reply.truncated ? { truncated: true } : {}) } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    });
    this.armIdleRecycle(task.id, rt);
  }

  /** 人类回合出结果：锁外抓工作区差量（Codex 用 shell 写文件不报工具事件），再进锁收尾。 */
  private finishHumanTurn(taskId: string, cwd: string, turn: PanelTurnItem, finalText: string): void {
    void (async () => {
      const added = await this.tracker.refreshWorkspaceDiff(cwd, taskId, this.activeIn(cwd)).catch(() => []);
      await this.withTaskLock(taskId, async () => {
        const task = this.loadTask(taskId);
        const rt = this.runtime(taskId);
        if (rt.turn !== turn || !isPanelTurn(task)) return; // 期间被停下或停机了
        await this.endHumanTurn(task, rt, turn, 'turn_completed', { finalText }, added);
      });
    })().catch((e: Error) => this.log(`任务 #${taskId} 收尾人类回合出错：${e.message}`));
  }

  // ───────────────────────────── 时间线 ─────────────────────────────

  private timeline(task: TaskRecord, rt: TaskRuntime): PanelTurnItem[] {
    return (rt.timeline ??= rebuildTimeline(task, this.taskEvents(task.id, 0)));
  }

  private beginTurn(task: TaskRecord, rt: TaskRuntime, actor: TurnActor, prompt: string): PanelTurnItem {
    rt.turn = newTurn(this.timeline(task, rt), actor, prompt, this.iso());
    rt.finishingTurn = null;
    return rt.turn;
  }

  /** 结束进行中的回合，返回要附在结束事件上的字段（没有进行中的回合则为空）。 */
  private endTurn(rt: TaskRuntime, result: { finalText?: string; error?: string; interrupted?: boolean }): Partial<HubEvent> {
    const turn = rt.turn;
    if (!turn) return {};
    rt.turn = null;
    addTurnFiles(turn, rt.pendingTouched);
    closeTurn(turn, this.iso(), result);
    return turnEventFields(turn);
  }

  /** 重启 / 停机打断的回合：内存里没有时，从任务卡片与事件日志找回指令原文。 */
  private interruptedTurnFields(task: TaskRecord, rt: TaskRuntime): Partial<HubEvent> {
    if (rt.turn) return this.endTurn(rt, { interrupted: true });
    if (task.takeoverChannel !== 'panel') return { actor: 'orchestrator', userText: task.lastPrompt };
    const sent = this.taskEvents(task.id, task.takeoverStartSeq ?? 0).filter((e) => e.type === 'human_message').at(-1);
    return { actor: 'human', userText: sent?.userText ?? '' };
  }

  /** 某任务在 afterSeq 之后仍保留着的全部事件。 */
  private taskEvents(taskId: string, afterSeq: number): HubEvent[] {
    let r = this.deps.events.query({ taskIds: [taskId], afterSeq, limit: Number.MAX_SAFE_INTEGER });
    if (r.status !== 'ok') r = this.deps.events.query({ taskIds: [taskId], afterSeq: 0, limit: Number.MAX_SAFE_INTEGER });
    return r.status === 'ok' ? r.events.filter((e) => e.seq > afterSeq) : [];
  }

  private activeIn(cwd: string): string[] {
    const key = normalizeWinPath(cwd);
    return this.allTasks()
      .filter((t) => normalizeWinPath(t.cwd) === key && (t.state === 'working' || t.state === 'starting'))
      .map((t) => t.id);
  }

  /** 网页 [继续放行]：paused_round_limit → idle，轮数清零，发 resumed_by_user。 */
  public async resumeRoundLimit(rawTaskId: string): Promise<{ taskId: string; state: TaskState }> {
    const id = parseTaskId(rawTaskId);
    return this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      this.apply(task, 'resume_round_limit');
      delete task.lastError;
      task.autoRounds = 0;
      task.lastActivityAt = this.iso();
      await this.save(task);
      await this.emit(task, 'resumed_by_user');
      this.armIdleRecycle(id, this.runtime(id));
      return { taskId: id, state: task.state };
    });
  }

  /** 网页 [重试]：quota_exhausted → working，原样重发 lastPrompt；后台进程已回收则自动 resume。 */
  public async retryQuota(rawTaskId: string): Promise<{ taskId: string; state: TaskState }> {
    const id = parseTaskId(rawTaskId);
    if (this.needsUnarchive(id)) await this.ensureNativeUnarchived(id);
    await this.closingProcs.get(id); // 旧进程还没退干净就不开新的写入方
    return this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      const rt = this.runtime(id);
      this.apply(task, 'retry_quota');
      delete task.lastError;
      task.stalledWarning = false;
      task.lastActivityAt = this.iso();
      clearTimeout(rt.idleTimer);
      delete task.archived;
      this.beginTurn(task, rt, 'orchestrator', task.lastPrompt);
      await this.save(task);
      if (rt.handle) {
        const h = rt.handle;
        h.sendTurn(task.lastPrompt).catch((e: Error) => {
          this.log(`任务 #${id} 重试发送失败，强杀进程交给退出回调处理：${e.message}`);
          void h.forceKill().catch(() => undefined);
        });
        this.armWatchdog(id, rt);
      } else {
        const err = await this.startProcess(task, rt, this.getAdapter(task.harness), task.lastPrompt, task.sessionId);
        if (err) {
          this.apply(task, 'turn_failed');
          task.lastError = err;
          await this.save(task);
          await this.emit(task, 'turn_failed', { error: err, ...this.endTurn(rt, { error: err }) });
        }
      }
      return { taskId: id, state: task.state };
    });
  }

  private attachAcceptable(task: TaskRecord, rt: TaskRuntime): boolean {
    const inWindow = task.state === 'handing_off' || (task.state === 'takeover' && rt.inRestartReconnectWindow);
    return inWindow && rt.attachConnId === null && task.sessionId !== null;
  }

  /** 锁内调用：幂等地（terminalLaunched）安排一次终端拉起；真正的 spawn 在锁外执行，失败再进锁落位。 */
  private launchTerminalOnce(taskId: string, rt: TaskRuntime): void {
    if (rt.terminalLaunched) return;
    rt.terminalLaunched = true;
    this.armAttachWait(taskId, rt);
    const epoch = rt.handoffEpoch;
    const launch = (): void => {
      try {
        this.launchTerminal(taskId);
      } catch (err) {
        const msg = `拉起原生 CLI 终端失败：${(err as Error).message}`;
        this.log(`任务 #${taskId} ${msg}`);
        void this.withTaskLock(taskId, async () => {
          const cur = this.runtime(taskId);
          const task = this.loadTask(taskId);
          if (cur.handoffEpoch !== epoch || task.state !== 'handing_off') return;
          clearTimeout(cur.attachWaitTimer);
          cur.terminalLaunched = false;
          this.apply(task, 'attach_failed_or_timeout');
          task.lastError = `${msg}，可再点一次「点开亲自聊」`;
          await this.save(task);
        }).catch((e: Error) => this.log(`任务 #${taskId} 处理终端拉起失败出错：${e.message}`));
      }
    };
    setImmediate(() => {
      const closing = this.closingProcs.get(taskId); // 刚退役的旧进程退干净再开终端
      if (closing) void closing.then(launch);
      else launch();
    });
  }

  /** 终端拉起后 N 秒内 attach 仍未连上：按 detachMode 转 takeover_done / detached（不重复发 user_detached）。 */
  private armAttachWait(taskId: string, rt: TaskRuntime): void {
    clearTimeout(rt.attachWaitTimer);
    const sec = this.deps.config.get().attachConnectTimeoutSec;
    rt.attachWaitTimer = this.scheduleGuardedTimer(taskId, sec * 1000, rt, async () => {
      const task = this.loadTask(taskId);
      if (task.state !== 'handing_off' || rt.attachConnId !== null) return;
      rt.terminalLaunched = false;
      this.apply(task, 'attach_failed_or_timeout');
      task.lastError = `原生终端 ${sec} 秒内没有连上，可再点一次「点开亲自聊」`;
      task.lastActivityAt = this.iso();
      await this.save(task);
    });
  }

  /** 回合收尾后锁外执行：git 差量补抓（只在同目录无别的任务在跑时归属），再逐个进锁刷新同目录任务的冲突标记。 */
  private afterTurnScan(taskId: string, cwd: string): void {
    void (async () => {
      const last = this.runtime(taskId).timeline?.at(-1);
      const added = await this.tracker.refreshWorkspaceDiff(cwd, taskId, this.activeIn(cwd));
      if (last) addTurnFiles(last, added);
      for (const id of this.tracker.tasksIn(cwd)) {
        await this.withTaskLock(id, async () => {
          const task = this.deps.registry.getTask(id);
          if (!task) return;
          let changed = false;
          if (id === taskId && added.length > 0) {
            const merged = [...new Set([...task.touchedFiles, ...added])];
            if (merged.length !== task.touchedFiles.length) {
              task.touchedFiles = merged;
              changed = true;
            }
          }
          const conflicts = this.tracker.conflictsFor(task.cwd, id);
          if (JSON.stringify(conflicts) !== JSON.stringify(task.possibleConflicts)) {
            task.possibleConflicts = conflicts;
            changed = true;
          }
          if (changed) await this.save(task);
        });
      }
    })().catch((e: Error) => this.log(`任务 #${taskId} 冲突扫描出错（忽略）：${e.message}`));
  }

  /** 测试与 S5 停机用：等某任务锁上排队的操作全部结束。 */
  public async drain(taskId: string): Promise<void> {
    await this.taskLocks.get(taskId);
  }

  /** 清掉全部定时器（S5 gracefulStopAll 的第一步；测试收尾也用）。 */
  public clearAllTimers(): void {
    for (const rt of this.runtimes.values()) {
      clearTimeout(rt.watchdogTimer);
      clearTimeout(rt.idleTimer);
      clearTimeout(rt.handoffInterruptTimer);
      clearTimeout(rt.attachWaitTimer);
    }
  }

  // ───────────────────────────── 适配器回调（全部进锁 + 代际校验） ─────────────────────────────

  private callbacksFor(taskId: string): AdapterCallbacks {
    const run = (gen: number, label: string, fn: (task: TaskRecord, rt: TaskRuntime) => Promise<void> | void): void => {
      void this.withTaskLock(taskId, async () => {
        const rt = this.runtime(taskId);
        if (gen !== rt.generation) return; // 旧代际迟到回调：直接丢弃
        await fn(this.loadTask(taskId), rt);
      }).catch((e: Error) => this.log(`任务 #${taskId} 处理 ${label} 回调出错：${e.message}`));
    };

    return {
      onSessionReady: (gen, sessionId) =>
        run(gen, 'onSessionReady', async (task) => {
          const changed = task.sessionId !== sessionId;
          task.sessionId = sessionId;
          if (task.state === 'starting') this.apply(task, 'session_started');
          else if (!changed) return;
          await this.save(task);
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
          await this.save(task);
        }),

      onThinking: (gen, text) =>
        run(gen, 'onThinking', (task, rt) => {
          if (rt.turn) appendThinking(rt.turn, text);
          if (task.state === 'working') this.armWatchdog(taskId, rt);
        }),

      onTextDelta: (gen, text) =>
        run(gen, 'onTextDelta', async (task, rt) => {
          if (rt.turn) appendStream(rt.turn, text);
          if (task.state === 'working') this.armWatchdog(taskId, rt);
          if (task.stalledWarning) {
            task.stalledWarning = false;
            await this.save(task);
          }
          this.uiBroadcast({ kind: 'text_delta', taskId, text });
        }),

      onActivity: (gen, summary, toolName, status, detail) =>
        run(gen, 'onActivity', async (task, rt) => {
          if (rt.turn) appendStep(rt.turn, { ...(toolName !== undefined ? { toolName } : {}), summary, status: status ?? 'started', at: this.iso() });
          if (task.state === 'working') this.armWatchdog(taskId, rt);
          if (task.stalledWarning) {
            task.stalledWarning = false;
            await this.save(task);
          }
          this.uiBroadcast({
            kind: 'activity',
            taskId,
            summary,
            ...(toolName !== undefined ? { toolName } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(detail !== undefined ? { detail } : {}),
            timestamp: this.iso(),
          });
        }),

      onFileTouched: (gen, normalizedPath) =>
        run(gen, 'onFileTouched', (_task, rt) => {
          rt.pendingTouched.add(normalizedPath);
          if (rt.turn) addTurnFiles(rt.turn, [normalizedPath]);
        }),

      onTurnCompleted: (gen, finalText) =>
        run(gen, 'onTurnCompleted', async (task, rt) => {
          if (task.state !== 'working') {
            this.log(`任务 #${taskId} 在 ${task.state} 态收到回合结束，按规则丢弃`); // 含 handing_off 期间自然结束的回合
            return;
          }
          clearTimeout(rt.watchdogTimer);
          if (isPanelTurn(task)) {
            const turn = rt.turn ?? this.beginTurn(task, rt, 'human', '');
            if (rt.finishingTurn === turn) return;
            rt.finishingTurn = turn;
            this.finishHumanTurn(taskId, task.cwd, turn, finalText);
            return;
          }
          const fields = this.endTurn(rt, { finalText });
          this.flushTouched(task, rt);
          const cfg = this.deps.config.get();
          const reply = truncateText(finalText, cfg.maxWaitTextChars);
          task.autoRounds += 1;
          task.lastTurnSummary = truncateText(finalText.trim(), SUMMARY_CHARS).text;
          task.stalledWarning = false;
          task.lastActivityAt = this.iso();
          rt.lastFullReply = finalText;
          const conflicts = this.tracker.conflictsFor(task.cwd, task.id);
          task.possibleConflicts = conflicts;
          const hitLimit = task.autoRounds >= cfg.autoRoundLimit;
          this.apply(task, hitLimit ? 'turn_reached_round_limit' : 'turn_completed');
          await this.save(task);
          await this.emit(task, hitLimit ? 'round_limit_reached' : 'turn_completed', {
            ...fields,
            replyText: reply.text,
            ...(reply.truncated ? { truncated: true } : {}),
            ...(conflicts.length > 0 ? { conflictFiles: conflicts } : {}),
          });
          this.armIdleRecycle(taskId, rt);
          this.afterTurnScan(task.id, task.cwd); // 锁外：git 差量补抓 + 刷新同目录各任务的冲突标记
        }),

      onQuotaExhausted: (gen, reason) =>
        run(gen, 'onQuotaExhausted', async (task, rt) => {
          if (task.state !== 'working') return;
          clearTimeout(rt.watchdogTimer);
          if (isPanelTurn(task)) {
            await this.endHumanTurn(task, rt, rt.turn ?? this.beginTurn(task, rt, 'human', ''), 'quota_exhausted', { error: reason }, []);
            return;
          }
          const fields = this.endTurn(rt, { error: reason });
          this.flushTouched(task, rt);
          this.apply(task, 'quota_exhausted');
          task.lastError = reason;
          task.lastActivityAt = this.iso();
          await this.save(task);
          await this.emit(task, 'quota_exhausted', { ...fields, error: reason });
          this.armIdleRecycle(taskId, rt);
        }),

      onProcessExited: (gen, exitCode, expected, stderrTail) => {
        this.retiring.delete(`${taskId}:${gen}`);
        run(gen, 'onProcessExited', async (task, rt) => {
          rt.handle = null;
          clearTimeout(rt.watchdogTimer);
          clearTimeout(rt.idleTimer);
          const why = `进程退出（退出码 ${exitCode ?? '无'}）${stderrTail ? `：${truncateText(stderrTail.trim(), 1000).text}` : ''}`;
          if (task.state === 'starting' && !task.sessionId) {
            this.apply(task, 'start_failed');
            task.lastError = why;
            await this.save(task);
            await this.emit(task, 'failed', { ...this.endTurn(rt, { error: why }), error: why });
          } else if (isPanelTurn(task) && !expected) {
            if (rt.turn && rt.finishingTurn === rt.turn) return; // 结果已到手，等收尾即可
            await this.endHumanTurn(task, rt, rt.turn ?? this.beginTurn(task, rt, 'human', ''), 'turn_failed', { error: why }, []);
          } else if (task.state === 'working' && !expected) {
            const fields = this.endTurn(rt, { error: why });
            this.flushTouched(task, rt);
            this.apply(task, 'turn_failed');
            task.lastError = why;
            task.lastActivityAt = this.iso();
            await this.save(task);
            await this.emit(task, 'turn_failed', { ...fields, error: why });
          } else if (task.state === 'handing_off') {
            // 【唯一拉起点】后台进程（当代）退出后才弹原生 CLI，保证同一会话任何时刻只有一个写入方
            clearTimeout(rt.handoffInterruptTimer);
            this.launchTerminalOnce(task.id, rt);
          }
        });
      },
    };
  }

  // ───────────────────────────── 进程与定时器 ─────────────────────────────

  /** 锁内调用：代际 +1 后启动（或 resume）一个后台进程。返回 null 表示成功，否则为错误描述。 */
  private async startProcess(
    task: TaskRecord,
    rt: TaskRuntime,
    adapter: HarnessAdapter,
    prompt: string,
    resumeSessionId: string | null,
  ): Promise<string | null> {
    rt.generation += 1;
    rt.pendingTouched.clear();
    const cfg = this.deps.config.get();
    const profileDir = cfg.profiles[task.harness][task.profile]?.configDir;
    try {
      rt.handle = await adapter.startSession(
        {
          cwd: task.cwd,
          initialPrompt: prompt,
          resumeSessionId,
          ...(task.model ? { model: task.model } : {}),
          ...(task.effort ? { effort: task.effort } : {}),
          fast: task.fast === true,
          name: task.name,
          ...(profileDir ? { profileDir } : {}),
          agyDisableDefaultCustomizations: cfg.agyDisableDefaultCustomizations,
        },
        rt.generation,
        this.callbacksFor(task.id),
      );
      this.armWatchdog(task.id, rt);
      return null;
    } catch (err) {
      rt.handle = null;
      return `启动 ${task.harness} 失败：${(err as Error).message}`;
    }
  }

  /** 锁内调用：主动退役当前进程（代际 +1，旧回调全部作废）；关闭动作在锁外异步进行，异常只记日志。 */
  private retireHandle(taskId: string, rt: TaskRuntime, interruptFirst: boolean): void {
    clearTimeout(rt.watchdogTimer);
    clearTimeout(rt.idleTimer);
    const h = rt.handle;
    const oldGen = rt.generation;
    rt.handle = null;
    rt.generation += 1;
    if (!h) return;
    h.markExpectedExit();
    this.retiring.set(`${taskId}:${oldGen}`, h);
    const close = async (): Promise<void> => {
      if (interruptFirst) await h.interrupt().catch((e: Error) => this.log(`任务 #${taskId} interrupt 失败（忽略）：${e.message}`));
      await h.closeGracefully();
    };
    const limitMs = this.deps.config.get().handoffInterruptTimeoutSec * 1000;
    let timer: NodeJS.Timeout | undefined;
    const overdue = new Promise<void>((resolve) => {
      timer = setTimeout(() => void h.forceKill().catch(() => undefined).then(resolve), limitMs);
      timer.unref();
    });
    const closed: Promise<void> = Promise.race([close(), overdue])
      .catch((e: Error) => this.log(`任务 #${taskId} 关闭旧进程失败（忽略）：${e.message}`))
      .then(() => {
        clearTimeout(timer);
        if (this.closingProcs.get(taskId) === closed) this.closingProcs.delete(taskId);
      });
    this.closingProcs.set(taskId, closed);
  }

  /** 看门狗：working 态超过 N 分钟无活动只告警（每次卡住只发一次 watchdog_timeout），不强杀。 */
  private armWatchdog(taskId: string, rt: TaskRuntime): void {
    clearTimeout(rt.watchdogTimer);
    const ms = this.deps.config.get().watchdogMinutes * 60_000;
    rt.watchdogTimer = this.scheduleGuardedTimer(taskId, ms, rt, async () => {
      const task = this.loadTask(taskId);
      if (task.state !== 'working' || task.stalledWarning) return;
      task.stalledWarning = true;
      await this.save(task);
      await this.emit(task, 'watchdog_timeout', { error: `超过 ${ms / 60_000} 分钟没有任何活动`, ...(isPanelTurn(task) ? { actor: 'human' as const } : {}) });
    });
  }

  /** 空闲回收：可回收状态满 N 分钟关闭后台进程、保留状态；下次 reply 自动 resume。 */
  private armIdleRecycle(taskId: string, rt: TaskRuntime): void {
    clearTimeout(rt.idleTimer);
    if (!rt.handle) return;
    const ms = this.deps.config.get().idleRecycleMinutes * 60_000;
    rt.idleTimer = this.scheduleGuardedTimer(taskId, ms, rt, async () => {
      const task = this.loadTask(taskId);
      const panelIdle = task.state === 'takeover_done' && task.takeoverChannel === 'panel';
      if ((!RECYCLABLE.has(task.state) && !panelIdle) || !rt.handle) return;
      this.log(`任务 #${taskId} 空闲满 ${ms / 60_000} 分钟，回收后台进程`);
      this.retireHandle(taskId, rt, false);
    });
  }

  /** 重启后 takeover 的重连窗口：超时仍无 attach 连上，按 detachMode 转 takeover_done / detached（不重复发 user_detached）。 */
  private armAttachReconnectTimeout(taskId: string, rt: TaskRuntime): void {
    clearTimeout(rt.attachWaitTimer);
    const ms = this.deps.config.get().attachConnectTimeoutSec * 1000;
    rt.attachWaitTimer = this.scheduleGuardedTimer(taskId, ms, rt, async () => {
      const task = this.loadTask(taskId);
      if (task.state !== 'takeover' || rt.attachConnId !== null) return;
      rt.inRestartReconnectWindow = false;
      this.apply(task, 'attach_failed_or_timeout');
      task.lastActivityAt = this.iso();
      await this.save(task);
    });
  }

  /** 定时器工厂：创建时捕获 {generation, handoffEpoch}，触发进锁后先校验，不一致直接丢弃。 */
  private scheduleGuardedTimer(taskId: string, delayMs: number, rt: TaskRuntime, fn: () => Promise<void>): NodeJS.Timeout {
    const expected: TimerGuard = { generation: rt.generation, handoffEpoch: rt.handoffEpoch };
    const timer = setTimeout(() => {
      void this.withTaskLock(taskId, async () => {
        const cur = this.runtime(taskId);
        if (cur.generation !== expected.generation || cur.handoffEpoch !== expected.handoffEpoch) return;
        await fn();
      }).catch((e: Error) => this.log(`任务 #${taskId} 定时器出错：${e.message}`));
    }, delayMs);
    timer.unref();
    return timer;
  }

  // ───────────────────────────── 锁与小工具 ─────────────────────────────

  /** 单任务串行锁：同一任务的所有改状态入口排队执行；前一个失败不影响后一个。 */
  private withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.taskLocks.get(taskId) ?? Promise.resolve();
    const run = prev.then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.taskLocks.set(taskId, tail);
    void tail.then(() => {
      if (this.taskLocks.get(taskId) === tail) this.taskLocks.delete(taskId);
    });
    return run;
  }

  private runtime(taskId: string): TaskRuntime {
    let rt = this.runtimes.get(taskId);
    if (!rt) {
      rt = {
        generation: 0,
        handoffEpoch: 0,
        handle: null,
        attachConnId: null,
        inRestartReconnectWindow: false,
        terminalLaunched: false,
        lastReplyBeforeTakeover: null,
        lastFullReply: null,
        pendingTouched: new Set(),
        timeline: null,
        turn: null,
        finishingTurn: null,
      };
      this.runtimes.set(taskId, rt);
    }
    return rt;
  }

  /** 每次进锁后重新读取最新卡片（铁律 ③ 的另一半：绝不信任进锁前读到的旧状态）。 */
  private loadTask(taskId: string): TaskRecord {
    const task = this.deleting.has(taskId) ? undefined : this.deps.registry.getTask(taskId);
    if (!task) throw new TaskError('not_found', `任务 #${taskId} 不存在`);
    return task;
  }

  private assertOwner(task: TaskRecord, ownerToken: string): void {
    if (typeof ownerToken !== 'string' || ownerToken !== task.ownerToken) {
      throw new TaskError('owner_mismatch', '归属不匹配，请先调用 claim 认领任务');
    }
  }

  private apply(task: TaskRecord, action: StateAction): void {
    const r = transition(task.state, action, transitionCtx(task));
    if (!r.ok) throw new TaskError('invalid_state', `任务 #${task.id} 当前不能执行该操作：${r.reason}`);
    task.state = r.nextState;
  }

  private flushTouched(task: TaskRecord, rt: TaskRuntime): void {
    if (rt.pendingTouched.size === 0) return;
    for (const f of rt.pendingTouched) this.tracker.recordToolFileTouch(task.cwd, task.id, f);
    task.touchedFiles = [...new Set([...task.touchedFiles, ...rt.pendingTouched])];
    rt.pendingTouched.clear();
  }

  private async save(task: TaskRecord): Promise<void> {
    task.updatedAt = this.iso();
    await this.deps.registry.upsertTask(task);
    this.uiBroadcast({ kind: 'task_updated', task: structuredClone(task) });
  }

  /** 写事件；ownerOverride 用于 claimed——通知的是【原】归属方。 */
  private async emit(task: TaskRecord, type: HubEventType, extra: Partial<HubEvent> = {}, ownerOverride?: string): Promise<void> {
    const event = await this.deps.events.append({ ...extra, taskId: task.id, ownerToken: ownerOverride ?? task.ownerToken, type });
    this.uiBroadcast({ kind: 'hub_event', event });
  }

  private allTasks(): TaskRecord[] {
    const out: TaskRecord[] = [];
    let before: string | undefined;
    for (;;) {
      const page = this.deps.registry.listTasks(before === undefined ? { limit: 200 } : { limit: 200, before });
      out.push(...page.tasks);
      if (page.nextBefore === null) return out;
      before = page.nextBefore;
    }
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }
}

/** 接手结束（交还 / 同步 / reply 自动补齐）：清掉接手与未同步私聊的全部标记。 */
/** 当前模型：model 尽量归一到清单里的 id，方便界面比对高亮。 */
function currentModel(task: TaskRecord, models: ModelOption[]): CurrentModel {
  const raw = task.resolvedModel ?? task.model ?? null;
  const match = raw === null ? undefined : matchModelOption(task.harness, models, raw);
  const suffix = task.harness === 'agy' && raw !== null ? splitAgyModel(raw).effort : undefined;
  return {
    model: match?.id ?? raw,
    displayModel: task.displayModel ?? match?.label ?? (raw === null ? null : formatDisplayModel(task.harness, raw)),
    effort: task.resolvedEffort ?? task.effort ?? suffix ?? null,
    fast: task.resolvedFast ?? task.fast === true,
  };
}

function clearTakeover(task: TaskRecord): void {
  task.takeoverChannel = null;
  task.takeoverStartSeq = null;
  task.terminalUsed = false;
  task.interruptedMidTurn = false;
  task.unsyncedHumanFromSeq = null;
  task.unsyncedHumanTurns = 0;
}

/** 原生会话操作绝不往外抛。 */
function settleNative(op: Promise<NativeSessionResult>): Promise<NativeSessionResult> {
  return op.catch((e: Error) => ({ ok: false, note: e.message }));
}

/** 正在跑的是面板里的人类回合。 */
function isPanelTurn(task: TaskRecord): boolean {
  return task.state === 'working' && task.takeoverChannel === 'panel';
}

function transitionCtx(task: TaskRecord): TransitionCtx {
  return { hasSessionId: task.sessionId !== null, detachMode: task.detachMode, panelTurn: isPanelTurn(task) };
}

// ───────────────────────────── 入参校验 ─────────────────────────────

function parseTaskId(raw: string): string {
  try {
    return normalizeTaskId(raw);
  } catch (err) {
    throw new TaskError('invalid_input', (err as ValidationError).message);
  }
}

function parseHarness(raw: string): HarnessType {
  if (!(HARNESS_TYPES as readonly string[]).includes(raw)) {
    throw new TaskError('invalid_input', `harness 只能是 ${HARNESS_TYPES.join(' / ')}：${JSON.stringify(raw)}`);
  }
  return raw as HarnessType;
}

function parseCwd(raw: string): string {
  const cwd = typeof raw === 'string' ? normalizeWinPath(raw) : '';
  if (!/^([a-z]:\\|\\\\)/.test(cwd)) throw new TaskError('invalid_input', `cwd 必须是绝对路径：${JSON.stringify(raw)}`);
  return cwd;
}

function parseNonEmpty(raw: string, field: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') throw new TaskError('invalid_input', `${field} 不能为空`);
  return raw;
}

/** 推理强度只收短的字母数字记号（如 medium、xhigh），防奇怪字符进命令行参数。 */
function parseEffort(raw: string): string {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!/^[a-z0-9_-]{1,32}$/.test(v)) throw new TaskError('invalid_input', `effort 格式不对：${JSON.stringify(raw)}（如 low / medium / high / xhigh / max）`);
  return v;
}

function parseOwnerToken(raw: string): string {
  if (typeof raw !== 'string' || !/^[\w.-]+$/.test(raw) || raw.length > MAX_OWNER_TOKEN_CHARS) {
    throw new TaskError('invalid_input', 'owner_token 格式不对（只允许字母、数字、下划线、点、连字符）');
  }
  return raw;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function newOwnerToken(): string {
  return `own_${crypto.randomUUID().replace(/-/g, '')}`;
}
