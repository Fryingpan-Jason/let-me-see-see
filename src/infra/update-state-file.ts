// Layer 1：自动更新状态缓存文件（update-state.json）的纯只读读取与串行原子写入。
// 允许导入：node:fs/promises、../shared/paths.js、./atomic-fs.js。

import { resolveDataDir, resolveDataFiles } from '../shared/paths.js';
import { enqueueFileOp, fileQueueKey, readJsonOrDefault, writeFileAtomicUnqueued } from './atomic-fs.js';

const MAX_RELEASE_NOTES_CHARS = 16_000;

export interface CachedReleaseInfo {
  version: string; // 规范化无 'v' 前缀的 SemVer，如 "0.2.0"
  tagName: string; // 如 "v0.2.0"
  notes: string; // Release body（截断上限 16_000 字符）
  publishedAt: string | null;
  htmlUrl: string;
  assetName: string | null; // 如 "lmss-setup-0.2.0-win-x64.exe"
  assetUrl: string | null;
  assetSize: number | null;
  assetSha256: string | null; // 来自 GitHub asset.digest ("sha256:<64hex>")
  sha256AssetUrl: string | null; // 来自同 Release 的 "<assetName>.sha256" 资产下载链接（兜底用）
}

export interface PendingWhatsNew {
  fromVersion: string;
  toVersion: string;
  notes: string;
  publishedAt: string | null;
  preparedAt: string;
}

export interface UpdateStateData {
  schema: 1;
  lastCheckedAt: string | null;
  latestRelease: CachedReleaseInfo | null;
  pendingWhatsNew: PendingWhatsNew | null;
}

function defaultUpdateState(): UpdateStateData {
  return {
    schema: 1,
    lastCheckedAt: null,
    latestRelease: null,
    pendingWhatsNew: null,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asNonEmptyString(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed !== '' ? trimmed : null;
}

function normalizeSha256Field(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = /^(?:sha256:)?([0-9a-f]{64})$/i.exec(v.trim());
  return m ? m[1]!.toLowerCase() : null;
}

function sanitizeCachedRelease(raw: unknown): CachedReleaseInfo | null {
  if (!isPlainObject(raw)) return null;
  const version = asNonEmptyString(raw.version);
  const tagName = asNonEmptyString(raw.tagName);
  const htmlUrl = asNonEmptyString(raw.htmlUrl);
  if (!version || !tagName || !htmlUrl) return null;

  const notes = typeof raw.notes === 'string' ? raw.notes.slice(0, MAX_RELEASE_NOTES_CHARS) : '';
  const publishedAt = asNonEmptyString(raw.publishedAt);
  const assetName = asNonEmptyString(raw.assetName);
  const assetUrl = asNonEmptyString(raw.assetUrl);
  const assetSize =
    typeof raw.assetSize === 'number' && Number.isFinite(raw.assetSize) && raw.assetSize >= 0
      ? Math.trunc(raw.assetSize)
      : null;
  const assetSha256 = normalizeSha256Field(raw.assetSha256);
  const sha256AssetUrl = asNonEmptyString(raw.sha256AssetUrl);

  return {
    version,
    tagName,
    notes,
    publishedAt,
    htmlUrl,
    assetName,
    assetUrl,
    assetSize,
    assetSha256,
    sha256AssetUrl,
  };
}

function sanitizePendingWhatsNew(raw: unknown): PendingWhatsNew | null {
  if (!isPlainObject(raw)) return null;
  const fromVersion = asNonEmptyString(raw.fromVersion);
  const toVersion = asNonEmptyString(raw.toVersion);
  const preparedAt = asNonEmptyString(raw.preparedAt);
  if (!fromVersion || !toVersion || !preparedAt) return null;

  const notes = typeof raw.notes === 'string' ? raw.notes.slice(0, MAX_RELEASE_NOTES_CHARS) : '';
  const publishedAt = asNonEmptyString(raw.publishedAt);

  return {
    fromVersion,
    toVersion,
    notes,
    publishedAt,
    preparedAt,
  };
}

async function readUpdateStateFromFile(filePath: string): Promise<UpdateStateData> {
  try {
    const raw = await readJsonOrDefault<unknown>(filePath, null);
    if (!isPlainObject(raw)) return defaultUpdateState();
    return {
      schema: 1,
      lastCheckedAt: asNonEmptyString(raw.lastCheckedAt),
      latestRelease: sanitizeCachedRelease(raw.latestRelease),
      pendingWhatsNew: sanitizePendingWhatsNew(raw.pendingWhatsNew),
    };
  } catch {
    return defaultUpdateState();
  }
}

/** 纯只读读取 update-state.json；文件不存在或损坏时静默回落默认空对象，零写盘。 */
export async function readUpdateState(dataDir: string = resolveDataDir()): Promise<UpdateStateData> {
  return readUpdateStateFromFile(resolveDataFiles(dataDir).updateState);
}

/** 串行合并并原子写入 update-state.json。 */
export async function writeUpdateState(
  dataDir: string,
  patch: Partial<Omit<UpdateStateData, 'schema'>>,
): Promise<UpdateStateData> {
  const file = resolveDataFiles(dataDir).updateState;
  return enqueueFileOp(fileQueueKey(file), async () => {
    const current = await readUpdateStateFromFile(file);
    const next: UpdateStateData = {
      schema: 1,
      lastCheckedAt: patch.lastCheckedAt !== undefined ? patch.lastCheckedAt : current.lastCheckedAt,
      latestRelease:
        patch.latestRelease !== undefined
          ? patch.latestRelease
            ? {
                ...patch.latestRelease,
                notes: patch.latestRelease.notes.slice(0, MAX_RELEASE_NOTES_CHARS),
                assetSha256: normalizeSha256Field(patch.latestRelease.assetSha256),
              }
            : null
          : current.latestRelease,
      pendingWhatsNew:
        patch.pendingWhatsNew !== undefined
          ? patch.pendingWhatsNew
            ? {
                ...patch.pendingWhatsNew,
                notes: patch.pendingWhatsNew.notes.slice(0, MAX_RELEASE_NOTES_CHARS),
              }
            : null
          : current.pendingWhatsNew,
    };
    await writeFileAtomicUnqueued(file, JSON.stringify(next, null, 2) + '\n');
    return structuredClone(next);
  });
}
