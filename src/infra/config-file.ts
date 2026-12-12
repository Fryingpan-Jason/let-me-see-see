// Layer 1：轻量只读 config.json 读取器（不引入 zod，无写盘能力），供离线 MCP 冷启动读取 enabledHarnesses 与 Daemon 预读端口。
// 允许导入：node:fs/promises、../shared/paths.js、../shared/harnesses.js。

import fs from 'node:fs/promises';
import { ValidationError, resolveDataDir, resolveDataFiles } from '../shared/paths.js';
import { HARNESS_IDS, isHarnessId, type HarnessId } from '../shared/harnesses.js';

const DEFAULT_PORT = 43900;

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * 读取 config.json 的 enabledHarnesses 开关。
 * 文件不存在、JSON 损坏或缺少数组型 enabledHarnesses 字段时，回落为全开内建列表并标 explicit=false。
 */
export async function readEnabledHarnesses(
  dataDir: string = resolveDataDir(),
): Promise<{ enabled: HarnessId[]; explicit: boolean }> {
  const file = resolveDataFiles(dataDir).config;
  try {
    const raw = JSON.parse(stripBom(await fs.readFile(file, 'utf8'))) as unknown;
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

/**
 * 纯只读、零写盘预读 Daemon 监听端口：
 * - 若 env.LMSS_PORT 非空，严格校验 1024–65535 整数（非法直接抛错）；
 * - 否则尝试读 config.json 的 port（合法整数即返回；文件不存在、JSON 损坏或 port 非法则回落 43900，交给后续 ConfigStore.load 严格校验）。
 */
export async function readConfiguredPort(
  dataDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const rawEnvPort = env.LMSS_PORT?.trim();
  if (rawEnvPort !== undefined && rawEnvPort !== '') {
    const num = /^\d+$/.test(rawEnvPort) ? Number(rawEnvPort) : Number.NaN;
    if (!Number.isInteger(num) || num < 1024 || num > 65535) {
      throw new ValidationError(`LMSS_PORT 必须是 1024–65535 的整数：${env.LMSS_PORT}`);
    }
    return num;
  }

  const resolvedDir = dataDir ?? resolveDataDir(env);
  const file = resolveDataFiles(resolvedDir).config;
  try {
    const raw = JSON.parse(stripBom(await fs.readFile(file, 'utf8'))) as unknown;
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      const port = (raw as Record<string, unknown>).port;
      if (typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535) {
        return port;
      }
    }
  } catch {
    /* 文件不存在或 JSON 损坏：不写盘，回落默认端口，交由 ConfigStore.load() 报标准 ConfigError */
  }
  return DEFAULT_PORT;
}
