// Layer 5：给人在终端敲的 lmss 命令。
// 允许导入：node:child_process、node:readline/promises、ws、../shared/types.js、../shared/harnesses.js、
//           ../shared/paths.js、../shared/protocol-utils.js、../infra/runtime-file.js、../infra/win-process.js、
//           ../setup/setup-service.js、./launch.js（绝不导入 registry-store 或 adapters）。
//
// 第一件事先查 LMSS_CHILD=1（兼容旧 AGENTHUB_CHILD=1）：是子代理就拦下除 --version / --help 外的全部子命令。
// S5：start / stop / ui；S6：attach / watch；安装与开关：setup / enable / disable / uninstall-cleanup。

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import WebSocket from 'ws';
import type { RuntimeInfo } from '../shared/types.js';
import {
  COMPANION_IDS,
  HARNESS_IDS,
  isCompanionId,
  isHarnessId,
  type CompanionId,
  type HarnessId,
} from '../shared/harnesses.js';
import { normalizeTaskId, resolveDataDir, resolveDataFiles } from '../shared/paths.js';
import { buildCleanChildEnv, isChildProcess } from '../shared/protocol-utils.js';
import { readRuntimeInfo } from '../infra/runtime-file.js';
import { openConsoleStdio, openPanelWindow, resolveInstallLayout, spawnDetachedDaemonViaGuard } from '../infra/win-process.js';
import {
  applySetup,
  inspectSetup,
  planSetup,
  uninstallCleanup,
  type SetupAction,
  type SetupChoices,
  type SetupOptions,
  type SetupPlan,
  type SetupReport,
  type SetupResult,
} from '../setup/setup-service.js';
import { runLaunch } from './launch.js';

export const CLI_VERSION = '0.1.1';
const START_WAIT_MS = 15_000;
const STOP_WAIT_MS = 10_000;
const ATTACH_ACCEPT_TIMEOUT_MS = 10_000;
const ATTACH_RECONNECT_MS = 2000;
const WATCH_POLL_SEC = 45;
const WATCH_RECONNECT_GRACE_MS = 30_000;
const WATCH_RECONNECT_STEP_MS = 2000;

const HELP = `让我看看（let-me-see-see / lmss）${CLI_VERSION} — 本机多 Harness 子代理底座

用法：
  lmss setup [--check] [--yes] [--dry-run] [--json]
             [--harnesses claude,codex] [--companion agy-panel=on|off]
                       检测本机环境，按需启用子代理与安装配套插件，并输出主控 MCP 接入命令
  lmss enable <目标...> [--json]
                       启用指定子代理或安装配套插件（幂等，不提问）
  lmss disable <目标...> [--json]
                       停用指定子代理或移除配套插件（幂等，不提问）
  lmss start           在后台静默启动（不弹浏览器，蹲在右下角托盘；已在运行则提示）
  lmss stop            优雅关闭全部后台子代理并停止 Daemon（接手中的原生终端不受影响）
  lmss ui [--setup]    打开「让我看看」面板（--setup 打开接入与子代理向导）
  lmss attach <id>     接手任务：拉起官方原生 CLI（一般由面板 [在终端打开] 自动弹出，无需手敲）
  lmss watch <id> | --owner <token> [--after-seq <n>] [--timeout <秒>]
                       阻塞监听事件，退出时在 stdout 打一行 JSON（新事件 0；游标过期 3；
                       未运行 / 出错 1；超时 124，带 last_seq 便于续等）。供主控挂后台命令等长任务
  lmss --version | --help

目标分组（用于 enable / disable）：
  子代理：   ${HARNESS_IDS.join(' / ')}
  配套插件： ${COMPANION_IDS.join(' / ')}`;

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** 仅测试注入交互终端状态与提问函数；默认读 process.stdin/stdout.isTTY + node:readline/promises。 */
  isTTY?: boolean;
  ask?: (prompt: string) => Promise<string>;
}

const defaultIo: CliIo = {
  out: (l) => process.stdout.write(l + '\n'),
  err: (l) => process.stderr.write(l + '\n'),
};

class CliUsageError extends Error {}

/** 返回进程退出码。 */
export async function runCli(argv: string[], io: CliIo = defaultIo, setupOpts?: SetupOptions): Promise<number> {
  const [cmd] = argv;
  if (cmd === '--version' || cmd === '-v') {
    io.out(CLI_VERSION);
    return 0;
  }
  if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    io.out(HELP);
    return 0;
  }
  if (isChildProcess(process.env)) {
    io.err('当前进程是「让我看看」子代理（LMSS_CHILD=1），禁止使用 lmss 子命令（只允许 --version / --help）。');
    return 2;
  }
  try {
    switch (cmd) {
      case 'setup':
        return await runSetup(argv.slice(1), io, setupOpts);
      case 'enable':
        return await runToggle(true, argv.slice(1), io, setupOpts);
      case 'disable':
        return await runToggle(false, argv.slice(1), io, setupOpts);
      case 'start':
        return await start(io);
      case 'stop':
        return await stop(io);
      case 'ui':
        return await ui(argv.slice(1), io);
      case 'launch':
        return await runLaunch(argv.slice(1), io);
      case 'attach':
        return await attach(argv.slice(1), io);
      case 'watch':
        return await watch(argv.slice(1), io);
      case 'uninstall-cleanup':
        return await runUninstallCleanup(argv.slice(1), io, setupOpts);
      default:
        io.err(`未知命令：${cmd}\n\n${HELP}`);
        return 2;
    }
  } catch (err) {
    if (err instanceof CliUsageError) {
      io.err(err.message);
      return 2;
    }
    io.err(`出错：${(err as Error).message}`);
    return 1;
  }
}

interface ParsedSetupArgs {
  check: boolean;
  yes: boolean;
  dryRun: boolean;
  json: boolean;
  harnesses?: HarnessId[];
  companions?: Partial<Record<CompanionId, boolean>>;
}

function parseSetupArgs(args: string[]): ParsedSetupArgs {
  const parsed: ParsedSetupArgs = { check: false, yes: false, dryRun: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inlineVal = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const nextVal = (): string => {
      if (inlineVal !== undefined) return inlineVal;
      const v = args[++i];
      if (v === undefined) throw new CliUsageError(`${flag} 缺少参数值`);
      return v;
    };

    switch (flag) {
      case '--check':
        parsed.check = true;
        break;
      case '--yes':
      case '-y':
        parsed.yes = true;
        break;
      case '--dry-run':
        parsed.dryRun = true;
        break;
      case '--json':
        parsed.json = true;
        break;
      case '--harnesses': {
        const val = nextVal().trim();
        if (val === '' || val.toLowerCase() === 'none') {
          parsed.harnesses = [];
        } else {
          const items = val
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          const list: HarnessId[] = [];
          for (const item of items) {
            if (!isHarnessId(item)) {
              throw new CliUsageError(`未知子代理：${item}（支持：${HARNESS_IDS.join(', ')}）`);
            }
            if (!list.includes(item)) list.push(item);
          }
          parsed.harnesses = list;
        }
        break;
      }
      case '--companion': {
        const spec = nextVal();
        const sep = spec.indexOf('=');
        if (sep < 0) throw new CliUsageError(`--companion 格式应为 <插件>=on|off：${spec}`);
        const id = spec.slice(0, sep).trim();
        const mode = spec.slice(sep + 1).trim().toLowerCase();
        if (!isCompanionId(id)) {
          throw new CliUsageError(`未知配套插件：${id}（支持：${COMPANION_IDS.join(', ')}）`);
        }
        if (mode !== 'on' && mode !== 'off' && mode !== 'true' && mode !== 'false') {
          throw new CliUsageError(`--companion 取值必须是 on 或 off：${spec}`);
        }
        parsed.companions ??= {};
        parsed.companions[id] = mode === 'on' || mode === 'true';
        break;
      }
      default:
        throw new CliUsageError(`未知参数：${raw}`);
    }
  }
  return parsed;
}

async function runSetup(args: string[], io: CliIo, setupOpts?: SetupOptions): Promise<number> {
  const parsed = parseSetupArgs(args);
  const report = await inspectSetup(setupOpts);

  if (parsed.check) {
    if (parsed.json) io.out(JSON.stringify(report, null, 2));
    else printReport(report, io);
    return 0;
  }

  const hasExplicit =
    parsed.yes || parsed.dryRun || parsed.harnesses !== undefined || parsed.companions !== undefined;
  const tty = io.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (!hasExplicit && !tty) {
    if (parsed.json) {
      io.out(JSON.stringify({ schema: 1, error: 'non_interactive', suggestedCommand: 'lmss setup --yes', report }, null, 2));
    } else {
      printReport(report, io);
      io.out('');
      io.err('当前为非交互终端，未写入任何配置。可运行 lmss setup --yes 按探测结果应用，或用 lmss setup --dry-run 预览计划。');
    }
    return 2;
  }

  if (!hasExplicit && tty) {
    return await runInteractiveSetup(report, io, setupOpts);
  }

  const choices: SetupChoices | undefined =
    parsed.harnesses !== undefined || parsed.companions !== undefined
      ? {
          ...(parsed.harnesses !== undefined ? { harnesses: parsed.harnesses } : {}),
          ...(parsed.companions !== undefined ? { companions: parsed.companions } : {}),
        }
      : undefined;

  const plan = planSetup(report, choices);
  if (parsed.dryRun) {
    if (parsed.json) io.out(JSON.stringify(plan, null, 2));
    else printPlan(plan, io);
    return 0;
  }

  const result = await applySetup(plan, setupOpts);
  if (parsed.json) io.out(JSON.stringify(result, null, 2));
  else printApplyResult(result, io);
  return 0;
}

async function runInteractiveSetup(report: SetupReport, io: CliIo, setupOpts?: SetupOptions): Promise<number> {
  const selectedHarnesses = new Set<HarnessId>(report.harnesses.filter((h) => h.detected.found).map((h) => h.id));
  const selectedCompanions = new Map<CompanionId, boolean>(report.companions.map((c) => [c.id, c.hostDetected]));

  const rl = io.ask ? null : createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (prompt: string): Promise<string> => (io.ask ? io.ask(prompt) : rl!.question(prompt));

  try {
    for (;;) {
      io.out('让我看看（lmss）环境配置向导：');
      report.harnesses.forEach((h, idx) => {
        const mark = selectedHarnesses.has(h.id) ? 'x' : ' ';
        const status = h.detected.found ? '已探测到' : '未探测到';
        io.out(`  [${idx + 1}] [${mark}] 子代理：${h.name} (${h.id}) — ${status}`);
      });
      report.companions.forEach((c, idx) => {
        const num = report.harnesses.length + idx + 1;
        const mark = selectedCompanions.get(c.id) ? 'x' : ' ';
        const status = c.hostDetected ? (c.installed ? '已安装' : '可安装') : '未检测到 ~/.gemini（不可用）';
        io.out(`  [${num}] [${mark}] 配套插件：${c.name} (${c.id}) — ${status}`);
      });

      const answer = (await ask('输入编号切换（如 1 或 1,4），直接回车接受当前勾选，输入 q 取消：')).trim();
      if (answer === '') break;
      if (answer.toLowerCase() === 'q' || answer.toLowerCase() === 'quit') {
        io.out('已取消。');
        return 0;
      }

      const tokens = answer.split(/[\s,]+/).filter(Boolean);
      const total = report.harnesses.length + report.companions.length;
      for (const tok of tokens) {
        const n = Number(tok);
        if (!Number.isInteger(n) || n < 1 || n > total) {
          io.err(`无效编号：${tok}（范围 1–${total}）`);
          continue;
        }
        if (n <= report.harnesses.length) {
          const h = report.harnesses[n - 1]!;
          if (selectedHarnesses.has(h.id)) selectedHarnesses.delete(h.id);
          else selectedHarnesses.add(h.id);
        } else {
          const c = report.companions[n - report.harnesses.length - 1]!;
          const next = !selectedCompanions.get(c.id);
          if (next && !c.hostDetected) {
            io.err(`本机未检测到 Antigravity（缺少 ~/.gemini），无法勾选 ${c.id}。`);
          } else {
            selectedCompanions.set(c.id, next);
          }
        }
      }
    }

    const companionsObj = {} as Record<CompanionId, boolean>;
    for (const [k, v] of selectedCompanions) companionsObj[k] = v;
    const plan = planSetup(report, {
      harnesses: HARNESS_IDS.filter((id) => selectedHarnesses.has(id)),
      companions: companionsObj,
    });

    printPlan(plan, io);
    if (plan.actions.length === 0) {
      printUnconfiguredHostHints(report, io);
      return 0;
    }

    const confirm = (await ask('确认执行以上变更？[Y/n] ')).trim().toLowerCase();
    if (confirm === 'n' || confirm === 'no') {
      io.out('已取消。');
      return 0;
    }

    const result = await applySetup(plan, setupOpts);
    printApplyResult(result, io);
    return 0;
  } finally {
    rl?.close();
  }
}

async function runToggle(enable: boolean, args: string[], io: CliIo, setupOpts?: SetupOptions): Promise<number> {
  const cmdName = enable ? 'enable' : 'disable';
  let json = false;
  const targets: string[] = [];
  for (const a of args) {
    if (a === '--json') json = true;
    else if (a.startsWith('-')) throw new CliUsageError(`未知参数：${a}`);
    else targets.push(a);
  }
  if (targets.length === 0) {
    throw new CliUsageError(
      `用法：lmss ${cmdName} <目标...> [--json]\n  子代理：${HARNESS_IDS.join(' / ')}\n  配套插件：${COMPANION_IDS.join(' / ')}`,
    );
  }

  const harnessTargets: HarnessId[] = [];
  const companionTargets: CompanionId[] = [];
  for (const t of targets) {
    if (isHarnessId(t)) {
      if (!harnessTargets.includes(t)) harnessTargets.push(t);
    } else if (isCompanionId(t)) {
      if (!companionTargets.includes(t)) companionTargets.push(t);
    } else {
      throw new CliUsageError(
        `未知目标：${t}（支持子代理：${HARNESS_IDS.join(' / ')}；配套插件：${COMPANION_IDS.join(' / ')}）`,
      );
    }
  }

  const report = await inspectSetup(setupOpts);
  const currentEnabled = new Set<HarnessId>(report.harnesses.filter((h) => h.enabled).map((h) => h.id));
  const choices: SetupChoices = {};

  if (harnessTargets.length > 0) {
    for (const h of harnessTargets) {
      if (enable) currentEnabled.add(h);
      else currentEnabled.delete(h);
    }
    choices.harnesses = HARNESS_IDS.filter((id) => currentEnabled.has(id));
  } else {
    choices.harnesses = 'keep';
  }

  const companions = {} as Record<CompanionId, boolean>;
  for (const c of report.companions) companions[c.id] = c.installed;
  for (const c of companionTargets) companions[c] = enable;
  choices.companions = companions;

  const plan = planSetup(report, choices);
  const result = await applySetup(plan, setupOpts);

  const hints: string[] = [];
  if (harnessTargets.includes('agy') && !companionTargets.includes('agy-panel')) {
    const agyPanel = result.report.companions.find((c) => c.id === 'agy-panel');
    if (enable && agyPanel?.hostDetected && !agyPanel.installed) {
      hints.push('提示：如需在 Antigravity 侧栏查看面板，请运行 lmss enable agy-panel');
    } else if (!enable && agyPanel?.installed) {
      hints.push('提示：Antigravity 侧栏插件仍保留；如需一并移除请运行 lmss disable agy-panel');
    }
  }

  if (json) {
    io.out(JSON.stringify({ ...result, hints }, null, 2));
  } else {
    if (result.applied.length === 0) {
      io.out('已是目标状态，无需变更。');
    } else {
      for (const item of result.applied) io.out(formatAppliedLine(item));
    }
    for (const w of result.warnings) io.err(`注意：${w}`);
    for (const hint of hints) io.out(hint);
  }
  return 0;
}

function printReport(report: SetupReport, io: CliIo): void {
  const d = report.lmss.daemon;
  io.out(`让我看看（lmss）v${report.lmss.version}`);
  io.out(`  数据目录：${report.lmss.dataDir}`);
  io.out(`  Daemon：  ${d.running ? `运行中（pid ${d.pid}，http://127.0.0.1:${d.port}/）` : '未运行'}`);
  io.out('');
  io.out('子代理（Harnesses）：');
  for (const h of report.harnesses) {
    const state = h.enabled ? '已启用' : '未启用';
    const probe = h.detected.found ? `已找到 ${h.detected.exe}` : `未找到（${h.detected.error}）`;
    io.out(`  - ${h.id.padEnd(7)} ${h.name.padEnd(12)} [${state}]  ${probe}`);
  }
  io.out('');
  io.out('配套插件（Companions）：');
  for (const c of report.companions) {
    const state = c.installed ? '已安装' : c.hostDetected ? '未安装' : '未检测到宿主';
    io.out(`  - ${c.id}  ${c.name}  [${state}]`);
  }
  io.out('');
  io.out('主控 MCP 接入状态（Hosts）：');
  for (const host of report.hosts) {
    const state = host.mcpConfigured ? '已配置' : host.detected ? '未配置' : '未检测到';
    io.out(`  - ${host.id.padEnd(12)} ${host.name.padEnd(12)} [${state}]  ${host.configPath}`);
  }
  printUnconfiguredHostHints(report, io);
}

function printPlan(plan: SetupPlan, io: CliIo): void {
  if (plan.actions.length === 0) {
    io.out('当前配置已是最新，无需变更。');
  } else {
    io.out('计划执行以下变更：');
    for (const a of plan.actions) io.out(`  - ${formatPlanAction(a)}`);
  }
  for (const w of plan.warnings) io.err(`注意：${w}`);
}

function printApplyResult(result: SetupResult, io: CliIo): void {
  if (result.applied.length === 0) {
    io.out('当前配置已是最新，无需变更。');
  } else {
    for (const item of result.applied) io.out(formatAppliedLine(item));
  }
  for (const w of result.warnings) io.err(`注意：${w}`);
  printUnconfiguredHostHints(result.report, io);
}

function printUnconfiguredHostHints(report: SetupReport, io: CliIo): void {
  const todo = report.hosts.filter((h) => h.detected && !h.mcpConfigured);
  if (todo.length === 0) return;
  io.out('');
  io.out('以下主控已检测到但尚未接入 lmss MCP（按官方文档手动配置即可）：');
  for (const host of todo) {
    io.out('');
    io.out(`[${host.name}] ${host.connectHint.kind === 'command' ? '运行命令：' : `写入 ${host.configPath}：`}`);
    io.out(host.connectHint.text);
  }
}

function formatPlanAction(a: SetupAction): string {
  switch (a.kind) {
    case 'set-enabled-harnesses':
      return `设置已启用子代理：[${a.harnesses.join(', ')}]`;
    case 'install-companion':
      return `安装配套插件 ${a.id} → ${a.dir}`;
    case 'remove-companion':
      return `移除配套插件 ${a.id}（${a.dir}）`;
  }
}

function formatAppliedLine(item: SetupResult['applied'][number]): string {
  switch (item.kind) {
    case 'set-enabled-harnesses':
      return `已更新启用子代理：${item.detail}（经 ${item.via === 'daemon' ? '运行中 Daemon' : '本地配置文件'}）`;
    case 'install-companion':
      return `已安装配套插件：${item.detail}（若侧栏未出现，重启 Antigravity 即可）`;
    case 'remove-companion':
      return item.status === 'applied' ? `已移除配套插件：${item.detail}` : `配套插件本来就没装：${item.detail}`;
  }
}

async function start(io: CliIo): Promise<number> {
  const running = await liveRuntime();
  if (running) {
    io.out(`「让我看看」已在运行（pid ${running.pid}）：http://127.0.0.1:${running.port}/`);
    return 0;
  }
  const layout = resolveInstallLayout(process.argv[1]);
  const { pid, breakawaySucceeded } = await spawnDetachedDaemonViaGuard(layout.jobGuardExe, layout.nodeExe, layout.daemonEntryJs);
  const deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline) {
    const rt = await liveRuntime();
    if (rt && rt.pid === pid) {
      io.out(`「让我看看」已启动（pid ${pid}）：http://127.0.0.1:${rt.port}/`);
      io.out('已在后台静默运行；需要看面板时双击右下角托盘图标，或运行 lmss ui。');
      if (!breakawaySucceeded) {
        io.err('注意：未能脱离当前进程的 Job（DETACH_FALLBACK），后台程序可能随启动它的主控 App 一起关闭；建议在自己的终端里执行 lmss start。');
      }
      return 0;
    }
    await sleep(200);
  }
  io.err(`启动超时：${START_WAIT_MS / 1000} 秒内没等到 Daemon 就绪。请查看日志 ${resolveDataFiles(resolveDataDir()).daemonLog}`);
  return 1;
}

async function stop(io: CliIo): Promise<number> {
  const rt = await liveRuntime();
  if (!rt) {
    io.out('「让我看看」未运行。');
    return 0;
  }
  const r = (await api(rt, 'POST', '/api/daemon/stop')) as { graceful_closed: number; force_killed: number; remaining_pids: number[] };
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline && (await isHealthy(rt))) await sleep(200);
  io.out(`「让我看看」已停止：正常关闭 ${r.graceful_closed} 个，强制结束 ${r.force_killed} 个后台子代理。`);
  if (r.remaining_pids.length > 0) {
    io.err(`警告：仍有后台进程未退出：${r.remaining_pids.join(', ')}`);
    return 1;
  }
  return 0;
}

async function ui(args: string[], io: CliIo): Promise<number> {
  let isSetup = false;
  for (const a of args) {
    if (a === '--setup') isSetup = true;
    else throw new CliUsageError(`未知参数：${a}`);
  }
  const rt = await liveRuntime();
  if (!rt) {
    io.err('「让我看看」未运行，请双击打开「让我看看」(lmss.exe)（或执行 lmss start）');
    return 1;
  }
  const url = `http://127.0.0.1:${rt.port}/${isSetup ? '?setup=1' : ''}`;
  const openRes = (await api(rt, 'POST', '/api/panel/open', {
    setup: isSetup,
    open_locally: true,
  }).catch(() => ({}))) as { result?: string };
  if (openRes.result === 'reused') {
    io.out(`已复用已有「让我看看」面板窗口：${url}`);
    return 0;
  }
  const how = openPanelWindow(url);
  io.out(`已${how === 'app' ? '在独立小窗' : '在默认浏览器'}打开「让我看看」面板：${url}`);
  return 0;
}

class AttachRejected extends Error {}

/**
 * lmss attach <id>：attach-spec（409 即退出）→ 连 WS /ws/attach/:id 并【等到 accepted 确认帧】→
 * 在 spec.cwd 下注入 LMSS_CHILD=1 以继承 stdio 启动真实 .exe 原生 CLI → 断连后台自动重连（绝不干扰原生 CLI）→
 * 原生 CLI 退出后关闭长连接并以其退出码安静退出。
 */
async function attach(args: string[], io: CliIo): Promise<number> {
  if (!args[0]) {
    io.err('用法：lmss attach <task_id>');
    return 2;
  }
  const id = normalizeTaskId(args[0]);
  const rt = await liveRuntime();
  if (!rt) {
    io.err('「让我看看」未运行，请先执行 lmss start');
    return 1;
  }
  const specRes = await fetch(`http://127.0.0.1:${rt.port}/api/tasks/${id}/attach-spec`, {
    headers: { Authorization: `Bearer ${rt.masterToken}` },
    signal: AbortSignal.timeout(10_000),
  });
  const spec = (await specRes.json().catch(() => ({}))) as {
    error?: string;
    cwd?: string;
    exe?: string;
    args?: string[];
    env_extra?: Record<string, string>;
  };
  if (!specRes.ok) {
    io.err(`无法接手 #${id}：${spec.error ?? `HTTP ${specRes.status}`}`);
    return 1;
  }
  if (!spec.exe || !/^([a-zA-Z]:[\\/]|\\\\).+\.exe$/i.test(spec.exe) || !spec.cwd || !Array.isArray(spec.args)) {
    io.err('Daemon 下发的接手参数不合法（必须是真实 .exe 绝对路径）');
    return 1;
  }

  let conn: WebSocket;
  try {
    conn = await connectAttach(rt, id);
  } catch (err) {
    io.err(`无法接手 #${id}：${(err as Error).message}`);
    return 1;
  }

  let childExited = false;
  let gaveUp = false;
  let reconnectTimer: NodeJS.Timeout | undefined;
  const scheduleReconnect = (): void => {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(reconnect, ATTACH_RECONNECT_MS);
  };
  const keepConnected = (ws: WebSocket): void => {
    ws.on('close', () => {
      if (!childExited && !gaveUp) scheduleReconnect();
    });
  };
  // Daemon 重启 / 停机：后台安静重连（每次现读 runtime.json，端口与令牌可能已变），绝不往原生 CLI 的终端里打印
  const reconnect = async (): Promise<void> => {
    if (childExited || gaveUp) return;
    try {
      const cur = await readRuntimeInfo();
      if (!cur) throw new Error('not running');
      conn = await connectAttach(cur, id);
      keepConnected(conn);
    } catch (err) {
      if (err instanceof AttachRejected) gaveUp = true; // 重连窗口已过或已被别处接管：不再打扰
      else if (!childExited) scheduleReconnect();
    }
  };
  keepConnected(conn);

  process.on('SIGINT', () => undefined); // Ctrl+C 交给原生 CLI 处理，attach 本身不退出
  const child = spawn(spec.exe, spec.args, {
    cwd: spec.cwd,
    env: buildCleanChildEnv(process.env, spec.env_extra ?? {}),
    stdio: openConsoleStdio(Boolean(process.stdin.isTTY), Boolean(process.stdout.isTTY)),
    windowsHide: false,
  });
  const code = await new Promise<number>((resolve) => {
    child.once('error', (err) => {
      io.err(`启动原生 CLI 失败：${err.message}`);
      resolve(1);
    });
    child.once('exit', (c) => resolve(c ?? 0));
  });
  childExited = true;
  clearTimeout(reconnectTimer); // 原生 CLI 退出后不再等待重连定时器，attach 立刻退出
  conn.close(1000, 'native cli exited');
  return code;
}

/** 连 WS /ws/attach/:id，等到 {"type":"accepted"} 才算成功；被拒（409 / 4409）抛 AttachRejected。 */
function connectAttach(rt: RuntimeInfo, id: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${rt.port}/ws/attach/${id}`, { headers: { Authorization: `Bearer ${rt.masterToken}` } });
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error('等待 Daemon 确认超时')), ATTACH_ACCEPT_TIMEOUT_MS);
    ws.on('unexpected-response', (_req, res) => {
      fail(res.statusCode === 409 ? new AttachRejected('任务当前不在接手中，或已有接手终端连着') : new Error(`HTTP ${res.statusCode}`));
    });
    ws.on('message', (data) => {
      let msg: { type?: string } = {};
      try {
        msg = JSON.parse(String(data)) as { type?: string };
      } catch {
        /* 忽略非 JSON */
      }
      if (msg.type === 'accepted' && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(ws);
      }
    });
    ws.on('close', (code, reason) => fail(code === 4409 ? new AttachRejected(String(reason)) : new Error(`连接被关闭（${code}）`)));
    ws.on('error', (err) => fail(err));
  });
}

/**
 * lmss watch：游标长轮询，收到事件退出 0；游标过期 3；未运行 / 出错 1；超出 --timeout 退出 124（带 last_seq）。
 * 每条退出路径都在 stdout 打一行 JSON（主控在后台命令里跑它，退出即被唤醒读结果）；连上过后 Daemon 短暂失联在宽限期内自动重连。
 */
async function watch(args: string[], io: CliIo): Promise<number> {
  let taskId: string | undefined;
  let owner: string | undefined;
  let afterSeq = 0;
  let timeoutSec: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const next = (): string => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} 缺少参数值`);
      return v;
    };
    if (a === '--owner') owner = next();
    else if (a === '--after-seq') afterSeq = nonNegInt(next(), '--after-seq');
    else if (a === '--timeout') timeoutSec = nonNegInt(next(), '--timeout');
    else if (!a.startsWith('--') && taskId === undefined) taskId = normalizeTaskId(a);
    else throw new Error(`未知参数：${a}`);
  }
  if (!taskId && !owner) {
    io.err('用法：lmss watch <task_id> | --owner <token> [--after-seq <n>] [--timeout <秒>]');
    return 2;
  }
  // 主控常把 watch 挂在后台命令里、退出时被唤醒读 stdout：所以每条退出路径都打一行 JSON（stderr 另给人看的提示）
  const finish = (code: number, json: Record<string, unknown>, hint?: string): number => {
    io.out(JSON.stringify(json));
    if (hint) io.err(hint);
    return code;
  };
  const deadline = timeoutSec === undefined ? Infinity : Date.now() + timeoutSec * 1000;
  let connected = false; // 连上过一次后，Daemon 重启 / 短暂失联在宽限期内重试，不立刻判死
  let downSince: number | undefined;
  for (;;) {
    let r: { status: string; last_seq?: number; events?: unknown[] } | undefined;
    const rt = await liveRuntime();
    if (rt) {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      const q = new URLSearchParams({ after_seq: String(afterSeq), timeout_seconds: String(Math.min(WATCH_POLL_SEC, remaining)) });
      if (taskId) q.set('task_ids', taskId);
      if (owner) q.set('owner_token', owner);
      try {
        r = (await api(rt, 'GET', `/api/events/wait?${q.toString()}`)) as typeof r;
      } catch (err) {
        if (!isTransientFetchError(err)) return finish(1, { status: 'error', message: (err as Error).message }, `出错：${(err as Error).message}`);
      }
    }
    if (!r) {
      downSince ??= Date.now();
      if (!connected || Date.now() - downSince > WATCH_RECONNECT_GRACE_MS || Date.now() >= deadline) {
        return finish(1, { status: 'not_running', last_seq: afterSeq }, '「让我看看」未运行，请先执行 lmss start');
      }
      await sleep(WATCH_RECONNECT_STEP_MS);
      continue;
    }
    connected = true;
    downSince = undefined;
    if (r.status === 'ok') return finish(0, r);
    if (r.status === 'cursor_expired') return finish(3, r);
    afterSeq = r.last_seq ?? afterSeq;
    if (Date.now() >= deadline) return finish(124, { status: 'timeout', last_seq: afterSeq }, '等待超时，没有新事件');
  }
}

/** 连接层失败（Daemon 正在重启、端口暂时不通、单次请求超时）才值得重试；HTTP 4xx/5xx 是明确的拒绝。 */
function isTransientFetchError(err: unknown): boolean {
  const name = (err as Error | undefined)?.name;
  return err instanceof TypeError || name === 'TimeoutError' || name === 'AbortError';
}

function nonNegInt(raw: string, name: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${name} 必须是非负整数：${raw}`);
  return n;
}

async function runUninstallCleanup(
  args: string[],
  io: CliIo,
  setupOpts?: SetupOptions,
): Promise<number> {
  let purgeIntegration = false;
  let purgeData = false;
  let json = false;
  for (const a of args) {
    if (a === '--purge-integration') purgeIntegration = true;
    else if (a === '--purge-data') purgeData = true;
    else if (a === '--json') json = true;
    else throw new CliUsageError(`未知参数：${a}`);
  }

  const runtimeDataDir =
    setupOpts?.dataDir ??
    (setupOpts?.env || setupOpts?.homeDir
      ? resolveDataDir(setupOpts?.env, process.platform, setupOpts?.homeDir)
      : undefined);
  try {
    const rt = await liveRuntime(runtimeDataDir);
    if (rt) {
      await api(rt, 'POST', '/api/daemon/stop');
      const deadline = Date.now() + STOP_WAIT_MS;
      while (Date.now() < deadline && (await isHealthy(rt))) {
        await sleep(200);
      }
    }
  } catch {
    /* 停止后台服务失败不阻断后续卸载清理 */
  }

  const result = await uninstallCleanup({
    ...setupOpts,
    purgeIntegration,
    purgeData,
  });
  if (json) {
    io.out(JSON.stringify(result, null, 2));
  } else {
    io.out(
      `卸载清理完成：开机自启=${result.loginItemRemoved ? '已清理' : '未清理'}，主控接入=${result.integrationRemoved ? '已移除' : '保留'}，本地数据=${result.dataDirRemoved ? '已删除' : '保留'}`,
    );
    for (const w of result.warnings) io.err(`注意：${w}`);
  }
  return 0;
}

/** runtime.json 存在且健康检查通过才算在运行。 */
async function liveRuntime(dataDir?: string): Promise<RuntimeInfo | null> {
  const rt = await readRuntimeInfo(dataDir);
  return rt && (await isHealthy(rt)) ? rt : null;
}

async function isHealthy(rt: RuntimeInfo): Promise<boolean> {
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

async function api(rt: RuntimeInfo, method: 'GET' | 'POST', p: string, body?: unknown): Promise<unknown> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const r = await fetch(`http://127.0.0.1:${rt.port}${p}`, {
    method,
    headers: {
      Authorization: `Bearer ${rt.masterToken}`,
      ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(payload !== undefined ? { body: payload } : {}),
    signal: AbortSignal.timeout(60_000),
  });
  const json = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(typeof json.error === 'string' ? json.error : `HTTP ${r.status}`);
  return json;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

if (/[\\/]cli[\\/]index\.js$/.test(process.argv[1] ?? '')) {
  process.exitCode = await runCli(process.argv.slice(2));
}
