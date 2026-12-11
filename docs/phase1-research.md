# 阶段 1：首批三家 CLI 官方接口调研与实测结论

状态：已审定（阶段 1 闸门已于 2026-12-06 通过；主控侧与交互式端到端实测移交第 4 阶段原型）· 更新 2026-12-06  
原始实测脚本、日志与竞品出处版均保留在 `.local/`（不进 Git）：`.local/phase1-upgrade.log`、`.local/phase1-report.md`、`.local/phase1-round2-report.md`、`.local/sdk-probe-report.md`、`.local/codex-schema/`、`.local/reports/开源编码代理竞品调研.md`。

---

## 1. 实测环境基线（本机 Windows）

| Harness | 实测版本 | 安装位置 |
| --- | --- | --- |
| **Claude Code CLI** | `2.1.337` | `C:\Users\panyu\.local\bin\claude.exe`（官方原生安装） |
| **Antigravity CLI (`agy`)** | `1.5.25` | `D:\App\scoop\shims\agy.exe`（Scoop `main/antigravity-cli`） |
| **Codex CLI** | `0.174.0` | `D:\App\scoop\apps\nodejs\current\bin\codex.ps1`（全局 npm `@openai/codex`，本次 `0.160.0 → 0.174.0` 升级已获用户批准并按 `environment-map` 登记） |

所有测试均在隔离目录 `.local/test_cwd/` 与 `.local/profile_test/` 进行，未读取任何凭证文件内容，未修改任何 Git 跟踪文件或用户全局配置。

---

## 2. 驱动侧实测结论（已实证，非推断）

三家均在**纯订阅 OAuth 登录态（清空 API Key 环境变量）**下跑通了官方结构化长连接、多轮对话、真实工具执行、运行中途优雅打断，以及**无头 CLI `resume`**（`claude -p --resume` / `codex exec resume` / `agy --resume -p=`）代测接手闭环，**目前三家均无需降级到第三方适配器或 PTY 模拟按键**。
> 注：Codex 与 `agy` 的 `resume` 均采用无头 CLI 方式代测，其真实**交互式原生 TUI 界面 `resume` 闭环**留待第 4 阶段实测；Claude 已于 2026-12-06 完成「无头建会话 → 交互式原生界面 `resume` 聊几轮并 `/compact` → SDK `getSessionMessages` 读取 → `stream-json` 接回再读」完整实测（见 `.local/sdk-probe-report.md`）。

| 验证维度 | Antigravity (`agy 1.5.25`) | Claude Code (`2.1.337`) | Codex (`0.174.0`) |
| --- | --- | --- | --- |
| **官方结构化长连接** | `agy acp --stdio`（ACP JSON-RPC v1，`loadSession: true`，能力含 `load`/`resume`/`list`/`close`/`fork`） | `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages`（同管道双向 NDJSON） | `codex app-server --stdio`（JSONL 消息，`{"id","method","params"}`，**不带** `"jsonrpc":"2.0"`） |
| **纯订阅 OAuth 登录态** | **PASS**（识别为 `Google AI Pro / g1-pro-tier`） | **PASS**（`apiKeySource: "none"`，`ANTHROPIC_API_KEY` 未设） | **PASS**（使用 `~/.codex/auth.json`，`OPENAI_API_KEY` 未设） |
| **同进程多轮记忆** | **PASS**（Turn 1 → Turn 2 记住上下文） | **PASS**（同一 stdin 管道连发两轮记住上下文） | **PASS**（同一 `threadId` 连发两轮记住上下文） |
| **全自动真实写文件与命令** | **PASS**（`--dangerously-skip-permissions`，0 弹窗；需注意全局规则拦截，见 §3.1） | **PASS**（`--dangerously-skip-permissions` → `permissionMode: bypassPermissions`，0 弹窗） | **PASS**（`approvalPolicy: "never"` + `workspaceWrite`，0 弹窗；需注意全局规则拦截，见 §3.1） |
| **运行中途优雅打断** | **PASS**（`session/cancel` → `stopReason: "cancelled"` → exit `0` → `presence/<id>.lock` 立即释放） | **PASS**（stdin `control_request` `subtype: "interrupt"` → `control_response: success` + 合成 `tool_result` + `aborted_tools` → 关进程 exit `1` 属正常） | **PASS**（`turn/interrupt` → `turn/completed(status: "interrupted")` → exit `0`） |
| **打断后立刻无头 CLI `resume`（代测）** | **PASS**（`agy --resume <id> -p=...` 无锁错误，`conversation_id` 不变） | **PASS**（`claude -p --resume <uuid>` 无损坏 `tool_use`，`session_id` 不变） | **PASS**（`codex exec resume <threadId>` 无锁错误，`thread_id` 不变） |
| **重新接回读最新回复** | **PASS**（`session/load` 重放全部含 CLI 回合；`session/resume` 0 重放静默接回） | **PASS**（SDK `0.3.337`，`--omit=optional` 无需附带二进制；实测路径：无头建会话 → 交互式原生界面 `resume` 聊几轮并执行 `/compact` → SDK 读到最新回复 → `stream-json` 接回再读，全部通过；`session_id` 全程不变） | **PASS**（`thread/read(includeTurns: true)` 与 `thread/resume` 均返回全部含 CLI 回合） |
| **空目录多账号隔离** | **未隔离**（`--app-data-dir`/`--gemini-dir` 仅接受相对路径；即使改空 `HOME`/`USERPROFILE` 仍复用系统登录态） | **部分实测（空目录未登录 + SDK 遵守隔离）**（只验证了空 `CLAUDE_CONFIG_DIR` 显示 `loggedIn: false`，且已实测 SDK 遵守 `CLAUDE_CONFIG_DIR`；但在新的空 `CLAUDE_CONFIG_DIR` 中执行 `/login` 实测失败，报 `missing_client_attestation`，新 profile 能否登录待查，多账号仍按边界兜底处理） | **PASS 完全隔离**（空 `CODEX_HOME` 返回 `Not logged in`） |
| **配置层剔除 MCP** | `--include-default-customizations=false`（会连带去掉用户其他全局自定义，已登记为待 Aaron 选择的取舍，见 §4） | `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`（实测 `mcp_servers: []`） | `-c mcp_servers={}` 无效（TOML 合并语义），须 `-c mcp_servers.agenthub.enabled=false` |

---

## 3. 实测发现的关键工程坑（第 3 阶段设计必避）

### 3.1 用户全局规则会口头拦截子代理写入
- 实测 `agy` 和 `codex` 在全自动无权限弹窗的情况下，仍会读取用户全局 `GEMINI.md` / `AGENTS.md` 中的“写文件前先请用户口头确认”规则，从而主动停下来请求确认（`agy` 即使加 `--include-default-customizations=false` 仍会加载 `GEMINI.md`）。
- **对策**：AgentHub 派活时在首轮注入**限定范围的授权包装语**——只授权当前工作目录内的读写和常规本地命令；提交、推送、安装、发布、付费、外部不可逆操作仍须停下回报主控等用户批准。包装语原文存于配置，网页可见、用户可改。

### 3.2 防递归必须落实 Codex `env_vars` 白名单 + 实测套娃拒调
- Codex 官方文档明确其 stdio MCP 只透传 `env_vars` 白名单中的环境变量，默认不透传 `AGENTHUB_CHILD`。
- **对策**：
  1. 统一固定 MCP 注册名为 `agenthub`；
  2. Codex 登记 `agenthub` 时必须配置 `env_vars = ["AGENTHUB_CHILD"]`；
  3. AgentHub 自身 MCP Server 检测到 `AGENTHUB_CHILD=1` 即返回空工具列表并拒绝所有调用；
  4. **第 4 阶段原型必补实测**：三家各跑一次真实的套娃调用测试，验证 100% 被拒。

### 3.3 文件改动提取与“可能冲突”提醒
- **Antigravity**：`tool_call` 事件路径为 `d:\...`，而 `tool_call_update` 路径为 `/d:/...`，必须先做 Windows 路径规范化。
- **Claude Code**：`tool_use`（`input.file_path`）与 `tool_use_result`（`filePath`、`structuredPatch`）结构清晰。
- **Codex**：Windows 下常通过 `commandExecution`（`pwsh.exe`）直接写文件，不一定走 `apply_patch`（`fileChange`）。
- **对策**：同时监听结构化文件事件与轻量工作区差量；由于工作区差量无法精确区分同目录下是哪个子代理改的，冲突提示准确定位为**“可能冲突”**。

### 3.4 三家特有细节备忘
- **Antigravity**：`-p`/`--print` 是**字符串参数**，不能写 `agy -p --resume <id>`，必须写 `agy --resume <id> -p="..."`（或交互式直接 `agy --resume <id>`）；会话锁位于 `~/.gemini/antigravity-cli/presence/<id>.lock`；认证不随目录隔离，模型中标记 `supports_multi_profile: false`。
- **Claude Code**：`--session-id <uuid>` 可由 AgentHub 预先指定并在 `resume` 前后保持不变；主动 `interrupt` 后关进程返回退出码 `1`（勿误判崩溃）；非流式 `-p` 须传 `stdin=DEVNULL` 避免 3 秒等待警告；流中原生带 `rate_limit_event` 可直接辅助识别“额度用尽”；注意 `--bare` 会跳过 OAuth，不能在订阅态使用。
- **Codex**：Scoop Node 下 `codex` 是 `.ps1/.cmd`，子进程须先经 `PATH` 解析真实可执行入口；实测即使桌面 App 打开，本机 `codex app-server daemon`（`app-server-control.sock`）默认**未启动**，因此第一版统一走独立 `codex app-server --stdio` + 接手弹 CLI，不依赖共享 daemon。

### 3.5 Claude Agent SDK `getSessionMessages` 实测设计要点
- **提取最新结论规则**：必须从后往前找最后一条包含非空 `text` 块的 `assistant` 消息（实测 `thinking` 会单独成为一条 `assistant` 消息；`/compact` 还会插入 `<command-name>/compact</command-name>` 与 `<local-command-stdout>` 等伪用户消息）。
- **`/compact` 后的历史语义**：`/compact` 之后 `getSessionMessages` 返回的是「摘要 + 之后的对话」，而非压缩前全量原始消息；`transcript` 工具在 Claude 上按此语义设计。
- **嵌套仓库外部导入提示**：在含 `@AGENTS.md` 引用的仓库子目录中交互式接手时，首次进入会弹「`Allow external CLAUDE.md file imports?`」确认。
- **依赖体积与锁定**：`@anthropic-ai/claude-agent-sdk@0.3.337`（`--omit=optional`）仍会带入 104 个依赖包，第 3 阶段纳入依赖清单并精确锁定版本。

---

## 4. 未实测项、待定取舍与移交清单

### 4.1 阶段 1 收尾项状态
- **竞品拆解**：**已完成**（由 Grok 于 2026-12-06 检索 GitHub API、Issues、HN、Reddit 与安全公告整理，结论见 §5，完整出处保留在 `.local/reports/开源编码代理竞品调研.md`）。

### 4.2 带入第 3 阶段的待定项
- **持久数据落点**（**已定**，以 `decisions.md` 为准：默认用各系统标准用户数据目录，Windows 为 `%LOCALAPPDATA%\AgentHub\`，本机按规则豁免登记）：登记表、`owner_token` 等持久化数据的存放位置。
- **`agy` 防递归取舍**（**已定**，2026-12-10：不关默认自定义，见 `decisions.md`；以下为当时的问题描述）：`--include-default-customizations=false` 会连带去掉用户的其他全局自定义；待补测确认 `agy` 是否把环境变量（`AGENTHUB_CHILD`）透传给其拉起的 MCP 进程后，由 Aaron 拍板是否仅靠环境变量锁还是同时关闭默认自定义。
- **`agy` 多账号线索（可选复核）**：竞品 `acpx` 指出 Antigravity 账号随 `GEMINI_HOME`（而非 `HOME` / `USERPROFILE`）隔离；第一版仍维持 `agy` 单账号定位，如后续有多号需求可优先实测 `GEMINI_HOME`。

### 4.3 文档/推断级线索与第 4 阶段最小原型必测项
以下条目在阶段 1 结束时尚未端到端实测，统一列为**第 4 阶段最小原型必测项**。

> **进展（2026-12-10 对照仓库记录整理）**
> - 第 1 条：**已完成**。Codex、`agy` 的亲手接手闭环 Aaron 已测过（2026-12-10 确认）。
> - 第 2 条：已完成。
> - 第 3 条：**未定值**，`wait` 默认超时在 `decisions.md` 里仍是“暂定 45 秒”；已知 Antigravity 实测硬超时 180 秒（见 `design.md`）。
> - 第 4 条：仓库记录里没有三家主控逐一跑通的完整记录。
> - 第 5 条：后台子代理的递归已由代码挡住（`AGENTHUB_CHILD=1` 加进程组连接守卫，后者不依赖环境变量透传）；`agy` 是否把环境变量透传给 MCP 进程**仍未测**，只影响原生接手终端。取舍已于 2026-12-10 定案（见 `decisions.md`）。
> - 另：三家子代理被强杀后可立即 `resume`、`agy` 的 `.lock` 不残留，已在阶段 4 实测通过（提交 `89466af`）。

1. **交互式原生界面接手闭环（由 Aaron 亲手操作验证）**：**三家均已完成**（Claude 2026-12-06 实测，见 `.local/sdk-probe-report.md`；Codex 和 `agy` 由 Aaron 实测，2026-12-10 确认）。验证内容：「交互式原生 TUI 界面 `resume` → 亲手聊几轮 → 关闭终端 → 结构化接口重新接回 → 准确读到刚聊的这几轮」。
2. **Claude 官方 Agent SDK `getSessionMessages` 实测**：**已完成**（2026-12-06 实测通过，SDK `0.3.337` + `--omit=optional` 在 `/compact` 与 `stream-json` 接回后均读回最新回复，且遵守 `CLAUDE_CONFIG_DIR`）。
3. **三家桌面 App 的 MCP 超时与进程复用模型**：
   - Claude Desktop（Chat 标签）：文档/代码显示硬编码 60s（`DEFAULT_REQUEST_TIMEOUT_MSEC`）、全 App 共用 1 个 stdio MCP 进程；无本地 shell。
   - Claude Desktop（Code 标签）：内嵌 `claude-code`，独立 MCP 生命周期，支持后台命令唤醒。
   - Codex Desktop & CLI：`tool_timeout_sec` 默认 60s，可在 `~/.codex/config.toml` 按 MCP server 调大。
   - Antigravity Desktop：走共享 Language Server MCP 池，支持 `run_command` 后台任务自动唤醒。
   - **暂定策略**：`wait` 默认超时暂定 **45 秒** 兼顾 60s 硬上限，第 4 阶段按三家桌面端实测上限与中途发消息行为（排队 vs 打断）最终定值。
4. **主控 `spawn → wait → reply` 与 `agenthub watch` 端到端链路**：第 4 阶段原型实际挂载 `agenthub` MCP 后，在三家真实主控中逐一跑通。
5. **三家真实套娃调用拒调实测 + `agy` 环境变量透传实测**：确认配置层剔除 + `AGENTHUB_CHILD=1`（含 Codex `env_vars = ["AGENTHUB_CHILD"]` 及 `agy` 实测环境变量透传）在三家子代理中 100% 拦截递归。

---

## 5. 开源竞品调研与架构印证（Grok 2026-12-06 检索）

完整出处版保存在 `.local/reports/开源编码代理竞品调研.md`（GitHub 星标取 2026-12-06 API 实时数据）。

### 5.1 核心判断：市场空白与路线印证
1. **尚无高星仓库打通 AgentHub 完整闭环**：截至 2026-12-06，没有一个高星开源项目完整实现“任意官方 Harness 当主控 + 官方结构化协议驱动三家官方 CLI 当子代理 + 极简本地状态网页 + 按 `session_id` 一键弹原生 `--resume` 接手 + 完成后交还主控”。
2. **三条官方结构化通道分拆获头部项目一致印证**：星标最高的三家控制面（**Orca**、**T3 Code**、**Vibe Kanban**）均将 Claude（Agent SDK / `stream-json`）、Codex（`app-server`）、Antigravity（`agy acp`）拆成独立官方启动器，直接印证我们的底层选型。
3. **两类反面路线均已被社区踩穿**：
   - **纯 tmux/PTY 路线在 Windows 普遍失效**：`claude-squad`（#275 `pty_unsupported.go`）、`oh-my-claudecode`（#5206 POSIX 引号传给 `cmd.exe` 必败）、`cli-agent-orchestrator`（强依赖 tmux 且 #1112 WebSocket 终端可切串 pane）。
   - **同步阻塞 MCP 桥在桌面端行不通**：高星 MCP 桥（`gemini-mcp-tool`、`claude-code-mcp`、`codex-mcp-server`）均同步 `await` 子进程至结束；Claude Desktop #63379 实锤 stdio MCP 约 60 秒取消且无视 `MCP_TOOL_TIMEOUT`。

### 5.2 代表开源项目横向对比（2026-12-06）

| 项目 | Stars / 活跃度 | 技术栈 | 底层驱动方式 | 接手 / 交还方式 | 核心亮点 | 核心痛点 / 风险 |
| --- | --- | --- | --- | --- | --- | --- |
| **stablyai/orca** | ~15.7–15.9 万（活跃） | Electron + TS | Claude Agent SDK/`stream-json`；Codex `app-server`；Antigravity `agy acp`；其余 PTY | 结构化聊天与终端互切（先停占用进程不强杀）；编排靠 `worker_done` 邮件唤醒 | 三条官方结构化通道共存；起完 worker 即结束父回合、邮件唤醒 | 编排仍 Experimental；Windows worktree/新目录 Trust 弹窗（#56677）；拿已有 Claude token 轮询 usage API（越过凭证边界） |
| **pingdotgg/t3code** | ~9.06–9.07 万（活跃） | TS Daemon + Web/Electron/Mobile | Claude Agent SDK `query`；Codex `app-server`；`agy acp`（ACP v2 preview 回落 v1） | 手机/聊天审批；可换机续跑；无一键原生 `--resume` | MCP `t3_thread_launch` + `wait`/事件；子回合结束不关父 run；多账号用 `CLAUDE_CONFIG_DIR` 与 `CODEX_HOME` | 同登录多实例分别打 usage API 触发 429（#40044）；无原生 CLI 接手 |
| **Yeachan-Heo/oh-my-claudecode** | 41,230（活跃） | TS（Skill + 全局 CLI `omc`） | v4.4.0 删 Codex/Gemini MCP，改 `omc team` 起 tmux/psmux pane | 人看分屏；无独立状态页 | 子级全走本机已登录官方二进制 | Windows + Git Bash 上 `omc team` 必失败（#5206）；删 worktree 会连带删 `.omc/` 状态 |
| **BloopAI/vibe-kanban** | 28,916（公司已关停，社区仍发 v0.1.48） | Rust + 本地 Web | Claude 双向 `stream-json`；Codex 钉死 `@openai/codex@0.132.0 app-server` | 网页看 diff 与行内评论送回；非原生 `--resume` | 每任务独立 worktree；0.1.47 修复 `Host` 白名单防 DNS 重绑定 | 曾曝 CVSS 8.8 DNS 重绑定漏洞（GHSA-6x2m-grfc-8m6f）；Windows `npx` 模式 Claude 报 Connection error（#2390）；钉死旧版 Codex |
| **smtg-ai/claude-squad** | 8,934（近期更新） | Go TUI | tmux + PTY | TUI 切会话、人手工合并；无父 Harness | 一人并行看多个官方 CLI 的经典基线 | 原生 Windows 不支持（#275） |
| **generalaction/emdash** | 6,350（活跃） | TS 桌面（含 Win MSI） | 未公开核实协议细节 | 人并行看 diff；无结论打回父聊天 | 每官方 CLI 一个 worktree（本机/SSH） | 无主控回传闭环；驱动协议未核实 |
| **openclaw/acpx** | 3,504（pre-1.0 活跃） | TS Headless CLI | 全走 ACP stdio（`codex-acp`、`claude-agent-acp`、官方 Antigravity ACP） | 几乎无 UI；`--no-wait` + Windows named pipe + `sessions watch` | `--no-wait` 异步 IPC 与 Windows named pipe；参数经 stdin 传递不落含凭证临时文件 | `codex-acp` 曾钉死失效 Codex 版本（#434）；Windows `.cmd`/`.ps1` `spawn EINVAL`（#191）；`server_overloaded` 误以 `end_turn` 成功结束（#850） |
| **awslabs/cli-agent-orchestrator** | 1,897（活跃） | Python + tmux | 隔离终端里的官方 CLI | `tmux attach` 或 PTY WebSocket | 认证边界清晰（认证留给各家 CLI） | 依赖 tmux；终端 WebSocket 校验不严可切到其他 pane（#1112） |

> 附注：**`antigravity-codex-mcp` 存在多仓库撞名且方向相反**（星数最高仅 `poliucode/antigravity-codex-mcp` 93 stars，既支持 `codex app-server --stdio` 也内置了自有 `/v1/chat/completions` agent loop；另有反向的 `ustc-fyk` 等 1-star 仓库），不宜作为上游依赖，仅参考其“不读凭证 + `sync_wait_sec` 低于宿主超时即提前返回 `running`”的思路。

### 5.3 对 AgentHub 第 3 阶段设计直接落地的 8 条避坑细则
1. **直连本机官方二进制，绝不走 `npx` 拉包或钉死旧版**（避开 Vibe Kanban #2390 与 `acpx` #434；Windows 下规范解析 `.cmd`/`.ps1` 或真实 exe，绝不向 `cmd.exe` 传 POSIX 引号，避开 `acpx` #191 与 OMC #5206）。
2. **启动子进程前显式清理残留 API Key 环境变量**（避开 Claude #5666：shell 残留 `ANTHROPIC_API_KEY` 会让订阅登录态 `claude -p` 报 `Invalid API key`）。
3. **不碰凭证、绝不轮询官方 usage API**（Orca #20512 与 T3 Code #40044 均因拿用户 OAuth token 轮询 `/api/oauth/usage` 触发 429 且越过“不碰凭证”红线；AgentHub 只消费官方进程自带的事件流与错误输出）。
4. **`stream-json` 与 ACP 防御性解析**：
   - Claude `stream-json` 解析器必须容忍单行损坏 JSON 而不崩溃（#49640 `rate_limit_event` 偶发插行切碎 NDJSON）；
   - “额度用尽/服务端过载”检测不能只盯独立 error 事件，须同时兜底识别包在普通回复中的 429 / `server_overloaded`（Claude #53461、`acpx` #850）；
   - 关注 Windows 下 `stream-json` 管道块缓冲问题（Claude #25670），第 4 阶段实测流式延迟。
5. **固定 Antigravity 入口为 `agy acp`**：`acpx` 实证 `agy_acp_server.exe` 与 `agy acp` 的 `session_id` **不互通**；ACP 握手预留版本协商能力（参考 T3 Code：v2 preview 回落 v1）。
6. **Codex 干净退订 + Windows Job Object 杀整棵进程树**：关闭 Codex 会话前显式发 `thread/unsubscribe` 或干净终止进程（防 `openai/codex#16660` 线程与 MCP 子进程驻留内存）；取消任务一律通过 Job Object 清理子孙进程（避开 `codex-mcp-swarm #2` 子孙 shell 逃逸）。
7. **本地服务安全彻底堵死 DNS 重绑定**（Vibe Kanban `GHSA-6x2m-grfc-8m6f` CVSS 8.8 血泪教训）：仅绑定 `127.0.0.1` + 启动随机令牌 + **HTTP 与 WebSocket 全部强制校验 `Host` 白名单（`127.0.0.1`/`localhost`）与 `Origin`**。
8. **不托管 worktree 的决定再获印证**：Windows 下并发 `git worktree add` 抢 `.git/config.lock`（#34645）、NTFS 大小写报错（#45121）、Defender/MCP 子进程占句柄删不掉（#32747/#57767）、新 worktree 触发 Claude Trust 弹窗（Orca #56677）全是高频坑；维持由主控决定是否建 worktree，且在路由 Skill 中提示“若 worktree 创建失败应立即停止，勿静默回退父目录”（避开 Claude #47548）。
