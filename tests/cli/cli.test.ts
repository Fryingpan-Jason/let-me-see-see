// CLI：--version / --help、子代理模式拦截，以及真实 lmss start → 幂等 start → stop 的端到端
// （经 job-guard --detach-launch 独立拉起 dist/daemon/main.js；数据目录与端口都是临时的）。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CLI_VERSION, runCli, type CliIo } from '../../src/cli/index.js';
import type { InstallLayout, RegRunner } from '../../src/infra/win-process.js';
import { CODEX_MANAGED_END, CODEX_MANAGED_START } from '../../src/setup/mcp-config-edit.js';
import type { UninstallCleanupOptions, UninstallCleanupResult } from '../../src/setup/setup-service.js';
import { REPO_ROOT, getFreePort, makeDataDir } from '../helpers.js';

const CLI = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');

function cli(args: string[], extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== 'LMSS_CHILD' && k.toUpperCase() !== 'AGENTHUB_CHILD') env[k] = v;
  Object.assign(env, extraEnv);
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

test('--version / --help 任何时候可用；LMSS_CHILD=1（或过渡期旧 AGENTHUB_CHILD=1）时其余子命令一律拒绝（含 stop）', () => {
  assert.deepEqual(cli(['--version']), { code: 0, out: CLI_VERSION, err: '' });
  assert.match(cli(['--help']).out, /lmss start/);
  for (const sub of ['setup', 'enable', 'disable', 'start', 'stop', 'ui', 'launch', 'attach', 'watch', 'uninstall-cleanup']) {
    const r = cli([sub], { LMSS_CHILD: '1' });
    assert.equal(r.code, 2, sub);
    assert.match(r.err, /禁止使用 lmss 子命令/);
  }
  assert.equal(cli(['start'], { AGENTHUB_CHILD: '1' }).code, 2, '过渡期兼容旧 AGENTHUB_CHILD');
  assert.equal(cli(['--version'], { LMSS_CHILD: '1' }).code, 0);
  assert.equal(cli(['bogus']).code, 2);
});

test('真实端到端：start 独立拉起 Daemon → 重复 start 幂等 → stop 优雅关闭并清 runtime.json', { skip: process.platform !== 'win32' }, async (t: TestContext) => {
  const dataDir = await makeDataDir(t);
  const port = await getFreePort();
  // LMSS_NO_DESKTOP：真实 Daemon，但绝不弹浏览器、绝不放托盘图标
  const env = { LMSS_DATA_DIR: dataDir, LMSS_PORT: String(port), LMSS_NO_DESKTOP: '1' };
  const runtimePath = path.join(dataDir, 'runtime.json');
  t.after(() => {
    // 兜底：测试中途失败也不留 Daemon
    if (fs.existsSync(runtimePath)) {
      const pid = (JSON.parse(fs.readFileSync(runtimePath, 'utf8')) as { pid: number }).pid;
      if (isAlive(pid)) process.kill(pid);
    }
  });

  assert.deepEqual(cli(['stop'], env), { code: 0, out: '「让我看看」未运行。', err: '' });
  assert.equal(cli(['ui'], env).code, 1, '未运行时 ui 报错');

  const started = cli(['start'], env);
  assert.equal(started.code, 0, started.err);
  assert.match(started.out, new RegExp(`「让我看看」已启动（pid \\d+）：http://127\\.0\\.0\\.1:${port}/`));
  const rt = JSON.parse(fs.readFileSync(runtimePath, 'utf8')) as { pid: number; port: number; masterToken: string };
  assert.equal(rt.port, port);
  assert.ok(rt.masterToken.length >= 40);
  assert.ok(isAlive(rt.pid), 'start 命令退出后 Daemon 继续存活');

  const health = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { Authorization: `Bearer ${rt.masterToken}` } });
  assert.equal(health.status, 200);
  assert.equal(((await health.json()) as { pid: number }).pid, rt.pid);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 401);

  const again = cli(['start'], env);
  assert.equal(again.code, 0);
  assert.match(again.out, new RegExp(`已在运行（pid ${rt.pid}）`));

  const stopped = cli(['stop'], env);
  assert.equal(stopped.code, 0, stopped.err);
  assert.equal(stopped.out, '「让我看看」已停止：正常关闭 0 个，强制结束 0 个后台子代理。');
  const deadline = Date.now() + 5000;
  while (isAlive(rt.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.equal(isAlive(rt.pid), false, 'Daemon 进程已退出');
  assert.equal(fs.existsSync(runtimePath), false, 'runtime.json 已清除');
  const log = fs.readFileSync(path.join(dataDir, 'daemon.log'), 'utf8');
  assert.match(log, /let-me-see-see Daemon 已启动/);
  assert.match(log, /let-me-see-see Daemon 已停止/);
  assert.ok(fs.existsSync(path.join(dataDir, 'config.json')), '首次启动写出默认 config.json');
});

function captureCliIo(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (l) => void out.push(l),
      err: (l) => void err.push(l),
      isTTY: false,
    },
  };
}

function makeIsolatedLayout(root: string): InstallLayout {
  return {
    root: REPO_ROOT,
    launcherExe: path.join(root, 'lmss.exe'),
    nodeExe: process.execPath,
    cliEntryJs: path.join(REPO_ROOT, 'dist', 'cli', 'index.js'),
    daemonEntryJs: path.join(REPO_ROOT, 'dist', 'daemon', 'main.js'),
    mcpEntryJs: path.join(REPO_ROOT, 'dist', 'mcp', 'server.js'),
    jobGuardExe: path.join(REPO_ROOT, 'bin', 'job-guard.exe'),
    trayExe: path.join(REPO_ROOT, 'bin', 'lmss-tray.exe'),
    appRoot: path.join(REPO_ROOT, 'dist', 'mcp-app'),
    agySidecarJs: path.join(root, 'fake-sidecar.js'),
  };
}

test('uninstall-cleanup --purge-integration --purge-data --json：移除受管接入与临时 dataDir，保留手写配置且不碰真实注册表', async (t: TestContext) => {
  const root = await makeDataDir(t);
  const homeDir = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const binDir = path.join(root, 'bin');
  const codexDir = path.join(homeDir, '.codex');
  const geminiConfigDir = path.join(homeDir, '.gemini', 'config');
  const agyPluginDir = path.join(geminiConfigDir, 'plugins', 'lmss');

  await Promise.all([
    fsp.mkdir(codexDir, { recursive: true }),
    fsp.mkdir(path.join(agyPluginDir, 'sidecars', 'lmss_panel'), { recursive: true }),
    fsp.mkdir(dataDir, { recursive: true }),
    fsp.mkdir(binDir, { recursive: true }),
  ]);

  const codexTomlPath = path.join(codexDir, 'config.toml');
  const codexToml = [
    'model = "gpt-5"',
    '',
    '[features]',
    'shell_tool = true',
    '',
    CODEX_MANAGED_START,
    '[mcp_servers.lmss]',
    'command = "node"',
    `args = ['${path.join(REPO_ROOT, 'dist', 'mcp', 'server.js')}']`,
    'env_vars = ["LMSS_CHILD"]',
    CODEX_MANAGED_END,
    '',
    '# user trailing comment',
    '',
  ].join('\n');
  await fsp.writeFile(codexTomlPath, codexToml, 'utf8');

  await fsp.writeFile(path.join(agyPluginDir, 'plugin.json'), JSON.stringify({ name: 'lmss' }), 'utf8');
  await fsp.writeFile(
    path.join(agyPluginDir, 'sidecars', 'lmss_panel', 'sidecar.json'),
    JSON.stringify({ command: process.execPath }),
    'utf8',
  );
  const mcpConfigPath = path.join(geminiConfigDir, 'mcp_config.json');
  await fsp.writeFile(
    mcpConfigPath,
    JSON.stringify(
      {
        mcpServers: {
          other: { command: 'other.exe', args: [] },
          lmss: { command: process.execPath, args: [path.join(REPO_ROOT, 'dist', 'mcp', 'server.js')] },
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  await fsp.writeFile(path.join(dataDir, 'config.json'), JSON.stringify({ enabledHarnesses: ['codex'] }), 'utf8');

  const regCalls: string[][] = [];
  const fakeRegRunner: RegRunner = async (args) => {
    regCalls.push(args);
    return 0;
  };
  const env: NodeJS.ProcessEnv = {
    PATH: binDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    LMSS_DATA_DIR: dataDir,
  };
  const isolatedSetupOpts: UninstallCleanupOptions = {
    dataDir,
    homeDir,
    env,
    layout: makeIsolatedLayout(root),
    version: '0.1.0',
    regRunner: fakeRegRunner,
  };

  const { io, out, err } = captureCliIo();
  const code = await runCli(
    ['uninstall-cleanup', '--purge-integration', '--purge-data', '--json'],
    io,
    isolatedSetupOpts,
  );
  assert.equal(code, 0);
  assert.deepEqual(err, []);

  const parsed = JSON.parse(out.join('\n')) as UninstallCleanupResult;
  assert.equal(parsed.schema, 1);
  assert.equal(parsed.loginItemRemoved, true);
  assert.equal(parsed.integrationRemoved, true);
  assert.equal(parsed.dataDirRemoved, true);
  assert.deepEqual(parsed.warnings, []);
  assert.deepEqual(regCalls, [
    ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'let-me-see-see', '/f'],
  ]);

  const codexAfter = await fsp.readFile(codexTomlPath, 'utf8');
  assert.match(codexAfter, /model = "gpt-5"/);
  assert.match(codexAfter, /shell_tool = true/);
  assert.match(codexAfter, /# user trailing comment/);
  assert.ok(!codexAfter.includes(CODEX_MANAGED_START), '受管起始标记已移除');
  assert.ok(!codexAfter.includes(CODEX_MANAGED_END), '受管结束标记已移除');
  assert.ok(!codexAfter.includes('[mcp_servers.lmss]'), '受管 Codex MCP 配置已移除');

  assert.equal(fs.existsSync(agyPluginDir), false, 'agy-panel 插件目录已移除');
  const mcpAfter = JSON.parse(await fsp.readFile(mcpConfigPath, 'utf8')) as {
    mcpServers: Record<string, unknown>;
  };
  assert.ok('other' in mcpAfter.mcpServers, '保留用户其他 MCP 服务');
  assert.ok(!('lmss' in mcpAfter.mcpServers), '移除受管 Antigravity lmss 配置');
  assert.equal(fs.existsSync(dataDir), false, '临时 dataDir 已删除');
});

test('uninstall-cleanup：保留手写 [mcp_servers.lmss] 与未传 --purge-data 时的本地数据', async (t: TestContext) => {
  const root = await makeDataDir(t);
  const homeDir = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const binDir = path.join(root, 'bin');
  const codexDir = path.join(homeDir, '.codex');
  await Promise.all([
    fsp.mkdir(codexDir, { recursive: true }),
    fsp.mkdir(dataDir, { recursive: true }),
    fsp.mkdir(binDir, { recursive: true }),
  ]);

  const manualToml = [
    'model = "o3"',
    '',
    '[mcp_servers.lmss]',
    'command = "node"',
    'args = ["C:\\\\custom\\\\dist\\\\mcp\\\\server.js"]',
    '',
  ].join('\n');
  const codexTomlPath = path.join(codexDir, 'config.toml');
  await fsp.writeFile(codexTomlPath, manualToml, 'utf8');
  await fsp.writeFile(path.join(dataDir, 'config.json'), '{}', 'utf8');

  const regCalls: string[][] = [];
  const isolatedSetupOpts: UninstallCleanupOptions = {
    dataDir,
    homeDir,
    env: {
      PATH: binDir,
      USERPROFILE: homeDir,
      LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
      LMSS_DATA_DIR: dataDir,
    },
    layout: makeIsolatedLayout(root),
    version: '0.1.0',
    regRunner: async (args) => {
      regCalls.push(args);
      return 0;
    },
  };

  const { io, out, err } = captureCliIo();
  const code = await runCli(['uninstall-cleanup', '--purge-integration', '--json'], io, isolatedSetupOpts);
  assert.equal(code, 0);
  assert.deepEqual(err, []);

  const parsed = JSON.parse(out.join('\n')) as UninstallCleanupResult;
  assert.equal(parsed.loginItemRemoved, true);
  assert.equal(parsed.integrationRemoved, true);
  assert.equal(parsed.dataDirRemoved, false);
  assert.deepEqual(parsed.warnings, []);
  assert.equal(regCalls.length, 1);

  assert.equal(await fsp.readFile(codexTomlPath, 'utf8'), manualToml, '手写 [mcp_servers.lmss] 字节不变');
  assert.equal(fs.existsSync(dataDir), true, '未传 --purge-data 时保留数据目录');
});
