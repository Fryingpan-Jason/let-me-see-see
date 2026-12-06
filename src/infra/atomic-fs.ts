// 蓝图 #4 · Layer 1：原子写盘与按逻辑键串行的写队列。
// 允许导入：node:fs/promises、node:path、node:crypto。
//
// 硬规则：enqueueFileOp(queueKey, op) 的 op 内禁止调用同一 queueKey 的公开排队函数（会嵌套自锁、永久挂起）。
// 跨文件事务（如 EventStore 同时写 events-meta.json 与 events.jsonl）统一用同一逻辑键（"events"），
// 回调内只调用 *Unqueued 函数。

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** 每个键只存队尾 Promise；队尾永不 reject，保证前一个 op 失败不会卡住后续 op。 */
const fileQueues = new Map<string, Promise<unknown>>();

export function enqueueFileOp<T>(queueKey: string, op: () => Promise<T>): Promise<T> {
  const prev = fileQueues.get(queueKey) ?? Promise.resolve();
  const run = prev.then(() => op());
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  fileQueues.set(queueKey, tail);
  void tail.then(() => {
    if (fileQueues.get(queueKey) === tail) fileQueues.delete(queueKey);
  });
  return run;
}

/** 文件路径 → 队列键：绝对化；Windows 下不分大小写，统一小写，防同一文件出现两个队列。 */
export function fileQueueKey(filePath: string): string {
  const abs = path.resolve(filePath);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_MAX_RETRIES = 5;

/** 不排队：mkdir → 写同目录临时文件 → fsync → close → rename（Windows 杀软/索引占用时重试 5 次）。 */
export async function writeFileAtomicUnqueued(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fh = await fs.open(tmp, 'wx');
  try {
    await fh.writeFile(content, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await renameWithRetry(tmp, filePath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= RENAME_MAX_RETRIES || code === undefined || !RENAME_RETRY_CODES.has(code)) throw err;
      await new Promise((r) => setTimeout(r, 10 * 2 ** attempt));
    }
  }
}

/** 不排队：追加一行（自动补 "\n"）并 fsync。行内含换行会破坏 JSONL，直接拒绝。 */
export async function appendLineUnqueued(filePath: string, line: string): Promise<void> {
  if (/[\r\n]/.test(line)) throw new Error('appendLineUnqueued: 行内不得含换行符');
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const fh = await fs.open(filePath, 'a');
  try {
    await fh.write(line + '\n', null, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** 公开排队：单文件原子替换。 */
export function writeFileAtomic(filePath: string, content: string): Promise<void> {
  return enqueueFileOp(fileQueueKey(filePath), () => writeFileAtomicUnqueued(filePath, content));
}

/** 公开排队：追加一行 JSON。 */
export function appendJsonLineSerialized(filePath: string, obj: unknown): Promise<void> {
  return enqueueFileOp(fileQueueKey(filePath), () => appendLineUnqueued(filePath, JSON.stringify(obj)));
}

/** 公开排队：删除文件（不存在不报错）。蓝图未列，为 runtime-file.clearRuntimeInfo 补充，评审包已注明。 */
export function removeFile(filePath: string): Promise<void> {
  return enqueueFileOp(fileQueueKey(filePath), () => fs.rm(filePath, { force: true }));
}

/** 读整个文本文件（UTF-8，去 BOM）；不存在返回 null。蓝图未列，为 EventStore 读 events.jsonl 补充，评审包已注明。 */
export async function readTextOrNull(filePath: string): Promise<string | null> {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * 读 JSON：文件不存在返回 fallback；内容损坏抛错（不静默回落，防下次写盘把坏文件里的数据覆盖掉）。
 * 不排队：写入走临时文件 + rename，读到的必是完整旧版或完整新版。
 */
export async function readJsonOrDefault<T>(filePath: string, fallback: T): Promise<T> {
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw err;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new Error(`JSON 文件已损坏：${filePath}（${(err as Error).message}）`, { cause: err });
  }
}
