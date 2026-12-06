// 蓝图 #22 · Layer 5：Daemon 启动开关——装好所有组件、恢复断电前状态、写 runtime.json、听关闭信号体面收尾。
// 允许导入：../shared/paths.js、../infra/runtime-file.js、../infra/security.js、../infra/win-process.js、../store/*、
//           ../core/task-manager.js、./http-server.js、../infra/atomic-fs.js（S5 新增：写 daemon.log，评审包已注明）。
//
// 由 `agenthub start` 经 job-guard --detach-launch 独立拉起：stdio 全指向 NUL，所以一律写 daemon.log，禁止 console 输出。
// 端口：config.json 的 port，可用 AGENTHUB_PORT 覆写（只读 process.env，绝不修改）。

import { resolveDataDir, resolveDataFiles } from '../shared/paths.js';
import { clearRuntimeInfo, readRuntimeInfo, writeRuntimeInfo } from '../infra/runtime-file.js';
import { LocalAuthGuard } from '../infra/security.js';
import { resolveInstallLayout } from '../infra/win-process.js';
import { appendJsonLineSerialized } from '../infra/atomic-fs.js';
import { ConfigStore } from '../store/config-store.js';
import { EventStore } from '../store/event-store.js';
import { RegistryStore } from '../store/registry-store.js';
import { TaskManager, type StopReport } from '../core/task-manager.js';
import { createHttpServer, statusUrl } from './http-server.js';

export interface DaemonHandle {
  port: number;
  pid: number;
  /** 优雅停机：关闭全部后台进程、落位状态、关 HTTP、清 runtime.json。不退出进程（由调用方决定）。 */
  stop(): Promise<StopReport>;
}

export interface StartDaemonOptions {
  dataDir?: string;
  webRoot?: string;
  /** 进程级收尾（真正的 Daemon 里是 process.exit）；测试里传空函数。 */
  exit?: (code: number) => void;
}

export async function startDaemon(opts: StartDaemonOptions = {}): Promise<DaemonHandle> {
  const dataDir = opts.dataDir ?? resolveDataDir();
  const files = resolveDataFiles(dataDir);
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const writeLog = (message: string): Promise<void> =>
    appendJsonLineSerialized(files.daemonLog, { t: new Date().toISOString(), pid: process.pid, msg: message }).catch(() => undefined);
  const log = (message: string): void => void writeLog(message);

  // 单实例：已有存活 Daemon 就不再启动第二个
  const existing = await readRuntimeInfo(dataDir);
  if (existing && (await isHealthy(existing.port, existing.masterToken))) {
    throw new Error(`AgentHub 已在运行（pid ${existing.pid}，端口 ${existing.port}）`);
  }

  const config = new ConfigStore(files.config);
  await config.load();
  const registry = new RegistryStore(files.registry);
  await registry.load();
  const events = new EventStore({
    eventsPath: files.events,
    metaPath: files.eventsMeta,
    retention: () => {
      const c = config.get();
      return { maxTotal: c.eventRetentionMaxTotal, days: c.eventRetentionDays };
    },
  });
  await events.load();

  const tm = new TaskManager({ registry, events, config, log });
  await tm.recoverAfterRestart();

  const port = parsePort(process.env.AGENTHUB_PORT) ?? config.get().port;
  const guard = new LocalAuthGuard(port);
  const startedAt = new Date().toISOString();

  let stopping: Promise<StopReport> | null = null;
  const stopTasks = (): Promise<StopReport> => (stopping ??= tm.gracefulStopAll());

  const server = createHttpServer({
    port,
    startedAt,
    guard,
    tm,
    registry,
    events,
    config,
    webRoot: opts.webRoot ?? resolveInstallLayout(process.argv[1]).webRoot,
    onStopRequested: async () => {
      log('收到 agenthub stop，开始优雅停机');
      return stopTasks();
    },
    onStopResponded: () => {
      void finalize().then(() => exit(0));
    },
    log,
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  await writeRuntimeInfo({ pid: process.pid, port, masterToken: guard.getMasterToken(), startedAt }, dataDir);
  log(`AgentHub Daemon 已启动：${statusUrl(port)}（数据目录 ${dataDir}）`);

  let finalized: Promise<void> | null = null;
  function finalize(): Promise<void> {
    return (finalized ??= (async () => {
      await stopTasks();
      server.closeWebSockets(); // attach 端收到 1001 后在后台重连、不打扰原生 CLI；状态页显示“已断开”
      await new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      });
      await clearRuntimeInfo(dataDir);
      await writeLog('AgentHub Daemon 已停止'); // 退出前必须真正落盘
    })());
  }

  return {
    port,
    pid: process.pid,
    async stop() {
      const report = await stopTasks();
      await finalize();
      return report;
    },
  };
}

function parsePort(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error(`AGENTHUB_PORT 必须是 1024–65535 的整数：${raw}`);
  return n;
}

async function isHealthy(port: number, token: string): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

// ───────────────────────────── 作为独立进程运行时的入口 ─────────────────────────────

function isEntryPoint(): boolean {
  return /[\\/]daemon[\\/]main\.js$/.test(process.argv[1] ?? '');
}

if (isEntryPoint()) {
  const dataDir = resolveDataDir();
  const logFile = resolveDataFiles(dataDir).daemonLog;
  const fatal = (what: string, err: unknown): void => {
    const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
    void appendJsonLineSerialized(logFile, { t: new Date().toISOString(), pid: process.pid, msg: `${what}：${msg}` })
      .catch(() => undefined)
      .finally(() => process.exit(1));
  };
  process.on('uncaughtException', (err) => fatal('未捕获异常，Daemon 退出', err));
  process.on('unhandledRejection', (err) => fatal('未处理的 Promise 拒绝，Daemon 退出', err));

  startDaemon({ dataDir })
    .then((daemon) => {
      const onSignal = (): void => {
        void daemon.stop().then(() => process.exit(0));
      };
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(sig, onSignal);
    })
    .catch((err) => fatal('Daemon 启动失败', err));
}
