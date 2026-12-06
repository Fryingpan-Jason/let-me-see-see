// 蓝图 #20 · Layer 4：大管家——把任务卡片、状态机、定时器和适配器串在一起。
// 允许导入：../shared/*、../infra/win-process.js、../store/*、../adapters/adapter.js、../adapters/index.js、
//           ./state-machine.js、./conflict-tracker.js（绝不导入 ws / HTTP）。
//
// 三条铁律（design §4.1 / §4.2）：
// ① 所有改任务状态的入口——MCP 操作、适配器回调、全部定时器——都进同一把单任务锁 withTaskLock；
// ② 锁内只做「重读最新状态 → 查表校验 → 改状态 → 落盘 → 写事件 → 发起异步动作/设定时器」，绝不 await 外部等待；
// ③ 回调与定时器都带 generation（及 handoffEpoch），进锁后与当前运行态比对，不一致直接丢弃。
//
// S4 范围：spawn / reply（含空闲回收后的自动 resume）/ cancel、往返软上限、额度用尽、空闲回收、看门狗。
// 接手 / 交还 / attach（handoff、onAttach*、getAttachSpec）、重启恢复与 gracefulStopAll 在 S5/S6 落地。

import {
  HARNESS_TYPES,
  type HarnessType,
  type HubEventType,
  type HubEvent,
  type TaskRecord,
  type TaskState,
  type UiStreamMessage,
} from '../shared/types.js';
import { normalizeTaskId, normalizeWinPath, ValidationError } from '../shared/paths.js';
import { truncateText } from '../shared/protocol-utils.js';
import type { ConfigStore } from '../store/config-store.js';
import type { EventStore } from '../store/event-store.js';
import type { RegistryStore } from '../store/registry-store.js';
import type { AdapterCallbacks, HarnessAdapter, RunningSessionHandle } from '../adapters/adapter.js';
import { getAdapter as defaultGetAdapter } from '../adapters/index.js';
import { transition, type StateAction } from './state-machine.js';

const SUMMARY_CHARS = 200;
const MAX_NAME_CHARS = 64;
const MAX_OWNER_TOKEN_CHARS = 128;

/** 无回合运行、无人接手、可空闲回收后台进程的状态（requirements §4 矩阵“空闲 10 分钟回收”列）。 */
const RECYCLABLE: ReadonlySet<TaskState> = new Set(['idle', 'paused_round_limit', 'quota_exhausted']);

export type TaskErrorCode = 'not_found' | 'owner_mismatch' | 'invalid_state' | 'invalid_input';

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
  profile?: string;
  parentTaskId?: string;
}

export interface SpawnResult {
  taskId: string;
  ownerToken: string;
  state: TaskState;
  latestSeq: number;
}

export interface TaskManagerDeps {
  registry: RegistryStore;
  events: EventStore;
  config: ConfigStore;
  getAdapter?: (harness: HarnessType) => HarnessAdapter;
  now?: () => number;
  log?: (message: string) => void;
}

interface TaskRuntime {
  generation: number; // 每次 startSession 递增；主动退役进程时也递增，让旧回调全部作废
  handoffEpoch: number; // 每次进入 handing_off 或重启重连递增（S6）
  handle: RunningSessionHandle | null;
  attachConnId: string | null; // 仅存字符串 ID，WebSocket 留在 http-server（S6）
  inRestartReconnectWindow: boolean; // S5/S6
  terminalLaunched: boolean; // S6：幂等防双开原生 CLI 终端
  lastReplyBeforeTakeover: string | null; // S6
  pendingTouched: Set<string>; // 回合内改动的文件，回合结束时并入任务卡片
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
  private uiBroadcast: (msg: UiStreamMessage) => void = () => undefined;
  private readonly getAdapter: (harness: HarnessType) => HarnessAdapter;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: TaskManagerDeps) {
    this.getAdapter = deps.getAdapter ?? defaultGetAdapter;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => undefined);
  }

  /** 由 L5 注入：把状态变化推给状态页。 */
  public setUiBroadcast(fn: (msg: UiStreamMessage) => void): void {
    this.uiBroadcast = fn;
  }

  // ───────────────────────────── 对外操作（MCP / HTTP） ─────────────────────────────

  public async spawn(input: SpawnInput): Promise<SpawnResult> {
    const harness = parseHarness(input.harness);
    const cwd = parseCwd(input.cwd);
    const prompt = parseNonEmpty(input.prompt, 'prompt');
    const ownerToken = input.ownerToken === undefined ? newOwnerToken() : parseOwnerToken(input.ownerToken);
    let adapter: HarnessAdapter;
    try {
      adapter = this.getAdapter(harness);
    } catch (err) {
      throw new TaskError('invalid_input', (err as Error).message);
    }

    const id = this.deps.registry.allocateNumericId();
    const at = this.iso();
    const task: TaskRecord = {
      id,
      name: input.name ? truncateText(input.name.trim(), MAX_NAME_CHARS).text : `${harness}-${id}`,
      harness,
      profile: input.profile?.trim() || 'default',
      cwd,
      ...(input.model ? { model: input.model.trim() } : {}),
      sessionId: null,
      ownerToken,
      ...(input.ownerLabel ? { ownerLabel: truncateText(input.ownerLabel.trim(), MAX_NAME_CHARS).text } : {}),
      parentTaskId: input.parentTaskId ? normalizeTaskId(input.parentTaskId) : null,
      state: 'starting',
      detachMode: false,
      stalledWarning: false,
      autoRounds: 0,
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
      const err = await this.startProcess(task, rt, adapter, wrapped, null);
      if (err) {
        this.apply(task, 'start_failed');
        task.lastError = err;
        await this.save(task);
        await this.emit(task, 'failed', { error: err });
      }
      return { taskId: id, ownerToken, state: task.state, latestSeq: this.deps.events.getLatestSeq() };
    });
  }

  public async reply(rawTaskId: string, ownerToken: string, message: string): Promise<{ taskId: string; state: TaskState }> {
    const id = parseTaskId(rawTaskId);
    const text = parseNonEmpty(message, 'message');
    return this.withTaskLock(id, async () => {
      const task = this.loadTask(id);
      this.assertOwner(task, ownerToken);
      this.apply(task, 'reply');
      task.lastPrompt = text;
      task.stalledWarning = false;
      task.lastActivityAt = this.iso();
      const rt = this.runtime(id);
      clearTimeout(rt.idleTimer);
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
          await this.emit(task, 'turn_failed', { error: err });
        }
      }
      return { taskId: id, state: task.state };
    });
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
      const prev = task.state;
      this.apply(task, 'cancel');
      if (task.state === prev) return { taskId: id, state: prev }; // 幂等：无运行中回合

      const rt = this.runtime(id);
      this.retireHandle(id, rt, true);
      task.lastActivityAt = this.iso();
      task.stalledWarning = false;
      await this.save(task);
      if (task.state === 'failed') await this.emit(task, 'failed', { error: '主控取消了尚未完成的启动' });
      return { taskId: id, state: task.state };
    });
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

      onTextDelta: (gen, text) =>
        run(gen, 'onTextDelta', async (task, rt) => {
          if (task.state === 'working') this.armWatchdog(taskId, rt);
          if (task.stalledWarning) {
            task.stalledWarning = false;
            await this.save(task);
          }
          this.uiBroadcast({ kind: 'text_delta', taskId, text });
        }),

      onActivity: (gen, summary, toolName, status, detail) =>
        run(gen, 'onActivity', async (task, rt) => {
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
        }),

      onTurnCompleted: (gen, finalText) =>
        run(gen, 'onTurnCompleted', async (task, rt) => {
          if (task.state !== 'working') {
            this.log(`任务 #${taskId} 在 ${task.state} 态收到回合结束，按规则丢弃`); // 含 handing_off 期间自然结束的回合
            return;
          }
          clearTimeout(rt.watchdogTimer);
          this.flushTouched(task, rt);
          const cfg = this.deps.config.get();
          const reply = truncateText(finalText, cfg.maxWaitTextChars);
          task.autoRounds += 1;
          task.lastTurnSummary = truncateText(finalText.trim(), SUMMARY_CHARS).text;
          task.stalledWarning = false;
          task.lastActivityAt = this.iso();
          const hitLimit = task.autoRounds >= cfg.autoRoundLimit;
          this.apply(task, hitLimit ? 'turn_reached_round_limit' : 'turn_completed');
          await this.save(task);
          await this.emit(task, hitLimit ? 'round_limit_reached' : 'turn_completed', {
            replyText: reply.text,
            ...(reply.truncated ? { truncated: true } : {}),
          });
          this.armIdleRecycle(taskId, rt);
        }),

      onQuotaExhausted: (gen, reason) =>
        run(gen, 'onQuotaExhausted', async (task, rt) => {
          if (task.state !== 'working') return;
          clearTimeout(rt.watchdogTimer);
          this.flushTouched(task, rt);
          this.apply(task, 'quota_exhausted');
          task.lastError = reason;
          task.lastActivityAt = this.iso();
          await this.save(task);
          await this.emit(task, 'quota_exhausted', { error: reason });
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
            await this.emit(task, 'failed', { error: why });
          } else if (task.state === 'working' && !expected) {
            this.flushTouched(task, rt);
            this.apply(task, 'turn_failed');
            task.lastError = why;
            task.lastActivityAt = this.iso();
            await this.save(task);
            await this.emit(task, 'turn_failed', { error: why });
          }
          // handing_off：S6 在此处（唯一拉起点）弹原生 CLI 终端。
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
    void close().catch((e: Error) => this.log(`任务 #${taskId} 关闭旧进程失败（忽略）：${e.message}`));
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
      await this.emit(task, 'watchdog_timeout', { error: `超过 ${ms / 60_000} 分钟没有任何活动` });
    });
  }

  /** 空闲回收：可回收状态满 N 分钟关闭后台进程、保留状态；下次 reply 自动 resume。 */
  private armIdleRecycle(taskId: string, rt: TaskRuntime): void {
    clearTimeout(rt.idleTimer);
    if (!rt.handle) return;
    const ms = this.deps.config.get().idleRecycleMinutes * 60_000;
    rt.idleTimer = this.scheduleGuardedTimer(taskId, ms, rt, async () => {
      const task = this.loadTask(taskId);
      if (!RECYCLABLE.has(task.state) || !rt.handle) return;
      this.log(`任务 #${taskId} 空闲满 ${ms / 60_000} 分钟，回收后台进程`);
      this.retireHandle(taskId, rt, false);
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
        pendingTouched: new Set(),
      };
      this.runtimes.set(taskId, rt);
    }
    return rt;
  }

  /** 每次进锁后重新读取最新卡片（铁律 ③ 的另一半：绝不信任进锁前读到的旧状态）。 */
  private loadTask(taskId: string): TaskRecord {
    const task = this.deps.registry.getTask(taskId);
    if (!task) throw new TaskError('not_found', `任务 #${taskId} 不存在`);
    return task;
  }

  private assertOwner(task: TaskRecord, ownerToken: string): void {
    if (typeof ownerToken !== 'string' || ownerToken !== task.ownerToken) {
      throw new TaskError('owner_mismatch', '归属不匹配，请先调用 claim 认领任务');
    }
  }

  private apply(task: TaskRecord, action: StateAction): void {
    const r = transition(task.state, action, { hasSessionId: task.sessionId !== null, detachMode: task.detachMode });
    if (!r.ok) throw new TaskError('invalid_state', `任务 #${task.id} 当前不能执行该操作：${r.reason}`);
    task.state = r.nextState;
  }

  private flushTouched(task: TaskRecord, rt: TaskRuntime): void {
    if (rt.pendingTouched.size === 0) return;
    task.touchedFiles = [...new Set([...task.touchedFiles, ...rt.pendingTouched])];
    rt.pendingTouched.clear();
  }

  private async save(task: TaskRecord): Promise<void> {
    task.updatedAt = this.iso();
    await this.deps.registry.upsertTask(task);
    this.uiBroadcast({ kind: 'task_updated', task: structuredClone(task) });
  }

  private async emit(task: TaskRecord, type: HubEventType, extra: Partial<HubEvent> = {}): Promise<void> {
    const event = await this.deps.events.append({ ...extra, taskId: task.id, ownerToken: task.ownerToken, type });
    this.uiBroadcast({ kind: 'hub_event', event });
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }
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

function parseOwnerToken(raw: string): string {
  if (typeof raw !== 'string' || !/^[\w.-]+$/.test(raw) || raw.length > MAX_OWNER_TOKEN_CHARS) {
    throw new TaskError('invalid_input', 'owner_token 格式不对（只允许字母、数字、下划线、点、连字符）');
  }
  return raw;
}

function newOwnerToken(): string {
  return `own_${crypto.randomUUID().replace(/-/g, '')}`;
}
