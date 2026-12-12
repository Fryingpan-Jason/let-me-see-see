// Layer 4：原生会话运维——归档 / 取消归档 / 永久删除、续聊前自动取消原生归档、
// 手动回收空闲进程、查询与切换模型、跨会话模型清单缓存。
// 允许导入：../shared/types.js、../shared/model-catalog.js、../infra/model-cache-file.js、
//           ../adapters/adapter.js（仅类型）、./task-input.js、./task-context.js。
//
// 原生会话操作（archiveSession / deleteSession）要等外部 I/O，一律在锁外进行，结果再进锁并重新读取卡片落盘；
// 进行中的原生操作登记在 ctx.nativeOps，续聊 / 删除前先等它落定。

import type { HarnessType, ModelCatalogSnapshot, ModelOption, TaskRecord, TaskState } from '../shared/types.js';
import { BUILTIN_MODELS, formatDisplayModel, matchModelOption, splitAgyModel } from '../shared/model-catalog.js';
import { emptyModelCache, readModelCache, writeModelCache, type ModelCacheFile } from '../infra/model-cache-file.js';
import type { NativeSessionResult, SessionRef } from '../adapters/adapter.js';
import { assertHarnessEnabled, isHarnessEnabled, isHarnessId, parseEffort, parseTaskId, TaskError } from './task-input.js';
import type { TaskContext } from './task-context.js';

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

/** 后台正在干活或交接中：不能回收进程。 */
const BUSY: ReadonlySet<TaskState> = new Set(['starting', 'working', 'handing_off']);
/** 这些状态下不能换模型。 */
const NO_MODEL_SWITCH: ReadonlySet<TaskState> = new Set([...BUSY, 'takeover']);

/** 后台慢刷新（如 agy models）的缓存有效期：12 小时。 */
const DEFAULT_MODEL_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

export class TaskNativeOps {
  private modelCache: ModelCacheFile | null = null;
  private modelCacheLoading: Promise<ModelCacheFile> | null = null;
  private inflightFetch = new Map<HarnessType, Promise<ModelOption[]>>();

  constructor(private readonly ctx: TaskContext) {}

  // ───────────────────────────── 归档与删除 ─────────────────────────────

  /**
   * 归档 / 取消归档（任务没有终点，再次 reply / 单聊 / 接手会自动取消）。CLI 有原生归档就顺手同步；
   * 原生失败只告知，不挡本地状态。
   */
  async archiveTask(rawTaskId: string, archived = true): Promise<{ taskId: string; archived: boolean; nativeSynced: boolean; note?: string }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const task = await ctx.withTaskLock(id, async () => {
      const t = ctx.loadTask(id);
      if (archived && ['starting', 'working', 'handing_off', 'takeover'].includes(t.state)) {
        throw new TaskError('invalid_state', `任务 #${id} 还在进行中，停下后才能归档`);
      }
      t.archived = archived;
      await ctx.save(t);
      if (archived) ctx.retireHandle(id, ctx.runtime(id), false); // 后台进程还开着会话时不能归档它
      return t;
    });
    const done = (nativeSynced: boolean, note?: string) => ({ taskId: id, archived, nativeSynced, ...(note ? { note } : {}) });
    if (!task.sessionId) return done(false, '任务没有建立会话，只在「让我看看」里归档');
    if (!isHarnessEnabled(task.harness, ctx.config.get().enabledHarnesses)) {
      return done(false, `${task.harness} 当前未启用或已移除，跳过原生归档，只在「让我看看」里${archived ? '归档' : '取消归档'}`);
    }
    const adapter = ctx.getAdapter(task.harness);
    if (!adapter.archiveSession) return done(false, `${task.harness} CLI 没有原生归档，只在「让我看看」里折叠`);

    const op = (async () => {
      await ctx.closingProcs.get(id);
      const r = await settleNative(adapter.archiveSession!({ ...this.sessionRef(task), archived }));
      if (r.ok) {
        await ctx.withTaskLock(id, async () => {
          const t = ctx.loadTask(id);
          if (archived) t.nativeArchived = true;
          else delete t.nativeArchived;
          await ctx.save(t);
        });
      }
      return r;
    })();
    ctx.nativeOps.set(id, op);
    try {
      const r = await op;
      if (r.ok) return done(true);
      ctx.log(`任务 #${id} 原生${archived ? '归档' : '取消归档'}失败：${r.note ?? '未知原因'}`);
      return done(false, `${r.note ?? '原生归档失败'}（「让我看看」里的状态已更新）`);
    } finally {
      if (ctx.nativeOps.get(id) === op) ctx.nativeOps.delete(id);
    }
  }

  /**
   * 永久删除：先停掉后台进程并等它退出，再用 CLI 的原生删除（没有就如实说明），最后从登记表移除。
   * 原生终端还开着时拒绝。
   */
  async deleteTask(rawTaskId: string): Promise<{ taskId: string; deleted: true; nativeDeleted: boolean; note?: string }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const task = await ctx.withTaskLock(id, async () => {
      const t = ctx.loadTask(id);
      const rt = ctx.runtime(id);
      if (t.state === 'handing_off' || t.state === 'takeover' || rt.attachConnId !== null) {
        throw new TaskError('invalid_state', `任务 #${id} 的原生终端正开着，请先退出终端再删除`);
      }
      ctx.deleting.add(id); // 此后一切操作按“不存在”处理
      clearTimeout(rt.attachWaitTimer);
      clearTimeout(rt.handoffInterruptTimer);
      ctx.retireHandle(id, rt, true);
      rt.turn = null;
      return t;
    });
    try {
      await ctx.nativeOps.get(id)?.catch(() => undefined);
      await ctx.closingProcs.get(id);
      let native: NativeSessionResult = { ok: false, note: '任务没有建立会话，没有原生会话可删' };
      if (task.sessionId) {
        if (!isHarnessEnabled(task.harness, ctx.config.get().enabledHarnesses)) {
          native = { ok: false, note: `${task.harness} 当前未启用或已移除，跳过原生删除，已从「让我看看」移除` };
        } else {
          const adapter = ctx.getAdapter(task.harness);
          if (adapter.deleteSession) {
            native = await settleNative(adapter.deleteSession(this.sessionRef(task)));
            if (!native.ok) native.note = `${native.note ?? '原生删除失败'}（会话号 ${task.sessionId}，可稍后手动删除）；已从「让我看看」移除`;
          } else {
            const label = task.harness === 'claude' ? 'Claude' : task.harness;
            native = { ok: false, note: `${label} CLI 不支持单会话删除，已从「让我看看」移除` };
          }
        }
      }
      await ctx.withTaskLock(id, async () => {
        await ctx.registry.removeTask(id);
        ctx.runtimes.delete(id);
        ctx.tracker.forgetTask(task.cwd, id);
        ctx.uiBroadcast({ kind: 'task_deleted', taskId: id });
      });
      return { taskId: id, deleted: true, nativeDeleted: native.ok, ...(native.note ? { note: native.note } : {}) };
    } finally {
      ctx.deleting.delete(id);
    }
  }

  private sessionRef(task: TaskRecord): SessionRef {
    const profileDir = this.ctx.profileDir(task);
    return { cwd: task.cwd, sessionId: task.sessionId!, ...(profileDir ? { profileDir } : {}) };
  }

  /** 续聊 / 接手前是否要先取消原生归档（或等进行中的原生操作落定）。 */
  needsUnarchive(taskId: string): boolean {
    return this.ctx.nativeOps.has(taskId) || this.ctx.registry.getTask(taskId)?.nativeArchived === true;
  }

  /** 锁外调用：等进行中的原生操作落定，再按需取消原生归档；失败只记日志、照常继续。 */
  async ensureNativeUnarchived(taskId: string): Promise<void> {
    const ctx = this.ctx;
    await ctx.nativeOps.get(taskId)?.catch(() => undefined);
    const task = ctx.registry.getTask(taskId);
    if (!task?.nativeArchived || !task.sessionId) return;
    if (!isHarnessEnabled(task.harness, ctx.config.get().enabledHarnesses)) return;
    const adapter = ctx.getAdapter(task.harness);
    if (!adapter.archiveSession) return;
    const r = await settleNative(adapter.archiveSession({ ...this.sessionRef(task), archived: false }));
    if (!r.ok) {
      ctx.log(`任务 #${taskId} 续聊前取消原生归档失败（仍尝试继续）：${r.note ?? ''}`);
      return;
    }
    await ctx.withTaskLock(taskId, async () => {
      const t = ctx.loadTask(taskId);
      delete t.nativeArchived;
      await ctx.save(t);
    });
  }

  // ───────────────────────────── 空闲回收与换模型 ─────────────────────────────

  /**
   * 关掉空闲任务挂着的后台进程（会话号、状态、时间线原样保留），返回时进程已退出，
   * 用户可以放心在外部 CLI 里打开同一个会话。运行中的任务不动。
   */
  async recycleIdleProcess(rawTaskId: string): Promise<{ taskId: string; recycled: boolean; running: boolean }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const result = await ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      if (BUSY.has(task.state)) return { taskId: id, recycled: false, running: true };
      const rt = ctx.runtime(id);
      const recycled = rt.handle !== null;
      if (recycled) ctx.retireHandle(id, rt, false);
      return { taskId: id, recycled, running: false };
    });
    if (!result.running) await ctx.closingProcs.get(id);
    return result;
  }

  async modelOptions(rawTaskId: string): Promise<ModelOptions> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    const task = ctx.loadTask(id);
    assertHarnessEnabled(task.harness, ctx.config.get().enabledHarnesses);
    const models = await this.listModels(task);
    return {
      harness: task.harness,
      current: currentModel(ctx.loadTask(id), models),
      canSwitch: !NO_MODEL_SWITCH.has(ctx.loadTask(id).state),
      supportsFast: task.harness === 'codex',
      models,
    };
  }

  /**
   * 空闲时换模型 / 思考强度 / fast。回收现有后台进程，下一回合按新参数 resume 原会话。
   * 换了模型而原档位不被支持时，落到新模型的最高档。
   */
  async setModel(
    rawTaskId: string,
    input: { model?: string; effort?: string; fast?: boolean },
  ): Promise<{ taskId: string; current: CurrentModel; recycled: boolean }> {
    const ctx = this.ctx;
    const id = parseTaskId(rawTaskId);
    if (input.model === undefined && input.effort === undefined && input.fast === undefined) {
      throw new TaskError('invalid_input', 'model / effort / fast 至少给一个');
    }
    const before = ctx.loadTask(id);
    assertHarnessEnabled(before.harness, ctx.config.get().enabledHarnesses);
    const models = await this.listModels(before);
    return ctx.withTaskLock(id, async () => {
      const task = ctx.loadTask(id);
      assertHarnessEnabled(task.harness, ctx.config.get().enabledHarnesses);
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

      const rt = ctx.runtime(id);
      const recycled = rt.handle !== null;
      if (recycled) ctx.retireHandle(id, rt, false);
      await ctx.save(task);
      return { taskId: id, current: currentModel(task, models), recycled };
    });
  }

  /**
   * 汇总各已启用 Harness 当前可用模型（毫秒级，只走快速本地读取与缓存，绝不阻塞在联网发现上）。
   * 供 Daemon `GET /api/models`、MCP 动态拼接 `spawn` 描述与面板换模型共用。
   */
  async modelCatalog(): Promise<ModelCatalogSnapshot> {
    const enabled = this.ctx.config.get().enabledHarnesses;
    const entries = await Promise.all(enabled.map(async (h) => [h, await this.listModelsForHarness(h)] as const));
    return Object.fromEntries(entries) as ModelCatalogSnapshot;
  }

  /**
   * 后台刷新本地模型缓存（`models-cache.json`）：仅遍历当前已启用的 Harness；
   * 快速适配器直接同步，慢适配器（如 `agy models`）仅在缺失或过期时异步拉取。绝不向外抛错。
   */
  async refreshModelCatalog(opts: { force?: boolean; ttlMs?: number } = {}): Promise<void> {
    const ttlMs = opts.ttlMs ?? DEFAULT_MODEL_CACHE_TTL_MS;
    const cache = await this.loadModelCache();
    const enabled = this.ctx.config.get().enabledHarnesses;
    await Promise.all(
      enabled.map(async (h) => {
        const adapter = this.ctx.getAdapter(h);
        const fast = await adapter.listModels?.({}).catch(() => []);
        if (fast && fast.length > 0) await this.rememberCachedModels(h, fast, true);
        if (!adapter.fetchModels) return;
        const prev = cache.harnesses[h];
        const fresh = !opts.force && prev !== undefined && prev.models.length > 0 && this.ctx.now() - Date.parse(prev.updatedAt) < ttlMs;
        if (fresh) return;
        const fetched = await this.runFetchModels(h, adapter.fetchModels.bind(adapter));
        if (fetched.length > 0) await this.rememberCachedModels(h, fetched, false);
      }),
    );
  }

  /** 会话握手拿到实时模型列表后顺手持久化进缓存，重启不丢。 */
  async syncDiscoveredModels(harness: HarnessType): Promise<void> {
    if (!isHarnessId(harness)) return;
    const live = await this.ctx
      .getAdapter(harness)
      .listModels?.({})
      .catch(() => []);
    if (live && live.length > 0) await this.rememberCachedModels(harness, live, true);
  }

  private async listModels(task: TaskRecord): Promise<ModelOption[]> {
    return this.listModelsForHarness(task.harness, this.ctx.profileDir(task));
  }

  private async listModelsForHarness(harness: HarnessType, profileDir?: string): Promise<ModelOption[]> {
    const live = await this.ctx
      .getAdapter(harness)
      .listModels?.(profileDir ? { profileDir } : {})
      .catch(() => []);
    if (live && live.length > 0) {
      if (!profileDir) void this.rememberCachedModels(harness, live, true);
      return cloneModels(live);
    }
    if (!profileDir) {
      const cached = (await this.loadModelCache()).harnesses[harness]?.models;
      if (cached && cached.length > 0) return cloneModels(cached);
    }
    return cloneModels(BUILTIN_MODELS[harness]);
  }

  private loadModelCache(): Promise<ModelCacheFile> {
    if (this.modelCache) return Promise.resolve(this.modelCache);
    if (!this.ctx.modelsCachePath) {
      this.modelCache = emptyModelCache();
      return Promise.resolve(this.modelCache);
    }
    this.modelCacheLoading ??= readModelCache(this.ctx.modelsCachePath).then((loaded) => {
      this.modelCache = loaded;
      return loaded;
    });
    return this.modelCacheLoading;
  }

  private runFetchModels(harness: HarnessType, fetcher: (opts: { profileDir?: string }) => Promise<ModelOption[]>): Promise<ModelOption[]> {
    const running = this.inflightFetch.get(harness);
    if (running) return running;
    const p = fetcher({})
      .catch((err: Error) => {
        this.ctx.log(`后台刷新 ${harness} 模型清单失败（继续沿用缓存/内建）：${err.message}`);
        return [] as ModelOption[];
      })
      .finally(() => {
        if (this.inflightFetch.get(harness) === p) this.inflightFetch.delete(harness);
      });
    this.inflightFetch.set(harness, p);
    return p;
  }

  private async rememberCachedModels(harness: HarnessType, models: readonly ModelOption[], onlyIfChanged: boolean): Promise<void> {
    if (models.length === 0) return;
    const cache = await this.loadModelCache();
    const prev = cache.harnesses[harness];
    const unchanged = prev !== undefined && JSON.stringify(prev.models) === JSON.stringify(models);
    if (onlyIfChanged && unchanged) return;
    cache.harnesses[harness] = { models: cloneModels(models), updatedAt: this.ctx.iso() };
    if (!this.ctx.modelsCachePath) return;
    await writeModelCache(cache, this.ctx.modelsCachePath).catch((err: Error) =>
      this.ctx.log(`写入模型缓存失败（忽略）：${err.message}`),
    );
  }
}

function cloneModels(models: readonly ModelOption[]): ModelOption[] {
  return models.map((m) => ({ ...m, efforts: [...m.efforts] }));
}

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

/** 原生会话操作绝不往外抛。 */
function settleNative(op: Promise<NativeSessionResult>): Promise<NativeSessionResult> {
  return op.catch((e: Error) => ({ ok: false, note: e.message }));
}
