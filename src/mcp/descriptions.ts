// Layer 5：MCP 对外文案——服务说明、7 个标准工具与面板工具的描述、固定提示语。
// 允许导入：../shared/types.js（仅类型）、../shared/model-catalog.js。
//
// - 工具描述会直接影响主控的行为，改动时同步 tests/mcp 的断言。
// - 主控每开一个新对话都要读这些文字，宁短勿长：用得少的参数说明不写进来。
// - spawn 描述里的模型目录由 Daemon / 本地缓存动态拼装，避免硬编码版本号过时。

import type { ModelCatalogSnapshot } from '../shared/types.js';
import { formatModelCatalogLines } from '../shared/model-catalog.js';

/**
 * Daemon 未运行时的提示：请用户在自己的独立终端里启动。
 * 实测 Antigravity 的 run_command 会在命令结束时回收 lmss start 拉起的 Daemon，主控别在受限命令框里自己起。
 */
export const NOT_RUNNING_MESSAGE =
  '「让我看看」未运行。请让用户在自己的独立终端里执行 lmss start（不要在主控的沙箱命令框里直接启动，否则命令结束时会被系统回收）。';
export const CHILD_REFUSED_MESSAGE = '当前进程是「让我看看」子代理（LMSS_CHILD=1），禁止调用 lmss';
export const SCOPE_EXPIRED_MESSAGE = '这个面板的对话绑定已失效，请让主控重新调用 open_panel';

const SPAWN_INTRO =
  'Start a subagent. Returns immediately with `task_id`, `owner_token`, `latest_seq`; then call `wait`. ' +
  'Pass `conversation_id` if your host gives you one. Name it by the task (`fix-login-bug`). ' +
  'For new independent work, or a session idle over 55 minutes, `spawn` afresh instead of `reply`.';

const MODEL_TIER_POLICY = [
  'Model & effort policy (live local catalog below — copy exact IDs; do NOT web-search models or inspect CLI configs).',
  'If the user specifies a model/effort, follow it; otherwise ALWAYS pass `model` and `effort` matched to task difficulty (do NOT omit them, or the CLI falls back to heavy defaults; keep `fast` false unless asked):',
  '- Simple (smoke tests, lookups, code search, tiny edits, simple scripts): claude `haiku` (`low`, or `medium` for scoped edits) | codex cheapest/Luna (`low`) | agy `hydrogen-low` (or `-medium`) | dsh `deepseek-flash` (`off` for pure tests/no reasoning, `low` for light tasks).',
  '- Standard (daily coding, bug fixes, tests, reviews): claude `sonnet` (`medium`, or `high` for multi-file debugging) | codex balanced/Sol (`medium`, or `high` if tricky) | agy `hydrogen-high` (fast value default; `neon-high` if heavier) | dsh `deepseek-flash` (`high`).',
  '- Complex (architecture, hard debugging, cross-module refactors): claude `opus` (`high`) | codex flagship/latest Astra (`high`) | agy `neon-high` or flagship `carbon-high` | dsh `deepseek-flash` (`max`).',
  '- Escalation: reserve `xhigh`/`max`/`ultra` on claude/codex/agy for extreme deadlocks or explicit user request (high quota/latency cost; agy carbon caps at `high`). On dsh, `max` is normal for complex tasks because flash is a fast MoE; avoid `high`/`max` on trivial tasks to prevent overthinking.',
].join('\n');

/** 动态生成 `spawn` 工具描述：通用四家分档策略 + 本机实时精简模型清单。 */
export function spawnDescription(catalog?: Partial<ModelCatalogSnapshot>): string {
  return `${SPAWN_INTRO}\n\n${MODEL_TIER_POLICY}\n\n${formatModelCatalogLines(catalog)}`;
}

/**
 * 进每个主控系统提示词的服务说明：最短上手路径 + 面板在哪看。
 * agySidebar：装了 Antigravity 侧栏插件时，那边的面板会自己跟随对话，不用主控再开。
 */
export function serverInstructions(agySidebar: boolean): string {
  return (
    'let-me-see-see (`lmss`) runs other coding agents as your subagents. Normally you only need `spawn`, then `wait`; look at the other tools when you actually need them.\n' +
    'When calling `spawn`, proactively pass `model` and `effort` matched to task difficulty using the live model list in `spawn` (downgrade simple tasks; do not omit them or web-search models).\n' +
    'The user watches subagents in the let-me-see-see panel. Show it right after your first `spawn`, and whenever the user asks:\n' +
    (agySidebar ? '- Antigravity: nothing to do, the sidebar panel follows your conversation. Do not call `open_panel`.\n' : '') +
    '- If you have a built-in browser (e.g. Claude desktop): navigate it to `panel_page_url` from `spawn` (or from `open_panel` with `window: false`), reusing the let-me-see-see tab.\n' +
    '- Codex / ChatGPT, or no built-in browser: call `open_panel`.\n' +
    'If your host gives you no conversation ID, pass the first `owner_token` on every later `spawn` so they stay in one group.'
  );
}

export const TOOL_DESCRIPTIONS = {
  spawn: spawnDescription(),
  wait:
    'Wait for your subagents to finish or need attention. Pass `owner_token` and `after_seq` (`latest_seq` from `spawn`, then each `last_seq`). ' +
    '`timeout_seconds` defaults to 45; keep it 50 seconds or less. On `still_running`, call again with the same `after_seq`. ' +
    'On `user_takeover` the user is driving: do other work instead of polling. On `handback_completed`, read `handback_package`. On `cursor_expired`, call `status`.',
  reply:
    'Send a follow-up to an idle subagent, then `wait`. If the response has `unsynced_human_chat`, the user talked to it directly: read that first.',
  status: 'List recent tasks without blocking: progress, file conflict warnings, `latest_seq`.',
  cancel: 'Stop the running turn; the session is kept for a later `reply`.',
  transcript:
    'Read a subagent\'s conversation history. Prefer `tail` (e.g. 6). `unsynced_only: true` returns just the user\'s direct chat you have not been sent yet.',
  claim: 'Take over a task from another conversation (or after losing your `owner_token`); returns an `owner_token`.',
} as const;

export const APP_TOOL_DESCRIPTIONS = {
  open_panel:
    'Show the let-me-see-see panel, where the user watches and chats with subagents. Pass `conversation_id` or `owner_token` to show only this conversation; `task_id` preselects one.',
  app: 'let-me-see-see side panel internal action. Only the panel UI calls this.',
} as const;
