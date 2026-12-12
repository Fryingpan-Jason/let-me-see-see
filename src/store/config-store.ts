// Layer 2：管理 config.json（授权包装语、超时、轮数上限、启用模块等），网页改了立即生效。
// 允许导入：../shared/types.js、../shared/harnesses.js、../infra/atomic-fs.js、zod。

import { z } from 'zod';
import { HARNESS_IDS, isHarnessId } from '../shared/harnesses.js';
import { DEFAULT_CONFIG, type HubConfig } from '../shared/types.js';
import { enqueueFileOp, fileQueueKey, readJsonOrDefault, writeFileAtomicUnqueued } from '../infra/atomic-fs.js';

const ProfileSchema = z.object({ configDir: z.string().min(1).optional() }).strict();
const ProfileMapSchema = z.record(z.string().min(1), ProfileSchema);

/** 每个数值都给出合理上下限，防止网页误填把护栏关掉（如 0 分钟看门狗）。 */
export const HubConfigSchema = z
  .object({
    port: z.number().int().min(1024).max(65535),
    authWrapperPrompt: z.string().max(20_000),
    watchdogMinutes: z.number().int().min(1).max(24 * 60),
    autoRoundLimit: z.number().int().min(1).max(100),
    idleRecycleMinutes: z.number().int().min(1).max(24 * 60),
    defaultWaitTimeoutSec: z.number().int().min(1).max(3600),
    handoffInterruptTimeoutSec: z.number().int().min(1).max(300),
    attachConnectTimeoutSec: z.number().int().min(1).max(600),
    maxWaitTextChars: z.number().int().min(500).max(1_000_000),
    eventRetentionMaxTotal: z.number().int().min(100).max(1_000_000),
    eventRetentionDays: z.number().int().min(1).max(365),
    agyDisableDefaultCustomizations: z.boolean(),
    autoOpenUiOnSpawn: z.boolean(),
    launchAtLogin: z.boolean(),
    autoCheckUpdates: z.boolean(),
    enabledHarnesses: z.array(z.enum(HARNESS_IDS)).transform((arr) => [...new Set(arr)]),
    profiles: z
      .object({ claude: ProfileMapSchema, codex: ProfileMapSchema, agy: ProfileMapSchema })
      .strict(),
  })
  .strict();

/** PATCH 入参：只许改已知字段，未知字段直接拒绝（防网页拼写错误被静默忽略）。 */
const HubConfigPatchSchema = HubConfigSchema.partial().strict();

export class ConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConfigError';
  }
}

export class ConfigStore {
  private config: HubConfig = cloneConfig(DEFAULT_CONFIG);
  private loaded = false;
  private explicitEnabled = false;

  constructor(private readonly filePath: string) {}

  /**
   * 读 config.json：文件不存在则写出默认配置；存在则剥离已移除模块的历史 profiles / enabledHarnesses 残留、
   * 以默认值补齐缺失字段后严格校验。内容损坏或字段非法直接抛 ConfigError（Daemon 拒绝启动并提示），绝不静默回落默认值。
   */
  public async load(): Promise<HubConfig> {
    await enqueueFileOp(fileQueueKey(this.filePath), async () => {
      const raw = await readJsonOrDefault<unknown>(this.filePath, undefined);
      if (raw === undefined) {
        this.config = cloneConfig(DEFAULT_CONFIG);
        this.explicitEnabled = false;
        await writeFileAtomicUnqueued(this.filePath, serialize(this.config));
      } else {
        const hasExplicit = isPlainObject(raw) && Array.isArray(raw.enabledHarnesses);
        this.config = parseFull(withDefaults(sanitizeFromDisk(raw)), this.filePath);
        this.explicitEnabled = hasExplicit;
      }
      this.loaded = true;
    });
    return this.get();
  }

  /** 磁盘文件（或本次运行期间的 patch）是否显式指定过 enabledHarnesses。 */
  public hasExplicitEnabledHarnesses(): boolean {
    this.assertLoaded();
    return this.explicitEnabled;
  }

  /** 返回副本，调用方改了也不影响内部状态。 */
  public get(): HubConfig {
    this.assertLoaded();
    return cloneConfig(this.config);
  }

  /**
   * 局部修改：校验 → 合并 → 落盘 → 生效。整个过程在本文件的写队列里串行，
   * 两个并发 patch 不会互相覆盖对方的改动。
   */
  public async patch(partial: unknown): Promise<HubConfig> {
    this.assertLoaded();
    const parsed = HubConfigPatchSchema.safeParse(partial);
    if (!parsed.success) throw new ConfigError(`配置修改不合法：${formatIssues(parsed.error)}`);
    await enqueueFileOp(fileQueueKey(this.filePath), async () => {
      const merged = parseFull({ ...this.config, ...parsed.data }, this.filePath);
      await writeFileAtomicUnqueued(this.filePath, serialize(merged));
      this.config = merged;
      if (parsed.data.enabledHarnesses !== undefined) this.explicitEnabled = true;
    });
    return this.get();
  }

  private assertLoaded(): void {
    if (!this.loaded) throw new ConfigError('ConfigStore 尚未 load()');
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 仅用于磁盘加载兼容：剥离 profiles 里已移除模块的子键（如 profiles.dsh），以及 enabledHarnesses 里的未知旧字符串。顶层未知键保留给 strict() 拒绝。 */
function sanitizeFromDisk(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out: Record<string, unknown> = { ...raw };
  if (isPlainObject(out.profiles)) {
    const cleanProfiles: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(out.profiles)) {
      if (isHarnessId(k)) cleanProfiles[k] = v;
    }
    out.profiles = cleanProfiles;
  }
  if (Array.isArray(out.enabledHarnesses)) {
    out.enabledHarnesses = out.enabledHarnesses.filter((item) => typeof item !== 'string' || isHarnessId(item));
  }
  return out;
}

function withDefaults(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  if (raw.profiles === undefined) return { ...DEFAULT_CONFIG, ...raw };
  if (!isPlainObject(raw.profiles)) {
    return { ...DEFAULT_CONFIG, ...raw }; // 非法类型原样交给 zod 报错，不静默替换
  }
  return { ...DEFAULT_CONFIG, ...raw, profiles: { ...DEFAULT_CONFIG.profiles, ...raw.profiles } };
}

function parseFull(candidate: unknown, filePath: string): HubConfig {
  const r = HubConfigSchema.safeParse(candidate);
  if (!r.success) throw new ConfigError(`配置文件不合法（${filePath}）：${formatIssues(r.error)}`);
  return r.data;
}

function formatIssues(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join('.') || '(根)'}: ${i.message}`).join('；');
}

function serialize(config: HubConfig): string {
  return JSON.stringify(config, null, 2) + '\n';
}

function cloneConfig(c: HubConfig): HubConfig {
  return structuredClone(c);
}
