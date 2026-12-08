---
name: agenthub-routing
description: 用 AgentHub 的 MCP 工具（spawn / wait / reply / status / cancel / transcript / claim）把任务委派给另一家官方 Harness（Claude Code、Codex、Antigravity）当子代理时使用。讲清何时委派、并行改代码时的 worktree 纪律、用户接手时怎么等、以及 Daemon 没开时怎么办。
---

# AgentHub 路由要点

AgentHub 让你（主控）把任务交给另一家官方 CLI 当子代理，过程在侧边面板（或本地状态页）实时可见，用户随时可以接手。下面是使用纪律。

如果工具列表里有 `open_panel`（宿主支持界面时才有），首次 `spawn` 后调一次 `open_panel({ conversation_id, task_id })`（优先传宿主原生 `conversation_id`，没有时传 `owner_token`），让侧边面板绑定到本对话并自动选中该子代理。没有这个工具就不用管。

## 1. 什么时候委派给另一家

- **值得委派**：任务能独立描述清楚、有明确产出（改好某模块、跑通某测试、写一份调研），且另一家更擅长或你想并行推进。
- **适合并行**：两件互不依赖的事，分给两个子代理同时做，你用 `wait` 收结果。
- **不要委派**：一两步就能做完的小事；需要和用户来回确认的事；你需要立刻拿结果才能继续的那一步（等子代理反而更慢）。
- 派发时 `prompt` 写清目标、边界和“完成长什么样”；**始终传入宿主的原生 `conversation_id`**（如 Antigravity `<user_information>` 中的 Conversation ID），同一对话里的多次 `spawn` 与 `open_panel` 会确定性归入同一分组并共享 `owner_token`（无 `conversation_id` 时沿用已有 `owner_token`），一次 `wait` 就能收齐。
- **按任务意图起名**：`name` 写清楚要干什么（如 `fix-login-bug`、`audit-auth-flow`），**不要**按模型或 Harness 名字起名（如 `codex-1`、`claude-review`）。
- **省钱与上下文纪律**：新的独立工作单元优先带着简明交接摘要重新 `spawn` 一个干净子代理——尤其是旧会话已经空闲超过 **55 分钟**（prompt cache 已失效）时——不要反复 `reply` 一个上下文已经很庞大的老会话。
- 子代理只被授权在 `cwd` 内读写与跑常规本地命令；提交、推送、安装、发布、付费等动作它会停下来回报你，由你转告用户决定。

## 2. 并行改代码：worktree 由你决定，失败就停

- AgentHub **不托管 git worktree**。两个子代理会改同一仓库时，由你决定是否先 `git worktree add` 给每个子代理一个独立目录，再把那个目录作为 `cwd` 传给 `spawn`。
- **`git worktree add` 一旦失败（报错、锁冲突、目录已存在等），必须立刻停下，把原始报错告诉用户。绝不静默改用父目录或同一目录继续派发**——那会让两个子代理同时写同一批文件。
- 即使不建 worktree，状态页和 `status` 也会对“同目录两家改了同一文件”标出**可能冲突**；看到 `conflict_files` 时先停下核对，再决定谁的改动保留。

## 3. 用户接手时：别密集刷 `wait`

- 收到 `user_takeover` 或 `user_detached`，说明用户正在原生终端里亲自操作这个子代理。用户也可能在侧边面板里直接和它单聊（这类过程不会推给你）。两种情况下**都不要反复快速调用 `wait`**，也不要对该任务 `reply` / `cancel`（会被拒绝）。
- 可以先推进别的独立工作，隔一会儿再调一次 `wait`（单次 `timeout_seconds` 仍不超过 50 秒）。
- 用户在面板点「同步给主控」后，你会收到一条“AgentHub 同步”消息，里面已经写全了用户的话、子代理的回复和改动文件——**直接接着干，不用再调 `wait`**。如果你正挂在 `wait` 上，收到的是 `handback_completed`，以其中的 `handback_package` 为准。
- 用户忘了同步也没关系：你对这个任务调 `reply` 时，响应里会带 `unsynced_human_chat`，先读完再往下推进。
- 同步内容标了“记录可能不完整”或“叫停过”时，先核对工作区。
- `wait` 返回 `cursor_expired` 时，调一次 `status` 拿到最新的 `latest_seq` 再继续。

## 4. Daemon 没开时

- 任何工具返回 **“AgentHub 未运行……”**：**直接转告用户，请用户在自己的独立终端（PowerShell / Windows Terminal）里执行 `agenthub start`**，看到“已启动”后告诉你，你再重试刚才的工具调用。
- **不要在主控受限的命令沙箱里强行拉起 Daemon**（例如 Antigravity 的 `run_command`、各家桌面 App 的内置命令框）：这类命令结束时会连带回收它拉起的进程，Daemon 会被秒杀，白白耽误时间。
- AgentHub 绝不会被 MCP 调用暗中拉起；也不要在子代理里调用 AgentHub——子代理环境（`AGENTHUB_CHILD=1`）里这些工具和命令都会被拒绝。

## 5. 模型速查（直接复制使用，禁止翻阅 CLI 帮助或配置文件）

| harness | model | effort |
| --- | --- | --- |
| `codex` | `gpt-6-luna`（最省）、`gpt-6.2-sol`（均衡）、`gpt-6.2-astra`（旗舰） | `low` `medium` `high` `xhigh` `max` `ultra`（`gpt-6-luna` 没有 `ultra`） |
| `claude` | `haiku`、`sonnet`、`opus` | `low` `medium` `high` `xhigh` `max` |
| `agy` | `gemini-4-hydrogen-{low,medium,high,xhigh}`、`gemini-4-carbon-{low,medium,high}`、`gemini-4-neon-{low,medium,high,xhigh}`、`claude-sonnet-5-5-{low,medium,high}`、`claude-opus-5-5-{low,medium,high}` | 后缀已含档位 |

- `model` / `effort` 只在用户明确要求时才传，否则省略走默认。
- `fast` 默认 `false`，避开 Codex priority 档的加价；只有用户明确要“快 / fast”时才传 `true`。

## 6. 等待的小纪律

- 每次 `wait` 的 `timeout_seconds` 不超过 50 秒；返回 `still_running` 时用同一个 `after_seq` 再调一次即可。
