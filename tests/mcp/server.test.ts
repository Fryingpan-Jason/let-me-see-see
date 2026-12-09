// mcp/server：用官方 SDK 客户端经 stdio 拉起编译后的 dist/mcp/server.js，覆盖
// ① Daemon 未运行时的提示、② AGENTHUB_CHILD=1 空工具列表并拒绝调用、③ 7 个工具与描述、经真实 HTTP 的 spawn / wait / status。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHttpServer } from '../../src/daemon/http-server.js';
import { LocalAuthGuard } from '../../src/infra/security.js';
import { writeRuntimeInfo } from '../../src/infra/runtime-file.js';
import { TaskManager } from '../../src/core/task-manager.js';
import { ConfigStore } from '../../src/store/config-store.js';
import { EventStore } from '../../src/store/event-store.js';
import { RegistryStore } from '../../src/store/registry-store.js';
import { CHILD_REFUSED_MESSAGE, NOT_RUNNING_MESSAGE, TOOL_DESCRIPTIONS } from '../../src/mcp/server.js';
import { FakeAdapter } from '../fakes.js';
import { REPO_ROOT, getFreePort, makeDataDir } from '../helpers.js';

const MCP_ENTRY = path.join(REPO_ROOT, 'dist', 'mcp', 'server.js');

async function connect(t: TestContext, dataDir: string, child = false): Promise<Client> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== 'AGENTHUB_CHILD') env[k] = v;
  env.AGENTHUB_DATA_DIR = dataDir;
  if (child) env.AGENTHUB_CHILD = '1';
  const client = new Client({ name: 'agenthub-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_ENTRY], env, stderr: 'pipe' }));
  t.after(() => client.close());
  return client;
}

function text(r: Awaited<ReturnType<Client['callTool']>>): string {
  return (r.content as Array<{ type: string; text: string }>)[0]!.text;
}

test('Daemon 未运行：工具照常列出，调用返回“AgentHub 未运行，请执行 agenthub start”', async (t) => {
  const client = await connect(t, await makeDataDir(t));
  const r = await client.callTool({ name: 'status', arguments: {} });
  assert.equal(r.isError, true);
  assert.equal(text(r), NOT_RUNNING_MESSAGE);
});

test('子代理模式（AGENTHUB_CHILD=1）：工具列表为空，调用一律拒绝', async (t) => {
  const client = await connect(t, await makeDataDir(t), true);
  assert.deepEqual((await client.listTools()).tools, []);
  const r = await client.callTool({ name: 'spawn', arguments: {} });
  assert.equal(r.isError, true);
  assert.equal(text(r), CHILD_REFUSED_MESSAGE);
});

test('7 个工具与 design §7.1 文案一致；经 runtime.json + 真实 HTTP 完成 spawn / wait / status / 归属校验', async (t) => {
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

  const denied = await client.callTool({ name: 'reply', arguments: { task_id: 1, message: 'x', owner_token: 'own_wrong' } });
  assert.equal(denied.isError, true);
  assert.equal(text(denied), '归属不匹配，请先调用 claim 认领任务');
  const bad = await client.callTool({ name: 'cancel', arguments: { task_id: '#abc', owner_token: 'x' } });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /非法任务编号/);
});
