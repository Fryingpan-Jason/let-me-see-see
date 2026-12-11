# AgentHub 插件清单（可选）

> 想在 Antigravity 侧栏看面板，用 `agenthub install-agy`（它自己生成插件文件，不用本目录）。本目录只是早期的手动清单。

两种用法二选一，别同时用，否则会出现两个同名的 `agenthub` 服务。

1. **沿用现有登记**：`~/.gemini/config/mcp_config.json` 里已经有 `mcpServers.agenthub`（指向本仓库 `dist/mcp/server.js`）的话，什么都不用装。`npm run build` 之后重启 Antigravity，界面能力就随同一个 MCP 服务生效。
2. **作为插件**：把本目录按 Antigravity 的插件安装方式添加。安装属于系统级变更，须经 Aaron 批准并登记。

注意：

- `mcp_config.json` 里的 `C:/path/to/AgentHub` 是占位路径，用之前换成你的仓库绝对路径。
- 清单字段按最小集编写，**尚未在真实的 Antigravity 插件加载器上验证**。
- 使用前先在独立终端运行 `agenthub start`。
