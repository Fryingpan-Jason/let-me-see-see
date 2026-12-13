// Daemon 零写盘先占端口防双开竞态、createPlaceholderHttpServer → attachHttpServer 切换、
// /api/setup/* 路由（鉴权、入参白名单、单飞锁、指纹 409、blockers 400、内存单写者）、
// SetupSummaryCache 60s 懒刷新与 PanelWindows 唤醒向导联动。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import WebSocket from 'ws';
import {
  attachHttpServer,
  createPlaceholderHttpServer,
  createSetupSummaryCache,
} from '../../src/daemon/http-server.js';
import { startDaemon } from '../../src/daemon/main.js';
import { LocalAuthGuard } from '../../src/infra/security.js';
import { readSetupState, writeSetupState } from '../../src/infra/setup-state-file.js';
import { TaskManager } from '../../src/core/task-manager.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { EventStore } from '../../src/store/event-store.js';
import { RegistryStore } from '../../src/store/registry-store.js';
import { FakeAdapter } from '../fakes.js';
import { REPO_ROOT, getFreePort, makeDataDir, makeTempDir } from '../helpers.js';
import { startTestServer } from '../server-harness.js';

test('createPlaceholderHttpServer → attachHttpServer：未就绪期间 HTTP 回 503 starting、WS 升级 503 销毁；挂载后无缝恢复正常', async (t) => {
  const port = await getFreePort();
  const raw = createPlaceholderHttpServer();
  await new Promise<void>((r) => raw.listen(port, '127.0.0.1', () => r()));

  // 1. 占位期间：任意 HTTP 请求回 503 {"error":"starting","starting":true}
  const preRes = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(preRes.status, 503);
  assert.deepEqual(await preRes.json(), { error: 'starting', starting: true });

  // 2. 占位期间：WS 升级被 503 拒绝并销毁连接
  await assert.rejects(
    new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/ui`);
      ws.on('open', () => resolve());
      ws.on('unexpected-response', (_req, res) => {
        ws.terminate();
        reject(new Error(`HTTP ${res.statusCode}`));
      });
      ws.on('error', reject);
    }),
    /HTTP 503|socket hang up|ECONNRESET/i,
  );

  // 3. attachHttpServer 挂载正式路由
  const dataDir = await makeDataDir(t);
  const config = new ConfigStore(path.join(dataDir, 'config.json'));
  await config.load();
  const registry = new RegistryStore(path.join(dataDir, 'registry.json'));
  await registry.load();
  const events = new EventStore({
    eventsPath: path.join(dataDir, 'events.jsonl'),
    metaPath: path.join(dataDir, 'events-meta.json'),
    retention: () => ({ maxTotal: 100, days: 7 }),
  });
  await events.load();
  const tm = new TaskManager({ registry, events, config, getAdapter: () => new FakeAdapter() });
  const guard = new LocalAuthGuard(port);

  const server = attachHttpServer(raw, {
    port,
    startedAt: '2026-12-12T00:00:00.000Z',
    guard,
    tm,
    registry,
    events,
    config,
    dataDir,
    appRoot: path.join(REPO_ROOT, 'dist', 'mcp-app'),
    onStopRequested: async () => ({ gracefulClosed: 0, forceKilled: 0, remainingPids: [] }),
    onStopResponded: () => undefined,
    log: () => undefined,
  });
  t.after(async () => {
    tm.clearAllTimers();
    server.closeWebSockets();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const postRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
    headers: { Authorization: `Bearer ${guard.getMasterToken()}` },
  });
  assert.equal(postRes.status, 200);
  assert.equal(((await postRes.json()) as { port: number }).port, port);
});

test('startDaemon 零写盘先占端口：遇 EADDRINUSE 立即退出且零创建 config/registry/events/runtime；后续初始化抛错自动关端口不泄漏', { skip: Boolean(process.env.LMSS_PORT) }, async (t) => {
  const dataDir = await makeDataDir(t);
  const port = await getFreePort();

  // 先放一份只有合法端口或通过预占端口模拟并发竞争：这里让一个假配置不存在，用另一个 dataDir 写只读端口？
  // 为在不写 config.json 的前提下测试指定端口 EADDRINUSE，先用另一个空目录测损坏 config 回退或预写 config.json mtime 不变，
  // 同时验证零写 registry.json / events.jsonl / runtime.json！
  const configPath = path.join(dataDir, 'config.json');
  const rawInitial = JSON.stringify({ port }) + '\n';
  await fs.writeFile(configPath, rawInitial, 'utf8');

  const blocker = http.createServer();
  await new Promise<void>((r) => blocker.listen(port, '127.0.0.1', () => r()));
  t.after(async () => {
    await new Promise<void>((r) => blocker.close(() => r()));
  });

  await assert.rejects(
    startDaemon({
      dataDir,
      appRoot: path.join(REPO_ROOT, 'dist', 'mcp-app'),
      desktop: null,
      refreshModels: false,
      exit: () => undefined,
    }),
    /EADDRINUSE/,
  );

  // config.json 未被 ConfigStore.load() 改写补齐默认字段，registry / events / runtime 全部未创建
  assert.equal(await fs.readFile(configPath, 'utf8'), rawInitial, 'EADDRINUSE 时不得加载/改写 config.json');
  assert.equal(fsSync.existsSync(path.join(dataDir, 'registry.json')), false);
  assert.equal(fsSync.existsSync(path.join(dataDir, 'events.jsonl')), false);
  assert.equal(fsSync.existsSync(path.join(dataDir, 'runtime.json')), false);
  const logText = await fs.readFile(path.join(dataDir, 'daemon.log'), 'utf8');
  assert.match(logText, new RegExp(`端口 ${port} 已被占用，Daemon 退出`));

  // 释放 blocker 后：写入非法字段让 ConfigStore.load() 抛错，验证监听的端口会被安全关闭不泄漏
  await new Promise<void>((r) => blocker.close(() => r()));
  await fs.writeFile(configPath, JSON.stringify({ port, unknownBadField: 123 }), 'utf8');

  await assert.rejects(
    startDaemon({
      dataDir,
      appRoot: path.join(REPO_ROOT, 'dist', 'mcp-app'),
      desktop: null,
      refreshModels: false,
      exit: () => undefined,
    }),
    /配置文件不合法/,
  );

  // 端口必须已释放，可立即重新绑定
  const probe = http.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => resolve());
  });
  await new Promise<void>((r) => probe.close(() => r()));
});

test('startDaemon 老用户无感迁移：已有历史任务时自动回填 setup-state.json 标记 wizard_done=true', { skip: Boolean(process.env.LMSS_PORT) }, async (t) => {
  const dataDir = await makeDataDir(t);
  const homeDir = await makeTempDir(t, 'lmss-home-');
  const port = await getFreePort();
  await fs.writeFile(path.join(dataDir, 'config.json'), JSON.stringify({ port }), 'utf8');

  // 预置一条旧任务到 registry.json
  const reg = new RegistryStore(path.join(dataDir, 'registry.json'));
  await reg.load();
  const id = reg.allocateNumericId();
  await reg.upsertTask({
    id,
    name: 'legacy-work',
    harness: 'claude',
    profile: 'default',
    cwd: 'D:\\work',
    sessionId: 'sess-legacy',
    ownerToken: 'own_legacy_123',
    parentTaskId: null,
    state: 'idle',
    detachMode: false,
    stalledWarning: false,
    autoRounds: 1,
    lastPrompt: 'hi',
    lastTurnSummary: 'ok',
    touchedFiles: [],
    possibleConflicts: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    lastActivityAt: '2026-12-01T00:00:00.000Z',
  });

  const daemon = await startDaemon({
    dataDir,
    appRoot: path.join(REPO_ROOT, 'dist', 'mcp-app'),
    desktop: null,
    refreshModels: false,
    setupOpts: { dataDir, homeDir, env: { PATH: '' }, processLister: async () => [] },
    exit: () => undefined,
  });
  t.after(() => daemon.stop());

  const setupState = await readSetupState(dataDir);
  assert.ok(setupState.wizardCompletedAt, '老用户自动标记向导已完成');
  assert.equal(setupState.migratedFrom, 'legacy');
});

test('/api/setup/* 完整链路：鉴权、childGuard 拦截、严格入参白名单、blockers 400、指纹 409、单飞锁 409 与 apply 后摘要同步刷新', async (t) => {
  const homeDir = await makeTempDir(t, 'lmss-setup-home-');
  const binDir = await makeTempDir(t, 'lmss-setup-bin-');
  // 构造假 codex 目录 + 假 claude.exe
  await fs.mkdir(path.join(homeDir, '.codex'), { recursive: true });
  await fs.writeFile(path.join(homeDir, '.codex', 'config.toml'), 'model = "gpt-6.2-sol"\n', 'utf8');
  await fs.writeFile(path.join(binDir, 'claude.exe'), '');

  let isChild = false;
  let blockCliResolve: (() => void) | null = null;
  let holdCli = false;

  const s = await startTestServer(t, {
    childGuard: { isChildConnection: async () => isChild },
    setupOpts: {
      homeDir,
      env: { PATH: binDir, USERPROFILE: homeDir, LOCALAPPDATA: homeDir },
      processLister: async () => ['codex'],
      cliRunner: async () => {
        if (holdCli) {
          await new Promise<void>((r) => {
            blockCliResolve = r;
          });
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    },
  });

  // 1. /api/setup/summary 只认 Bearer（无令牌回 401）
  assert.equal((await s.req('GET', '/api/setup/summary', { token: null })).status, 401);
  const sum0 = await s.req('GET', '/api/setup/summary');
  assert.equal(sum0.status, 200);
  assert.equal(sum0.body.wizard_done, false);
  assert.equal(sum0.body.port, s.port);

  // 2. childGuard 拦截：即便带了 Bearer 主令牌，来自子代理进程组也一律 403
  isChild = true;
  assert.equal((await s.req('GET', '/api/setup/state')).status, 403);
  assert.equal((await s.req('POST', '/api/setup/plan', { body: {} })).status, 403);
  assert.equal((await s.req('POST', '/api/setup/apply', { body: {} })).status, 403);
  isChild = false;

  // 3. 浏览器同源无 Origin 的 POST 被拒（403），带同源 Origin 放行
  assert.equal((await s.req('POST', '/api/setup/plan', { token: null, body: {} })).status, 403);

  const stateRes = await s.req('GET', '/api/setup/state', { token: null, origin: s.origin });
  assert.equal(stateRes.status, 200, stateRes.text);
  assert.equal(typeof stateRes.body.fingerprint, 'string');

  // 4. 严格入参白名单：未知键或非预期类型一律 400
  for (const badBody of [
    { unknownKey: 1 },
    { cmd: 'calc.exe' },
    { harnesses: 'claude' },
    { harnesses: ['invalid-id'] },
    { hosts: { codex: 'yes' } },
    { hosts: { bogus: true } },
    { companions: { 'agy-panel': 1 } },
    { manualHosts: 'true' },
  ]) {
    const r = await s.req('POST', '/api/setup/plan', { token: null, origin: s.origin, body: badBody });
    assert.equal(r.status, 400, `应拒绝非法入参：${JSON.stringify(badBody)}`);
  }

  // 5. blockers 阻断 apply（400）
  const blockedApply = await s.req('POST', '/api/setup/apply', {
    token: null,
    origin: s.origin,
    body: {
      choices: { harnesses: [], hosts: {}, manualHosts: false, markCompleted: true },
      fingerprint: stateRes.body.fingerprint,
    },
  });
  assert.equal(blockedApply.status, 400);
  assert.ok(Array.isArray(blockedApply.body.blockers) && blockedApply.body.blockers.length > 0);

  // 6. 指纹不匹配返 409 + code: FINGERPRINT_MISMATCH
  const conflictApply = await s.req('POST', '/api/setup/apply', {
    token: null,
    origin: s.origin,
    body: {
      choices: { harnesses: ['claude'], hosts: { codex: true }, manualHosts: false, markCompleted: true },
      fingerprint: 'fp_stale_mismatch',
    },
  });
  assert.equal(conflictApply.status, 409);
  assert.equal(conflictApply.body.code, 'FINGERPRINT_MISMATCH');

  // 7. 单飞锁：并发第二个 apply 立即返 409；同时在完成时写入 codex 受管段、更新 enabledHarnesses 与向导完成缓存
  // 用 claude（需要调 cliRunner）挂住第一个 apply 来验证单飞锁
  await fs.writeFile(path.join(homeDir, '.claude.json'), '{"mcpServers":{}}\n', 'utf8');
  const freshState = await s.req('GET', '/api/setup/state', { token: null, origin: s.origin });
  holdCli = true;

  const firstApplyPromise = s.req('POST', '/api/setup/apply', {
    token: null,
    origin: s.origin,
    body: {
      choices: {
        harnesses: ['claude'],
        hosts: { claude: true, codex: true },
        companions: {},
        manualHosts: false,
        markCompleted: true,
      },
      fingerprint: freshState.body.fingerprint,
    },
  });

  // 等第一个请求进入 cliRunner
  const waitDeadline = Date.now() + 3000;
  while (!blockCliResolve && Date.now() < waitDeadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(blockCliResolve, '第一个 apply 已进入执行');

  const secondApply = await s.req('POST', '/api/setup/apply', {
    token: null,
    origin: s.origin,
    body: {
      choices: { harnesses: ['claude'], hosts: { codex: true }, manualHosts: false },
      fingerprint: freshState.body.fingerprint,
    },
  });
  assert.equal(secondApply.status, 409);
  assert.match(secondApply.body.error, /正在应用设置/);

  // 模拟 claude CLI 把 lmss 写进 .claude.json 后放行第一个 apply
  holdCli = false;
  (blockCliResolve as () => void)();
  const firstApply = await firstApplyPromise;
  assert.equal(firstApply.status, 200, firstApply.text);
  assert.deepEqual(firstApply.body.restartRequired, [{ host: 'codex', label: 'Codex' }]);

  // 验证内存单写者已更新 config.enabledHarnesses，且 summary 与 app_snapshot 的 onboarding 立即变更为已完成
  const cfgAfter = await s.req('GET', '/api/config');
  assert.deepEqual(cfgAfter.body.enabledHarnesses, ['claude']);

  const sumAfter = await s.req('GET', '/api/setup/summary');
  assert.equal(sumAfter.body.wizard_done, true);
  assert.deepEqual(sumAfter.body.hosts_connected, ['codex']);

  const snapAfter = await s.req('POST', '/api/panel/call', {
    token: null,
    origin: s.origin,
    body: { name: 'app_snapshot', args: {} },
  });
  assert.equal(snapAfter.status, 200);
  assert.equal(snapAfter.body.onboarding.wizard_done, true);
  assert.deepEqual(snapAfter.body.onboarding.hosts_connected, ['codex']);
  assert.equal(snapAfter.body.onboarding.master.id, 'codex');
  assert.deepEqual(snapAfter.body.onboarding.helpers, [{ id: 'claude', label: 'Claude Code' }]);
});

test('PanelWindows 向导联动：open_locally=true 未在线回 need_open；总面板在线置 pending_open_setup + WS open_setup 广播并单次消费', async (t) => {
  const openedUrls: string[] = [];
  const s = await startTestServer(t, { openUiUrl: (u) => openedUrls.push(u) });

  // 1. 总面板尚未打开时：open_locally=true 返回 need_open 且不调 Daemon 的 openUiUrl
  const r1 = await s.req('POST', '/api/panel/open', { body: { setup: true, open_locally: true } });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.result, 'need_open');
  assert.deepEqual(openedUrls, []);

  // 2. 侧栏调用 app_open_setup_window（无 open_locally）：总面板不在线时由 Daemon 自己打开 /?setup=1
  const sidecarCall = await s.req('POST', '/api/panel/call', {
    token: null,
    origin: s.origin,
    body: { name: 'app_open_setup_window', args: {} },
  });
  assert.equal(sidecarCall.status, 200);
  assert.equal(sidecarCall.body.result, 'opened');
  assert.deepEqual(openedUrls, [`http://127.0.0.1:${s.port}/?setup=1`]);

  // 3. 总面板打开并连上 /ws/ui + 拉过一次 app_snapshot（在线）
  const wsMessages: Array<{ kind?: string }> = [];
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws/ui`, {
    headers: { Origin: s.origin },
  });
  t.after(() => ws.terminate());
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (data) => {
    wsMessages.push(JSON.parse(String(data)) as { kind?: string });
  });

  await s.req('POST', '/api/panel/call', {
    token: null,
    origin: s.origin,
    body: { name: 'app_snapshot', args: {} },
  });

  // 此时请求打开向导：返回 reused、广播 { kind: 'open_setup' }，且只被总面板（host === ''）单次消费
  const r2 = await s.req('POST', '/api/panel/open', { body: { setup: true, open_locally: true } });
  assert.equal(r2.body.result, 'reused');

  const deadline = Date.now() + 2000;
  while (!wsMessages.some((m) => m.kind === 'open_setup') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(wsMessages.some((m) => m.kind === 'open_setup'), '应收到 WS open_setup 唤醒帧');

  // 侧栏（host: 'antigravity'）拉快照不得偷消费总面板的 pending_open_setup
  const sidecarSnap = await s.req('POST', '/api/panel/call', {
    token: null,
    origin: s.origin,
    body: { name: 'app_snapshot', args: { host: 'antigravity' } },
  });
  assert.equal(sidecarSnap.body.pending_open_setup, undefined);

  // 总面板拉快照消费一次 pending_open_setup: true，随后再次拉取为空
  const mainSnap1 = await s.req('POST', '/api/panel/call', {
    token: null,
    origin: s.origin,
    body: { name: 'app_snapshot', args: {} },
  });
  assert.equal(mainSnap1.body.pending_open_setup, true);

  const mainSnap2 = await s.req('POST', '/api/panel/call', {
    token: null,
    origin: s.origin,
    body: { name: 'app_snapshot', args: {} },
  });
  assert.equal(mainSnap2.body.pending_open_setup, undefined);
});

test('createSetupSummaryCache：60s TTL 内命中缓存，过期后后台懒刷新先秒回旧值不阻塞调用方', async (t) => {
  const dataDir = await makeDataDir(t);
  let clock = 1000;
  const cache = createSetupSummaryCache({
    dataDir,
    scanHosts: false,
    ttlMs: 60_000,
    now: () => clock,
  });

  assert.deepEqual(await cache.get(), { wizardDone: false, connectedHosts: [] });

  await writeSetupState(dataDir, { wizardCompletedAt: '2026-12-12T00:00:00.000Z' });
  // TTL 未过期：返回旧缓存值
  clock = 30_000;
  assert.equal((await cache.get()).wizardDone, false);

  // TTL 已过期：当次立即返回旧值（不阻塞），同时触发后台刷新，下一次即可读到新值
  clock = 62_000;
  assert.equal((await cache.get()).wizardDone, false);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await cache.get()).wizardDone, true);
});
