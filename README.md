# 让我看看（let-me-see-see）

“你们聊啥呢，给我也看看”——lmss 是 Windows 本地多 Agent 协作工具，让 **Claude Code、Codex 和 Antigravity** 都能当主控，调度其他子代理。在统一面板实时围观执行过程，随时插嘴接手、聊完交还主控。

*A local Windows hub (`lmss`) that lets one official coding-agent harness (Claude Code, Codex, Antigravity) dispatch others as subagents, with a live panel for watching and taking over. Documentation is in Chinese.*

当前版本 0.1.2，早期版本，只支持 Windows。[下载安装包](https://github.com/Fryingpan-Jason/let-me-see-see/releases/latest)

![本机任务面板，展示 Claude 子代理的文件核对与同一对话的子代理列表](docs/screenshots/task-panel.png)

*本机历史测试任务截图，工作目录与会话 ID 已涂黑。*

## 能做什么

- 主控通过 MCP（`lmss`）派活给子代理：Claude Code、Codex、Antigravity（`agy`），按本机安装情况按需启用。
- 本地面板实时显示每个子代理的过程和改动文件，可嵌进部分桌面端的侧栏。
- 随时停下子代理自己和它聊，聊完把结果同步给主控。
- 任务不会“结束”：凭编号随时让原会话继续干。

只通过各家官方的本地接口驱动官方程序，使用你在各家程序里已有的登录；不读取、不转发任何凭证。

### 在 ChatGPT 桌面端使用

在本地 Codex 对话中可以直接说「让 Claude Code 用 Sonnet 检查前端，让 Antigravity 用 Gemini 4 Hydrogen low 检查测试，打开右侧面板」。主控直接派活，右侧内置浏览器显示本对话的任务。点任务看主控原话和执行记录，运行时点「中止并接手」后可在底部直接发消息。点「同步给主控」可交还结果，主控已经结束等待时需要再说一句「继续」。

这个面板使用 ChatGPT 的内置浏览器，不会把其他客户端的会话注册成 Codex 原生线程。没有内置浏览器时可用 `open_panel` 或托盘入口。

![面板接手后继续与 Gemini 聊天，并将两轮对话同步给主控](docs/screenshots/handoff-panel.png)

*本机接手测试截图，底部可以继续聊天或同步给主控。*

## 安全须知

**子代理默认以全自动模式运行，执行命令前不会逐条询问你。** 「让我看看」会在首轮提示里限定授权范围（只在工作目录内读写；提交、推送、安装、发布、付费等要先回报），但这是给模型的指令，不是强制隔离。各家实际的沙箱能力不同。请只在你信得过的目录和任务上使用。

**只读审查**：对主控说「用 Codex 或 Claude Code 只读审查，派发时传 `read_only: true`」。可在任务卡片和面板核对「只读」标记。Codex 采用官方只读沙箱，Claude Code 限定内置工具为 Read、Glob 和 Grep。限制针对工作区操作，客户端仍会保存会话记录。Antigravity 暂不接受只读派发。只读任务可在面板续聊，不能转到原生终端。需要改文件时请另开任务。升级后请重连主控的 lmss MCP，以加载新参数。

**Gemini 调研回图（main 分支新增）**　用任何主控让 Gemini 查视觉参考时，默认优先交付图片，附来源和必要的时间码。可以直接说「找两张站定、没开镜的实机画面，放大看手套和枪身的接触」。主控用 `wait` 接收图片，漏看可用 `transcript` 重取。获准保存的参考图留在该任务工作目录的 `.local/lmss/references/<任务号>/`。主控不显示图片时可直接打开原文件。取不到图时应说明原因并给出可定位来源。[传输与限制](docs/architecture.md#调研图片)

本地服务只监听 `127.0.0.1`。它能挡住浏览器跨站请求和子代理的递归调用，但挡不住同一 Windows 用户下的恶意程序。

## 需要什么

- Windows
- Node.js 22.15 或更高（安装包会在安装后自动检查；未安装时 `lmss.exe` 会给出下载引导）
- 至少一家子代理程序，已安装并登录：Claude Code、Codex CLI、Antigravity CLI。若 Claude Desktop 或 Microsoft Store 版 Codex 已包含对应 CLI，也可自动识别，无需另装或修改 PATH。
- （仅从源码构建或打包时需要）PowerShell 7 与 Visual Studio / Build Tools（带 C++ MSVC x64 组件）

## 安装

### 方式一：下载单文件安装器（推荐普通用户）

1. 前往 GitHub Releases 下载单个黄脸图标安装程序 `lmss-setup-<version>-win-x64.exe`（基于 Windows 原生 `Cabinet.dll` LZMS 压缩自包含构建产物与纯净运行时依赖，已剔除可选大包与开发依赖）。
2. 双击运行，**无需管理员权限**，默认安装到 `%LOCALAPPDATA%\Programs\let-me-see-see`（也可自选目录），内置桌面/开始菜单快捷方式与标准卸载器 `uninstall.exe`（可在系统「设置 → 应用」中卸载，支持保留或一并清理受管主控配置与本地任务数据）。
3. 安装完成后自动衔接到 `lmss.exe`：自动检测本机 Node.js ≥ 22.15，并在首次启动时打开「接入与子代理」按需向导，按提示勾选要接入的 AI 软件与子代理即可开始使用。
4. **每日检查更新与一键热升级**：默认每 24 小时后台静默检查一次 GitHub Releases 新版本（可在面板「设置」中开关或手动检查）；发现新版后面板会提示 **`一键更新`**，经 SHA-256 校验后在后台自动完成热替换与无感重启重连，所有配置与历史任务完整保留，升级后自动展示本次更新内容。（源码 `.git` 开发目录会自动禁用覆盖自更新以保护本地代码。）

<img src="docs/screenshots/setup-wizard.png" alt="本机接入向导，支持选择 Claude Code、Codex 和 Antigravity 主控与子代理" width="460">

*本机接入向导截图，用户目录、配置文件路径和程序安装路径已涂黑。*

### 方式二：从源码构建（开发者）

下面的命令都在仓库根目录执行。

```powershell
npm ci --omit=optional --ignore-scripts
```

```powershell
npm run build:native
```

```powershell
npm run build
```

构建完成后，直接双击仓库根目录的黄脸图标 `lmss.exe` 即可：

- **首次使用**：后台进托盘并打开图形化接入向导，勾选你使用的聊天主控（Claude Code / Codex / Antigravity 及侧栏面板）与要启用的子代理，按提示一键完成接入（修改主控配置前会自动备份）。
- **日常使用**：双击 `lmss.exe` 拉起后台进托盘并打开（或前置激活已有的）面板窗口；右下角托盘菜单也可随时打开面板、重开「接入与子代理…」或退出服务。

进阶命令行用户也可以继续使用 `.\bin\lmss.cmd`（把仓库的 `bin` 目录加进 `PATH` 后直接敲 `lmss`），与双击 `lmss.exe` 零冲突：

```powershell
.\bin\lmss.cmd setup
.\bin\lmss.cmd start
```

## 接到主控上

推荐直接通过 `lmss.exe` 打开的图形化「接入与子代理」向导自动接入；如果你想手动配置主控，MCP 服务名固定为 `lmss`，入口是 `dist\mcp\server.js`。把下面的 `C:\path\to\let-me-see-see` 换成你的仓库位置。

**Claude Code**

```powershell
claude mcp add -s user lmss -- node C:\path\to\let-me-see-see\dist\mcp\server.js
```

**Codex**：在 `~/.codex/config.toml` 里加：

```toml
[mcp_servers.lmss]
command = "node"
args = ['C:\path\to\let-me-see-see\dist\mcp\server.js']
env_vars = ["LMSS_CHILD"]
```

**Antigravity**：在 `~/.gemini/config/mcp_config.json` 的 `mcpServers` 里加（路径用正斜杠）：

```json
"lmss": { "command": "node", "args": ["C:/path/to/let-me-see-see/dist/mcp/server.js"] }
```

想在侧栏看面板，可在 `lmss setup` 中安装，或单独执行：

```powershell
.\bin\lmss.cmd enable agy-panel
```

接好后，直接对主控说“用 lmss 派一个 codex 子代理去审查这个模块”即可。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `lmss setup` | 探测本机 Harness、按需启用并配置侧栏插件；不传主控参数时只读输出 MCP 接入指引 |
| `lmss enable <目标>` / `disable <目标>` | 启用或停用子代理（`claude` / `codex` / `agy`）或侧栏插件（`agy-panel`） |
| `lmss start` / `stop` | 启动 / 停止后台服务 |
| `lmss ui` | 打开面板 |
| `lmss --help` | 全部命令 |

数据存在 `%LOCALAPPDATA%\let-me-see-see\`，可用环境变量 `LMSS_DATA_DIR` 改位置。

## 开发

```powershell
npm test
```

`npm test` 会自动编译原生辅助程序、主代码并运行全部测试（需已安装 MSVC x64 工具链）。如需在 `.local\release\` 一键生成单文件安装器 `lmss-setup-<version>-win-x64.exe`（同步产出同名 `.exe.sha256` 校验文件），可执行：

```powershell
npm run pack:installer
```

改代码前看 [docs/architecture.md](docs/architecture.md)，设计取舍见 [docs/decisions.md](docs/decisions.md)。

## 许可

本项目代码采用 [MIT License](LICENSE)。单文件安装包内随附的第三方 npm 运行时依赖（如 MCP SDK、`@anthropic-ai/claude-agent-sdk` 等）以及各品牌图标资源均遵循其各自原有的许可证与条款。
