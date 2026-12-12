// Layer 5：MCP 对外文案——服务说明、7 个标准工具与面板工具的描述、固定提示语。
// 允许导入：../shared/types.js（仅类型）、../shared/harnesses.js、../shared/model-catalog.js。
//
// - 工具描述会直接影响主控的行为，改动时同步 tests/mcp 的断言。
// - 主控每开一个新对话都要读这些文字，宁短勿长：用得少的参数说明不写进来。
// - spawn 描述里的模型目录由 Daemon / 本地缓存与启用开关动态拼装，避免硬编码版本号或暴露未启用子代理。

import type { ModelCatalogSnapshot } from '../shared/types.js';
import { HARNESS_IDS, HARNESSES, type HarnessId } from '../shared/harnesses.js';
import { formatModelCatalogLines } from '../shared/model-catalog.js';

/**
 * Daemon 未运行时的提示：引导用户双击 lmss.exe 启动后台服务。
 * 实测 Antigravity 的 run_command 会在命令结束时回收拉起的 Daemon，主控别在受限命令框里自己起。
 */
export const NOT_RUNNING_MESSAGE =
  '「让我看看」未运行。请让用户双击打开「让我看看」(lmss.exe) 启动后台服务（不要在主控的沙箱命令框里直接启动，否则命令结束时会被系统回收）。';
export const CHILD_REFUSED_MESSAGE = '当前进程是「让我看看」子代理（LMSS_CHILD=1），禁止调用 lmss';
export const SCOPE_EXPIRED_MESSAGE = '这个面板的对话绑定已失效，请让主控重新调用 open_panel';

const SPAWN_INTRO =
  'Start a subagent. Returns immediately with `task_id`, `owner_token`, `latest_seq`; then call `wait`. ' +
  'Pass `conversation_id` if your host gives you one. Name it by the task (`fix-login-bug`). ' +
  'For new independent work, or a session idle over 55 minutes, `spawn` afresh instead of `reply`.';

function buildModelTierPolicy(enabledHarnesses: readonly HarnessId[]): string {
  const active = enabledHarnesses.filter((h) => h in HARNESSES);
  const lines = [
    'Model & effort policy (live local catalog below — copy exact IDs; do NOT web-search models or inspect CLI configs).',
    'If the user specifies a model/effort, follow it; otherwise ALWAYS pass `model` and `effort` matched to task difficulty (do NOT omit them, or the CLI falls back to heavy defaults; keep `fast` false unless asked):',
  ];
  if (active.length > 0) {
    const joinTier = (tier: 'simple' | 'standard' | 'complex'): string => active.map((h) => HARNESSES[h].tierHints[tier]).join(' | ');
    lines.push(
      `- Simple (smoke tests, lookups, code search, tiny edits, simple scripts): ${joinTier('simple')}.`,
      `- Standard (daily coding, bug fixes, tests, reviews): ${joinTier('standard')}.`,
      `- Complex (architecture, hard debugging, cross-module refactors): ${joinTier('complex')}.`,
    );
  }
  lines.push(
    active.includes('agy')
      ? '- Escalation: reserve `xhigh`/`max`/`ultra` for extreme deadlocks or explicit user request (high quota/latency cost; agy carbon caps at `high`).'
      : '- Escalation: reserve `xhigh`/`max`/`ultra` for extreme deadlocks or explicit user request (high quota/latency cost).',
  );
  return lines.join('\n');
}

/** 动态生成 `spawn` 工具描述：按已启用子代理拼装分档策略 + 本机实时精简模型清单。 */
export function spawnDescription(
  catalog?: Partial<ModelCatalogSnapshot>,
  enabledHarnesses: readonly HarnessId[] = HARNESS_IDS,
): string {
  return `${SPAWN_INTRO}\n\n${buildModelTierPolicy(enabledHarnesses)}\n\n${formatModelCatalogLines(catalog, enabledHarnesses)}`;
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
