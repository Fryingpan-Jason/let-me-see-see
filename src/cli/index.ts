// Layer 5：给人在终端敲的 lmss 命令。
// 允许导入：node:child_process、ws、../shared/types.js、../shared/paths.js、../shared/protocol-utils.js、
//           ../infra/runtime-file.js、../infra/win-process.js（绝不导入 registry-store 或 adapters）。
//
// 第一件事先查 LMSS_CHILD=1（兼容旧 AGENTHUB_CHILD=1）：是子代理就拦下除 --version / --help 外的全部子命令。
// S5：start / stop / ui；S6：attach / watch。

import { spawn } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import WebSocket from 'ws';
import { agyPluginsDir, installAgyPlugin, uninstallAgyPlugin } from './install-agy.js';
import { dshDesktopProfileDir, dshPnpmEntry, installDshPlugin, nodePnpmRunner, renderDshPlugin, uninstallDshPlugin } from './install-dsh.js';
import { DEFAULT_CONFIG, type RuntimeInfo } from '../shared/types.js';
import { normalizeTaskId, resolveDataDir, resolveDataFiles } from '../shared/paths.js';
import { buildCleanChildEnv, isChildProcess } from '../shared/protocol-utils.js';
import { readRuntimeInfo } from '../infra/runtime-file.js';
import { openConsoleStdio, openPanelWindow, resolveDshExe, resolveInstallLayout, spawnDetachedDaemonViaGuard } from '../infra/win-process.js';

export const CLI_VERSION = '0.1.0';
const START_WAIT_MS = 15_000;
const STOP_WAIT_MS = 10_000;
const ATTACH_ACCEPT_TIMEOUT_MS = 10_000;
const ATTACH_RECONNECT_MS = 2000;
const WATCH_POLL_SEC = 45;

const HELP = `让我看看（let-me-see-see / lmss）${CLI_VERSION} — 本机多 Harness 子代理底座

用法：
  lmss start           在后台静默启动（不弹浏览器，蹲在右下角托盘；已在运行则提示）
  lmss stop            优雅关闭全部后台子代理并停止 Daemon（接手中的原生终端不受影响）
  lmss ui              在默认浏览器打开「让我看看」面板
  lmss install-agy     把面板装进 Antigravity 侧栏（写入 ~/.gemini/config/plugins/lmss）
  lmss uninstall-agy   从 Antigravity 移除「让我看看」侧栏插件
  lmss install-dsh     给 DeepSeek Harness 桌面端装「让我看看」插件（右侧栏面板 + 派活工具），装完重开 DSH
  lmss uninstall-dsh   从 DeepSeek Harness 桌面端移除「让我看看」插件
  lmss attach <id>     接手任务：拉起官方原生 CLI（一般由面板 [在终端打开] 自动弹出，无需手敲）
  lmss watch <id> | --owner <token> [--after-seq <n>] [--timeout <秒>]
                       阻塞监听事件，收到新事件打印 JSON 后退出（0；游标过期 3；超时 124）
  lmss --version | --help`;

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

const defaultIo: CliIo = {
  out: (l) => process.stdout.write(l + '\n'),
  err: (l) => process.stderr.write(l + '\n'),
};

/** 返回进程退出码。 */
export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  const [cmd] = argv;
  if (cmd === '--version' || cmd === '-v') {
    io.out(CLI_VERSION);
    return 0;
  }
  if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    io.out(HELP);
    return 0;
  }
  if (isChildProcess(process.env)) {
    io.err('当前进程是「让我看看」子代理（LMSS_CHILD=1），禁止使用 lmss 子命令（只允许 --version / --help）。');
    return 2;
  }
  try {
    switch (cmd) {
      case 'start':
        return await start(io);
      case 'stop':
        return await stop(io);
      case 'ui':
        return await ui(io);
      case 'install-agy':
        return await installAgy(io);
      case 'uninstall-agy':
        return await uninstallAgy(io);
      case 'install-dsh':
        return await installDsh(io);
      case 'uninstall-dsh':
        return await uninstallDsh(io);
      case 'attach':
        return await attach(argv.slice(1), io);
      case 'watch':
        return await watch(argv.slice(1), io);
      default:
        io.err(`未知命令：${cmd}\n\n${HELP}`);
        return 2;
    }
  } catch (err) {
    io.err(`出错：${(err as Error).message}`);
    return 1;
  }
}

async function start(io: CliIo): Promise<number> {
  const running = await liveRuntime();
  if (running) {
    io.out(`「让我看看」已在运行（pid ${running.pid}）：http://127.0.0.1:${running.port}/`);
    return 0;
  }
  const layout = resolveInstallLayout(process.argv[1]);
  const { pid, breakawaySucceeded } = await spawnDetachedDaemonViaGuard(layout.jobGuardExe, layout.nodeExe, layout.daemonEntryJs);
  const deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline) {
    const rt = await liveRuntime();
    if (rt && rt.pid === pid) {
      io.out(`「让我看看」已启动（pid ${pid}）：http://127.0.0.1:${rt.port}/`);
      io.out('已在后台静默运行；需要看面板时双击右下角托盘图标，或运行 lmss ui。');
      if (!breakawaySucceeded) {
        io.err('注意：未能脱离当前进程的 Job（DETACH_FALLBACK），后台程序可能随启动它的主控 App 一起关闭；建议在自己的终端里执行 lmss start。');
      }
      return 0;
    }
    await sleep(200);
  }
  io.err(`启动超时：${START_WAIT_MS / 1000} 秒内没等到 Daemon 就绪。请查看日志 ${resolveDataFiles(resolveDataDir()).daemonLog}`);
  return 1;
}

async function stop(io: CliIo): Promise<number> {
  const rt = await liveRuntime();
  if (!rt) {
    io.out('「让我看看」未运行。');
    return 0;
  }
  const r = (await api(rt, 'POST', '/api/daemon/stop')) as { graceful_closed: number; force_killed: number; remaining_pids: number[] };
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline && (await isHealthy(rt))) await sleep(200);
  io.out(`「让我看看」已停止：正常关闭 ${r.graceful_closed} 个，强制结束 ${r.force_killed} 个后台子代理。`);
  if (r.remaining_pids.length > 0) {
    io.err(`警告：仍有后台进程未退出：${r.remaining_pids.join(', ')}`);
    return 1;
  }
  return 0;
}

async function ui(io: CliIo): Promise<number> {
  const rt = await liveRuntime();
  if (!rt) {
    io.err('「让我看看」未运行，请先执行 lmss start');
    return 1;
  }
  const how = openPanelWindow(`http://127.0.0.1:${rt.port}/`);
  io.out(`已${how === 'app' ? '在独立小窗' : '在默认浏览器'}打开「让我看看」面板：http://127.0.0.1:${rt.port}/`);
  return 0;
}

async function installAgy(io: CliIo): Promise<number> {
  const layout = resolveInstallLayout(process.argv[1]);
  let version = '0.0.0';
  try {
    const pkg = JSON.parse(await readFile(path.join(layout.root, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string') version = pkg.version;
  } catch {
    /* 读不到就用 0.0.0 */
  }
  const r = await installAgyPlugin({
    pluginsDir: agyPluginsDir(),
    nodeExe: layout.nodeExe,
    sidecarJs: layout.agySidecarJs,
    iconPng: path.join(layout.root, 'assets', 'icon-256.png'),
    version,
  });
  io.out(`已写入：${r.dir}`);
  io.out('已安装。若 Antigravity 侧栏里没出现「让我看看」，重启 Antigravity 即可。面板需要服务在运行（lmss start）。');
  return 0;
}

async function uninstallAgy(io: CliIo): Promise<number> {
  const removed = await uninstallAgyPlugin(agyPluginsDir());
  io.out(removed ? '已移除' : '本来就没装');
  return 0;
}

/** 面板端口：在运行就用运行中的，否则读配置文件，再不行用默认 43900。 */
async function panelPort(): Promise<number> {
  const rt = await readRuntimeInfo();
  if (rt) return rt.port;
  try {
    const c = JSON.parse(await readFile(resolveDataFiles(resolveDataDir()).config, 'utf8')) as { port?: unknown };
    if (typeof c.port === 'number' && Number.isInteger(c.port) && c.port > 0 && c.port < 65536) return c.port;
  } catch {
    /* 没有配置文件：用默认端口 */
  }
  return DEFAULT_CONFIG.port;
}

/** DSH 插件安装用到的本机位置：插件模板、生成目录、DSH 自带的 pnpm。 */
function dshInstallContext(): { layout: ReturnType<typeof resolveInstallLayout>; pluginDir: string; profileDir: string; pnpm: ReturnType<typeof nodePnpmRunner> } {
  const layout = resolveInstallLayout(process.argv[1]);
  const pnpmEntry = dshPnpmEntry(resolveDshExe());
  return {
    layout,
    pluginDir: path.join(resolveDataDir(), 'dsh-plugin'),
    profileDir: dshDesktopProfileDir(),
    pnpm: nodePnpmRunner(layout.nodeExe, pnpmEntry),
  };
}

async function installDsh(io: CliIo): Promise<number> {
  const ctx = dshInstallContext();
  const port = await panelPort();
  const iconPng = await readFile(path.join(ctx.layout.root, 'assets', 'icon-64.png'));
  const iconDataUri = `data:image/png;base64,${iconPng.toString('base64')}`;
  await renderDshPlugin(path.join(ctx.layout.root, 'dsh-plugin'), ctx.pluginDir, {
    nodeExe: ctx.layout.nodeExe,
    mcpServerJs: ctx.layout.mcpEntryJs,
    panelUrl: `http://127.0.0.1:${port}/?host=dsh`,
    iconDataUri,
  });
  io.out(`已生成插件：${ctx.pluginDir}`);
  await installDshPlugin({ profileDir: ctx.profileDir, pluginDir: ctx.pluginDir, pnpm: ctx.pnpm });
  io.out(`已装进 DeepSeek Harness 桌面端：${ctx.profileDir}`);
  io.out('完全退出并重开 DeepSeek Harness 后生效：右侧栏「开始」页会出现「让我看看」卡片，DS 也能用 lmss 派活。面板需要服务在运行（lmss start）。');
  return 0;
}

async function uninstallDsh(io: CliIo): Promise<number> {
  const ctx = dshInstallContext();
  const removed = await uninstallDshPlugin({ profileDir: ctx.profileDir, pnpm: ctx.pnpm });
  await rm(ctx.pluginDir, { recursive: true, force: true });
  io.out(removed ? '已从 DeepSeek Harness 桌面端移除，重开 DSH 后生效' : '本来就没装');
  return 0;
}

class AttachRejected extends Error {}

/**
 * lmss attach <id>：attach-spec（409 即退出）→ 连 WS /ws/attach/:id 并【等到 accepted 确认帧】→
 * 在 spec.cwd 下注入 LMSS_CHILD=1 以继承 stdio 启动真实 .exe 原生 CLI → 断连后台自动重连（绝不干扰原生 CLI）→
 * 原生 CLI 退出后关闭长连接并以其退出码安静退出。
 */
async function attach(args: string[], io: CliIo): Promise<number> {
  if (!args[0]) {
    io.err('用法：lmss attach <task_id>');
    return 2;
  }
  const id = normalizeTaskId(args[0]);
  const rt = await liveRuntime();
  if (!rt) {
    io.err('「让我看看」未运行，请先执行 lmss start');
    return 1;
  }
  const specRes = await fetch(`http://127.0.0.1:${rt.port}/api/tasks/${id}/attach-spec`, {
    headers: { Authorization: `Bearer ${rt.masterToken}` },
    signal: AbortSignal.timeout(10_000),
  });
  const spec = (await specRes.json().catch(() => ({}))) as {
    error?: string;
    cwd?: string;
    exe?: string;
    args?: string[];
    env_extra?: Record<string, string>;
  };
  if (!specRes.ok) {
    io.err(`无法接手 #${id}：${spec.error ?? `HTTP ${specRes.status}`}`);
    return 1;
  }
  if (!spec.exe || !/^([a-zA-Z]:[\\/]|\\\\).+\.exe$/i.test(spec.exe) || !spec.cwd || !Array.isArray(spec.args)) {
    io.err('Daemon 下发的接手参数不合法（必须是真实 .exe 绝对路径）');
    return 1;
  }

  let conn: WebSocket;
  try {
    conn = await connectAttach(rt, id);
  } catch (err) {
    io.err(`无法接手 #${id}：${(err as Error).message}`);
    return 1;
  }

  let childExited = false;
  let gaveUp = false;
  let reconnectTimer: NodeJS.Timeout | undefined;
  const scheduleReconnect = (): void => {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(reconnect, ATTACH_RECONNECT_MS);
  };
  const keepConnected = (ws: WebSocket): void => {
    ws.on('close', () => {
      if (!childExited && !gaveUp) scheduleReconnect();
    });
  };
  // Daemon 重启 / 停机：后台安静重连（每次现读 runtime.json，端口与令牌可能已变），绝不往原生 CLI 的终端里打印
  const reconnect = async (): Promise<void> => {
    if (childExited || gaveUp) return;
    try {
      const cur = await readRuntimeInfo();
      if (!cur) throw new Error('not running');
      conn = await connectAttach(cur, id);
      keepConnected(conn);
    } catch (err) {
      if (err instanceof AttachRejected) gaveUp = true; // 重连窗口已过或已被别处接管：不再打扰
      else if (!childExited) scheduleReconnect();
    }
  };
  keepConnected(conn);

  process.on('SIGINT', () => undefined); // Ctrl+C 交给原生 CLI 处理，attach 本身不退出
  const child = spawn(spec.exe, spec.args, {
    cwd: spec.cwd,
    env: buildCleanChildEnv(process.env, spec.env_extra ?? {}),
    stdio: openConsoleStdio(Boolean(process.stdin.isTTY), Boolean(process.stdout.isTTY)),
    windowsHide: false,
  });
  const code = await new Promise<number>((resolve) => {
    child.once('error', (err) => {
      io.err(`启动原生 CLI 失败：${err.message}`);
      resolve(1);
    });
    child.once('exit', (c) => resolve(c ?? 0));
  });
  childExited = true;
  clearTimeout(reconnectTimer); // 原生 CLI 退出后不再等待重连定时器，attach 立刻退出
  conn.close(1000, 'native cli exited');
  return code;
}

/** 连 WS /ws/attach/:id，等到 {"type":"accepted"} 才算成功；被拒（409 / 4409）抛 AttachRejected。 */
function connectAttach(rt: RuntimeInfo, id: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${rt.port}/ws/attach/${id}`, { headers: { Authorization: `Bearer ${rt.masterToken}` } });
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error('等待 Daemon 确认超时')), ATTACH_ACCEPT_TIMEOUT_MS);
    ws.on('unexpected-response', (_req, res) => {
      fail(res.statusCode === 409 ? new AttachRejected('任务当前不在接手中，或已有接手终端连着') : new Error(`HTTP ${res.statusCode}`));
    });
    ws.on('message', (data) => {
      let msg: { type?: string } = {};
      try {
        msg = JSON.parse(String(data)) as { type?: string };
      } catch {
        /* 忽略非 JSON */
      }
      if (msg.type === 'accepted' && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(ws);
      }
    });
    ws.on('close', (code, reason) => fail(code === 4409 ? new AttachRejected(String(reason)) : new Error(`连接被关闭（${code}）`)));
    ws.on('error', (err) => fail(err));
  });
}

/** lmss watch：游标长轮询，收到事件打印 JSON 后退出 0；游标过期退出 3；超出 --timeout 退出 124。 */
async function watch(args: string[], io: CliIo): Promise<number> {
  let taskId: string | undefined;
  let owner: string | undefined;
  let afterSeq = 0;
  let timeoutSec: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const next = (): string => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} 缺少参数值`);
      return v;
    };
    if (a === '--owner') owner = next();
    else if (a === '--after-seq') afterSeq = nonNegInt(next(), '--after-seq');
    else if (a === '--timeout') timeoutSec = nonNegInt(next(), '--timeout');
    else if (!a.startsWith('--') && taskId === undefined) taskId = normalizeTaskId(a);
    else throw new Error(`未知参数：${a}`);
  }
  if (!taskId && !owner) {
    io.err('用法：lmss watch <task_id> | --owner <token> [--after-seq <n>] [--timeout <秒>]');
    return 2;
  }
  const deadline = timeoutSec === undefined ? Infinity : Date.now() + timeoutSec * 1000;
  for (;;) {
    const rt = await liveRuntime();
    if (!rt) {
      io.err('「让我看看」未运行，请先执行 lmss start');
      return 1;
    }
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    const q = new URLSearchParams({ after_seq: String(afterSeq), timeout_seconds: String(Math.min(WATCH_POLL_SEC, remaining)) });
    if (taskId) q.set('task_ids', taskId);
    if (owner) q.set('owner_token', owner);
    const r = (await api(rt, 'GET', `/api/events/wait?${q.toString()}`)) as { status: string; last_seq?: number; events?: unknown[] };
    if (r.status === 'ok') {
      io.out(JSON.stringify(r));
      return 0;
    }
    if (r.status === 'cursor_expired') {
      io.out(JSON.stringify(r));
      return 3;
    }
    afterSeq = r.last_seq ?? afterSeq;
    if (Date.now() >= deadline) {
      io.err('等待超时，没有新事件');
      return 124;
    }
  }
}

function nonNegInt(raw: string, name: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${name} 必须是非负整数：${raw}`);
  return n;
}

/** runtime.json 存在且健康检查通过才算在运行。 */
async function liveRuntime(): Promise<RuntimeInfo | null> {
  const rt = await readRuntimeInfo();
  return rt && (await isHealthy(rt)) ? rt : null;
}

async function isHealthy(rt: RuntimeInfo): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${rt.port}/api/health`, {
      headers: { Authorization: `Bearer ${rt.masterToken}` },
      signal: AbortSignal.timeout(2000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function api(rt: RuntimeInfo, method: 'GET' | 'POST', p: string): Promise<unknown> {
  const r = await fetch(`http://127.0.0.1:${rt.port}${p}`, {
    method,
    headers: { Authorization: `Bearer ${rt.masterToken}` },
    signal: AbortSignal.timeout(60_000),
  });
  const json = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(typeof json.error === 'string' ? json.error : `HTTP ${r.status}`);
  return json;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

if (/[\\/]cli[\\/]index\.js$/.test(process.argv[1] ?? '')) {
  process.exitCode = await runCli(process.argv.slice(2));
}
