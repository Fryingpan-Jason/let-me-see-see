// Layer 5：主控宿主识别——clientInfo 归类、MCP Apps / Antigravity 界面能力、Codex 对话号、Antigravity 侧栏插件探测。
// 允许导入：../shared/harnesses.js、../infra/agy-plugin.js。
//
// - 宿主只靠 initialize 里的 clientInfo.name 与 capabilities.extensions 判断；认不出的宿主名原样记下（截 64 字符）。
// - Codex 每次调工具都在 _meta.threadId 带上对话号（模型自己拿不到），别的宿主一律 undefined。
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

/** Codex 每次调工具都在 _meta.threadId 带上对话号（模型自己拿不到）；别的宿主返回 undefined。 */
export function codexThreadId(host: string | undefined, meta: unknown): string | undefined {
  const id = (meta as { threadId?: unknown } | undefined)?.threadId;
  return host === 'codex' && typeof id === 'string' && id.trim() ? id.trim() : undefined;
}
