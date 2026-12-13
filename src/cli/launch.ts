// Layer 5：供原生启动器 lmss.exe 调用的桌面启动状态机（node dist/cli/index.js launch）。
// 允许导入：../shared/types.js、../shared/paths.js、../infra/runtime-file.js、../infra/win-process.js。
//
// - 退出码约定（与 native/lmss.c 对齐）：
//   0  已在后台就绪或已由本进程拉起独立面板窗口
//   1  后台启动超时或失败（向 stdout 输出 LMSS_ERROR=... 与 LMSS_LOG_DIR=... 供 lmss.exe 弹窗引导）
//   2  命令行参数非法
//   10 已有独立面板窗口在线（必要时已通知其弹出接入向导），请求持有前台权的 lmss.exe 直接前置激活该窗口

import type { RuntimeInfo } from '../shared/types.js';
import { resolveDataDir } from '../shared/paths.js';
import { readRuntimeInfo } from '../infra/runtime-file.js';
import {
  openPanelWindow,
  resolveInstallLayout,
  spawnDetachedDaemonViaGuard,
  type InstallLayout,
} from '../infra/win-process.js';

export const CLI_EXIT_FOCUS_WINDOW = 10;
const DEFAULT_LAUNCH_WAIT_MS = 20_000;
const DEFAULT_POLL_INTERVAL_MS = 200;

export interface LaunchIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface LaunchDeps {
  dataDir?: string;
  entryJs?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  liveRuntime?: (dataDir: string) => Promise<RuntimeInfo | null>;
  spawnDaemon?: (layout: InstallLayout) => Promise<{ pid: number; breakawaySucceeded: boolean }>;
  fetchSummary?: (rt: RuntimeInfo) => Promise<{ wizard_done: boolean }>;
  requestPanelOpen?: (
    rt: RuntimeInfo,
    opts: { setup: boolean; openLocally: boolean },
  ) => Promise<string>;
  openWindow?: (url: string) => 'app' | 'browser';
  sleep?: (ms: number) => Promise<void>;
}

export async function runLaunch(
  args: string[],
  io: LaunchIo,
  deps: LaunchDeps = {},
): Promise<number> {
  let background = false;
  let setup = false;
  let windowFound = false;

  for (const arg of args) {
    if (arg === '--background') background = true;
    else if (arg === '--setup') setup = true;
    else if (arg === '--window-found') windowFound = true;
    else {
      io.err(`未知参数：${arg}`);
      return 2;
    }
  }

  const dataDir = deps.dataDir ?? resolveDataDir();
  const checkLive = deps.liveRuntime ?? defaultLiveRuntime;
  const spawnDaemon =
    deps.spawnDaemon ??
    ((layout: InstallLayout) =>
      spawnDetachedDaemonViaGuard(layout.jobGuardExe, layout.nodeExe, layout.daemonEntryJs));
  const fetchSummary = deps.fetchSummary ?? defaultFetchSummary;
  const requestOpen = deps.requestPanelOpen ?? defaultRequestPanelOpen;
  const openWin = deps.openWindow ?? ((url: string) => openPanelWindow(url));
  const sleep = deps.sleep ?? defaultSleep;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_LAUNCH_WAIT_MS;
  const pollMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  // 1. 确保 Daemon 在线（并发拉起时不强锁 childPid，任意赢家健康在线即接受）
  let rt = await checkLive(dataDir);
  if (!rt) {
    const layout = resolveInstallLayout(deps.entryJs ?? process.argv[1]);
    try {
      await spawnDaemon(layout);
    } catch (err) {
      io.out(`LMSS_ERROR=启动「让我看看」后台服务失败：${(err as Error).message}`);
      io.out(`LMSS_LOG_DIR=${dataDir}`);
      return 1;
    }

    const startAt = Date.now();
    for (;;) {
      rt = await checkLive(dataDir);
      if (rt) break;
      if (Date.now() - startAt >= timeoutMs) break;
      await sleep(pollMs);
    }

    if (!rt) {
      io.out('LMSS_ERROR=启动「让我看看」后台服务超时（端口可能被占用）');
      io.out(`LMSS_LOG_DIR=${dataDir}`);
      return 1;
    }
  }

  // 2. 开机自启等后台静默启动：进托盘即结束，绝不弹窗
  if (background) {
    return 0;
  }

  // 3. 前台打开面板或接入向导
  try {
    const summary = await fetchSummary(rt);
    const wizardDone = Boolean(summary.wizard_done);
    const baseUrl = `http://127.0.0.1:${rt.port}/`;
    const setupUrl = `${baseUrl}?setup=1`;

    if (setup) {
      const result = await requestOpen(rt, { setup: true, openLocally: true });
      if (result === 'reused' && windowFound) {
        return CLI_EXIT_FOCUS_WINDOW;
      }
      openWin(setupUrl);
      return 0;
    }

    if (windowFound) {
      if (!wizardDone) {
        const result = await requestOpen(rt, { setup: true, openLocally: true });
        if (result === 'reused') {
          return CLI_EXIT_FOCUS_WINDOW;
        }
        openWin(setupUrl);
        return 0;
      }
      return CLI_EXIT_FOCUS_WINDOW;
    }

    openWin(wizardDone ? baseUrl : setupUrl);
    return 0;
  } catch (err) {
    io.out(`LMSS_ERROR=打开「让我看看」面板失败：${(err as Error).message}`);
    io.out(`LMSS_LOG_DIR=${dataDir}`);
    return 1;
  }
}

async function defaultLiveRuntime(dataDir: string): Promise<RuntimeInfo | null> {
  const rt = await readRuntimeInfo(dataDir);
  if (!rt) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${rt.port}/api/health`, {
      headers: { Authorization: `Bearer ${rt.masterToken}` },
      signal: AbortSignal.timeout(2000),
    });
    return res.ok ? rt : null;
  } catch {
    return null;
  }
}

async function defaultFetchSummary(rt: RuntimeInfo): Promise<{ wizard_done: boolean }> {
  const res = await fetch(`http://127.0.0.1:${rt.port}/api/setup/summary`, {
    headers: { Authorization: `Bearer ${rt.masterToken}` },
    signal: AbortSignal.timeout(5000),
  });
  const json = (await res.json().catch(() => ({}))) as { wizard_done?: unknown; error?: unknown };
  if (!res.ok) {
    throw new Error(typeof json.error === 'string' ? json.error : `HTTP ${res.status}`);
  }
  return { wizard_done: Boolean(json.wizard_done) };
}

async function defaultRequestPanelOpen(
  rt: RuntimeInfo,
  opts: { setup: boolean; openLocally: boolean },
): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${rt.port}/api/panel/open`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${rt.masterToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ setup: opts.setup, open_locally: opts.openLocally }),
    signal: AbortSignal.timeout(5000),
  });
  const json = (await res.json().catch(() => ({}))) as { result?: unknown; error?: unknown };
  if (!res.ok) {
    throw new Error(typeof json.error === 'string' ? json.error : `HTTP ${res.status}`);
  }
  return typeof json.result === 'string' ? json.result : '';
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
