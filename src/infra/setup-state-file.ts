// Layer 1：图形接入向导完成状态文件（setup-state.json）的纯只读读取与串行原子写入。
// 允许导入：node:fs/promises、../shared/paths.js、./atomic-fs.js。

import fs from 'node:fs/promises';
import { resolveDataDir, resolveDataFiles } from '../shared/paths.js';
import { enqueueFileOp, fileQueueKey, writeFileAtomicUnqueued } from './atomic-fs.js';

export interface SetupStateData {
  schema: 1;
  wizardCompletedAt: string | null;
  manualHosts: boolean;
  migratedFrom?: 'legacy';
}

function defaultSetupState(): SetupStateData {
  return {
    schema: 1,
    wizardCompletedAt: null,
    manualHosts: false,
  };
}

async function readSetupStateFromFile(filePath: string): Promise<SetupStateData> {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    const raw = JSON.parse(clean) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return defaultSetupState();
    }
    const obj = raw as Record<string, unknown>;
    const wizardCompletedAt =
      typeof obj.wizardCompletedAt === 'string' && obj.wizardCompletedAt.trim() !== ''
        ? obj.wizardCompletedAt
        : null;
    const manualHosts = typeof obj.manualHosts === 'boolean' ? obj.manualHosts : false;
    const state: SetupStateData = {
      schema: 1,
      wizardCompletedAt,
      manualHosts,
    };
    if (obj.migratedFrom === 'legacy') {
      state.migratedFrom = 'legacy';
    }
    return state;
  } catch {
    return defaultSetupState();
  }
}

/** 纯只读读取 setup-state.json；文件不存在或损坏时静默回落默认未完成态，零写盘。 */
export async function readSetupState(dataDir: string = resolveDataDir()): Promise<SetupStateData> {
  return readSetupStateFromFile(resolveDataFiles(dataDir).setupState);
}

/** 串行合并并原子写入 setup-state.json。 */
export async function writeSetupState(
  dataDir: string,
  patch: Partial<Omit<SetupStateData, 'schema'>>,
): Promise<SetupStateData> {
  const file = resolveDataFiles(dataDir).setupState;
  return enqueueFileOp(fileQueueKey(file), async () => {
    const current = await readSetupStateFromFile(file);
    const wizardCompletedAt =
      patch.wizardCompletedAt !== undefined ? patch.wizardCompletedAt : current.wizardCompletedAt;
    const manualHosts = patch.manualHosts !== undefined ? patch.manualHosts : current.manualHosts;
    const migratedFrom =
      'migratedFrom' in patch ? patch.migratedFrom : current.migratedFrom;

    const next: SetupStateData = {
      schema: 1,
      wizardCompletedAt,
      manualHosts,
      ...(migratedFrom === 'legacy' ? { migratedFrom: 'legacy' as const } : {}),
    };
    await writeFileAtomicUnqueued(file, JSON.stringify(next, null, 2) + '\n');
    return next;
  });
}
