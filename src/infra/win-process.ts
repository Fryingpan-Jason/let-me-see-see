// Layer 1：在 Windows 上找到三家真正的 .exe（绝不误启 .cmd/.bat/.ps1，也不经 Scoop 转发壳），
// 以及（S5/S6）安全弹出原生终端与打开浏览器。
// 允许导入：node:child_process、node:fs、node:path、../shared/types.js。
//
// S4：resolveRealExe 及其辅助；S5：resolveInstallLayout、spawnDetachedDaemonViaGuard、openUrlInBrowser；
// S6：launchAttachTerminal；launchTrayIcon（系统托盘 bin/lmss-tray.exe）；setLaunchAtLogin（开机自启项）。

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
  APPDATA?: string | undefined;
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

// 刷新副本保留原 PATH 的优先级并复用同一个查询器。普通注入环境不查宿主机注册表。
const freshLookups = new WeakMap<ExeLookupEnv, { originalPath: string; regQuery: RegQuery }>();

export function resolveRealExe(
  harness: HarnessType,
  env: ExeLookupEnv = process.env,
  regQuery?: RegQuery,
): string {
  const fresh = freshLookups.get(env);
  const query = regQuery ?? fresh?.regQuery ?? (env === process.env ? defaultRegQuery : undefined);
  // agy 保持原有的合并 PATH 顺序。
  const original = fresh && harness !== 'agy' ? { PATH: fresh.originalPath, USERPROFILE: env.USERPROFILE } : env;
  const hit = findInstalledExe(harness, original);
  if (hit) return hit;

  if (query) {
    const refreshed = fresh ? env.PATH : readMergedPath(env, query);
    if (refreshed && refreshed !== (original.PATH ?? original.Path)) {
      const retry = findInstalledExe(harness, { PATH: refreshed });
      if (retry) return retry;
    }
  }

  switch (harness) {
    case 'claude': {
      const desktop = findClaudeDesktopExe(env);
      if (desktop) return unwrapScoopShim(desktop);
      throw new ExeNotFoundError(
        '找不到 claude.exe（PATH、%USERPROFILE%\\.local\\bin 或 Claude Desktop 的 ' +
        '%LOCALAPPDATA%\\Claude-Data\\claude_*\\claude-code、%APPDATA%\\Claude\\claude-code）',
      );
    }
    case 'codex': {
      const desktop = query && findStoreCodexExe(query);
      if (desktop) return unwrapScoopShim(desktop);
      throw new ExeNotFoundError(
        '找不到原生 codex.exe（PATH、npm 入口旁的 @openai/codex-win32-x64 或 Microsoft Store 版 Codex 的 app\\resources）',
      );
    }
    case 'agy':
      throw new ExeNotFoundError('PATH 中找不到 agy.exe / antigravity-cli.exe');
  }
}

function findInstalledExe(harness: HarnessType, env: ExeLookupEnv): string | null {
  switch (harness) {
    case 'claude': {
      const onPath = findOnPath(['claude.exe'], env);
      const fallback = env.USERPROFILE ? path.join(env.USERPROFILE, '.local', 'bin', 'claude.exe') : null;
      const exe = onPath ?? (fallback && isFile(fallback) ? fallback : null);
      return exe && unwrapScoopShim(exe);
    }
    case 'agy': {
      const exe = findOnPath(['agy.exe', 'antigravity-cli.exe'], env);
      return exe && unwrapScoopShim(exe);
    }
    case 'codex':
      return findCodexNativeExe(env);
  }
}

/** 仅探测指定 Harness 的原生 .exe，不启动 CLI、不检查登录态。 */
export function detectHarnessExe(
  harness: HarnessType,
  env: ExeLookupEnv = process.env,
): { found: true; exe: string } | { found: false; error: string } {
  try {
    return { found: true, exe: resolveRealExe(harness, env) };
  } catch (e) {
    return { found: false, error: (e as Error).message };
  }
}

/**
 * Codex 的 PATH 入口是 npm 生成的 codex.cmd / codex.ps1（转调 node codex.js），绝不能直接启动。
 * 从入口所在目录的 node_modules 找原生 codex.exe：先找嵌套安装位置，再找扁平（hoisted）位置；
 * 若 PATH 上直接提供了原生 codex.exe（含 Scoop 转发壳）也一并兼容。
 */
function findCodexNativeExe(env: ExeLookupEnv): string | null {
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
  const direct = findOnPath(['codex.exe'], env);
  return direct && unwrapScoopShim(direct);
}

function newestFirst(a: { version: string }, b: { version: string }): number {
  const left = a.version.split('.').map(Number);
  const right = b.version.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (right[i] ?? 0) - (left[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

function subdirs(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** Claude Desktop 只查版本目录及其下一层哈希目录，跨安装位置按版本、修改时间择新。 */
function findClaudeDesktopExe(env: ExeLookupEnv): string | null {
  const roots: string[] = [];
  if (env.LOCALAPPDATA && path.win32.isAbsolute(env.LOCALAPPDATA)) {
    const data = path.join(env.LOCALAPPDATA, 'Claude-Data');
    for (const name of subdirs(data)) {
      if (/^claude_.+$/i.test(name)) roots.push(path.join(data, name, 'claude-code'));
    }
  }
  if (env.APPDATA && path.win32.isAbsolute(env.APPDATA)) roots.push(path.join(env.APPDATA, 'Claude', 'claude-code'));

  const hits: Array<{ version: string; exe: string; mtime: number }> = [];
  for (const root of roots) {
    for (const version of subdirs(root)) {
      if (!/^\d+(?:\.\d+)*$/.test(version)) continue;
      const dir = path.join(root, version);
      for (const hash of ['', ...subdirs(dir)]) {
        const exe = path.join(dir, hash, 'claude.exe');
        try {
          const stat = fs.statSync(exe, { throwIfNoEntry: false });
          if (stat?.isFile()) hits.push({ version, exe, mtime: stat.mtimeMs });
        } catch {
          // 更新中目录可能已被清理，继续看其他候选。
        }
      }
    }
  }
  hits.sort((a, b) => newestFirst(a, b) || b.mtime - a.mtime);
  return hits[0]?.exe ?? null;
}

const REG_PACKAGES = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';

/** 只枚举一级包名，严格区分主包和 OpenAI.CodexPrimaryRuntime 等运行库。 */
function findStoreCodexExe(regQuery: RegQuery): string | null {
  let listing: string;
  try {
    listing = regQuery(['query', REG_PACKAGES]);
  } catch {
    return null;
  }
  const packages: Array<{ name: string; version: string }> = [];
  for (const line of listing.split(/\r?\n/)) {
    const name = path.win32.basename(line.trim());
    const match = /^OpenAI\.Codex_(\d+(?:\.\d+)+)_[\w.-]+$/i.exec(name);
    if (match) packages.push({ name, version: match[1]! });
  }
  for (const { name } of packages.sort(newestFirst)) {
    const root = readRegString(REG_PACKAGES + '\\' + name, 'PackageRootFolder', regQuery);
    if (!root || !path.win32.isAbsolute(root)) continue;
    const exe = path.join(root, 'app', 'resources', 'codex.exe');
    if (isFile(exe)) return exe;
  }
  return null;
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
  launcherExe: string;
  nodeExe: string;
  cliEntryJs: string;
  daemonEntryJs: string;
  mcpEntryJs: string;
  jobGuardExe: string;
  trayExe: string;
  appRoot: string;
  /** Antigravity 侧栏 sidecar 入口（lmss setup / enable agy-panel 写进 sidecar.json）。 */
  agySidecarJs: string;
}

export function resolveInstallLayout(entryJs: string = process.argv[1] ?? ''): InstallLayout {
  const distDir = path.resolve(path.dirname(path.resolve(entryJs)), '..');
  const root = path.dirname(distDir);
  return {
    root,
    launcherExe: path.join(root, 'lmss.exe'),
    nodeExe: process.execPath,
    cliEntryJs: path.join(distDir, 'cli', 'index.js'),
    daemonEntryJs: path.join(distDir, 'daemon', 'main.js'),
    mcpEntryJs: path.join(distDir, 'mcp', 'server.js'),
    jobGuardExe: path.join(root, 'bin', 'job-guard.exe'),
    trayExe: path.join(root, 'bin', 'lmss-tray.exe'),
    appRoot: path.join(distDir, 'mcp-app'),
    agySidecarJs: path.join(distDir, 'sidecar', 'agy-sidecar.js'),
  };
}

/**
 * 经 job-guard.exe --detach-launch 独立启动真实 .exe（脱离调用者进程树、Job 与终端）。
 * 解析 CHILD_PID 与 DETACH_FALLBACK；job-guard 自身失败（退出码 125）时抛错并带上其 stderr。
 */
export function spawnDetachedViaGuard(
  jobGuardExe: string,
  targetExe: string,
  args: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ pid: number; breakawaySucceeded: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(jobGuardExe, ['--detach-launch', '--', targetExe, ...args], {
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
 * 经 job-guard.exe --detach-launch 独立启动 Daemon（脱离调用者进程树、Job 与终端）。
 * 解析 CHILD_PID 与 DETACH_FALLBACK；job-guard 自身失败（退出码 125）时抛错并带上其 stderr。
 */
export function spawnDetachedDaemonViaGuard(
  jobGuardExe: string,
  nodeExe: string,
  daemonEntryJs: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ pid: number; breakawaySucceeded: boolean }> {
  return spawnDetachedViaGuard(jobGuardExe, nodeExe, [daemonEntryJs], env);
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

export type RegQuery = (args: string[]) => string;
const defaultRegQuery: RegQuery = (args) =>
  execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe'), args, { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });

const REG_MACHINE_ENV = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
const REG_USER_ENV = 'HKCU\\Environment';

function readRegString(key: string, name: 'Path' | 'PackageRootFolder', regQuery: RegQuery): string | null {
  try {
    const out = regQuery(['query', key, '/v', name]);
    const m = new RegExp('^[ \\t]*' + name + '[ \\t]+REG_(?:EXPAND_)?SZ[ \\t]+(.*)$', 'im').exec(out);
    return m?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

function expandEnvPercentVars(raw: string, baseEnv: ExeLookupEnv): string {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v === 'string') lower.set(k.toLowerCase(), v);
  }
  return raw.replace(/%([^%]+)%/g, (full, name: string) => lower.get(name.toLowerCase()) ?? full);
}

/** 现读一次 HKLM + HKCU 的 Environment\Path，展开 %VAR% 并去重合并。 */
function readMergedPath(baseEnv: ExeLookupEnv, regQuery: RegQuery): string | null {
  const machineRaw = readRegString(REG_MACHINE_ENV, 'Path', regQuery);
  const userRaw = readRegString(REG_USER_ENV, 'Path', regQuery);
  if (machineRaw === null && userRaw === null) return null;

  const existingPath = baseEnv.PATH ?? baseEnv.Path ?? '';
  const parts: string[] = [];
  if (machineRaw) parts.push(expandEnvPercentVars(machineRaw, baseEnv));
  if (userRaw) parts.push(expandEnvPercentVars(userRaw, baseEnv));
  if (existingPath) parts.push(existingPath);

  const seen = new Set<string>();
  const merged: string[] = [];
  for (const seg of parts.join(';').split(';')) {
    const dir = seg.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const norm = path.win32.normalize(dir);
    const root = path.win32.parse(norm).root;
    const key = (norm.length > root.length ? norm.replace(/\\+$/, '') : norm).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(dir);
  }

  return merged.join(';');
}

/** 向导与 Daemon 共用一次 PATH 刷新。查询器留在进程内，不写入子进程环境。 */
export function readFreshLookupEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  regQuery: RegQuery = defaultRegQuery,
): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = {};
  let originalPath = '';
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toLowerCase() === 'path') originalPath ||= value ?? '';
    else copy[key] = value;
  }
  copy.PATH = originalPath;
  copy.PATH = readMergedPath(copy, regQuery) ?? originalPath;
  freshLookups.set(copy, { originalPath, regQuery });
  return copy;
}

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
 * 打开「让我看看」面板小窗：默认浏览器是 Chromium 系（Chrome / Edge / Brave…）就用它的 --app 应用窗口模式，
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
  dataDir?: string;
}

/**
 * 拉起系统托盘图标。命令行里只有 PID、端口与安装路径——主令牌绝不进命令行（同机可枚举），
 * 托盘的「退出」改为运行 `lmss stop`，由 CLI 自己读 runtime.json。
 * 必须 detached：否则 libuv 会让它随 Daemon 一起被强杀，来不及删图标而留下幽灵图标；它自己监视父进程退出。
 * 返回 false 表示 exe 还没编译；启动过程中的错误经 onError 上报（绝不让它变成未捕获异常）。
 */
export function launchTrayIcon(opts: TrayLaunchOptions, onError: (err: Error) => void, spawnFn: typeof spawn = spawn): boolean {
  if (!isFile(opts.trayExe)) return false;
  const args = ['--parent-pid', String(opts.parentPid), '--port', String(opts.port), '--node', opts.nodeExe, '--cli', opts.cliEntryJs];
  if (opts.dataDir && path.win32.isAbsolute(opts.dataDir) && !opts.dataDir.includes('"') && isDirectory(opts.dataDir)) {
    args.push('--data-dir', opts.dataDir);
  }
  const child = spawnFn(opts.trayExe, args, { detached: true, stdio: 'ignore' });
  child.on('error', onError);
  child.unref();
  return true;
}

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE = 'let-me-see-see';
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
 * 写 / 删当前用户的开机自启项。优先写无黑框启动器 `"<launcherExe>" --background`；
 * 未编译 launcherExe 时回落 `job-guard --detach-launch`。参数数组直接交给 reg.exe，绝不经 cmd.exe。
 */
export async function setLaunchAtLogin(
  enabled: boolean,
  layout: Pick<InstallLayout, 'jobGuardExe' | 'nodeExe' | 'daemonEntryJs'> & { launcherExe?: string },
  runReg: RegRunner = runRegExe,
): Promise<void> {
  if (!enabled) {
    if ((await runReg(['delete', RUN_KEY, '/v', RUN_VALUE, '/f'])) === 0) return;
    // 删除失败：本来就没有这一项算成功
    if ((await runReg(['query', RUN_KEY, '/v', RUN_VALUE])) === 0) throw new Error('删除开机自启项失败');
    return;
  }
  let command: string;
  if (layout.launcherExe && isFile(layout.launcherExe)) {
    command = `"${layout.launcherExe}" --background`;
  } else {
    const paths = [layout.jobGuardExe, layout.nodeExe, layout.daemonEntryJs];
    const missing = paths.find((p) => !isFile(p));
    if (missing) throw new Error(`找不到 ${missing}（先编译再打开开机自启）`);
    command = `"${layout.jobGuardExe}" --detach-launch -- "${layout.nodeExe}" "${layout.daemonEntryJs}"`;
  }
  if (command.length > RUN_COMMAND_MAX) throw new Error(`启动命令超过 ${RUN_COMMAND_MAX} 字符，请把 let-me-see-see 放到更短的目录`);
  if ((await runReg(['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', command, '/f'])) !== 0) {
    throw new Error('写入开机自启项失败');
  }
}

export type AttachLaunchMode = 'wt' | 'new-console';

/**
 * 弹出原生 CLI 接手终端：命令行只放安装路径与纯数字 taskId（不传 cwd、绝不经 lmss.cmd 或 cmd.exe /c start）；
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

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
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
