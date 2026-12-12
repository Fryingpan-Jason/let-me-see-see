// Layer 5：Daemon HTTP 门面的公共类型与地址工具（依赖注入入参、服务器返回类型、状态页地址）。
// 允许导入：node:http（仅类型）、../shared/harnesses.js（仅类型）、../infra/security.js（仅类型）、../store/*（仅类型）、
//           ../core/task-manager.js（仅类型）、../setup/setup-service.js（仅类型）、../setup/update-service.js（仅类型）。
//
// - 只放类型与 statusUrl：不含任何运行时状态，所有 daemon 内部模块都可以放心导入，不会形成环。

import type http from 'node:http';
import type { HostId } from '../shared/harnesses.js';
import type { LocalAuthGuard } from '../infra/security.js';
import type { ConfigStore } from '../store/config-store.js';
import type { EventStore } from '../store/event-store.js';
import type { RegistryStore } from '../store/registry-store.js';
import type { StopReport, TaskManager } from '../core/task-manager.js';
import type { SetupOptions, SetupReport } from '../setup/setup-service.js';
import type { StartUpdateResult, UpdateSnapshot } from '../setup/update-service.js';

export interface DaemonUpdateController {
  getSnapshot(): UpdateSnapshot;
  checkForUpdate(opts?: { manual?: boolean }): Promise<UpdateSnapshot>;
  startUpdate(opts?: { force?: boolean }): Promise<StartUpdateResult>;
  dismissWhatsNew(): Promise<UpdateSnapshot>;
}

export interface SetupSummary {
  wizardDone: boolean;
  connectedHosts: HostId[];
}

export interface HttpServerDeps {
  port: number;
  startedAt: string;
  guard: LocalAuthGuard;
  tm: TaskManager;
  registry: RegistryStore;
  events: EventStore;
  config: ConfigStore;
  /** 面板构建产物目录（dist/mcp-app）；首页 / 与 /panel 读其中的 panel.html。 */
  appRoot: string;
  /** 数据目录（供 /api/setup/* 与向导状态读取）。 */
  dataDir?: string;
  /** 可选：测试注入的 SetupOptions（隔离 homeDir / env / cliRunner / processLister，绝不碰宿主机真实配置）。 */
  setupOpts?: SetupOptions;
  /** 可选：读取向导完成态与已接入主控摘要（main 注入 60s TTL 缓存）。 */
  getSetupSummary?: () => Promise<SetupSummary>;
  /** 可选：/api/setup/state 或 /api/setup/apply 拿到最新 SetupReport 后立即同步刷新摘要缓存。 */
  onSetupReport?: (report: SetupReport) => void;
  /** POST /api/daemon/stop：执行优雅停机并返回统计（不关 HTTP 服务）。 */
  onStopRequested: () => Promise<StopReport>;
  /** stop 的响应发完之后调用：关服务、清 runtime.json、退出进程。 */
  onStopResponded: () => void;
  log: (message: string) => void;
  /** 可选：入站连接守卫（main 注入 job-object.ProcessGroupGuard）。按客户端端口判定是否来自子代理进程组。 */
  childGuard?: { isChildConnection(remotePort: number | undefined): Promise<boolean> };
  /** 可选：用系统浏览器打开本机地址（main 注入 win-process.openUrlInBrowser；测试不传或传假函数，绝不弹窗）。 */
  openUiUrl?: (url: string) => void;
  /** 可选：用资源管理器打开本机目录（main 注入；测试只传假函数）。 */
  openDirectory?: (dirPath: string) => void;
  /** 可选：写 / 删开机自启项（main 注入真实注册表实现；测试只传假函数）。不传则无法打开开机自启。 */
  setLaunchAtLogin?: (enabled: boolean) => Promise<void>;
  /** 可选：自动更新与无感热升级控制器（main 注入 UpdateService）。 */
  updates?: DaemonUpdateController;
}

/** createHttpServer 的返回：HTTP 服务本体 + 停机时关闭全部 WebSocket。 */
export type LmssHttpServer = http.Server & { closeWebSockets(): void };

export function statusUrl(port: number): string {
  return `http://127.0.0.1:${port}/`;
}
