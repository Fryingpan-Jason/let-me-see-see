// 自动更新端到端闭环测试（100% 本地回环 127.0.0.1、零外网请求）：
// 覆盖 startDaemon 真实接线、面板 /api/panel/call、首屏 GET / 内联 lmss-boot、活跃任务保护、
// SHA-256 + MZ 校验热升级重启、跨版本 whats_new 弹窗与安装包缓存回收，以及 MCP Apps 隐藏工具全链路。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startDaemon } from '../../src/daemon/main.js';
import { readRuntimeInfo } from '../../src/infra/runtime-file.js';
import { readUpdateState } from '../../src/infra/update-state-file.js';
import type { InstallLayout } from '../../src/infra/win-process.js';
import { resolveDataFiles } from '../../src/shared/paths.js';
import { DEFAULT_CONFIG } from '../../src/shared/types.js';
import { FakeAdapter } from '../fakes.js';
import { REPO_ROOT, getFreePort, makeDataDir, makeTempDir } from '../helpers.js';

const MCP_ENTRY = path.join(REPO_ROOT, 'dist', 'mcp', 'server.js');
const APP_ROOT = path.join(REPO_ROOT, 'dist', 'mcp-app');
const AGY_CAPS = {
  'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
  'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global'] },
};

function makeFakeInstalledLayout(rootDir: string): InstallLayout {
  return {
    root: rootDir,
    launcherExe: path.join(rootDir, 'lmss.exe'),
    nodeExe: process.execPath,
    cliEntryJs: path.join(rootDir, 'dist', 'cli', 'index.js'),
    daemonEntryJs: path.join(rootDir, 'dist', 'daemon', 'main.js'),
    mcpEntryJs: path.join(rootDir, 'dist', 'mcp', 'server.js'),
    jobGuardExe: path.join(rootDir, 'bin', 'job-guard.exe'),
    trayExe: path.join(rootDir, 'bin', 'lmss-tray.exe'),
    appRoot: APP_ROOT,
    agySidecarJs: path.join(rootDir, 'dist', 'sidecar', 'agy-sidecar.js'),
  };
}

function makeFakeInstallerExe(payloadTag: string): { buf: Buffer; sha256: string } {
  const mzHeader = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
  const body = Buffer.from(`lmss-e2e-installer:${payloadTag}:`.repeat(256), 'utf8');
  const buf = Buffer.concat([mzHeader, body]);
  const sha256 = createHash('sha256').update(buf).digest('hex').toLowerCase();
  return { buf, sha256 };
}

async function startMockGitHubServer(
  t: TestContext,
  opts: {
    version: string;
    notes: string;
    publishedAt: string;
    assetName: string;
    installerBuf: Buffer;
    installerSha256: string;
  },
): Promise<{ baseUrl: string; getReleaseHits: () => number; getDownloadHits: () => number }> {
  let releaseHits = 0;
  let downloadHits = 0;
  let baseUrl = '';

  const server = http.createServer((req, res) => {
    if (req.url === '/repos/Fryingpan-Jason/let-me-see-see/releases/latest') {
      releaseHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          tag_name: `v${opts.version}`,
          draft: false,
          prerelease: false,
          body: opts.notes,
          published_at: opts.publishedAt,
          html_url: `${baseUrl}/releases/tag/v${opts.version}`,
          assets: [
            {
              name: opts.assetName,
              browser_download_url: `${baseUrl}/download/${opts.assetName}`,
              size: opts.installerBuf.byteLength,
              digest: `sha256:${opts.installerSha256}`,
            },
          ],
        }),
      );
      return;
    }
    if (req.url === `/download/${opts.assetName}`) {
      downloadHits += 1;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(opts.installerBuf.byteLength),
      });
      res.end(opts.installerBuf);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    getReleaseHits: () => releaseHits,
    getDownloadHits: () => downloadHits,
  };
}

async function panelCall(port: number, name: string, args: Record<string, unknown> = {}) {
  const origin = `http://127.0.0.1:${port}`;
  const res = await fetch(`${origin}/api/panel/call`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name, args }),
  });
  return {
    status: res.status,
    body: (await res.json()) as any,
  };
}

async function connectMcpUiClient(t: TestContext, dataDir: string): Promise<Client> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k.toUpperCase() !== 'LMSS_CHILD' && k.toUpperCase() !== 'AGENTHUB_CHILD') {
      env[k] = v;
    }
  }
  env.LMSS_DATA_DIR = dataDir;
  env.LMSS_AGY_PLUGINS_DIR = path.join(dataDir, 'no-agy-plugins');
  const client = new Client(
    { name: 'antigravity-client', version: '0.0.0' },
    { capabilities: { extensions: AGY_CAPS } },
  );
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_ENTRY], env, stderr: 'pipe' }));
  t.after(() => client.close());
  return client;
}

test('Daemon 自动更新端到端闭环：检查更新 → 活跃任务拦截 → force 热升级拉起 → 0.2.0 重启首屏与快照带 whats_new → 关闭清理缓存', async (t) => {
  const dataDir = await makeDataDir(t);
  const homeDir = await makeTempDir(t, 'upd-home-');
  const installDir = await makeTempDir(t, 'upd-installed-');
  // 模拟单文件安装器部署目录（含 .lmss-installed-files.txt，无 .git）
  await fs.writeFile(path.join(installDir, '.lmss-installed-files.txt'), 'lmss.exe\nbin\\job-guard.exe\n', 'utf8');
  const layout = makeFakeInstalledLayout(installDir);

  const assetName = 'lmss-setup-0.2.0-win-x64.exe';
  const releaseNotes = '### v0.2.0 更新内容\n- 每日静默检查更新\n- 一键无感热升级与更新说明弹窗';
  const publishedAt = '2026-12-12T15:00:00Z';
  const { buf: installerBuf, sha256: installerSha256 } = makeFakeInstallerExe('0.2.0-stable');

  const gh = await startMockGitHubServer(t, {
    version: '0.2.0',
    notes: releaseNotes,
    publishedAt,
    assetName,
    installerBuf,
    installerSha256,
  });

  const port1 = await getFreePort();
  await fs.writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({ ...DEFAULT_CONFIG, port: port1, enabledHarnesses: ['claude'] }, null, 2) + '\n',
    'utf8',
  );

  const launchedInstallers: Array<{ exe: string; dir: string; diskSha256: string; hasMz: boolean }> = [];
  const adapter = new FakeAdapter();

  let activeDaemon: Awaited<ReturnType<typeof startDaemon>> | null = await startDaemon({
    dataDir,
    appRoot: APP_ROOT,
    desktop: null,
    refreshModels: false,
    setupOpts: { dataDir, homeDir, env: { PATH: '' }, processLister: async () => [] },
    getAdapter: () => adapter,
    updates: {
      layout,
      repo: 'Fryingpan-Jason/let-me-see-see',
      currentVersion: '0.1.0',
      apiBaseUrl: gh.baseUrl,
      allowLoopbackHttp: true,
      launchInstaller: async (exe, dir) => {
        const raw = await fs.readFile(exe);
        const diskSha256 = createHash('sha256').update(raw).digest('hex').toLowerCase();
        const hasMz = raw.byteLength >= 2 && raw[0] === 0x4d && raw[1] === 0x5a;
        launchedInstallers.push({ exe, dir, diskSha256, hasMz });
      },
    },
    exit: () => undefined,
  });

  t.after(async () => {
    if (activeDaemon) {
      await activeDaemon.stop();
      activeDaemon = null;
    }
  });

  // 默认非桌面测试模式绝不自动启动后台更新定时器（0 外联请求）
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(gh.getReleaseHits(), 0, 'startDaemon 在测试模式下不得自动请求 GitHub');

  const initialSnap = await panelCall(port1, 'app_snapshot');
  assert.equal(initialSnap.status, 200);
  assert.equal(initialSnap.body.update.current_version, '0.1.0');
  assert.equal(initialSnap.body.update.install_supported, true);
  assert.equal(initialSnap.body.update.available, null);
  assert.equal(initialSnap.body.update.whats_new, null);

  // 1) 面板 POST /api/panel/call 调 app_check_update → 验证 app_snapshot 的 update.available.version === '0.2.0'
  const checked = await panelCall(port1, 'app_check_update');
  assert.equal(checked.status, 200);
  assert.equal(checked.body.available?.version, '0.2.0');
  assert.equal(gh.getReleaseHits(), 1);

  const snapAfterCheck = await panelCall(port1, 'app_snapshot');
  assert.equal(snapAfterCheck.status, 200);
  assert.equal(snapAfterCheck.body.update.available?.version, '0.2.0');
  assert.equal(snapAfterCheck.body.update.available?.notes, releaseNotes);

  // 2) 模拟有 1 个 working 任务时调 app_start_update { force: false } → 返回 confirm_active_tasks 且未触发安装器
  const rt1 = await readRuntimeInfo(dataDir);
  assert.ok(rt1);
  const spawnRes = await fetch(`http://127.0.0.1:${port1}/api/tasks`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${rt1.masterToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      harness: 'claude',
      cwd: installDir,
      prompt: '请帮我检查代码',
      name: 'active-worker',
    }),
  });
  assert.equal(spawnRes.status, 200);
  const spawned = (await spawnRes.json()) as { task_id: string };
  adapter.last.cb.onSessionReady(adapter.last.generation, 'sess-upd-1');

  // 确认任务已进入 working 状态
  const snapWithTask = await panelCall(port1, 'app_snapshot');
  assert.equal(snapWithTask.body.tasks.length, 1);
  assert.equal(snapWithTask.body.tasks[0].task_id, spawned.task_id);
  assert.equal(snapWithTask.body.tasks[0].state, 'working');

  const confirmStart = await panelCall(port1, 'app_start_update', { force: false });
  assert.equal(confirmStart.status, 200);
  assert.deepEqual(confirmStart.body, { status: 'confirm_active_tasks', active_tasks: 1 });
  assert.equal(launchedInstallers.length, 0, '未确认 force 前绝不拉起安装器');
  assert.equal(gh.getDownloadHits(), 0, '未确认 force 前绝不下载安装包');

  // 3) 调 app_start_update { force: true } → 返回 restarting，且 launchInstaller 收到通过 SHA-256 与 MZ 核验的 .exe
  const forceStart = await panelCall(port1, 'app_start_update', { force: true });
  assert.equal(forceStart.status, 200);
  assert.deepEqual(forceStart.body, { status: 'restarting', target_version: '0.2.0' });
  assert.equal(gh.getDownloadHits(), 1);
  assert.equal(launchedInstallers.length, 1);

  const updatesDir = resolveDataFiles(dataDir).updatesDir;
  const expectedExePath = path.join(updatesDir, assetName);
  assert.deepEqual(launchedInstallers[0], {
    exe: expectedExePath,
    dir: installDir,
    diskSha256: installerSha256,
    hasMz: true,
  });
  assert.equal(fsSync.existsSync(expectedExePath), true);

  // 4) 停掉旧 Daemon，以 currentVersion: '0.2.0' 在同一 dataDir 启动新 Daemon → 首屏 GET / 与 app_snapshot 均带 whats_new
  await activeDaemon.stop();
  activeDaemon = null;

  const port2 = await getFreePort();
  const cfgRaw = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')) as Record<string, unknown>;
  await fs.writeFile(path.join(dataDir, 'config.json'), JSON.stringify({ ...cfgRaw, port: port2 }, null, 2) + '\n', 'utf8');

  activeDaemon = await startDaemon({
    dataDir,
    appRoot: APP_ROOT,
    desktop: null,
    refreshModels: false,
    setupOpts: { dataDir, homeDir, env: { PATH: '' }, processLister: async () => [] },
    getAdapter: () => adapter,
    updates: {
      layout,
      repo: 'Fryingpan-Jason/let-me-see-see',
      currentVersion: '0.2.0',
      apiBaseUrl: gh.baseUrl,
      allowLoopbackHttp: true,
    },
    exit: () => undefined,
  });

  const expectedWhatsNew = {
    from_version: '0.1.0',
    to_version: '0.2.0',
    notes: releaseNotes,
    published_at: publishedAt,
  };

  // 首屏 GET / 内联 lmss-boot 校验
  const homeRes = await fetch(`http://127.0.0.1:${port2}/`);
  assert.equal(homeRes.status, 200);
  const homeHtml = await homeRes.text();
  const bootMatch = /<script type="application\/json" id="lmss-boot">([\s\S]*?)<\/script>/.exec(homeHtml);
  assert.ok(bootMatch, 'GET / 必须内联 lmss-boot 首屏快照');
  const bootSnap = JSON.parse(bootMatch[1]!) as any;
  assert.equal(bootSnap.update.current_version, '0.2.0');
  assert.equal(bootSnap.update.available, null);
  assert.deepEqual(bootSnap.update.whats_new, expectedWhatsNew);

  // app_snapshot 与 GET /api/update/status 校验
  const newSnap = await panelCall(port2, 'app_snapshot');
  assert.equal(newSnap.status, 200);
  assert.equal(newSnap.body.update.current_version, '0.2.0');
  assert.equal(newSnap.body.update.available, null);
  assert.deepEqual(newSnap.body.update.whats_new, expectedWhatsNew);
  assert.equal(newSnap.body.tasks.length, 1, '升级后原有任务登记与记忆完整保留');

  const statusRes = await fetch(`http://127.0.0.1:${port2}/api/update/status`);
  assert.equal(statusRes.status, 200);
  assert.deepEqual(((await statusRes.json()) as any).whats_new, expectedWhatsNew);

  // 5) 调 app_dismiss_whats_new → 验证 whats_new 变 null 且 updates/ 目录下的安装包缓存已被清空
  await fs.mkdir(updatesDir, { recursive: true });
  await fs.writeFile(path.join(updatesDir, 'residual-installer.exe'), installerBuf);

  const dismissed = await panelCall(port2, 'app_dismiss_whats_new');
  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.body.whats_new, null);

  const snapAfterDismiss = await panelCall(port2, 'app_snapshot');
  assert.equal(snapAfterDismiss.body.update.whats_new, null);
  assert.equal((await readUpdateState(dataDir)).pendingWhatsNew, null);

  const remainingCache = await fs.readdir(updatesDir).catch(() => [] as string[]);
  assert.deepEqual(remainingCache, [], '关闭更新说明后 updates/ 目录安装包缓存必须清空');
});

test('MCP Apps 更新工具接入与 updates: null 禁用态 409 保护', async (t) => {
  const dataDir = await makeDataDir(t);
  const homeDir = await makeTempDir(t, 'mcp-upd-home-');
  const installDir = await makeTempDir(t, 'mcp-upd-installed-');
  await fs.writeFile(path.join(installDir, '.lmss-installed-files.txt'), 'lmss.exe\n', 'utf8');
  const layout = makeFakeInstalledLayout(installDir);

  const assetName = 'lmss-setup-0.2.0-win-x64.exe';
  const { buf: installerBuf, sha256: installerSha256 } = makeFakeInstallerExe('mcp-0.2.0');
  const gh = await startMockGitHubServer(t, {
    version: '0.2.0',
    notes: 'MCP Apps 更新测试说明',
    publishedAt: '2026-12-12T16:00:00Z',
    assetName,
    installerBuf,
    installerSha256,
  });

  const port = await getFreePort();
  await fs.writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({ ...DEFAULT_CONFIG, port, enabledHarnesses: ['claude'] }, null, 2) + '\n',
    'utf8',
  );

  const launched: string[] = [];
  const adapter = new FakeAdapter();
  const daemon = await startDaemon({
    dataDir,
    appRoot: APP_ROOT,
    desktop: null,
    refreshModels: false,
    setupOpts: { dataDir, homeDir, env: { PATH: '' }, processLister: async () => [] },
    getAdapter: () => adapter,
    updates: {
      layout,
      repo: 'Fryingpan-Jason/let-me-see-see',
      currentVersion: '0.1.0',
      apiBaseUrl: gh.baseUrl,
      allowLoopbackHttp: true,
      launchInstaller: async (exe) => {
        launched.push(exe);
      },
    },
    exit: () => undefined,
  });
  t.after(() => daemon.stop());

  const client = await connectMcpUiClient(t, dataDir);

  // host_tree 模式下 app_snapshot 携带 update，且 app_set_config 支持切换 autoCheckUpdates
  const hostTreeSnap = (await client.callTool({ name: 'app_snapshot', arguments: {} })).structuredContent as any;
  assert.equal(hostTreeSnap.mode, 'host_tree');
  assert.equal(hostTreeSnap.update.current_version, '0.1.0');
  assert.equal(hostTreeSnap.update.auto_check, true);

  const setCfg = await client.callTool({ name: 'app_set_config', arguments: { autoCheckUpdates: false } });
  assert.notEqual(setCfg.isError, true);
  assert.equal((setCfg.structuredContent as any).autoCheckUpdates, false);

  const checkViaMcp = await client.callTool({ name: 'app_check_update', arguments: {} });
  assert.notEqual(checkViaMcp.isError, true);
  assert.equal((checkViaMcp.structuredContent as any).available?.version, '0.2.0');
  assert.equal((checkViaMcp.structuredContent as any).auto_check, false);

  // conversation 模式下 app_snapshot 同样并行附带 update
  await client.callTool({
    name: 'spawn',
    arguments: {
      harness: 'claude',
      cwd: installDir,
      prompt: 'MCP 对话测试',
      conversation_id: 'conv-mcp-upd',
    },
  });
  adapter.last.cb.onSessionReady(adapter.last.generation, 'sess-mcp-upd');

  const opened = (await client.callTool({ name: 'open_panel', arguments: { conversation_id: 'conv-mcp-upd' } }))
    .structuredContent as { scope_id: string };
  const convSnap = (await client.callTool({ name: 'app_snapshot', arguments: { scope_id: opened.scope_id } }))
    .structuredContent as any;
  assert.equal(convSnap.mode, 'conversation');
  assert.equal(convSnap.update.available?.version, '0.2.0');

  const confirmViaMcp = (await client.callTool({ name: 'app_start_update', arguments: { force: false } }))
    .structuredContent as any;
  assert.deepEqual(confirmViaMcp, { status: 'confirm_active_tasks', active_tasks: 1 });

  const startViaMcp = (await client.callTool({ name: 'app_start_update', arguments: { force: true } }))
    .structuredContent as any;
  assert.deepEqual(startViaMcp, { status: 'restarting', target_version: '0.2.0' });
  assert.equal(launched.length, 1);

  const dismissViaMcp = await client.callTool({ name: 'app_dismiss_whats_new', arguments: {} });
  assert.notEqual(dismissViaMcp.isError, true);

  // 额外验证 updates: null 时 GET /api/update/status 返回 null，且 3 个更新动作均回 409
  const disabledDataDir = await makeDataDir(t);
  const disabledPort = await getFreePort();
  await fs.writeFile(
    path.join(disabledDataDir, 'config.json'),
    JSON.stringify({ ...DEFAULT_CONFIG, port: disabledPort, enabledHarnesses: ['claude'] }, null, 2) + '\n',
    'utf8',
  );
  const disabledDaemon = await startDaemon({
    dataDir: disabledDataDir,
    appRoot: APP_ROOT,
    desktop: null,
    refreshModels: false,
    setupOpts: { dataDir: disabledDataDir, homeDir, env: { PATH: '' }, processLister: async () => [] },
    updates: null,
    exit: () => undefined,
  });
  t.after(() => disabledDaemon.stop());

  const nullStatus = await fetch(`http://127.0.0.1:${disabledPort}/api/update/status`);
  assert.equal(nullStatus.status, 200);
  assert.equal(await nullStatus.json(), null);

  const disabledSnap = await panelCall(disabledPort, 'app_snapshot');
  assert.equal(disabledSnap.body.update, undefined);

  for (const action of ['app_check_update', 'app_start_update', 'app_dismiss_whats_new']) {
    const r = await panelCall(disabledPort, action);
    assert.equal(r.status, 409, action);
    assert.match(String(r.body.error), /当前未启用更新服务/);
  }
});
