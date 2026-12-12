// Layer 1：本地模型清单缓存（models-cache.json）的原子读写与格式校验。
// 允许导入：node:path、../shared/types.js、../shared/paths.js、./atomic-fs.js。
//
// - Daemon 后台刷新（codex / agy）与会话发现（dsh configOptions）都落盘到这里；
// - MCP 启动或 Daemon 暂未运行时可直接毫秒级读这份文件，绝不在冷启动路径里起子进程或联网。

import path from 'node:path';
import { HARNESS_TYPES, type CachedHarnessModels, type HarnessType, type ModelCatalogSnapshot, type ModelOption } from '../shared/types.js';
import { resolveDataDir } from '../shared/paths.js';
import { readJsonOrDefault, writeFileAtomic } from './atomic-fs.js';

export const MODEL_CACHE_FILE_NAME = 'models-cache.json';

export interface ModelCacheFile {
  version: 1;
  harnesses: Partial<Record<HarnessType, CachedHarnessModels>>;
}

export function modelCacheFilePath(dataDir: string = resolveDataDir()): string {
  return path.join(dataDir, MODEL_CACHE_FILE_NAME);
}

export function emptyModelCache(): ModelCacheFile {
  return { version: 1, harnesses: {} };
}

/** 读缓存文件；不存在或内容损坏一律返回空缓存（绝不阻塞或抛错）。 */
export async function readModelCache(filePath: string = modelCacheFilePath()): Promise<ModelCacheFile> {
  let raw: unknown;
  try {
    raw = await readJsonOrDefault<unknown>(filePath, null);
  } catch {
    return emptyModelCache();
  }
  return parseModelCache(raw);
}

export async function writeModelCache(cache: ModelCacheFile, filePath: string = modelCacheFilePath()): Promise<void> {
  await writeFileAtomic(filePath, JSON.stringify(cache, null, 2));
}

export function modelCacheToSnapshot(cache: ModelCacheFile): Partial<ModelCatalogSnapshot> {
  const out: Partial<ModelCatalogSnapshot> = {};
  for (const h of HARNESS_TYPES) {
    const entry = cache.harnesses[h];
    if (entry && entry.models.length > 0) out[h] = entry.models.map((m) => ({ ...m, efforts: [...m.efforts] }));
  }
  return out;
}

function parseModelCache(raw: unknown): ModelCacheFile {
  if (typeof raw !== 'object' || raw === null) return emptyModelCache();
  const o = raw as { version?: unknown; harnesses?: unknown };
  if (o.version !== 1 || typeof o.harnesses !== 'object' || o.harnesses === null) return emptyModelCache();
  const src = o.harnesses as Record<string, unknown>;
  const harnesses: Partial<Record<HarnessType, CachedHarnessModels>> = {};
  for (const h of HARNESS_TYPES) {
    const entry = src[h];
    if (typeof entry !== 'object' || entry === null) continue;
    const e = entry as { models?: unknown; updatedAt?: unknown };
    if (!Array.isArray(e.models) || typeof e.updatedAt !== 'string') continue;
    const models = e.models.map(parseModelOption).filter((m): m is ModelOption => m !== null);
    if (models.length > 0) harnesses[h] = { models, updatedAt: e.updatedAt };
  }
  return { version: 1, harnesses };
}

function parseModelOption(raw: unknown): ModelOption | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || o.id === '' || typeof o.label !== 'string' || o.label === '' || !Array.isArray(o.efforts)) return null;
  const efforts = o.efforts.filter((e): e is string => typeof e === 'string' && e !== '');
  return {
    id: o.id,
    label: o.label,
    efforts,
    ...(typeof o.description === 'string' && o.description.trim() ? { description: o.description.trim() } : {}),
    ...(typeof o.priority === 'number' && Number.isFinite(o.priority) ? { priority: o.priority } : {}),
  };
}
