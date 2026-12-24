// Layer 4：任务运行态与并发原语——各协作模块共享的唯一上下文。
// 允许导入：../shared/types.js、../shared/paths.js、../store/*（仅类型）、../adapters/adapter.js（仅类型）、
//           ./state-machine.js、./conflict-tracker.js（仅类型）、./task-input.js。
//
// 三条铁律在这里落地：
// ① 所有改任务状态的入口——MCP 操作、适配器回调、全部定时器——都进同一把单任务锁 withTaskLock；
// ② 锁内只做「重读最新状态 → 查表校验 → 改状态 → 落盘 → 写事件 → 发起异步动作/设定时器」，绝不 await 外部等待；
// ③ 回调与定时器都带 generation（及 handoffEpoch），进锁后与当前运行态比对，不一致直接丢弃（scheduleGuardedTimer）。
// 另：每次进锁后必须经 loadTask 重新读取卡片，绝不信任进锁前读到的旧状态。

import type { HarnessType, HubEvent, HubEventType, PanelTurnItem, TaskRecord, TaskState, UiStreamMessage } from '../shared/types.js';
import { normalizeWinPath } from '../shared/paths.js';
import type { ConfigStore } from '../store/config-store.js';
import type { EventStore } from '../store/event-store.js';
import type { RegistryStore } from '../store/registry-store.js';
import type { HarnessAdapter, RunningSessionHandle } from '../adapters/adapter.js';
import { transition, type StateAction, type TransitionCtx } from './state-machine.js';
import type { ConflictTracker } from './conflict-tracker.js';
import { isHarnessId, TaskError } from './task-input.js';

export const SUMMARY_CHARS = 200;

/** 无回合运行、无人接手、可空闲回收后台进程的状态。 */
const RECYCLABLE: ReadonlySet<TaskState> = new Set(['idle', 'paused_round_limit', 'quota_exhausted']);

export interface TaskRuntime {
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

/** 已解析好默认值的依赖（由 TaskManager 组装）。 */
export interface CoreDeps {
  registry: RegistryStore;
  events: EventStore;
  config: ConfigStore;
  getAdapter: (harness: HarnessType) => HarnessAdapter;
  tracker: ConflictTracker;
  launchTerminal: (taskId: string) => void;
  now: () => number;
  log: (message: string) => void;
  /** 本地模型清单缓存路径（models-cache.json）；测试不传时仅留内存，不碰本机用户目录。 */
  modelsCachePath?: string;
}

export class TaskContext {
  readonly runtimes = new Map<string, TaskRuntime>();
  readonly taskLocks = new Map<string, Promise<unknown>>();
  /** 已被主动退役、正在关闭的旧进程（cancel / 空闲回收），stop 时兜底强杀。键："任务号:代际"。 */
  readonly retiring = new Map<string, RunningSessionHandle>();
  /** 任务号 → 旧进程关闭完成的承诺：同一会话要换写入方前先等它（单写者）。 */
  readonly closingProcs = new Map<string, Promise<void>>();
  /** 任务号 → 进行中的原生归档 / 取消归档：续聊前先等它落定。 */
  readonly nativeOps = new Map<string, Promise<unknown>>();
  readonly deleting = new Set<string>();
  uiBroadcast: (msg: UiStreamMessage) => void = () => undefined;
  disconnectAttachConn: (connId: string) => void = () => undefined;

  readonly registry: RegistryStore;
  readonly events: EventStore;
  readonly config: ConfigStore;
  readonly getAdapter: (harness: HarnessType) => HarnessAdapter;
  readonly tracker: ConflictTracker;
  readonly launchTerminal: (taskId: string) => void;
  readonly now: () => number;
  readonly log: (message: string) => void;
  readonly modelsCachePath?: string;

  constructor(deps: CoreDeps) {
    this.registry = deps.registry;
    this.events = deps.events;
    this.config = deps.config;
    this.getAdapter = deps.getAdapter;
    this.tracker = deps.tracker;
    this.launchTerminal = deps.launchTerminal;
    this.now = deps.now;
    this.log = deps.log;
    if (deps.modelsCachePath) this.modelsCachePath = deps.modelsCachePath;
  }

  // ───────────────────────────── 锁与运行态 ─────────────────────────────

  /** 单任务串行锁：同一任务的所有改状态入口排队执行；前一个失败不影响后一个。 */
  withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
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

  runtime(taskId: string): TaskRuntime {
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

  /** 定时器工厂：创建时捕获 {generation, handoffEpoch}，触发进锁后先校验，不一致直接丢弃。 */
  scheduleGuardedTimer(taskId: string, delayMs: number, rt: TaskRuntime, fn: () => Promise<void>): NodeJS.Timeout {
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

  // ───────────────────────────── 进程退役与定时器 ─────────────────────────────

  /** 锁内调用：主动退役当前进程（代际 +1，旧回调全部作废）；关闭动作在锁外异步进行，异常只记日志。 */
  retireHandle(taskId: string, rt: TaskRuntime, interruptFirst: boolean): void {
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
    const limitMs = this.config.get().handoffInterruptTimeoutSec * 1000;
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
  armWatchdog(taskId: string, rt: TaskRuntime): void {
    clearTimeout(rt.watchdogTimer);
    const ms = this.config.get().watchdogMinutes * 60_000;
    rt.watchdogTimer = this.scheduleGuardedTimer(taskId, ms, rt, async () => {
      const task = this.loadTask(taskId);
      if (task.state !== 'working' || task.stalledWarning) return;
      task.stalledWarning = true;
      await this.save(task);
      await this.emit(task, 'watchdog_timeout', { error: `超过 ${ms / 60_000} 分钟没有任何活动`, ...(isPanelTurn(task) ? { actor: 'human' as const } : {}) });
    });
  }

  /** 空闲回收：可回收状态满 N 分钟关闭后台进程、保留状态；下次 reply 自动 resume。 */
  armIdleRecycle(taskId: string, rt: TaskRuntime): void {
    clearTimeout(rt.idleTimer);
    if (!rt.handle) return;
    const ms = this.config.get().idleRecycleMinutes * 60_000;
    rt.idleTimer = this.scheduleGuardedTimer(taskId, ms, rt, async () => {
      const task = this.loadTask(taskId);
      const panelIdle = task.state === 'takeover_done' && task.takeoverChannel === 'panel';
      if ((!RECYCLABLE.has(task.state) && !panelIdle) || !rt.handle) return;
      this.log(`任务 #${taskId} 空闲满 ${ms / 60_000} 分钟，回收后台进程`);
      this.retireHandle(taskId, rt, false);
    });
  }

  /** 清掉全部定时器（S5 gracefulStopAll 的第一步；测试收尾也用）。 */
  clearAllTimers(): void {
    for (const rt of this.runtimes.values()) {
      clearTimeout(rt.watchdogTimer);
      clearTimeout(rt.idleTimer);
      clearTimeout(rt.handoffInterruptTimer);
      clearTimeout(rt.attachWaitTimer);
    }
  }

  // ───────────────────────────── 卡片读写与小工具 ─────────────────────────────

  /** 每次进锁后重新读取最新卡片（铁律 ③ 的另一半：绝不信任进锁前读到的旧状态）。 */
  loadTask(taskId: string): TaskRecord {
    const task = this.deleting.has(taskId) ? undefined : this.registry.getTask(taskId);
    if (!task) throw new TaskError('not_found', `任务 #${taskId} 不存在`);
    return task;
  }

  apply(task: TaskRecord, action: StateAction): void {
    const r = transition(task.state, action, transitionCtx(task));
    if (!r.ok) throw new TaskError('invalid_state', `任务 #${task.id} 当前不能执行该操作：${r.reason}`);
    task.state = r.nextState;
  }

  flushTouched(task: TaskRecord, rt: TaskRuntime): void {
    if (rt.pendingTouched.size === 0) return;
    for (const f of rt.pendingTouched) this.tracker.recordToolFileTouch(task.cwd, task.id, f);
    task.touchedFiles = [...new Set([...task.touchedFiles, ...rt.pendingTouched])];
    rt.pendingTouched.clear();
  }

  async save(task: TaskRecord): Promise<void> {
    // 离开首轮及其限额重试后立即丢弃快照，后续回合即使同文也不再套用。
    if (task.state !== 'starting' && task.state !== 'working' && task.state !== 'quota_exhausted') {
      delete task.retryAuthWrapper;
      delete task.lastAttachments;
    }
    task.updatedAt = this.iso();
    await this.registry.upsertTask(task);
    this.uiBroadcast({ kind: 'task_updated', task: structuredClone(task) });
  }

  /** 写事件；ownerOverride 用于 claimed——通知的是【原】归属方。 */
  async emit(task: TaskRecord, type: HubEventType, extra: Partial<HubEvent> = {}, ownerOverride?: string): Promise<void> {
    const event = await this.events.append({ ...extra, taskId: task.id, ownerToken: ownerOverride ?? task.ownerToken, type });
    this.uiBroadcast({ kind: 'hub_event', event });
  }

  allTasks(): TaskRecord[] {
    return this.registry.listAllTasks();
  }

  iso(): string {
    return new Date(this.now()).toISOString();
  }

  /** 某任务所属 CLI 配置档的配置目录（没配就是 undefined）。 */
  profileDir(task: TaskRecord): string | undefined {
    if (!isHarnessId(task.harness)) return undefined;
    return this.config.get().profiles[task.harness][task.profile]?.configDir;
  }

  /** 某任务在 afterSeq 之后仍保留着的全部事件。 */
  taskEvents(taskId: string, afterSeq: number): HubEvent[] {
    let r = this.events.query({ taskIds: [taskId], afterSeq, limit: Number.MAX_SAFE_INTEGER });
    if (r.status !== 'ok') r = this.events.query({ taskIds: [taskId], afterSeq: 0, limit: Number.MAX_SAFE_INTEGER });
    return r.status === 'ok' ? r.events.filter((e) => e.seq > afterSeq) : [];
  }

  /** 同一工作目录下正在跑（working / starting）的任务号。 */
  activeIn(cwd: string): string[] {
    const key = normalizeWinPath(cwd);
    return this.registry.findTaskIds((t) => (t.state === 'working' || t.state === 'starting') && normalizeWinPath(t.cwd) === key);
  }
}

/** 正在跑的是面板里的人类回合。 */
export function isPanelTurn(task: TaskRecord): boolean {
  return task.state === 'working' && task.takeoverChannel === 'panel';
}

export function transitionCtx(task: TaskRecord): TransitionCtx {
  return { hasSessionId: task.sessionId !== null, detachMode: task.detachMode, panelTurn: isPanelTurn(task) };
}

/** 接手结束（交还 / 同步 / reply 自动补齐）：清掉接手与未同步私聊的全部标记。 */
export function clearTakeover(task: TaskRecord): void {
  task.takeoverChannel = null;
  task.takeoverStartSeq = null;
  task.terminalUsed = false;
  task.interruptedMidTurn = false;
  task.unsyncedHumanFromSeq = null;
  task.unsyncedHumanTurns = 0;
}
