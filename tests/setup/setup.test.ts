// 安装与开关全链路测试：inspectSetup / planSetup / applySetup 三步纯数据核心、
// CLI setup / enable / disable（含非 TTY 退出码 2、交互向导、对称提示、无 ~/.gemini 拒绝装插件）、
// Daemon 在线配置单写者（PATCH /api/config + GET /api/models + taskView available）、
// 以及 Daemon 首次启动 detectHarnesses 探测行为。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runCli, type CliIo } from '../../src/cli/index.js';
import {
  SetupConflictError,
  applySetup,
  ensureLegacySetupState,
  inspectSetup,
  planSetup,
  type SetupOptions,
} from '../../src/setup/setup-service.js';
import { startDaemon } from '../../src/daemon/main.js';
import { readEnabledHarnesses } from '../../src/infra/config-file.js';
import { readFreshLookupEnv } from '../../src/infra/win-host.js';
import type { InstallLayout } from '../../src/infra/win-process.js';
import { REPO_ROOT, getFreePort, makeDataDir } from '../helpers.js';
import { startTestServer } from '../server-harness.js';

interface FakeEnvFixture {
  root: string;
  homeDir: string;
  dataDir: string;
  binDir: string;
  layout: InstallLayout;
  env: NodeJS.ProcessEnv;
  setupOpts: SetupOptions;
}

async function makeFixture(
  t: TestContext,
  opts: { exes?: Array<'claude.exe' | 'agy.exe'>; withGemini?: boolean; withCodexDir?: boolean } = {},
): Promise<FakeEnvFixture> {
  const root = await makeDataDir(t);
  const homeDir = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const binDir = path.join(root, 'bin');
  const appRoot = path.join(REPO_ROOT, 'dist', 'mcp-app');
  const sidecarJs = path.join(root, 'fake-sidecar.js');
  await Promise.all([
    fs.mkdir(homeDir, { recursive: true }),
    fs.mkdir(dataDir, { recursive: true }),
    fs.mkdir(binDir, { recursive: true }),
    fs.writeFile(sidecarJs, '// fake sidecar\n', 'utf8'),
  ]);
  for (const exe of opts.exes ?? []) {
    await fs.writeFile(path.join(binDir, exe), 'MZ', 'utf8');
  }
  if (opts.withGemini) {
    await fs.mkdir(path.join(homeDir, '.gemini'), { recursive: true });
  }
  if (opts.withCodexDir) {
    await fs.mkdir(path.join(homeDir, '.codex'), { recursive: true });
  }
  const layout: InstallLayout = {
    root: REPO_ROOT,
    launcherExe: path.join(REPO_ROOT, 'lmss.exe'),
    nodeExe: process.execPath,
    cliEntryJs: path.join(REPO_ROOT, 'dist', 'cli', 'index.js'),
    daemonEntryJs: path.join(REPO_ROOT, 'dist', 'daemon', 'main.js'),
    mcpEntryJs: path.join(REPO_ROOT, 'dist', 'mcp', 'server.js'),
    jobGuardExe: path.join(REPO_ROOT, 'bin', 'job-guard.exe'),
    trayExe: path.join(REPO_ROOT, 'bin', 'lmss-tray.exe'),
    appRoot,
    agySidecarJs: sidecarJs,
  };
  const env: NodeJS.ProcessEnv = {
    PATH: binDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    LMSS_DATA_DIR: dataDir,
  };
  return {
    root,
    homeDir,
    dataDir,
    binDir,
    layout,
    env,
    setupOpts: { dataDir, homeDir, env, layout, version: '0.1.0' },
  };
}

function captureIo(extra: Partial<CliIo> = {}): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (l) => void out.push(l),
      err: (l) => void err.push(l),
      isTTY: false,
      ...extra,
    },
  };
}

test('inspectSetup：注册表 PATH 不可读时，刷新副本仍能向子代理和主控报告两个桌面端 CLI', { skip: process.platform !== 'win32' }, async (t) => {
  const fx = await makeFixture(t);
  const claude = path.join(fx.homeDir, 'Claude', 'claude-code', '2.1.0', 'claude.exe');
  const codex = path.join(fx.root, 'app', 'resources', 'codex.exe');
  for (const exe of [claude, codex]) {
    await fs.mkdir(path.dirname(exe), { recursive: true });
    await fs.writeFile(exe, '');
  }
  const env = readFreshLookupEnv({ ...fx.env, APPDATA: fx.homeDir }, (args) => {
    if (args[3] === 'Path') throw new Error('拒绝访问');
    if (args[3] === 'PackageRootFolder') return '    PackageRootFolder    REG_SZ    ' + fx.root;
    return args[1] + '\\OpenAI.Codex_1.0.0.0_x64__test';
  });
  const report = await inspectSetup({ ...fx.setupOpts, env });
  for (const [id, exe] of Object.entries({ claude, codex })) {
    assert.deepEqual(report.harnesses.find((h) => h.id === id)?.detected, { found: true, exe });
    assert.equal(report.hosts.find((h) => h.id === id)?.cliAvailable, true);
  }
});

test('inspectSetup：纯只读探测 Harness、三家主控 MCP 配置与配套插件，绝不回显用户配置正文', async (t) => {
  const fx = await makeFixture(t, { exes: ['claude.exe', 'agy.exe'], withGemini: true, withCodexDir: true });
  const secretToken = 'SECRET_API_KEY_NEVER_ECHO';
  await fs.writeFile(
    path.join(fx.homeDir, '.claude.json'),
    JSON.stringify({ secret: secretToken, mcpServers: { lmss: { command: 'node' } } }),
    'utf8',
  );
  await fs.writeFile(
    path.join(fx.homeDir, '.codex', 'config.toml'),
    `# [mcp_servers.lmss]\napi_key = "${secretToken}"\n[mcp_servers."lmss"]\ncommand = "node"\n`,
    'utf8',
  );
  await fs.mkdir(path.join(fx.homeDir, '.gemini', 'config'), { recursive: true });
  await fs.writeFile(
    path.join(fx.homeDir, '.gemini', 'config', 'mcp_config.json'),
    JSON.stringify({ mcpServers: { other: { command: 'x' } }, note: secretToken }),
    'utf8',
  );

  const report = await inspectSetup(fx.setupOpts);
  assert.equal(report.schema, 1);
  assert.equal(report.lmss.version, '0.1.0');
  assert.equal(report.lmss.daemon.running, false);
  assert.ok(!JSON.stringify(report).includes(secretToken), '绝不回显用户配置文件正文');

  const byH = new Map(report.harnesses.map((h) => [h.id, h]));
  assert.equal(byH.get('claude')!.detected.found, true);
  assert.equal(byH.get('codex')!.detected.found, false);
  assert.equal(byH.get('agy')!.detected.found, true);
  assert.equal(byH.get('claude')!.explicitConfig, false);

  const byHost = new Map(report.hosts.map((h) => [h.id, h]));
  assert.equal(byHost.get('claude')!.detected, true);
  assert.equal(byHost.get('claude')!.mcpConfigured, true);
  assert.equal(byHost.get('claude')!.connectHint.kind, 'command');
  assert.ok(byHost.get('claude')!.connectHint.text.includes(fx.layout.mcpEntryJs));

  assert.equal(byHost.get('codex')!.detected, true);
  assert.equal(byHost.get('codex')!.mcpConfigured, true);
  assert.equal(byHost.get('codex')!.connectHint.kind, 'snippet');
  assert.match(byHost.get('codex')!.connectHint.text, /\[mcp_servers\.lmss\]/);
  assert.match(byHost.get('codex')!.connectHint.text, /env_vars = \["LMSS_CHILD"\]/);

  assert.equal(byHost.get('antigravity')!.detected, true);
  assert.equal(byHost.get('antigravity')!.mcpConfigured, false);
  assert.equal(byHost.get('antigravity')!.connectHint.kind, 'snippet');
  assert.doesNotMatch(byHost.get('antigravity')!.connectHint.text, /\\/, 'Antigravity JSON 片段路径统一用正斜杠');

  assert.equal(report.companions.length, 1);
  assert.equal(report.companions[0]!.id, 'agy-panel');
  assert.equal(report.companions[0]!.hostDetected, true);
  assert.equal(report.companions[0]!.installed, false);

  // 只读确认：dataDir 内未生成 config.json
  await assert.rejects(fs.access(path.join(fx.dataDir, 'config.json')));
});

test('inspectSetup：注释掉的 Codex [mcp_servers.lmss] 不误判为已配置', async (t) => {
  const fx = await makeFixture(t, { withCodexDir: true });
  await fs.writeFile(
    path.join(fx.homeDir, '.codex', 'config.toml'),
    '# [mcp_servers.lmss]\n[mcp_servers.lmss_other]\ncommand = "x"\n',
    'utf8',
  );
  const report = await inspectSetup(fx.setupOpts);
  const codex = report.hosts.find((h) => h.id === 'codex')!;
  assert.equal(codex.detected, true);
  assert.equal(codex.mcpConfigured, false);
});

test('planSetup & applySetup：默认按探测结果推荐、强行启用未探测 Harness 给 warning、重复执行幂等', async (t) => {
  const fx = await makeFixture(t, { exes: ['claude.exe'], withGemini: true });
  const r1 = await inspectSetup(fx.setupOpts);
  const plan1 = planSetup(r1);
  assert.equal(plan1.schema, 1);
  assert.deepEqual(plan1.targetHarnesses, ['claude']);
  assert.deepEqual(plan1.targetCompanions, { 'agy-panel': true });
  assert.deepEqual(
    plan1.actions.map((a) => a.kind),
    ['set-enabled-harnesses', 'install-companion'],
  );
  assert.deepEqual(plan1.warnings, []);

  const res1 = await applySetup(plan1, fx.setupOpts);
  assert.equal(res1.schema, 1);
  assert.equal(res1.applied.length, 2);
  assert.equal(res1.applied[0]!.via, 'config-file');
  assert.equal(res1.report.companions[0]!.installed, true);
  assert.deepEqual(await readEnabledHarnesses(fx.dataDir), { enabled: ['claude'], explicit: true });

  // 幂等：再次计划应无动作
  const plan2 = planSetup(res1.report);
  assert.deepEqual(plan2.actions, []);

  // 强行启用未探测到的 codex：允许启用但带 warning
  const planWarn = planSetup(res1.report, { harnesses: ['claude', 'codex'], companions: { 'agy-panel': true } });
  assert.equal(planWarn.warnings.length, 1);
  assert.match(planWarn.warnings[0]!, /Codex.*未探测到/);
  await applySetup(planWarn, fx.setupOpts);
  assert.deepEqual(await readEnabledHarnesses(fx.dataDir), { enabled: ['claude', 'codex'], explicit: true });
});

test('planSetup：无 ~/.gemini 时拒绝开启 agy-panel，绝不在家目录凭空创建 .gemini', async (t) => {
  const fx = await makeFixture(t, { exes: ['claude.exe'], withGemini: false });
  const report = await inspectSetup(fx.setupOpts);
  assert.equal(report.companions[0]!.hostDetected, false);
  assert.throws(
    () => planSetup(report, { harnesses: ['claude'], companions: { 'agy-panel': true } }),
    /未检测到 Antigravity/,
  );

  // CLI enable agy-panel 返回退出码 1 且不创建 .gemini
  const c = captureIo();
  const code = await runCli(['enable', 'agy-panel'], c.io, fx.setupOpts);
  assert.equal(code, 1);
  assert.match(c.err.join('\n'), /未检测到 Antigravity/);
  await assert.rejects(fs.access(path.join(fx.homeDir, '.gemini')));
});

test('CLI setup：--check / --dry-run / --yes / --json / 非 TTY 退出码 2 / 交互向导', async (t) => {
  const fx = await makeFixture(t, { exes: ['claude.exe', 'agy.exe'], withGemini: true });

  // 1. 非 TTY 且无参数：退出码 2，不写盘，给出 lmss setup --yes 建议
  const nonTty = captureIo({ isTTY: false });
  assert.equal(await runCli(['setup'], nonTty.io, fx.setupOpts), 2);
  assert.match(nonTty.err.join('\n'), /lmss setup --yes/);
  await assert.rejects(fs.access(path.join(fx.dataDir, 'config.json')));

  // 2. --check --json：退出码 0，纯只读
  const check = captureIo();
  assert.equal(await runCli(['setup', '--check', '--json'], check.io, fx.setupOpts), 0);
  const checkJson = JSON.parse(check.out.join('\n'));
  assert.equal(checkJson.schema, 1);
  assert.equal(checkJson.harnesses.length, 3);
  await assert.rejects(fs.access(path.join(fx.dataDir, 'config.json')));

  // 3. --dry-run --json：退出码 0，只返回计划不写盘
  const dry = captureIo();
  assert.equal(await runCli(['setup', '--dry-run', '--json'], dry.io, fx.setupOpts), 0);
  const dryJson = JSON.parse(dry.out.join('\n'));
  assert.equal(dryJson.schema, 1);
  assert.deepEqual(dryJson.targetHarnesses, ['claude', 'agy']);
  await assert.rejects(fs.access(path.join(fx.dataDir, 'config.json')));

  // 4. --yes --json：写入配置并安装 agy-panel
  const yes = captureIo();
  assert.equal(await runCli(['setup', '--yes', '--json'], yes.io, fx.setupOpts), 0);
  const yesJson = JSON.parse(yes.out.join('\n'));
  assert.equal(yesJson.schema, 1);
  assert.equal(yesJson.report.companions[0].installed, true);
  assert.deepEqual(await readEnabledHarnesses(fx.dataDir), { enabled: ['claude', 'agy'], explicit: true });

  // 5. 交互 TTY 向导：输入编号切换后确认执行（把 1=claude 和 4=agy-panel 关掉）
  const answers = ['1,4', '', 'y'];
  const tty = captureIo({
    isTTY: true,
    ask: async () => answers.shift() ?? '',
  });
  assert.equal(await runCli(['setup'], tty.io, fx.setupOpts), 0);
  assert.deepEqual(await readEnabledHarnesses(fx.dataDir), { enabled: ['agy'], explicit: true });
  const after = await inspectSetup(fx.setupOpts);
  assert.equal(after.companions[0]!.installed, false);
});

test('CLI enable / disable：子代理与 agy-panel 零隐藏副作用且给出对称提示', async (t) => {
  const fx = await makeFixture(t, { exes: ['claude.exe', 'agy.exe'], withGemini: true });

  // 先只启用 claude
  const init = captureIo();
  assert.equal(await runCli(['setup', '--harnesses', 'claude', '--companion', 'agy-panel=off'], init.io, fx.setupOpts), 0);
  assert.deepEqual(await readEnabledHarnesses(fx.dataDir), { enabled: ['claude'], explicit: true });

  // enable agy：只开子代理，不暗装插件，但提示 lmss enable agy-panel
  const enAgy = captureIo();
  assert.equal(await runCli(['enable', 'agy'], enAgy.io, fx.setupOpts), 0);
  assert.deepEqual(await readEnabledHarnesses(fx.dataDir), { enabled: ['claude', 'agy'], explicit: true });
  assert.equal((await inspectSetup(fx.setupOpts)).companions[0]!.installed, false, 'enable agy 不得暗装 agy-panel');
  assert.match(enAgy.out.join('\n'), /lmss enable agy-panel/);

  // enable agy-panel：单独装侧栏插件
  const enPanel = captureIo();
  assert.equal(await runCli(['enable', 'agy-panel'], enPanel.io, fx.setupOpts), 0);
  assert.equal((await inspectSetup(fx.setupOpts)).companions[0]!.installed, true);

  // disable agy：只关子代理，不暗卸插件，但提示 lmss disable agy-panel
  const disAgy = captureIo();
  assert.equal(await runCli(['disable', 'agy'], disAgy.io, fx.setupOpts), 0);
  assert.deepEqual(await readEnabledHarnesses(fx.dataDir), { enabled: ['claude'], explicit: true });
  assert.equal((await inspectSetup(fx.setupOpts)).companions[0]!.installed, true, 'disable agy 不得暗卸 agy-panel');
  assert.match(disAgy.out.join('\n'), /lmss disable agy-panel/);

  // disable agy-panel：单独卸载插件（重复卸载幂等）
  const disPanel = captureIo();
  assert.equal(await runCli(['disable', 'agy-panel'], disPanel.io, fx.setupOpts), 0);
  assert.equal((await inspectSetup(fx.setupOpts)).companions[0]!.installed, false);
  const disAgain = captureIo();
  assert.equal(await runCli(['disable', 'agy-panel'], disAgain.io, fx.setupOpts), 0);

  // 未知目标退出码 2
  const bad = captureIo();
  assert.equal(await runCli(['enable', 'dsh'], bad.io, fx.setupOpts), 2);
});

test('配置单写者：Daemon 在线时 applySetup 经 PATCH /api/config 生效，GET /api/models 与 taskView 立即同步', async (t) => {
  const s = await startTestServer(t);
  const { taskId } = await s.working();
  const fx = await makeFixture(t, { exes: ['claude.exe'], withGemini: false });
  const opts: SetupOptions = { ...fx.setupOpts, dataDir: s.dataDir };

  // 在线时将启用列表改为仅 codex（停用 claude）
  const report = await inspectSetup(opts);
  assert.equal(report.lmss.daemon.running, true);
  assert.equal(report.lmss.daemon.port, s.port);

  const plan = planSetup(report, { harnesses: ['codex'], companions: { 'agy-panel': false } });
  const res = await applySetup(plan, opts);
  assert.equal(res.applied[0]!.via, 'daemon', '在线 Daemon 必须走 PATCH /api/config 单写者');

  // Bearer 可读 GET /api/config，且 GET /api/models 立刻返回新 enabled_harnesses
  const cfgRes = await s.req('GET', '/api/config');
  assert.equal(cfgRes.status, 200);
  assert.deepEqual(cfgRes.body.enabledHarnesses, ['codex']);

  const modelsRes = await s.req('GET', '/api/models');
  assert.equal(modelsRes.status, 200);
  assert.deepEqual(modelsRes.body.enabled_harnesses, ['codex']);

  // 已停用 Harness 的历史任务视图带 available: false 与原因；重新 spawn 被停用的 claude 返回 409
  const tasksRes = await s.req('GET', `/api/tasks?task_id=${taskId}`);
  assert.equal(tasksRes.status, 200);
  assert.equal(tasksRes.body.tasks[0].available, false);
  assert.match(tasksRes.body.tasks[0].unavailable_reason, /接入与子代理/);

  const spawnBlocked = await s.req('POST', '/api/tasks', { body: { harness: 'claude', cwd: 'D:\\work', prompt: 'x' } });
  assert.equal(spawnBlocked.status, 409);
  assert.match(spawnBlocked.body.error, /接入与子代理/);
  assert.match(spawnBlocked.body.error, /lmss enable claude/);
});

test('Daemon 首次启动 detectHarnesses：未显式配置时自动探测落盘，已有显式配置时不覆盖', async (t) => {
  const dataDir = await makeDataDir(t);
  const port = await getFreePort();
  // 预写一份只含 port 的旧风格 config.json（不含 enabledHarnesses 字段）
  await fs.writeFile(path.join(dataDir, 'config.json'), JSON.stringify({ port }, null, 2), 'utf8');

  let calls = 0;
  const d1 = await startDaemon({
    dataDir,
    appRoot: path.join(REPO_ROOT, 'dist', 'mcp-app'),
    desktop: null,
    refreshModels: false,
    exit: () => undefined,
    detectHarnesses: () => {
      calls += 1;
      return ['claude', 'codex'];
    },
  });
  try {
    assert.equal(calls, 1);
    assert.deepEqual(await readEnabledHarnesses(dataDir), { enabled: ['claude', 'codex'], explicit: true });
  } finally {
    await d1.stop();
  }

  // 二次启动：config.json 已有显式 enabledHarnesses，不应再触发探测或覆盖用户选择
  const d2 = await startDaemon({
    dataDir,
    appRoot: path.join(REPO_ROOT, 'dist', 'mcp-app'),
    desktop: null,
    refreshModels: false,
    exit: () => undefined,
    detectHarnesses: () => {
      calls += 1;
      return ['agy'];
    },
  });
  try {
    assert.equal(calls, 1, '已有显式配置时不再重复探测');
    assert.deepEqual(await readEnabledHarnesses(dataDir), { enabled: ['claude', 'codex'], explicit: true });
  } finally {
    await d2.stop();
  }
});

test('图形向导扩展：主控接入 plan/touches/blockers、指纹并发 409、运行中主控重开提示、单项失败容错与完成态落盘', async (t) => {
  const fx = await makeFixture(t, { exes: ['claude.exe'], withGemini: true, withCodexDir: true });
  let configuredByWriter: string[] | null = null;

  const opts: SetupOptions = {
    ...fx.setupOpts,
    processLister: async () => ['codex', 'antigravity'],
    configWriter: async (harnesses) => {
      configuredByWriter = [...harnesses];
      await fs.writeFile(
        path.join(fx.dataDir, 'config.json'),
        JSON.stringify({ enabledHarnesses: harnesses }, null, 2),
        'utf8',
      );
      return 'daemon';
    },
    cliRunner: async (_exe, args) => {
      if (args[1] === 'add') {
        await fs.writeFile(
          path.join(fx.homeDir, '.claude.json'),
          JSON.stringify({ mcpServers: { lmss: { command: args[6], args: [args[7]] } } }),
          'utf8',
        );
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const report = await inspectSetup(opts);
  assert.equal(report.wizard.completed, false);
  assert.ok(report.fingerprint.length >= 16);
  assert.deepEqual(report.runningHosts, ['codex', 'antigravity']);

  // 1. 阻塞校验：未选帮手 & 未选主控（且未开 manualHosts）
  const blockedPlan = planSetup(report, {
    harnesses: [],
    hosts: { claude: false, codex: false, antigravity: false },
    companions: { 'agy-panel': false },
    manualHosts: false,
    markCompleted: true,
  });
  assert.equal(blockedPlan.blockers.length, 2);
  assert.match(blockedPlan.blockers[0]!, /至少勾选 1 个干活帮手/);
  assert.match(blockedPlan.blockers[1]!, /至少勾选 1 个聊天软件/);
  await assert.rejects(() => applySetup(blockedPlan, opts), /至少勾选 1 个干活帮手/);

  // 2. 开启 manualHosts 后无需自动接入任何主控即可无阻塞通过
  const manualPlan = planSetup(report, {
    harnesses: ['claude'],
    hosts: {},
    companions: { 'agy-panel': false },
    manualHosts: true,
    markCompleted: true,
  });
  assert.deepEqual(manualPlan.blockers, []);
  assert.deepEqual(manualPlan.hostActions, []);

  // 3. 正式接入 claude + codex + antigravity（连同 agy-panel），检阅 touches、restartRequired 与 wizard.completed
  const fullPlan = planSetup(report, {
    harnesses: ['claude'],
    hosts: { claude: true, codex: true, antigravity: true },
    companions: { 'agy-panel': true },
    manualHosts: false,
    markCompleted: true,
  });
  assert.deepEqual(fullPlan.blockers, []);
  assert.equal(fullPlan.touches.length, 5); // 3 hosts + enabledHarnesses + agy-panel

  // 指纹不一致必须抛 SetupConflictError (FINGERPRINT_MISMATCH)
  await assert.rejects(
    () => applySetup(fullPlan, { ...opts, expectedFingerprint: 'stale-fingerprint' }),
    (err: unknown) =>
      err instanceof SetupConflictError && err.code === 'FINGERPRINT_MISMATCH',
  );

  const applied = await applySetup(fullPlan, {
    ...opts,
    expectedFingerprint: report.fingerprint,
  });
  assert.deepEqual(configuredByWriter, ['claude']);
  assert.equal(applied.hostResults.length, 3);
  assert.ok(applied.hostResults.every((r) => r.ok));
  assert.deepEqual(applied.restartRequired, [
    { host: 'codex', label: 'Codex' },
    { host: 'antigravity', label: 'Antigravity' },
  ]);
  assert.equal(applied.report.wizard.completed, true);
  assert.ok(applied.report.wizard.completedAt);

  // 4. 单项主控失败不中断其余主控应用
  const failClaudeOpts: SetupOptions = {
    ...opts,
    cliRunner: async () => ({ code: 1, stdout: '', stderr: 'claude cli failed' }),
  };
  const rAfter = await inspectSetup(failClaudeOpts);
  // 弄旧 codex 触发 update，同时移除 claude（假 CLI 报错）
  await fs.writeFile(
    path.join(fx.homeDir, '.codex', 'config.toml'),
    '# >>> lmss managed\n[mcp_servers.lmss]\ncommand = "node"\nargs = ["D:/old/dist/mcp/server.js"]\n# <<< lmss managed\n',
    'utf8',
  );
  const rMixed = await inspectSetup(failClaudeOpts);
  const mixedPlan = planSetup(rMixed, {
    harnesses: 'keep',
    hosts: { claude: false, codex: true },
    companions: { 'agy-panel': true },
  });
  const mixedRes = await applySetup(mixedPlan, failClaudeOpts);
  const claudeRes = mixedRes.hostResults.find((h) => h.host === 'claude')!;
  const codexRes = mixedRes.hostResults.find((h) => h.host === 'codex')!;
  assert.equal(claudeRes.ok, false);
  assert.match(claudeRes.error ?? '', /claude cli failed/);
  assert.equal(codexRes.ok, true);
  assert.equal(
    mixedRes.report.hosts.find((h) => h.id === 'codex')!.status,
    'connected',
    'claude 单项失败不得中断 codex 更新',
  );
  void rAfter;
});

test('ensureLegacySetupState：全新用户保持未完成，有任务或已显式配置且接入主控的老用户自动迁移为 legacy 完成态', async (t) => {
  const fx = await makeFixture(t, { exes: ['claude.exe'], withCodexDir: true });

  // 全新空白环境：不回填完成态
  const s0 = await ensureLegacySetupState({ ...fx.setupOpts, hasTasks: false });
  assert.equal(s0.wizardCompletedAt, null);

  // 显式写过 config.json + Codex 有手写 [mcp_servers.lmss] → 识别为老用户自动回填
  await fs.writeFile(
    path.join(fx.dataDir, 'config.json'),
    JSON.stringify({ enabledHarnesses: ['claude'] }),
    'utf8',
  );
  await fs.writeFile(
    path.join(fx.homeDir, '.codex', 'config.toml'),
    '[mcp_servers.lmss]\ncommand = "node"\n',
    'utf8',
  );
  const s1 = await ensureLegacySetupState({ ...fx.setupOpts, hasTasks: false });
  assert.ok(s1.wizardCompletedAt !== null);
  assert.equal(s1.migratedFrom, 'legacy');

  // 再次调用幂等保留原时间戳
  const s2 = await ensureLegacySetupState({ ...fx.setupOpts, hasTasks: true });
  assert.equal(s2.wizardCompletedAt, s1.wizardCompletedAt);

  // 另一全新目录但 hasTasks=true → 直接回填 legacy
  const fxTasks = await makeFixture(t);
  const sTasks = await ensureLegacySetupState({ ...fxTasks.setupOpts, hasTasks: true });
  assert.ok(sTasks.wizardCompletedAt !== null);
  assert.equal(sTasks.migratedFrom, 'legacy');
});
