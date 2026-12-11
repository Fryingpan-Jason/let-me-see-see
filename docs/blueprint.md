# AgentHub 完整架构伪代码蓝图（阶段 3 编码前防屎山闸门）

状态：已审定（阶段 3 闸门已于 2026-12-06 通过；同步 S1–S7、2026-12-07 轻量化改造与 2026-12-08 面板方案 A，已由 `tests/architecture.test.ts` 自动化守卫）· 修订 2026-12-08  
配套文档：[design.md](./design.md)、[requirements.md](./requirements.md)  
TODO 勾选状态于 2026-12-10 对照代码与测试文件核对过。

> **阅读与编码硬规则（防屎山 4 条红线）**：
> 1. 每个文件都写死了**「允许导入白名单」**——严禁越界导入，保证 6 层架构全局无环；
> 2. **全仓禁止修改 `process.env`**（防止并发请求互相污染环境变量与账号）；
> 3. **单任务锁内严禁 `await` 任何外部耗时等待**（只做状态变更与落盘，等外部事件一律用定时器 + 回调重新进锁）；
> 4. **所有任务内部 ID 与 URL 一律用纯数字字符串**（如 `"1"`），`"#1"` 只作界面展示，MCP/CLI 兼容两种输入。

---

## Layer 0 · 纯类型与纯工具层（0 业务依赖，看懂这 3 个文件就懂全仓数据结构）

### 1. `src/shared/types.ts`
- **大白话**：全仓所有数据结构和消息格式的字典，前后端和 CLI 共用这一份。
- **允许导入**：无。
- **核心类型**：
  ```ts
  export type HarnessType = 'claude' | 'codex' | 'agy' | 'dsh';

  export type TaskState =
    | 'starting' | 'working' | 'idle'
    | 'paused_round_limit' | 'quota_exhausted'
    | 'handing_off' | 'takeover' | 'takeover_done'
    | 'detached' | 'failed';

  export type HubEventType =
    | 'turn_completed' | 'turn_failed' | 'handback_completed'
    | 'user_takeover' | 'user_detached' | 'claimed'
    | 'watchdog_timeout' | 'round_limit_reached' | 'quota_exhausted'
    | 'interrupted_by_restart' | 'interrupted_by_stop' | 'resumed_by_user' | 'human_message' | 'failed';

  export interface TaskRecord {
    id: string;                  // 纯数字字符串，如 "1"（展示时拼 "#1"）
    name: string;                // 可读短名，如 "codex-review"
    harness: HarnessType;
    profile: string;             // 默认 "default"
    cwd: string;
    model?: string;
    sessionId: string | null;    // 官方 session_id / thread_id
    ownerToken: string;
    ownerLabel?: string;
    parentTaskId: string | null;
    state: TaskState;
    detachMode: boolean;         // handing_off / takeover 退出后的目标态标记
    stalledWarning: boolean;     // 看门狗告警标记（不改变 working 状态）
    autoRounds: number;          // 无人值守连续往返轮数
    lastPrompt: string;          // 供 quota_exhausted [重试] 原样重发
    lastTurnSummary: string;
    lastError?: string;
    touchedFiles: string[];
    possibleConflicts: string[];
    createdAt: string;
    updatedAt: string;
    lastActivityAt: string;
  }

  export interface HubEvent {
    seq: number;                 // 全局单调递增
    taskId: string;              // 纯数字字符串 "1"
    ownerToken: string;
    type: HubEventType;
    timestamp: string;
    replyText?: string;
    truncated?: boolean;
    humanNote?: string;
    conflictFiles?: string[];
    error?: string;
  }

  export interface HubConfig {
    port: number;                      // 默认 43900
    authWrapperPrompt: string;         // 限定范围授权包装语（网页可改）
    watchdogMinutes: number;           // 默认 5
    autoRoundLimit: number;            // 默认 6
    idleRecycleMinutes: number;        // 默认 10
    defaultWaitTimeoutSec: number;     // 暂定 45
    handoffInterruptTimeoutSec: number;// 默认 10
    attachConnectTimeoutSec: number;   // 默认 30
    maxWaitTextChars: number;          // 默认 8000
    eventRetentionMaxTotal: number;    // 全局保留条数上限，默认 5000
    eventRetentionDays: number;        // 全局保留天数上限，默认 7
    agyDisableDefaultCustomizations: boolean; // 默认 false，待阶段 4 实测后定
    autoOpenUiOnSpawn: boolean;        // 默认 false
    launchAtLogin: boolean;            // 默认 false
    profiles: Record<HarnessType, Record<string, { configDir?: string }>>;
  }

  export interface RuntimeInfo {
    pid: number;
    port: number;
    masterToken: string;
    startedAt: string;
  }

  export interface AttachSpec {
    taskId: string;
    cwd: string;
    exe: string;                       // 真实 .exe 绝对路径
    args: string[];
    envExtra: Record<string, string>;  // 必含 AGENTHUB_CHILD="1"
  }
  ```
- **面板扩展（2026-12-08，全部向后兼容的可选字段）**：
  - `TaskRecord`：`initialPrompt`、`takeoverChannel`（`panel` / `terminal`）、`takeoverStartSeq`、`terminalUsed`、`interruptedMidTurn`、`archived`、`lastHandbackId`；
  - `HubEvent`：`actor`、`userText`、`turnStartedAt`、`steps`、`files`、`handbackId`、`handbackPackage`；
  - 新类型：`TurnStep`、`PanelTurnItem`、`HandbackPackage`（见 [design.md](./design.md) §6.3）。
- **TODO**：
  - [x] 补全 `TranscriptMessage`、`UiStreamMessage` 与 `DEFAULT_CONFIG`。

### 2. `src/shared/paths.ts`
- **大白话**：统一把不同 CLI 吐出的奇葩路径写成标准 Windows 路径，并按开源标准决定数据存哪。
- **允许导入**：`node:path`、`node:os`。
- **方法签名与伪代码**：
  ```ts
  export function normalizeWinPath(raw: string): string
    // 1. 去掉 agy tool_call_update 带的前导 "/"（如 "/d:/a/b" -> "d:/a/b"）
    // 2. path.win32.normalize + 盘符统一小写 + 去掉尾部多余斜杠

  export function resolveDataDir(): string
    // 1. 若 process.env.AGENTHUB_DATA_DIR 非空，优先使用（禁止指向任何仓库 .local 目录）
    // 2. Windows 默认: path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'AgentHub')
    // 3. macOS 默认: ~/Library/Application Support/AgentHub
    // 4. Linux 默认: $XDG_DATA_HOME/agenthub 或 ~/.local/share/agenthub

  export function resolveDataFiles(dataDir: string): DataFiles
    // 一次性返回 config/registry/events/eventsMeta/runtime/daemonLog 完整路径（供 Store 层保持白名单不含 node:path）

  export class ValidationError extends Error // 定义在本文件供上层使用（因本文件白名单不含 types.ts）
  export function normalizeTaskId(raw: string): string
    // 兼容 "#1" 与 "1"，去掉前导 "#" 后校验无前导零纯正整数字符串（最长 15 位），非法抛 ValidationError
  ```
- **TODO**：
  - [x] 使用 `node:test` 覆盖 `normalizeWinPath`、`normalizeTaskId`、`resolveDataDir` 单测。

### 3. `src/shared/protocol-utils.ts`
- **大白话**：切分流式 JSON 行、扛住偶尔损坏的 JSON 碎片、截断超长回复、以及给子进程准备干净环境变量。
- **允许导入**：无。
- **方法签名与伪代码**：
  ```ts
  export function createLineSplitter(onLine: (line: string) => void): (chunk: Buffer | string) => void
  export function safeParseJsonLine(line: string): { ok: true; value: unknown } | { ok: false; raw: string }
    // 防 Claude #49640 rate_limit_event 切碎 NDJSON 导致整条流崩溃
  export function truncateText(text: string, maxChars: number): { text: string; truncated: boolean }
  export const STRIPPED_CHILD_ENV_KEYS: readonly string[] // ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / CLAUDE_CODE_OAUTH_TOKEN / OPENAI_API_KEY / CODEX_API_KEY / GEMINI_API_KEY / GOOGLE_API_KEY
  export function buildCleanChildEnv(baseEnv: NodeJS.ProcessEnv, extra?: Record<string, string>): NodeJS.ProcessEnv
    // 基于副本构造（绝不修改 process.env！）：按名字不分大小写删除 STRIPPED_CHILD_ENV_KEYS，合并 extra，最后强制设 AGENTHUB_CHILD="1"
  export class RpcError extends Error
  export class JsonRpcPeer
    // 传输无关的 JSONL 请求/响应配对器（jsonrpc:false 供 Codex app-server，jsonrpc:true 供 agy ACP；零导入）
  export function escapeWinMsvcArg(arg: string): string
    // 仅作 TS 侧基准对照与测试参考；C 侧 job-guard.c 的真实转义通过 job-guard + 打印 argv 的小 exe 做端到端测试
  ```
- **TODO**：
  - [x] 为 `safeParseJsonLine` 与 `escapeWinMsvcArg`（空串、空格、尾部反斜杠、嵌套双引号、JSON 串 `{"mcpServers":{}}`）编写 `node:test` 单测。

---

## Layer 1 · 基础设施层（仅依赖 Layer 0 + Node 标准库，管读写盘、安全门卫和 Windows 进程）

### 4. `src/infra/atomic-fs.ts`
- **大白话**：保证任何文件要么完整写成新版、要么还是旧版，断电也不会写坏半截，并且同一逻辑队列排队写不打架。
- **允许导入**：`node:fs/promises`、`node:path`、`node:crypto`。
- **硬规则**：**`enqueueFileOp(queueKey, op)` 的回调内禁止调用同一 `queueKey` 的公开排队写函数（否则嵌套自锁永久挂起）**；跨文件事务（如 `EventStore` 同时写 `events-meta.json` 与 `events.jsonl`）统一传同一逻辑队列键（如 `"events"`）并在回调内只调用 `*Unqueued` 内部函数。
- **方法签名与伪代码**：
  ```ts
  const fileQueues = new Map<string, Promise<unknown>>(); // 按逻辑键或规范路径串行排队

  export function enqueueFileOp<T>(queueKey: string, op: () => Promise<T>): Promise<T>

  // 内部不排队原语（供已在 enqueueFileOp 内的多文件原子逻辑调用）
  export async function writeFileAtomicUnqueued(filePath: string, content: string): Promise<void>
    // mkdir -> 写同目录 .tmp -> fh.sync() -> fh.close() -> rename（Windows EPERM 重试 5 次）
  export async function appendLineUnqueued(filePath: string, line: string): Promise<void>
    // open('a') -> write(line + '\n') -> fh.sync() -> fh.close()

  // 公开自带排队的单文件便利函数
  export function fileQueueKey(filePath: string): string // 绝对化；Windows 下统一小写防同一文件出现两条队列
  export async function writeFileAtomic(filePath: string, content: string): Promise<void>
    // enqueueFileOp(fileQueueKey(filePath), () => writeFileAtomicUnqueued(filePath, content))
  export async function appendJsonLineSerialized(filePath: string, obj: unknown): Promise<void>
    // enqueueFileOp(fileQueueKey(filePath), () => appendLineUnqueued(filePath, JSON.stringify(obj)))
  export async function removeFile(filePath: string): Promise<void>
    // enqueueFileOp(fileQueueKey(filePath), () => fs.rm(filePath, { force: true }))（供 runtime-file.clearRuntimeInfo 使用）
  export async function readTextOrNull(filePath: string): Promise<string | null>
    // UTF-8 读取并去 BOM，文件不存在返回 null（供 EventStore 读 events.jsonl，保持白名单不含 node:fs）
  export async function readJsonOrDefault<T>(filePath: string, fallback: T): Promise<T>
    // 文件不存在返回 fallback；JSON 损坏抛错不静默回落（防下次写盘覆盖损坏前数据）
  ```
- **TODO**：
  - [x] 用 `node:test` 压测并发写同一文件与 `"events"` 队列下 `append + prune` 交错执行零丢失、零自锁。

### 5. `src/infra/runtime-file.ts`
- **大白话**：极薄独立模块，只负责读写 `runtime.json`（端口、PID、主令牌），让 MCP 和 CLI 不用牵扯任何任务登记表代码。
- **允许导入**：`node:path`、`../shared/types.js`、`../shared/paths.js`、`./atomic-fs.js`。
- **核心方法**：`readRuntimeInfo()`、`writeRuntimeInfo(info)`、`clearRuntimeInfo()`。

### 6. `src/infra/security.ts`
- **大白话**：本地门卫——只认本机回环访问，区分“程序令牌”和“免登录但只认同源的浏览器”，挡掉跨站攻击和 DNS 重绑定。
- **允许导入**：`node:crypto`。
- **方法签名与伪代码**：
  ```ts
  export class LocalAuthGuard {
    private readonly masterToken: string;   // 每次启动 randomBytes(32)

    constructor(port: number)
    public getMasterToken(): string
    public validateHostHeader(host: string | undefined): boolean
      // 仅放行 "127.0.0.1:<port>" 与 "localhost:<port>"
    public validateOriginHeader(origin: string | undefined): boolean
      // 仅放行 "http://127.0.0.1:<port>" 与 "http://localhost:<port>"
    public verifyBearerRequest(host: string | undefined, authHeader: string | undefined): boolean
      // Bearer 通道（MCP / CLI / attach / watch）：校验 Host + timingSafeEqual(masterToken)，不要求 Origin
    public verifyBrowserRequest(host: string | undefined, origin: string | undefined, requireOrigin: boolean): boolean
      // 浏览器通道（免登录）：校验 Host；非 GET 或 WS 握手（或带了 Origin）强制校验 Origin
  }
  ```
- **TODO**：
  - [x] 覆盖 `node:test`：Bearer 无 Origin 通过、跨站 Origin 拒绝、伪造 Host 拒绝。

### 7. `native/job-guard.c` & `src/infra/job-object.ts`
- **大白话**：Windows 专属小看门人，干两件事：① 把每个后台子代理关进独立“进程笼子”，崩了或强杀时连带清光孙子进程；② 帮 `agenthub start` 尝试跳出主控的笼子独立运行。
- **允许导入（TS）**：`node:child_process`、`node:path`、`node:fs`、`node:url`（用于 `fileURLToPath(import.meta.url)` 可靠定位 `bin/job-guard.exe`）。
- **关键安全细节（`native/job-guard.c`）**：
  - 自身出错约定：向 `stderr` 输出 `job-guard: ...` 并以固定退出码 **`125`** 退出。
  - 模式一：`job-guard.exe --parent-pid <pid> -- <real.exe> [args...]`：
    1. `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, parentPid)` → `GetProcessTimes` 自检 **`parentCreationTime < selfCreationTime`** 且父进程仍在运行（防 PID 复用，无需外部传时间戳）；
    2. `CreateJobObjectW(NULL, NULL)`（**不可继承**，并附加 `JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION` 禁弹崩溃框）；目标进程通过 `STARTF_USESTDHANDLES` + `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 白名单仅继承三个 stdio 句柄；
    3. 仅允许启动真实 `.exe`（拒绝 `.cmd`/`.bat`），C 侧严格 MSVC 转义命令行；`CREATE_SUSPENDED | CREATE_NO_WINDOW` → `AssignProcessToJobObject` → `ResumeThread`；
    4. 主线程 `WaitForSingleObject(pi.hProcess, INFINITE)` 取目标进程退出码，先 `TerminateJobObject` 清掉残余子孙，再以目标退出码退出；监控线程等待父 Daemon 退出即 `TerminateJobObject` 并 `ExitProcess(1)` 销毁整棵树。
  - 模式二：`job-guard.exe --detach-launch -- <node.exe> <daemon_entry.js>`：
    1. 目标进程 stdin/stdout/stderr 全部重定向到 `NUL`（仅放行白名单中的两个 `NUL` 句柄；Daemon 日志落盘至数据目录 `daemon.log`，禁止 `console` 输出）；
    2. 先尝试 `CreateProcessW` 带 `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB`；
    3. 若报 `ERROR_ACCESS_DENIED`（父 Job 禁止脱离），去掉 `CREATE_BREAKAWAY_FROM_JOB` 重试并打印 `DETACH_FALLBACK=1`；输出 `CHILD_PID=<pid>` 后立刻退出。
- **TS 方法签名（`src/infra/job-object.ts`）**：
  ```ts
  export const JOB_GUARD_ERROR_EXIT_CODE = 125;

  export interface SpawnInJobOpts {
    exe: string;               // 必须是真实 .exe 绝对路径
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    jobGuardExe?: string;      // 仅测试覆写；生产省略取 defaultJobGuardPath()
  }

  export interface GuardedProcess {
    readonly guardPid: number | undefined; // job-guard.exe 自身 PID（非目标 CLI PID）
    readonly child: ChildProcess;          // job-guard.exe 进程对象，透明透传目标 CLI 的 stdio 与退出码
    readonly jobName: string;              // 命名 Job Object
    forceKillTree(): Promise<void>;        // 终止 job-guard.exe -> OS 关闭 Job -> 销毁整棵目标进程树
  }

  export function observeJobs(observer: JobObserver): () => void   // 订阅笼子生灭
  export class ProcessGroupGuard implements JobObserver {
    constructor(opts: { port; jobGuardExe?; checker?; log? })      // checker 仅测试注入
    registerJob(name): void
    unregisterJob(name): void
    isChildConnection(remotePort): Promise<boolean>                // 无活动笼子直接 false
    close(): void
  }

  export function defaultJobGuardPath(): string
  export function assertRealExe(exe: string, what?: string): void
  export function spawnInJob(opts: SpawnInJobOpts): GuardedProcess
  ```
- **TODO**：
  - [x] 写 `scripts/build-job-guard.ps1`、强杀子孙进程测试、以及“job-guard + 打印 argv 小 exe”端到端转义测试。

### 8. `src/infra/win-process.ts`
- **大白话**：帮程序在 Windows 上找到三家真正的 `.exe` 文件（绝不误启 `.cmd`/`.bat`），以及安全弹出原生终端和打开浏览器。
- **允许导入**：`node:child_process`、`node:fs`、`node:path`、`../shared/types.js`。
- **方法签名与伪代码**：
  ```ts
  export function unwrapScoopShim(exePath: string): string
    // 若旁边存在同名 .shim 文件，解析 path = ... 指向的真实 .exe（拒 .cmd/.bat），防 Scoop 转发壳多一层进程

  export function resolveRealExe(harness: HarnessType): string
    // claude -> PATH 或 %USERPROFILE%\.local\bin\claude.exe
    // agy    -> 查 PATH 后经 unwrapScoopShim 解析出真实 antigravity-cli.exe（避免多夹一层转发壳）
    // codex  -> 直接定位 Scoop Node 全局包内的原生 codex.exe（绝不返回 .cmd/.ps1）
    // dsh    -> DeepSeek Harness 桌面端本体 DeepSeek Harness.exe：先读 HKCU\Software\Classes\dsh\shell\open\command（桌面端安装时登记），
    //           再看 %LOCALAPPDATA%\Programs\DeepSeek Harness；要求旁边有 resources\app.asar（2026-12-10 增补）
  export function dshCliEntry(exe: string): string  // 桌面端自带 CLI 入口 resources/app.asar/…/dsh-desktop-host/lib/cli.js
  export function clearDshSandboxMarks(dir: string): Promise<'cleared' | 'none'>
    // 撕掉 DSH Windows 沙箱留在 dir 上的显式标记（decisions 2026-12-10 最后一条）：
    // 只在见到 S-1-4-* 允许项时动手——先把完整性标签整个删掉（SetNamedSecurityInfo 写空标签表，子项自动重新继承；显式 Medium 会让目录里的 exe 在 UAC 关闭的机器上降成 Medium、托盘图标放不上去），再删 S-1-4-* 允许项与 Everyone 仅“删除子项”的拒绝项（这个顺序让中途失败下次还能认出来重试）；超时 5 分钟；
    // 经 %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -EncodedCommand（路径只以单引号字面量嵌入）
  export function markDshSandboxDir(dir: string, dataDir: string): void     // 待清单 <数据目录>/dsh-sandbox-pending.json：起 dsh 进程前登记（同步写，键 dshSandboxKey = 规范化小写绝对路径）
  export function unmarkDshSandboxDir(dir: string, dataDir: string): void   // 撕干净后注销；清单空了删文件
  export function sweepDshSandboxMarks(dataDir: string): Promise<DshSandboxSweepResult[]>
    // Daemon 启动时补清：串行对待清单每个目录调 clearDshSandboxMarks；cleared / none / 目录已不在 → 注销，失败 → 留到下次启动
    // （同样在 launchAttachTerminal 中若 wt.exe 为 Scoop shim，经 unwrapScoopShim 解析真身）

  export function resolveInstallLayout(entryJs?: string): InstallLayout
    // 由任一编译入口（dist/<层>/<文件>.js）反推仓库根、bin/job-guard.exe、dist/daemon/main.js、dist/web 等路径（CLI/Daemon 无需导入 node:path）

  export function spawnDetachedDaemonViaGuard(jobGuardExe: string, nodeExe: string, daemonEntryJs: string):
    Promise<{ pid: number; breakawaySucceeded: boolean }>
    // 调 job-guard.exe --detach-launch -- nodeExe daemonEntryJs，解析 CHILD_PID 与 DETACH_FALLBACK

  export function launchAttachTerminal(nodeExe: string, cliEntryJs: string, taskId: string): AttachLaunchMode
    // 命令行只放安装路径与纯数字 taskId（不传 cwd、绝不走 agenthub.cmd 或 cmd.exe /c start，防 & / % / ; 注入）：
    // C5 实测（2026-12-06）：
    // 1. 优先 wt.exe（经 unwrapScoopShim 解真身）: spawn(wt, ['--', nodeExe, cliEntryJs, 'attach', taskId], { detached: true, stdio: 'ignore' }).unref()
    //    注意：wt 会把 ';' 当子命令分隔符（即使在 '--' 后），任一参数含 ';' 时改走兜底；
    // 2. 兜底（无 wt 或参数含 ';'）: spawn(nodeExe, [cliEntryJs, 'attach', taskId], { windowsHide: false, stdio: 'ignore' }).unref()（不带 detached，因 detached:true 会给子进程 DETACHED_PROCESS 导致无控制台 EBADF；Daemon 自身无控制台时 Windows 会为其分配新控制台，attach 侧经 openConsoleStdio 重开 CONIN$/CONOUT$ 交给原生 CLI）
    // cwd 由 attach 从 attach-spec 获取，在启动原生 CLI 时设置；绝不绑定 Daemon 的 Job Object

  export function launchTrayIcon(opts: TrayLaunchOptions, onError): boolean
    // detached 拉起 bin/agenthub-tray.exe；命令行只有 PID / 端口 / 安装路径
  export function setLaunchAtLogin(enabled: boolean, layout, runReg?: RegRunner): Promise<void>
    // reg.exe 写 / 删 HKCU Run 的 AgentHub 项（命令 ≤260 字符）；测试注入假 runReg

  export function openConsoleStdio(stdinIsTTY: boolean, stdoutIsTTY: boolean): 'inherit' | [number, number, number]
    // 兜底路径下 attach 重开本进程控制台 CONIN$/CONOUT$ 交给原生 CLI；无控制台时退回 'inherit'

  export function openUrlInBrowser(url: string): void
    // 使用 %SystemRoot%\System32\rundll32.exe url.dll,FileProtocolHandler <url>（仅放行 http://127.0.0.1:<port>/ 与 http://localhost:<port>/），绝不用 explorer.exe（管理员终端下带查询串会误弹文档文件夹）或 cmd /c start
  ```
- **TODO**：
  - [x] 阶段 4 实测 Scoop Node 下 `@openai/codex@0.174.0` 原生 `.exe` 的精确路径查找逻辑。

### 9. `src/infra/workspace-diff.ts`
- **大白话**：轻量跑一次 `git status`，补抓 Codex 用 PowerShell 直接写文件时没报出来的改动。
- **允许导入**：`node:child_process`、`node:fs/promises`、`../shared/paths.js`。
- **核心方法**：`fileStamp(file)`（修改时间 + 大小指纹）、`snapshotModifiedFiles(cwd: string): Promise<string[]>`（3 秒超时，非 git 仓库安静返回 `[]`）。

---

## Layer 2 · 持久化与事件总线层（仅依赖 Layer 0–1）

### 10. `src/store/config-store.ts`
- **大白话**：管理 `config.json`（授权包装语、超时、轮数上限），网页改了立即生效。
- **允许导入**：`../shared/types.js`、`../infra/atomic-fs.js`、`zod`。
- **核心方法**：`load()`、`get()`、`patch(partial)`。

### 11. `src/store/registry-store.ts`
- 2026-12-09 性能：连续保存合并写盘（已排队未开始的写入直接搭车，await 返回时必已落盘）；`listAllTasks()` / `findTaskIds()` 供核心层内部遍历，免逐页重复排序。
- **大白话**：管理 `registry.json`（所有任务卡片档案），按最近活动时间倒序分页。
- **允许导入**：`../shared/types.js`、`../infra/atomic-fs.js`。
- **核心方法**：`load()`、`allocateNumericId(): string`（`"1"`, `"2"`, ...）、`getTask(id)`、`listTasks({ ownerToken?, limit, before? })`、`upsertTask(task)`。

### 12. `src/store/event-store.ts`
- 2026-12-09 性能：常规追加原地 push、只在裁剪时建新数组；`query` 按 seq 二分定位起点。
- **大白话**：给所有事件编全局递增号，先确保安全落盘再叫醒等结果的主控；按全局规则定期裁剪旧事件。
- **允许导入**：`../shared/types.js`、`../infra/atomic-fs.js`。
- **方法签名与伪代码**：
  ```ts
  const EVENTS_QUEUE_KEY = 'events'; // 单一逻辑队列键，覆盖 events.jsonl 与 events-meta.json

  export class EventStore {
    private globalSeq = 0;
    private minRetainedSeq = 1;
    private events: HubEvent[] = [];
    private waiters = new Set<() => void>();

    public async load(): Promise<void>
      // 读 events-meta.json(highWaterSeq, minRetainedSeq) + events.jsonl（跳过末尾残缺半行、乱序坏行与低于 minRetainedSeq 的旧行；若有异常立即重写干净文件自愈）
      // globalSeq = Math.max(maxSeqInFile, meta.highWaterSeq)
      // minRetainedSeq = Math.max(meta.minRetainedSeq, firstSeqInFile ?? (globalSeq + 1))

    public async append(input: Omit<HubEvent, 'seq' | 'timestamp'>): Promise<HubEvent>
      // 在 enqueueFileOp(EVENTS_QUEUE_KEY, async () => { ... }) 内仅调用 *Unqueued 函数（零嵌套自锁）：
      // 1. seq = ++globalSeq; 构造完整 HubEvent
      // 2. appendLineUnqueued(eventsPath, JSON.stringify(ev))（正常追加只写 jsonl，省一次 fsync+rename）
      // 3. 若超过全局 maxTotalEvents + slack（slack = max(50, 10%)）或最旧一条超 retentionDays：
      //    a) 计算裁剪后的 kept[]（裁回 maxTotalEvents）与新 newMinSeq = kept[0]?.seq ?? (globalSeq + 1)
      //    b) 【先写 meta】writeFileAtomicUnqueued(metaPath, { highWaterSeq: globalSeq, minRetainedSeq: newMinSeq })
      //    c) 【再重写 jsonl】writeFileAtomicUnqueued(eventsPath, keptLines)
      // 4. 【确认落盘完成后】更新内存并唤醒全部 waiters

    public query(params: { ownerToken?: string; taskIds?: string[]; afterSeq: number; limit?: number }): QueryResult
      // afterSeq > globalSeq || (afterSeq > 0 && afterSeq + 1 < minRetainedSeq) -> { status: 'cursor_expired', latestSeq: globalSeq }
      // 否则返回过滤后的 seq > afterSeq 事件（默认 limit=100，带 hasMore 与 lastSeq；永不删除）

    public async waitForEvents(params: {
      ownerToken?: string; taskIds?: string[]; afterSeq: number; timeoutSec: number; signal?: AbortSignal;
    }): Promise<WaitResult>
  }
  ```
- **TODO**：
  - [x] `node:test` 覆盖：崩溃重启高水位不重号、先写 meta 再写 jsonl 裁剪一致性、无自锁、`cursor_expired`、先落盘后唤醒顺序、并发多 waiter 不互吞。

---

## Layer 3 · Harness 适配层（仅依赖 Layer 0–1；绝不导入 Store 或 Core）

### 13. `src/adapters/adapter.ts`
- **大白话**：定义三家 CLI 必须共同遵守的插座标准，顺便带“代际号 `generation`”防旧进程迟到捣乱。
- **允许导入**：`../shared/types.js`。
- **核心接口**：
  ```ts
  export interface AdapterCallbacks {
    onSessionReady(generation: number, sessionId: string): void;
    onTextDelta(generation: number, text: string): void;
    onActivity(generation: number, summary: string, toolName?: string, status?: 'started' | 'completed' | 'failed', detail?: string): void;
    onFileTouched(generation: number, normalizedPath: string): void;
    onTurnCompleted(generation: number, finalText: string): void;
    onQuotaExhausted(generation: number, reason: string): void;
    onProcessExited(generation: number, exitCode: number | null, expected: boolean, stderrTail?: string): void;
  }

  export interface RunningSessionHandle {
    readonly generation: number;
    readonly pid: number | undefined;
    markExpectedExit(): void;          // 主动关闭前标记，防退出回调误报崩溃
    sendTurn(prompt: string): Promise<void>;
    interrupt(): Promise<void>;
    closeGracefully(): Promise<void>;
    forceKill(): Promise<void>;
  }

  export interface StartSessionOpts {
    cwd: string;
    profileDir?: string;
    model?: string;
    resumeSessionId?: string | null;
    initialPrompt: string;
    agyDisableDefaultCustomizations?: boolean;
  }

  export interface HarnessAdapter {
    readonly harness: HarnessType;
    readonly supportsMultiProfile: boolean;
    startSession(opts: StartSessionOpts, generation: number, callbacks: AdapterCallbacks): Promise<RunningSessionHandle>;
    readHistory(opts: { cwd: string; sessionId: string; profileDir?: string }): Promise<TranscriptMessage[]>;
    buildAttachSpec?(opts: { taskId: string; cwd: string; sessionId: string; profileDir?: string }): AttachSpec; // 没有终端界面的 harness（dsh）不实现，只能面板接手
  }

  export function extractLatestAssistantText(messages: TranscriptMessage[]): string | null
    // 倒序找最后一条含非空 text 块的 assistant 消息（绕开 Claude 独立 thinking 块与 /compact 命令回执）
  ```

### 14. `src/adapters/claude.ts`
- **大白话**：跟官方 `claude.exe` 讲 `stream-json`，以及用官方 SDK 读回你在原生终端里聊出来的结论。
- **允许导入**：`./adapter.js`、`../shared/*`、`../infra/job-object.js`、`../infra/win-process.js`、`@anthropic-ai/claude-agent-sdk`、`node:crypto`、`node:child_process`。
- **关键约束（含 S4 实测与实现约定）**：
  - 参数数组直接传 `['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']`（不包 POSIX 单引号）；prompt 只走 stdin NDJSON；C3 实测已确认经 `job-guard` 管道输出逐块实时到达（297 块、中位间隔 50ms），无 Windows 块缓冲卡顿；
  - 导出纯逻辑辅助函数 `createClaudeStreamParser`、`buildClaudeArgs`、`toTranscriptMessage` 供单元测试覆盖；
  - `session_id` 以收到官方 `system:init` 上报为准才写入任务卡片并转 `working`；
  - 额度用尽主信号为 `rate_limit_event.rate_limit_info.status === 'rejected'`，兜底仅在 `result.is_error` 文本命中限流/过载/429/quota 或结果命中 `usage limit reached` 时触发（正常回复含 `"429"` 不误判）；非额度类 `result.is_error` 按 `onTurnCompleted` 上报并在正文前加 `[Claude 回合以错误结束：...]` 交主控判断（`turn_failed` 专留进程崩溃）；
  - `onFileTouched` 仅统计写文件工具（`Write`/`Edit`/`MultiEdit`/`NotebookEdit`），排除只读工具（如 `Read`）；
  - `buildAttachSpec` 交互接手参数为 `['--dangerously-skip-permissions', '--resume', sessionId]`；
  - `readHistory`：**绝不修改 `process.env`**——默认 profile 直接调 `getSessionMessages(sessionId, { dir: cwd })`；未来有独立 `profileDir` 时拉起短命 `node` 子进程并仅在该子进程 `env` 设 `CLAUDE_CONFIG_DIR`。

### 15. `src/adapters/codex.ts`
- **大白话**：跟官方真实 `codex.exe` 讲 `app-server --stdio`（不带 `"jsonrpc":"2.0"`），关前先退订防漏内存。
- **允许导入**：`./adapter.js`、`../shared/*`、`../infra/job-object.js`、`../infra/win-process.js`、`node:fs`、`node:path`、`node:os`。
- **关键约束（含 S7 实测修正）**：
  - 严格匹配 `~/.codex/config.toml`（或 `CODEX_HOME/config.toml`）中的 `[mcp_servers.agenthub]` 小节（含引号及子表），**仅存在时**加 `-c mcp_servers.agenthub.enabled=false`（C2 实测无条目时传参直接 `invalid transport` 退出 1；绝不泛搜 `"agenthub"`）；
  - `thread/start` / `thread/resume` 请求参数为 `approvalPolicy: "never"`, `sandbox: "workspace-write"`（kebab-case，响应才是 `workspaceWrite`）；`closeGracefully()` 先发 `thread/unsubscribe` 再退出；prompt 只走 `turn/start` JSONL；
  - `buildAttachSpec` 使用 `resume <threadId> -a never -s workspace-write`（注入 `AGENTHUB_CHILD=1` 与可选 `CODEX_HOME`）。

### 16. `src/adapters/agy.ts`
- **大白话**：跟官方 `antigravity-cli.exe` 讲标准 ACP 协议，固定入口 `acp --stdio`，并统一路径格式。
- **允许导入**：`./adapter.js`、`../shared/*`、`../infra/job-object.js`、`../infra/win-process.js`。
- **关键约束（含 S7 实测修正）**：
  - `initializeAcp` 请求 v2，以服务端协商返回的版本为准（实测服务端直接回 1 不报错），仅遇 `RpcError` 时用 v1 重试；
  - `agy acp` 无 `--model` 参数，改为建好会话后发 `session/set_config_option({ configId: "model", value })`（失败只报活动不中断会话）；
  - `tool_call` / `tool_call_update` 路径均经 `normalizeWinPath`，仅 `edit`/`delete`/`move` 记 `onFileTouched`；拦截 ≤400 字且命中过载/限流关键词的“假 `end_turn`”转报 `onQuotaExhausted`；
  - `buildAttachSpec` 使用 `--resume <sessionId> --dangerously-skip-permissions`（注入 `AGENTHUB_CHILD=1`；`supportsMultiProfile = false`）。

### 16b. `src/adapters/dsh.ts`（2026-12-10 增补）
- **大白话**：跟 DeepSeek Harness 桌面端自带的 CLI 讲标准 ACP（`--profile acp`），用 DSH 自己保存的登录态干活；读历史直接解析 DSH 的会话日志。
- **允许导入**：`./adapter.js`、`../shared/*`、`../infra/job-object.js`、`../infra/win-process.js`、`node:fs`、`node:os`、`node:path`、`node:zlib`。
- **关键约束（2026-12-10 实测，DSH 0.2.2-rc.5）**：
  - 启动：`resolveRealExe('dsh')` 给出 `DeepSeek Harness.exe`，参数 `['--expose-internals', <安装目录>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js, '--profile', 'acp', '--patch', <数据目录>/dsh-acp.patch.yml]`，子进程环境加 `ELECTRON_RUN_AS_NODE=1`（与官方 dsh.cmd 等价，但不经 .cmd）；首次运行官方会在 `~/.dsh/profiles/acp` 生成配置骨架（§0.6 允许）；
  - 沙箱（decisions 2026-12-10 最后一条）：叠加文件由 `ensureDshPatchFile()` 在每次启动前写到 `resolveDataDir()` 下（内容不变就不重写），只含权限预设 `agenthub-workspace`（sandbox=workspace-write、approval=never）并设为默认，不改 `~/.dsh` 任何文件；起进程前先 `markDshSandboxDir` 登记待清单；同一工作目录（按 `dshSandboxKey` 计）的 dsh 进程按引用计数，最后一个退出后调 `clearDshSandboxMarks(cwd)`（`win-process.ts`）撕掉 DSH 沙箱留在该目录上的标记，成功且期间没有新 dsh 进程进这个目录才注销待清单；没来得及撕的由 Daemon 下次启动补清；
  - 握手 `initialize`（v1）→ `session/new` / `session/resume`（`mcpServers: []`）；ACP 不支持 `session/load`；响应里的 `configOptions` 含 `model`（取值是 JSON 串 `["provider","model"]`，按 provider 分组）与 `reasoning_effort`（off / low / high / max）；
  - 模型：没指定时读 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 `agent-default-model`（只读这一段配置，不碰凭证），与当前值不同才发 `session/set_config_option`；失败只记活动不中断；每次会话把看到的选项缓存起来供 `listModels`，没跑过时用内建清单；
  - 事件：`agent_message_chunk` 是每一步定稿的整段（不逐字），不同 `messageId` 之间补空行再推 `onTextDelta`，回合结论取最后一条消息；`agent_thought_chunk` → `onThinking`；`tool_call` / `tool_call_update` → `onActivity`（更新里没有标题，按 `toolCallId` 记住）；写文件类工具按 `rawInput.path` 记 `onFileTouched`；
  - 授权：工作目录内由 DSH 的 workspace-write 沙箱直接放行；越界写入由沙箱直接拒绝，approval=never 下 DSH 不发授权请求（实测）；兜底：万一仍收到 `session/request_permission`（实测只带 `toolCallId`，标题从先到的 `tool_call` 找），一律选 `reject_once`（没有就 cancelled），并以工具名“授权”记一条“已拒绝越界操作”失败活动（同名会被面板合并进进行中的那一步）；
  - 工作目录传给 DSH 前盘符转大写（`dshCwd`）：DSH 的工作区列表按 cwd 原文记，盘符大小写不同可能被当成两个工作区（磁盘上的会话目录 Windows 不分大小写，不受影响）；
  - 回合结束看 `session/prompt` 的 `stopReason`；RPC 报错里命中额度 / 余额不足 / 限流转 `onQuotaExhausted`，登录类错误加“请在 DeepSeek Harness 里登录”提示；
  - `readHistory`：在 `$DSH_HOME/sessions/*/` 下找 `<id>` 或 `session-<id>` 目录，取版本最高的 `session(.vN).jsonl(.zstd)`（`zlib.zstdDecompressSync`），把 `user/message`（来源 user）、`assistant/message`（reasoning / text）、`tool/call`、`tool/result` 折成统一历史；
  - 不实现 `buildAttachSpec`（DSH 没有终端界面，`dsh://open` 只能调前台）：`handoff` 遇到没有该方法的适配器直接报“只能在面板里接手”；不实现原生归档 / 删除；`supportsMultiProfile = false`。

### 17. `src/adapters/index.ts`
- **大白话**：按名字把 `claude`/`codex`/`agy`/`dsh` 分发到对应适配器（`HarnessType` 由 `HarnessAdapter['harness']` 推导，白名单无需导入 `shared/types`）。
- **允许导入**：`./adapter.js`、`./claude.js`、`./codex.js`、`./agy.js`、`./dsh.js`。

---

## Layer 4 · 核心编排层（仅依赖 Layer 0–3；绝不导入 `ws` / HTTP）

### 18. `src/core/state-machine.ts`
- **大白话**：一张查表式“交通规则”，写死每种状态下点哪个按钮合法、应该变到哪个状态。
- **允许导入**：`../shared/types.js`。
- **方法签名**：
  ```ts
  export type StateAction =
    | 'session_started' | 'start_failed' | 'turn_completed' | 'turn_reached_round_limit'
    | 'turn_failed' | 'quota_exhausted' | 'reply' | 'cancel'
    | 'handoff_start' | 'detach_start' | 'attach_connected' | 'attach_failed_or_timeout'
    | 'attach_disconnected' | 'handback_succeeded' | 'resume_round_limit'
    | 'retry_quota' | 'daemon_restart' | 'daemon_stop';

  export function transition(
    state: TaskState,
    action: StateAction,
    ctx: { hasSessionId: boolean; detachMode: boolean }
  ): { ok: true; nextState: TaskState } | { ok: false; reason: string }
    // 纯表驱动查表，100% 与 requirements.md §4 许可矩阵一致：
    // - detach_start：working / idle / paused_round_limit / quota_exhausted -> handing_off（弹原生 CLI）；takeover_done -> detached（刚关窗不重复弹窗）
    // - starting + cancel：有 sessionId -> idle，无 sessionId -> failed（保证 failed 严格仅表示无会话）
    // - daemon_stop：working -> idle，starting 有会话 -> idle / 无会话 -> failed，handing_off 按重启恢复，takeover 及静态态保持不变
  ```
- **TODO**：
  - [x] 用 `node:test` 遍历全部 `(TaskState × StateAction)` 组合做穷举测试。

### 19. `src/core/conflict-tracker.ts`
- **大白话**：盯住每个文件夹里各个子代理改了哪些文件，发现两家改了同一个就报“可能冲突”。
- **允许导入**：`../shared/paths.js`、`../infra/workspace-diff.js`。
- **核心方法**：`recordToolFileTouch(cwd, taskId, rawPath)`、`markBaseline(cwd)`、`refreshWorkspaceDiff(cwd, taskId, activeTaskIdsInCwd)`（新增或指纹变化的脏文件）。

### 19b. `src/core/panel-timeline.ts`
- **大白话**：面板时间线与交还包的纯函数——攒步骤和流式文本、按事件日志回填、切出人类回合、按预算裁剪。
- **允许导入**：`../shared/types.js`、`../shared/protocol-utils.js`。
- **核心方法**：`newTurn`、`appendStep`、`appendStream`、`closeTurn`、`turnEventFields`、`rebuildTimeline`、`sliceHumanTurns`、`fitHandbackBudget`。

### 20. `src/core/task-manager.ts`
- **大白话**：大管家的门面与组装根——唯一对外入口，组装下面 8 个协作模块（20a–20h）并逐个转发公开方法；坚持“锁内不干等、旧代际回调和旧定时器直接扔、唯一触发点弹终端”（细节落在各子模块）。2026-12-09 由单文件约 1960 行拆分而来，对外 API 不变。
- **允许导入**：`../shared/types.js`、`../store/*`（仅类型）、`../infra/win-process.js`、`../adapters/adapter.js`（仅类型）、`../adapters/index.js`、`./conflict-tracker.js`、`./task-input.js`、`./task-context.js`、`./task-turns.js`、`./task-native.js`、`./task-handoff.js`、`./task-process.js`、`./task-panel.js`、`./task-orchestrator.js`（**绝不导入 `ws`！**）。
- **依赖方向**：task-manager → task-orchestrator / task-panel → task-process → task-handoff → task-native / task-turns → task-context → task-input；协作模块绝不反向导入 task-manager，无循环。
- **核心方法**：构造时解析默认依赖（`getAdapter`、`ConflictTracker`、`launchAttachTerminal`、`now`、`log`）并组装 `TaskContext` 与各协作者；`setUiBroadcast` / `setDisconnectAttachConn`（L5 注入）、`drain(taskId)`、`clearAllTimers()`；其余公开方法签名不变、原样转发。再导出 `TaskError`、`TaskErrorCode`、`SpawnInput`、`SpawnResult`、`ReplyResult`、`UnsyncedHumanChat`、`HandbackResult`、`PanelTaskDetail`、`StopReport`、`CurrentModel`、`ModelOptions`、`MAX_HUMAN_TEXT_CHARS`、`NO_NEW_TURN_NOTE`；`TaskManagerDeps` 定义在此。
- **关键结构与非阻塞锁伪代码**（阶段 3 原稿，语义不变；方法现分布在 20b–20h）：
  ```ts
  interface TaskRuntime {
    generation: number;             // 每次 startSession 递增
    handoffEpoch: number;           // 每次进入 handing_off 或重启重连递增
    handle: RunningSessionHandle | null;
    attachConnId: string | null;    // 仅存字符串 ID，WebSocket 留在 http-server
    inRestartReconnectWindow: boolean;
    terminalLaunched: boolean;      // 幂等防双开原生 CLI 终端
    lastReplyBeforeTakeover: string | null;
    watchdogTimer?: NodeJS.Timeout;
    idleTimer?: NodeJS.Timeout;
    handoffInterruptTimer?: NodeJS.Timeout;
    attachWaitTimer?: NodeJS.Timeout;
  }

  export class TaskManager {
    private runtimes = new Map<string, TaskRuntime>();
    private taskLocks = new Map<string, Promise<unknown>>();
    private uiBroadcast: (msg: UiStreamMessage) => void;
    private disconnectAttachConn: (connId: string) => void; // 由 L5 注入

    // 规则 ①②③：所有改状态入口（含全部回调与全部定时器）都进此锁；锁内绝不 await 外部耗时操作！
    private withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T>

    // 定时器工厂：创建时捕获 { generation, handoffEpoch }，触发进锁后先校验一致，不一致直接丢弃
    private scheduleGuardedTimer(taskId: string, delayMs: number, expected: { generation: number; handoffEpoch: number }, fn: () => Promise<void>): NodeJS.Timeout

    public setUiBroadcast(fn: (msg: UiStreamMessage) => void): void  // 由 L5 注入
    public async drain(): Promise<void>                              // 等待全部进行中的任务锁排空（供测试与停机）
    public clearAllTimers(): void                                    // 清除全部活跃任务定时器（供测试与停机）

    // owner_token 由全局 Web Crypto `crypto.randomUUID()` 生成（格式 `own_<32hex>`，无需导入 node:crypto）；
    // 外部传入的 owner_token 须满足 /^[A-Za-z0-9_.-]{1,128}$/；
    // cancel 运行中回合时发 interrupt + closeGracefully 并递增 generation 退役当前进程（杜绝旧回合迟到 result 竞态），下次 reply 自动 --resume；
    // 回合内 onFileTouched 暂存内存，回合结束/失败/额度用尽时一次性落盘。

    public async handoff(taskId: string, detach: boolean): Promise<TaskRecord>
      // 1. 进锁：重读最新 task -> 若已在 handing_off/takeover 且 !detachMode && detach，则升 detachMode=true、发唯一一次 user_detached、解锁返回
      // 2. 若在 takeover_done 且 detach === true（刚关完接手终端决定彻底接管）：直接 transition('detach_start') -> detached、落盘、发唯一一次 user_detached、不弹终端，解锁返回
      // 3. 否则校验 transition(state, detach ? 'detach_start' : 'handoff_start') -> 递增 rt.handoffEpoch、置 rt.terminalLaunched = false、改状态 handing_off(detachMode=detach)、记录 lastReplyBeforeTakeover、落盘、发唯一一次 user_takeover/user_detached
      // 4. 若存在活跃后台 handle：
      //    - 标 handle.markExpectedExit()
      //    - 设 10s handoffInterruptTimer（捕获 {generation, handoffEpoch}）：超时仅调 handle.forceKill() 兜底，【绝不直接拉起终端】
      //    - 解锁后 fire-and-forget 调 handle.interrupt().catch(log) -> handle.closeGracefully().catch(log)（所有 EPIPE/IO 异常吞掉记日志）
      //    - 【唯一拉起点】落在 onProcessExited(当代 generation) 进锁发现 state === 'handing_off' 时！
      // 5. 若无活跃后台 handle：立即在锁内置 rt.terminalLaunched = true、设 30s attachWaitTimer、解锁后调 launchAttachTerminal

    private async onProcessExited(taskId: string, generation: number, exitCode: number | null, expected: boolean): Promise<void>
      // 进锁：若 generation !== rt.generation 直接丢弃；清空 rt.handle 与 handoffInterruptTimer
      // 若 state === 'handing_off' && !rt.terminalLaunched：
      //   置 rt.terminalLaunched = true，设 30s attachWaitTimer（捕获当前 handoffEpoch），解锁后调 launchAttachTerminal
      //   （若拉起抛错则立刻重新进锁转 takeover_done/detached 附错误提示）
      // 若 state === 'working' && !expected：转 idle 写 turn_failed；若 state === 'starting' && !hasSessionId：转 failed

    public async canAcceptAttach(taskId: string): Promise<boolean>
      // 进锁检查：(state === 'handing_off' || (state === 'takeover' && rt.inRestartReconnectWindow)) && rt.attachConnId === null
      // GET /api/tasks/:id/attach-spec 与 WS /ws/attach/:id 共用此准入校验，不通过一律 409 Conflict

    public async onAttachConnected(taskId: string, connId: string): Promise<void>
      // 进锁：校验准入（防双开竞态）-> 清 attachWaitTimer、置 inRestartReconnectWindow = false、记 attachConnId = connId -> transition('attach_connected') -> 落盘 -> 推 UI

    public async onAttachDisconnected(taskId: string, connId: string): Promise<void>
      // 进锁：仅当 rt.attachConnId === connId 才处理 -> 清空 attachConnId -> transition('attach_disconnected') -> 转 takeover_done 或 detached -> 落盘 -> 推 UI

    public async gracefulStopAll(): Promise<{ gracefulClosed: number; forceKilled: number; remainingPids: number[] }>
      // 1. 清除全部定时器（绝不触碰 attachConnId 对应原生终端）
      // 2. 对所有活跃后台 handle 标 expectedExit，并发调 closeGracefully（超时 forceKill）
      // 3. 逐个进锁把 working / starting(有sessionId) 转 idle 写 interrupted_by_stop，starting(无sessionId) 转 failed
      // 4. 核对全部后台 PID 均已退出，返回统计报告
  }
  ```
- **面板方法（方案 A，严格单写者）**：
  - `panelTakeover(taskId)`：打断进行中的回合 → `takeover_done(panel)`，记 `takeoverStartSeq`，发 `user_takeover`；
  - `sendHumanTurn(taskId, text)`：仅 `idle` 或面板接手态；等旧进程退净 → `working`（人类回合）→ 同一 `sendTurn` → 锁外抓工作区差量 → 回 `takeover_done`，不计轮数；
  - `handback(taskId, note?)`：返回 `handbackPackage`；纯面板按事件切片，动用过终端另走官方读回；
  - `archiveTask(taskId, archived)`、`getPanelTaskDetail(taskId)`（不含 `ownerToken`）。
  - 状态机动作新增 `panel_takeover` / `human_turn_start` / `human_turn_end`。
- **TODO**：
  - [x] 所有适配器回调（`onTurnCompleted`、`onProcessExited`、`onQuotaExhausted`、`onSessionReady`）统一进 `withTaskLock` 并先校验 `generation === rt.generation`。
  - [x] `handing_off` 期间丢弃任何自然结束的 `onTurnCompleted`。
  - [x] 阶段 4 实现 `getAttachSpec(taskId)`（校验 `canAcceptAttach`，不满足抛 409）。


### 20a. `src/core/task-input.ts`
- **大白话**：任务操作的错误类型与入参校验，纯函数、无状态。
- **允许导入**：`../shared/types.js`、`../shared/paths.js`。
- **核心方法**：`TaskError` / `TaskErrorCode`、`parseTaskId`、`parseHarness`、`parseCwd`、`parseNonEmpty`、`parseEffort`、`parseOwnerToken`、`newOwnerToken`（全局 Web Crypto，格式 `own_<32hex>`）、`MAX_NAME_CHARS`、`MAX_OWNER_TOKEN_CHARS`。

### 20b. `src/core/task-context.ts`
- **大白话**：各协作模块共享的唯一上下文——运行态、单任务锁、守卫定时器、进程退役、看门狗与空闲回收、卡片读写；三条铁律在这里落地。
- **允许导入**：`../shared/types.js`、`../shared/paths.js`、`../store/*`（仅类型）、`../adapters/adapter.js`（仅类型）、`./state-machine.js`、`./conflict-tracker.js`（仅类型）、`./task-input.js`。
- **关键结构**：`TaskRuntime`（generation / handoffEpoch / handle / attachConnId / inRestartReconnectWindow / terminalLaunched / lastReplyBeforeTakeover / lastFullReply / pendingTouched / timeline / turn / finishingTurn / 四个定时器）、`CoreDeps`；`TaskContext` 持有 runtimes、taskLocks、retiring、closingProcs（单写者：换写入方前先等旧进程退净）、nativeOps、deleting、uiBroadcast、disconnectAttachConn。
- **核心方法**：`withTaskLock`（铁律 ①②）、`scheduleGuardedTimer`（铁律 ③：捕获 {generation, handoffEpoch}，进锁后不一致直接丢弃）、`runtime`、`loadTask`（每次进锁后重新读取卡片）、`apply`、`save`、`emit`、`flushTouched`、`retireHandle`（代际 +1，锁外关闭、超时强杀）、`armWatchdog`、`armIdleRecycle`、`clearAllTimers`、`taskEvents`、`activeIn`、`profileDir`；纯函数 `isPanelTurn`、`transitionCtx`、`clearTakeover`、常量 `SUMMARY_CHARS`。

### 20c. `src/core/task-turns.ts`
- **大白话**：回合与时间线——开 / 收回合、人类回合收尾、分层交还包、回合后锁外扫工作区差量并刷新冲突标记。
- **允许导入**：`../shared/types.js`、`../shared/protocol-utils.js`、`./panel-timeline.js`、`./task-context.js`。
- **核心方法**：`timeline`、`beginTurn`、`endTurn`、`interruptedTurnFields`、`buildHandback`、`unsyncedChat`、`scanPanelTurn`、`stopHumanTurn`、`endHumanTurn`、`finishHumanTurn`（锁外抓差量再进锁）、`afterTurnScan`。

### 20d. `src/core/task-native.ts`
- **大白话**：原生会话运维——归档 / 取消归档 / 永久删除、续聊前自动取消原生归档、手动回收空闲进程、查询与切换模型；原生 I/O 一律锁外。
- **允许导入**：`../shared/types.js`、`../shared/model-catalog.js`、`../adapters/adapter.js`（仅类型）、`./task-input.js`、`./task-context.js`。
- **核心方法**：`archiveTask`、`deleteTask`、`needsUnarchive`、`ensureNativeUnarchived`、`recycleIdleProcess`、`modelOptions`、`setModel`；类型 `CurrentModel`、`ModelOptions`。

### 20e. `src/core/task-handoff.ts`
- **大白话**：原生终端接手（S6）——handoff / 彻底接管、attach 准入与长连接、终端拉起与连接等待定时器；有后台进程时绝不直接拉起终端。
- **允许导入**：`../shared/types.js`、`./task-input.js`、`./task-context.js`、`./task-turns.js`、`./task-native.js`。
- **核心方法**：`handoff`、`canAcceptAttach`、`getAttachSpec`（不可准入抛 409）、`onAttachConnected`、`onAttachDisconnected`、`launchTerminalOnce`（幂等、带 handoffEpoch）、`armAttachReconnectTimeout`；内部 `armAttachWait`、`attachAcceptable`。

### 20f. `src/core/task-process.ts`
- **大白话**：后台进程生命周期——启动 / resume 进程、适配器回调全部进锁 + 代际校验、Daemon 重启恢复、agenthub stop。
- **允许导入**：`../shared/types.js`、`../shared/protocol-utils.js`、`../shared/model-catalog.js`、`../adapters/adapter.js`（仅类型）、`./state-machine.js`、`./panel-timeline.js`、`./task-context.js`、`./task-turns.js`、`./task-handoff.js`。
- **核心方法**：`startProcess`、`callbacksFor`（`onSessionReady` / `onRuntimeInfo` / `onThinking` / `onTextDelta` / `onActivity` / `onFileTouched` / `onTurnCompleted` / `onQuotaExhausted` / `onProcessExited`；handing_off 期间丢弃自然结束的回合；`onProcessExited` 当代是弹终端的唯一拉起点）、`recoverAfterRestart`、`gracefulStopAll`；类型 `StopReport`。

### 20g. `src/core/task-panel.ts`
- **增量时间线（2026-12-09）**：`getPanelTaskDetail(taskId, known?)` 收面板已持有的前缀 `KnownTurns { timelineKey, count, lastId }`；同一份时间线、前缀全部已结束且末尾 id 对得上、并且不含最后两个回合（回合后的锁外差量扫描可能晚到改“上一个”回合）时，只回 `turnsFrom` 之后的回合；否则整份回。`timelineKey` 按时间线数组随机生成，Daemon 重启或重建即变。
- **大白话**：面板接手与单聊（方案 A，严格单写者）——停下来让我聊、人类回合、交还给主控、面板详情。
- **允许导入**：`../shared/types.js`、`../shared/protocol-utils.js`、`../adapters/adapter.js`、`./state-machine.js`、`./panel-timeline.js`、`./task-input.js`、`./task-context.js`、`./task-turns.js`、`./task-native.js`、`./task-process.js`。
- **核心方法**：`panelTakeover`、`sendHumanTurn`（仅 idle 或面板接手态；等旧进程退净；不计轮数）、`handback`（纯面板按事件切片，动用过终端走官方读回；回锁后按 handoffEpoch 校验）、`getPanelTaskDetail`（不含 `ownerToken`）；常量 `MAX_HUMAN_TEXT_CHARS`、`NO_NEW_TURN_NOTE`；类型 `HandbackResult`、`PanelTaskDetail`。

### 20h. `src/core/task-orchestrator.ts`
- **大白话**：主控回合（S4 / S5）与网页按钮——spawn / reply（含空闲回收后的自动 resume、带回未同步私聊）/ cancel / abort / claim / transcript、继续放行 / 重试。
- **允许导入**：`../shared/types.js`、`../shared/paths.js`、`../shared/protocol-utils.js`、`../infra/security.js`、`../adapters/adapter.js`（仅类型）、`./panel-timeline.js`、`./task-input.js`、`./task-context.js`、`./task-turns.js`、`./task-native.js`、`./task-process.js`。
- **核心方法**：`spawn`、`reply`、`cancel`、`abort`、`claim`、`transcript`、`taskCwd`、`resumeRoundLimit`、`retryQuota`；类型 `SpawnInput`、`SpawnResult`、`ReplyResult`。

---

## Layer 5 · 接口、Daemon、MCP、CLI 与极薄状态页（绝不导入 `adapters/`）

### 21. `src/daemon/http-server.ts`
- **大白话**：只听 `127.0.0.1` 的本地门面（组合根）——把鉴权、面板网页、REST API、两路 WebSocket 接成一个 `http.Server`；全部 `WebSocket` 对象留在 21h，不泄漏给核心层。2026-12-09 由单文件约 1170 行拆为 21a–21j，路由、状态码、响应头、CSP 与 JSON 形状不变。
- **允许导入**：`node:http`、`./http-types.js`、`./http-util.js`、`./http-views.js`、`./request-guard.js`、`./ws-hub.js`、`./panel-windows.js`、`./panel-actions.js`、`./panel-page.js`、`./api-routes.js`、`./router.js`。
- **主要函数**：`createHttpServer(deps)`；原样再导出 `statusUrl`、`HttpServerDeps`、`AgentHubHttpServer`、`CHILD_FORBIDDEN_MESSAGE`、`WS_CLOSE_DAEMON_STOPPING`、`taskView`、`eventView`、`handbackView`、`uiView`。
- **约束**：
  - 每个请求先校验 Host 白名单；注入了 `childGuard` 时 HTTP 与 WS 升级先查来源，子代理进程组 `403`、无法核实 `503`；
  - Bearer 路由只检 Host + Bearer；浏览器路由免登录，对非 GET/HEAD 与 WS 强检同源 Origin，GET 带了 Origin 也检；绝不返回 CORS 放行头；接手类控制接口（handoff / handback / resume-limit / retry / abort）与 `POST /api/panel/call` 两种凭证任一即可；
  - 对 `registry-store` 严格只读，任务状态变更一律经由 `TaskManager`；对外 JSON 一律 `snake_case`，任务与事件视图不含 `owner_token`；错误码映射 `not_found→404`、`owner_mismatch→403`、`invalid_state→409`、`invalid_input→400`；
  - `PATCH /api/config` 串行执行，`launchAtLogin` 失败退回原值并返回 500；`POST /api/daemon/stop` 先 `gracefulStopAll` 回统计，响应发完再关服务；
  - attach WS 握手先调 `canAcceptAttach(id)`（不通过 `409`），接受后发确认帧并通知 `onAttachConnected`，断连通知 `onAttachDisconnected`。

#### 21a. `src/daemon/http-types.ts`
- 用途：HTTP 门面的公共类型与地址工具，不含运行时状态。主要内容：`HttpServerDeps`、`AgentHubHttpServer`、`statusUrl(port)`。
- 允许导入：`node:http`（仅类型）、`../infra/security.js`（仅类型）、`../store/*`（仅类型）、`../core/task-manager.js`（仅类型）。

#### 21b. `src/daemon/http-util.ts`
- 用途：无状态 HTTP 工具与错误映射。主要函数：`HttpError`、`toHttpError`、`readJsonBody`（1 MiB 上限）、`str` / `optBool` / `optStr` / `intParam` / `numParam`、`SECURITY_HEADERS`、`sendJson` / `sendHtml` / `page`；路由类型 `Route` / `RequestCtx` / `Auth` / `Body`。
- 允许导入：`node:http`（仅类型）、`../shared/paths.js`、`../store/config-store.js`、`../store/registry-store.js`、`../core/task-manager.js`。

#### 21c. `src/daemon/http-views.ts`
- 用途：对外 snake_case 视图，统一脱敏（绝不带 owner_token）。主要函数：`taskView`、`eventView`、`humanChatView`（面板私聊给主控的唯一 JSON 形态，`reply` 的 `unsynced_human_chat` 直接用它）、`handbackView`（= 交还编号 + 完整度 + `humanChatView` + 历史起点）、`turnView`、`currentModelView`、`uiView`。
- 允许导入：`../shared/types.js`、`../shared/model-catalog.js`、`../infra/security.js`、`../core/task-manager.js`（仅类型）。

#### 21d. `src/daemon/request-guard.ts`
- 用途：请求准入，子代理进程组拦截与三种路由鉴权。主要函数：`createRequestGuard(deps)` 返回 `rejectChild(req)` 与 `authorized(req, method, auth)`；常量 `CHILD_FORBIDDEN_MESSAGE`。
- 允许导入：`node:http`（仅类型）、`./http-util.js`（仅类型）、`./http-types.js`（仅类型）。

#### 21e. `src/daemon/panel-windows.ts`
- 用途：面板小窗的存活追踪与开窗节流，只管是否弹窗，不碰任务状态。主要函数：`createPanelWindows(deps, uiClientCount)` 返回 `hostKey`、`markPanelSeen`、`touchPanelActivity`、`pendingSelect`、`openPanelWindow`（reused / opened / throttled / unavailable）、`maybeAutoOpenUi`。
- 允许导入：`./http-types.js`。

#### 21f. `src/daemon/panel-actions.ts`
- 增量详情（2026-12-09）：`knownTurnsFrom(get)` 从 REST 查询串或 app_* 参数读 `known_timeline` / `known_turns` / `known_turn_id`（三项齐全且合法才生效）；详情输出加 `turns_from`、`timeline_key`。MCP 侧 `app_snapshot` / `app_task_detail`（23g）原样转发这三项。
- 用途：REST 路由与 `POST /api/panel/call` 共用的面板动作。主要函数：`createPanelActions(deps, windows)` 返回 `ops`、`panelSnapshot`、`panelCalls`（app_* 分发表）、`patchConfig`。
- 允许导入：`../shared/paths.js`、`../shared/panel-snapshot.js`、`../core/task-manager.js`（仅类型）、`./http-types.js`、`./http-util.js`、`./http-views.js`、`./panel-windows.js`。

#### 21g. `src/daemon/panel-page.ts`
- 用途：面板网页入口。`GET|HEAD /` 与 `/panel`（内联首屏快照，CSP 按脚本哈希放行；只允许 DSH 桌面窗口 `dsh-app://app` 嵌入：`frame-ancestors dsh-app://app`、不发 `X-Frame-Options`，decisions 2026-12-10）；`GET /open-panel`（仅顶层导航，带节流）。主要函数：`createPanelPages(deps, windows, panelSnapshot)` 返回 `servePanelPage`、`serveOpenPanel`。
- 允许导入：`node:http`（仅类型）、`node:fs`、`node:path`、`node:crypto`、`../shared/paths.js`、`./http-types.js`、`./http-util.js`、`./panel-windows.js`、`./panel-actions.js`。

#### 21h. `src/daemon/ws-hub.ts`
- 用途：WebSocket 中枢，`/ws/ui`（强检 Origin）与 `/ws/attach/:id`（Bearer）；心跳；停机关闭码 1001。主要函数：`createWsHub(deps, requests)` 返回 `uiClientCount`、`onUpgrade`、`closeWebSockets`；常量 `WS_CLOSE_DAEMON_STOPPING`。
- 允许导入：`node:http`（仅类型）、`node:crypto`、`ws`、`./http-types.js`、`./http-views.js`、`./request-guard.js`（仅类型）。

#### 21i. `src/daemon/api-routes.ts`
- 用途：REST 路由表（主控接口、面板接口、配置接口），每条路由的鉴权类别在此定死。主要函数：`createApiRoutes(deps, actions, windows)` 返回 `Route[]`。
- 允许导入：`../shared/paths.js`、`./http-types.js`、`./http-util.js`、`./http-views.js`、`./panel-actions.js`（仅类型）、`./panel-windows.js`（仅类型）。

#### 21j. `src/daemon/router.ts`
- 用途：请求分发。依次做子代理拦截、Host 白名单、`/api/` 路由匹配（404 / 405 / 401 / 403）、错误映射、面板网页入口。主要函数：`createRequestHandler(deps, routes, requests, pages)`。
- 允许导入：`node:http`（仅类型）、`../core/task-manager.js`、`./http-types.js`（仅类型）、`./http-util.js`、`./request-guard.js`（仅类型）、`./panel-page.js`（仅类型）。

### 22. `src/daemon/main.ts`
- **大白话**：Daemon 启动开关——装好所有组件、恢复断电前状态（含后台补清上次没撕的 DSH 沙箱标记：`sweepDshSandboxMarks`，结果写 `daemon.log`，不阻塞启动）、写 `runtime.json`、拉托盘（`DesktopIntegration` 默认关闭，只有进程入口启用）、写 `daemon.log`、听关闭信号体面收尾。
- **允许导入**：`../shared/paths.js`、`../infra/atomic-fs.js`（S5 新增：后台进程 stdio 指向 NUL，须自写 `daemon.log`）、`../infra/runtime-file.js`、`../infra/security.js`、`../infra/win-process.js`、`../infra/job-object.js`（连接守卫：`observeJobs` + `ProcessGroupGuard`）、`../store/*`、`../core/task-manager.js`、`./http-server.js`。

### 23. `src/mcp/server.ts`
- **大白话**：插在三大主控上的 7 工具插座（组合根，宿主支持界面时再加面板工具）——检测到自己是子代理就闭嘴返空，Daemon 没开就直说“请跑 `agenthub start`”。2026-12-09 由单文件约 860 行拆为 23a–23g，工具名、描述、schema 与服务说明逐字不变。
- **允许导入**：`@modelcontextprotocol/sdk`、`../shared/panel-snapshot.js`（仅再导出 `formatHostName`）、`./descriptions.js`、`./host-detect.js`、`./scopes.js`、`./tools.js`、`./apps.js`、`./tool-util.js`（仅类型）（**绝不导入 `registry-store` 或 `adapters`！**）。
- **主要函数**：`buildAgentHubServer()`（装配标准工具与面板界面，`oninitialized` 里按客户端能力打开 UI 工具和资源，design §6.4）、`buildChildModeServer()`（`AGENTHUB_CHILD=1`：空工具列表，拒绝一切调用）；原样再导出 `SERVER_NAME`、`SERVER_VERSION`、全部文案常量、`detectMasterHost`、`detectUiSupport`、`formatHostName`、`UI_EXTENSION`、`AGY_UI_EXTENSION`、`APP_MIME`、`CARD_URI`、`PANEL_URI`。
- **约束**：Daemon 没开时所有工具返回「AgentHub 未运行」提示，绝不暗中拉起；每次调用现读 `runtime.json`；工具描述逐字取自 design.md §7.1；入参 `task_id` 同时兼容 `"#1"` 与 `"1"`；客户端未声明 MCP Apps 能力时只有 7 个纯文本工具。

#### 23a. `src/mcp/descriptions.ts`
- 用途：对外文案常量：`SERVER_INSTRUCTIONS`、`TOOL_DESCRIPTIONS`、`APP_TOOL_DESCRIPTIONS`、`NOT_RUNNING_MESSAGE`、`CHILD_REFUSED_MESSAGE`、`SCOPE_EXPIRED_MESSAGE`。允许导入：无。

#### 23b. `src/mcp/daemon-client.ts`
- 用途：Daemon 本地 HTTP 客户端，经 `runtime.json` 找端口和主令牌，支持取消和超时。主要函数：`callDaemon`、`DaemonNotRunning`、`query`、`panelPageUrl`、`daemonOrigin`、`FETCH_TIMEOUT_GRACE_MS`。
- 允许导入：`../infra/runtime-file.js`。

#### 23c. `src/mcp/tool-util.ts`
- 用途：工具调用的公共外壳：`run`（未运行转提示）、`appRun` / `appResult`（剔除 owner_token）、`idOf`、`clip`、`taskIdSchema`、类型 `ToolResult` / `Json`。
- 允许导入：`zod`、`../shared/paths.js`、`./daemon-client.js`、`./descriptions.js`。

#### 23d. `src/mcp/host-detect.ts`
- 用途：主控宿主识别：`detectMasterHost`（clientInfo 名含 antigravity / claude / codex 归各自宿主，以 `dsh` 开头或含 deepseek 归 `dsh`）、`detectUiSupport`、`codexThreadId`、`agySidecarInstalled`；类型 `PanelMode`；常量 `UI_EXTENSION`、`AGY_UI_EXTENSION`。
- 允许导入：`node:fs`、`node:os`、`node:path`。

#### 23e. `src/mcp/scopes.ts`
- 用途：面板对话作用域表，scope_id ↔ owner_token 只留在本进程内存，上限 200 条：`createScopes()` 返回 `bind` / `restore` / `get` / `owner`。
- 允许导入：`../infra/security.js`、`./tool-util.js`。

#### 23f. `src/mcp/tools.ts`
- 用途：7 个标准工具（spawn / wait / reply / status / cancel / transcript / claim）与 spawn 内联卡片字段（白名单，不含归属令牌）：`registerStandardTools(server, scopes, state)`。
- 允许导入：`@modelcontextprotocol/sdk`、`zod`、`../shared/types.js`、`./daemon-client.js`、`./descriptions.js`、`./host-detect.js`、`./scopes.js`（仅类型）、`./tool-util.js`。

#### 23g. `src/mcp/apps.ts`
- 用途：MCP Apps 面板界面：`ui://` 资源（card / panel）、`open_panel`、仅 app 可见的 `app_*` 工具、Codex 入口 `_meta`；全部默认禁用，由 server.ts 在 initialize 后按能力打开：`registerAppSurface(server, scopes, getHost)`。
- 允许导入：`node:fs/promises`、`@modelcontextprotocol/sdk`、`zod`、`../shared/panel-snapshot.js`、`../infra/security.js`、`./daemon-client.js`、`./descriptions.js`、`./host-detect.js`、`./scopes.js`（仅类型）、`./tool-util.js`。

### 24. `src/cli/index.ts`
- **大白话**：给人在终端敲的 `agenthub` 命令（`start`/`stop`/`ui`/`attach`/`watch`）——第一行先查 `AGENTHUB_CHILD=1`，是子代理就全部拦下。
- **允许导入**：`node:child_process`、`ws`、`../shared/types.js`、`../shared/paths.js`、`../shared/protocol-utils.js`（S6 新增：`attach` 用 `buildCleanChildEnv` 注入 `AGENTHUB_CHILD=1` 并剥离残留 API Key）、`../infra/runtime-file.js`、`../infra/win-process.js`（**绝不导入 `registry-store` 或 `adapters`！**）。
- **关键细节**：
  - `start`：调用 `spawnDetachedDaemonViaGuard`（`job-guard --detach-launch`），若 `breakawaySucceeded === false` 打印提示“可能随主控关闭”；
  - `ui`：调 `openUrlInBrowser` 直接打开 `http://127.0.0.1:<port>/`；
  - `attach <id>`：先调 `GET /api/tasks/:id/attach-spec`（遇 `409` 直接报错退出防双开）→ 连 `WS /ws/attach/:id` 并**等待服务端发送接受确认帧后**，才在 `spec.cwd` 下注入 `AGENTHUB_CHILD=1` 继承 stdio 启动真实 `.exe` 原生 CLI；**Daemon 停机导致 WS 重连失败时绝不干扰原生 CLI，等用户退出 CLI 后安静退出**；
  - `watch`：长轮询 `GET /api/events/wait`，收到事件打印 JSON 并 `exit 0`。
  - `install-dsh` / `uninstall-dsh`（2026-12-10，实现在 `src/cli/install-dsh.ts`，允许导入 `node:child_process`、`node:fs/promises`、`node:path`、`node:os`）：
    `renderDshPlugin` 把仓库 `dsh-plugin/` 复制到 `<数据目录>/dsh-plugin`，`.js` / `.mjs` 里的字符串占位符 `"__AGENTHUB_NODE_EXE__"`、`"__AGENTHUB_MCP_SERVER_JS__"`、`"__AGENTHUB_PANEL_URL__"`
    整段换成 `JSON.stringify(本机值)`（端口取运行中的 Daemon，否则配置文件，否则 43900），留有不认识的占位符就报错；
    `installDshPlugin` 在 `~/.dsh/profiles/desktop`（`DSH_HOME` 可覆盖）里用 DSH 安装包自带的 `resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs`（由 AgentHub 的 Node 运行）
    执行 `pnpm add link:<插件目录> --store-dir=<store>`，再把 `agenthub-dsh` 加进 `package.json` 的 `dsh.profile.bundles`（DSH 只加载清单里的 bundle）；store 沿用 `node_modules/.modules.yaml` 记的那个（换 store pnpm 会拒绝），没有才用 profile 里的 `.pnpm-store`；
    插件 `dsh/client.js` 除右侧栏标签页外，还在输入框右侧扩展位 `conversation.input.right` 挂一个不可见组件（id `agenthub-sync`）借用本会话的 `inputActions`，
    只接受来源等于面板地址的 `agenthub:*` 消息，`fill-draft` 用 `insertText(text, captureInsertion())` 填进屏幕上那个对话的草稿、绝不调用 `submit()`；
    任何一步失败把 `package.json` / `pnpm-lock.yaml` 恢复原样；没有 profile（没开过 DSH）直接报错。`uninstallDshPlugin` 先取消 bundle 登记再 `pnpm remove`，并删掉 pnpm 留下的 `node_modules/agenthub-dsh` 链接（只删链接）；CLI 再删生成目录。

### 25. `web/`（4 个极简文件 + `tsconfig.web.json` 零打包编译）
- `web/index.html`、`web/styles.css`、`web/api.ts`、`web/app.ts`：由 `tsc -p tsconfig.web.json` 直接编成 `dist/web/*.js` 浏览器原生 ES Module，Daemon 直接静态托管；界面展示纯数字 `id` 为 `#${task.id}`。

### 运行参数、同步与原生会话（2026-12-08 增补）
- `adapters/adapter.ts`：`AdapterCallbacks` 增 `onRuntimeInfo?` / `onThinking?`；`HarnessAdapter` 增可选 `archiveSession?` / `deleteSession?`；`isSessionUuid`。
- `adapters/agy.ts` 允许导入增加 `node:fs`、`node:os`（原生删除时兜底工作目录）。
- `infra/job-object.ts`：`runInJob()` 在笼子里跑短命令（限时、整树强杀、不抛错）。
- `core/task-manager.ts`：`archiveTask`（含原生同步）、`deleteTask`、`reply` 自动补齐、未同步私聊计数；`core/panel-timeline.ts`：`buildSyncMessage`、`appendThinking`。
- `store/registry-store.ts`：`removeTask`（编号不回收）。
- `mcp/server.ts`：`detectMasterHost`、面板 scope 映射（只在内存）。

### 模型清单、空闲回收与打开目录（2026-12-08 增补）
- `shared/model-catalog.ts`（允许导入 `./types.js`）：内建模型清单、`formatDisplayModel`、`splitAgyModel`、`matchModelOption`。
- `adapters/codex.ts`：`parseCodexModels`、`listModels()`（`HarnessAdapter` 可选方法，只读 `models_cache.json`）。
- `core/task-manager.ts`：`transcript` 的 `tail` / `unsyncedOnly`、`recycleIdleProcess`、`modelOptions`、`setModel`、`taskCwd`；`core/panel-timeline.ts`：`firstUnsyncedTurnId`。
- `infra/win-process.ts`：`openDirectoryInExplorer`（`%SystemRoot%\explorer.exe`，不经 shell）；由 `daemon/main.ts` 注入 `http-server`。

### `mcp-app/`（MCP Apps 前端 + `tsconfig.mcp-app.json`）
零依赖、零打包器：`tsc -p tsconfig.mcp-app.json`（`rootDir: mcp-app`，编到 `dist/mcp-app/js/`）后由 `scripts/build-mcp-app.mjs` 去掉 `import`/`export` 前缀、按固定顺序首尾相接，与 `styles.css` 一起内联成两个自包含 HTML：`card.html`（聊天内联卡，< 20 KB）和 `panel.html`（唯一面板，< 96 KB）。全部节点只用 `createElement` / `createElementNS` + `textContent` 构建，禁用 innerHTML / eval / 外链。

- `common.ts`：零依赖 SEP-1865 桥、`el()` 等 DOM 小工具、内联 SVG 图标与品牌图标、状态与模型文案、宿主主题适配（card 与 panel 共用）。
- `card.ts`：聊天内联卡（`common` + `card`）。
- `panel.ts`：面板入口，只做装配与启动（骨架节点挂载、全局事件、宿主桥回调、DIRECT / MCP Apps 两种容器的首屏引导）。
- `panel/`：面板按职责拆成 9 个模块（2026-12-09）。拼成单文件后所有模块共用一个脚本作用域，因此可变状态只存在于 `state.ts` 导出的唯一对象 `S`（顶层不再有 `let`），各文件顶层名字不得重名（构建时检查）。

| 拼接顺序 | 模块 | 职责 |
|---|---|---|
| 0 | `common` | 公共桥与小工具（永远在最前） |
| 1 | `panel/state` | 类型、常量、`S` 状态对象、选择器；不依赖其他面板模块 |
| 2 | `panel/dom` | 面板图标、骨架节点、`paint`（按内容签名重画）、`toast`、剪贴板、通用按钮 |
| 3 | `panel/api` | 传输层（MCP Apps `callServerTool` / Daemon `POST /api/panel/call`）、严格串行 `call`、快照与轮询、`act` 防连击；嵌在 DSH 侧栏（直连 + `host=dsh` + 有父页面）时与 AgentHub 插件握手（`agenthub:hello` → `agenthub:bridge-ready`），`fillDshDraft` 发 `agenthub:fill-draft` 并等 `agenthub:fill-result`（3 秒超时），只跟 `dsh-app://app` 说话 |
| 4 | `panel/list` | 右列清单与对话树、三点菜单、删除确认 |
| 5 | `panel/header` | 标题区、模型与思考强度浮层、顶部提示条 |
| 6 | `panel/timeline` | 对话流、极简 Markdown、轮次 / 过程 / 文件 |
| 7 | `panel/composer` | 输入框、同步给主控（含手动打开二次确认）；直连模式先试 `fillDshDraft` 填进 DSH 当前对话的输入框（不发送），不成再复制到剪贴板 |
| 8 | `panel/settings` | 设置对话框 |
| 9 | `panel/render` | 总渲染入口 |
| 10 | `panel`（入口） | 装配并启动，必须最后：顶层立即 `render()` 并开始轮询 |

模块间互相引用（api、list、render 等）都是函数声明，拼接后会提升，调用与顺序无关；顺序只约束顶层求值时要用到的值。同一页面同时跑在 MCP Apps iframe 与 Daemon 托管的 `DIRECT` 直连页，二者只在 `api` 的 transport 与 `panel` 的启动分支上不同。

**增量更新（2026-12-09）**：`api` 每次拉快照 / 详情都带上本地已持有的不变前缀（开头连续已结束的回合、最后两个除外），把后端回的尾部并回本地；`timeline` 按回合对象缓存内容签名与节点，不变回合直接复用节点，只重算重画新回合和末尾回合。独立网页（DIRECT，且不是 Antigravity sidecar）另订阅同源 `/ws/ui`：选中任务的流式文本 / 过程、任何任务的状态变化与事件都会去抖 250ms 后提前拉一次快照（数据仍走同一条 app_snapshot，推送只缩短等待）；从没连上过则连续 3 次失败后放弃，连上过则 5 秒间隔重连。MCP Apps iframe 照旧纯轮询。

**正在回复提示（2026-12-10）**：`timeline` 里回合运行中，回复末尾一直挂一个“〰 三点依次起伏 + 正在回复”（还没有任何文字 / 过程时写“思考中”），代替原来只在空白时出现的“思考中…”。DeepSeek Harness 只推每一步定稿的整段，这样等待期间也看得出还在回；系统“减少动态效果”时随全局规则静止。品牌：`common` 加 DeepSeek Harness 简笔鲸鱼图标（`--brand-deepseek`）与名称。
- `plugin/`：可选的 Antigravity 插件清单。

### 原生程序 `native/agenthub-tray.c`
- 纯 Win32 托盘：悬停显示状态与端口、双击打开状态页、右键两项；退出经 `MessageBoxW` 确认后运行 `node <cli> stop`；监视父 Daemon，退出即删图标；`--no-icon` 仅供测试。

### 26. `skills/agenthub-routing/SKILL.md`
- **大白话**：可选挂给主控的极简使用说明，教它何时派谁、worktree 建失败就立刻停、看到用户接手别傻刷 `wait`。

---

## 附：依赖边界总检表（全局 DAG 严格无环）

| 模块层 | 允许依赖 | 严禁依赖 |
| --- | --- | --- |
| `shared/` (L0) | 仅 `node:path`、`node:os` | 其他所有层与第三方包 |
| `infra/` (L1) | `shared/` + Node stdlib | `store` / `adapters` / `core` / `daemon` / `mcp` / `cli` / `ws` |
| `store/` (L2) | `shared/` + `infra/` + `zod` | `adapters` / `core` / `daemon` / `mcp` / `cli` / `ws` |
| `adapters/` (L3) | `shared/` + **`infra/job-object` + `infra/win-process`** + `@anthropic-ai/claude-agent-sdk` | `infra/runtime-file` / `infra/security` / `store` / `core` / `daemon` / `mcp` / `cli` / `ws` |
| `core/` (L4) | `shared/` + `infra/` + `store/` + `adapters/` | `daemon` / `mcp` / `cli` / `web` / **`ws`** |
| `daemon/` (L5) | `shared/` + `infra/` + `store/` + `core/` + `ws` | `adapters/` / `mcp/` / `cli/` |
| `mcp/` & `cli/` (L5) | `shared/` + `infra/runtime-file` (+ `win-process` 仅 CLI) + SDK/`ws` | **`store/`** / **`adapters/`** / **`core/`** |
