// Layer 1：现读注册表 PATH 环境构造、官方 CLI 短命令执行器与运行中主控进程枚举（剔除自家托管子代理树）。
// 允许导入：node:child_process、node:path、./win-process.js、../shared/harnesses.js。

import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { HOST_IDS, type HostId } from '../shared/harnesses.js';

export type RegQuerySync = (args: string[]) => string;

const REG_MACHINE_ENV = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
const REG_USER_ENV = 'HKCU\\Environment';

const defaultRegQuery: RegQuerySync = (args) => {
  const regExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
  return execFileSync(regExe, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
};

function queryRegPathValue(key: string, regQuery: RegQuerySync): string | null {
  try {
    const out = regQuery(['query', key, '/v', 'Path']);
    const m = /^\s*path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(out);
    return m?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

function expandPercentVars(raw: string, env: NodeJS.ProcessEnv): string {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') lower.set(k.toLowerCase(), v);
  }
  return raw.replace(/%([^%]+)%/g, (full, name: string) => {
    const found = lower.get(name.toLowerCase());
    return found !== undefined ? found : full;
  });
}

function splitPathEntries(raw: string): string[] {
  return raw
    .split(';')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d !== '');
}

function normalizePathDedupeKey(dir: string): string {
  const norm = path.win32.normalize(dir);
  const root = path.win32.parse(norm).root;
  const trimmed = norm.length > root.length ? norm.replace(/\\+$/, '') : norm;
  return trimmed.toLowerCase();
}

/**
 * 读取系统与当前用户注册表的最新 Path，展开 %VAR% 并与 baseEnv.PATH 去重合并，返回全新环境副本。
 * 绝不修改全局环境对象；reg.exe 失败时静默退回 baseEnv 副本。
 */
export function readFreshLookupEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  regQuery: RegQuerySync = defaultRegQuery,
): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = {};
  let existingPath = '';
  for (const [k, v] of Object.entries(baseEnv)) {
    if (k.toLowerCase() === 'path') {
      if (typeof v === 'string' && existingPath === '') existingPath = v;
      continue;
    }
    copy[k] = v;
  }
  if (!existingPath) {
    existingPath = baseEnv.PATH ?? baseEnv.Path ?? '';
  }

  const machineRaw = queryRegPathValue(REG_MACHINE_ENV, regQuery);
  const userRaw = queryRegPathValue(REG_USER_ENV, regQuery);
  if (machineRaw === null && userRaw === null) {
    copy.PATH = existingPath;
    return copy;
  }

  const candidates: string[] = [];
  if (machineRaw) candidates.push(...splitPathEntries(expandPercentVars(machineRaw, baseEnv)));
  if (userRaw) candidates.push(...splitPathEntries(expandPercentVars(userRaw, baseEnv)));
  if (existingPath) candidates.push(...splitPathEntries(existingPath));

  const seen = new Set<string>();
  const merged: string[] = [];
  for (const dir of candidates) {
    const key = normalizePathDedupeKey(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(dir);
  }
  copy.PATH = merged.join(';');
  return copy;
}

export interface OfficialCliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type OfficialCliRunner = (
  exe: string,
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<OfficialCliResult>;

/**
 * 调用官方 CLI 短命令（如 claude mcp add/remove、agy mcp add/remove）。
 * 构造剥离 LMSS_CHILD / AGENTHUB_CHILD 的干净环境副本，默认 30 秒超时强杀。
 */
export const runOfficialCli: OfficialCliRunner = (
  exe: string,
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<OfficialCliResult> => {
  const sourceEnv = opts?.env ?? process.env;
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    const upper = k.toUpperCase();
    if (upper === 'LMSS_CHILD' || upper === 'AGENTHUB_CHILD') continue;
    if (v !== undefined) cleanEnv[k] = v;
  }
  const timeoutMs = opts?.timeoutMs ?? 30_000;

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';

    const finish = (res: OfficialCliResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    let child;
    try {
      child = spawn(exe, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: cleanEnv,
      });
    } catch (err) {
      clearTimeout(undefined);
      resolve({ code: -1, stdout: '', stderr: (err as Error).message });
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 进程已退出则忽略 */
      }
      finish({
        code: 124,
        stdout,
        stderr: stderr ? `${stderr}\n进程执行超时（${timeoutMs}ms）` : `进程执行超时（${timeoutMs}ms）`,
      });
    }, timeoutMs);

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', (err) => {
      finish({ code: -1, stdout, stderr: err.message });
    });
    child.once('close', (code) => {
      finish({ code: code ?? 1, stdout, stderr });
    });
  });
};

/** 各家主控对应的可执行映像名（小写），按 HostId 编译期穷举。 */
const HOST_PROCESS_IMAGES: Readonly<Record<HostId, readonly string[]>> = {
  claude: ['claude.exe'],
  codex: ['codex.exe'],
  antigravity: ['antigravity.exe', 'agy.exe', 'antigravity-cli.exe'],
};

const IMAGE_TO_HOST: ReadonlyMap<string, HostId> = (() => {
  const map = new Map<string, HostId>();
  for (const hostId of HOST_IDS) {
    for (const img of HOST_PROCESS_IMAGES[hostId]) {
      map.set(img.toLowerCase(), hostId);
    }
  }
  return map;
})();

export type ProcessListRunner = (
  exe: string,
  args: string[],
) => Promise<{ code: number; stdout: string; stderr?: string }>;

/**
 * 调用 job-guard.exe --list-processes 解析 <pid>\t<ppid>\t<image>。
 * 若提供 daemonPid，递归剔除 daemonPid 及其全部后代进程，绝不将自家托管子代理误判为用户打开的主控。
 */
export async function listRunningHostProcesses(
  jobGuardExe: string,
  daemonPid?: number,
  runner: ProcessListRunner = (exe, args) => runOfficialCli(exe, args, { timeoutMs: 5000 }),
): Promise<HostId[]> {
  let res: { code: number; stdout: string; stderr?: string };
  try {
    res = await runner(jobGuardExe, ['--list-processes']);
  } catch {
    return [];
  }
  if (res.code !== 0 || !res.stdout) return [];

  interface ProcRow {
    pid: number;
    ppid: number;
    imageLower: string;
  }
  const rows: ProcRow[] = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const parts = rawLine.split('\t');
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const rawImg = parts[2]?.trim() ?? '';
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0 || !rawImg) continue;
    rows.push({
      pid,
      ppid,
      imageLower: path.win32.basename(rawImg).toLowerCase(),
    });
  }

  const excludedPids = new Set<number>();
  if (daemonPid !== undefined && Number.isInteger(daemonPid) && daemonPid > 0) {
    const childrenByParent = new Map<number, number[]>();
    for (const r of rows) {
      let arr = childrenByParent.get(r.ppid);
      if (!arr) {
        arr = [];
        childrenByParent.set(r.ppid, arr);
      }
      arr.push(r.pid);
    }
    const queue: number[] = [daemonPid];
    excludedPids.add(daemonPid);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const children = childrenByParent.get(cur);
      if (!children) continue;
      for (const childPid of children) {
        if (!excludedPids.has(childPid)) {
          excludedPids.add(childPid);
          queue.push(childPid);
        }
      }
    }
  }

  const foundHosts = new Set<HostId>();
  for (const r of rows) {
    if (excludedPids.has(r.pid)) continue;
    const matched = IMAGE_TO_HOST.get(r.imageLower);
    if (matched) foundHosts.add(matched);
  }
  return HOST_IDS.filter((id) => foundHosts.has(id));
}
