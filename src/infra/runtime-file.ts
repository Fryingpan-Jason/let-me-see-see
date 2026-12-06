// 蓝图 #5 · Layer 1：只读写 runtime.json（端口、PID、主令牌），让 MCP 与 CLI 不牵扯任务登记表代码。
// 允许导入：node:path、../shared/types.js、../shared/paths.js、./atomic-fs.js。
//
// dataDir 参数仅为测试注入；生产调用一律省略，走 resolveDataDir()。

import path from 'node:path';
import type { RuntimeInfo } from '../shared/types.js';
import { resolveDataDir } from '../shared/paths.js';
import { readJsonOrDefault, removeFile, writeFileAtomic } from './atomic-fs.js';

export const RUNTIME_FILE_NAME = 'runtime.json';

export function runtimeFilePath(dataDir: string = resolveDataDir()): string {
  return path.join(dataDir, RUNTIME_FILE_NAME);
}

/** 不存在或字段不全时返回 null（存活与否不在此判断，统一走 GET /api/health）。 */
export async function readRuntimeInfo(dataDir?: string): Promise<RuntimeInfo | null> {
  let raw: unknown;
  try {
    raw = await readJsonOrDefault<unknown>(runtimeFilePath(dataDir), null);
  } catch {
    return null; // 文件损坏：视同未运行，由 agenthub start 重写
  }
  return isRuntimeInfo(raw) ? raw : null;
}

export async function writeRuntimeInfo(info: RuntimeInfo, dataDir?: string): Promise<void> {
  await writeFileAtomic(runtimeFilePath(dataDir), JSON.stringify(info, null, 2));
}

export async function clearRuntimeInfo(dataDir?: string): Promise<void> {
  await removeFile(runtimeFilePath(dataDir));
}

function isRuntimeInfo(v: unknown): v is RuntimeInfo {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    Number.isInteger(o.pid) &&
    Number.isInteger(o.port) &&
    typeof o.masterToken === 'string' &&
    o.masterToken !== '' &&
    typeof o.startedAt === 'string'
  );
}
