// 蓝图 #24 · Layer 5：给人在终端敲的 agenthub 命令。
// 允许导入：node:child_process、ws、../shared/types.js、../shared/paths.js、../infra/runtime-file.js、../infra/win-process.js
// （绝不导入 registry-store 或 adapters）。
//
// 第一件事先查 AGENTHUB_CHILD=1：是子代理就拦下除 --version / --help 外的全部子命令（decisions 第 19 行）。
// S5：start / stop / ui；S6：attach / watch。

import type { RuntimeInfo } from '../shared/types.js';
import { resolveDataDir, resolveDataFiles } from '../shared/paths.js';
import { readRuntimeInfo } from '../infra/runtime-file.js';
import { openUrlInBrowser, resolveInstallLayout, spawnDetachedDaemonViaGuard } from '../infra/win-process.js';

export const CLI_VERSION = '0.1.0';
const START_WAIT_MS = 15_000;
const STOP_WAIT_MS = 10_000;

const HELP = `AgentHub ${CLI_VERSION} — 本机多 Harness 子代理底座

用法：
  agenthub start          启动后台 Daemon（唯一启动入口；已在运行则提示）
  agenthub stop           优雅关闭全部后台子代理并停止 Daemon（接手中的原生终端不受影响）
  agenthub ui             在默认浏览器登录并打开本地状态页
  agenthub attach <id>    （S6）接手任务：拉起官方原生 CLI
  agenthub watch ...      （S6）阻塞监听事件
  agenthub --version | --help`;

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
  if (process.env.AGENTHUB_CHILD === '1') {
    io.err('当前进程是 AgentHub 子代理（AGENTHUB_CHILD=1），禁止使用 agenthub 子命令（只允许 --version / --help）。');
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
      case 'attach':
      case 'watch':
        io.err(`agenthub ${cmd} 将在阶段 4 切片 S6 实现。`);
        return 2;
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
    io.out(`AgentHub 已在运行（pid ${running.pid}）：http://127.0.0.1:${running.port}/`);
    return 0;
  }
  const layout = resolveInstallLayout(process.argv[1]);
  const { pid, breakawaySucceeded } = await spawnDetachedDaemonViaGuard(layout.jobGuardExe, layout.nodeExe, layout.daemonEntryJs);
  const deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline) {
    const rt = await liveRuntime();
    if (rt && rt.pid === pid) {
      io.out(`AgentHub 已启动（pid ${pid}）：http://127.0.0.1:${rt.port}/`);
      io.out('在浏览器查看状态页请运行：agenthub ui');
      if (!breakawaySucceeded) {
        io.err('注意：未能脱离当前进程的 Job（DETACH_FALLBACK），后台程序可能随启动它的主控 App 一起关闭；建议在自己的终端里执行 agenthub start。');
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
    io.out('AgentHub 未运行。');
    return 0;
  }
  const r = (await api(rt, 'POST', '/api/daemon/stop')) as { graceful_closed: number; force_killed: number; remaining_pids: number[] };
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline && (await isHealthy(rt))) await sleep(200);
  io.out(`AgentHub 已停止：正常关闭 ${r.graceful_closed} 个，强制结束 ${r.force_killed} 个后台子代理。`);
  if (r.remaining_pids.length > 0) {
    io.err(`警告：仍有后台进程未退出：${r.remaining_pids.join(', ')}`);
    return 1;
  }
  return 0;
}

async function ui(io: CliIo): Promise<number> {
  const rt = await liveRuntime();
  if (!rt) {
    io.err('AgentHub 未运行，请先执行 agenthub start');
    return 1;
  }
  const { code } = (await api(rt, 'POST', '/api/auth/login-code')) as { code: string };
  openUrlInBrowser(`http://127.0.0.1:${rt.port}/auth/callback?code=${encodeURIComponent(code)}`);
  io.out(`已在默认浏览器打开状态页：http://127.0.0.1:${rt.port}/（登录有效期到 Daemon 下次重启）`);
  return 0;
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
