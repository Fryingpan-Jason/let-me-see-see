// Layer 4：盯住每个文件夹里各个子代理改了哪些文件，两家改了同一个就报“可能冲突”。
// 允许导入：../shared/paths.js、../infra/workspace-diff.js。
//
// 两路信号：
// ① 工具上报（Claude Edit/Write 等）——精确归属到任务；
// ② git 工作区差量——补抓工具没报出来的改动（含 shell 直接改写已经脏的文件，靠修改时间与大小识别）。为免误报，差量只在“这一轮期间同目录没有别的任务在跑”时才归给收尾的任务；
//    且以该目录第一次快照为基线，任务开始前就已存在的改动不算任何任务的。
// 只记录本次 Daemon 运行期间的改动（不从历史卡片回灌），避免多天前的旧改动一直报冲突。

import { normalizeWinPath } from '../shared/paths.js';
import { fileStamp, snapshotModifiedFiles } from '../infra/workspace-diff.js';

type Snapshot = (cwd: string) => Promise<string[]>;

export class ConflictTracker {
  /** 规范化 cwd → 任务号 → 该任务改过的规范化文件路径 */
  private readonly touched = new Map<string, Map<string, Set<string>>>();
  /** 规范化 cwd → 上一次 git 快照（文件 → 指纹） */
  private readonly lastSnapshot = new Map<string, Map<string, string>>();
  private readonly scans = new Map<string, Promise<void>>();

  constructor(private readonly snapshot: Snapshot = snapshotModifiedFiles) {}

  /** 同目录按发起顺序采样。上轮的后台扫描不能越过接手时的新基线，吞掉用户这一轮的改动。 */
  private async scan<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.scans.get(key);
    const result = prev ? prev.then(fn) : fn();
    const done = result.then(() => undefined, () => undefined);
    this.scans.set(key, done);
    try {
      return await result;
    } finally {
      if (this.scans.get(key) === done) this.scans.delete(key);
    }
  }

  public recordToolFileTouch(cwd: string, taskId: string, rawPath: string): void {
    const file = normalizeWinPath(rawPath);
    if (file === '') return;
    this.filesOf(normalizeWinPath(cwd), taskId).add(file);
  }

  /** 为目录建立基线快照（任务首次启动时调用；已有基线则不动）。 */
  public async ensureBaseline(cwd: string): Promise<void> {
    const key = normalizeWinPath(cwd);
    await this.scan(key, async () => {
      if (!this.lastSnapshot.has(key)) this.lastSnapshot.set(key, await this.stamped(key));
    });
  }

  /** 把当前工作区记为基线（面板回合开始前）：此刻之前的改动不再算给下一次归属。 */
  public async markBaseline(cwd: string): Promise<void> {
    const key = normalizeWinPath(cwd);
    await this.scan(key, async () => {
      this.lastSnapshot.set(key, await this.stamped(key));
    });
  }

  /**
   * 回合收尾后调用：拿新快照与上次快照比较，新冒出来或指纹变了的改动在“同目录只有 taskId 在跑”时归给它。
   * activeTaskIdsInCwd：这一轮期间同目录仍在运行（working / starting）的其他任务。
   * 返回本次新归属给 taskId 的文件。
   */
  public async refreshWorkspaceDiff(cwd: string, taskId: string, activeTaskIdsInCwd: string[]): Promise<string[]> {
    const key = normalizeWinPath(cwd);
    return this.scan(key, () => this.refreshInOrder(key, taskId, activeTaskIdsInCwd));
  }

  private async refreshInOrder(key: string, taskId: string, activeTaskIdsInCwd: string[]): Promise<string[]> {
    const now = await this.stamped(key);
    const before = this.lastSnapshot.get(key);
    this.lastSnapshot.set(key, now);
    if (!before) return []; // 没有基线：只建立基线，不归属
    const others = activeTaskIdsInCwd.filter((id) => id !== taskId);
    if (others.length > 0) return [];
    const added = [...now].filter(([f, stamp]) => before.get(f) !== stamp).map(([f]) => f);
    const mine = this.filesOf(key, taskId);
    for (const f of added) mine.add(f);
    return added;
  }

  private async stamped(key: string): Promise<Map<string, string>> {
    const files = await this.snapshot(key);
    return new Map(await Promise.all(files.map(async (f) => [f, await fileStamp(f)] as const)));
  }

  /** taskId 在本目录改过、且同目录其他任务也改过的文件（排序后返回）。 */
  public conflictsFor(cwd: string, taskId: string): string[] {
    const byTask = this.touched.get(normalizeWinPath(cwd));
    const mine = byTask?.get(taskId);
    if (!byTask || !mine) return [];
    const out = new Set<string>();
    for (const [other, files] of byTask) {
      if (other === taskId) continue;
      for (const f of files) if (mine.has(f)) out.add(f);
    }
    return [...out].sort();
  }

  /** 同目录里记录过改动的全部任务号（用于回合结束后刷新各自的冲突标记）。 */
  public tasksIn(cwd: string): string[] {
    return [...(this.touched.get(normalizeWinPath(cwd))?.keys() ?? [])];
  }

  public forgetTask(cwd: string, taskId: string): void {
    this.touched.get(normalizeWinPath(cwd))?.delete(taskId);
  }

  public touchedBy(cwd: string, taskId: string): string[] {
    return [...(this.touched.get(normalizeWinPath(cwd))?.get(taskId) ?? [])];
  }

  private filesOf(cwdKey: string, taskId: string): Set<string> {
    let byTask = this.touched.get(cwdKey);
    if (!byTask) this.touched.set(cwdKey, (byTask = new Map()));
    let files = byTask.get(taskId);
    if (!files) byTask.set(taskId, (files = new Set()));
    return files;
  }
}
