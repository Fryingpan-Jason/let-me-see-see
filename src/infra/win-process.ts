// 蓝图 #8 · Layer 1：在 Windows 上找到三家真正的 .exe（绝不误启 .cmd/.bat/.ps1，也不经 Scoop 转发壳），
// 以及（S5/S6）安全弹出原生终端与打开浏览器。
// 允许导入：node:child_process、node:fs、node:path、../shared/types.js。
//
// S4：resolveRealExe 及其辅助；S5：resolveInstallLayout、spawnDetachedDaemonViaGuard、openUrlInBrowser；
// S6：launchAttachTerminal。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { HarnessType } from '../shared/types.js';

/** 仅读取的环境变量（绝不修改 process.env）。参数化只为测试注入。 */
export interface ExeLookupEnv {
  PATH?: string | undefined;
  Path?: string | undefined;
  USERPROFILE?: string | undefined;
}

export class ExeNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExeNotFoundError';
  }
}

/** Codex 原生程序在 npm 全局包内的相对位置（@openai/codex@0.174.0 实测）。 */
const CODEX_NATIVE_SUBPATH = [
  '@openai',
  'codex-win32-x64',
  'vendor',
  'x86_64-pc-windows-msvc',
  'bin',
  'codex.exe',
];

export function resolveRealExe(harness: HarnessType, env: ExeLookupEnv = process.env): string {
  switch (harness) {
    case 'claude': {
      const onPath = findOnPath(['claude.exe'], env);
      const fallback = env.USERPROFILE ? path.join(env.USERPROFILE, '.local', 'bin', 'claude.exe') : null;
      const exe = onPath ?? (fallback && isFile(fallback) ? fallback : null);
      if (!exe) throw new ExeNotFoundError('找不到 claude.exe（PATH 与 %USERPROFILE%\\.local\\bin 都没有）');
      return unwrapScoopShim(exe);
    }
    case 'agy': {
      const exe = findOnPath(['agy.exe', 'antigravity-cli.exe'], env);
      if (!exe) throw new ExeNotFoundError('PATH 中找不到 agy.exe / antigravity-cli.exe');
      return unwrapScoopShim(exe);
    }
    case 'codex':
      return resolveCodexNativeExe(env);
  }
}

/**
 * Codex 的 PATH 入口是 npm 生成的 codex.cmd / codex.ps1（转调 node codex.js），绝不能直接启动。
 * 从入口所在目录的 node_modules 找原生 codex.exe：先找嵌套安装位置，再找扁平（hoisted）位置。
 */
function resolveCodexNativeExe(env: ExeLookupEnv): string {
  for (const dir of pathDirs(env)) {
    if (!['codex.cmd', 'codex.ps1', 'codex'].some((n) => isFile(path.join(dir, n)))) continue;
    const nm = path.join(dir, 'node_modules');
    const candidates = [
      path.join(nm, '@openai', 'codex', 'node_modules', ...CODEX_NATIVE_SUBPATH),
      path.join(nm, ...CODEX_NATIVE_SUBPATH),
    ];
    const hit = candidates.find(isFile);
    if (hit) return hit;
  }
  throw new ExeNotFoundError('找不到 Codex 原生 codex.exe（PATH 中的 codex 入口旁没有 @openai/codex-win32-x64）');
}

/**
 * Scoop 转发壳：<name>.exe 旁边有同名 <name>.shim，其中一行 `path = "<真实 exe>"`。
 * 是转发壳就返回真实程序路径（且必须是存在的 .exe）；不是就原样返回。
 */
export function unwrapScoopShim(exe: string): string {
  const shimFile = exe.replace(/\.exe$/i, '.shim');
  if (shimFile === exe || !isFile(shimFile)) return exe;
  const text = fs.readFileSync(shimFile, 'utf8');
  const m = /^\s*path\s*=\s*"?([^"\r\n]+?)"?\s*$/im.exec(text);
  const target = m?.[1]?.trim();
  if (!target || !/\.exe$/i.test(target) || !path.win32.isAbsolute(target) || !isFile(target)) {
    throw new ExeNotFoundError(`Scoop 转发壳指向的不是可用的 .exe：${shimFile} -> ${target ?? '(无 path 行)'}`);
  }
  return target;
}

/** 安装布局：由任一编译后的入口文件（dist/<层>/<文件>.js）反推出仓库根与各入口。 */
export interface InstallLayout {
  root: string;
  nodeExe: string;
  cliEntryJs: string;
  daemonEntryJs: string;
  mcpEntryJs: string;
  jobGuardExe: string;
  webRoot: string;
}

export function resolveInstallLayout(entryJs: string = process.argv[1] ?? ''): InstallLayout {
  const distDir = path.resolve(path.dirname(path.resolve(entryJs)), '..');
  const root = path.dirname(distDir);
  return {
    root,
    nodeExe: process.execPath,
    cliEntryJs: path.join(distDir, 'cli', 'index.js'),
    daemonEntryJs: path.join(distDir, 'daemon', 'main.js'),
    mcpEntryJs: path.join(distDir, 'mcp', 'server.js'),
    jobGuardExe: path.join(root, 'bin', 'job-guard.exe'),
    webRoot: path.join(distDir, 'web'),
  };
}

/**
 * 经 job-guard.exe --detach-launch 独立启动 Daemon（脱离调用者进程树、Job 与终端）。
 * 解析 CHILD_PID 与 DETACH_FALLBACK；job-guard 自身失败（退出码 125）时抛错并带上其 stderr。
 */
export function spawnDetachedDaemonViaGuard(
  jobGuardExe: string,
  nodeExe: string,
  daemonEntryJs: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ pid: number; breakawaySucceeded: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(jobGuardExe, ['--detach-launch', '--', nodeExe, daemonEntryJs], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.once('error', (err) => reject(new Error(`无法运行 job-guard.exe（${jobGuardExe}）：${err.message}`)));
    child.once('close', (code) => {
      const m = /CHILD_PID=(\d+)/.exec(stdout);
      if (code !== 0 || !m) {
        reject(new Error(`job-guard --detach-launch 失败（退出码 ${code}）：${stderr.trim() || stdout.trim()}`));
        return;
      }
      resolve({ pid: Number(m[1]), breakawaySucceeded: !/DETACH_FALLBACK=1/.test(stdout) });
    });
  });
}

/**
 * 用 explorer.exe 打开本机状态页（绝不用 cmd /c start，防 & / % / ; 注入）。
 * 只允许 http://127.0.0.1:<port>/ 或 http://localhost:<port>/ 开头的地址。
 */
export function openUrlInBrowser(url: string): void {
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}\/[\w\-./?=&%~]*$/.test(url)) {
    throw new Error(`只允许打开本机状态页地址：${url}`);
  }
  const explorer = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe');
  spawn(explorer, [url], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
}

export type AttachLaunchMode = 'wt' | 'new-console';

/**
 * 弹出原生 CLI 接手终端：命令行只放安装路径与纯数字 taskId（不传 cwd、绝不经 agenthub.cmd 或 cmd.exe /c start）；
 * cwd 由 attach 从 attach-spec 取得。绝不绑定 Daemon 的 Job Object。
 *
 * C5 实测（2026-12-06）：
 * - 优先真实 wt.exe（Scoop 转发壳先解析真身），['--', nodeExe, cliEntryJs, 'attach', id] 参数原样到达、是真 TTY、
 *   attach 退出（码 0）后标签自动关闭。
 * - wt 会把参数里的 ";" 当作自己的子命令分隔符（即使在 "--" 之后）——任何参数含 ";" 就不走 wt。
 * - 兜底：非 detached + windowsHide:false 拉起。Daemon 自己没有控制台，系统会给子进程新分配一个控制台窗口；
 *   （detached:true 会带 DETACHED_PROCESS，子进程没有任何控制台，原生 CLI 无法交互——实测 EBADF。）
 *   此时子进程 stdio 指向 NUL，attach 经 openConsoleStdio() 重新打开 CONIN$ / CONOUT$ 交给原生 CLI。
 */
export function launchAttachTerminal(
  nodeExe: string,
  cliEntryJs: string,
  taskId: string,
  env: ExeLookupEnv = process.env,
  spawnFn: typeof spawn = spawn, // 仅测试注入，确保测试绝不在屏幕上弹窗
): AttachLaunchMode {
  if (!/^[1-9][0-9]{0,14}$/.test(taskId)) throw new Error(`非法任务编号：${taskId}`);
  const args = [nodeExe, cliEntryJs, 'attach', taskId];
  const wt = findWindowsTerminal(env);
  if (wt && !args.some((a) => a.includes(';'))) {
    spawnFn(wt, ['--', ...args], { detached: true, stdio: 'ignore' }).unref();
    return 'wt';
  }
  spawnFn(nodeExe, [cliEntryJs, 'attach', taskId], { windowsHide: false, stdio: 'ignore' }).unref();
  return 'new-console';
}

function findWindowsTerminal(env: ExeLookupEnv): string | null {
  const onPath = findOnPath(['wt.exe'], env);
  if (!onPath) return null;
  try {
    return unwrapScoopShim(onPath);
  } catch {
    return null;
  }
}

/**
 * attach 用：自己的 stdin / stdout 已是控制台就直接 inherit；否则（兜底路径下 stdio 指向 NUL）重新打开本进程控制台的
 * CONIN$ / CONOUT$，作为原生 CLI 的 stdio。完全没有控制台（CI、测试管道）时退回 inherit。
 */
export function openConsoleStdio(stdinIsTTY: boolean, stdoutIsTTY: boolean): 'inherit' | [number, number, number] {
  if (stdinIsTTY && stdoutIsTTY) return 'inherit';
  let fdIn: number | undefined;
  try {
    fdIn = fs.openSync('\\\\.\\CONIN$', 'r+');
    const fdOut = fs.openSync('\\\\.\\CONOUT$', 'r+');
    return [fdIn, fdOut, fdOut];
  } catch {
    if (fdIn !== undefined) fs.closeSync(fdIn);
    return 'inherit';
  }
}

function findOnPath(names: string[], env: ExeLookupEnv): string | null {
  for (const dir of pathDirs(env)) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (isFile(p)) return p;
    }
  }
  return null;
}

function pathDirs(env: ExeLookupEnv): string[] {
  const raw = env.PATH ?? env.Path ?? '';
  return raw
    .split(';')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d !== '' && path.win32.isAbsolute(d));
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
