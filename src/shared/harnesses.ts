// Layer 0：全仓唯一 Harness / Companion / Host 元数据字典（纯常量与纯函数）。
// 允许导入：无。

export const HARNESS_IDS = ['claude', 'codex', 'agy'] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

const HARNESS_ID_SET: ReadonlySet<string> = new Set(HARNESS_IDS);

export function isHarnessId(v: unknown): v is HarnessId {
  return typeof v === 'string' && HARNESS_ID_SET.has(v);
}

export const COMPANION_IDS = ['agy-panel'] as const;
export type CompanionId = (typeof COMPANION_IDS)[number];

const COMPANION_ID_SET: ReadonlySet<string> = new Set(COMPANION_IDS);

export function isCompanionId(v: unknown): v is CompanionId {
  return typeof v === 'string' && COMPANION_ID_SET.has(v);
}

export const BRAND_FILES = {
  claude: 'claude-color',
  codex: 'openai',
  agy: 'antigravity-color',
} as const;
export type BrandKey = keyof typeof BRAND_FILES;

export interface HarnessTierHints {
  simple: string;
  standard: string;
  complex: string;
}

export interface HarnessMeta {
  id: HarnessId;
  displayName: string;
  brand: BrandKey;
  supportsFast: boolean;
  tierHints: HarnessTierHints;
}

export const HARNESSES: Readonly<Record<HarnessId, HarnessMeta>> = {
  claude: {
    id: 'claude',
    displayName: 'Claude Code',
    brand: 'claude',
    supportsFast: false,
    tierHints: {
      simple: 'claude `haiku` (`low`, or `medium` for scoped edits)',
      standard: 'claude `sonnet` (`medium`, or `high` for multi-file debugging)',
      complex: 'claude `opus` (`high`)',
    },
  },
  codex: {
    id: 'codex',
    displayName: 'Codex',
    brand: 'codex',
    supportsFast: true,
    tierHints: {
      simple: 'codex cheapest/Luna (`low`)',
      standard: 'codex balanced/Sol (`medium`, or `high` if tricky)',
      complex: 'codex flagship/latest Astra (`high`)',
    },
  },
  agy: {
    id: 'agy',
    displayName: 'Antigravity',
    brand: 'agy',
    supportsFast: false,
    tierHints: {
      simple: 'agy `hydrogen-low` (or `-medium`, or `gemini-helium-low`)',
      standard: 'agy `gemini-helium-high` (efficient default; `hydrogen-high` alternative, `neon-high` if heavier)',
      complex: 'agy `neon-high` or flagship `carbon-high`',
    },
  },
};

export const HOST_IDS = ['claude', 'codex', 'antigravity'] as const;
export type HostId = (typeof HOST_IDS)[number];

const HOST_ID_SET: ReadonlySet<string> = new Set(HOST_IDS);

export function isHostId(v: unknown): v is HostId {
  return typeof v === 'string' && HOST_ID_SET.has(v);
}

export interface HostMeta {
  id: HostId;
  displayName: string;
  shortLabel: string;
  setupLabel: string;
  brand: BrandKey;
  family: HarnessId;
}

export const HOSTS: Readonly<Record<HostId, HostMeta>> = {
  claude: {
    id: 'claude',
    displayName: 'Claude',
    shortLabel: 'Claude',
    setupLabel: 'Claude Code',
    brand: 'claude',
    family: 'claude',
  },
  codex: {
    id: 'codex',
    displayName: 'Codex',
    shortLabel: 'Codex',
    setupLabel: 'Codex',
    brand: 'codex',
    family: 'codex',
  },
  antigravity: {
    id: 'antigravity',
    displayName: 'Antigravity',
    shortLabel: 'Antigravity',
    setupLabel: 'Antigravity',
    brand: 'agy',
    family: 'agy',
  },
};
