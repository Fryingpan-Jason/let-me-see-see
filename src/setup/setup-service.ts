// Layer 5：安装与开关的三步纯数据核心（inspectSetup → planSetup → applySetup），为 CLI 与未来 Web GUI 共用。
// 允许导入：node:fs/promises、node:os、node:path、../shared/types.js、../shared/harnesses.js、../shared/paths.js、
//           ../infra/win-process.js、../infra/runtime-file.js、../infra/config-file.js、../infra/agy-plugin.js、../store/config-store.js。
//
// - inspectSetup 严格只读：不修改任何文件、不回显用户配置文件正文、不启动慢子进程。
// - planSetup 纯函数：算出幂等动作清单与告警；未检测到 Antigravity（~/.gemini）时拒绝安装 agy-panel。
// - applySetup 遵守配置单写者：Daemon 在线时经 PATCH /api/config 写入，离线时经 ConfigStore 写盘。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RuntimeInfo } from '../shared/types.js';
import {
  HARNESS_IDS,
  HARNESSES,
  HOSTS,
  isHarnessId,
  type CompanionId,
  type HarnessId,
  type HostId,
} from '../shared/harnesses.js';
import { resolveDataDir, resolveDataFiles } from '../shared/paths.js';
import { detectHarnessExe, resolveInstallLayout, type InstallLayout } from '../infra/win-process.js';
import { readRuntimeInfo } from '../infra/runtime-file.js';
import { readEnabledHarnesses } from '../infra/config-file.js';
import { agyGeminiDir, agyPluginsDir, agySidecarInstalled, installAgyPlugin, isAgyHostDetected, uninstallAgyPlugin } from '../infra/agy-plugin.js';
import { ConfigStore } from '../store/config-store.js';

export const SETUP_SCHEMA_VERSION = 1 as const;

const CODEX_MCP_LMSS_RE = /^\s*\[\s*mcp_servers\s*\.\s*(?:lmss\b|"lmss"|'lmss')\s*(?:\]|\.)/m;

export interface SetupOptions {
  dataDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  layout?: InstallLayout;
  entryJs?: string;
  version?: string;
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
  detected: boolean;
  mcpConfigured: boolean;
  configPath: string;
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
}

export interface SetupChoices {
  /** 未传时按探测结果推荐；传 'keep' 时保留当前配置不变（供 enable/disable 单项操作）。 */
  harnesses?: readonly HarnessId[] | 'keep';
  /** 未传某项时按 hostDetected 推荐；显式传 boolean 则按指定值执行。 */
  companions?: Partial<Record<CompanionId, boolean>>;
}

export type SetupAction =
  | { kind: 'set-enabled-harnesses'; harnesses: HarnessId[]; previous: HarnessId[]; explicitBefore: boolean }
  | { kind: 'install-companion'; id: CompanionId; dir: string }
  | { kind: 'remove-companion'; id: CompanionId; dir: string };

export interface SetupPlan {
  schema: 1;
  targetHarnesses: HarnessId[];
  targetCompanions: Record<CompanionId, boolean>;
  actions: SetupAction[];
  warnings: string[];
}

export interface SetupActionResult {
  kind: SetupAction['kind'];
  status: 'applied' | 'skipped';
  detail: string;
  via?: 'daemon' | 'config-file';
}

export interface SetupResult {
  schema: 1;
  applied: SetupActionResult[];
  warnings: string[];
  report: SetupReport;
}

/** 步骤 1：纯只读探测本机 Harness、主控 MCP 配置与配套插件状态。 */
export async function inspectSetup(opts: SetupOptions = {}): Promise<SetupReport> {
  const ctx = resolveContext(opts);
  const [version, rt, enabledState] = await Promise.all([
    readPackageVersion(ctx.layout.root, opts.version),
    readRuntimeInfo(ctx.dataDir),
    readEnabledHarnesses(ctx.dataDir),
  ]);
  const running = rt !== null && (await isDaemonHealthy(rt));

  const detectedByHarness = new Map<HarnessId, { found: true; exe: string } | { found: false; error: string }>();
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

  const claudeConfigPath = path.join(ctx.homeDir, '.claude.json');
  const codexDir = path.join(ctx.homeDir, '.codex');
  const codexConfigPath = path.join(codexDir, 'config.toml');
  const geminiDir = agyGeminiDir(ctx.env, ctx.homeDir);
  const agyConfigPath = path.join(geminiDir, 'config', 'mcp_config.json');

  const [
    claudeConfigExists,
    claudeConfigured,
    codexDirExists,
    codexConfigured,
    geminiDirExists,
    agyConfigured,
  ] = await Promise.all([
    pathExists(claudeConfigPath),
    hasJsonMcpLmss(claudeConfigPath),
    pathExists(codexDir),
    hasCodexTomlLmss(codexConfigPath),
    pathExists(geminiDir),
    hasJsonMcpLmss(agyConfigPath),
  ]);

  const hosts: SetupHostStatus[] = [
    {
      id: 'claude',
      name: HOSTS.claude.displayName,
      detected: detectedByHarness.get('claude')!.found || claudeConfigExists,
      mcpConfigured: claudeConfigured,
      configPath: claudeConfigPath,
      connectHint: {
        kind: 'command',
        text: `claude mcp add -s user lmss -- "${ctx.layout.nodeExe}" "${ctx.layout.mcpEntryJs}"`,
      },
    },
    {
      id: 'codex',
      name: HOSTS.codex.displayName,
      detected: detectedByHarness.get('codex')!.found || codexDirExists,
      mcpConfigured: codexConfigured,
      configPath: codexConfigPath,
      connectHint: {
        kind: 'snippet',
        text: buildCodexConnectSnippet(ctx.layout.nodeExe, ctx.layout.mcpEntryJs),
      },
    },
    {
      id: 'antigravity',
      name: HOSTS.antigravity.displayName,
      detected: detectedByHarness.get('agy')!.found || geminiDirExists,
      mcpConfigured: agyConfigured,
      configPath: agyConfigPath,
      connectHint: {
        kind: 'snippet',
        text: buildAgyConnectSnippet(ctx.layout.nodeExe, ctx.layout.mcpEntryJs),
      },
    },
  ];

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

  return {
    schema: SETUP_SCHEMA_VERSION,
    lmss: {
      version,
      dataDir: ctx.dataDir,
      daemon: running && rt ? { running: true, port: rt.port, pid: rt.pid } : { running: false, port: null, pid: null },
    },
    harnesses,
    hosts,
    companions,
  };
}

/** 步骤 2：纯函数，根据探测报告与用户选择计算幂等执行计划与警告。 */
export function planSetup(report: SetupReport, choices?: SetupChoices): SetupPlan {
  const actions: SetupAction[] = [];
  const warnings: string[] = [];

  const currentEnabled = report.harnesses.filter((h) => h.enabled).map((h) => h.id);
  const explicitBefore = report.harnesses.some((h) => h.explicitConfig);
  const keepHarnesses = choices?.harnesses === 'keep';

  let targetHarnesses: HarnessId[];
  if (keepHarnesses) {
    targetHarnesses = [...currentEnabled];
  } else if (choices?.harnesses !== undefined) {
    const chosen = new Set<HarnessId>();
    for (const raw of choices.harnesses) {
      if (!isHarnessId(raw)) throw new Error(`未知子代理：${String(raw)}`);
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
    }
  }

  const targetCompanions = {} as Record<CompanionId, boolean>;
  for (const comp of report.companions) {
    const explicitChoice = choices?.companions?.[comp.id];
    const want = explicitChoice !== undefined ? explicitChoice : comp.hostDetected;
    if (want && !comp.hostDetected) {
      throw new Error(`本机未检测到 Antigravity（缺少 ~/.gemini 目录），已拒绝安装 ${comp.id}`);
    }
    targetCompanions[comp.id] = want;
    if (want && !comp.installed) {
      actions.push({ kind: 'install-companion', id: comp.id, dir: comp.dir });
    } else if (!want && comp.installed) {
      actions.push({ kind: 'remove-companion', id: comp.id, dir: comp.dir });
    }
  }

  return {
    schema: SETUP_SCHEMA_VERSION,
    targetHarnesses,
    targetCompanions,
    actions,
    warnings,
  };
}

/** 步骤 3：执行安装/开关计划；配置遵循 Daemon 单写者规则。 */
export async function applySetup(plan: SetupPlan, opts: SetupOptions = {}): Promise<SetupResult> {
  const ctx = resolveContext(opts);
  const applied: SetupActionResult[] = [];

  for (const action of plan.actions) {
    switch (action.kind) {
      case 'set-enabled-harnesses': {
        const via = await writeEnabledHarnesses(action.harnesses, ctx.dataDir);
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
          throw new Error(`本机未检测到 Antigravity（缺少 ~/.gemini 目录），已拒绝安装 ${action.id}`);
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
        break;
      }
      case 'remove-companion': {
        const removed = await uninstallAgyPlugin(agyPluginsDir(ctx.env, ctx.homeDir));
        applied.push({ kind: action.kind, status: removed ? 'applied' : 'skipped', detail: action.dir });
        break;
      }
    }
  }

  const report = await inspectSetup(opts);
  return {
    schema: SETUP_SCHEMA_VERSION,
    applied,
    warnings: [...plan.warnings],
    report,
  };
}

function resolveContext(opts: SetupOptions): {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  dataDir: string;
  layout: InstallLayout;
} {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  const dataDir = opts.dataDir ?? resolveDataDir(env, process.platform, homeDir);
  const layout = opts.layout ?? resolveInstallLayout(opts.entryJs ?? process.argv[1]);
  return { env, homeDir, dataDir, layout };
}

async function readPackageVersion(root: string, override?: string): Promise<string> {
  if (override) return override;
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {
    /* 读不到就回退 0.0.0 */
  }
  return '0.0.0';
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function hasJsonMcpLmss(filePath: string): Promise<boolean> {
  try {
    const raw = JSON.parse(await fs.readFile(filePath, 'utf8')) as { mcpServers?: unknown };
    return typeof raw?.mcpServers === 'object' && raw.mcpServers !== null && !Array.isArray(raw.mcpServers) && 'lmss' in raw.mcpServers;
  } catch {
    return false;
  }
}

async function hasCodexTomlLmss(filePath: string): Promise<boolean> {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return CODEX_MCP_LMSS_RE.test(text);
  } catch {
    return false;
  }
}

function buildCodexConnectSnippet(nodeExe: string, mcpEntryJs: string): string {
  const escapedNode = nodeExe.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const argLiteral = mcpEntryJs.includes("'")
    ? `"${mcpEntryJs.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : `'${mcpEntryJs}'`;
  return `[mcp_servers.lmss]\ncommand = "${escapedNode}"\nargs = [${argLiteral}]\nenv_vars = ["LMSS_CHILD"]`;
}

function buildAgyConnectSnippet(nodeExe: string, mcpEntryJs: string): string {
  const toSlash = (p: string): string => p.replace(/\\/g, '/');
  return JSON.stringify(
    {
      mcpServers: {
        lmss: {
          command: toSlash(nodeExe),
          args: [toSlash(mcpEntryJs)],
        },
      },
    },
    null,
    2,
  );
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

async function writeEnabledHarnesses(harnesses: HarnessId[], dataDir: string): Promise<'daemon' | 'config-file'> {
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
      throw new Error(typeof json.error === 'string' ? json.error : `更新运行中 Daemon 配置失败（HTTP ${res.status}）`);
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
