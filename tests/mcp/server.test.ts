// mcp/server：用官方 SDK 客户端经 stdio 拉起编译后的 dist/mcp/server.js，覆盖
// ① Daemon 未运行时的提示、② LMSS_CHILD=1（含过渡期旧 AGENTHUB_CHILD=1）使用同一工具列表、③ 7 个工具与描述、经真实 HTTP 的 spawn / wait / status。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHttpServer } from '../../src/daemon/http-server.js';
import { LocalAuthGuard } from '../../src/infra/security.js';
import { writeRuntimeInfo } from '../../src/infra/runtime-file.js';
import { TaskManager } from '../../src/core/task-manager.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { EventStore } from '../../src/store/event-store.js';
import { RegistryStore } from '../../src/store/registry-store.js';
import { NOT_RUNNING_MESSAGE, TOOL_DESCRIPTIONS, spawnDescription } from '../../src/mcp/server.js';
import { writeModelCache, modelCacheFilePath } from '../../src/infra/model-cache-file.js';
import { FakeAdapter } from '../fakes.js';
import { REPO_ROOT, getFreePort, makeDataDir, makeTempDir } from '../helpers.js';

const MCP_ENTRY = path.join(REPO_ROOT, 'dist', 'mcp', 'server.js');

async function connect(t: TestContext, dataDir: string, child: false | 'lmss' | 'legacy' = false): Promise<Client> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== 'LMSS_CHILD' && k.toUpperCase() !== 'AGENTHUB_CHILD') env[k] = v;
  env.LMSS_DATA_DIR = dataDir;
  if (child === 'lmss') env.LMSS_CHILD = '1';
  else if (child === 'legacy') env.AGENTHUB_CHILD = '1';
  const client = new Client({ name: 'lmss-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_ENTRY], env, stderr: 'pipe' }));
  t.after(() => client.close());
  return client;
}

function text(r: Awaited<ReturnType<Client['callTool']>>): string {
  return (r.content as Array<{ type: string; text: string }>)[0]!.text;
}

test('Daemon 未运行：工具照常列出，调用返回“「让我看看」未运行，请执行 lmss start”；服务端上报 V2 PNG 图标', async (t) => {
  const client = await connect(t, await makeDataDir(t));
  const info = client.getServerVersion() as { name?: string; title?: string; icons?: Array<{ src: string; mimeType?: string }> } | undefined;
  assert.equal(info?.name, 'lmss');
  assert.equal(info?.title, '让我看看');
  assert.ok(info?.icons?.[0]?.src.startsWith('data:image/png;base64,'), '服务端带 V2 PNG 图标');
  const r = await client.callTool({ name: 'status', arguments: {} });
  assert.equal(r.isError, true);
  assert.equal(text(r), NOT_RUNNING_MESSAGE);
});

test('子代理模式（LMSS_CHILD=1 与过渡期旧 AGENTHUB_CHILD=1）：可发现工具并走普通调用路径', async (t) => {
  for (const mode of ['lmss', 'legacy'] as const) {
    const client = await connect(t, await makeDataDir(t), mode);
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'spawn'), mode);
    const r = await client.callTool({ name: 'status', arguments: {} });
    assert.equal(text(r), NOT_RUNNING_MESSAGE);
  }
});

test('7 个工具与描述文案一致；经 runtime.json + 真实 HTTP 完成 spawn / wait / status / 归属校验', async (t) => {
  const dataDir = await makeDataDir(t);
  const config = new ConfigStore(path.join(dataDir, 'config.json'));
  await config.load();
  const registry = new RegistryStore(path.join(dataDir, 'registry.json'));
  await registry.load();
  const events = new EventStore({ eventsPath: path.join(dataDir, 'e.jsonl'), metaPath: path.join(dataDir, 'm.json'), retention: () => ({ maxTotal: 100, days: 7 }) });
  await events.load();
  const adapter = new FakeAdapter();
  const tm = new TaskManager({ registry, events, config, getAdapter: () => adapter });
  const port = await getFreePort();
  const guard = new LocalAuthGuard(port);
  const server = createHttpServer({
    port, startedAt: 'x', guard, tm, registry, events, config, appRoot: dataDir,
    onStopRequested: async () => ({ gracefulClosed: 0, forceKilled: 0, remainingPids: [] }),
    onStopResponded: () => undefined,
    log: () => undefined,
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  t.after(async () => {
    tm.clearAllTimers();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  await writeRuntimeInfo({ pid: process.pid, port, masterToken: guard.getMasterToken(), startedAt: 'x' }, dataDir);

  const client = await connect(t, dataDir);
  const tools = (await client.listTools()).tools;
  for (const tool of tools.filter(t => ['spawn', 'reply'].includes(t.name))) {
    assert.match(tool.description!, /Prefer English/);
    assert.match(tool.description!, /must not invoke LMSS yourself/);
    assert.ok(tool.inputSchema.properties?.attachments);
  }
  assert.deepEqual(tools.map((x) => x.name).sort(), ['cancel', 'claim', 'reply', 'spawn', 'status', 'transcript', 'wait']);
  for (const tool of tools) assert.equal(tool.description, TOOL_DESCRIPTIONS[tool.name as keyof typeof TOOL_DESCRIPTIONS]);

  const spawned = JSON.parse(text(await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work', prompt: '干活' } })));
  assert.equal(spawned.task_id, '1');
  assert.equal(spawned.status_url, `http://127.0.0.1:${port}/`);
  const h = adapter.last;
  h.cb.onSessionReady(h.generation, 'sess');
  setTimeout(() => h.cb.onTurnCompleted(h.generation, '好了'), 100);
  const waited = JSON.parse(text(await client.callTool({ name: 'wait', arguments: { owner_token: spawned.owner_token, after_seq: 0, timeout_seconds: 5 } })));
  assert.equal(waited.status, 'ok');
  assert.equal(waited.events[0].reply_text, '好了');

  // 主控中途取消 wait：MCP notifications/cancelled → extra.signal → 本地 HTTP 断开 → Daemon 立即注销等待者
  const until = async (cond: () => boolean, label: string) => {
    const deadline = Date.now() + 3000;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const ac = new AbortController();
  const pending = client
    .callTool({ name: 'wait', arguments: { owner_token: spawned.owner_token, after_seq: waited.last_seq, timeout_seconds: 30 } }, undefined, { signal: ac.signal })
    .catch((e: unknown) => e);
  await until(() => events.pendingWaiterCount() === 1, 'wait 挂起');
  ac.abort();
  await pending;
  await until(() => events.pendingWaiterCount() === 0, 'Daemon 注销等待者');

  const st = JSON.parse(text(await client.callTool({ name: 'status', arguments: { task_id: '#1' } })));
  assert.equal(st.tasks[0].state, 'idle');
  assert.equal(st.tasks[0].read_only, false);
  const review = JSON.parse(text(await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work', prompt: '核对', read_only: true } })));
  assert.equal(review.read_only, true);
  assert.equal(adapter.last.opts.readOnly, true);
  const reviewStatus = JSON.parse(text(await client.callTool({ name: 'status', arguments: { task_id: review.task_id } })));
  assert.equal(reviewStatus.tasks[0].read_only, true);

  const denied = await client.callTool({ name: 'reply', arguments: { task_id: 1, message: 'x', owner_token: 'own_wrong' } });
  assert.equal(denied.isError, true);
  assert.equal(text(denied), '归属不匹配，请先调用 claim 认领任务');
  const bad = await client.callTool({ name: 'cancel', arguments: { task_id: '#abc', owner_token: 'x' } });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /非法任务编号/);

  // 使用实际 HTTP 与 MCP stdio 链路。客户端不传图片参数也应收到原始图块。
  const cwd = await makeTempDir(t, 'research-');
  const png = await readFile(path.join(REPO_ROOT, 'assets/icon-64.png'));
  await writeFile(path.join(cwd, '样例.png'), png);
  await writeFile(path.join(cwd, 'notes.md'), 'notes');
  const visual = JSON.parse(text(await client.callTool({ name: 'spawn', arguments: { harness: 'agy', cwd, prompt: '查找示意图', attachments: ['样例.png', 'notes.md'] } })));
  const worker = adapter.last;
  assert.equal(worker.opts.taskId, visual.task_id);
  const dir = '.local/lmss/references/' + visual.task_id;
  assert.equal(worker.images[0]?.data, png.toString('base64'));
  assert.match(worker.opts.initialPrompt, /LMSS_INPUT: notes.md/);
  await mkdir(path.join(cwd, dir), { recursive: true });
  await writeFile(path.join(cwd, dir, 'report.md'), 'test');
  await writeFile(path.join(cwd, dir, '实拍.png'), png);
  const answer = 'LMSS_IMAGE: ' + dir + '/实拍.png\nLMSS_FILE: ' + dir + '/report.md\n来源为项目自带图标';
  worker.cb.onSessionReady(worker.generation, 'session-images');
  worker.cb.onTurnCompleted(worker.generation, answer, 'success');
  adapter.readHistory = async () => [
    { role: 'user', blocks: [{ type: 'text', text: 'LMSS_IMAGE: ' + dir + '/secret.png' }] },
    { role: 'assistant', blocks: [{ type: 'text', text: answer }] },
  ];
  const args = { task_ids: [visual.task_id], after_seq: visual.latest_seq, timeout_seconds: 4 };
  const imageWait = await client.callTool({ name: 'wait', arguments: args });
  const replay = await client.callTool({ name: 'transcript', arguments: { task_id: visual.task_id } });
  for (const response of [imageWait, replay]) {
    const json = JSON.parse(text(response));
    assert.equal(json.reference_files[0].size, 4);
    assert.equal(json.reference_files[0].file, path.join(cwd, dir, 'report.md'));
    assert.equal(json.reference_images.length, 1);
    assert.equal(json.reference_images[0].content_index, 1);
    assert.equal(json.reference_images[0].task_id, visual.task_id);
    assert.ok(!text(response).includes(png.toString('base64')));
    assert.deepEqual((response.content as unknown[])[1], { type: 'image', mimeType: 'image/png', data: png.toString('base64') });
  }
  assert.equal(JSON.parse(text(imageWait)).events[0].reply_text, answer);
  assert.ok(!(await readFile(path.join(dataDir, 'e.jsonl'), 'utf8')).includes(png.toString('base64')));
  const url = 'http://127.0.0.1:' + port + '/api/tasks/' + visual.task_id + '/transcript';
  assert.equal((await fetch(url + '?include_images=1')).status, 403);
  assert.ok(!(await (await fetch(url)).text()).includes(png.toString('base64')));
  const follow = { task_id: visual.task_id, owner_token: visual.owner_token, message: 'Compare.', attachments: ['样例.png'] };
  const unauthorized = await client.callTool({ name: 'reply', arguments: { ...follow, owner_token: 'wrong', attachments: ['../other.png'] } });
  assert.match(text(unauthorized), /归属不匹配/);
  worker.images = [];
  const next = await client.callTool({ name: 'reply', arguments: follow });
  assert.equal(next.isError, undefined, text(next));
  assert.equal(worker.images[0]?.data, png.toString('base64'));
  assert.ok(!(await readFile(path.join(dataDir, 'registry.json'), 'utf8')).includes(png.toString('base64')));
});

test('MCP spawn 描述动态注入：Daemon 运行时读 GET /api/models（新代自动出现）；Daemon 没开时回落本地 models-cache.json', async (t) => {
  // 1. Daemon 没开但存在本地 models-cache.json：毫秒级直读本地缓存
  const offlineDir = await makeDataDir(t);
  await writeModelCache(
    {
      version: 1,
      harnesses: {
        codex: {
          models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], description: 'Latest frontier coding.' }],
          updatedAt: '2026-12-11T00:00:00.000Z',
        },
      },
    },
    modelCacheFilePath(offlineDir),
  );
  const offlineClient = await connect(t, offlineDir);
  const offlineSpawn = (await offlineClient.listTools()).tools.find((x) => x.name === 'spawn')!;
  assert.match(offlineSpawn.description ?? '', /gpt-6\.3-astra \[low\.\.ultra\] — Latest frontier coding/);
  assert.doesNotMatch(offlineSpawn.description ?? '', /gpt-6\.2-astra/);

  // 2. Daemon 运行时：优先问 GET /api/models 拿到实时模型清单
  const liveDir = await makeDataDir(t);
  const config = new ConfigStore(path.join(liveDir, 'config.json'));
  await config.load();
  const registry = new RegistryStore(path.join(liveDir, 'registry.json'));
  await registry.load();
  const events = new EventStore({ eventsPath: path.join(liveDir, 'e.jsonl'), metaPath: path.join(liveDir, 'm.json'), retention: () => ({ maxTotal: 100, days: 7 }) });
  await events.load();
  const adapter = new FakeAdapter();
  const liveCodex = [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], description: 'Frontier flagship.', priority: 1 },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: ['low', 'high'], description: 'Previous generation.', priority: 2 },
  ];
  (adapter as unknown as { listModels: () => Promise<typeof liveCodex> }).listModels = async () => liveCodex;
  const tm = new TaskManager({
    registry,
    events,
    config,
    getAdapter: (h) => (h === 'codex' ? adapter : new FakeAdapter()),
  });
  const port = await getFreePort();
  const guard = new LocalAuthGuard(port);
  const server = createHttpServer({
    port,
    startedAt: 'x',
    guard,
    tm,
    registry,
    events,
    config,
    appRoot: liveDir,
    onStopRequested: async () => ({ gracefulClosed: 0, forceKilled: 0, remainingPids: [] }),
    onStopResponded: () => undefined,
    log: () => undefined,
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  t.after(async () => {
    tm.clearAllTimers();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  await writeRuntimeInfo({ pid: process.pid, port, masterToken: guard.getMasterToken(), startedAt: 'x' }, liveDir);

  const liveClient = await connect(t, liveDir);
  const liveSpawn = (await liveClient.listTools()).tools.find((x) => x.name === 'spawn')!;
  assert.equal(liveSpawn.description, spawnDescription(await tm.modelCatalog()));
  assert.match(liveSpawn.description ?? '', /gpt-6\.3-astra \[low\.\.ultra\] — Frontier flagship/);
  assert.doesNotMatch(liveSpawn.description ?? '', /gpt-6\.2-astra/);
});

test('MCP spawn 描述按 enabledHarnesses 动态裁剪：只开两家时描述仅含这两家（离线读 config.json 与在线走 /api/models 一致）', async (t) => {
  // 1. 离线回落 config.json
  const offlineDir = await makeDataDir(t);
  const offlineCfg = new ConfigStore(path.join(offlineDir, 'config.json'));
  await offlineCfg.load();
  await offlineCfg.patch({ enabledHarnesses: ['claude', 'codex'] });
  const offlineClient = await connect(t, offlineDir);
  const offlineSpawn = (await offlineClient.listTools()).tools.find((x) => x.name === 'spawn')!;
  assert.match(offlineSpawn.description ?? '', /- claude/);
  assert.match(offlineSpawn.description ?? '', /- codex:/);
  assert.doesNotMatch(offlineSpawn.description ?? '', /- agy/);
  assert.doesNotMatch(offlineSpawn.description ?? '', /gemini-4-hydrogen-/);
  assert.equal(offlineSpawn.description, spawnDescription(undefined, ['claude', 'codex']));

  // 2. Daemon 在线经 GET /api/models 透传 enabled_harnesses
  const liveDir = await makeDataDir(t);
  const config = new ConfigStore(path.join(liveDir, 'config.json'));
  await config.load();
  await config.patch({ enabledHarnesses: ['claude', 'codex'] });
  const registry = new RegistryStore(path.join(liveDir, 'registry.json'));
  await registry.load();
  const events = new EventStore({ eventsPath: path.join(liveDir, 'e.jsonl'), metaPath: path.join(liveDir, 'm.json'), retention: () => ({ maxTotal: 100, days: 7 }) });
  await events.load();
  const tm = new TaskManager({ registry, events, config, getAdapter: () => new FakeAdapter() });
  const port = await getFreePort();
  const guard = new LocalAuthGuard(port);
  const server = createHttpServer({
    port,
    startedAt: 'x',
    guard,
    tm,
    registry,
    events,
    config,
    appRoot: liveDir,
    onStopRequested: async () => ({ gracefulClosed: 0, forceKilled: 0, remainingPids: [] }),
    onStopResponded: () => undefined,
    log: () => undefined,
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  t.after(async () => {
    tm.clearAllTimers();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  await writeRuntimeInfo({ pid: process.pid, port, masterToken: guard.getMasterToken(), startedAt: 'x' }, liveDir);

  const liveClient = await connect(t, liveDir);
  const liveSpawn = (await liveClient.listTools()).tools.find((x) => x.name === 'spawn')!;
  assert.equal(liveSpawn.description, spawnDescription(await tm.modelCatalog(), ['claude', 'codex']));
  assert.doesNotMatch(liveSpawn.description ?? '', /- agy/);
  assert.doesNotMatch(liveSpawn.description ?? '', /hydrogen-low/);
});

test('spawn 描述：claude 与 agy 都启用时，Claude 模型默认走 claude 渠道（#8）', () => {
  const both = spawnDescription(undefined, ['claude', 'codex', 'agy']);
  assert.match(both, /- Channel: a Claude model .* goes to `harness: "claude"`/);
  assert.match(both, /sonnet = Sonnet 5\.6 \(standard\)/);
  assert.match(both, /opus = Opus 5\.6 \(complex\)/);
  // 只有 agy 能跑 Claude 模型时不加这条，免得把主控引向未启用的渠道
  assert.doesNotMatch(spawnDescription(undefined, ['codex', 'agy']), /- Channel:/);
  assert.doesNotMatch(spawnDescription(undefined, ['claude', 'codex']), /- Channel:/);
});
