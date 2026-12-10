# AgentHub 架构设计与接口契约（阶段 3）

状态：已审定（阶段 3 闸门已于 2026-12-06 通过；同步 S1–S7、2026-12-07 轻量化改造、2026-12-08 面板方案 A 与连接守卫）· 修订 2026-12-08  
前置输入：[charter.md](./charter.md)、[phase1-research.md](./phase1-research.md)、[requirements.md](./requirements.md)、[decisions.md](./decisions.md)  
配套蓝图：[blueprint.md](./blueprint.md)（逐文件伪代码骨架、依赖白名单与 TODO 清单）

---

## 1. 技术栈、工具链与开源标准落点

> **大白话总览**：整套项目只用一门语言（TypeScript），不装打包器、不装前端框架、不装数据库引擎；编译用 TypeScript 自己的 `tsc`，测试用 Node 自己内置的 `node:test`，外加一个 150 行纯 C 写的 Windows 小看门人（`job-guard.exe`）专门管“进程笼子”和“脱离父进程独立启动”。

### 1.1 运行时与构建链
- **主语言**：TypeScript（`strict: true`，Node ESM，`"type": "module"`）。
- **运行时**：Node.js（本机 Scoop Node `26.12.1` / npm `11.20.0`；开源声明 `node >= 22`）。项目内 `package.json` + `package-lock.json`，安装一律 **`npm ci --omit=optional --ignore-scripts`**（精确锁版本，绝不全局裸装）。
- **编译与测试（零冲突、零可选二进制依赖）**：
  - 后端编译：`tsc -p tsconfig.json` → `dist/`；
  - 前端编译：`tsc -p tsconfig.web.json` → `dist/web/`（原生浏览器 ES Module，Daemon 直接托管，零打包器）；
  - 测试编译与运行：`tsc -p tsconfig.test.json` → `dist-tests/`（不污染 `dist/` 布局），随后执行 Node 内置 `node --test`（`node:test` + `node:assert/strict`）。
  - **已放弃 `esbuild` 与 `vitest`**（二者依赖 optional dependencies 下载原生程序，会与 Claude SDK 必用的 `--omit=optional` 冲突）。
- **Win32 辅助程序**：`native/job-guard.c`（纯 Win32 API，零第三方依赖），使用本机 VS 2026 MSVC（`cl /O2 /MT`）编译至 `bin/job-guard.exe`，负责两件事：① 每任务独立 Job Object 进程笼子；② `--detach-launch` 独立启动 Daemon 尝试脱离父 Job。
- **默认监听端口**：`127.0.0.1:43900`（避开本机已用端口，支持配置与 `AGENTHUB_PORT` 覆盖）。
- **默认持久数据目录（专业开源标准）**：
  - Windows：`%LOCALAPPDATA%\AgentHub\`（本机即 `C:\Users\panyu\AppData\Local\AgentHub\`，天然位于代码仓库外，避免第 5 阶段自举时子代理读到主令牌）；
  - macOS：`~/Library/Application Support/AgentHub/`（预留开源跨平台）；
  - Linux：`$XDG_DATA_HOME/agenthub/` 或 `~/.local/share/agenthub/`；
  - 全平台均支持环境变量 `AGENTHUB_DATA_DIR` 一键覆写（仅禁止误配进仓库 `.local/`）。

### 1.2 依赖清单（极简锁定）
- **生产依赖（仅 5 个，均已精确锁定）**：
  1. `@modelcontextprotocol/sdk@1.32.2`：官方 stdio MCP Server SDK（服务名固定 `agenthub`）；
  2. `@anthropic-ai/claude-agent-sdk@0.3.337`：仅用于调用 `getSessionMessages` / `listSessions` 读 Claude 接手后历史（`--omit=optional` 跳过附带二进制，自动带入 `@anthropic-ai/sdk@1.17.0` 等 105 个子包）；
  3. `ws@8.23.1`：本地 WebSocket 服务与 `attach` 长连接客户端；
  4. `zod@4.6.7`：MCP 工具入参与 `config.json` 校验（全树共用唯一一份）；
  5. `@modelcontextprotocol/ext-apps@2.0.4`：MCP Apps 侧边栏与内联状态卡（用 `--ignore-scripts` 安装；接入代码在本分支第 2 批）。
- **开发依赖（仅 3 个）**：`typescript@6.0.3`（**必须锁 `6.x` 纯 JS 零依赖版**；TS 7.x 将原生编译器放入 `optionalDependencies`，会与 `--omit=optional` 冲突）、`@types/node@22.20.7`（与 `engines >= 22` 对齐）、`@types/ws@8.18.2`。

---

## 2. 分层架构与严格单向依赖图（零循环依赖）

> **大白话**：代码像 6 层叠罗汉，**上层只能调用下层，下层绝对不知道上层的存在**。这样改底层不会牵一发动全身，你也永远不会看到 A 调 B、B 又调回 A 的死循环屎山。

```mermaid
flowchart TD
    L5["Layer 5: 接口与入口层\ndaemon/http-server · daemon/main · mcp/server · cli/index · web/*"]
    L4["Layer 4: 核心编排层\ncore/task-manager · core/panel-timeline · core/state-machine · core/conflict-tracker"]
    L3["Layer 3: Harness 适配层\nadapters/adapter · claude · codex · agy · index"]
    L2["Layer 2: 持久化与事件总线层\nstore/config-store · registry-store · event-store"]
    L1["Layer 1: 基础设施层\ninfra/atomic-fs · runtime-file · security · job-object · win-process · workspace-diff"]
    L0["Layer 0: 纯类型与纯工具层\nshared/types · paths · protocol-utils"]

    L5 --> L4
    L5 --> L2
    L5 --> L1
    L5 --> L0
    L4 --> L3
    L4 --> L2
    L4 --> L1
    L4 --> L0
    L3 --> L1
    L3 --> L0
    L2 --> L1
    L2 --> L0
    L1 --> L0
```

**四条架构硬规则（写入代码评审检查项）**：
1. **`Layer 3 (adapters)` 绝不导入 `Layer 2 (store)` 或 `Layer 4 (core)`**：适配器只管跟官方 CLI 说 JSON 话，通过回调向上报事件。
2. **`Layer 4 (core)` 绝不导入 `ws` 或 HTTP 对象**：`TaskManager` 只认字符串 `attachConnId`，真正的 `WebSocket` 实例完全留在 `Layer 5 (http-server)`，核心层需要断开某条连接时只调注入的回调函数。
3. **`Layer 5 (mcp / cli / http-server)` 绝不导入 `Layer 3 (adapters)`**：`mcp` 与 `cli` 只读 `infra/runtime-file.ts` 并通过带令牌本地 HTTP 调 Daemon（`attach` 启动命令由 Daemon 的 `/api/tasks/:id/attach-spec` 下发）。
4. **全仓禁止修改 `process.env`**：子进程所需环境变量一律通过构造全新 `env` 对象传给子进程，绝不污染当前进程全局环境（防止并发串账号）。

---

## 3. 目录布局与持久数据文件

### 3.1 仓库源码结构（全仓约 25 个短小文件）
```text
AgentHub/
├── bin/
│   ├── agenthub.cmd            # Windows CLI 入口（调用 node dist/cli/index.js）
│   ├── agenthub-tray.exe       # MSVC 编译产物（gitignored，系统托盘）
│   └── job-guard.exe           # MSVC 编译产物（gitignored，由 scripts/build-job-guard.ps1 生成）
├── native/
│   ├── job-guard.c             # 零依赖 Win32 辅助（每任务命名 Job Object + --detach-launch + --new-console + --conn-guard）
│   ├── job-guard.manifest      # 被资源管理器启动时不分配控制台（开机自启不闪黑框，Win11 24H2+）
│   └── agenthub-tray.c         # 系统托盘图标
├── scripts/
│   └── build-job-guard.ps1     # 用本机 MSVC 编译两个 exe（-Only tray 只编托盘；-Only guard 不碰托盘）
├── skills/
│   └── agenthub-routing/
│       └── SKILL.md            # 可选精简路由 Skill（教主控何时派谁、worktree 失败即停等）
├── src/
│   ├── shared/                 # Layer 0: types.ts, paths.ts, protocol-utils.ts
│   ├── infra/                  # Layer 1: atomic-fs.ts, runtime-file.ts, security.ts, job-object.ts, win-process.ts, workspace-diff.ts
│   ├── store/                  # Layer 2: config-store.ts, registry-store.ts, event-store.ts
│   ├── adapters/               # Layer 3: adapter.ts, claude.ts, codex.ts, agy.ts, index.ts
│   ├── core/                   # Layer 4: state-machine.ts, conflict-tracker.ts, panel-timeline.ts, task-manager.ts
│   ├── daemon/                 # Layer 5: http-server.ts, main.ts
│   ├── mcp/                    # Layer 5: server.ts
│   └── cli/                    # Layer 5: index.ts
├── web/                        # Layer 5: index.html, styles.css, api.ts, app.ts（tsc 直编浏览器 ESM）
├── tests/                      # node:test 单元测试
└── docs/                       # 项目文档
```

### 3.2 持久数据文件（默认 `%LOCALAPPDATA%\AgentHub\`）
全部写盘统一经过 `infra/atomic-fs.ts` 的**按文件串行写入队列 + 临时文件 → `fsync` → 原子改名替换**：
- `config.json`：用户配置（限定授权包装语原文、看门狗分钟数 `5`、往返软上限 `6`、空闲回收分钟数 `10`、`wait` 默认超时 `45` 秒、全局事件保留条数 `5000` / 天数 `7`、端口 `43900`、`agy` 防递归开关）。
- `registry.json`：任务元数据登记表（`nextTaskNum`、`tasks: Record<string, TaskRecord>`）。**内部任务 ID 一律用纯数字字符串 `"1"`、`"2"`**（避免 `#` 进入 URL 被当作片段分隔符截断）；`"#1"` 仅作前端与文本展示格式，MCP 与 CLI 入参同时兼容 `"#1"` 与 `"1"`。
- `events.jsonl` + `events-meta.json`：全局单调递增 `seq` 事件日志与独立高水位元信息（`highWaterSeq`、`minRetainedSeq`）。正常追加只写 `events.jsonl`（省去每次额外 `fsync + rename`）；裁剪时按**先写 `events-meta.json`、再原子重写 `events.jsonl`** 的顺序执行；启动恢复时 `globalSeq = Math.max(文件中最大 seq, highWaterSeq)`、`minRetainedSeq = Math.max(meta.minRetainedSeq, 文件首条 seq；文件为空则取 highWaterSeq + 1)`，杜绝崩溃重号或游标错判。
- `runtime.json`：当前运行中 Daemon 的动态元信息（`pid`、`port`、`masterToken`、`startedAt`），Daemon 正常退出时清除；存活判断统一走 `GET /api/health`。

---

## 4. 并发安全、事件流与状态机核心设计

> **大白话**：这一节解决最容易写炸的 3 个问题——“抢锁死锁”、“旧进程迟到报假警”、“事件写丢或游标误报过期”。

### 4.1 单任务锁的 3 条铁律（彻底消灭死锁）
1. **所有改任务状态的入口必须进同一把单任务锁 `withTaskLock(taskId, fn)`**：包括 HTTP/MCP 操作、适配器回调（`onSessionReady` / `onTurnCompleted` / `onQuotaExhausted` / `onProcessExited`）、全部定时器（看门狗、空闲回收、打断超时、attach 等待/重连超时）以及 `attach` 连接/断开回调。
2. **锁内绝不 `await` 任何外部耗时等待**：锁内只做「重读最新状态 → 表驱动校验 → 改内存状态 → 原子落盘 → 写事件 → 发起异步动作/设定时器」并立刻释放锁；打断等待（10 秒）和 `attach` 连入等待（30 秒）一律靠**定时器 + 回调重新进锁**完成，彻底消除 `handoff` 与 `onAttachConnected` 互相死等。
3. **每次进锁后必须重新读取最新 `TaskRecord`**：绝不信任进锁前读到的旧状态。

### 4.2 进程代际号（`generation`）与接手代次（`handoffEpoch`）防迟到回调
- 每次调用 `adapter.startSession` 为该任务生成一个单调递增的 `generation`（第 1 代、第 2 代……），并由 `RunningSessionHandle` 携带；每次发起接手/接管递增 `handoffEpoch`；
- **所有适配器回调与全部定时器**（看门狗、空闲回收、打断超时、attach 等待/重连）创建时均捕获 `{ generation, handoffEpoch }`，进锁后先与当前任务运行态比对，**不一致直接丢弃**（`clearTimeout` 拦不住“已触发、正排在锁外等锁”的回调）；
- 凡是由 AgentHub 主动发起的关闭（空闲回收、`cancel`、`handoff`、`agenthub stop`），均在 `handle` 上置 `expectedExit = true`，防止退出回调误写 `turn_failed`；
- **接手拉起终端的唯一触发点**：存在后台进程时，**唯一拉起点**为进锁处理 `onProcessExited(当代 generation)` 且 `state === 'handing_off'`（配合 `rt.terminalLaunched` 幂等标记防双开）；10 秒打断超时定时器**只负责 `forceKill` 兜底，不直接拉起终端**；`interrupt()` / `closeGracefully()` 的异常（如 `EPIPE`）一律吞掉并记日志，绝不打断状态流转。

### 4.3 全局事件序列与裁剪一致性
- **单一逻辑队列防嵌套自锁**：`atomic-fs.ts` 拆为公开排队函数与不排队内部函数（`*Unqueued`），硬规则：**`enqueueFileOp` 回调内禁止调用同键的公开写函数**。`EventStore` 统一使用逻辑队列键 `"events"`，把追加、写 `events-meta.json`、裁剪重写全部放在该队列内并只调 `*Unqueued` 版本；
- **先落盘再唤醒**：`EventStore.append()` 必须等 `events.jsonl`（以及触发裁剪时的 `events-meta.json` + 重写）在 `"events"` 串行队列中落盘完成后，再唤醒所有挂起的 `wait` / `watch`；
- **纯全局裁剪（带滞回余量）与崩溃一致**：只按**全局规则**裁剪旧事件（超过 `maxTotalEvents + slack` 时裁回 `maxTotalEvents`，其中默认上限 `5000`、余量 `slack = max(50, 10%)` 即 `500`，避免满额后每追加一条重写整文件；另丢弃超过 `retentionDays` 天默认 `7` 天的旧记录），严格按**先写 `events-meta.json`（含最新 `highWaterSeq` 与 `minRetainedSeq`）、再原子重写 `events.jsonl`** 执行；加载时如发现末尾半行或低于 `minRetainedSeq` 的旧行自动重写自愈；
- **精确游标过期边界**：调用方请求的是 `after_seq + 1` 起的新事件，因此仅当 **`(after_seq > 0 && after_seq + 1 < minRetainedSeq) || after_seq > globalSeq`** 时，`wait` 返回 `{ status: 'cursor_expired', latestSeq, message: '游标过期，请调用 status 同步' }`（单次默认最多返回 `limit = 100` 条并带 `hasMore`）。
- `wait` 返回每条事件的 `reply_text` 超过 `8000` 字符时截断并附 `truncated: true`。

### 4.4 表驱动状态机（`src/core/state-machine.ts`）
- 采用纯函数表驱动接口：`transition(state, action, ctx) -> { ok: true, nextState } | { ok: false, reason }`，与 `requirements.md` §4 的状态×操作许可矩阵 1:1 映射，可区分引起同一状态变化的不同操作（例如 `working → idle` 区分回合结束 / `cancel` / 进程崩溃 `turn_failed` / `stop` 的 `interrupted_by_stop` / 重启的 `interrupted_by_restart`）。

---

## 5. Win32 辅助程序与三家官方适配器契约

### 5.1 `native/job-guard.c` 模式设计（零依赖 MSVC 编译）
1. **模式一（默认：每任务进程笼子）**：`job-guard.exe --parent-pid <pid> [--job-name <name>] -- <target.exe> [args...]`（生产总是带名字 `Local\AgentHubJob_<daemonPid>_<序号>_<随机>`；同名已存在即退出；不设 `BREAKAWAY_OK`）
   - **自检防 PID 复用（无需外部传时间戳）**：打开 `parent-pid` 后调 `GetProcessTimes` 校验 **`parentCreationTime < selfCreationTime`**（被复用后的新进程创建时间必然晚于 `job-guard` 自身）且父进程仍在运行，不满足则立即退出；
   - **Job 句柄不可继承 + 句柄白名单 + 禁弹崩溃框**：`CreateJobObjectW(NULL, jobName)` 不可继承（若子进程继承了 Job 句柄，`KILL_ON_JOB_CLOSE` 永远不会触发！），并附加 `JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION` 防止后台崩溃弹 WER 对话框挂起；目标进程通过 `STARTF_USESTDHANDLES` + `bInheritHandles = TRUE` 配合 `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` **白名单只继承三个 stdio 句柄**（绝不泄漏 `job-guard` 持有的其他句柄）；
   - 以 `CREATE_SUSPENDED | CREATE_NO_WINDOW` 启动**真实 `.exe`**（绝不启动 `.cmd`/`.bat`，防 BatBadBut 注入），`AssignProcessToJobObject` 后再 `ResumeThread`，零竞态窗口；
   - **严格 MSVC 命令行转义**：C 侧按 Windows `CommandLineToArgvW` 规则转义引号/反斜杠，并用 `job-guard` + 打印 `argv` 的极小测试 `.exe` 做端到端验证（TS 侧 `escapeWinMsvcArg` 仅作基准对照）；用户 prompt **永不**放进命令行参数，一律经 `stdin` / JSON 协议发送；
   - **退出码透明传递与残余子孙清理**：主线程等待目标进程退出后先调用 `TerminateJobObject` 清光残余子孙进程，再**以目标进程的精确退出码退出**（`GetExitCodeProcess` → `ExitProcess(childExitCode)`，确保适配器准确识别 Claude 打断后 exit `1`）；监控线程等待父 Daemon 退出，父进程一死立即 `TerminateJobObject` 并 `ExitProcess(1)` 销毁整棵子孙树；
   - **自身错误约定**：`job-guard` 自身校验或启动失败时，向 `stderr` 输出一行 `job-guard: ...` 并以固定退出码 **`125`** 退出（与目标 CLI 自身退出码区分）。
2. **模式二（独立脱离启动 Daemon）**：`job-guard.exe --detach-launch -- <node.exe> <dist/daemon/main.js>`
   - 目标进程的 stdin/stdout/stderr 一律重定向到 `NUL`（Daemon 自身日志写入数据目录 `daemon.log`，禁止 `console` 输出）；
   - 调用 `CreateProcessW` 带 `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB`；
   - 若父 Job 不允许脱离返回 `ERROR_ACCESS_DENIED`，自动去掉 `CREATE_BREAKAWAY_FROM_JOB` 重试，并在 stdout 输出 `DETACH_FALLBACK=1`，由 `agenthub start` 打印提示“未能脱离父进程 Job，后台程序可能随主控关闭”（注：发生 `DETACH_FALLBACK` 时弹出的接手终端也可能随主控关闭，阶段 4 实测评估是否为接手终端增加 `CREATE_NEW_CONSOLE` 脱离模式）。

3. **模式四（入站连接守卫，常驻行协议）**：`job-guard.exe --conn-guard <listenPort>`（链接 `iphlpapi.lib`、`ws2_32.lib`）。stdin 命令 `ADD <jobName>` / `DEL <jobName>` / `CHECK <clientPort>`，每条回一行（`OK` / `BLOCK <pid>` / `ALLOW <pid>` / `ERR …`），EOF 即退出。
   - `CHECK` 在 `GetExtendedTcpTable(AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS)` 里找 `127.0.0.1:<clientPort> → 127.0.0.1:<listenPort>` 的拥有者，再对每个活动名字临时 `OpenJobObjectW(JOB_OBJECT_QUERY)` + `IsProcessInJob`，查完立即关闭；
   - **守卫绝不长期持有 Job 句柄**：`KILL_ON_JOB_CLOSE` 要等最后一个句柄关闭才触发，常驻句柄会让强杀失效；因此 `ADD` 只记名字（也消除了“登记早于创建”的竞态）；
   - 查不到连接或对方已退出回 `ALLOW 0`，Daemon 侧按拒绝处理。

### 5.2 三家官方适配器要点（全直连真实 `.exe`）

| 维度 | Claude (`adapters/claude.ts`) | Codex (`adapters/codex.ts`) | Antigravity (`adapters/agy.ts`) |
| --- | --- | --- | --- |
| **目标可执行文件** | 真实 `claude.exe`（`PATH` + `%USERPROFILE%\.local\bin\claude.exe`） | 直接解析底层真实原生 `codex.exe`（`@openai/codex-win32-x64` 二进制，绝不经 `codex.cmd`/`cmd.exe`；C6 已实测不带 `CODEX_MANAGED_*` 全链路正常） | 真实 `antigravity-cli.exe`（C7 已实测与 Scoop 转发壳一致，直连真身），**固定入口 `acp --stdio`** |
| **防递归与参数** | 参数数组传 `--strict-mcp-config`、`--mcp-config`、`{"mcpServers":{}}`（纯 JSON 字符串参数，绝不包 POSIX 单引号！）；加 `--forward-subagent-text`；保留内置 `Agent` | **仅在用户 Codex 配置中存在 `[mcp_servers.agenthub]` 小节（含引号或子表）时**传 `-c mcp_servers.agenthub.enabled=false`（C2 实测无该条目时传参会直接 `invalid transport` exit 1；严禁泛搜 `"agenthub"`）；始终设 `AGENTHUB_CHILD=1` | 默认依赖 `AGENTHUB_CHILD=1`（`--include-default-customizations=false` 仅在 `acp` 子命令下存在，由 `agyDisableDefaultCustomizations` 配置项控制，默认 `false`） |
| **全自动与协议** | `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --dangerously-skip-permissions --session-id <uuid>`（续活用 `--resume <uuid>`；C3 已于 2026-12-06 经 `job-guard` 实测无块缓冲，297 块中位间隔 50ms）；`buildAttachSpec` 交互接手同样带 `--dangerously-skip-permissions` | `app-server --stdio`（JSONL 无 `"jsonrpc":"2.0"`）；`initialize` → `initialized` → `thread/start`（**请求用 `approvalPolicy: "never"`, `sandbox: "workspace-write"`**，响应才为 `workspaceWrite`） / `thread/resume` → `turn/start`；交互接手 `resume <threadId> -a never -s workspace-write` | `acp --stdio --dangerously-skip-permissions`；`initialize` 请求 v2（服务端直接协商回 1 不报错，仅 JSON-RPC 报错时用 v1 重试）→ `session/new` / `session/resume` → 可选 `session/set_config_option(model)`（`acp` 无 `--model` 参数）→ `session/prompt`；交互接手 `--resume <id> --dangerously-skip-permissions` |
| **优雅打断与关闭** | stdin 发 `control_request: interrupt`，`expectedExit=true`（exit `1` 正常）；`cancel` 后退役旧进程（`generation++` 防迟到 `result` 竞态），下次 `reply` 自动 `--resume`；AC-8 ⑧ 强杀后可立即 `--resume` | `turn/interrupt`；关闭前必发 `thread/unsubscribe` 防 #16660；回合结论取本轮最终 `agentMessage`（`turn/completed.items` 实测常为空，中间 commentary 不算）；AC-8 ⑧ 强杀后可立即 `thread/resume` | `session/cancel`；AC-8 ⑧ 强杀后可立即 `session/resume`（实测 ACP 会话不产生也不残留 `presence/<id>.lock`） |
| **接手后读回历史** | v1 默认 profile 直接调 `@anthropic-ai/claude-agent-sdk` `getSessionMessages`（绝不改 `process.env`）；未来多 profile 启动短命 `node` 子进程带 `CLAUDE_CONFIG_DIR` 调用；**倒序取最后一条非空 `text` 块** | 短命 `app-server --stdio` 调 `thread/read({ threadId, includeTurns: true })` | `session/load` 收集重放的 `agent_message_chunk` |

---

## 6. 本地 HTTP / WebSocket、鉴权与优雅停机契约

### 6.1 鉴权矩阵（修复 Bearer 不带 Origin 问题）
- **仅监听 `127.0.0.1:<port>`**；
- **所有请求（HTTP + WS）必须校验 `Host` 白名单**：严格匹配 `127.0.0.1:<port>` 或 `localhost:<port>`，否则 `403`；
- **Bearer 通道（MCP / CLI / `attach` / `watch`）**：校验 `Host` + `Authorization: Bearer <masterToken>`（`timingSafeEqual`），**不要求 `Origin` 头**（避免 CLI/MCP 的 POST 被误拒）；
- **浏览器通道（状态页 + 网页 API + `WS /ws/ui`，免登录）**：校验 `Host`；**所有非 GET/HEAD 请求与 WS 握手必须携带同源 `Origin`**（`http://127.0.0.1:<port>` 或 `http://localhost:<port>`），GET/HEAD 仅在携带 `Origin` 时校验；不返回任何 CORS 放行头。已知代价：本机进程可伪造 `Origin`；
- **接手类控制接口**（`handoff` / `handback` / `resume-limit` / `retry` / `abort`）：主令牌或同源 `Origin` 任一即可，供 MCP `app_*` 工具与网页按钮共用；子代理进程组仍由 §6.1.0 在鉴权之前挡掉；
- **打开状态页**：`status_url` 恒为 `http://127.0.0.1:<port>/`；`agenthub ui`、托盘双击直接打开它。`autoOpenUiOnSpawn`（默认关）打开后，`spawn` 时若无 `WS /ws/ui` 连接则经 `rundll32 url.dll,FileProtocolHandler` 弹出（10 秒防抖）；Daemon 启动本身不弹页。

### 6.1.0 子代理进程组连接守卫
- 注入 `ProcessGroupGuard`（`infra/job-object.ts`）后，**每个 HTTP 请求与 WS 升级在任何鉴权之前**先查客户端端口：属于活动子代理 Job → `403 {"error":"禁止子代理进程组访问 AgentHub"}`，持主令牌或伪造 `Origin` 也一样；无法核实（辅助进程故障）→ `503`，不放行。
- 没有活动 Job 时零开销直接放行、不启动辅助进程。笼子生灭经 `observeJobs()` 订阅自动同步，适配器与 `TaskManager` 无感。
- 已知死角：经 WMI / 计划任务代为启动的进程不在 Job 内；主令牌落盘防不住同用户恶意进程。

### 6.1.1 托盘与开机自启
- Daemon 写完 `runtime.json` 后以 detached 拉起 `agenthub-tray.exe --parent-pid --port --node --cli`（不含主令牌）；托盘监视父进程，退出即删图标。右键“退出”经确认框后运行 `node <cli> stop`。
- `launchAtLogin`（默认关）：`PATCH /api/config` 时经 `reg.exe` 写 / 删 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\AgentHub`（`"<job-guard.exe>" --detach-launch -- "<node.exe>" "<dist\daemon\main.js>"`）；失败则开关退回原值。注册表与桌面动作经 `DesktopIntegration` 注入，`startDaemon` 默认关闭，只有进程入口启用。

### 6.2 HTTP & WebSocket 端点清单
| 端点 | 鉴权 | 作用 |
| --- | --- | --- |
| `GET /api/health` | Bearer | 单实例探活（`pid`、`port`、`startedAt`） |
| `POST /api/daemon/stop` | Bearer | 触发优雅停机（先执行 `gracefulStopAll` 返回统计，响应发完后再关闭 HTTP、清 `runtime.json`、落盘日志并退出；每后台进程 3 秒优雅时限，超时经 Job Object 强杀并核对 PID 存活） |
| `POST /api/tasks` | Bearer | MCP `spawn`（对外 JSON 一律 `snake_case`，仅在 `spawn` / `claim` 返回 `owner_token`） |
| `GET /api/tasks` | Bearer / 浏览器 | MCP `status` & 网页分页列表（`owner_token`、`limit`、`before`、`include_archived=0` 过滤归档，默认带 `archived` 字段全返回；视图含 `takeover_channel`、`interrupted_mid_turn`、`initial_prompt_preview`；任务视图与事件视图均不回传 `owner_token` 列表免登录可读） |
| `GET /api/tasks/:id/transcript` | Bearer / 浏览器 | MCP `transcript`（`:id` 为纯数字）；`offset` / `limit` / `tail` / `unsynced_only`（§6.3.3） |
| `POST /api/tasks/:id/open-folder` | Bearer / 浏览器 | 用资源管理器打开该任务自己的 `cwd`（不收客户端路径） |
| `POST /api/tasks/:id/recycle-idle` | Bearer / 浏览器 | 回收空闲后台进程 → `{task_id, recycled, running}` |
| `GET /api/tasks/:id/model-options` | Bearer / 浏览器 | `{harness, current, can_switch, supports_fast, models[]}` |
| `POST /api/tasks/:id/model` | Bearer / 浏览器 | `{model?, effort?, fast?}`，仅空闲态（§6.3.3） |
| `GET /api/tasks/:id/events` | Bearer / 浏览器 | 状态页折叠事件流读取单任务历史事件（默认 200 条、上限 500 条；不含 `owner_token`；新事件由 `WS /ws/ui` 推送） |
| `GET /api/tasks/:id/attach-spec` | Bearer | 为 `agenthub attach` 下发原生 CLI 命令、参数与 `cwd`；**仅在 `state === 'handing_off'`（或重启重连窗口内）且 `attachConnId === null` 时放行，否则 `409 Conflict`** |
| `POST /api/tasks/:id/reply` | Bearer | MCP `reply`（强校验 `owner_token`） |
| `POST /api/tasks/:id/cancel` | Bearer | MCP `cancel`（强校验 `owner_token`） |
| `POST /api/tasks/:id/claim` | Bearer | MCP `claim`（随时允许，向原 owner 发 `claimed`） |
| `GET /api/events/wait` | Bearer | MCP `wait` & `agenthub watch`（`after_seq` 全局游标，须带 `owner_token` 或 `task_ids`，上限 600s；返回 `ok` / `still_running` / `cursor_expired`；客户端断连立刻注销等待者；**`actor=human` 的事件不推送**） |
| `POST /api/tasks/:id/handoff` | Bearer / 浏览器 | 网页 `[点开亲自聊]`（`detach=false`；旧 `detached` 任务传 `true`） |
| `POST /api/tasks/:id/sync-to-master` | Bearer / 浏览器 | 与 `handback` 同一动作（面板的「同步给主控」） |
| `POST /api/tasks/:id/handback` | Bearer / 浏览器 | 网页 `[交给主控继续]`（带可选 `human_note`，上限 2000 字；返回体含 `handback_id`、`handback_package`、`sync_message`；终端接手读回失败返回 `502` / `readback_failed` 并留在原状态） |
| `POST /api/tasks/:id/panel-takeover` | **仅 Bearer** | 「停下来让我聊」：打断进行中的回合，进入面板接手态锁住主控 |
| `POST /api/tasks/:id/human-turn` | **仅 Bearer** | 面板单聊（`text` ≤ 20000 字）；仅 `idle` 或面板接手态放行，运行中 `409` |
| `GET /api/tasks/:id/panel-detail` | **仅 Bearer** | `task`、`initial_prompt`、`turns[]`、`first_unsynced_turn_id`、`handback_preview`、`conflicts`、`latest_seq`；不含 `owner_token` |
| `POST /api/tasks/:id/archive` | **仅 Bearer** | `{"archived": true/false}`（默认 `true`）；进行中的任务 `409`；返回 `native_synced`、`note` |
| `POST /api/tasks/:id/delete` | **仅 Bearer** | 停进程 → 原生删除 → 移出登记表；返回 `deleted`、`native_deleted`、`note`；原生终端开着时 `409` |
| `POST /api/tasks/:id/resume-limit` | Bearer / 浏览器 | 网页轮数上限时的 `[交给主控继续]` |
| `POST /api/tasks/:id/retry` | Bearer / 浏览器 | 网页 `[重试]`（额度用尽后重发最后指令） |
| `POST /api/tasks/:id/abort` | Bearer / 浏览器 | 网页 `[停下]` |
| `GET /api/config` & `PATCH /api/config` | 浏览器 | 设置抽屉读写配置 |
| `WS /ws/ui` | 浏览器（强检 Origin） | 状态页实时事件与折叠流推送（所有 `task_updated` / `hub_event` 经视图脱敏，绝不发 `owner_token`；静态页 CSP `connect-src` 显式放行本机 `ws://`） |
| `WS /ws/attach/:id` | Bearer | `attach` 长连接：**准入同 `attach-spec`（否则 `409`，二次校验失败用 `4409` 关闭；CLI 须收到 `{"type":"accepted"}` 确认帧后再拉起原生 CLI，防双开同写会话）**；断连即视为 CLI 退出；Daemon 停机用 `1001` 关闭且不改任务状态，`attach` 重连失败**不影响用户继续用原生 CLI**，CLI 退出后 `attach` 安静退出 |

---

### 6.3 面板单聊与交还包（方案 A：严格单写者）
- **状态**：不新增状态。面板接手 = `takeover_done` + `takeoverChannel='panel'`；人类回合进行中 = `working` + `takeoverChannel='panel'`（主控 `reply` / `cancel` 拒绝；停下、崩溃、额度用尽、重启、停机都回到面板接手态，不解锁主控）。
- **单写者**：运行中禁插话；旧进程未退干净前不启动新的写入方（含弹接手终端）；人类回合不计 `autoRounds`，其事件带 `actor=human`。
- **时间线**：`TaskManager` 内存维护 `turns[]`（指令、步骤、流式文本、结论、改动文件）；回合结束事件落盘 `userText` / `steps`（≤ 40 步），重启后按 `events.jsonl` 回填（主控 `cancel` 的回合不写事件，重启后不回填）。
- **交还包**：`handback_id`、`completeness`、`interrupted_mid_turn`、`human_note`、`human_turns[{text, child_final, files}]`、`workspace_diff`、`transcript_ref{task_id, from_seq}`、`truncated`。纯面板接手按 `takeoverStartSeq` 切事件流（`complete`）；动用过终端另走官方历史读回（`best_effort`；没读到新回合、来源不明或事件已裁剪为 `possibly_incomplete`）。
- **预算**（`maxWaitTextChars`）：人类原话逐字保留 > 子代理最终回复（新的优先，最后一轮至少 500 字）> 文件清单。
- **改动文件**：取自 git 工作区差量（含修改时间与大小指纹），不只信适配器事件；同目录有别的任务在跑时不归属差量，非 git 目录只有工具事件。

### 6.3.1 未同步私聊与自动补齐
- 面板第一句私聊记 `unsyncedHumanFromSeq`，每句累加 `unsyncedHumanTurns`（都在任务卡片上）；同步、交还或自动补齐后清零。
- `sync_message`：用户原话 + 子代理最终回复（不含工具过程）+ 改动文件 + 打断 / 不完整提示，明确告诉主控不用再 `wait`。
- `POST /reply` 遇到有未同步私聊的任务：纯面板接手（`takeover_done`、未动用原生终端、没在跑）自动解锁，响应带 `unsynced_human_chat`（与 `handback_package` 同一套字段：`human_turns[{text, child_final, files}]`、`workspace_diff`、`interrupted_mid_turn`，2026-12-10 合并）；运行中或终端接手仍拒绝。

### 6.3.2 真实运行参数与原生会话生命周期
- 适配器经 `onRuntimeInfo` 上报 `model` / `effort` / `fast`（Codex 取线程响应并按 `models_cache.json` 查显示名；Claude 取 `system/init`；agy 取 `models.currentModelId` 与 `configOptions`），落到 `resolved_model`（原始 ID）/ `display_model`（可读名）/ `resolved_effort` / `resolved_fast`；agy 没单独报档位时从模型名后缀补；`onThinking` 的推理摘要只进面板时间线。
- Codex 默认 `serviceTier:"default"`；`fast:true` 才用 `priority`。Claude 用 `-n <短名>` 给会话命名。
- 原生归档过的会话，续聊 / 接手前自动取消归档。原生命令在 Job 笼子里跑、限时 10 秒，失败只告知。

### 6.3.3 只读查阅、空闲回收与换模型
- `transcript`：`tail=N` 取末尾 N 条（忽略 `offset`，返回真实 `offset` / `total`）；`unsynced_only` 从事件流取未同步私聊（用户原话与子代理最终回复成对），附 `unsynced_turns`，不改任何状态。
- `first_unsynced_turn_id`：`turns[]` 里第一条未同步的人类回合，没有则 `null`。
- **空闲回收**：状态不是 `starting` / `working` / `handing_off` 时关掉后台进程，会话号、状态、时间线不变，进程退出后才返回；用于在外部 CLI 打开同一会话前避免两个写入方。
- **换模型**：状态不是 `starting` / `working` / `handing_off` / `takeover` 才允许（否则 409）。清单：Codex 读 `models_cache.json`（读不到用内建三款）、Claude 与 agy 用内建清单；不在清单内的模型或档位一律 400，`fast` 仅 Codex。换模型而原档位不支持时取新模型最高档。写卡片后回收后台进程，下一回合带新参数 resume（Codex `thread/resume` 传 `model` / `serviceTier`，`turn/start` 传 `effort`）。

### 6.4 界面形态与能力降级
- **能力探测**（`initialize`）：`capabilities.extensions['io.modelcontextprotocol/ui']` 决定是否开界面；`['com.google.antigravity/ui'].entrypoints` 含 `aux_pane` 时 `open_panel` 额外声明 `aux_pane` + `global` 入口。
- **无界面能力**（Codex / Claude Code CLI / `agy` CLI）：只有 7 个纯文本工具，无任何 `_meta`；界面工具与资源保持禁用（列不出、调不动）。`web/` 状态页为兼容备用。
- **有界面能力**：`spawn` 挂 `ui://agenthub/card.html` 并附精简 `structuredContent`（不含 `owner_token`）；`open_panel {conversation_id?, owner_token?, task_id?}` 打开 `ui://agenthub/panel.html`，返回 `{scope_id, selected_task_id, tasks_count}`；`app_snapshot` / `app_select_task` / `app_task_detail` / `app_panel_takeover` / `app_human_turn` / `app_sync_to_master` / `app_resume_limit` / `app_retry` / `app_abort` / `app_archive` / `app_delete` / `app_open_terminal` / `app_open_folder` / `app_recycle_idle` / `app_model_options` / `app_set_model` 标 `visibility: ["app"]`，持主令牌转发给 Daemon。
- **单对话严格隔离与宿主两级对话树**：`spawn` / `open_panel` 传入宿主原生 `conversation_id`（可选 `conversation_title`）且未传 `owner_token` 时，由 `deriveConversationOwnerToken` 确定性推导 `own_conv_<sha256前24位>`；`owner_token` 只留在 MCP 进程内存里，Daemon 对外只暴露不可逆单向摘要 `owner_group`（`grp_...`）。带 `scope_id` 调用 `app_snapshot` 返回 `mode: "conversation"` 并严格只返回本对话的任务；手动从 `+` / `Plugins` 打开（不带 `scope_id`）返回 `mode: "host_tree"`、`host_name` 与 `conversations[]`，按当前连接宿主过滤任务（`antigravity` 兼收无 `master_host` 但 `owner_label` 以 `antigravity` 开头的历史任务，严禁跨宿主串任务），右列以两级可折叠树展示并移除旧下拉切换器，所有操作工具保持可交互；宿主树模式下点击「同步给主控」先弹面板内二次确认框；已失效的旧 `scope_...` 仍返回 `scope: "expired"`。
- **单次往返首屏与零依赖 SEP-1865 桥**：`app_snapshot({scope_id?, selected_task_id?})` 在同一次调用里同时返回 `tasks`、`selected_detail` 及内联卡点击写入的 `pending_select_task_id`；面板首屏仅短等 80ms。`card.html` 与 `panel.html` 共用 `mcp-app/common.ts` 内的零依赖 SEP-1865 `postMessage` JSON-RPC 2.0 桥，均不内联 `@modelcontextprotocol/ext-apps/app-with-deps` 大包。
- **协议层限制**：按 MCP Apps，宿主会把工具入参与完整结果转给界面，所以 `spawn` / `open_panel` 的入参和 `spawn` 的文本结果里的 `owner_token` 在协议层面到得了 iframe；本仓界面代码从不读取它们。
- **`visibility` 只是对宿主的声明**：忽略它的界面宿主会让模型看到这些工具。
- **界面产物**：`mcp-app/` 经 `tsc` + `scripts/build-mcp-app.mjs` 拼成两个零依赖自包含 HTML（`card.html` < 20 KB，`panel.html` < 80 KB，均不引用外部资源、零 `innerHTML`/`eval`）。右列以品牌图标（Claude / OpenAI / Gemini）取代圆点，采用 Antigravity 风格静默细滚动条（悬停或滚动时淡入、无箭头）；面板所有调用串行（在途最多 1 个），轮询间隔 2s / 5s / 隐藏时 12s。

---

## 7. MCP 工具文案契约与可选路由 Skill

### 7.1 7 个 MCP 工具的面向模型说明文案（写入 `src/mcp/server.ts`）
每个工具的 `description` 必须精准引导主控正确协作，不靠猜：
- **`spawn`**：内置三家当前实测可用的模型名与档位速查，注明直接复制、不要翻 CLI 帮助 / 源码 / 配置；引导主控始终传入宿主原生 `conversation_id`（自动确定性归组）及可选 `conversation_title`（面板树状可读标题）、按任务意图起 `name`（不按模型名）、新独立工作单元或空闲超 55 分钟优先重新 `spawn` 省钱；省略 `model` / `effort` 即走默认；`fast` 默认 `false`（避开 Codex priority 加价）；提示首次 `spawn` 后调 `open_panel({conversation_id, task_id})`（原文见 `src/mcp/server.ts`）。
- **`wait`**：明确提示默认超时 45 秒、**单次 `timeout_seconds` 保持 ≤ 50 秒**以避开各家主控 60s–180s 硬超时（Antigravity 实测 180s），返回 `still_running` 时用同一 `after_seq` 重调即可（原文见 `src/mcp/server.ts` `TOOL_DESCRIPTIONS.wait`）。
- **`reply`**：在原说明后追加：响应可能带 `unsynced_human_chat`（用户在面板里聊过但还没同步的内容），继续之前要读（原文见 `TOOL_DESCRIPTIONS.reply`）。
- **`status`**：*"Non-blocking snapshot of recent tasks sorted by activity (`limit` / `before` pagination). Use to inspect progress, conflict warnings, or resync `latest_seq`."*
- **`cancel`**：*"Interrupt a running turn and return the task to `idle` (session is preserved for later `reply`). Requires matching `owner_token`."*
- **`transcript`**：*"Read-only conversation history when `wait` output is truncated (`offset`, `limit`). Prefer `tail` (e.g. `tail: 6`) to read just the last N messages and save context; `unsynced_only: true` returns only the side-panel chat the user has not synced to you yet (`unsynced_turns: 0` when there is none) without marking it as synced."*
- **`claim`**：*"Transfer ownership of any existing `task_id` to your conversation. `owner_token` is optional — if omitted (e.g., after context compaction or in a fresh chat), a new `owner_token` is generated and returned. Previous owner is notified via `claimed`."*

### 7.2 可选精简路由 Skill（`skills/agenthub-routing/SKILL.md`）
- 仅作可选挂载（不强绑底座），核心写清 4 件事：① 什么时候适合把任务委派给另一家 Harness；② 派发并行改代码任务时，由主控自行决定是否先建 `git worktree`——**若 `worktree` 创建失败必须立刻停下回报用户，绝不静默回退到父目录**（避开 Claude #47548）；③ 看到 `user_takeover` 时不要反复刷 `wait`，等用户交还或继续推进其他独立工作；④ Daemon 未运行时，有 shell 可执行 `agenthub start`，无 shell 则提示用户执行。

---

## 8. 安装、主控注册与回滚规范（系统级变更须经 Aaron 批准）

> **原则**：安装、主控注册与本机数据目录例外均属于系统级变更，**首次运行与注册前必须由 Aaron 逐项批准，并在完成后按 `D:\Develop\environment-map.md` 登记**：① 在 `environment-map.md` §0.6 例外清单与 `environment-inventory.md` §6 登记 `%LOCALAPPDATA%\AgentHub\`；② 在 `environment-footprints.md`（§11）与 `environment-history.md`（§7）登记 PATH 与主控 MCP 配置副作用。

1. **命令入口安装（不全局 `npm install`）**：
   - 将仓库 `bin\agenthub.cmd` 所在路径加入用户 `PATH`（或在用户批准下放入现有 `PATH` 工具目录），执行 `agenthub --version` 验证。
   - **回滚**：从用户 `PATH` 移除该条目即可；若打开过开机自启，先在网页关掉（删除 `HKCU\...\Run\AgentHub`）。打开开机自启须按 `environment-footprints.md` 登记。
2. **三家主控 MCP 注册（服务名固定 `agenthub`，`command` 一律写 `node.exe` 绝对路径，如 `D:\App\scoop\apps\nodejs\current\node.exe`，防 GUI 应用继承的 PATH 不一致）**：
   - **Claude Desktop**（本机为 MSIX 安装 `Claude_pzs8sxrjxfjjc`，`%APPDATA%\Claude` 为空）：具体配置文件路径以应用内 **Settings → Developer → Edit Config** 实际打开的文件为准（阶段 4 实测确认后记录）；
   - **Claude Code CLI**：使用官方命令 `claude mcp add -s user agenthub -- "D:\App\scoop\apps\nodejs\current\node.exe" "D:\Develop\Projects\AgentHub\dist\mcp\server.js"` 注册，**绝不手改正在被 CLI 改写的 `~/.claude.json`**；
   - **Codex Desktop / CLI**：优先使用 `codex mcp add` 注册，再在 `~/.codex/config.toml` 的 `[mcp_servers.agenthub]` 中补上 **`env_vars = ["AGENTHUB_CHILD"]`**（如日后自定义 `AGENTHUB_DATA_DIR`，须同步加入 `env_vars` 并验证三家主控均能透传该环境变量至 MCP 进程），并按需调大 `tool_timeout_sec`；
   - **Antigravity Desktop / CLI**：在 `~/.gemini/config/mcp_config.json`（已核实存在，修改前先做备份）的 `mcpServers.agenthub` 登记同名入口；
   - **回滚**：Claude Code 用 `claude mcp remove agenthub -s user`、Codex 用 `codex mcp remove agenthub`、Claude Desktop 与 Antigravity 从备份还原或删除 `agenthub` 节点；卸载数据时删除 `%LOCALAPPDATA%\AgentHub\`（或自定义 `AGENTHUB_DATA_DIR`）。
