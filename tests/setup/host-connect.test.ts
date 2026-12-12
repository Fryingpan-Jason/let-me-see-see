// 三家主控接入执行器、备份轮转、符号链接/目录联接保护、现读注册表 PATH、进程树剔除、端口只读与开机自启单测。
// 全程使用临时目录与假 cliRunner / regQuery / processRunner，绝不触碰宿主机真实配置或注册表。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  applyHostConnect,
  inspectAllHosts,
  type HostConnectContext,
} from '../../src/setup/host-connect.js';
import { stripCodexManagedBlock } from '../../src/setup/mcp-config-edit.js';
import {
  listRunningHostProcesses,
  readFreshLookupEnv,
  runOfficialCli,
  type OfficialCliRunner,
} from '../../src/infra/win-host.js';
import { readConfiguredPort } from '../../src/infra/config-file.js';
import { readSetupState, writeSetupState } from '../../src/infra/setup-state-file.js';
import { setLaunchAtLogin, type InstallLayout } from '../../src/infra/win-process.js';
import { resolveDataFiles } from '../../src/shared/paths.js';
import { REPO_ROOT, makeDataDir } from '../helpers.js';

interface HostTestFixture {
  root: string;
  homeDir: string;
  dataDir: string;
  binDir: string;
  layout: InstallLayout;
  env: NodeJS.ProcessEnv;
}

async function makeHostFixture(
  t: TestContext,
  opts: { exes?: string[]; withGemini?: boolean; withCodexDir?: boolean } = {},
): Promise<HostTestFixture> {
  const root = await makeDataDir(t);
  const homeDir = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const binDir = path.join(root, 'bin');
  await Promise.all([
    fs.mkdir(homeDir, { recursive: true }),
    fs.mkdir(dataDir, { recursive: true }),
    fs.mkdir(binDir, { recursive: true }),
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
    launcherExe: path.join(root, 'lmss.exe'),
    nodeExe: 'C:\\Program Files\\nodejs\\node.exe',
    cliEntryJs: path.join(REPO_ROOT, 'dist', 'cli', 'index.js'),
    daemonEntryJs: path.join(REPO_ROOT, 'dist', 'daemon', 'main.js'),
    mcpEntryJs: path.join(REPO_ROOT, 'dist', 'mcp', 'server.js'),
    jobGuardExe: path.join(REPO_ROOT, 'bin', 'job-guard.exe'),
    trayExe: path.join(REPO_ROOT, 'bin', 'lmss-tray.exe'),
    appRoot: path.join(REPO_ROOT, 'dist', 'mcp-app'),
    agySidecarJs: path.join(root, 'fake-sidecar.js'),
  };
  const env: NodeJS.ProcessEnv = {
    PATH: binDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    LMSS_DATA_DIR: dataDir,
  };
  return { root, homeDir, dataDir, binDir, layout, env };
}

test('Claude 执行器：只走官方 CLI、完成后只读复核、绝不直接写或备份 ~/.claude.json', async (t) => {
  // 1. 无 claude.exe 时 canAutoConnect=false 且拒绝执行
  const fxNoCli = await makeHostFixture(t);
  const claudeJsonNoCli = path.join(fxNoCli.homeDir, '.claude.json');
  await fs.writeFile(claudeJsonNoCli, '{"oauthAccount": "keep"}\n', 'utf8');

  const hostsNoCli = await inspectAllHosts({
    dataDir: fxNoCli.dataDir,
    homeDir: fxNoCli.homeDir,
    env: fxNoCli.env,
    layout: fxNoCli.layout,
  });
  const claudeStatus0 = hostsNoCli.find((h) => h.id === 'claude')!;
  assert.equal(claudeStatus0.detected, true);
  assert.equal(claudeStatus0.cliAvailable, false);
  assert.equal(claudeStatus0.canAutoConnect, false);

  const denied = await applyHostConnect('claude', 'connect', {
    dataDir: fxNoCli.dataDir,
    homeDir: fxNoCli.homeDir,
    env: fxNoCli.env,
    layout: fxNoCli.layout,
  });
  assert.equal(denied.ok, false);
  assert.match(denied.error ?? '', /claude\.exe/);

  // 2. 有 claude.exe 时调用假 cliRunner 模拟官方 CLI 写入 ~/.claude.json，且零备份文件产生
  const fx = await makeHostFixture(t, { exes: ['claude.exe'] });
  const claudeJson = path.join(fx.homeDir, '.claude.json');
  await fs.writeFile(claudeJson, JSON.stringify({ userKey: 'keep' }, null, 2), 'utf8');

  const calls: Array<{ exe: string; args: string[] }> = [];
  const fakeCli: OfficialCliRunner = async (exe, args) => {
    calls.push({ exe, args });
    const raw = JSON.parse(await fs.readFile(claudeJson, 'utf8')) as Record<string, unknown>;
    const servers = (raw.mcpServers as Record<string, unknown> | undefined) ?? {};
    if (args[1] === 'add') {
      servers.lmss = { command: args[6], args: [args[7]] };
      raw.mcpServers = servers;
      await fs.writeFile(claudeJson, JSON.stringify(raw, null, 2), 'utf8');
    } else if (args[1] === 'remove') {
      delete servers.lmss;
      raw.mcpServers = servers;
      await fs.writeFile(claudeJson, JSON.stringify(raw, null, 2), 'utf8');
    }
    return { code: 0, stdout: 'ok', stderr: '' };
  };

  const ctx: HostConnectContext = {
    dataDir: fx.dataDir,
    homeDir: fx.homeDir,
    env: fx.env,
    layout: fx.layout,
    cliRunner: fakeCli,
  };

  const connRes = await applyHostConnect('claude', 'connect', ctx);
  assert.equal(connRes.ok, true);
  assert.equal(connRes.via, 'cli');
  assert.equal(connRes.backupPath, undefined);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]!.args, ['mcp', 'remove', '-s', 'user', 'lmss']);
  assert.deepEqual(calls[1]!.args, [
    'mcp',
    'add',
    '-s',
    'user',
    'lmss',
    '--',
    fx.layout.nodeExe,
    fx.layout.mcpEntryJs,
  ]);

  // 确认没有生成任何 claude 备份目录
  await assert.rejects(
    fs.access(path.join(resolveDataFiles(fx.dataDir).hostBackupsDir, 'claude')),
  );

  // 移除
  const remRes = await applyHostConnect('claude', 'remove', ctx);
  assert.equal(remRes.ok, true);
  const afterHosts = await inspectAllHosts(ctx);
  assert.equal(afterHosts.find((h) => h.id === 'claude')!.status, 'not_connected');

  // conflict_manual 时拒动且不调用 cliRunner
  calls.length = 0;
  await fs.writeFile(
    claudeJson,
    JSON.stringify({ mcpServers: { lmss: { command: 'other.exe', args: ['--x'] } } }),
    'utf8',
  );
  const conflictRes = await applyHostConnect('claude', 'connect', ctx);
  assert.equal(conflictRes.ok, false);
  assert.equal(calls.length, 0);
});

test('Antigravity 执行器：无 ~/.gemini 拒建目录；有 agy.exe 优先走 CLI，CLI 失败或缺失时自动回退保格式 JSON 原子写并备份', async (t) => {
  // 1. 仅有 agy.exe 但无 ~/.gemini 目录：detected=false，绝不凭空建 ~/.gemini
  const fxNoDir = await makeHostFixture(t, { exes: ['agy.exe'], withGemini: false });
  const hostsNoDir = await inspectAllHosts({
    dataDir: fxNoDir.dataDir,
    homeDir: fxNoDir.homeDir,
    env: fxNoDir.env,
    layout: fxNoDir.layout,
  });
  const agy0 = hostsNoDir.find((h) => h.id === 'antigravity')!;
  assert.equal(agy0.detected, false);
  assert.equal(agy0.status, 'not_detected');
  assert.equal(agy0.canAutoConnect, false);

  const refused = await applyHostConnect('antigravity', 'connect', {
    dataDir: fxNoDir.dataDir,
    homeDir: fxNoDir.homeDir,
    env: fxNoDir.env,
    layout: fxNoDir.layout,
  });
  assert.equal(refused.ok, false);
  await assert.rejects(fs.access(path.join(fxNoDir.homeDir, '.gemini')));

  // 2. 有 ~/.gemini 与 agy.exe：假 CLI 写入反斜杠路径，核对仍识别为 connected，且原文件已备份
  const fxCli = await makeHostFixture(t, { exes: ['agy.exe'], withGemini: true });
  const agyJsonPath = path.join(fxCli.homeDir, '.gemini', 'config', 'mcp_config.json');
  await fs.mkdir(path.dirname(agyJsonPath), { recursive: true });
  const initialJson = '\uFEFF{\r\n    "mcpServers": {\r\n        "other": {\r\n            "command": "x"\r\n        }\r\n    }\r\n}\r\n';
  await fs.writeFile(agyJsonPath, initialJson, 'utf8');

  const cliOkRes = await applyHostConnect('antigravity', 'connect', {
    dataDir: fxCli.dataDir,
    homeDir: fxCli.homeDir,
    env: fxCli.env,
    layout: fxCli.layout,
    cliRunner: async (_exe, args) => {
      assert.equal(args[0], 'mcp');
      assert.equal(args[1], 'add');
      // 模拟 agy mcp add 写出带反斜杠的路径
      await fs.writeFile(
        agyJsonPath,
        JSON.stringify({
          mcpServers: {
            other: { command: 'x' },
            lmss: { command: fxCli.layout.nodeExe, args: [fxCli.layout.mcpEntryJs] },
          },
        }),
        'utf8',
      );
      return { code: 0, stdout: 'added', stderr: '' };
    },
  });
  assert.equal(cliOkRes.ok, true);
  assert.equal(cliOkRes.via, 'cli');
  assert.ok(cliOkRes.backupPath);
  assert.equal(await fs.readFile(cliOkRes.backupPath!, 'utf8'), initialJson);

  // 3. agy.exe 返回非 0 时自动回退到保格式 JSON 原子写（保留 BOM + 4 空格 + CRLF）
  await fs.writeFile(agyJsonPath, initialJson, 'utf8');
  const fallbackRes = await applyHostConnect('antigravity', 'connect', {
    dataDir: fxCli.dataDir,
    homeDir: fxCli.homeDir,
    env: fxCli.env,
    layout: fxCli.layout,
    cliRunner: async () => ({ code: 1, stdout: '', stderr: 'unknown subcommand mcp' }),
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.via, 'file');
  const writtenText = await fs.readFile(agyJsonPath, 'utf8');
  assert.ok(writtenText.startsWith('\uFEFF{\r\n    "mcpServers":'));
  assert.doesNotMatch(writtenText, /\\\\/, 'Antigravity 回退写 JSON 路径统一使用正斜杠');
});

test('Codex 执行器：备份轮转最多保留 10 份、目录联接/符号链接不破坏、段外字节零改动', async (t) => {
  const fx = await makeHostFixture(t, { withCodexDir: false });
  // 用 Windows 无需提权的目录联接（junction）模拟用户 dotfiles 链接的 ~/.codex（若支持文件 symlink 也一并验证）
  const dotfilesCodexDir = path.join(fx.root, 'dotfiles-codex');
  await fs.mkdir(dotfilesCodexDir, { recursive: true });
  const realTomlPath = path.join(dotfilesCodexDir, 'config.toml');
  const baseContent = '# 用户手写配置\r\nmodel = "gpt-5.4"\r\n\r\n[notice]\r\nhide = true\r\n';
  await fs.writeFile(realTomlPath, baseContent, 'utf8');

  const linkedCodexDir = path.join(fx.homeDir, '.codex');
  await fs.symlink(dotfilesCodexDir, linkedCodexDir, 'junction');

  // 若当前环境开启了开发者模式，再额外测试单文件软链接不退化为普通文件
  const linkedTomlPath = path.join(linkedCodexDir, 'config.toml');
  let isFileSymlink = false;
  const externalSingleFile = path.join(fx.root, 'real-single-config.toml');
  try {
    await fs.writeFile(externalSingleFile, baseContent, 'utf8');
    await fs.rm(realTomlPath);
    await fs.symlink(externalSingleFile, realTomlPath, 'file');
    isFileSymlink = true;
  } catch {
    // 未开开发者模式：恢复 realTomlPath，继续测试 junction 场景
    await fs.writeFile(realTomlPath, baseContent, 'utf8');
  }

  // 连续执行 12 次不同路径的 connect / update，验证备份只保留最新 10 份
  for (let i = 1; i <= 12; i++) {
    const iterLayout: InstallLayout = {
      ...fx.layout,
      mcpEntryJs: `D:\\lmss-v${i}\\dist\\mcp\\server.js`,
    };
    const res = await applyHostConnect('codex', i === 1 ? 'connect' : 'update', {
      dataDir: fx.dataDir,
      homeDir: fx.homeDir,
      env: fx.env,
      layout: iterLayout,
    });
    assert.equal(res.ok, true, `第 ${i} 次写入失败: ${res.error}`);
    assert.ok(res.backupPath);
  }

  const codexBackupDir = path.join(resolveDataFiles(fx.dataDir).hostBackupsDir, 'codex');
  const backups = (await fs.readdir(codexBackupDir)).sort();
  assert.equal(backups.length, 10, '每个主控最多保留最近 10 份备份');
  for (const name of backups) {
    assert.match(name, /^\d{8}T\d{9}Z-config\.toml$/);
  }

  if (isFileSymlink) {
    const st = await fs.lstat(realTomlPath);
    assert.equal(st.isSymbolicLink(), true, '原子写盘必须通过 realpath 保持原文件符号链接不被破坏');
  }

  // 最后执行 remove：目标文件内容必须与最初 baseContent 逐字节一致
  const lastLayout: InstallLayout = {
    ...fx.layout,
    mcpEntryJs: 'D:\\lmss-v12\\dist\\mcp\\server.js',
  };
  const remRes = await applyHostConnect('codex', 'remove', {
    dataDir: fx.dataDir,
    homeDir: fx.homeDir,
    env: fx.env,
    layout: lastLayout,
  });
  assert.equal(remRes.ok, true);
  const finalBytes = await fs.readFile(linkedTomlPath);
  assert.equal(Buffer.compare(finalBytes, Buffer.from(baseContent, 'utf8')), 0);
  assert.equal(stripCodexManagedBlock(finalBytes.toString('utf8')), baseContent);
});

test('win-host & infra 辅助：readFreshLookupEnv / runOfficialCli / listRunningHostProcesses / readConfiguredPort / setupState / setLaunchAtLogin', async (t) => {
  // 1. readFreshLookupEnv：展开 %VAR% 并去重合并注册表 PATH，绝不修改入参对象
  const baseEnv: NodeJS.ProcessEnv = {
    SystemRoot: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\demo',
    Path: 'C:\\Existing\\Bin;C:\\Users\\demo\\.local\\bin\\',
  };
  const fresh = readFreshLookupEnv(baseEnv, (args) => {
    const key = args[1] ?? '';
    if (key.startsWith('HKLM')) {
      return '    Path    REG_EXPAND_SZ    %SystemRoot%\\System32;C:\\Program Files\\nodejs\r\n';
    }
    return '    Path    REG_EXPAND_SZ    %USERPROFILE%\\.local\\bin;D:\\Scoop\\shims\r\n';
  });
  assert.equal(baseEnv.Path, 'C:\\Existing\\Bin;C:\\Users\\demo\\.local\\bin\\');
  assert.equal(
    fresh.PATH,
    [
      'C:\\Windows\\System32',
      'C:\\Program Files\\nodejs',
      'C:\\Users\\demo\\.local\\bin',
      'D:\\Scoop\\shims',
      'C:\\Existing\\Bin',
    ].join(';'),
  );

  // reg.exe 失败时静默回退
  const fallbackEnv = readFreshLookupEnv(baseEnv, () => {
    throw new Error('reg failed');
  });
  assert.equal(fallbackEnv.PATH, baseEnv.Path);

  // 2. runOfficialCli：剥离 LMSS_CHILD / AGENTHUB_CHILD + 超时强杀
  const childRes = await runOfficialCli(
    process.execPath,
    [
      '-e',
      'process.stdout.write(JSON.stringify({ lmss: process.env.LMSS_CHILD ?? null, ag: process.env.AGENTHUB_CHILD ?? null, keep: process.env.KEEP_ME ?? null }))',
    ],
    {
      env: { ...process.env, LMSS_CHILD: '1', AGENTHUB_CHILD: '1', KEEP_ME: 'yes' },
    },
  );
  assert.equal(childRes.code, 0);
  assert.deepEqual(JSON.parse(childRes.stdout), { lmss: null, ag: null, keep: 'yes' });

  const timeoutRes = await runOfficialCli(
    process.execPath,
    ['-e', 'setTimeout(() => {}, 10000)'],
    { timeoutMs: 120 },
  );
  assert.equal(timeoutRes.code, 124);
  assert.match(timeoutRes.stderr, /超时/);

  // 3. listRunningHostProcesses：递归剔除 daemonPid 整棵子代理进程树（含 PID 0 自环防御），保留用户独立打开的主控
  const sampleProcessTable = [
    '0\t0\t[System Process]',
    '4\t0\tSystem',
    '500\t4\texplorer.exe',
    '1200\t500\tAntigravity.exe', // 用户自己打开的 Antigravity → 应保留
    '2000\t500\tnode.exe', // Daemon 本体 (pid=2000)
    '2100\t2000\tjob-guard.exe', // Daemon 子进程
    '2105\t2100\tclaude.exe', // 自家托管的 claude 子代理 → 必须剔除！
    '2200\t2000\tcodex.exe', // 自家托管的 codex 子代理 → 必须剔除！
    '3300\t500\tCodex.exe', // 用户自己打开的 Codex → 应保留
  ].join('\r\n');

  const running = await listRunningHostProcesses('fake-guard.exe', 2000, async () => ({
    code: 0,
    stdout: sampleProcessTable,
  }));
  assert.deepEqual(running, ['codex', 'antigravity']);

  // 4. readConfiguredPort：纯只读零写盘
  const dir = await makeDataDir(t);
  assert.equal(await readConfiguredPort(dir, {}), 43900);
  assert.equal(await readConfiguredPort(dir, { LMSS_PORT: '45123' }), 45123);
  await assert.rejects(() => readConfiguredPort(dir, { LMSS_PORT: '80' }), /1024/);
  await assert.rejects(() => readConfiguredPort(dir, { LMSS_PORT: 'abc' }), /1024/);
  await assert.rejects(fs.access(path.join(dir, 'config.json')), 'readConfiguredPort 绝不写盘');

  await fs.writeFile(path.join(dir, 'config.json'), '\uFEFF{"port": 44001}', 'utf8');
  assert.equal(await readConfiguredPort(dir, {}), 44001);
  // 损坏 JSON 回落 43900 不吞掉 ConfigStore 后续的严格报错
  await fs.writeFile(path.join(dir, 'config.json'), '{corrupt', 'utf8');
  assert.equal(await readConfiguredPort(dir, {}), 43900);

  // 5. setup-state-file 读写与损坏容错
  assert.deepEqual(await readSetupState(dir), {
    schema: 1,
    wizardCompletedAt: null,
    manualHosts: false,
  });
  const saved = await writeSetupState(dir, {
    wizardCompletedAt: '2026-12-12T00:00:00.000Z',
    manualHosts: true,
    migratedFrom: 'legacy',
  });
  assert.equal(saved.wizardCompletedAt, '2026-12-12T00:00:00.000Z');
  assert.equal(saved.manualHosts, true);
  assert.equal(saved.migratedFrom, 'legacy');
  assert.deepEqual(await readSetupState(dir), saved);

  // 6. setLaunchAtLogin：存在 launcherExe 时优先写 `"<launcherExe>" --background`，缺失时回落 job-guard
  const launcherExe = path.join(dir, 'lmss.exe');
  const guardExe = path.join(dir, 'job-guard.exe');
  const daemonJs = path.join(dir, 'main.js');
  await fs.writeFile(guardExe, 'MZ', 'utf8');
  await fs.writeFile(daemonJs, '// js', 'utf8');

  const regCalls: string[][] = [];
  await setLaunchAtLogin(
    true,
    { launcherExe, jobGuardExe: guardExe, nodeExe: process.execPath, daemonEntryJs: daemonJs },
    async (args) => {
      regCalls.push(args);
      return 0;
    },
  );
  assert.match(regCalls[0]!.join(' '), /--detach-launch/, 'launcherExe 不存在时回落 job-guard');

  await fs.writeFile(launcherExe, 'MZ', 'utf8');
  regCalls.length = 0;
  await setLaunchAtLogin(
    true,
    { launcherExe, jobGuardExe: guardExe, nodeExe: process.execPath, daemonEntryJs: daemonJs },
    async (args) => {
      regCalls.push(args);
      return 0;
    },
  );
  const cmdArgIdx = regCalls[0]!.indexOf('/d');
  assert.equal(regCalls[0]![cmdArgIdx + 1], `"${launcherExe}" --background`);
});
