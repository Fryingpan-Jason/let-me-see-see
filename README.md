# AgentHub

让任意一家的编码代理当主控，调度任意一家当子代理；过程实时可见，随时可以接手。

*A local Windows hub that lets one official coding-agent harness (Claude Code, Codex, Antigravity, DeepSeek Harness) dispatch others as subagents, with a live panel for watching and taking over. Documentation is in Chinese.*

当前版本 0.1.0，早期版本，只支持 Windows。

## 能做什么

- 主控通过 MCP 派活给子代理：Claude Code、Codex、Antigravity（`agy`）、DeepSeek Harness（`dsh`）。
- 本地面板实时显示每个子代理的过程和改动文件，可嵌进部分桌面端的侧栏。
- 随时停下子代理自己和它聊，聊完把结果同步给主控。
- 任务不会“结束”：凭编号随时让原会话继续干。

只通过各家官方的本地接口驱动官方程序，使用你在各家程序里已有的登录；不读取、不转发任何凭证。

## 安全须知

**子代理以全自动模式运行，执行命令前不会逐条询问你。** AgentHub 会在首轮提示里限定授权范围（只在工作目录内读写；提交、推送、安装、发布、付费等要先回报），但这是给模型的指令，不是强制隔离。各家实际的沙箱能力不同。请只在你信得过的目录和任务上使用。

本地服务只监听 `127.0.0.1`。它能挡住浏览器跨站请求和子代理的递归调用，但挡不住同一 Windows 用户下的恶意程序。

## 需要什么

- Windows
- Node.js 22.15 或更高
- PowerShell 7
- Visual Studio 或 Build Tools，带 C++（MSVC x64）组件，用来编译两个小的辅助程序
- 至少一家子代理程序，已安装并登录：Claude Code、Codex CLI、Antigravity CLI、DeepSeek Harness 桌面端

## 安装

下面的命令都在仓库根目录执行。

```powershell
npm ci --omit=optional --ignore-scripts
```

```powershell
pwsh -NoProfile -File scripts\build-job-guard.ps1
```

```powershell
npm run build
```

```powershell
.\bin\agenthub.cmd start
```

启动后右下角出现托盘图标，双击打开面板。想直接敲 `agenthub`，把仓库的 `bin` 目录加进 `PATH`。

## 接到主控上

MCP 服务名固定为 `agenthub`，入口是 `dist\mcp\server.js`。把下面的 `C:\path\to\AgentHub` 换成你的仓库位置。

**Claude Code**

```powershell
claude mcp add -s user agenthub -- node C:\path\to\AgentHub\dist\mcp\server.js
```

**Codex**：在 `~/.codex/config.toml` 里加：

```toml
[mcp_servers.agenthub]
command = "node"
args = ['C:\path\to\AgentHub\dist\mcp\server.js']
env_vars = ["AGENTHUB_CHILD"]
```

**Antigravity**：在 `~/.gemini/config/mcp_config.json` 的 `mcpServers` 里加（路径用正斜杠）：

```json
"agenthub": { "command": "node", "args": ["C:/path/to/AgentHub/dist/mcp/server.js"] }
```

想在侧栏看面板，再执行：

```powershell
.\bin\agenthub.cmd install-agy
```

**DeepSeek Harness**（同时装好侧栏面板和派活工具，装完重开）：

```powershell
.\bin\agenthub.cmd install-dsh
```

接好后，直接对主控说“用 agenthub 派一个 codex 子代理去审查这个模块”即可。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `agenthub start` / `stop` | 启动 / 停止后台服务 |
| `agenthub ui` | 打开面板 |
| `agenthub uninstall-agy` / `uninstall-dsh` | 移除对应的插件 |
| `agenthub --help` | 全部命令 |

数据存在 `%LOCALAPPDATA%\AgentHub\`，可用环境变量 `AGENTHUB_DATA_DIR` 改位置。

## 开发

```powershell
npm test
```

测试前需要先编译过上面的辅助程序。设计文档在 [`docs/`](docs/)：先看 [design.md](docs/design.md) 和 [blueprint.md](docs/blueprint.md)，各项取舍记在 [decisions.md](docs/decisions.md)。
