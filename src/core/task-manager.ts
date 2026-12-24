// Layer 4：大管家——把任务卡片、状态机、定时器和适配器串在一起的唯一对外入口（薄门面 + 组装根）。
// 允许导入：../shared/types.js、../infra/win-process.js、../store/*（仅类型）、../adapters/adapter.js（仅类型）、
//           ../adapters/index.js、./conflict-tracker.js、./task-input.js、./task-context.js、./task-turns.js、
//           ./task-native.js、./task-handoff.js、./task-process.js、./task-panel.js、./task-orchestrator.js（绝不导入 ws / HTTP）。
//
// 三条铁律（落地在 task-context.ts）：
// ① 所有改任务状态的入口——MCP 操作、适配器回调、全部定时器——都进同一把单任务锁 withTaskLock；
// ② 锁内只做「重读最新状态 → 查表校验 → 改状态 → 落盘 → 写事件 → 发起异步动作/设定时器」，绝不 await 外部等待；
// ③ 回调与定时器都带 generation（及 handoffEpoch），进锁后与当前运行态比对，不一致直接丢弃。
//
// S4：spawn / reply（含空闲回收后的自动 resume）/ cancel、往返软上限、额度用尽、空闲回收、看门狗。
// S5：claim / transcript / 重启恢复 / gracefulStopAll。
// S6：接手与交还（handoff / attach / handback）、网页按钮（继续放行 / 重试 / 中止）、可能冲突跟踪。
// 方案 A（严格单写者）：面板接手 / 面板单聊 / 分层交还包 / 时间线 / 归档。运行中绝不插话；人类回合不计往返轮数。
//
// 分工（依赖只能自上而下：task-manager → 各协作模块 → task-context → task-input）：
//   task-orchestrator 主控回合与网页按钮；task-panel 面板接手 / 单聊 / 交还；task-handoff 原生终端接手；
//   task-process 进程启动、适配器回调、重启恢复与停机；task-native 归档 / 删除 / 换模型 / 回收；
//   task-turns 回合与时间线；task-context 运行态、锁、守卫定时器与卡片读写；task-input 错误类型与入参校验。

import type { AttachSpec, HarnessType, ModelCatalogSnapshot, TaskState, TranscriptMessage, UiStreamMessage } from '../shared/types.js';
import type { ConfigStore } from '../store/config-store.js';
import type { EventStore } from '../store/event-store.js';
import type { RegistryStore } from '../store/registry-store.js';
import { launchAttachTerminal, resolveInstallLayout } from '../infra/win-process.js';
import type { HarnessAdapter } from '../adapters/adapter.js';
import { getAdapter as defaultGetAdapter } from '../adapters/index.js';
import { ConflictTracker } from './conflict-tracker.js';
import { TaskContext } from './task-context.js';
import { TaskTurns } from './task-turns.js';
import { TaskNativeOps, type CurrentModel, type ModelOptions } from './task-native.js';
import { TaskHandoff } from './task-handoff.js';
import { TaskProcess, type StopReport } from './task-process.js';
import { TaskPanel, type HandbackResult, type KnownTurns, type PanelTaskDetail } from './task-panel.js';
import { TaskOrchestrator, type ReplyResult, type SpawnInput, type SpawnResult } from './task-orchestrator.js';

export { TaskError, type TaskErrorCode } from './task-input.js';
export type { CurrentModel, ModelOptions } from './task-native.js';
export type { StopReport } from './task-process.js';
export { MAX_HUMAN_TEXT_CHARS, NO_NEW_TURN_NOTE, type HandbackResult, type KnownTurns, type PanelTaskDetail } from './task-panel.js';
export type { ReplyResult, SpawnInput, SpawnResult } from './task-orchestrator.js';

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
  /** 本地模型清单缓存路径（models-cache.json）；测试不传时仅留内存。 */
  modelsCachePath?: string;
}

export class TaskManager {
  private readonly ctx: TaskContext;
  private readonly native: TaskNativeOps;
  private readonly handoffs: TaskHandoff;
  private readonly lifecycle: TaskProcess;
  private readonly panel: TaskPanel;
  private readonly orchestrator: TaskOrchestrator;

  constructor(deps: TaskManagerDeps) {
    const getAdapter = deps.getAdapter ?? defaultGetAdapter;
    const tracker = deps.conflictTracker ?? new ConflictTracker();
    const launchTerminal =
      deps.launchAttachTerminal ??
      ((taskId: string) => {
        const layout = resolveInstallLayout(process.argv[1]);
        launchAttachTerminal(layout.nodeExe, layout.cliEntryJs, taskId);
      });
    this.ctx = new TaskContext({
      registry: deps.registry,
      events: deps.events,
      config: deps.config,
      getAdapter,
      tracker,
      launchTerminal,
      now: deps.now ?? Date.now,
      log: deps.log ?? (() => undefined),
      ...(deps.modelsCachePath ? { modelsCachePath: deps.modelsCachePath } : {}),
    });
    const turns = new TaskTurns(this.ctx);
    this.native = new TaskNativeOps(this.ctx);
    this.handoffs = new TaskHandoff(this.ctx, turns, this.native);
    this.lifecycle = new TaskProcess(this.ctx, turns, this.handoffs, (h) => void this.native.syncDiscoveredModels(h));
    this.panel = new TaskPanel(this.ctx, turns, this.native, this.lifecycle);
    this.orchestrator = new TaskOrchestrator(this.ctx, turns, this.native, this.lifecycle);
  }

  /** 由 L5 注入：把状态变化推给状态页。 */
  public setUiBroadcast(fn: (msg: UiStreamMessage) => void): void {
    this.ctx.uiBroadcast = fn;
  }

  /** 由 L5 注入：按字符串 connId 断开一条 attach 长连接（WebSocket 实例只留在 http-server）。 */
  public setDisconnectAttachConn(fn: (connId: string) => void): void {
    this.ctx.disconnectAttachConn = fn;
  }

  // ───────────────────────────── 主控回合（MCP / HTTP） → task-orchestrator ─────────────────────────────

  public spawn(input: SpawnInput): Promise<SpawnResult> {
    return this.orchestrator.spawn(input);
  }

  public reply(rawTaskId: string, ownerToken: string, message: string, attachments?: unknown): Promise<ReplyResult> {
    return this.orchestrator.reply(rawTaskId, ownerToken, message, attachments);
  }

  public cancel(rawTaskId: string, ownerToken: string): Promise<{ taskId: string; state: TaskState }> {
    return this.orchestrator.cancel(rawTaskId, ownerToken);
  }

  public abort(rawTaskId: string): Promise<{ taskId: string; state: TaskState }> {
    return this.orchestrator.abort(rawTaskId);
  }

  public claim(rawTaskId: string, ownerToken?: string, ownerLabel?: string, masterHost?: string): Promise<{ taskId: string; ownerToken: string; state: TaskState }> {
    return this.orchestrator.claim(rawTaskId, ownerToken, ownerLabel, masterHost);
  }

  public transcript(
    rawTaskId: string,
    offset = 0,
    limit = 50,
    opts: { tail?: number; unsyncedOnly?: boolean } = {},
  ): Promise<{ taskId: string; total: number; offset: number; messages: TranscriptMessage[]; unsyncedTurns?: number }> {
    return this.orchestrator.transcript(rawTaskId, offset, limit, opts);
  }

  public taskCwd(rawTaskId: string): string {
    return this.orchestrator.taskCwd(rawTaskId);
  }

  public resumeRoundLimit(rawTaskId: string): Promise<{ taskId: string; state: TaskState }> {
    return this.orchestrator.resumeRoundLimit(rawTaskId);
  }

  public retryQuota(rawTaskId: string): Promise<{ taskId: string; state: TaskState }> {
    return this.orchestrator.retryQuota(rawTaskId);
  }

  // ───────────────────────────── 空闲回收、换模型、归档与删除 → task-native ─────────────────────────────

  public recycleIdleProcess(rawTaskId: string): Promise<{ taskId: string; recycled: boolean; running: boolean }> {
    return this.native.recycleIdleProcess(rawTaskId);
  }

  public modelOptions(rawTaskId: string): Promise<ModelOptions> {
    return this.native.modelOptions(rawTaskId);
  }

  public modelCatalog(): Promise<ModelCatalogSnapshot> {
    return this.native.modelCatalog();
  }

  public refreshModelCatalog(opts?: { force?: boolean; ttlMs?: number }): Promise<void> {
    return this.native.refreshModelCatalog(opts);
  }

  public setModel(rawTaskId: string, input: { model?: string; effort?: string; fast?: boolean }): Promise<{ taskId: string; current: CurrentModel; recycled: boolean }> {
    return this.native.setModel(rawTaskId, input);
  }

  public archiveTask(rawTaskId: string, archived = true): Promise<{ taskId: string; archived: boolean; nativeSynced: boolean; note?: string }> {
    return this.native.archiveTask(rawTaskId, archived);
  }

  public deleteTask(rawTaskId: string): Promise<{ taskId: string; deleted: true; nativeDeleted: boolean; note?: string }> {
    return this.native.deleteTask(rawTaskId);
  }

  // ───────────────────────────── 重启恢复与停机 → task-process ─────────────────────────────

  public recoverAfterRestart(): Promise<void> {
    return this.lifecycle.recoverAfterRestart();
  }

  public gracefulStopAll(): Promise<StopReport> {
    return this.lifecycle.gracefulStopAll();
  }

  // ───────────────────────────── 原生终端接手（S6） → task-handoff ─────────────────────────────

  public handoff(rawTaskId: string, detach: boolean): Promise<{ taskId: string; state: TaskState; detachMode: boolean }> {
    return this.handoffs.handoff(rawTaskId, detach);
  }

  public canAcceptAttach(rawTaskId: string): Promise<boolean> {
    return this.handoffs.canAcceptAttach(rawTaskId);
  }

  public getAttachSpec(rawTaskId: string): Promise<AttachSpec> {
    return this.handoffs.getAttachSpec(rawTaskId);
  }

  public onAttachConnected(rawTaskId: string, connId: string): Promise<void> {
    return this.handoffs.onAttachConnected(rawTaskId, connId);
  }

  public onAttachDisconnected(rawTaskId: string, connId: string): Promise<void> {
    return this.handoffs.onAttachDisconnected(rawTaskId, connId);
  }

  // ───────────────────────────── 面板接手与单聊（方案 A） → task-panel ─────────────────────────────

  public panelTakeover(rawTaskId: string): Promise<{ taskId: string; state: TaskState; interruptedMidTurn: boolean }> {
    return this.panel.panelTakeover(rawTaskId);
  }

  public sendHumanTurn(rawTaskId: string, message: string, attachments?: unknown): Promise<{ taskId: string; state: TaskState }> {
    return this.panel.sendHumanTurn(rawTaskId, message, attachments);
  }

  public handback(rawTaskId: string, humanNote?: string): Promise<HandbackResult> {
    return this.panel.handback(rawTaskId, humanNote);
  }

  public getPanelTaskDetail(rawTaskId: string, known?: KnownTurns): Promise<PanelTaskDetail> {
    return this.panel.getPanelTaskDetail(rawTaskId, known);
  }

  // ───────────────────────────── 测试与停机辅助 ─────────────────────────────

  /** 测试与 S5 停机用：等某任务锁上排队的操作全部结束。 */
  public async drain(taskId: string): Promise<void> {
    await this.ctx.taskLocks.get(taskId);
  }

  /** 清掉全部定时器（S5 gracefulStopAll 的第一步；测试收尾也用）。 */
  public clearAllTimers(): void {
    this.ctx.clearAllTimers();
  }
}
