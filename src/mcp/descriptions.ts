// 蓝图 #23a · Layer 5：MCP 对外文案——服务说明、7 个标准工具与面板工具的描述、固定提示语。
// 允许导入：无（纯常量）。
//
// - 工具描述文案逐字取自 design.md §7.1；改一个字都会影响主控的行为，必须同步 design 与 tests/mcp 的断言。
// - SERVER_INSTRUCTIONS 进每个主控的系统提示词：只讲面板在哪看、怎么按宿主打开、怎么归组。

/**
 * Daemon 未运行时的提示（Aaron 拍板 1.B）：请用户在自己的独立终端里启动。
 * 实测 Antigravity 的 run_command 会在命令结束时回收 agenthub start 拉起的 Daemon，主控别在受限命令框里自己起。
 */
export const NOT_RUNNING_MESSAGE =
  'AgentHub 未运行。请让用户在自己的独立终端里执行 agenthub start（不要在主控的沙箱命令框里直接启动，否则命令结束时会被系统回收）。';
export const CHILD_REFUSED_MESSAGE = '当前进程是 AgentHub 子代理（AGENTHUB_CHILD=1），禁止调用 AgentHub';
export const SCOPE_EXPIRED_MESSAGE = '这个面板的对话绑定已失效，请让主控重新调用 open_panel';

const MODEL_CHEATSHEET =
  'Copy these model names directly; do NOT look them up in CLI help, AgentHub source, or local config files. ' +
  '`codex`: `gpt-6-luna` (cheapest), `gpt-6.2-sol` (balanced), `gpt-6.2-astra` (flagship); effort `low|medium|high|xhigh|max|ultra` (no `ultra` on gpt-6-luna). ' +
  '`claude`: `haiku` | `sonnet` | `opus`; effort `low|medium|high|xhigh|max`. ' +
  '`agy`: `gemini-4-hydrogen-{low,medium,high,xhigh}`, `gemini-4-carbon-{low,medium,high}`, `gemini-4-neon-{low,medium,high,xhigh}`, `claude-sonnet-5-5-{low,medium,high}`, `claude-opus-5-5-{low,medium,high}` (the suffix already sets the effort). ' +
  '`dsh` (DeepSeek Harness, uses whatever the user is signed in with in the DeepSeek Harness desktop app): omit `model` to follow the desktop app\'s default; otherwise `deepseek-flash` (cheap) or `deepseek-v4-pro` (strong), optionally as `deepseek-account/<model>` (account balance) or `deepseek-official/<model>` (API key); effort `off|low|high|max`. ';

/** 进每个主控系统提示词的服务说明：面板在哪看。 */
export const SERVER_INSTRUCTIONS =
  'AgentHub panel: the user watches and steers subagents in the AgentHub panel. ' +
  'If you have a built-in browser tool (for example the Claude desktop app’s `mcp__Claude_Browser__navigate`), the panel lives there: ' +
  'right after each `spawn`, and whenever the user asks to open / see the panel or a subagent, or the AgentHub card tells you the user clicked “打开面板”, ' +
  'navigate the built-in browser to the `panel_page_url` from `spawn` (or from `open_panel` with `window: false`), reusing the AgentHub tab if one is already open. ' +
  'Make sure that pane is visible to the user. When the host says an AgentHub widget / card has context for you, read it and act on it. ' +
  'Do not pop an external window in that case. Without a built-in browser, call `open_panel` and it opens a standalone window. ' +
  'Codex / ChatGPT is the exception: do not use a browser for the panel, call `open_panel` instead (the ChatGPT desktop app shows it in its own UI, where the user can also open “AgentHub” from the side panel; the CLI gets a standalone window). ' +
  'Grouping: if your host gives you no conversation ID, pass the `owner_token` from your first `spawn` on every later `spawn` in this conversation, so its subagents stay in one panel group.';

export const TOOL_DESCRIPTIONS = {
  spawn:
    'Start a subagent using an official local CLI harness. Required: `harness` (`claude` | `codex` | `agy` | `dsh`), `cwd`, `prompt`. Optional: `conversation_id` (ALWAYS pass your host\'s native conversation ID, e.g. Antigravity\'s Conversation ID from `<user_information>`, so all tasks in this conversation deterministically share one `owner_token` and group together in the panel), `conversation_title` (optional short readable title of the current conversation so the panel tree labels it clearly), `owner_token` (or pass your existing `owner_token` when `conversation_id` is unavailable), `name` (name by task intent such as `fix-login-bug`, NOT by model or harness name), `model`, `effort`, `fast`, `owner_label`. ' +
    'Omit `model` / `effort` unless the user asked for specific ones. `fast` defaults to `false` to avoid the 1.5x+ Codex priority (fast) usage surcharge; only set `true` when the user explicitly asks for fast. ' +
    'Cost & context discipline: start a fresh `spawn` with a concise handoff for each new independent work unit — especially when an older session has been idle > 55 minutes (prompt cache expired) — instead of continuously `reply`ing to a huge old session. ' +
    MODEL_CHEATSHEET +
    'Returns immediately with numeric `task_id` (displayed as `#N`), `owner_token`, `latest_seq`, and `status_url`. Does NOT block; call `wait` with `after_seq` to collect results. ' +
    'If an `open_panel` tool is available, call `open_panel({ conversation_id, task_id })` (or `open_panel({ owner_token, task_id })`) once after your first `spawn` so the side panel is bound to this conversation.',
  wait:
    'Wait for new events across your tasks using cursor `after_seq` (events are never deleted on read; pass previous `last_seq` on next call). ' +
    '`timeout_seconds` defaults to 45; keep each call at 50 seconds or less to stay under host MCP hard timeouts (60–180s depending on the app). If it returns `still_running`, simply call `wait` again with the same `after_seq`. ' +
    'Returns immediately on `turn_completed`, `turn_failed`, `handback_completed` (includes optional human note, latest reply, and `handback_package` with the user\'s verbatim messages, the subagent\'s answers, changed files, and a `completeness` flag), `user_takeover` (you may work on other things instead of polling tightly), `user_detached`, `claimed`, `quota_exhausted`, `round_limit_reached`, `watchdog_timeout`, `interrupted_by_restart`, `interrupted_by_stop`, or `failed`. If `cursor_expired`, call `status` to resync.',
  reply:
    'Send a follow-up instruction to an `idle` subagent by `task_id` (accepts `1` or `#1`) and matching `owner_token`. Returns immediately without blocking; collect the result via `wait`. Automatically resumes the underlying official session even after idle recycling or daemon restart. ' +
    'If the user chatted with this subagent in the side panel and has not synced it to you yet, the response carries `unsynced_human_chat` (same fields as `handback_package`: `human_turns` with the user\'s messages and the answers, `workspace_diff`) — read it before relying on your previous understanding.',
  status:
    'Non-blocking snapshot of recent tasks sorted by activity (`limit` / `before` pagination). Use to inspect progress, conflict warnings, or resync `latest_seq`.',
  cancel:
    'Interrupt a running turn and return the task to `idle` (session is preserved for later `reply`). Requires matching `owner_token`.',
  transcript:
    'Read-only conversation history when `wait` output is truncated (`offset`, `limit`). Prefer `tail` (e.g. `tail: 6`) to read just the last N messages and save context; ' +
    '`unsynced_only: true` returns only the side-panel chat the user has not synced to you yet (`unsynced_turns: 0` when there is none) without marking it as synced.',
  claim:
    'Transfer ownership of any existing `task_id` to your conversation. `owner_token` is optional — if omitted (e.g., after context compaction or in a fresh chat), a new `owner_token` is generated and returned. Previous owner is notified via `claimed`.',
} as const;

export const APP_TOOL_DESCRIPTIONS = {
  open_panel:
    'Open the AgentHub panel (a standalone small window, or the AgentHub tab in the Antigravity sidebar), where the user watches subagents live, chats with them directly and syncs the result back to you. ' +
    'Pass `conversation_id` (preferred when available, e.g. Antigravity\'s Conversation ID from `<user_information>`) or the `owner_token` from `spawn` so the panel binds strictly to this conversation; optional `task_id` preselects one. Without either it opens a host-scoped conversation tree and remains interactive. Does not change any task.',
  app: 'AgentHub side panel internal action. Only the panel UI calls this.',
} as const;
