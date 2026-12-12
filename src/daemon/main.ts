// Layer 5：Daemon 启动开关——零写盘抢占端口防双开竞态、装好所有组件、恢复断电前状态、老用户向导状态无感迁移、写 runtime.json、听关闭信号体面收尾。
// 允许导入：../shared/harnesses.js、../shared/paths.js、../infra/runtime-file.js、../infra/config-file.js、../infra/security.js、
//           ../infra/win-process.js、../infra/win-host.js、../store/*、../core/task-manager.js、../setup/setup-service.js、
//           ../setup/update-service.js、./http-types.js（仅类型）、./http-server.js、../infra/atomic-fs.js（写 daemon.log）、../infra/job-object.js（入站连接进程组守卫）。
//
// 由 `lmss.exe` / `lmss start` 经 job-guard --detach-launch 独立拉起：stdio 全指向 NUL，所以一律写 daemon.log，禁止 console 输出。
// 端口：config.json 的 port，可用 LMSS_PORT 覆写（只读 process.env，绝不修改）。

import { HARNESS_IDS, type HarnessId } from '../shared/harnesses.js';
import { resolveDataDir, resolveDataFiles } from '../shared/paths.js';
import { clearRuntimeInfo, readRuntimeInfo, writeRuntimeInfo } from '../infra/runtime-file.js';
import { readConfiguredPort } from '../infra/config-file.js';
import { LocalAuthGuard } from '../infra/security.js';
import { detectHarnessExe, launchTrayIcon, openDirectoryInExplorer, openPanelWindow, resolveInstallLayout, setLaunchAtLogin } from '../infra/win-process.js';
import { readFreshLookupEnv } from '../infra/win-host.js';
import { appendJsonLineSerialized } from '../infra/atomic-fs.js';
import { observeJobs, ProcessGroupGuard } from '../infra/job-object.js';
import { ConfigStore } from '../store/config-store.js';
import { EventStore } from '../store/event-store.js';
import { RegistryStore } from '../store/registry-store.js';
import { TaskManager, type StopReport, type TaskManagerDeps } from '../core/task-manager.js';
import { ensureLegacySetupState, type SetupOptions } from '../setup/setup-service.js';
import { UpdateService, type UpdateServiceOptions } from '../setup/update-service.js';
import type { DaemonUpdateController } from './http-types.js';
import { attachHttpServer, createPlaceholderHttpServer, createSetupSummaryCache, statusUrl, type LmssHttpServer } from './http-server.js';

export interface DaemonHandle {
  port: number;
  pid: number;
  /** 优雅停机：关闭全部后台进程、落位状态、关 HTTP、清 runtime.json。不退出进程（由调用方决定）。 */
  stop(): Promise<StopReport>;
}

/** 碰用户桌面与系统的三个动作；整组可替换或关闭（测试绝不弹浏览器、绝不放托盘图标、绝不改注册表）。 */
export interface DesktopIntegration {
  openUiUrl(url: string): void;
  openDirectory?(dirPath: string): void;
  launchTray(info: { parentPid: number; port: number }): void;
  setLaunchAtLogin(enabled: boolean): Promise<void>;
}

export interface StartDaemonOptions {
  dataDir?: string;
  appRoot?: string;
  /** 进程级收尾（真正的 Daemon 里是 process.exit）；测试里传空函数。 */
  exit?: (code: number) => void;
  /** 默认关闭；只有独立进程入口传 'system' 用真实实现。测试传假实现。 */
  desktop?: DesktopIntegration | 'system' | null;
  /** 是否在启动后后台异步刷新模型缓存（如 `agy models`）；默认仅真实桌面 Daemon（desktop === 'system'）开启，测试不触发慢子进程。 */
  refreshModels?: boolean;
  /** 首次启动且配置未显式指定 enabledHarnesses 时是否自动探测本机已装的子代理；默认仅真实桌面 Daemon（desktop === 'system'）开启。 */
  detectHarnesses?: boolean | (() => HarnessId[]);
  /** 可选：测试注入的 SetupOptions（隔离 homeDir / env / cliRunner / processLister，避免单测扫真实宿主机）。 */
  setupOpts?: SetupOptions;
  /** 可选：测试注入的适配器工厂（隔离外部 CLI 进程）。 */
  getAdapter?: TaskManagerDeps['getAdapter'];
  /** 可选：自动更新服务配置覆写、自定义控制器，或传 null 禁用更新服务。 */
  updates?: Partial<UpdateServiceOptions> | DaemonUpdateController | null;
  /** 是否启动后台自动检查更新定时器；默认仅真实桌面 Daemon（desktop === 'system'）开启，确保单测与 E2E 测试零外网请求。 */
  enableUpdateScheduler?: boolean;
}

function isDaemonUpdateController(v: unknown): v is DaemonUpdateController {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as DaemonUpdateController).getSnapshot === 'function' &&
    typeof (v as DaemonUpdateController).checkForUpdate === 'function' &&
    typeof (v as DaemonUpdateController).startUpdate === 'function' &&
    typeof (v as DaemonUpdateController).dismissWhatsNew === 'function'
  );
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
    throw new Error(`「让我看看」已在运行（pid ${existing.pid}，端口 ${existing.port}）`);
  }

  // 零写盘先占端口：抢不到端口（如并发双开遇 EADDRINUSE）时绝不写 config.json / registry.json / events.jsonl
  const port = await readConfiguredPort(dataDir, process.env);
  const rawServer = createPlaceholderHttpServer();
  await new Promise<void>((resolve, reject) => {
    const onListenError = (err: NodeJS.ErrnoException): void => {
      const msg =
        err.code === 'EADDRINUSE'
          ? `端口 ${port} 已被占用，Daemon 退出`
          : `端口 ${port} 监听失败（${err.code ?? err.message}），Daemon 退出`;
      void writeLog(msg).finally(() => reject(err));
    };
    rawServer.once('error', onListenError);
    rawServer.listen(port, '127.0.0.1', () => {
      rawServer.off('error', onListenError);
      resolve();
    });
  });

  let tm: TaskManager | undefined;
  let updateService: UpdateService | undefined;
  let childGuard: ProcessGroupGuard | undefined;
  let unobserveJobs: (() => void) | undefined;
  let server: LmssHttpServer | undefined;

  try {
    const config = new ConfigStore(files.config);
    await config.load();
    const hadExplicitBeforeBoot = config.hasExplicitEnabledHarnesses();
    const shouldDetect = opts.detectHarnesses ?? opts.desktop === 'system';
    if (!hadExplicitBeforeBoot && Boolean(shouldDetect)) {
      const detected =
        typeof opts.detectHarnesses === 'function'
          ? opts.detectHarnesses()
          : (() => {
              const freshEnv = readFreshLookupEnv(process.env);
              return HARNESS_IDS.filter((id) => detectHarnessExe(id, freshEnv).found);
            })();
      await config.patch({ enabledHarnesses: detected });
      log(`首次启动自动探测已安装子代理：[${detected.join(', ')}]`);
    }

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

    const layout = resolveInstallLayout(process.argv[1]);
    const desktop = opts.desktop === 'system' ? realDesktop(layout, dataDir, log) : (opts.desktop ?? null);

    tm = new TaskManager({
      registry,
      events,
      config,
      log,
      modelsCachePath: files.modelsCache,
      ...(opts.getAdapter ? { getAdapter: opts.getAdapter } : {}),
    });
    await tm.recoverAfterRestart();

    // 老用户无感迁移：已有任务或启动前已显式写过 enabledHarnesses 时回填 setup-state.json（空 dataDir 单测零外部探测）
    const hasTasks = registry.listTasks({ limit: 1 }).tasks.length > 0;
    if (hasTasks || hadExplicitBeforeBoot) {
      await ensureLegacySetupState({
        dataDir,
        ...opts.setupOpts,
        hasTasks,
        useFreshPath:
          opts.setupOpts?.useFreshPath ?? (opts.setupOpts?.env === undefined && opts.desktop === 'system'),
      });
    }

    const summaryCache = createSetupSummaryCache({
      dataDir,
      ...(opts.setupOpts ? { setupOpts: opts.setupOpts } : {}),
      scanHosts: opts.desktop === 'system' || opts.setupOpts !== undefined,
    });

    let updatesController: DaemonUpdateController | undefined;
    if (opts.updates !== null) {
      if (isDaemonUpdateController(opts.updates)) {
        updatesController = opts.updates;
        if (opts.updates instanceof UpdateService) {
          updateService = opts.updates;
          await updateService.init();
        }
      } else {
        updateService = new UpdateService({
          dataDir,
          layout,
          getAutoCheck: () => config.get().autoCheckUpdates,
          countActiveTasks: () =>
            registry
              .listTasks({ limit: 500, excludeArchived: true })
              .tasks.filter((t) => t.state === 'starting' || t.state === 'working' || t.state === 'handing_off')
              .length,
          log,
          ...opts.updates,
        });
        await updateService.init();
        updatesController = updateService;
      }
    }

    const guard = new LocalAuthGuard(port);
    const startedAt = new Date().toISOString();
    // 子代理笼子的生灭自动同步给连接守卫；没有活动笼子时不启动任何辅助进程
    childGuard = new ProcessGroupGuard({ port, log });
    unobserveJobs = observeJobs(childGuard);

    let stopping: Promise<StopReport> | null = null;
    const activeTm = tm;
    const stopTasks = (): Promise<StopReport> => (stopping ??= activeTm.gracefulStopAll());

    let finalized: Promise<void> | null = null;
    const activeGuard = childGuard;
    const activeUnobserve = unobserveJobs;
    const activeUpdateService = updateService;
    const finalize = (): Promise<void> =>
      (finalized ??= (async () => {
        activeUpdateService?.stopScheduler();
        await stopTasks();
        server?.closeWebSockets(); // attach 端收到 1001 后在后台重连、不打扰原生 CLI；状态页显示“已断开”
        await new Promise<void>((r) => {
          rawServer.close(() => r());
          rawServer.closeAllConnections();
        });
        activeUnobserve();
        activeGuard.close();
        await clearRuntimeInfo(dataDir);
        await writeLog('let-me-see-see Daemon 已停止'); // 退出前必须真正落盘
      })());

    server = attachHttpServer(rawServer, {
      port,
      startedAt,
      guard,
      tm,
      registry,
      events,
      config,
      dataDir,
      ...(opts.setupOpts ? { setupOpts: opts.setupOpts } : {}),
      getSetupSummary: () => summaryCache.get(),
      onSetupReport: (report) => summaryCache.updateFromReport(report),
      ...(updatesController ? { updates: updatesController } : {}),
      childGuard,
      appRoot: opts.appRoot ?? layout.appRoot,
      onStopRequested: async () => {
        log('收到 lmss stop，开始优雅停机');
        return stopTasks();
      },
      ...(desktop
        ? {
            openUiUrl: (url: string) => desktop.openUiUrl(url),
            setLaunchAtLogin: (on: boolean) => desktop.setLaunchAtLogin(on),
            ...(desktop.openDirectory ? { openDirectory: (dir: string) => desktop.openDirectory!(dir) } : {}),
          }
        : {}),
      onStopResponded: () => {
        void finalize().then(() => exit(0));
      },
      log,
    });

    await writeRuntimeInfo({ pid: process.pid, port, masterToken: guard.getMasterToken(), startedAt }, dataDir);
    log(`let-me-see-see Daemon 已启动：${statusUrl(port)}（数据目录 ${dataDir}）`);

    // 后台刷新模型清单缓存（如 `agy models` 需 ~7s），绝不阻塞 Daemon 启动与 MCP 冷启动
    if (opts.refreshModels ?? opts.desktop === 'system') {
      void tm.refreshModelCatalog().catch((err: Error) => log(`后台刷新模型清单失败（不影响使用）：${err.message}`));
    }

    // 仅真实桌面运行（或显式开启）才启动后台 24h 自动检查更新定时器，确保单测与 E2E 测试绝不偷偷发外网请求
    if (updateService && (opts.enableUpdateScheduler ?? opts.desktop === 'system')) {
      updateService.startScheduler();
    }

    // runtime.json 已写好，托盘的「退出」才能经 lmss stop 找到本进程；托盘失败绝不影响 Daemon
    try {
      desktop?.launchTray({ parentPid: process.pid, port });
    } catch (err) {
      log(`系统托盘启动失败（不影响使用）：${(err as Error).message}`);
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
  } catch (err) {
    updateService?.stopScheduler();
    tm?.clearAllTimers();
    server?.closeWebSockets();
    unobserveJobs?.();
    childGuard?.close();
    rawServer.closeAllConnections();
    await new Promise<void>((r) => rawServer.close(() => r()));
    throw err;
  }
}

function realDesktop(
  layout: ReturnType<typeof resolveInstallLayout>,
  dataDir: string,
  log: (message: string) => void,
): DesktopIntegration {
  const trayFailed = (why: string): void => log(`系统托盘启动失败（不影响使用）：${why}`);
  return {
    openUiUrl: (url) => void openPanelWindow(url),
    openDirectory: (dirPath) => openDirectoryInExplorer(dirPath),
    setLaunchAtLogin: (enabled) => setLaunchAtLogin(enabled, layout),
    launchTray: ({ parentPid, port }) => {
      const started = launchTrayIcon(
        { trayExe: layout.trayExe, parentPid, port, nodeExe: layout.nodeExe, cliEntryJs: layout.cliEntryJs, dataDir },
        (err) => trayFailed(err.message),
      );
      if (!started) trayFailed(`缺少 ${layout.trayExe}（运行 scripts/build-job-guard.ps1 编译）`);
    },
  };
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

  // LMSS_NO_DESKTOP=1：跑真实 Daemon 但不碰桌面与注册表（CLI 端到端测试用）
  startDaemon({ dataDir, desktop: process.env.LMSS_NO_DESKTOP === '1' ? null : 'system' })
    .then((daemon) => {
      const onSignal = (): void => {
        void daemon.stop().then(() => process.exit(0));
      };
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(sig, onSignal);
    })
    .catch((err) => fatal('Daemon 启动失败', err));
}
