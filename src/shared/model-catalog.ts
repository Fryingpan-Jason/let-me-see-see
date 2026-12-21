// Layer 0：各家官方模型的可选项、显示名、归一化与动态目录渲染（纯函数，无 I/O）。
// 允许导入：./types.js、./harnesses.js。

import { HARNESS_IDS, isHarnessId } from './harnesses.js';
import type { HarnessType, ModelCatalogSnapshot, ModelOption } from './types.js';

const WIDE = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_FULL = [...WIDE, 'ultra'];
const THREE = ['low', 'medium', 'high'];
const FOUR = [...THREE, 'xhigh'];
const STANDARD_LADDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const option = (id: string, label: string, efforts: string[], extra?: { description?: string; priority?: number }): ModelOption => ({
  id,
  label,
  efforts,
  ...(extra?.description ? { description: extra.description } : {}),
  ...(extra?.priority !== undefined ? { priority: extra.priority } : {}),
});

/** 内建兜底清单：各家读不到实时清单或缓存时才退回这里。 */
export const BUILTIN_MODELS: Readonly<Record<HarnessType, readonly ModelOption[]>> = {
  claude: [option('haiku', 'Haiku 5.5', WIDE), option('sonnet', 'Sonnet 5.5', WIDE), option('opus', 'Opus 5.5', WIDE)],
  codex: [
    option('gpt-6.2-sol', 'GPT-6.2-Sol', CODEX_FULL, { description: 'Fast, go-to model for coding and everyday work.', priority: 1 }),
    option('gpt-6.2-astra', 'GPT-6.2-Astra', CODEX_FULL, { description: 'Complex coding and professional work.', priority: 2 }),
    option('gpt-6-luna', 'GPT-6-Luna', WIDE, { description: 'Fast and affordable model for easier tasks.', priority: 8 }),
  ],
  agy: [
    option('gemini-4-hydrogen', 'Gemini 4 Hydrogen', FOUR),
    option('gemini-helium', 'Gemini Helium', FOUR),
    option('gemini-4-neon', 'Gemini 4 Neon', FOUR),
    option('gemini-4-carbon', 'Gemini 4 Carbon', THREE),
    option('claude-sonnet-5-5', 'Sonnet 5.5', THREE),
    option('claude-opus-5-5', 'Opus 5.5', THREE),
  ],
};

const CLAUDE_ID = /^claude-(haiku|sonnet|opus)-(\d+)-(\d+)(?:-\d+)?$/i;
const GEMINI_ID = /^gemini-(?:(\d+(?:\.\d+)?)-)?([a-z]+)$/i;
const AGY_SUFFIXED = /^(.+)-(low|medium|high|xhigh)$/i;
const CODEX_FAMILY_ID = /^gpt-\d+(?:\.\d+)?-([a-z0-9-]+)$/i;

const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

/** agy 的编排专用模型（gemini-pro-orchestrator*）：派子代理时不展示给主控或面板。 */
export function isAgyOrchestratorModel(id: string): boolean {
  return /orchestrator/i.test(id);
}

/** agy 的 `<模型>-<档位>` 拆开；认不出的模型整串原样返回。 */
export function splitAgyModel(raw: string): { base: string; effort?: string } {
  const m = AGY_SUFFIXED.exec(raw);
  if (m && (GEMINI_ID.test(m[1]!) || CLAUDE_ID.test(m[1]!))) return { base: m[1]!, effort: m[2]!.toLowerCase() };
  return { base: raw };
}

/** 原始模型 ID → 人类可读名；认不出的原样返回。Codex 的官方显示名来自 models_cache.json，由适配器提供。 */
export function formatDisplayModel(harness: HarnessType, raw: string): string {
  if (harness === 'codex') return BUILTIN_MODELS.codex.find((m) => m.id === raw)?.label ?? raw;
  const id = harness === 'agy' ? splitAgyModel(raw).base : raw;
  const claude = CLAUDE_ID.exec(id);
  if (claude) return `${capitalize(claude[1]!)} ${claude[2]}.${claude[3]}`;
  const gemini = harness === 'agy' ? GEMINI_ID.exec(id) : null;
  if (gemini) return gemini[1] ? `Gemini ${gemini[1]} ${capitalize(gemini[2]!)}` : `Gemini ${capitalize(gemini[2]!)}`;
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
  return undefined;
}

// ───────────────────────────── 动态模型目录压缩（给 MCP spawn 描述） ─────────────────────────────

/** Codex 缓存里常并存多代旧款：按优先级排好后每个家族只留最新主力，避免把 Legacy 全塞进主控上下文。 */
export function selectCodexCatalogModels(models: readonly ModelOption[]): ModelOption[] {
  const ordered = models
    .map((m, idx) => ({ m, idx }))
    .sort((a, b) => (a.m.priority ?? Number.MAX_SAFE_INTEGER) - (b.m.priority ?? Number.MAX_SAFE_INTEGER) || a.idx - b.idx)
    .map((x) => x.m);
  const seen = new Set<string>();
  const out: ModelOption[] = [];
  for (const m of ordered) {
    const family = CODEX_FAMILY_ID.exec(m.id)?.[1]?.toLowerCase() ?? m.id.toLowerCase();
    if (seen.has(family)) continue;
    seen.add(family);
    out.push(m);
  }
  return out;
}

/** 连续标准档位（≥4 档）简写为 `low..ultra`，非连续（如缺 medium）完整用 `|` 列出。 */
export function summarizeEfforts(efforts: readonly string[]): string {
  if (efforts.length >= 4) {
    const start = STANDARD_LADDER.indexOf(efforts[0]!);
    if (start >= 0 && start + efforts.length <= STANDARD_LADDER.length) {
      let contiguous = true;
      for (let i = 0; i < efforts.length; i++) {
        if (efforts[i] !== STANDARD_LADDER[start + i]) {
          contiguous = false;
          break;
        }
      }
      if (contiguous) return `${efforts[0]}..${efforts[efforts.length - 1]}`;
    }
  }
  return efforts.join('|');
}

function claudeRoleTag(id: string): string | null {
  switch (id.toLowerCase()) {
    case 'haiku':
      return 'light';
    case 'sonnet':
      return 'standard';
    case 'opus':
      return 'complex';
    default:
      return null;
  }
}

function agyRoleTag(id: string): string | null {
  const m = GEMINI_ID.exec(id);
  if (!m) return null;
  switch (m[2]!.toLowerCase()) {
    case 'hydrogen':
      return 'fast/value';
    case 'helium':
      return 'efficient/value';
    case 'neon':
      return 'mid-frontier';
    case 'carbon':
      return 'flagship';
    default:
      return null;
  }
}

function cleanDesc(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/\.+$/, '');
}

const HARNESS_CATALOG_FORMATTERS: Record<HarnessType, (list: readonly ModelOption[]) => string> = {
  // claude（官方浮动别名）：别名后附显示名，主控按「Opus 5.5」这类说法也能对上这一行，不至于只在 agy 的完整 ID 里找到（#8）
  claude: (claudeList) => {
    const claudeEfforts = summarizeEfforts(claudeList[0]?.efforts ?? WIDE);
    const claudeItems = claudeList.map((m) => {
      const tag = claudeRoleTag(m.id);
      const named = m.label && m.label !== m.id ? `${m.id} = ${m.label}` : m.id;
      return tag ? `${named} (${tag})` : named;
    });
    return `- claude (efforts: ${claudeEfforts}): ${claudeItems.join(' | ')}`;
  },
  // codex（按家族保留最新主力 + 官方简述）
  codex: (codexList) => {
    const codexItems = selectCodexCatalogModels(codexList).map((m) => {
      const eff = m.efforts.length > 0 ? ` [${summarizeEfforts(m.efforts)}]` : '';
      const desc = cleanDesc(m.description);
      return desc ? `${m.id}${eff} — ${desc}` : `${m.id}${eff}`;
    });
    return `- codex: ${codexItems.join(' | ')}`;
  },
  // agy（后缀即档位，过滤 orchestrator）
  agy: (agyList) => {
    const agyItems = agyList
      .filter((m) => !isAgyOrchestratorModel(m.id))
      .map((m) => {
        const eff = m.efforts.length > 0 ? `-{${m.efforts.join('|')}}` : '';
        const tag = agyRoleTag(m.id);
        return tag ? `${m.id}${eff} (${tag})` : `${m.id}${eff}`;
      });
    return `- agy (suffix sets effort; omit \`effort\`): ${agyItems.join(' | ')}`;
  },
};

/** 把已启用 Harness 的当前可用模型压缩渲染成紧凑清单，直接拼进 MCP `spawn` 描述。 */
export function formatModelCatalogLines(
  catalog?: Partial<ModelCatalogSnapshot>,
  enabledHarnesses: readonly HarnessType[] = HARNESS_IDS,
): string {
  const enabled = [...new Set(enabledHarnesses.filter(isHarnessId))];
  if (enabled.length === 0) {
    return 'Available models now: (no harnesses enabled — open let-me-see-see Settings → Setup to enable one)';
  }
  const pick = (h: HarnessType): readonly ModelOption[] => (catalog?.[h] && catalog[h]!.length > 0 ? catalog[h]! : BUILTIN_MODELS[h]);
  return ['Available models now:', ...enabled.map((h) => HARNESS_CATALOG_FORMATTERS[h](pick(h)))].join('\n');
}
