// MCP Apps 条件暴露：按 initialize 能力降级、界面工具与资源、经真实 HTTP 的面板全链路、归属令牌零泄露。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { NOT_RUNNING_MESSAGE } from '../../src/mcp/server.js';
import { REPO_ROOT, makeDataDir } from '../helpers.js';
import { startTestServer } from '../server-harness.js';

const MCP_ENTRY = path.join(REPO_ROOT, 'dist', 'mcp', 'server.js');
const PLAIN_TOOLS = ['cancel', 'claim', 'reply', 'spawn', 'status', 'transcript', 'wait'];
const APP_TOOLS = [
  'app_abort',
  'app_archive',
  'app_handback',
  'app_human_turn',
  'app_open_terminal',
  'app_panel_takeover',
  'app_resume_limit',
  'app_retry',
  'app_snapshot',
  'app_task_detail',
];
const UI = { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } };
const AGY = { ...UI, 'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global'] } };

async function connect(t: TestContext, dataDir: string, extensions?: Record<string, object>): Promise<Client> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== 'AGENTHUB_CHILD') env[k] = v;
  env.AGENTHUB_DATA_DIR = dataDir;
  const client = new Client({ name: 'agenthub-test', version: '0.0.0' }, { capabilities: extensions ? { extensions } : {} });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_ENTRY], env, stderr: 'pipe' }));
  t.after(() => client.close());
  return client;
}

const textOf = (r: Awaited<ReturnType<Client['callTool']>>): string => (r.content as Array<{ text: string }>)[0]!.text;
const metaOf = (tool: { _meta?: unknown }): any => tool._meta;

test('无界面能力的客户端：只有 7 个纯文本工具，无 _meta、无资源，隐藏工具调不动，spawn 无 structuredContent', async (t) => {
  const s = await startTestServer(t);
  // 只声明了别的扩展（含 agy 私有项）而没声明 MCP Apps，同样降级
  for (const extensions of [undefined, { 'com.google.antigravity/ui': { entrypoints: ['aux_pane'] } }]) {
    const client = await connect(t, s.dataDir, extensions);
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map((x) => x.name).sort(), PLAIN_TOOLS);
    for (const tool of tools) assert.equal(tool._meta, undefined, tool.name);
    assert.deepEqual((await client.listResources()).resources, []);
    await assert.rejects(client.readResource({ uri: 'ui://agenthub/panel.html' }));
    for (const name of ['open_panel', 'app_snapshot', 'app_handback']) {
      const r = await client.callTool({ name, arguments: { task_id: '1' } }).catch(() => ({ isError: true }));
      assert.equal(r.isError, true, name);
    }
    const spawned = await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work', prompt: '干活' } });
    assert.equal(spawned.structuredContent, undefined);
    assert.match(textOf(spawned), /owner_token/);
  }
});

test('Antigravity 界面客户端：spawn 带卡片、open_panel 带 aux_pane + global、app_* 仅界面可见；资源是自包含单文件', async (t) => {
  const client = await connect(t, await makeDataDir(t), AGY);
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map((x) => x.name).sort(), [...PLAIN_TOOLS, ...APP_TOOLS, 'open_panel'].sort());
  const byName = new Map(tools.map((x) => [x.name, x]));
  assert.deepEqual(metaOf(byName.get('spawn')!), { ui: { resourceUri: 'ui://agenthub/card.html' } });
  assert.deepEqual(metaOf(byName.get('open_panel')!), {
    ui: { resourceUri: 'ui://agenthub/panel.html' },
    'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: 'AgentHub' }, { type: 'global', title: 'AgentHub' }] },
  });
  assert.equal((byName.get('open_panel')!.inputSchema as { required?: string[] }).required, undefined, '参数全部可选');
  for (const name of APP_TOOLS) assert.deepEqual(metaOf(byName.get(name)!), { ui: { visibility: ['app'] } }, name);

  const { resources } = await client.listResources();
  assert.deepEqual(resources.map((r) => r.uri).sort(), ['ui://agenthub/card.html', 'ui://agenthub/panel.html']);
  for (const { uri } of resources) {
    const c = (await client.readResource({ uri })).contents[0] as { mimeType?: string; text: string; _meta?: unknown };
    assert.equal(c.mimeType, 'text/html;profile=mcp-app');
    assert.deepEqual(c._meta, { ui: { prefersBorder: false } });
    assert.ok(Buffer.byteLength(c.text) < 1024 * 1024, uri);
    assert.doesNotMatch(c.text, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|=Function\b/, uri);
    assert.doesNotMatch(c.text, /<script[^>]*\ssrc=|<link\b|<img\b|<iframe\b|@import|url\(\s*['"]?(https?:)?\/\//, uri);
    // 包里剩下的网址只是 JSON Schema 方言标识、URL 基准串、zod 校验 IPv6 的模板与 CSP 说明里的示例域名，都不会发请求
    const harmless = ['https://json-schema.org/', 'http://json-schema.org/', 'https://github.com/cfworker', 'http://[', 'https://*.example.com'];
    for (const url of c.text.match(/https?:[/][/][^ "'`)<]+/g) ?? []) {
      assert.ok(harmless.some((p) => url.startsWith(p)), `${uri}：${url}`);
    }
  }

  // Daemon 没开：面板照样能打开，快照优雅返回
  const opened = await client.callTool({ name: 'open_panel', arguments: {} });
  assert.notEqual(opened.isError, true);
  assert.equal(textOf(opened), NOT_RUNNING_MESSAGE);
  assert.deepEqual(opened.structuredContent, { selected_task_id: null, tasks_count: 0 });
  const snap = await client.callTool({ name: 'app_snapshot', arguments: {} });
  assert.notEqual(snap.isError, true);
  assert.deepEqual(snap.structuredContent, { daemon_ok: false, error: NOT_RUNNING_MESSAGE });
});

test('只声明标准 MCP Apps（无 aux_pane）：open_panel 不带 Antigravity 私有入口', async (t) => {
  const client = await connect(t, await makeDataDir(t), UI);
  const open = (await client.listTools()).tools.find((x) => x.name === 'open_panel')!;
  assert.deepEqual(metaOf(open), { ui: { resourceUri: 'ui://agenthub/panel.html' } });
});

test('面板全链路：spawn → open_panel → 快照 → 停下来让我聊 → 单聊 → 交还；任何界面返回都不含归属令牌', async (t) => {
  const s = await startTestServer(t);
  const client = await connect(t, s.dataDir, AGY);
  const seen: string[] = [];
  const app = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const r = await client.callTool({ name, arguments: args });
    assert.notEqual(r.isError, true, `${name}：${textOf(r)}`);
    seen.push(JSON.stringify(r));
    return r.structuredContent;
  };

  const spawned = await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work\\proj', prompt: '调研一下' } });
  const { owner_token: owner } = JSON.parse(textOf(spawned)) as { owner_token: string };
  assert.ok(owner);
  const card = spawned.structuredContent as Record<string, unknown>;
  assert.deepEqual(Object.keys(card).sort(), ['cwd', 'display_id', 'effort', 'harness', 'model', 'name', 'prompt_preview', 'state', 'task_id']);
  assert.equal(card.prompt_preview, '调研一下');
  seen.push(JSON.stringify(card));
  s.adapter.last.cb.onSessionReady(s.adapter.last.generation, 'sess-1');
  await s.settle('1');

  assert.deepEqual(await app('open_panel', { task_id: '#1' }), { selected_task_id: '1', tasks_count: 1 });
  const snap = await app('app_snapshot');
  assert.equal(snap.daemon_ok, true);
  assert.equal(snap.health.port, s.port);
  assert.equal(snap.tasks[0].state, 'working');

  const early = await client.callTool({ name: 'app_human_turn', arguments: { task_id: '1', message: '插话' } });
  assert.equal(early.isError, true, '运行中不能插话');

  assert.deepEqual(await app('app_panel_takeover', { task_id: '1' }), { task_id: '1', state: 'takeover_done', interrupted_mid_turn: true });
  assert.equal((await app('app_human_turn', { task_id: '1', message: '先把结论写下来' })).state, 'working');
  await s.settle('1');
  s.adapter.last.cb.onTurnCompleted(s.adapter.last.generation, '写好了');
  const deadline = Date.now() + 10_000;
  while (s.registry.getTask('1')!.state !== 'takeover_done') {
    assert.ok(Date.now() < deadline, '等人类回合收尾超时');
    await new Promise((r) => setTimeout(r, 20));
  }

  const detail = await app('app_task_detail', { task_id: '1' });
  assert.equal(detail.turns.at(-1).actor, 'human');
  assert.equal(detail.turns.at(-1).final_text, '写好了');

  const back = await app('app_handback', { task_id: '1', human_note: '请接着做' });
  assert.equal(back.state, 'idle');
  assert.equal(back.handback_package.human_turns[0].text, '先把结论写下来');
  for (const piece of ['task_id=1', back.handback_id, '先把结论写下来', '请接着做']) assert.ok(back.wake_message.includes(piece), piece);

  assert.deepEqual(await app('app_archive', { task_id: '1' }), { task_id: '1', archived: true });
  assert.deepEqual(await app('app_archive', { task_id: '1', archived: false }), { task_id: '1', archived: false });
  assert.equal((await app('app_open_terminal', { task_id: '1' })).state, 'handing_off');
  for (const name of ['app_resume_limit', 'app_retry']) {
    assert.equal((await client.callTool({ name, arguments: { task_id: '1' } })).isError, true, name);
  }

  for (const out of seen) {
    assert.ok(!out.includes(owner), out.slice(0, 200));
    assert.ok(!out.includes('owner_token'), out.slice(0, 200));
    assert.ok(!out.includes(s.token), out.slice(0, 200));
  }
});
