---
name: agenthub-routing
description: 用 AgentHub 的 MCP 工具（spawn / wait / reply / status / cancel / transcript / claim）把任务委派给另一家官方 Harness（Claude Code、Codex、Antigravity）当子代理时使用。讲清何时委派、并行改代码时的 worktree 纪律、用户接手时怎么等、以及 Daemon 没开时怎么办。
---

# AgentHub 路由要点

AgentHub 让你（主控）把任务交给另一家官方 CLI 当子代理，过程在侧边面板（或本地状态页）实时可见，用户随时可以接手。下面是使用纪律。

如果工具列表里有 `open_panel`（宿主支持界面时才有），首次 `spawn` 后可以顺手调一次，帮用户展开右侧实时面板；没有这个工具就不用管。

## 1. 什么时候委派给另一家

- **值得委派**：任务能独立描述清楚、有明确产出（改好某模块、跑通某测试、写一份调研），且另一家更擅长或你想并行推进。
- **适合并行**：两件互不依赖的事，分给两个子代理同时做，你用 `wait` 收结果。
- **不要委派**：一两步就能做完的小事；需要和用户来回确认的事；你需要立刻拿结果才能继续的那一步（等子代理反而更慢）。
- 派发时 `prompt` 写清目标、边界和“完成长什么样”；同一对话里多个任务传同一个 `owner_token`，这样一次 `wait` 就能收齐。
- 子代理只被授权在 `cwd` 内读写与跑常规本地命令；提交、推送、安装、发布、付费等动作它会停下来回报你，由你转告用户决定。

## 2. 并行改代码：worktree 由你决定，失败就停

- AgentHub **不托管 git worktree**。两个子代理会改同一仓库时，由你决定是否先 `git worktree add` 给每个子代理一个独立目录，再把那个目录作为 `cwd` 传给 `spawn`。
- **`git worktree add` 一旦失败（报错、锁冲突、目录已存在等），必须立刻停下，把原始报错告诉用户。绝不静默改用父目录或同一目录继续派发**——那会让两个子代理同时写同一批文件。
- 即使不建 worktree，状态页和 `status` 也会对“同目录两家改了同一文件”标出**可能冲突**；看到 `conflict_files` 时先停下核对，再决定谁的改动保留。

## 3. 用户接手时：别密集刷 `wait`

- 收到 `user_takeover` 或 `user_detached`，说明用户正在原生终端里亲自操作这个子代理。用户也可能在侧边面板里直接和它单聊（这类过程不会推给你）。两种情况下**都不要反复快速调用 `wait`**，也不要对该任务 `reply` / `cancel`（会被拒绝）。
- 可以先推进别的独立工作，隔一会儿再调一次 `wait`（单次 `timeout_seconds` 仍不超过 50 秒）。
- 用户点 [交给主控继续] 后，你会收到 `handback_completed`（面板还可能直接发来一条“AgentHub 交还”消息叫你继续）。以事件里的 `handback_package` 为准：`human_turns` 是用户原话和子代理的对应回复，`workspace_diff` 是改动文件，`human_note` 是用户备注。`completeness` 不是 `complete`，或 `interrupted_mid_turn` 为 true 时，先核对工作区再接着做。
- `reply_text` 开头若注明“（接手期间没有新回合）”，说明用户只是看了看、没有改出新结论。
- `wait` 返回 `cursor_expired` 时，调一次 `status` 拿到最新的 `latest_seq` 再继续。

## 4. Daemon 没开时

- 任何工具返回 **“AgentHub 未运行……”**：**直接转告用户，请用户在自己的独立终端（PowerShell / Windows Terminal）里执行 `agenthub start`**，看到“已启动”后告诉你，你再重试刚才的工具调用。
- **不要在主控受限的命令沙箱里强行拉起 Daemon**（例如 Antigravity 的 `run_command`、各家桌面 App 的内置命令框）：这类命令结束时会连带回收它拉起的进程，Daemon 会被秒杀，白白耽误时间。
- AgentHub 绝不会被 MCP 调用暗中拉起；也不要在子代理里调用 AgentHub——子代理环境（`AGENTHUB_CHILD=1`）里这些工具和命令都会被拒绝。

## 5. 参数与等待的小纪律

- `model` / `effort` 只在用户明确要求时才传（例如“用 claude opus、medium 强度”→ `harness: "claude", model: "opus", effort: "medium"`），否则省略走默认。不要为了查参数去翻 AgentHub 源码或本机 CLI 配置文件，`spawn` 工具描述里已有三家速查。
- 每次 `wait` 的 `timeout_seconds` 不超过 50 秒；返回 `still_running` 时用同一个 `after_seq` 再调一次即可。
