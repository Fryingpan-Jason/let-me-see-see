// Layer 5：图形接入向导 REST 路由（/api/setup/*）与 60s TTL 向导摘要懒刷新缓存。
// 允许导入：../shared/harnesses.js、../infra/setup-state-file.js、../setup/setup-service.js、
//           ./http-types.js（仅类型）、./http-util.js、./panel-actions.js（仅类型）。
//
// - 全部路由走 router 的 request-guard：天然先过 childGuard 子代理 403 拦截与 Host/Origin/Bearer 校验。
// - plan / apply 严格白名单校验入参键名与枚举 ID / 布尔值，绝不接收客户端传入的任意路径或命令字符串。
// - apply 持有 Daemon 级单飞锁（并发请求立即 409），并通过注入 configWriter 走内存单写者队列。

import {
  isCompanionId,
  isHarnessId,
  isHostId,
  type CompanionId,
  type HarnessId,
  type HostId,
} from '../shared/harnesses.js';
import { readSetupState } from '../infra/setup-state-file.js';
import {
  SetupConflictError,
  applySetup,
  inspectSetup,
  planSetup,
  type SetupChoices,
  type SetupOptions,
  type SetupReport,
} from '../setup/setup-service.js';
import type { HttpServerDeps, SetupSummary } from './http-types.js';
import { HttpError, readJsonBody, sendJson, type Route } from './http-util.js';
import type { PanelActions } from './panel-actions.js';

const DEFAULT_SUMMARY_TTL_MS = 60_000;

export interface SetupSummaryCacheOptions {
  dataDir?: string;
  setupOpts?: SetupOptions;
  /** 是否允许扫描三家主控 MCP 配置文件；未开启时仅读 dataDir 下的 setup-state.json，避免测试误触宿主机真实配置。 */
  scanHosts?: boolean;
  ttlMs?: number;
  now?: () => number;
}

export interface SetupSummaryCache {
  get(): Promise<SetupSummary>;
  updateFromReport(report: SetupReport): void;
}

export function summaryFromSetupReport(report: SetupReport): SetupSummary {
  return {
    wizardDone: report.wizard.completed,
    connectedHosts: report.hosts
      .filter((h) => h.status === 'connected' || h.status === 'connected_manual')
      .map((h) => h.id),
  };
}

export function createSetupSummaryCache(opts: SetupSummaryCacheOptions = {}): SetupSummaryCache {
  const ttlMs = opts.ttlMs ?? DEFAULT_SUMMARY_TTL_MS;
  const now = opts.now ?? Date.now;
  let cached: SetupSummary | null = null;
  let updatedAt = -Infinity;
  let refreshing: Promise<SetupSummary> | null = null;

  const refresh = (): Promise<SetupSummary> => {
    if (refreshing) return refreshing;
    refreshing = (async (): Promise<SetupSummary> => {
      const dir = opts.setupOpts?.dataDir ?? opts.dataDir;
      if (opts.scanHosts) {
        const report = await inspectSetup({
          ...(dir ? { dataDir: dir } : {}),
          ...opts.setupOpts,
          processLister: async () => [],
        });
        const next = summaryFromSetupReport(report);
        cached = next;
        updatedAt = now();
        return next;
      }

      if (!dir) {
        const next: SetupSummary = {
          wizardDone: cached?.wizardDone ?? false,
          connectedHosts: cached?.connectedHosts ?? [],
        };
        cached = next;
        updatedAt = now();
        return next;
      }

      const state = await readSetupState(dir);
      const next: SetupSummary = {
        wizardDone: state.wizardCompletedAt !== null,
        connectedHosts: cached?.connectedHosts ?? [],
      };
      cached = next;
      updatedAt = now();
      return next;
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  };

  return {
    async get(): Promise<SetupSummary> {
      if (cached === null) {
        try {
          return await refresh();
        } catch {
          return { wizardDone: false, connectedHosts: [] };
        }
      }
      if (now() - updatedAt >= ttlMs && !refreshing) {
        void refresh().catch(() => undefined);
      }
      return cached;
    },
    updateFromReport(report: SetupReport): void {
      cached = summaryFromSetupReport(report);
      updatedAt = now();
    },
  };
}

function buildInspectOptions(deps: HttpServerDeps, forceRefresh: boolean): SetupOptions {
  const base: SetupOptions = {
    ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
    ...deps.setupOpts,
  };
  const useFreshPath =
    base.env !== undefined ? Boolean(base.useFreshPath) : forceRefresh || (base.useFreshPath ?? true);
  return {
    ...base,
    useFreshPath,
  };
}

function parseWizardChoices(raw: Record<string, unknown>, allowMarkCompleted: boolean): SetupChoices {
  const allowedKeys = new Set([
    'harnesses',
    'hosts',
    'companions',
    'manualHosts',
    ...(allowMarkCompleted ? ['markCompleted'] : []),
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      throw new HttpError(400, `未知配置字段：${key}`);
    }
  }

  const out: SetupChoices = {};

  if (raw.harnesses !== undefined) {
    if (!Array.isArray(raw.harnesses)) {
      throw new HttpError(400, '字段 harnesses 必须是数组');
    }
    const list: HarnessId[] = [];
    for (const item of raw.harnesses) {
      if (typeof item !== 'string' || !isHarnessId(item)) {
        throw new HttpError(400, `非法子代理 ID：${String(item)}`);
      }
      if (!list.includes(item)) list.push(item);
    }
    out.harnesses = list;
  }

  if (raw.hosts !== undefined) {
    if (typeof raw.hosts !== 'object' || raw.hosts === null || Array.isArray(raw.hosts)) {
      throw new HttpError(400, '字段 hosts 必须是 JSON 对象');
    }
    const hosts: Partial<Record<HostId, boolean>> = {};
    for (const [k, v] of Object.entries(raw.hosts as Record<string, unknown>)) {
      if (!isHostId(k)) {
        throw new HttpError(400, `未知主控 ID：${k}`);
      }
      if (typeof v !== 'boolean') {
        throw new HttpError(400, `字段 hosts.${k} 必须是布尔值`);
      }
      hosts[k] = v;
    }
    out.hosts = hosts;
  }

  if (raw.companions !== undefined) {
    if (typeof raw.companions !== 'object' || raw.companions === null || Array.isArray(raw.companions)) {
      throw new HttpError(400, '字段 companions 必须是 JSON 对象');
    }
    const companions: Partial<Record<CompanionId, boolean>> = {};
    for (const [k, v] of Object.entries(raw.companions as Record<string, unknown>)) {
      if (!isCompanionId(k)) {
        throw new HttpError(400, `未知配套插件 ID：${k}`);
      }
      if (typeof v !== 'boolean') {
        throw new HttpError(400, `字段 companions.${k} 必须是布尔值`);
      }
      companions[k] = v;
    }
    out.companions = companions;
  }

  if (raw.manualHosts !== undefined) {
    if (typeof raw.manualHosts !== 'boolean') {
      throw new HttpError(400, '字段 manualHosts 必须是布尔值');
    }
    out.manualHosts = raw.manualHosts;
  }

  if (allowMarkCompleted && raw.markCompleted !== undefined) {
    if (typeof raw.markCompleted !== 'boolean') {
      throw new HttpError(400, '字段 markCompleted 必须是布尔值');
    }
    out.markCompleted = raw.markCompleted;
  }

  return out;
}

export function createSetupRoutes(
  deps: HttpServerDeps,
  actions: Pick<PanelActions, 'patchConfig'>,
): Route[] {
  let applying = false;

  return [
    {
      method: 'GET',
      pattern: /^\/api\/setup\/summary$/,
      auth: 'bearer',
      handler: async ({ res }) => {
        const summary = deps.getSetupSummary
          ? await deps.getSetupSummary()
          : { wizardDone: false, connectedHosts: [] };
        sendJson(res, 200, {
          wizard_done: summary.wizardDone,
          port: deps.port,
          has_tasks: deps.registry.listTasks({ limit: 1 }).tasks.length > 0,
          enabled_harnesses: deps.config.get().enabledHarnesses,
          hosts_connected: summary.connectedHosts,
        });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/setup\/state$/,
      auth: 'either',
      handler: async ({ url, res }) => {
        const refresh = url.searchParams.get('refresh') === '1';
        const report = await inspectSetup(buildInspectOptions(deps, refresh));
        deps.onSetupReport?.(report);
        sendJson(res, 200, report);
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/setup\/plan$/,
      auth: 'either',
      handler: async ({ req, res }) => {
        const body = await readJsonBody(req);
        const choices = parseWizardChoices(body, false);
        const report = await inspectSetup(buildInspectOptions(deps, false));
        deps.onSetupReport?.(report);
        const plan = planSetup(report, { ...choices, markCompleted: true });
        sendJson(res, 200, plan);
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/setup\/apply$/,
      auth: 'either',
      handler: async ({ req, res }) => {
        if (applying) {
          sendJson(res, 409, { error: '正在应用设置，请勿重复提交' });
          return;
        }
        applying = true;
        try {
          const body = await readJsonBody(req);
          for (const key of Object.keys(body)) {
            if (key !== 'choices' && key !== 'fingerprint') {
              throw new HttpError(400, `未知字段：${key}`);
            }
          }
          if (typeof body.choices !== 'object' || body.choices === null || Array.isArray(body.choices)) {
            throw new HttpError(400, '字段 choices 必须是 JSON 对象');
          }
          const choices = parseWizardChoices(body.choices as Record<string, unknown>, true);
          const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint.trim() : '';
          if (!fingerprint) {
            throw new HttpError(400, '缺少字段 fingerprint（非空字符串）');
          }

          const inspectOpts = buildInspectOptions(deps, false);
          const report = await inspectSetup(inspectOpts);
          if (report.fingerprint !== fingerprint) {
            throw new SetupConflictError();
          }

          const plan = planSetup(report, {
            ...choices,
            markCompleted: choices.markCompleted ?? true,
          });
          if (plan.blockers.length > 0) {
            sendJson(res, 400, { error: plan.blockers[0], blockers: plan.blockers });
            return;
          }

          const result = await applySetup(plan, {
            ...inspectOpts,
            expectedFingerprint: fingerprint,
            configWriter: async (harnesses) => {
              await actions.patchConfig({ enabledHarnesses: harnesses });
              return 'daemon';
            },
          });
          deps.onSetupReport?.(result.report);
          sendJson(res, 200, result);
        } catch (err) {
          if (err instanceof SetupConflictError) {
            sendJson(res, 409, { error: err.message, code: err.code });
            return;
          }
          throw err;
        } finally {
          applying = false;
        }
      },
    },
  ];
}
