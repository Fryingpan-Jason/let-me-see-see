// 蓝图 #8 · Layer 1：在 Windows 上找到三家真正的 .exe（绝不误启 .cmd/.bat/.ps1，也不经 Scoop 转发壳），
// 以及（S5/S6）安全弹出原生终端与打开浏览器；撕掉 DSH 沙箱留在工作目录上的标记。
// 允许导入：node:child_process、node:fs、node:path、../shared/types.js。
//
// S4：resolveRealExe 及其辅助；S5：resolveInstallLayout、spawnDetachedDaemonViaGuard、openUrlInBrowser；
// S6：launchAttachTerminal；launchTrayIcon（系统托盘 bin/agenthub-tray.exe）；setLaunchAtLogin（开机自启项）。

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { HarnessType } from '../shared/types.js';

/** 仅读取的环境变量（绝不修改 process.env）。参数化只为测试注入。 */
export interface ExeLookupEnv {
  PATH?: string | undefined;
  Path?: string | undefined;
  USERPROFILE?: string | undefined;
  LOCALAPPDATA?: string | undefined;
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
    case 'dsh':
      return resolveDshExe(env);
  }
}

const DSH_EXE_NAME = 'DeepSeek Harness.exe';

/**
 * DeepSeek Harness 桌面端本体（自带 dsh CLI，以 ELECTRON_RUN_AS_NODE=1 跑成 Node）。
 * 先读桌面端安装时登记的 dsh:// 协议命令，再看默认的按用户安装目录；要求旁边有 resources\app.asar。
 */
export function resolveDshExe(env: ExeLookupEnv = process.env, regQuery: RegQuery = defaultRegQuery): string {
  const candidates: string[] = [];
  try {
    const out = regQuery(['query', 'HKCU\\Software\\Classes\\dsh\\shell\\open\\command', '/ve']);
    const command = /REG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(out)?.[1]?.trim();
    const m = command ? (/^\s*"([^"]+\.exe)"/i.exec(command) ?? /^\s*(\S+\.exe)/i.exec(command)) : null;
    if (m) candidates.push(m[1]!);
  } catch {
    /* 没登记协议：继续看默认目录 */
  }
  if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', DSH_EXE_NAME));
  const hit = candidates.find((exe) => path.basename(exe).toLowerCase() === DSH_EXE_NAME.toLowerCase() && isFile(exe) && isFile(path.join(path.dirname(exe), 'resources', 'app.asar')));
  if (!hit) throw new ExeNotFoundError('找不到 DeepSeek Harness 桌面端（dsh:// 协议没登记，%LOCALAPPDATA%\\Programs\\DeepSeek Harness 也没有）');
  return hit;
}

/** 桌面端自带 CLI 的入口脚本（在 app.asar 里，只有以 Electron 跑成 Node 时可读）；与官方 dsh.cmd 指向的是同一个。 */
export function dshCliEntry(exe: string): string {
  return path.join(path.dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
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
  trayExe: string;
  appRoot: string;
  /** Antigravity 侧栏 sidecar 入口（agenthub install-agy 写进 sidecar.json）。 */
  agySidecarJs: string;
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
    trayExe: path.join(root, 'bin', 'agenthub-tray.exe'),
    appRoot: path.join(distDir, 'mcp-app'),
    agySidecarJs: path.join(distDir, 'sidecar', 'agy-sidecar.js'),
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
 * 用系统默认浏览器打开本机状态页：rundll32.exe url.dll,FileProtocolHandler <url>（绝不经 cmd.exe，防 & / % / ; 注入）。
 * 不用 explorer.exe：实测在 EnableLUA=0 的管理员终端里，explorer.exe "<带查询串的 http 地址>" 会失效并回落打开“文档”文件夹。
 * 只允许 http://127.0.0.1:<port>/ 或 http://localhost:<port>/ 开头的地址。spawnFn 仅测试注入（绝不在测试里弹真浏览器）。
 */
export function openUrlInBrowser(url: string, spawnFn: typeof spawn = spawn): void {
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}\/[\w\-./?=&%~]*$/.test(url)) {
    throw new Error(`只允许打开本机状态页地址：${url}`);
  }
  const rundll32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe');
  spawnFn(rundll32, ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
}

/** 支持 --app=<url> 应用窗口模式的 Chromium 系浏览器（按可执行文件名认）。 */
const APP_MODE_BROWSERS = new Set(['chrome.exe', 'msedge.exe', 'brave.exe', 'vivaldi.exe', 'chromium.exe']);

type RegQuery = (args: string[]) => string;
const defaultRegQuery: RegQuery = (args) =>
  execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe'), args, { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });

/**
 * 读用户自己设的默认浏览器可执行文件路径；读不到返回 null。
 * 新版 Windows 记在 UrlAssociations\https\UserChoiceLatest\ProgId，旧位置 UserChoice 可能残留旧值，所以先新后旧。
 */
export function resolveDefaultBrowserExe(regQuery: RegQuery = defaultRegQuery): string | null {
  const base = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations';
  const readValue = (key: string, name: string | null): string | null => {
    try {
      const out = regQuery(['query', key, ...(name ? ['/v', name] : ['/ve'])]);
      const m = /REG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(out);
      return m ? m[1]!.trim() : null;
    } catch {
      return null;
    }
  };
  let progId: string | null = null;
  for (const scheme of ['https', 'http']) {
    progId = readValue(`${base}\\${scheme}\\UserChoiceLatest\\ProgId`, 'ProgId') ?? readValue(`${base}\\${scheme}\\UserChoice`, 'ProgId');
    if (progId) break;
  }
  if (!progId || !/^[\w.\-]+$/.test(progId)) return null;
  const command = readValue(`HKCR\\${progId}\\shell\\open\\command`, null);
  if (!command) return null;
  const m = /^\s*"([^"]+\.exe)"/i.exec(command) ?? /^\s*(\S+\.exe)/i.exec(command);
  return m ? m[1]! : null;
}

/**
 * 打开 AgentHub 面板小窗：默认浏览器是 Chromium 系（Chrome / Edge / Brave…）就用它的 --app 应用窗口模式，
 * 否则（Firefox 等）退回 openUrlInBrowser 普通打开。只允许本机地址；参数直接交给浏览器进程，绝不经 cmd.exe。
 */
export function openPanelWindow(
  url: string,
  deps: { spawnFn?: typeof spawn; browserExe?: string | null } = {},
): 'app' | 'browser' {
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}\/[\w\-./?=&%~]*$/.test(url)) {
    throw new Error(`只允许打开本机状态页地址：${url}`);
  }
  const spawnFn = deps.spawnFn ?? spawn;
  const exe = deps.browserExe === undefined ? resolveDefaultBrowserExe() : deps.browserExe;
  if (exe && APP_MODE_BROWSERS.has(path.basename(exe).toLowerCase())) {
    spawnFn(exe, [`--app=${url}`, '--window-size=1180,780'], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
    return 'app';
  }
  openUrlInBrowser(url, spawnFn);
  return 'browser';
}

export interface TrayLaunchOptions {
  trayExe: string;
  parentPid: number;
  port: number;
  nodeExe: string;
  cliEntryJs: string;
}

/**
 * 拉起系统托盘图标。命令行里只有 PID、端口与安装路径——主令牌绝不进命令行（同机可枚举），
 * 托盘的「退出」改为运行 `agenthub stop`，由 CLI 自己读 runtime.json。
 * 必须 detached：否则 libuv 会让它随 Daemon 一起被强杀，来不及删图标而留下幽灵图标；它自己监视父进程退出。
 * 返回 false 表示 exe 还没编译；启动过程中的错误经 onError 上报（绝不让它变成未捕获异常）。
 */
export function launchTrayIcon(opts: TrayLaunchOptions, onError: (err: Error) => void, spawnFn: typeof spawn = spawn): boolean {
  if (!isFile(opts.trayExe)) return false;
  const args = ['--parent-pid', String(opts.parentPid), '--port', String(opts.port), '--node', opts.nodeExe, '--cli', opts.cliEntryJs];
  const child = spawnFn(opts.trayExe, args, { detached: true, stdio: 'ignore' });
  child.on('error', onError);
  child.unref();
  return true;
}

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE = 'AgentHub';
/** Windows 对 Run 项命令行的长度上限。 */
const RUN_COMMAND_MAX = 260;

/** 运行一次 reg.exe 并返回退出码。测试一律注入假实现，绝不碰真实注册表。 */
export type RegRunner = (args: string[]) => Promise<number>;

const runRegExe: RegRunner = (args) =>
  new Promise((resolve, reject) => {
    const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
    const child = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });

/**
 * 写 / 删当前用户的开机自启项。命令经 job-guard --detach-launch 静默拉起 Daemon（job-guard 的清单声明了
 * 不自动分配控制台，Windows 11 24H2 起开机不闪黑框）。参数数组直接交给 reg.exe，绝不经 cmd.exe。
 */
export async function setLaunchAtLogin(
  enabled: boolean,
  layout: Pick<InstallLayout, 'jobGuardExe' | 'nodeExe' | 'daemonEntryJs'>,
  runReg: RegRunner = runRegExe,
): Promise<void> {
  if (!enabled) {
    if ((await runReg(['delete', RUN_KEY, '/v', RUN_VALUE, '/f'])) === 0) return;
    // 删除失败：本来就没有这一项算成功
    if ((await runReg(['query', RUN_KEY, '/v', RUN_VALUE])) === 0) throw new Error('删除开机自启项失败');
    return;
  }
  const paths = [layout.jobGuardExe, layout.nodeExe, layout.daemonEntryJs];
  const missing = paths.find((p) => !isFile(p));
  if (missing) throw new Error(`找不到 ${missing}（先编译再打开开机自启）`);
  const command = `"${layout.jobGuardExe}" --detach-launch -- "${layout.nodeExe}" "${layout.daemonEntryJs}"`;
  if (command.length > RUN_COMMAND_MAX) throw new Error(`启动命令超过 ${RUN_COMMAND_MAX} 字符，请把 AgentHub 放到更短的目录`);
  if ((await runReg(['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', command, '/f'])) !== 0) {
    throw new Error('写入开机自启项失败');
  }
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
 * - 兜底：经 job-guard.exe --new-console 开独立控制台窗口。不能由 Daemon 直接 spawn：非 detached 的子进程在 libuv 的
 *   “父死即杀” Job 里，Daemon 一退出接手终端就被带走（2026-12-07 实测）；detached:true 又会让子进程没有任何控制台。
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
  const guardExe = resolveInstallLayout(cliEntryJs).jobGuardExe;
  const guard = spawnFn(guardExe, ['--new-console', '--', ...args], { stdio: 'ignore', windowsHide: true });
  guard.on('error', () => undefined); // 起不来时没有 attach 连上，由“等待 attach 超时”落位并提示，绝不击穿 Daemon
  guard.unref();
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

/**
 * 用资源管理器打开一个本机目录。目录必须真实存在。
 * explorer 把逗号当参数分隔符，所以路径整个加引号、原样传（Windows 路径里不会有引号）。
 */
export function openDirectoryInExplorer(dirPath: string, spawnFn: typeof spawn = spawn): void {
  const dir = path.win32.resolve(dirPath);
  if (!path.win32.isAbsolute(dirPath) || dir.includes('"') || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`目录不存在：${dirPath}`);
  }
  const explorer = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe');
  const child = spawnFn(explorer, [`"${dir}"`], { detached: true, stdio: 'ignore', shell: false, windowsHide: false, windowsVerbatimArguments: true });
  child.on('error', () => undefined);
  child.unref();
}

// ───────────────────────────── DSH 沙箱残留标记（decisions 2026-12-10 最后一条） ─────────────────────────────

/** 清理脚本最长运行时间（改权限要逐个传到子项，目录大时慢）；超时视为没清掉，不阻塞任何流程。 */
const DSH_MARK_CLEANUP_TIMEOUT_MS = 5 * 60_000;

/**
 * 生成清理 DSH Windows 沙箱留在目录上的显式标记的 PowerShell 脚本（纯函数，单测直接看）。
 * 只在目录上见到 `S-1-4-*` 的显式允许项（DSH 沙箱身份）时动手：先把完整性标签整个删掉（不是改成 Medium），
 * 再删这些允许项和 Everyone 只拦“删除子项”的拒绝项；其余权限一概不碰。输出最后一行是 cleared 或 none。路径只以单引号字面量嵌入。
 */
export function buildDshSandboxCleanupScript(dir: string): string {
  const lit = `'${dir.replace(/'/g, "''")}'`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$p = ${lit}`,
    '$acl = Get-Acl -LiteralPath $p',
    '$rules = @($acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))',
    "$sandbox = @($rules | Where-Object { $_.IdentityReference.Value -like 'S-1-4-*' -and $_.AccessControlType -eq 'Allow' })",
    "if ($sandbox.Count -eq 0) { 'none'; exit 0 }",
    // 先删完整性标签、后删权限项：中途失败或超时，下次还能凭 S-1-4-* 允许项认出来重试。
    // 标签整个删掉（换成空的标签表，子项自动重新继承），而不是改成 Medium：
    // 显式 Medium 会把从这里启动的 exe 钉在 Medium，UAC 关闭时它们给高完整性的资源管理器放托盘图标会被系统拦下
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class AgentHubDropLabel {',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern uint SetNamedSecurityInfoW(string name, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);',
    '  [DllImport("advapi32.dll", SetLastError = true)] static extern bool InitializeAcl(IntPtr acl, int len, int rev);',
    '  public static uint Run(string path) {',
    '    IntPtr acl = Marshal.AllocHGlobal(64);',
    '    try {',
    '      if (!InitializeAcl(acl, 64, 2)) return (uint)Marshal.GetLastWin32Error();',
    '      return SetNamedSecurityInfoW(path, 1, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, acl);',
    '    } finally { Marshal.FreeHGlobal(acl); }',
    '  }',
    '}',
    '"@',
    '$rc = [AgentHubDropLabel]::Run($p)',
    'if ($rc -ne 0) { throw "SetNamedSecurityInfo $rc" }',
    'foreach ($r in $sandbox) { [void]$acl.RemoveAccessRuleSpecific($r) }',
    // 64 = DeleteSubdirectoriesAndFiles；DSH 加的是 Everyone (CI)(DENY)(DC)，只认这一种，用户自己的拒绝项不动
    "foreach ($r in @($rules | Where-Object { $_.IdentityReference.Value -eq 'S-1-1-0' -and $_.AccessControlType -eq 'Deny' -and [int]$_.FileSystemRights -eq 64 })) { [void]$acl.RemoveAccessRuleSpecific($r) }",
    'Set-Acl -LiteralPath $p -AclObject $acl',
    "'cleared'",
  ].join('\n');
}

/**
 * 撕掉 DSH 沙箱留在 dir 上的标记（低完整性标签会让目录里的 exe 以低完整性启动，曾致 DSH 桌面端与 job-guard.exe 无法运行）。
 * 返回 cleared（撕掉了）或 none（没有 DSH 标记）；失败抛错，由调用方决定是否忽略。
 */
export function clearDshSandboxMarks(dir: string, spawnFn: typeof spawn = spawn): Promise<'cleared' | 'none'> {
  const target = path.win32.resolve(dir);
  const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(buildDshSandboxCleanupScript(target), 'utf16le').toString('base64');
  // Daemon 若从 PowerShell 7 里启动，继承来的 PSModulePath 会让 5.1 加载不了 Get-Acl；去掉后它用自己的默认值。
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH'));
  return new Promise((resolve, reject) => {
    const child = spawnFn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('清理 DSH 沙箱标记超时'));
    }, DSH_MARK_CLEANUP_TIMEOUT_MS);
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (err += d));
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const last = out.trim().split(/\r?\n/).pop()?.trim();
      if (code === 0 && (last === 'cleared' || last === 'none')) resolve(last);
      else reject(new Error(`清理 DSH 沙箱标记失败（退出码 ${code}）：${(err || out).trim().slice(0, 500)}`));
    });
  });
}

// ── 待清单：可能带着 DSH 沙箱标记的目录。起 dsh 进程前登记，撕干净后注销；Daemon 启动时补清没来得及撕的（停机时子代理还在跑等）。

export const DSH_SANDBOX_PENDING_FILE = 'dsh-sandbox-pending.json';

/** 待清单的键：规范化后的小写绝对路径（Windows 路径不分大小写，D:\tmp 与 d:/tmp/ 算同一个）。 */
export const dshSandboxKey = (dir: string): string => path.win32.resolve(dir).toLowerCase();

function readPending(dataDir: string): string[] {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dataDir, DSH_SANDBOX_PENDING_FILE), 'utf8')) as unknown;
    return Array.isArray(v) ? v.filter((d): d is string => typeof d === 'string' && d !== '') : [];
  } catch {
    return [];
  }
}

function writePending(dataDir: string, dirs: string[]): void {
  const file = path.join(dataDir, DSH_SANDBOX_PENDING_FILE);
  if (dirs.length === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(dirs, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/** 登记一个可能被 DSH 沙箱贴标记的目录（已登记就不重写）。同步写，赶在 dsh 进程起来之前落盘。 */
export function markDshSandboxDir(dir: string, dataDir: string): void {
  const dirs = readPending(dataDir);
  const key = dshSandboxKey(dir);
  if (dirs.some((d) => dshSandboxKey(d) === key)) return;
  writePending(dataDir, [...dirs, path.win32.resolve(dir)]);
}

/** 目录已撕干净：从待清单注销。 */
export function unmarkDshSandboxDir(dir: string, dataDir: string): void {
  const dirs = readPending(dataDir);
  const key = dshSandboxKey(dir);
  const left = dirs.filter((d) => dshSandboxKey(d) !== key);
  if (left.length !== dirs.length) writePending(dataDir, left);
}

export interface DshSandboxSweepResult {
  dir: string;
  outcome: 'cleared' | 'none' | 'missing' | 'failed';
  error?: string;
}

/**
 * Daemon 启动时补清：逐个撕掉待清单里目录上的 DSH 沙箱标记，撕干净（或目录已不在）的注销，失败的留到下次启动。
 * 逐个串行跑，不并发起一堆 PowerShell。
 */
export async function sweepDshSandboxMarks(dataDir: string, clear: (dir: string) => Promise<'cleared' | 'none'> = clearDshSandboxMarks): Promise<DshSandboxSweepResult[]> {
  const results: DshSandboxSweepResult[] = [];
  for (const dir of readPending(dataDir)) {
    if (!fs.existsSync(dir)) {
      unmarkDshSandboxDir(dir, dataDir);
      results.push({ dir, outcome: 'missing' });
      continue;
    }
    try {
      results.push({ dir, outcome: await clear(dir) });
      unmarkDshSandboxDir(dir, dataDir);
    } catch (e) {
      results.push({ dir, outcome: 'failed', error: (e as Error).message });
    }
  }
  return results;
}
