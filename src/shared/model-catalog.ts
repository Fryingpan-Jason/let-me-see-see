// Layer 0：各家官方模型的可选项、显示名与归一化（纯函数，无 I/O）。
// 允许导入：./types.js。

import type { HarnessType, ModelOption } from './types.js';

const WIDE = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_FULL = [...WIDE, 'ultra'];
const THREE = ['low', 'medium', 'high'];
const FOUR = [...THREE, 'xhigh'];
const DSH_EFFORTS = ['off', 'low', 'high', 'max'];

const option = (id: string, label: string, efforts: string[]): ModelOption => ({ id, label, efforts });

/** 内建清单。codex 这一份只在读不到官方 models_cache.json 时兜底。 */
export const BUILTIN_MODELS: Readonly<Record<HarnessType, readonly ModelOption[]>> = {
  claude: [option('haiku', 'Haiku 5.5', WIDE), option('sonnet', 'Sonnet 5.5', WIDE), option('opus', 'Opus 5.5', WIDE)],
  codex: [option('gpt-6-luna', 'GPT-6-Luna', WIDE), option('gpt-6.2-sol', 'GPT-6.2-Sol', CODEX_FULL), option('gpt-6.2-astra', 'GPT-6.2-Astra', CODEX_FULL)],
  agy: [
    option('gemini-4-hydrogen', 'Gemini 4 Hydrogen', FOUR),
    option('gemini-4-carbon', 'Gemini 4 Carbon', THREE),
    option('gemini-4-neon', 'Gemini 4 Neon', FOUR),
    option('claude-sonnet-5-5', 'Sonnet 5.5', THREE),
    option('claude-opus-5-5', 'Opus 5.5', THREE),
  ],
  // dsh：`provider/model`；没跑过会话（拿不到官方 configOptions）时兜底，账号在前
  dsh: [
    option('deepseek-account/deepseek-flash', 'DeepSeek-V4.1-Flash · 账号', DSH_EFFORTS),
    option('deepseek-account/deepseek-v4-pro', 'DeepSeek-V4-Pro · 账号', DSH_EFFORTS),
    option('deepseek-official/deepseek-flash', 'DeepSeek-V4.1-Flash · API', DSH_EFFORTS),
    option('deepseek-official/deepseek-v4-pro', 'DeepSeek-V4-Pro · API', DSH_EFFORTS),
  ],
};

/** dsh 的 provider 显示后缀：账号余额 / API key。 */
export function dshProviderTag(provider: string): string {
  return provider === 'deepseek-account' ? '账号' : provider === 'deepseek-official' ? 'API' : provider;
}

/** dsh 的思考强度只有 off / low / high / max；其余常见写法就近映射，认不出的原样返回交官方拒绝。 */
export function normalizeDshEffort(effort: string): string {
  const e = effort.trim().toLowerCase();
  if (e === 'none' || e === 'minimal') return 'off';
  if (e === 'medium') return 'high';
  if (e === 'xhigh' || e === 'ultra') return 'max';
  return e;
}

const CLAUDE_ID = /^claude-(haiku|sonnet|opus)-(\d+)-(\d+)(?:-\d+)?$/i;
const GEMINI_ID = /^gemini-(\d+(?:\.\d+)?)-(hydrogen|carbon|neon)$/i;
const AGY_SUFFIXED = /^(.+)-(low|medium|high|xhigh)$/i;

const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

/** agy 的 `<模型>-<档位>` 拆开；认不出的模型整串原样返回。 */
export function splitAgyModel(raw: string): { base: string; effort?: string } {
  const m = AGY_SUFFIXED.exec(raw);
  if (m && (GEMINI_ID.test(m[1]!) || CLAUDE_ID.test(m[1]!))) return { base: m[1]!, effort: m[2]!.toLowerCase() };
  return { base: raw };
}

/** 原始模型 ID → 人类可读名；认不出的原样返回。Codex 的官方显示名来自 models_cache.json，由适配器提供。 */
export function formatDisplayModel(harness: HarnessType, raw: string): string {
  if (harness === 'codex') return BUILTIN_MODELS.codex.find((m) => m.id === raw)?.label ?? raw;
  if (harness === 'dsh') return BUILTIN_MODELS.dsh.find((m) => m.id === raw)?.label ?? raw;
  const id = harness === 'agy' ? splitAgyModel(raw).base : raw;
  const claude = CLAUDE_ID.exec(id);
  if (claude) return `${capitalize(claude[1]!)} ${claude[2]}.${claude[3]}`;
  const gemini = harness === 'agy' ? GEMINI_ID.exec(id) : null;
  if (gemini) return `Gemini ${gemini[1]} ${capitalize(gemini[2]!)}`;
  return raw;
}

/** 把任意写法（ID、显示名、claude 全名、agy 带档位后缀）对到清单里的那一项。 */
export function matchModelOption(harness: HarnessType, models: readonly ModelOption[], raw: string): ModelOption | undefined {
  const exact = models.find((m) => m.id === raw) ?? models.find((m) => m.label === raw);
  if (exact) return exact;
  if (harness === 'claude') {
    const family = CLAUDE_ID.exec(raw)?.[1]?.toLowerCase();
    return family ? models.find((m) => m.id === family) : undefined;
  }
  if (harness === 'agy') {
    const base = splitAgyModel(raw).base;
    return models.find((m) => m.id === base);
  }
  if (harness === 'dsh') {
    // 只写模型名（deepseek-flash）时按清单顺序取第一个 provider（账号在前）
    const bare = raw.trim().toLowerCase();
    return models.find((m) => m.id.split('/').pop() === bare);
  }
  return undefined;
}
