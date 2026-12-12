// Layer 1：轻量只读 config.json 读取器（不引入 zod，无写盘能力），供离线 MCP 冷启动读取 enabledHarnesses。
// 允许导入：node:fs/promises、node:path、../shared/paths.js、../shared/harnesses.js。

import fs from 'node:fs/promises';
import { resolveDataDir, resolveDataFiles } from '../shared/paths.js';
import { HARNESS_IDS, isHarnessId, type HarnessId } from '../shared/harnesses.js';

/**
 * 读取 config.json 的 enabledHarnesses 开关。
 * 文件不存在、JSON 损坏或缺少数组型 enabledHarnesses 字段时，回落为全开内建列表并标 explicit=false。
 */
export async function readEnabledHarnesses(
  dataDir: string = resolveDataDir(),
): Promise<{ enabled: HarnessId[]; explicit: boolean }> {
  const file = resolveDataFiles(dataDir).config;
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      const list = (raw as Record<string, unknown>).enabledHarnesses;
      if (Array.isArray(list)) {
        return { enabled: [...new Set(list.filter(isHarnessId))], explicit: true };
      }
    }
  } catch {
    /* 文件不存在或损坏：回落为全部内建 Harness */
  }
  return { enabled: [...HARNESS_IDS], explicit: false };
}
