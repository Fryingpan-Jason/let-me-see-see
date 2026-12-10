// 蓝图 #12 · Layer 2：给所有事件编全局递增号，先确保落盘再叫醒等结果的主控；按全局规则裁剪旧事件。
// 允许导入：../shared/types.js、../infra/atomic-fs.js。
//
// 持久化（design §3.2 / §4.3）：
// - events.jsonl：每行一条 HubEvent；正常追加只写这一个文件。
// - events-meta.json：{ highWaterSeq, minRetainedSeq }；只在裁剪时写，且【先写 meta、再原子重写 jsonl】。
// - 两个文件的全部写操作都在同一逻辑队列 "events" 里，回调内只调 *Unqueued 函数（零嵌套自锁）。

import type { HubEvent } from '../shared/types.js';
import {
  appendLineUnqueued,
  enqueueFileOp,
  readJsonOrDefault,
  readTextOrNull,
  writeFileAtomicUnqueued,
} from '../infra/atomic-fs.js';

const EVENTS_QUEUE_KEY = 'events'; // 单一逻辑队列键，覆盖 events.jsonl 与 events-meta.json

/** 单次 query / wait 最多返回的事件条数；更多时 hasMore=true，lastSeq 停在最后一条已返回的事件。 */
export const DEFAULT_QUERY_LIMIT = 100;

const DAY_MS = 24 * 60 * 60 * 1000;

export type HubEventInput = Omit<HubEvent, 'seq' | 'timestamp'>;

export interface EventRetention {
  maxTotal: number;
  days: number;
}

export interface EventStoreOptions {
  eventsPath: string;
  metaPath: string;
  /** 每次裁剪时现取，网页改了保留策略立即生效。 */
  retention: () => EventRetention;
  /** 仅测试注入时钟。 */
  now?: () => number;
}

export interface EventFilter {
  ownerToken?: string;
  taskIds?: string[];
  afterSeq: number;
  limit?: number;
  /** 滤掉某类参与者的事件（主控的 wait 用它滤掉面板里的人类私聊过程）。 */
  excludeActor?: 'human';
}

export type QueryResult =
  | { status: 'ok'; events: HubEvent[]; lastSeq: number; hasMore: boolean }
  | { status: 'cursor_expired'; latestSeq: number };

export type WaitResult = QueryResult & { timedOut?: boolean };

interface EventsMeta {
  highWaterSeq: number;
  minRetainedSeq: number;
}

export class EventStore {
  private globalSeq = 0;
  private minRetainedSeq = 1;
  private events: HubEvent[] = [];
  private waiters = new Set<() => void>();
  private readonly now: () => number;

  constructor(private readonly opts: EventStoreOptions) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * 读 meta + jsonl，恢复游标：
   *   globalSeq      = max(文件中最大 seq, meta.highWaterSeq)          —— 崩溃不重号
   *   minRetainedSeq = max(meta.minRetainedSeq, 文件首条 seq ?? globalSeq + 1)
   * 跳过末尾残缺半行与 seq 不递增的坏行；若有被跳过或已低于 minRetainedSeq 的行，立刻原样重写一份干净的 jsonl，
   * 否则下一次追加会接在残缺半行后面，把新事件也弄坏。
   */
  public async load(): Promise<void> {
    await enqueueFileOp(EVENTS_QUEUE_KEY, async () => {
      const meta = sanitizeMeta(await readJsonOrDefault<unknown>(this.opts.metaPath, null));
      const text = (await readTextOrNull(this.opts.eventsPath)) ?? '';
      const lines = text.split('\n');
      const parsed: HubEvent[] = [];
      let dirty = text !== '' && !text.endsWith('\n');
      for (const line of lines) {
        if (line.trim() === '') continue;
        const ev = parseEventLine(line);
        if (ev === null || (parsed.length > 0 && ev.seq <= parsed.at(-1)!.seq)) {
          dirty = true;
          continue;
        }
        parsed.push(ev);
      }

      const maxSeqInFile = parsed.at(-1)?.seq ?? 0;
      this.globalSeq = Math.max(maxSeqInFile, meta.highWaterSeq);
      this.minRetainedSeq = Math.max(meta.minRetainedSeq, parsed[0]?.seq ?? this.globalSeq + 1);
      this.events = parsed.filter((e) => e.seq >= this.minRetainedSeq);
      if (this.events.length !== parsed.length) dirty = true;

      if (dirty) await writeFileAtomicUnqueued(this.opts.eventsPath, toJsonl(this.events));
    });
  }

  public getLatestSeq(): number {
    return this.globalSeq;
  }

  public getMinRetainedSeq(): number {
    return this.minRetainedSeq;
  }

  /** 编号 → 追加落盘 →（必要时裁剪：先 meta 后 jsonl）→ 更新内存 → 唤醒全部 waiter。 */
  public append(input: HubEventInput): Promise<HubEvent> {
    return enqueueFileOp(EVENTS_QUEUE_KEY, async () => {
      const seq = this.globalSeq + 1;
      const ev: HubEvent = { ...input, seq, timestamp: new Date(this.now()).toISOString() };
      await appendLineUnqueued(this.opts.eventsPath, JSON.stringify(ev));

      const kept = this.computeRetained(ev);
      if (kept !== null) {
        const newMin = kept[0]?.seq ?? seq + 1;
        const meta: EventsMeta = { highWaterSeq: seq, minRetainedSeq: newMin };
        await writeFileAtomicUnqueued(this.opts.metaPath, JSON.stringify(meta) + '\n'); // 先写 meta
        await writeFileAtomicUnqueued(this.opts.eventsPath, toJsonl(kept)); // 再重写 jsonl
        this.events = kept;
        this.minRetainedSeq = newMin;
      } else {
        this.events.push(ev); // 常规路径原地追加，不复制整个数组
      }

      // 落盘全部完成后才更新内存并唤醒
      this.globalSeq = seq;
      for (const wake of [...this.waiters]) wake();
      return ev;
    });
  }

  /**
   * 非阻塞查询 seq > afterSeq 的事件（读取不删除）。
   * 游标过期：调用方要的下一条（afterSeq + 1）已被裁剪，或游标比当前最大号还大（数据目录被清过）。
   */
  public query(params: EventFilter): QueryResult {
    const { afterSeq } = params;
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      throw new RangeError(`after_seq 必须是非负整数：${String(afterSeq)}`);
    }
    if (afterSeq > this.globalSeq || (afterSeq > 0 && afterSeq + 1 < this.minRetainedSeq)) {
      return { status: 'cursor_expired', latestSeq: this.globalSeq };
    }
    const limit = Math.max(1, Math.floor(params.limit ?? DEFAULT_QUERY_LIMIT));
    const taskIds = params.taskIds ? new Set(params.taskIds) : null;
    const matched: HubEvent[] = [];
    let hasMore = false;
    for (let i = firstIndexAfter(this.events, afterSeq); i < this.events.length; i++) {
      const ev = this.events[i]!;
      if (params.ownerToken !== undefined && ev.ownerToken !== params.ownerToken) continue;
      if (taskIds !== null && !taskIds.has(ev.taskId)) continue;
      if (params.excludeActor !== undefined && ev.actor === params.excludeActor) continue;
      if (matched.length === limit) {
        hasMore = true;
        break;
      }
      matched.push(structuredClone(ev));
    }
    // 没截断时游标直接推进到全局最新，跳过与本调用方无关的事件
    const lastSeq = hasMore ? matched.at(-1)!.seq : this.globalSeq;
    return { status: 'ok', events: matched, lastSeq, hasMore };
  }

  /**
   * 长等待：已有匹配事件或游标过期则立即返回；否则挂起，直到出现匹配事件、超时或 signal 取消。
   * 每个 waiter 各自重新查询，多个 waiter 互不吞事件；任何退出路径都会注销自己。
   */
  public waitForEvents(params: EventFilter & { timeoutSec: number; signal?: AbortSignal }): Promise<WaitResult> {
    const first = this.query(params);
    if (first.status === 'cursor_expired' || first.events.length > 0) return Promise.resolve(first);
    if (params.signal?.aborted) return Promise.resolve({ ...first, timedOut: true });
    return new Promise<WaitResult>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const finish = (result: WaitResult): void => {
        this.waiters.delete(onAppend);
        clearTimeout(timer);
        params.signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const timedOutResult = (): WaitResult => ({ ...this.query(params), timedOut: true });
      const onAppend = (): void => {
        const r = this.query(params);
        if (r.status === 'cursor_expired' || r.events.length > 0) finish(r);
      };
      const onAbort = (): void => finish(timedOutResult());
      this.waiters.add(onAppend);
      params.signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish(timedOutResult()), Math.max(0, params.timeoutSec) * 1000);
    });
  }

  /** 测试与诊断用：当前挂起的 waiter 数。 */
  public pendingWaiterCount(): number {
    return this.waiters.size;
  }

  /**
   * 超过上限才裁剪，并留出余量（滞回），避免达到上限后每追加一条就重写整个文件。
   * 判断的是“现有事件 + 新事件 next”；返回 null 表示本次不裁剪（调用方原地追加），否则返回裁剪后的新数组。
   */
  private computeRetained(next: HubEvent): HubEvent[] | null {
    const { maxTotal, days } = this.opts.retention();
    const slack = Math.max(50, Math.floor(maxTotal * 0.1));
    const cutoff = this.now() - days * DAY_MS;
    const oldest = this.events[0] ?? next;
    const tooMany = this.events.length + 1 > maxTotal + slack;
    const tooOld = Date.parse(oldest.timestamp) < cutoff;
    if (!tooMany && !tooOld) return null;
    const fresh = [...this.events, next].filter((e) => Date.parse(e.timestamp) >= cutoff);
    return fresh.slice(Math.max(0, fresh.length - maxTotal));
  }
}

/** events 按 seq 严格递增：二分找第一条 seq > afterSeq 的下标。 */
function firstIndexAfter(events: HubEvent[], afterSeq: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid]!.seq <= afterSeq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function sanitizeMeta(raw: unknown): EventsMeta {
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<EventsMeta>;
  return {
    highWaterSeq: Number.isSafeInteger(o.highWaterSeq) && o.highWaterSeq! > 0 ? o.highWaterSeq! : 0,
    minRetainedSeq: Number.isSafeInteger(o.minRetainedSeq) && o.minRetainedSeq! > 0 ? o.minRetainedSeq! : 1,
  };
}

function parseEventLine(line: string): HubEvent | null {
  try {
    const v = JSON.parse(line) as Partial<HubEvent>;
    if (
      typeof v === 'object' &&
      v !== null &&
      Number.isSafeInteger(v.seq) &&
      v.seq! > 0 &&
      typeof v.taskId === 'string' &&
      typeof v.ownerToken === 'string' &&
      typeof v.type === 'string' &&
      typeof v.timestamp === 'string'
    ) {
      return v as HubEvent;
    }
    return null;
  } catch {
    return null;
  }
}

function toJsonl(events: HubEvent[]): string {
  return events.map((e) => JSON.stringify(e) + '\n').join('');
}
