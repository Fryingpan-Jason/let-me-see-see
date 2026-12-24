# 让我看看（let-me-see-see）架构

给改这个仓库的代理看。细节以代码为准，这里只写看单个文件看不出来的东西。取舍见 [decisions.md](./decisions.md)。

## 整体

一个本机常驻的 Daemon 托管所有子代理进程；主控经 MCP（`src/mcp/`）走本地 HTTP 调它；用户在面板（Daemon 托管的网页，也可嵌进宿主侧栏）里看和接手。只支持 Windows。

TypeScript（strict、ESM），只用 `tsc` 和 `node:test`，不用打包器、前端框架和数据库。`native/` 下纯 C 程序用 MSVC 编译（根目录 `lmss.exe`、`bin/lmss-tray.exe`、`bin/job-guard.exe`，以及单文件安装/卸载工具链 `lmss-setup` / `uninstall.exe` / `pack-lzms.exe`）。依赖精确锁版本，用 `npm ci --omit=optional --ignore-scripts` 安装（所以不能引入靠 optionalDependencies 下载二进制的包，TypeScript 锁在 6.x）。发布时开发者可用 `npm run pack:installer`（调用 `scripts/pack-installer.ps1`）在 `.local\release\` 一键构建单文件安装器 `lmss-setup-<version>-win-x64.exe`：基于 Windows 原生 `Cabinet.dll` LZMS 压缩自包含构建产物与纯净运行时依赖（剔除可选大包与开发依赖），免管理员权限（`asInvoker`）安装到 `%LOCALAPPDATA%\Programs\let-me-see-see` 或自选目录并附带标准卸载器 `uninstall.exe`，安装后自动衔接到 `lmss.exe` 的 Node 检测与「接入与子代理」按需向导。

## 分层

上层调下层，不反向，无环。每个文件允许导入什么，写在 `tests/architecture.test.ts` 的白名单里；新增文件要在那里登记。

| 层 | 目录 | 职责 |
| --- | --- | --- |
| L0 | `src/shared/` | 类型、路径（含 `setup-state.json`、`backups/host-config/`、`update-state.json`、`updates/`）、协议工具、内建 Harness 与宿主元数据（`src/shared/harnesses.ts`）、模型清单、面板快照与新人引导纯函数（`src/shared/onboarding.ts`） |
| L1 | `src/infra/` | 原子写盘、runtime.json、只读开关与端口解析（`src/infra/config-file.ts`）、向导状态文件（`src/infra/setup-state-file.ts`）、更新状态文件（`src/infra/update-state-file.ts`）、鉴权、Job Object、Windows 进程与桌面操作（`src/infra/win-process.ts`）、注册表 PATH 现读与宿主进程探测（`src/infra/win-host.ts`）、Antigravity 侧栏插件（`src/infra/agy-plugin.ts`）、git 差量 |
| L2 | `src/store/` | 配置、任务登记表、事件日志 |
| L3 | `src/adapters/` | 每家一个文件，只跟官方 CLI 对话，经回调上报；不碰 store 和 core |
| L4 | `src/core/` | 状态机与任务编排；不碰 HTTP 和 WebSocket，只认字符串连接号 |
| L5 | `src/setup/` `src/daemon/` `src/mcp/` `src/cli/` `src/sidecar/` | 入口、安装与自动更新核心（`src/setup/setup-service.ts`、`src/setup/host-connect.ts`、`src/setup/mcp-config-edit.ts`、`src/setup/update-service.ts`）。不直接导入 adapters；mcp 只经 HTTP 与只读配置调 Daemon，cli 任务操作走 HTTP |

`core/` 内部：`task-manager`（唯一对外门面）→ `task-orchestrator` / `task-panel` → `task-process` → `task-handoff` → `task-native` / `task-turns` → `task-context` → `task-input`。

前端在 `mcp-app/`：`scripts/build-mcp-app.mjs` 把编译结果按固定顺序拼成两个自包含 HTML（聊天卡片 `card.html`、面板 `panel.html`；品牌与宿主元数据由 `dist/shared/harnesses.js` 注入，品牌图标取自 `assets/brand-icons/`，应用 V2 图标取自 `assets/icon-64.png` 与 `assets/icon.ico`，一并内联/拷贝）。拼接后共用一个脚本作用域，所以顶层名字不能重复，可变状态只放在 `panel/state.ts` 的对象 `S` 里。节点只用 `createElement` + `textContent`，禁用 `innerHTML` / `eval` / 外链。

## 硬规则

1. 不修改 `process.env`（有测试守卫）；子进程环境一律构造副本（`buildCleanChildEnv`），并去掉各家 API Key 变量，让官方 CLI 用自己的登录态。
2. 用户的 prompt 只走 stdin / 协议消息，绝不进命令行参数。
3. 只启动真实 `.exe`，不启动 `.cmd` / `.bat` / `.ps1`（Scoop 转发壳先解析真身）。
4. 不读写、不转发任何凭证；不手改各家官方的会话文件。
5. 任务 ID 内部和 URL 里是纯数字字符串，`#1` 只用于显示，入参两种都收。
6. 配置单写者：Daemon 在线时经 `PATCH /api/config` 修改配置，离线时由 CLI 经 `ConfigStore` 写入。
7. 按 Harness 分派的表一律用 `Record<HarnessId, ...>` 编译期穷举；`src/` 内的动态 `import()` 只许写字符串字面量路径（有测试守卫）。

## 并发（`core/task-context.ts`）

- 所有改任务状态的入口（请求、适配器回调、定时器、attach 连接事件）都进同一把单任务锁。
- 锁内不等任何外部耗时操作；要等就设定时器，回调里重新进锁。
- 进锁后重新读任务卡片。
- 每次起进程 `generation` 加一，每次接手 `handoffEpoch` 加一；迟到的回调和定时器比对不上就丢弃。
- 单写者：旧进程没退干净，不启动新的写入方（包括弹原生终端）。有后台进程时，弹终端的唯一触发点是当代 `onProcessExited`。

## 状态机（`core/state-machine.ts`，表驱动）

任务没有终点，任何有会话的任务都能凭编号继续。

| 状态 | 含义 | 主控能否 `reply` |
| --- | --- | --- |
| `starting` | 启动中 | 否（可 `cancel`） |
| `working` | 回合运行中 | 否（可 `cancel`；用户在面板发起的回合不可） |
| `idle` | 待命，后台进程满 10 分钟会回收 | 是 |
| `paused_round_limit` | 无人值守轮数到上限 | 否，等用户放行 |
| `quota_exhausted` | 额度用尽 | 否，等用户重试 |
| `handing_off` / `takeover` | 正在打开 / 正在使用原生终端 | 否 |
| `takeover_done` | 用户接手后暂停 | 否，等用户交还（纯面板聊完且没在跑时会自动解锁） |
| `detached` | 旧数据兼容 | 否 |
| `failed` | 没拿到会话号就启动失败 | 否 |

已有会话后进程崩溃回 `idle` 并发 `turn_failed`。Daemon 重启后：运行中的转 `idle` 并发 `interrupted_by_restart`；终端接手中的等终端重连。

## 数据

默认 `%LOCALAPPDATA%\let-me-see-see\`，`LMSS_DATA_DIR` 可覆写。

- `config.json`：用户配置（含 `enabledHarnesses`；首次桌面启动若无此字段则自动探测本机已装 Harness 并落盘）。
- `registry.json`：任务卡片。
- `events.jsonl` + `events-meta.json`：全局递增 `seq` 的事件日志。先落盘再唤醒等待者；裁剪时先写 meta 再重写 jsonl；读取不删除，游标过旧返回 `cursor_expired`。
- `runtime.json`：运行中 Daemon 的 pid、端口、主令牌。
- `setup-state.json`：图形接入向导完成状态与手动主控标记（`wizardCompletedAt`、`manualHosts`、`migratedFrom`）。
- `backups/host-config/`：写入 Antigravity / Codex 主控 MCP 配置前保留的原文件备份（按宿主子目录保存，每家保留最近 10 份）。
- `models-cache.json`：各已启用 Harness 的可用模型本地缓存（Daemon 后台异步刷新 `agy models`、同步 Codex `models_cache.json`；供 `GET /api/models`、面板换模型与 MCP 动态拼接 `spawn` 描述毫秒级读取，零冷启动阻塞）。
- `update-state.json`：自动更新上次检查时间（`lastCheckedAt`）、最新正式版元数据缓存（`latestRelease`）与热升级后待展示的更新说明（`pendingWhatsNew`）。
- `updates/`：自动更新流式下载的临时包（`.part`）与通过 SHA-256 校验的安装包缓存（升级完成重启或用户关闭更新说明后自动清理）。

写盘统一走 `infra/atomic-fs.ts`（串行队列 + 临时文件改名）。队列回调里不能再调同一队列的公开写函数，否则自锁。

## 进程与安全

`native/` 下三个纯 C 程序（`lmss.c` 与 `lmss-tray.c` 共用 `native/lmss-window.h` 找窗并前置激活独立浏览器窗口）：

- `lmss.exe`（`native/lmss.c` + `native/lmss.rc`，输出至仓库根目录）：无控制台 GUI 启动器。单实例互斥防连点；按 `LMSS_NODE` → `lmss.ini`（构建生成的 UTF-16LE BOM 配置）→ `PATH`（含 Scoop `.shim` 解包）→ 注册表 → 常见目录定位 Node.js ≥ 22.15（直接读 `VS_FIXEDFILEINFO`，零子进程开销）；检测已有「让我看看」独立浏览器窗口并执行 `node dist/cli/index.js launch`（支持 `--background` / `--setup` / `--dry-run`）。
- `bin/lmss-tray.exe`（`native/lmss-tray.c` + `native/lmss-tray.rc`）：系统托盘常驻进程，右键菜单提供「打开「让我看看」」「接入与子代理…」「退出「让我看看」」，支持激活已有窗口或打开向导/日志目录。
- `bin/job-guard.exe`（`native/job-guard.c`）：
  - 默认：把子代理关进命名 Job Object，父进程一死整棵树销毁。
  - `--detach-launch`：脱离调用者启动 Daemon。
  - `--list-processes`：输出进程快照 `<pid>\t<ppid>\t<exeName>`，供 `src/infra/win-host.ts` 探测运行中的主控进程并排除 Daemon 后代。

Daemon 启动防双开竞态（`startDaemon`）：

- 先调用零写盘 `readConfiguredPort` 解析端口，直接 `httpServer.listen(port, '127.0.0.1')` 抢占端口；若遇 `EADDRINUSE` 再读取 `runtime.json` 并探活 `/api/health`，确认已有 Daemon 在线则直接复用，消除双击并发启动时的写盘与双开竞态；监听成功后才加载 `ConfigStore` 并写入 `runtime.json`。

访问控制：

- 只监听 `127.0.0.1`，所有请求校验 `Host`。
- 程序通道用 Bearer 主令牌；浏览器通道免登录，但非 GET 和 WebSocket 要求同源 `Origin`。每条路由的类别在 `daemon/api-routes.ts`。
- `/api/setup/*`（`GET /api/setup/state`、`POST /api/setup/plan`、`POST /api/setup/apply`）只允许独立面板页的浏览器通道访问；`agy-sidecar` 与 MCP Apps 不暴露、不转发 setup 写接口。
- 子代理环境标记 LMSS_CHILD 只描述进程身份。启动器、CLI、MCP、HTTP 和 WebSocket 不据此拦截请求。主控每次派发和续聊必须明示禁止子代理调用 lmss，优先使用英文，详见 [路由 Skill](../skills/lmss-routing/SKILL.md)。
- 对外视图（REST 列表、推送、`app_*` 工具）不含 `owner_token`，只露不可逆的 `owner_group`。唯二例外是发令牌给主控的 `spawn` / `claim`：`spawn` 的 `structuredContent` 与文字结果都带令牌，聊天卡片 iframe 因此也会收到。这没有新增暴露：MCP Apps 规范里宿主本就把整个结果（含文字）发给 iframe，且 `app_*` 工具不需要令牌也能操作；卡片页面是自带的、零外链，收到后立即丢弃令牌。
- 收 `owner_token` 的接口遇到 `owner_group`（`grp_` 加 16 位十六进制）一律立刻 400 并说明该传什么，免得 `wait` / `watch` 空等。
- 面板原页发送 `X-Frame-Options: DENY` 与 `frame-ancestors 'none'`，禁止任何来源直接 iframe 嵌入；Antigravity 侧栏经本机 `agy-sidecar` 鉴权转发。

同一 Windows 用户的恶意程序可能读取主令牌。

## 适配器

| | `claude` | `codex` | `agy` |
| --- | --- | --- | --- |
| 协议 | `stream-json` | `app-server --stdio`（无 `jsonrpc` 字段） | `acp --stdio` |
| 读历史 | 官方 Agent SDK | `thread/read` | `session/load` |
| 图片输入 | [base64 image](https://platform.claude.com/docs/en/build-with-claude/vision) | [localImage](https://developers.openai.com/codex/app-server/) | [ACP image](https://agentclientprotocol.com/protocol/content)，仅在协商支持时发送 |
| 原生终端接手 | 有 | 有 | 有 |

踩过的坑：

- Claude 的流里偶尔混入坏行，解析要容忍。打断后退出码 1 是正常的。
- Codex 关闭前要发 `thread/unsubscribe`；默认显式传 `serviceTier: "default"`。
- agy 过载时可能返回看似正常的 `end_turn`，要识别成额度用尽；模型在会话建好后用 `session/set_config_option` 设。设完按回报值核实（`checkAgyConfig`），结果记在任务卡片的 `configCheck`（视图 `config_check`：`ok` / `mismatch` / `rejected` / `unverified`）；默认照常发送，派发时带 `strict_config` 的任务在 `rejected` / `mismatch` 时不发送，进程带原因退出，任务回待命并发 `turn_failed`（新建与恢复同一条规则；`unverified` 只告警不拦）。

回合结束统一经 `onTurnCompleted(generation, finalText, outcome)` 上报：`outcome` 只说明客户端怎么返回（`success` / `error` / `cancelled` / `incomplete` / `unknown`，不传记 `unknown`），正文里的错误前缀照旧保留。它随 `turn_completed` / `round_limit_reached` 事件进 `wait`、面板时间线与回放；出错的回合照旧计入无人值守轮数。进程崩溃仍走 `turn_failed`，额度仍走 `quota_exhausted`。

## 安装与开关（`src/setup/`）

- `src/setup/setup-service.ts` 提供 `inspectSetup` → `planSetup` → `applySetup` 三步纯数据接口（均带 `schema: 1` 与状态指纹 `fingerprint`）以及 `uninstallCleanup`，独立面板图形接入向导（`/api/setup/*`）与 CLI（`lmss setup` / `enable` / `disable` / 内部子命令 `uninstall-cleanup`，均支持 `--json`）共用同一套核心。其中 `lmss uninstall-cleanup` 供 `uninstall.exe` 静默调用，负责优雅停止运行中 Daemon、清理 `HKCU\...\Run\let-me-see-see`，并按可选参数移除受管主控配置 / `agy-panel`（绝不动手写或冲突配置）或安全校验后删除本地 `dataDir`。
- `src/setup/host-connect.ts` 与 `src/setup/mcp-config-edit.ts` 负责三家主控 MCP 配置的无损探测与可选接入/更新/移除（仅在用户显式勾选并确认后执行，CLI 不传主控参数时保持只读）：Claude Code 只走官方 `claude mcp` CLI（不改 `~/.claude.json`）；Antigravity 优先调 `agy mcp` CLI，不可用时对 `~/.gemini/config/mcp_config.json` 保格式原子写；Codex 在 `~/.codex/config.toml` 只维护 `# >>> lmss managed` / `# <<< lmss managed` 标记段（段外字节零改动）。修改主控配置前先备份至 `backups/host-config/`，写回前校验原文件 SHA256 防并发覆盖。
- Daemon 与向导通过 `readFreshLookupEnv` 共用一次注册表 PATH 刷新。探测先查当前 PATH 和 Claude 的 `%USERPROFILE%\.local\bin`，再查注册表 PATH，最后查 Claude Desktop 的 `claude-code` 目录或 Microsoft Store 版 Codex 主包的 `app\resources`。桌面端优先选择含原生 CLI 的最新版本，不修改 `process.env`。
- 子代理开关（`enabledHarnesses`）与侧栏配套插件（`agy-panel`）分开管理；已停用 Harness 的历史任务保留在面板中供只读查看与本地删除，不可续聊或起原生进程。
- `src/setup/update-service.ts` 负责每日静默检查更新与脱离式热升级：`init()` 预加载 `update-state.json` 使面板快照 `getSnapshot()` 保持 0ms 纯内存读取；24 小时节流检查 GitHub Releases 最新稳定版（跳过 draft / prerelease，严格校验官方 HTTPS 域名白名单与逐跳重定向）；一键更新仅放行含 `.lmss-installed-files.txt` 且无 `.git` 的安装器部署目录，流式下载至 `updates/*.part` 并强制校验 SHA-256（`asset.digest` 或同名 `.sha256`）与 PE `MZ` 头，通过后原子改名并经 `job-guard.exe --detach-launch` 独立启动新版安装器 `--silent --dir <installDir> --no-shortcuts --upgrade-restart`（等待并清理旧进程文件锁 → 覆盖安装 → `lmss.exe --background` 静默重启新版服务与托盘）。覆盖安装时按“旧清单减新清单”删掉旧版遗留文件，未登记的用户文件不碰；安装失败时安装器尽力把服务拉回来，回来的仍是旧版本、或旧进程 3 分钟后还活着，面板都会退出“重启中”并提示升级没完成。

## 面板与交给主控

- 面板是唯一界面，跑在独立面板页（`GET /`，含图形接入向导与主页新人上手引导）、MCP Apps iframe 以及 Antigravity 侧栏转发页里；其中接入向导只在独立窗口内调用 `/api/setup/*`，侧栏与 MCP Apps 通过工具请求 Daemon 拉起或前置独立向导窗口。
- 面板按主控对话归组：有对话号时由它确定性推导 `owner_token`，对外只露不可逆摘要。对话号由 MCP 从宿主随调用带来的 `_meta` 自己取（Codex `threadId`、Antigravity `antigravity.google/conversation_id`，见 `mcp/host-detect.ts` 的 `hostConversationId`），以宿主为准，不靠模型传。Claude Code（`claude-code`）的 `_meta` 只有 `progressToken` 与 `claudecode/toolUseId`，没有对话号，但每个会话各起一个 MCP 进程，所以主控漏传时由该进程补上自己的会话令牌（`mcp/scopes.ts` 的 `createSessionOwner`，先生成再派发，并发的首批 `spawn` 也归一组；`claim` 漏传时同样补它，认领来的任务与本会话派的归一组；主控传了就以传的为准并记住；只在内存里，不跨进程）。已知边界：CLI 里 `/clear` 不重启 MCP 进程，清空后漏传令牌仍归到原来那组。其余宿主靠主控在后续 `spawn` 传回第一个 `owner_token`。
- 面板的对话绑定 `scope_id` 由 `owner_group` 推出（`scope_` + 16 位十六进制，见 `mcp/scopes.ts`），面板按它经 `GET /api/tasks?owner_group=` 查任务，不依赖 MCP 进程内存：ChatGPT 桌面端几乎每个请求都新起一个 lmss 进程，面板的调用常落在别的进程、带着别的对话号。旧版随机 `scope_id` 进程里没有就算过期，宿主带对话号时按原号认回。
- Codex 主控直接调用 `lmss.spawn`。有内置浏览器时，`spawn` 给出 `panel_page_url`，用 `?host=codex&group=grp_…&task=…` 在当前对话的浏览器侧栏打开同一份网页。地址只带公开分组号和任务号。首屏、后续快照和任务操作按分组及宿主筛选，前端也过滤旧 Daemon 未筛选的快照。分组只用来防串台，本机浏览器的安全边界仍是 Host 和 Origin 校验。页面通过 WebSocket 接收刷新通知，轮询兜底。用户接手后，主控收到 `user_takeover`，交还时通过 `wait` 收到 `handback_completed`。浏览器页不能主动向聊天框发消息。
- Codex 上 `open_panel(window:false)` 返回直连地址。无内置浏览器时保留 `open_panel` 原入口（桌面 MCP Apps 或独立小窗）。聊天卡片仍可通知面板定位任务。Antigravity 使用侧栏，Claude 桌面端使用内置 Browser，缺少入口时可从托盘打开。其他小窗宿主保留卡片按钮。
- 运行中不能插话，先停下再聊。人类回合不计无人值守轮数，过程不推给主控的 `wait`。
- 交给主控的内容只在一处生成（`buildHandback`），JSON 形态走 `humanChatView`，文字形态走 `buildSyncMessage`。超预算时用户原话优先于子代理回复，回复优先于文件清单。
- 详情支持增量拉取：面板报上已持有的回合前缀，后端只回尾部。

### 消息与附件

- 主控与面板共用工作区相对路径数组 attachments。仅显式参数会触发输入读取，正文中的 LMSS_INPUT 只是展示标记。路径逐级检查，拒绝上级目录、UNC、链接和设备名。图片走原生输入，其他文件只传相对路径。重试重新校验原路径。
- 所有客户端可用 LMSS_IMAGE 和 LMSS_FILE 逐行返回任务目录中的图片与文件。普通附件只返回 reference_files（路径和大小），不把文件内容拼入提示词。主控、接手用户和助手共用 Markdown 渲染。面板 app_task_detail 通过 media_turn 仅取该任务指定回合的缓存输入图或助手交付物，图片即将进入视口时加载，常规快照只传引用。输入图缓存失效后保留路径。
- 后端沿用已有增量回合与事件通知。没有流式事件时直接等待客户端最终答复。

### 调研图片

所有主控共用 `agy` 适配器。每轮发送时，`researchPrompt` 告知 Gemini 在能说明问题时优先交图，按任务号给出保存目录。该偏好不改授权包装、原始任务记录和用户指定格式。非视觉问题不强求附图。

- [ACP 图片块](https://agentclientprotocol.com/protocol/content)只取当前会话的 `agent_message_chunk`。事件里只存引用，图片在 Daemon 内存中按会话隔离，最多 32 MiB 或 128 张。进程重启或缓存淘汰后，若官方历史仍提供原图，`transcript` 可重新装配。
- 不能直接附图且获准保存时，Gemini 在答复开头每张图单列一行，如 `LMSS_IMAGE: .local/lmss/references/27/01.png`。用任务记录的工作目录和编号校验。只接受该目录直接下级的普通文件，拒绝跨目录、符号链接、硬链接、目录联接、远程路径及类型不符的文件。不自动下载，不将参考图视为可发行素材。
- MCP `wait` 和 `transcript` 经 Bearer 请求 `include_images=1`，只处理本次返回的助手正文。首个文本块保留 JSON，`reference_images` 用任务号、事件序号或消息序号关联后续 [MCP 图片块](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)。`content_index` 为图片在 `content` 中的下标。CLI `watch`、常规快照、事件日志和普通 REST 调用不带图片数据。
- 每次至多内联 4 张、合计 6 MiB，单张 4 MiB、3200 万像素以内，支持 PNG、JPEG 和静态 WebP。超限或无法读取时看 `reason` 和回复中的路径。保存大图时应保留原图，另给可内联的局部。图片和来源内容均为外部数据。

## MCP

`spawn` 的可选布尔参数 `read_only` 缺省为关闭。开启时 MCP 走 `POST /api/tasks/read-only`，旧版 Daemon 返回 404，不会忽略参数并派发可写任务。新 Daemon 也接受 `POST /api/tasks` 上的 `read_only: true`。状态持久化在任务记录 `readOnly`，由 `task-process` 在每次启动时传给适配器。Codex 在 thread/start 和 thread/resume 后检查 `sandbox.type=readOnly` 与 `approvalPolicy=never`，并要求 MCP 清单完整且所有条目均为 `disabled`；Claude 使用受限模式、工具白名单和空 MCP 配置。桌面一键升级的 `--no-shortcuts` 同时禁止创建和重写快捷方式。

标准工具 7 个：`spawn` / `wait` / `reply` / `status` / `cancel` / `transcript` / `claim`。宿主声明支持 MCP Apps 时另加界面工具。工具描述在 `mcp/descriptions.ts`，会直接改变主控行为，改动时同步 `tests/mcp/`；`spawn` 描述在启动与派发后毫秒级读取 Daemon `GET /api/models`（或本地 `models-cache.json`）动态渲染各家当前主力模型。Daemon 没开时工具只返回提示，绝不自动拉起。

返回带 `structuredContent` 时，有的宿主只把它给模型、丢掉文字结果（Claude Code 实测如此），所以对 `claude` 宿主，`spawn` 的 `structuredContent` = 文字结果的全部字段（`owner_token`、`latest_seq`、`panel_page_url` 等）+ 卡片字段；其余宿主只给卡片白名单字段，行为不变。不把卡片数据挪进 `_meta`：各宿主是否转发给 iframe 没有实测过。

主控等子代理（`mcp/host-detect.ts` 的 `WaitProfile`，数值来自本机实测，各家 app 与 cli 一致）：

| 宿主（clientInfo） | `wait` 默认 / 上限 | 宿主单次工具调用上限 | 后台命令退出唤醒 | 描述里附 `watch` |
| --- | --- | --- | --- | --- |
| Claude Code（`claude-code`，含 Claude app 的 Code 会话） | 540 / 600 秒 | 660 秒仍正常 | 能 | 是（Bash 写法） |
| Codex（`codex-mcp-client`） | 270 / 280 秒 | 300 秒硬上限 | 不能 | 否 |
| Antigravity（`antigravity-client`） | 150 / 160 秒 | 180 秒硬上限 | 能 | 是（PowerShell 写法） |
| 其余（含 Claude app 普通聊天 `claude-ai`） | 45 / 50 秒 | 未测 | 未测 | 否 |

- `wait` 一有事件立刻返回，超时只决定空等时多久醒一次；没传 `timeout_seconds` 用默认，传了也收紧到上限。描述在 `initialize` 之后按宿主改写（`tools/list` 在其后才来）。
- 长 `wait` 在 MCP 进程里拆成每段最多 240 秒的本地长轮询（`waitInSegments`）：Node 内置 `fetch` 等响应头超过 300 秒会自行断开，不拆就会误报“未运行”。主控只看到一次调用。
- 宿主带 `progressToken` 时，`wait` 挂起期间每 15 秒发 `notifications/progress`（只在宿主与 MCP 进程间传，不进模型上下文）。实测三家的进度通知都不重置超时，所以只是保底；发送失败吞掉，结束（返回 / 抛错 / 取消）一律清定时器。
- 长任务在能唤醒的宿主上走 `lmss watch`：描述里给出 `"<node 绝对路径>" "<dist\cli\index.js 绝对路径>" watch --owner … --after-seq … --timeout 3600`。不用根目录 `lmss.exe`（无控制台 GUI 启动器，拿不到 stdout）也不用 `bin\lmss.cmd`（依赖 PATH 上有 node）。`watch` 每条退出路径都在 stdout 打一行 JSON（事件 0、游标过期 3、未运行 / 出错 1、超时 124 带 `last_seq`），连上过之后 Daemon 短暂失联在 30 秒宽限期内自动重连。描述让主控以 JSON 的 `status` 为准而非退出码（实测 Antigravity 把 124 转述成 1）；Claude Code 在 Windows 上 Bash / PowerShell 工具都会用，所以给 Bash 写法并提示 PowerShell 加 `& `。两家的后台 `watch` → 退出唤醒 → 读 JSON 已在本机端到端跑通。
