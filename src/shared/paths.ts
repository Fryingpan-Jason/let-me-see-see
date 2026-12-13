// Layer 0：路径规范化、数据目录决策、任务 ID 规范化。
// 允许导入：node:path、node:os。

import path from 'node:path';
import os from 'node:os';

/**
 * 入参校验失败（HTTP 层映射为 400）。
 * 因 paths.ts 的导入白名单不含 types.ts，在此定义。
 */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

/**
 * 把各家 CLI 吐出的路径统一成标准 Windows 路径：
 * 1. 去掉 agy tool_call_update 带的前导 "/"（"/d:/a/b" -> "d:/a/b"）；
 * 2. path.win32.normalize；盘符统一小写；去掉尾部多余分隔符（盘根 "d:\" 保留）。
 */
export function normalizeWinPath(raw: string): string {
  let p = raw.trim();
  if (p === '') return '';
  if (/^[\\/][a-zA-Z]:([\\/]|$)/.test(p)) p = p.slice(1);
  p = path.win32.normalize(p);
  if (/^[a-zA-Z]:/.test(p)) p = p[0]!.toLowerCase() + p.slice(1);
  const root = path.win32.parse(p).root;
  while (p.length > root.length && p.endsWith('\\')) p = p.slice(0, -1);
  return p;
}

export interface DataDirEnv {
  LMSS_DATA_DIR?: string | undefined;
  LOCALAPPDATA?: string | undefined;
  XDG_DATA_HOME?: string | undefined;
}

/**
 * 决定持久数据目录。
 * 三个参数仅为测试注入；生产调用一律 resolveDataDir()，只读 process.env，绝不修改。
 */
export function resolveDataDir(
  env: DataDirEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string {
  const p = platform === 'win32' ? path.win32 : path.posix;

  const override = env.LMSS_DATA_DIR?.trim();
  if (override) {
    if (!p.isAbsolute(override)) {
      throw new ValidationError(`LMSS_DATA_DIR 必须是绝对路径：${override}`);
    }
    const resolved = p.resolve(override);
    assertNotRepoLocalDir(resolved, p, homeDir, platform);
    return resolved;
  }

  if (platform === 'win32') {
    const base = env.LOCALAPPDATA?.trim() || p.join(homeDir, 'AppData', 'Local');
    return p.join(base, 'let-me-see-see');
  }
  if (platform === 'darwin') {
    return p.join(homeDir, 'Library', 'Application Support', 'let-me-see-see');
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  return p.join(xdg && p.isAbsolute(xdg) ? xdg : p.join(homeDir, '.local', 'share'), 'let-me-see-see');
}

/**
 * 禁止 LMSS_DATA_DIR 指向任何仓库 .local 目录（防阶段 5 自举时子代理读到主令牌）。
 * 判据：路径里出现名为 ".local" 的段即拒绝；唯一例外是非 Windows 家目录下的标准 ~/.local（XDG 惯例）。
 */
function assertNotRepoLocalDir(
  resolved: string,
  p: path.PlatformPath,
  homeDir: string,
  platform: NodeJS.Platform,
): void {
  if (platform !== 'win32') {
    const rel = p.relative(p.join(homeDir, '.local'), resolved);
    const underHomeLocal = rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
    if (underHomeLocal) return;
  }
  const segments = resolved.split(/[\\/]+/);
  if (segments.some((s) => s.toLowerCase() === '.local')) {
    throw new ValidationError(`LMSS_DATA_DIR 不得指向仓库 .local 目录：${resolved}`);
  }
}

/** 数据目录内各持久文件的完整路径。Store 层白名单不含 node:path，统一由此给出。 */
export interface DataFiles {
  config: string;
  registry: string;
  events: string;
  eventsMeta: string;
  runtime: string;
  modelsCache: string;
  daemonLog: string;
  setupState: string;
  hostBackupsDir: string;
  updateState: string;
  updatesDir: string;
}

export function resolveDataFiles(dataDir: string): DataFiles {
  return {
    config: path.join(dataDir, 'config.json'),
    registry: path.join(dataDir, 'registry.json'),
    events: path.join(dataDir, 'events.jsonl'),
    eventsMeta: path.join(dataDir, 'events-meta.json'),
    runtime: path.join(dataDir, 'runtime.json'),
    modelsCache: path.join(dataDir, 'models-cache.json'),
    daemonLog: path.join(dataDir, 'daemon.log'),
    setupState: path.join(dataDir, 'setup-state.json'),
    hostBackupsDir: path.join(dataDir, 'backups', 'host-config'),
    updateState: path.join(dataDir, 'update-state.json'),
    updatesDir: path.join(dataDir, 'updates'),
  };
}

/** 任务 ID 最长位数：保证 Number() 精确（< 2^53）。 */
const MAX_TASK_ID_DIGITS = 15;

/** 兼容 "#1" 与 "1"：去掉一个前导 "#" 后必须是无前导零的正整数字符串，否则抛 ValidationError。 */
export function normalizeTaskId(raw: string): string {
  const s = String(raw).trim();
  const body = s.startsWith('#') ? s.slice(1) : s;
  if (!/^[1-9][0-9]*$/.test(body) || body.length > MAX_TASK_ID_DIGITS) {
    throw new ValidationError(`非法任务编号：${JSON.stringify(raw)}（应为 "1" 或 "#1" 这样的正整数）`);
  }
  return body;
}
