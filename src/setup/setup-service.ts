// Layer 5：安装、主控接入与开关的三步纯数据核心（inspectSetup → planSetup → applySetup），为 CLI 与图形向导共用。
// 允许导入：node:fs/promises、node:os、node:path、../shared/types.js、../shared/harnesses.js、../shared/paths.js、
//           ../shared/onboarding.js、../infra/win-process.js、../infra/win-host.js、../infra/runtime-file.js、
//           ../infra/config-file.js、../infra/setup-state-file.js、../infra/agy-plugin.js、../store/config-store.js、./host-connect.js。
//
// - inspectSetup 严格只读：不修改任何文件、不回显用户配置文件正文。
// - planSetup 纯函数：算出幂等动作清单、变更预览 touches、向导阻塞项 blockers 与告警；未传 choices.hosts 时不触碰任何主控 MCP 配置。
// - applySetup 遵守配置单写者与指纹乐观并发保护；单项主控失败记录进 hostResults 不中断其他项。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RuntimeInfo } from '../shared/types.js';
import {
  HARNESS_IDS,
  HARNESSES,
  HOST_IDS,
  HOSTS,
  isHarnessId,
  isHostId,
  type CompanionId,
  type HarnessId,
  type HostId,
} from '../shared/harnesses.js';
import { ValidationError, resolveDataDir, resolveDataFiles } from '../shared/paths.js';
import {
  detectHarnessExe,
  resolveInstallLayout,
  setLaunchAtLogin,
  type InstallLayout,
  type RegRunner,
} from '../infra/win-process.js';
import {
  listRunningHostProcesses,
  readFreshLookupEnv,
  type OfficialCliRunner,
} from '../infra/win-host.js';
import { readRuntimeInfo } from '../infra/runtime-file.js';
import { readEnabledHarnesses } from '../infra/config-file.js';
import {
  readSetupState,
  writeSetupState,
  type SetupStateData,
} from '../infra/setup-state-file.js';
import {
  agyPluginsDir,
  agySidecarInstalled,
  installAgyPlugin,
  isAgyHostDetected,
  uninstallAgyPlugin,
} from '../infra/agy-plugin.js';
import { ConfigStore } from '../store/config-store.js';
import {
  applyHostConnect,
  computeSetupFingerprint,
  inspectAllHosts,
  type HostApplyResult,
  type HostConnectOp,
  type HostConnectStatus,
  type InspectedHostDetail,
} from './host-connect.js';

export type { HostApplyResult, HostConnectOp, HostConnectStatus } from './host-connect.js';

export const SETUP_SCHEMA_VERSION = 1 as const;

export class SetupConflictError extends Error {
  public readonly code = 'FINGERPRINT_MISMATCH' as const;

  constructor(message: string = '配置状态已发生变化，请重新检测后再确认应用') {
    super(message);
    this.name = 'SetupConflictError';
  }
}

export interface SetupOptions {
  dataDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Daemon 在线探测传 true 时合并注册表最新 PATH；显式传入 opts.env 时严格只用 opts.env 隔离测试。 */
  useFreshPath?: boolean;
  layout?: InstallLayout;
  entryJs?: string;
  version?: string;
  cliRunner?: OfficialCliRunner;
  processLister?: () => Promise<HostId[]>;
  configWriter?: (harnesses: HarnessId[]) => Promise<'daemon' | 'config-file'>;
  expectedFingerprint?: string;
}

export interface SetupHarnessStatus {
  id: HarnessId;
  name: string;
  enabled: boolean;
  explicitConfig: boolean;
  detected: { found: true; exe: string } | { found: false; error: string };
}

export interface SetupConnectHint {
  kind: 'command' | 'snippet';
  text: string;
}

export interface SetupHostStatus {
  id: HostId;
  name: string;
  setupLabel: string;
  detected: boolean;
  cliAvailable: boolean;
  canAutoConnect: boolean;
  mcpConfigured: boolean;
  status: HostConnectStatus;
  statusDetail?: string;
  method: string;
  configPath: string;
  configExists?: boolean;
  connectHint: SetupConnectHint;
}

export interface SetupCompanionStatus {
  id: CompanionId;
  name: string;
  host: HostId;
  hostDetected: boolean;
  installed: boolean;
  dir: string;
}

export interface SetupWizardStatus {
  completed: boolean;
  completedAt: string | null;
  manualHosts: boolean;
}

export interface SetupReport {
  schema: 1;
  lmss: {
    version: string;
    dataDir: string;
    daemon: {
      running: boolean;
      port: number | null;
      pid: number | null;
    };
  };
  harnesses: SetupHarnessStatus[];
  hosts: SetupHostStatus[];
  companions: SetupCompanionStatus[];
  wizard: SetupWizardStatus;
  fingerprint: string;
  runningHosts: HostId[];
}

export interface SetupChoices {
  /** 未传时按探测结果推荐；传 'keep' 时保留当前配置不变（供 enable/disable 单项操作）。 */
  harnesses?: readonly HarnessId[] | 'keep';
  /** 未传某项时按 hostDetected 推荐（当显式传了 hosts 时未传的 companion 保持原安装态）；显式传 boolean 则按指定值执行。 */
  companions?: Partial<Record<CompanionId, boolean>>;
  /** 未传或传 'keep' 时不改动任何主控 MCP 配置；显式传对象时按指定布尔值接入/更新/移除。 */
  hosts?: Partial<Record<HostId, boolean>> | 'keep';
  manualHosts?: boolean;
  markCompleted?: boolean;
}

export type SetupAction =
  | { kind: 'set-enabled-harnesses'; harnesses: HarnessId[]; previous: HarnessId[]; explicitBefore: boolean }
  | { kind: 'install-companion'; id: CompanionId; dir: string }
  | { kind: 'remove-companion'; id: CompanionId; dir: string };

export interface SetupHostAction {
  host: HostId;
  label: string;
  op: HostConnectOp;
  configPath: string;
  willBackup: boolean;
  method: string;
}

export type SetupTouchOp = 'connect' | 'update' | 'remove' | 'install' | 'uninstall' | 'update-config';

export interface SetupTouch {
  target: string;
  label: string;
  op: SetupTouchOp;
  path: string;
  willBackup: boolean;
  method: string;
}

export interface SetupPlan {
  schema: 1;
  targetHarnesses: HarnessId[];
  targetCompanions: Record<CompanionId, boolean>;
  targetHosts: Record<HostId, boolean>;
  manualHosts: boolean;
  manualHostsChanged?: boolean;
  markCompleted?: boolean;
  actions: SetupAction[];
  hostActions: SetupHostAction[];
  touches: SetupTouch[];
  blockers: string[];
  warnings: string[];
  fingerprint: string;
}

export interface SetupActionResult {
  kind: SetupAction['kind'];
  status: 'applied' | 'skipped';
  detail: string;
  via?: 'daemon' | 'config-file';
}

export interface SetupRestartNotice {
  host: HostId;
  label: string;
}

export interface SetupResult {
  schema: 1;
  applied: SetupActionResult[];
  hostResults: HostApplyResult[];
  restartRequired: SetupRestartNotice[];
  backupsDir: string;
  warnings: string[];
  report: SetupReport;
}

export interface UninstallCleanupOptions extends SetupOptions {
  /** 为 true 时移除 lmss 受管的三家主控 MCP 配置与 agy-panel 侧栏插件。 */
  purgeIntegration?: boolean;
  /** 为 true 时删除 dataDir（%LOCALAPPDATA%\let-me-see-see 或 LMSS_DATA_DIR）。 */
  purgeData?: boolean;
  /** 供测试注入，清理开机自启项。 */
  regRunner?: RegRunner;
}

export interface UninstallCleanupResult {
  schema: 1;
  loginItemRemoved: boolean;
  integrationRemoved: boolean;
  dataDirRemoved: boolean;
  warnings: string[];
}

/** 步骤 1：纯只读探测本机 Harness、主控 MCP 配置、配套插件与向导完成状态。 */
export async function inspectSetup(opts: SetupOptions = {}): Promise<SetupReport> {
  const ctx = resolveContext(opts);
  const [version, rt, enabledState, setupState] = await Promise.all([
    readPackageVersion(ctx.layout.root, opts.version),
    readRuntimeInfo(ctx.dataDir),
    readEnabledHarnesses(ctx.dataDir),
    readSetupState(ctx.dataDir),
  ]);
  const running = rt !== null && (await isDaemonHealthy(rt));
  const daemonPid = running && rt ? rt.pid : undefined;

  const detectedByHarness = new Map<
    HarnessId,
    { found: true; exe: string } | { found: false; error: string }
  >();
  const harnesses: SetupHarnessStatus[] = HARNESS_IDS.map((id) => {
    const detected = detectHarnessExe(id, ctx.env);
    detectedByHarness.set(id, detected);
    return {
      id,
      name: HARNESSES[id].displayName,
      enabled: enabledState.enabled.includes(id),
      explicitConfig: enabledState.explicit,
      detected,
    };
  });

  const [hostDetails, runningHosts] = await Promise.all([
    inspectAllHosts(
      {
        dataDir: ctx.dataDir,
        homeDir: ctx.homeDir,
        env: ctx.env,
        layout: ctx.layout,
        ...(opts.cliRunner ? { cliRunner: opts.cliRunner } : {}),
      },
      detectedByHarness,
    ),
    resolveRunningHosts(opts, ctx.layout.jobGuardExe, daemonPid),
  ]);

  const hosts: SetupHostStatus[] = hostDetails.map(stripInternalHostFields);

  const companions: SetupCompanionStatus[] = [
    {
      id: 'agy-panel',
      name: 'Antigravity 侧栏面板插件',
      host: 'antigravity',
      hostDetected: isAgyHostDetected(ctx.env, ctx.homeDir),
      installed: agySidecarInstalled(ctx.env, ctx.homeDir),
      dir: path.resolve(agyPluginsDir(ctx.env, ctx.homeDir), 'lmss'),
    },
  ];

  const wizard: SetupWizardStatus = {
    completed: setupState.wizardCompletedAt !== null,
    completedAt: setupState.wizardCompletedAt,
    manualHosts: setupState.manualHosts,
  };

  const fingerprint = buildReportFingerprint(harnesses, hostDetails, companions, wizard);

  return {
    schema: SETUP_SCHEMA_VERSION,
    lmss: {
      version,
      dataDir: ctx.dataDir,
      daemon:
        running && rt
          ? { running: true, port: rt.port, pid: rt.pid }
          : { running: false, port: null, pid: null },
    },
    harnesses,
    hosts,
    companions,
    wizard,
    fingerprint,
    runningHosts,
  };
}

/** 步骤 2：纯函数，根据探测报告与用户选择计算幂等执行计划、变更预览 touches、阻塞项 blockers 与警告。 */
export function planSetup(report: SetupReport, choices?: SetupChoices): SetupPlan {
  const actions: SetupAction[] = [];
  const hostActions: SetupHostAction[] = [];
  const touches: SetupTouch[] = [];
  const blockers: string[] = [];
  const warnings: string[] = [];

  const manualHosts =
    choices?.manualHosts !== undefined ? Boolean(choices.manualHosts) : report.wizard.manualHosts;
  const manualHostsChanged =
    choices?.manualHosts !== undefined && Boolean(choices.manualHosts) !== report.wizard.manualHosts;

  // 1. 主控 MCP 配置计划（未传 choices.hosts 或传 'keep' 时零改动，100% 兼容旧 CLI）
  const hostById = new Map<HostId, SetupHostStatus>(report.hosts.map((h) => [h.id, h]));
  const targetHosts = {} as Record<HostId, boolean>;
  const hostChoices =
    choices?.hosts !== undefined && choices.hosts !== 'keep' ? choices.hosts : null;

  if (hostChoices !== null) {
    for (const rawKey of Object.keys(hostChoices)) {
      if (!isHostId(rawKey)) {
        throw new ValidationError(`未知主控：${rawKey}`);
      }
    }
  }

  for (const hostId of HOST_IDS) {
    const host = hostById.get(hostId);
    if (!host) {
      targetHosts[hostId] = false;
      continue;
    }
    const currentlyValidConnected =
      host.status === 'connected' || host.status === 'connected_manual';
    const explicitWant = hostChoices ? hostChoices[hostId] : undefined;

    if (explicitWant === undefined || manualHosts) {
      // 未指定该主控改动（或开启了纯手动配置主控模式）：保持现有有效接入态不触碰
      targetHosts[hostId] = currentlyValidConnected;
      continue;
    }

    if (explicitWant === true) {
      if (host.status === 'connected_manual') {
        targetHosts[hostId] = true;
        continue;
      }
      if (!host.canAutoConnect) {
        targetHosts[hostId] = false;
        blockers.push(
          `${host.setupLabel} 当前无法自动接入${host.statusDetail ? `（${host.statusDetail}）` : ''}`,
        );
        continue;
      }
      targetHosts[hostId] = true;
      if (host.status === 'connected') {
        continue;
      }
      const op: HostConnectOp = host.status === 'stale' ? 'update' : 'connect';
      const willBackup =
        hostId !== 'claude' && (op === 'update' || Boolean(host.configExists));
      hostActions.push({
        host: hostId,
        label: host.setupLabel,
        op,
        configPath: host.configPath,
        willBackup,
        method: host.method,
      });
      touches.push({
        target: hostId,
        label: host.setupLabel,
        op,
        path: host.configPath,
        willBackup,
        method: host.method,
      });
    } else {
      // explicitWant === false
      if (host.status === 'connected_manual') {
        // 绝不自动删除用户手写的配置
        targetHosts[hostId] = true;
        continue;
      }
      if (host.status === 'connected' || host.status === 'stale') {
        if (!host.canAutoConnect) {
          targetHosts[hostId] = host.status === 'connected';
          warnings.push(
            `${host.setupLabel} 当前无法自动移除配置${host.statusDetail ? `（${host.statusDetail}）` : ''}`,
          );
          continue;
        }
        targetHosts[hostId] = false;
        const willBackup = hostId !== 'claude';
        hostActions.push({
          host: hostId,
          label: host.setupLabel,
          op: 'remove',
          configPath: host.configPath,
          willBackup,
          method: host.method,
        });
        touches.push({
          target: hostId,
          label: host.setupLabel,
          op: 'remove',
          path: host.configPath,
          willBackup,
          method: host.method,
        });
      } else {
        targetHosts[hostId] = false;
      }
    }
  }

  // 2. 子代理启用列表计划
  const currentEnabled = report.harnesses.filter((h) => h.enabled).map((h) => h.id);
  const explicitBefore = report.harnesses.some((h) => h.explicitConfig);
  const keepHarnesses = choices?.harnesses === 'keep';

  let targetHarnesses: HarnessId[];
  if (keepHarnesses) {
    targetHarnesses = [...currentEnabled];
  } else if (choices?.harnesses !== undefined) {
    const chosen = new Set<HarnessId>();
    for (const raw of choices.harnesses) {
      if (!isHarnessId(raw)) throw new ValidationError(`未知子代理：${String(raw)}`);
      chosen.add(raw);
    }
    targetHarnesses = HARNESS_IDS.filter((id) => chosen.has(id));
  } else {
    targetHarnesses = report.harnesses.filter((h) => h.detected.found).map((h) => h.id);
  }

  if (!keepHarnesses) {
    for (const id of targetHarnesses) {
      const status = report.harnesses.find((h) => h.id === id);
      if (status && !status.detected.found) {
        warnings.push(`已启用 ${status.name}（${id}），但本机未探测到可执行文件：${status.detected.error}`);
      }
    }
    if (!explicitBefore || !sameList(currentEnabled, targetHarnesses)) {
      actions.push({
        kind: 'set-enabled-harnesses',
        harnesses: targetHarnesses,
        previous: currentEnabled,
        explicitBefore,
      });
      touches.push({
        target: 'enabledHarnesses',
        label: '启用子代理列表',
        op: 'update-config',
        path: resolveDataFiles(report.lmss.dataDir).config,
        willBackup: false,
        method: report.lmss.daemon.running ? 'daemon' : 'config-file',
      });
    }
  }

  // 3. 配套侧栏插件计划（若向导传了 choices.hosts 但没显式传某 companion，保持原安装状态不暗装/暗删）
  const targetCompanions = {} as Record<CompanionId, boolean>;
  for (const comp of report.companions) {
    const explicitChoice = choices?.companions?.[comp.id];
    const defaultWant = choices?.hosts !== undefined ? comp.installed : comp.hostDetected;
    const want = explicitChoice !== undefined ? explicitChoice : defaultWant;
    if (want && !comp.hostDetected) {
      throw new ValidationError(`本机未检测到 Antigravity（缺少 ~/.gemini 目录），已拒绝安装 ${comp.id}`);
    }
    targetCompanions[comp.id] = want;
    if (want && !comp.installed) {
      actions.push({ kind: 'install-companion', id: comp.id, dir: comp.dir });
      touches.push({
        target: comp.id,
        label: comp.name,
        op: 'install',
        path: comp.dir,
        willBackup: false,
        method: 'agy-plugin',
      });
    } else if (!want && comp.installed) {
      actions.push({ kind: 'remove-companion', id: comp.id, dir: comp.dir });
      touches.push({
        target: comp.id,
        label: comp.name,
        op: 'uninstall',
        path: comp.dir,
        willBackup: false,
        method: 'agy-plugin',
      });
    }
  }

  // 4. 向导完成条件 blockers（纯数据供前端置灰按钮与 markCompleted 校验，不阻断旧 CLI disable 操作）
  if (targetHarnesses.length === 0) {
    blockers.push('请至少勾选 1 个干活帮手');
  }
  const hasAnyEffectiveHost = HOST_IDS.some((id) => targetHosts[id]);
  if (!hasAnyEffectiveHost && !manualHosts) {
    blockers.push('请至少勾选 1 个聊天软件，或勾选“我手动配置”');
  }

  return {
    schema: SETUP_SCHEMA_VERSION,
    targetHarnesses,
    targetCompanions,
    targetHosts,
    manualHosts,
    ...(manualHostsChanged ? { manualHostsChanged: true } : {}),
    ...(choices?.markCompleted ? { markCompleted: true } : {}),
    actions,
    hostActions,
    touches,
    blockers,
    warnings,
    fingerprint: report.fingerprint,
  };
}

/** 步骤 3：执行安装/主控接入/开关计划；配置遵循 Daemon 单写者规则与指纹并发校验。 */
export async function applySetup(plan: SetupPlan, opts: SetupOptions = {}): Promise<SetupResult> {
  const ctx = resolveContext(opts);

  if (opts.expectedFingerprint !== undefined) {
    const current = await inspectSetup(opts);
    if (current.fingerprint !== opts.expectedFingerprint) {
      throw new SetupConflictError();
    }
  }

  if (plan.markCompleted && plan.blockers.length > 0) {
    throw new ValidationError(plan.blockers[0]!);
  }

  const applied: SetupActionResult[] = [];
  const hostResults: HostApplyResult[] = [];
  const warnings: string[] = [...plan.warnings];
  const changedHosts = new Set<HostId>();

  for (const ha of plan.hostActions) {
    const res = await applyHostConnect(ha.host, ha.op, {
      dataDir: ctx.dataDir,
      homeDir: ctx.homeDir,
      env: ctx.env,
      layout: ctx.layout,
      ...(opts.cliRunner ? { cliRunner: opts.cliRunner } : {}),
    });
    hostResults.push(res);
    if (res.ok) {
      changedHosts.add(ha.host);
    } else if (res.error) {
      warnings.push(`${res.label}：${res.error}`);
    }
  }

  for (const action of plan.actions) {
    switch (action.kind) {
      case 'set-enabled-harnesses': {
        const via = opts.configWriter
          ? await opts.configWriter(action.harnesses)
          : await writeEnabledHarnesses(action.harnesses, ctx.dataDir);
        applied.push({
          kind: action.kind,
          status: 'applied',
          via,
          detail: action.harnesses.length > 0 ? action.harnesses.join(', ') : '(无)',
        });
        break;
      }
      case 'install-companion': {
        if (!isAgyHostDetected(ctx.env, ctx.homeDir)) {
          throw new ValidationError(
            `本机未检测到 Antigravity（缺少 ~/.gemini 目录），已拒绝安装 ${action.id}`,
          );
        }
        const version = await readPackageVersion(ctx.layout.root, opts.version);
        const r = await installAgyPlugin({
          pluginsDir: agyPluginsDir(ctx.env, ctx.homeDir),
          nodeExe: ctx.layout.nodeExe,
          sidecarJs: ctx.layout.agySidecarJs,
          iconPng: path.join(ctx.layout.root, 'assets', 'icon-256.png'),
          version,
        });
        applied.push({ kind: action.kind, status: 'applied', detail: r.dir });
        changedHosts.add('antigravity');
        break;
      }
      case 'remove-companion': {
        const removed = await uninstallAgyPlugin(agyPluginsDir(ctx.env, ctx.homeDir));
        applied.push({ kind: action.kind, status: removed ? 'applied' : 'skipped', detail: action.dir });
        if (removed) {
          changedHosts.add('antigravity');
        }
        break;
      }
    }
  }

  let report = await inspectSetup(opts);

  if (plan.markCompleted) {
    const postHasHarness = report.harnesses.some((h) => h.enabled);
    const postHasConnectedHost = report.hosts.some(
      (h) => h.status === 'connected' || h.status === 'connected_manual',
    );
    if (postHasHarness && (postHasConnectedHost || plan.manualHosts)) {
      await writeSetupState(ctx.dataDir, {
        wizardCompletedAt: new Date().toISOString(),
        manualHosts: plan.manualHosts,
      });
      report = await inspectSetup(opts);
    }
  } else if (plan.manualHostsChanged) {
    await writeSetupState(ctx.dataDir, { manualHosts: plan.manualHosts });
    report = await inspectSetup(opts);
  }

  const runningSet = new Set<HostId>(report.runningHosts);
  const restartRequired: SetupRestartNotice[] = HOST_IDS.filter(
    (h) => changedHosts.has(h) && runningSet.has(h),
  ).map((host) => ({
    host,
    label: HOSTS[host].setupLabel,
  }));

  return {
    schema: SETUP_SCHEMA_VERSION,
    applied,
    hostResults,
    restartRequired,
    backupsDir: resolveDataFiles(ctx.dataDir).hostBackupsDir,
    warnings,
    report,
  };
}

/**
 * Daemon 启动时调用一次：若老用户已有历史任务，或曾显式配置 enabledHarnesses 且已接入任一主控，
 * 自动回填 setup-state.json 标记向导已完成，避免对老用户误弹首次设置向导。
 */
export async function ensureLegacySetupState(
  opts: SetupOptions & { hasTasks: boolean },
): Promise<SetupStateData> {
  const ctx = resolveContext(opts);
  const current = await readSetupState(ctx.dataDir);
  if (current.wizardCompletedAt !== null) {
    return current;
  }

  if (opts.hasTasks) {
    return writeSetupState(ctx.dataDir, {
      wizardCompletedAt: new Date().toISOString(),
      migratedFrom: 'legacy',
    });
  }

  const enabledState = await readEnabledHarnesses(ctx.dataDir);
  if (!enabledState.explicit) {
    return current;
  }

  const hosts = await inspectAllHosts({
    dataDir: ctx.dataDir,
    homeDir: ctx.homeDir,
    env: ctx.env,
    layout: ctx.layout,
    ...(opts.cliRunner ? { cliRunner: opts.cliRunner } : {}),
  });
  const anyHostMcpConfigured = hosts.some(
    (h) => h.mcpConfigured && h.status !== 'conflict_manual' && h.status !== 'unreadable',
  );
  if (!anyHostMcpConfigured) {
    return current;
  }

  return writeSetupState(ctx.dataDir, {
    wizardCompletedAt: new Date().toISOString(),
    migratedFrom: 'legacy',
  });
}

/**
 * 卸载前清理（供 `lmss uninstall-cleanup` 与测试调用）：
 * 1. 清理 HKCU\...\Run\let-me-see-see 开机自启项（失败记入 warnings 不抛致命错）；
 * 2. 若 purgeIntegration=true，仅移除 lmss 受管主控配置（绝不动手写/冲突项）与已装配套插件；
 * 3. 若 purgeData=true，经绝对路径与目录安全校验后递归删除 dataDir。
 */
export async function uninstallCleanup(
  opts: UninstallCleanupOptions = {},
): Promise<UninstallCleanupResult> {
  const ctx = resolveContext(opts);
  const warnings: string[] = [];

  let loginItemRemoved = false;
  // 显式注入了隔离 env 或处于安装器测试模式下（且未显式提供 regRunner）时，绝不触碰宿主机真实注册表
  const effectiveRegRunner: RegRunner | undefined =
    opts.regRunner ??
    (opts.env !== undefined || ctx.env.LMSS_INSTALLER_TEST === '1'
      ? async () => 0
      : undefined);
  try {
    await setLaunchAtLogin(false, ctx.layout, effectiveRegRunner);
    loginItemRemoved = true;
  } catch (err) {
    warnings.push(`清理开机自启项失败：${(err as Error).message}`);
  }

  let integrationRemoved = false;
  if (opts.purgeIntegration) {
    try {
      const report = await inspectSetup(opts);
      const hosts: Partial<Record<HostId, boolean>> = {};
      for (const h of report.hosts) {
        if (h.canAutoConnect && (h.status === 'connected' || h.status === 'stale')) {
          hosts[h.id] = false;
        }
      }
      const companions: Partial<Record<CompanionId, boolean>> = {};
      for (const c of report.companions) {
        if (c.installed) {
          companions[c.id] = false;
        }
      }
      const plan = planSetup(report, {
        harnesses: 'keep',
        hosts,
        companions,
        ...(report.wizard.manualHosts && Object.keys(hosts).length > 0 ? { manualHosts: false } : {}),
      });
      const applyOpts: SetupOptions = { ...opts };
      delete applyOpts.expectedFingerprint;
      const res = await applySetup(plan, applyOpts);
      warnings.push(...res.warnings);
      integrationRemoved = res.hostResults.every((r) => r.ok);
    } catch (err) {
      warnings.push(`移除主控接入配置失败：${(err as Error).message}`);
    }
  }

  let dataDirRemoved = false;
  if (opts.purgeData) {
    const safeCheck = validatePurgeDataDir(ctx.dataDir, ctx.homeDir, opts.dataDir, ctx.env);
    if (!safeCheck.ok) {
      warnings.push(safeCheck.reason);
    } else {
      try {
        await fs.rm(safeCheck.resolved, { recursive: true, force: true });
        dataDirRemoved = true;
      } catch (err) {
        warnings.push(`删除本地数据目录失败（${safeCheck.resolved}）：${(err as Error).message}`);
      }
    }
  }

  return {
    schema: SETUP_SCHEMA_VERSION,
    loginItemRemoved,
    integrationRemoved,
    dataDirRemoved,
    warnings,
  };
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function validatePurgeDataDir(
  dataDir: string,
  homeDir: string,
  explicitDataDir: string | undefined,
  env: NodeJS.ProcessEnv,
): { ok: true; resolved: string } | { ok: false; reason: string } {
  if (!dataDir || !path.isAbsolute(dataDir)) {
    return { ok: false, reason: `拒绝删除非绝对路径数据目录：${dataDir}` };
  }
  const resolved = path.resolve(dataDir);
  const parsed = path.parse(resolved);
  const base = path.basename(resolved);
  if (!base || resolved === parsed.root) {
    return { ok: false, reason: `拒绝删除盘根路径：${resolved}` };
  }

  const normResolved = normalizeForCompare(resolved);
  const protectedDirs = [homeDir, os.homedir(), env.USERPROFILE, env.LOCALAPPDATA, env.APPDATA].filter(
    (d): d is string => typeof d === 'string' && d.trim() !== '' && path.isAbsolute(d),
  );
  for (const dir of protectedDirs) {
    if (normResolved === normalizeForCompare(dir)) {
      return { ok: false, reason: `拒绝删除受保护的系统/用户目录：${resolved}` };
    }
  }

  const containsAppName = normResolved.includes('let-me-see-see');
  const matchesExplicitTestDir =
    explicitDataDir !== undefined &&
    path.isAbsolute(explicitDataDir) &&
    normResolved === normalizeForCompare(explicitDataDir);
  if (!containsAppName && !matchesExplicitTestDir) {
    return {
      ok: false,
      reason: `数据目录路径未包含 let-me-see-see 且非显式指定路径，出于安全拒绝删除：${resolved}`,
    };
  }

  return { ok: true, resolved };
}

function resolveContext(opts: SetupOptions): {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  dataDir: string;
  layout: InstallLayout;
} {
  // 显式传了 opts.env 时严格用于隔离环境，绝不读宿主机真实注册表
  const env = opts.env ?? (opts.useFreshPath ? readFreshLookupEnv(process.env) : process.env);
  const homeDir = opts.homeDir ?? os.homedir();
  const dataDir = opts.dataDir ?? resolveDataDir(env, process.platform, homeDir);
  const layout = opts.layout ?? resolveInstallLayout(opts.entryJs ?? process.argv[1]);
  return { env, homeDir, dataDir, layout };
}

async function resolveRunningHosts(
  opts: SetupOptions,
  jobGuardExe: string,
  daemonPid: number | undefined,
): Promise<HostId[]> {
  if (opts.processLister) {
    const list = await opts.processLister();
    const set = new Set<HostId>(list);
    return HOST_IDS.filter((id) => set.has(id));
  }
  // 测试显式注入 opts.env 且未提供 processLister 时不枚举宿主机真实进程，保持测试确定性
  if (opts.env !== undefined) {
    return [];
  }
  return listRunningHostProcesses(jobGuardExe, daemonPid ?? process.pid);
}

function stripInternalHostFields(detail: InspectedHostDetail): SetupHostStatus {
  return {
    id: detail.id,
    name: detail.name,
    setupLabel: detail.setupLabel,
    detected: detail.detected,
    cliAvailable: detail.cliAvailable,
    canAutoConnect: detail.canAutoConnect,
    mcpConfigured: detail.mcpConfigured,
    status: detail.status,
    ...(detail.statusDetail ? { statusDetail: detail.statusDetail } : {}),
    method: detail.method,
    configPath: detail.configPath,
    configExists: detail.configExists,
    connectHint: detail.connectHint,
  };
}

function buildReportFingerprint(
  harnesses: readonly SetupHarnessStatus[],
  hosts: readonly InspectedHostDetail[],
  companions: readonly SetupCompanionStatus[],
  wizard: SetupWizardStatus,
): string {
  return computeSetupFingerprint({
    harnesses: harnesses.map((h) => ({
      id: h.id,
      enabled: h.enabled,
      explicit: h.explicitConfig,
      exe: h.detected.found ? h.detected.exe : null,
    })),
    hosts: hosts.map((h) => ({
      id: h.id,
      detected: h.detected,
      cliAvailable: h.cliAvailable,
      status: h.status,
      sha256: h.configSha256,
    })),
    companions: companions.map((c) => ({
      id: c.id,
      hostDetected: c.hostDetected,
      installed: c.installed,
    })),
    manualHosts: wizard.manualHosts,
  });
}

async function readPackageVersion(root: string, override?: string): Promise<string> {
  if (override) return override;
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {
    /* 读不到就回退 0.0.0 */
  }
  return '0.0.0';
}

async function isDaemonHealthy(rt: RuntimeInfo): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${rt.port}/api/health`, {
      headers: { Authorization: `Bearer ${rt.masterToken}` },
      signal: AbortSignal.timeout(2000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function writeEnabledHarnesses(
  harnesses: HarnessId[],
  dataDir: string,
): Promise<'daemon' | 'config-file'> {
  const rt = await readRuntimeInfo(dataDir);
  if (rt && (await isDaemonHealthy(rt))) {
    const res = await fetch(`http://127.0.0.1:${rt.port}/api/config`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${rt.masterToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ enabledHarnesses: harnesses }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => ({}))) as { error?: unknown };
    if (!res.ok) {
      throw new Error(
        typeof json.error === 'string'
          ? json.error
          : `更新运行中 Daemon 配置失败（HTTP ${res.status}）`,
      );
    }
    return 'daemon';
  }
  const store = new ConfigStore(resolveDataFiles(dataDir).config);
  await store.load();
  await store.patch({ enabledHarnesses: harnesses });
  return 'config-file';
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
