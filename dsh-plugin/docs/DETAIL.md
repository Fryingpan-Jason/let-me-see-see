# AgentHub

把本机 AgentHub 接进 DeepSeek Harness 桌面端的插件，由 `agenthub install-dsh` 安装。

## 功能

- **右侧栏标签页**：右侧栏「开始」页（以及「更多工具」菜单）里多一张 **AgentHub** 卡片，打开后显示 AgentHub 面板，只列 DeepSeek Harness 派出的子代理。
- **MCP 派活**：插件注册本机 AgentHub 的 MCP 服务器（stdio），DSH 由此获得 `mcp__agenthub__*` 工具（spawn / wait / reply / status / cancel / transcript / claim）。
- **生命周期**：停用或卸载插件时注册自动撤销；插件不写任何 DSH 设置文件，也不读写凭证。

## 使用

1. 确认 AgentHub 本机服务在运行（`agenthub start`）。
2. 打开右侧栏，在「开始」页点 **AgentHub**。
3. 让 DSH 用 `mcp__agenthub__spawn` 等工具派活。

## 说明

- 插件里的 Node.js 路径、MCP 服务器路径和面板端口在安装时按本机 AgentHub 填好；AgentHub 换了位置或端口后重新执行 `agenthub install-dsh`。
- DSH 的 MCP 客户端不支持 MCP Apps 卡片，所以 DS 不能主动弹出面板，面板从侧栏卡片打开。
- 卸载：`agenthub uninstall-dsh`。
