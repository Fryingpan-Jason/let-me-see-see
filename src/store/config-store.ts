// 蓝图 #10 · Layer 2：管理 config.json（授权包装语、超时、轮数上限等），网页改了立即生效。
// 允许导入：../shared/types.js、../infra/atomic-fs.js、zod。

import { z } from 'zod';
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
    profiles: z
      .object({ claude: ProfileMapSchema, codex: ProfileMapSchema, agy: ProfileMapSchema, dsh: ProfileMapSchema })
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

  constructor(private readonly filePath: string) {}

  /**
   * 读 config.json：文件不存在则写出默认配置；存在则以默认值补齐缺失字段后严格校验。
   * 内容损坏或字段非法直接抛 ConfigError（Daemon 拒绝启动并提示），绝不静默回落默认值。
   */
  public async load(): Promise<HubConfig> {
    await enqueueFileOp(fileQueueKey(this.filePath), async () => {
      const raw = await readJsonOrDefault<unknown>(this.filePath, undefined);
      if (raw === undefined) {
        this.config = cloneConfig(DEFAULT_CONFIG);
        await writeFileAtomicUnqueued(this.filePath, serialize(this.config));
      } else {
        this.config = parseFull(withDefaults(raw), this.filePath);
      }
      this.loaded = true;
    });
    return this.get();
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
    });
    return this.get();
  }

  private assertLoaded(): void {
    if (!this.loaded) throw new ConfigError('ConfigStore 尚未 load()');
  }
}

function withDefaults(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const o = raw as Record<string, unknown>;
  if (o.profiles === undefined) return { ...DEFAULT_CONFIG, ...o };
  if (typeof o.profiles !== 'object' || o.profiles === null || Array.isArray(o.profiles)) {
    return { ...DEFAULT_CONFIG, ...o }; // 非法类型原样交给 zod 报错，不静默替换
  }
  return { ...DEFAULT_CONFIG, ...o, profiles: { ...DEFAULT_CONFIG.profiles, ...(o.profiles as Record<string, unknown>) } };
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
