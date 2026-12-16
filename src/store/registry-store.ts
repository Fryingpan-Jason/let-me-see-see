// Layer 2：管理 registry.json（所有任务卡片档案），按最近活动时间倒序分页。
// 允许导入：../shared/types.js、../infra/atomic-fs.js。
//
// 写入策略：内存先更新，再在本文件写队列里落盘“执行时刻的最新快照”，
// 所以并发 upsert 时最后一次落盘必然包含全部改动。调用方（TaskManager）在单任务锁内 await upsertTask。

import type { TaskRecord } from '../shared/types.js';
import { enqueueFileOp, fileQueueKey, readJsonOrDefault, writeFileAtomicUnqueued } from '../infra/atomic-fs.js';

interface RegistryFile {
  version: 1;
  nextTaskNum: number;
  tasks: Record<string, TaskRecord>;
}

export interface ListTasksParams {
  ownerToken?: string;
  /** 额外过滤条件（如按对话分组号）：store 不认识分组号怎么算，由调用方给出判断。 */
  match?: (task: TaskRecord) => boolean;
  excludeArchived?: boolean;
  limit: number;
  before?: string; // 上一页返回的 nextBefore（不透明游标）
}

export interface ListTasksResult {
  tasks: TaskRecord[];
  nextBefore: string | null; // null 表示没有下一页
}

export const MAX_LIST_LIMIT = 200;

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryError';
  }
}

export class RegistryStore {
  private nextTaskNum = 1;
  private tasks = new Map<string, TaskRecord>();
  private loaded = false;
  /** 已排队但尚未开始执行的那次写盘。 */
  private queuedWrite: Promise<void> | null = null;

  constructor(private readonly filePath: string) {}

  /** 读 registry.json；不存在视为空表。nextTaskNum 自愈为不小于“最大编号 + 1”，杜绝重号。 */
  public async load(): Promise<void> {
    const raw = await readJsonOrDefault<unknown>(this.filePath, null);
    this.tasks.clear();
    this.nextTaskNum = 1;
    if (raw !== null) {
      if (typeof raw !== 'object' || Array.isArray(raw)) throw new RegistryError(`registry.json 格式不对：${this.filePath}`);
      const file = raw as Partial<RegistryFile>;
      const tasks = file.tasks ?? {};
      if (typeof tasks !== 'object' || tasks === null) throw new RegistryError('registry.json 的 tasks 不是对象');
      for (const [id, task] of Object.entries(tasks)) {
        if (!isNumericId(id) || task?.id !== id) throw new RegistryError(`registry.json 中任务键与 id 不一致：${id}`);
        if (task.readOnly !== undefined && (typeof task.readOnly !== 'boolean' || (task.readOnly && task.harness === 'agy'))) {
          throw new RegistryError(`registry.json 中任务 #${id} 的 readOnly 设置无效`);
        }
        this.tasks.set(id, task);
        this.nextTaskNum = Math.max(this.nextTaskNum, Number(id) + 1);
      }
      if (Number.isSafeInteger(file.nextTaskNum)) this.nextTaskNum = Math.max(this.nextTaskNum, file.nextTaskNum!);
    }
    this.loaded = true;
  }

  /**
   * 分配下一个纯数字 ID（"1"、"2"……）。只改内存，随后续 upsertTask 一起落盘：
   * 分配后未 upsert 就崩溃的编号从未被任何记录或事件引用过，重启后复用无害。
   */
  public allocateNumericId(): string {
    this.assertLoaded();
    const id = String(this.nextTaskNum);
    this.nextTaskNum += 1;
    return id;
  }

  public getTask(id: string): TaskRecord | undefined {
    this.assertLoaded();
    const t = this.tasks.get(id);
    return t ? structuredClone(t) : undefined;
  }

  /** 按 lastActivityAt 倒序（同一时刻按编号倒序）；ownerToken 过滤；before 为上一页的 nextBefore。 */
  public listTasks(params: ListTasksParams): ListTasksResult {
    this.assertLoaded();
    const limit = Math.min(Math.max(1, Math.floor(params.limit)), MAX_LIST_LIMIT);
    const after = params.before ? decodeCursor(params.before) : null;
    const sorted = [...this.tasks.values()]
      .filter((t) => params.ownerToken === undefined || t.ownerToken === params.ownerToken)
      .filter((t) => params.match === undefined || params.match(t))
      .filter((t) => !params.excludeArchived || t.archived !== true)
      .sort(compareByActivityDesc)
      .filter((t) => after === null || compareByActivityDesc(t, after) > 0);
    const page = sorted.slice(0, limit);
    const last = page.at(-1);
    return {
      tasks: page.map((t) => structuredClone(t)),
      nextBefore: sorted.length > limit && last ? encodeCursor(last) : null,
    };
  }

  /** 全部任务（副本），按 lastActivityAt 倒序；内部遍历用，免去逐页重复排序。 */
  public listAllTasks(): TaskRecord[] {
    this.assertLoaded();
    return [...this.tasks.values()].sort(compareByActivityDesc).map((t) => structuredClone(t));
  }

  /** 只读筛选任务编号（不复制卡片）；谓词不得修改传入的卡片。 */
  public findTaskIds(pred: (task: Readonly<TaskRecord>) => boolean): string[] {
    this.assertLoaded();
    const out: string[] = [];
    for (const t of this.tasks.values()) if (pred(t)) out.push(t.id);
    return out;
  }

  /** 新增或整条替换一张任务卡片，并落盘。 */
  public async upsertTask(task: TaskRecord): Promise<void> {
    this.assertLoaded();
    if (!isNumericId(task.id)) throw new RegistryError(`任务 id 必须是纯数字字符串：${JSON.stringify(task.id)}`);
    this.tasks.set(task.id, structuredClone(task));
    this.nextTaskNum = Math.max(this.nextTaskNum, Number(task.id) + 1);
    await this.persist();
  }

  /** 移除一张卡片并落盘；编号不回收（nextTaskNum 照常持久化）。 */
  public async removeTask(id: string): Promise<void> {
    this.assertLoaded();
    if (!this.tasks.delete(id)) return;
    await this.persist();
  }

  /**
   * 合并写盘：队列里已有一次“还没开始”的写入时直接搭车——它开始时才序列化，必然包含本次改动。
   * 返回的 Promise 在包含本次改动的那次写入完成后才 resolve，持久化语义不变，只是连续保存不再逐次 fsync。
   */
  private persist(): Promise<void> {
    if (this.queuedWrite) return this.queuedWrite;
    const write = enqueueFileOp(fileQueueKey(this.filePath), () => {
      this.queuedWrite = null; // 从这一刻起的改动要排下一次写
      return writeFileAtomicUnqueued(this.filePath, this.serialize());
    });
    this.queuedWrite = write;
    return write;
  }

  private serialize(): string {
    const file: RegistryFile = { version: 1, nextTaskNum: this.nextTaskNum, tasks: Object.fromEntries(this.tasks) };
    return JSON.stringify(file, null, 2) + '\n';
  }

  private assertLoaded(): void {
    if (!this.loaded) throw new RegistryError('RegistryStore 尚未 load()');
  }
}

function isNumericId(id: unknown): id is string {
  return typeof id === 'string' && /^[1-9][0-9]{0,14}$/.test(id);
}

type SortKey = Pick<TaskRecord, 'id' | 'lastActivityAt'>;

/** 负数表示 a 排在 b 前面（更新的在前）。 */
function compareByActivityDesc(a: SortKey, b: SortKey): number {
  if (a.lastActivityAt !== b.lastActivityAt) return a.lastActivityAt > b.lastActivityAt ? -1 : 1;
  return Number(b.id) - Number(a.id);
}

function encodeCursor(t: SortKey): string {
  return `${t.lastActivityAt}~${t.id}`;
}

function decodeCursor(cursor: string): SortKey {
  const i = cursor.lastIndexOf('~');
  const id = cursor.slice(i + 1);
  if (i <= 0 || !isNumericId(id)) throw new RegistryError(`非法分页游标：${cursor}`);
  return { lastActivityAt: cursor.slice(0, i), id };
}
