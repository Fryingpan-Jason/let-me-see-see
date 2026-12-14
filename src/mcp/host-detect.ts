// Layer 5：主控宿主识别——clientInfo 归类、MCP Apps / Antigravity 界面能力、Codex 对话号、Antigravity 侧栏插件探测。
// 允许导入：../shared/harnesses.js、../infra/agy-plugin.js。
//
// - 宿主只靠 initialize 里的 clientInfo.name 与 capabilities.extensions 判断；认不出的宿主名原样记下（截 64 字符）。
// - Codex（_meta.threadId）与 Antigravity（_meta['antigravity.google/conversation_id']）每次调工具都带对话号，
//   lmss 自己取来归组，不靠模型传；别的宿主一律 undefined。
// - oneConversationPerProcess：没有对话号、但一个 MCP 进程只服务一个对话的宿主（Claude Code），由 scopes 的 createSessionOwner 兜底归组。
// - waitProfileFor：按原始 clientInfo.name 给出 wait 默认 / 上限秒数与是否可用后台 watch（实测依据见函数注释）。
// - agySidecarInstalled 由 infra/agy-plugin.ts 提供并在此再导出。

import { HOST_IDS } from '../shared/harnesses.js';
export { agySidecarInstalled } from '../infra/agy-plugin.js';

export const UI_EXTENSION = 'io.modelcontextprotocol/ui';
export const AGY_UI_EXTENSION = 'com.google.antigravity/ui';

/** 面板在哪：window = Daemon 弹独立小窗（Claude、Codex CLI 等）；agy-sidecar = Antigravity 侧栏插件；agy-legacy = Antigravity 旧辅助栏面板；codex = ChatGPT 桌面端内嵌面板。 */
export type PanelMode = 'window' | 'agy-sidecar' | 'agy-legacy' | 'codex';

/** 客户端在 initialize 里声明的界面能力。 */
export function detectUiSupport(caps: unknown): { supportsMcpApps: boolean; supportsAgyAuxPane: boolean } {
  const extensions = (caps as { extensions?: Record<string, unknown> } | undefined)?.extensions;
  const entrypoints = (extensions?.[AGY_UI_EXTENSION] as { entrypoints?: unknown } | undefined)?.entrypoints;
  return {
    supportsMcpApps: Boolean(extensions?.[UI_EXTENSION]),
    supportsAgyAuxPane: Array.isArray(entrypoints) && entrypoints.includes('aux_pane'),
  };
}

/** MCP clientInfo.name → 主控归类；认不出就原样记下。 */
export function detectMasterHost(clientName: string | undefined): string | undefined {
  const name = clientName?.trim().toLowerCase();
  if (!name) return undefined;
  const known = HOST_IDS.find((host) => name.includes(host));
  if (known) return known;
  return name.slice(0, 64);
}

/** 宿主后台命令用哪种 shell 写法（决定 watch 命令的引号与调用符）。 */
export type WatchShell = 'bash' | 'powershell';

/**
 * 主控等子代理的方式：wait 单次默认 / 上限秒数，以及能否用「后台命令退出即唤醒」跑 lmss watch。
 * 数值来自 2026-12-12 本机实测（各家 app 与 cli 结论一致）：
 * - Claude Code（clientInfo `claude-code`，含 Claude app 的 Code 会话）：660 秒单次调用照常返回；后台 Bash 退出会唤醒模型。
 * - Codex（`codex-mcp-client`）：单次工具调用硬上限 300 秒，进度通知不续命；后台终端退出不唤醒模型。
 * - Antigravity（`antigravity-client`）：单次工具调用硬上限 180 秒，进度通知不续命；后台命令结束会通知模型。
 * 其余宿主（含 Claude app 普通聊天 `claude-ai`）未实测，保底 45 秒、不提 watch。
 */
export interface WaitProfile {
  defaultSec: number;
  maxSec: number;
  watchShell: WatchShell | null;
}

export const FALLBACK_WAIT_PROFILE: WaitProfile = { defaultSec: 45, maxSec: 50, watchShell: null };

/** 按 initialize 里的原始 clientInfo.name 给出等待策略（注意不能用 detectMasterHost：它把 Claude Code 与 Claude app 聊天都归成 claude）。 */
export function waitProfileFor(clientName: string | undefined): WaitProfile {
  const name = clientName?.trim().toLowerCase() ?? '';
  if (name.startsWith('claude-code')) return { defaultSec: 540, maxSec: 600, watchShell: 'bash' };
  if (name.includes('codex')) return { defaultSec: 270, maxSec: 280, watchShell: null };
  if (name.includes('antigravity')) return { defaultSec: 150, maxSec: 160, watchShell: 'powershell' };
  return FALLBACK_WAIT_PROFILE;
}

/**
 * 这个宿主是不是「一个会话起一个 MCP 进程」，且调用里不带对话号（_meta 只有 progressToken 与 claudecode/toolUseId，2026-12-12 实测）。
 * 只认 Claude Code：Claude app 里每个 Code 会话各有一个 claude.exe、各自拉起 MCP（2026-12-13 实测进程树）；CLI 同为每个进程自带 stdio MCP，但 /clear 后进程不换。
 * Claude app 普通聊天（`claude-ai`）不在此列：没有证据表明它每个对话各起一个进程，混用会把不相干的对话并到一组。
 */
export function oneConversationPerProcess(clientName: string | undefined): boolean {
  return clientName?.trim().toLowerCase().startsWith('claude-code') ?? false;
}

export const AGY_CONVERSATION_META = 'antigravity.google/conversation_id';

/**
 * 宿主随每次工具调用在 _meta 里带来的对话号（不靠模型自己传）：
 * Codex 是 `threadId`；Antigravity 是 `antigravity.google/conversation_id`（与它侧栏跟随的对话号同值，2026-12-12 实测）。
 * 别的宿主返回 undefined。
 */
export function hostConversationId(host: string | undefined, meta: unknown): string | undefined {
  const m = meta as Record<string, unknown> | undefined;
  const id = host === 'codex' ? m?.threadId : host === 'antigravity' ? m?.[AGY_CONVERSATION_META] : undefined;
  return typeof id === 'string' && id.trim() ? id.trim() : undefined;
}
