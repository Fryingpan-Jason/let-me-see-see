# 让我看看（let-me-see-see）

“你们聊啥呢，给我也看看”——让任意一家的编码代理当主控，调度任意一家当子代理；在侧边面板实时围观，随时插嘴接手、聊完交还。

*A local Windows hub (`lmss`) that lets one official coding-agent harness (Claude Code, Codex, Antigravity) dispatch others as subagents, with a live panel for watching and taking over. Documentation is in Chinese.*

当前版本 0.1.0，早期版本，只支持 Windows。

## 能做什么

- 主控通过 MCP（`lmss`）派活给子代理：Claude Code、Codex、Antigravity（`agy`），按本机安装情况按需启用。
- 本地面板实时显示每个子代理的过程和改动文件，可嵌进部分桌面端的侧栏。
- 随时停下子代理自己和它聊，聊完把结果同步给主控。
- 任务不会“结束”：凭编号随时让原会话继续干。

只通过各家官方的本地接口驱动官方程序，使用你在各家程序里已有的登录；不读取、不转发任何凭证。

## 安全须知

**子代理以全自动模式运行，执行命令前不会逐条询问你。** 「让我看看」会在首轮提示里限定授权范围（只在工作目录内读写；提交、推送、安装、发布、付费等要先回报），但这是给模型的指令，不是强制隔离。各家实际的沙箱能力不同。请只在你信得过的目录和任务上使用。

本地服务只监听 `127.0.0.1`。它能挡住浏览器跨站请求和子代理的递归调用，但挡不住同一 Windows 用户下的恶意程序。

## 需要什么

- Windows
- Node.js 22.15 或更高
- PowerShell 7
- Visual Studio 或 Build Tools，带 C++（MSVC x64）组件，用来编译两个小的辅助程序
- 至少一家子代理程序，已安装并登录：Claude Code、Codex CLI、Antigravity CLI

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
.\bin\lmss.cmd setup
```

`setup` 会自动探测本机已安装的 Harness 按需启用、按需安装 Antigravity 侧栏插件，并列出各主控的 MCP 接入命令（不改动用户各家主控配置文件）。

```powershell
.\bin\lmss.cmd start
```

启动后右下角出现托盘图标，双击打开面板。想直接敲 `lmss`，把仓库的 `bin` 目录加进 `PATH`。

## 接到主控上

MCP 服务名固定为 `lmss`，入口是 `dist\mcp\server.js`。把下面的 `C:\path\to\let-me-see-see` 换成你的仓库位置。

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
| `lmss setup` | 探测本机 Harness、按需启用并配置侧栏插件，给出 MCP 接入指引 |
| `lmss enable <目标>` / `disable <目标>` | 启用或停用子代理（`claude` / `codex` / `agy`）或侧栏插件（`agy-panel`） |
| `lmss start` / `stop` | 启动 / 停止后台服务 |
| `lmss ui` | 打开面板 |
| `lmss --help` | 全部命令 |

数据存在 `%LOCALAPPDATA%\let-me-see-see\`，可用环境变量 `LMSS_DATA_DIR` 改位置。

## 开发

```powershell
npm test
```

测试前需要先编译过上面的辅助程序。改代码前看 [docs/architecture.md](docs/architecture.md)，设计取舍见 [docs/decisions.md](docs/decisions.md)。
