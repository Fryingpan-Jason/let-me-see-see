// MCP Apps 条件暴露：按 initialize 能力降级、界面工具与资源、conversation_id 确定性归组、
// 极轻 card.html、单次往返 app_snapshot、手动打开无只读死胡同、卡片定位 app_select_task、归属令牌零泄露。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { NOT_RUNNING_MESSAGE, SCOPE_EXPIRED_MESSAGE, detectMasterHost } from '../../src/mcp/server.js';
import { deriveConversationOwnerToken } from '../../src/infra/security.js';
import { REPO_ROOT, makeDataDir } from '../helpers.js';
import { startTestServer } from '../server-harness.js';

const MCP_ENTRY = path.join(REPO_ROOT, 'dist', 'mcp', 'server.js');
const PLAIN_TOOLS = ['cancel', 'claim', 'reply', 'spawn', 'status', 'transcript', 'wait'];
const APP_TOOLS = [
  'app_model_options',
  'app_open_folder',
  'app_recycle_idle',
  'app_select_task',
  'app_set_model',
  'app_abort',
  'app_archive',
  'app_delete',
  'app_human_turn',
  'app_open_terminal',
  'app_panel_takeover',
  'app_resume_limit',
  'app_retry',
  'app_snapshot',
  'app_sync_to_master',
  'app_task_detail',
];
const UI = { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } };
const AGY = { ...UI, 'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global'] } };

async function connect(t: TestContext, dataDir: string, extensions?: Record<string, object>, name = 'agenthub-test'): Promise<Client> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== 'AGENTHUB_CHILD') env[k] = v;
  env.AGENTHUB_DATA_DIR = dataDir;
  const client = new Client({ name, version: '0.0.0' }, { capabilities: extensions ? { extensions } : {} });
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
    for (const name of ['open_panel', 'app_snapshot', 'app_select_task', 'app_sync_to_master', 'app_delete']) {
      const r = await client.callTool({ name, arguments: { task_id: '1' } }).catch(() => ({ isError: true }));
      assert.equal(r.isError, true, name);
    }
    const spawned = await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work', prompt: '干活' } });
    assert.equal(spawned.structuredContent, undefined);
    assert.match(textOf(spawned), /owner_token/);
  }
});

test('Antigravity 界面客户端：spawn 带超轻卡片（< 20KB）、open_panel 带 aux_pane + global、app_* 仅界面可见；零 innerHTML / eval / 外链', async (t) => {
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
    const bytes = Buffer.byteLength(c.text);
    assert.ok(bytes < 1024 * 1024, uri);
    if (uri === 'ui://agenthub/card.html') {
      assert.ok(bytes < 20_000, `card.html 体积必须 < 20_000 字节，实际 ${bytes}`);
      assert.match(c.text, /ui\/initialize/, 'card.html 内置 SEP-1865 握手');
      assert.match(c.text, /app_select_task/, 'card.html 支持点击通知面板定位');
    } else {
      assert.doesNotMatch(c.text, /等你同步/, '右列不再有等你同步焦虑分组');
      assert.doesNotMatch(c.text, /全局只读总览/, '移除全局只读死胡同提示');
    }
    assert.doesNotMatch(c.text, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|=Function\b/, uri);
    assert.doesNotMatch(c.text, /<script[^>]*\ssrc=|<link\b|<img\b|<iframe\b|@import|url\(\s*['"]?(https?:)?\/\//, uri);
    // 包里剩下的网址只是 JSON Schema 方言标识、URL 基准串、zod 校验 IPv6 的模板、CSP 说明里的示例域名与内联图标的 SVG 命名空间，都不会发请求
    const harmless = ['https://json-schema.org/', 'http://json-schema.org/', 'https://github.com/cfworker', 'http://[', 'https://*.example.com', 'http://www.w3.org/2000/svg'];
    for (const url of c.text.match(/https?:[/][/][^ "'`)<]+/g) ?? []) {
      assert.ok(harmless.some((p) => url.startsWith(p)), `${uri}：${url}`);
    }
  }

  // Daemon 没开：面板照样能打开，快照优雅返回
  const opened = await client.callTool({ name: 'open_panel', arguments: {} });
  assert.notEqual(opened.isError, true);
  assert.equal(textOf(opened), NOT_RUNNING_MESSAGE);
  assert.deepEqual(opened.structuredContent, { scope_id: null, selected_task_id: null, tasks_count: 0 });
  const snap = await client.callTool({ name: 'app_snapshot', arguments: {} });
  assert.notEqual(snap.isError, true);
  assert.deepEqual(snap.structuredContent, { daemon_ok: false, scope: 'global', error: NOT_RUNNING_MESSAGE });
});

test('只声明标准 MCP Apps（无 aux_pane）：open_panel 不带 Antigravity 私有入口', async (t) => {
  const client = await connect(t, await makeDataDir(t), UI);
  const open = (await client.listTools()).tools.find((x) => x.name === 'open_panel')!;
  assert.deepEqual(metaOf(open), { ui: { resourceUri: 'ui://agenthub/panel.html' } });
});

test('conversation_id 确定性归组：多次 spawn 与 open_panel 无需手传 owner_token 即共享同一对话作用域', async (t) => {
  const s = await startTestServer(t);
  const client = await connect(t, s.dataDir, AGY, 'antigravity-client');
  const convId = 'conv-uuid-1234-5678';
  const expectedOwner = deriveConversationOwnerToken(convId);
  assert.match(expectedOwner, /^own_conv_[0-9a-f]{24}$/);

  const sp1 = JSON.parse(
    textOf(await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work\\proj', prompt: '任务一', name: 'fix-login-bug', conversation_id: convId } })),
  ) as { task_id: string; owner_token: string };
  const sp2 = JSON.parse(
    textOf(await client.callTool({ name: 'spawn', arguments: { harness: 'codex', cwd: 'D:\\work\\proj', prompt: '任务二', name: 'write-unit-tests', conversation_id: `  ${convId}  ` } })),
  ) as { task_id: string; owner_token: string };
  assert.equal(sp1.owner_token, expectedOwner);
  assert.equal(sp2.owner_token, expectedOwner);
  assert.equal(s.registry.getTask('1')!.conversationId, convId);
  assert.equal(s.registry.getTask('2')!.conversationId, convId);

  // 另一个对话的子代理，确保不串组
  await client.callTool({ name: 'spawn', arguments: { harness: 'agy', cwd: 'D:\\work\\proj', prompt: '其他对话', name: 'other-work', conversation_id: 'conv-other' } });

  const openByConv = (await client.callTool({ name: 'open_panel', arguments: { conversation_id: convId, task_id: '2' } })).structuredContent as any;
  assert.match(openByConv.scope_id, /^scope_[0-9a-f]{32}$/);
  assert.equal(openByConv.selected_task_id, '2');
  assert.equal(openByConv.tasks_count, 2, '只包含 convId 这一组的 2 个任务');

  const openByToken = (await client.callTool({ name: 'open_panel', arguments: { owner_token: expectedOwner } })).structuredContent as any;
  assert.equal(openByToken.scope_id, openByConv.scope_id, 'conversation_id 与 owner_token 映射到完全相同的 scope_id');
});

test('面板全链路：spawn → open_panel → 单次往返 snapshot → 单聊 → 同步给主控 → 归档 / 删除；任何界面返回都不含归属令牌', async (t) => {
  const s = await startTestServer(t);
  const client = await connect(t, s.dataDir, AGY, 'antigravity-client');
  const seen: string[] = [];
  let scope = '';
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: scope ? { scope_id: scope, ...args } : args });
  const app = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const r = await call(name, args);
    assert.notEqual(r.isError, true, `${name}：${textOf(r)}`);
    seen.push(JSON.stringify(r));
    return r.structuredContent;
  };

  const spawned = await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work\\proj', prompt: '调研一下', name: 'research-ui' } });
  const { owner_token: owner } = JSON.parse(textOf(spawned)) as { owner_token: string };
  assert.ok(owner);
  const card = spawned.structuredContent as Record<string, unknown>;
  assert.deepEqual(Object.keys(card).sort(), ['cwd', 'display_id', 'effort', 'harness', 'model', 'name', 'prompt_preview', 'state', 'task_id']);
  assert.equal(card.prompt_preview, '调研一下');
  seen.push(JSON.stringify(card));
  assert.equal(s.registry.getTask('1')!.masterHost, 'antigravity');
  assert.equal(s.adapter.last.opts.fast, false, 'fast 默认关');
  s.adapter.last.cb.onSessionReady(s.adapter.last.generation, 'sess-1');
  s.adapter.last.cb.onRuntimeInfo!(s.adapter.last.generation, { model: 'claude-sonnet-5-5', effort: 'medium', fast: false });
  await s.settle('1');

  const opened = await app('open_panel', { owner_token: owner, task_id: '#1' });
  assert.deepEqual([opened.selected_task_id, opened.tasks_count], ['1', 1]);
  assert.match(opened.scope_id, /^scope_[0-9a-f]{32}$/);
  assert.equal((await app('open_panel', { owner_token: owner })).scope_id, opened.scope_id, '同一对话复用同一个 scope');
  scope = opened.scope_id;
  const snap = await app('app_snapshot');
  assert.deepEqual([snap.daemon_ok, snap.scope, snap.tasks.length], [true, 'conversation', 1]);
  assert.equal(snap.active_scope_id, scope);
  assert.equal(snap.health.port, s.port);
  assert.equal(snap.selected_detail?.task.task_id, '1', '单次往返直接带回选中任务详情');
  assert.ok(Array.isArray(snap.scopes) && snap.scopes.some((x: any) => x.id === scope) && snap.scopes.some((x: any) => x.id === 'all'));
  const view = snap.tasks[0];
  assert.deepEqual(
    [view.state, view.session_id, view.resolved_model, view.resolved_effort, view.resolved_fast, view.master_host],
    ['working', 'sess-1', 'claude-sonnet-5-5', 'medium', false, 'antigravity'],
  );

  const early = await call('app_human_turn', { task_id: '1', message: '插话' });
  assert.equal(early.isError, true, '运行中不能插话');
  assert.deepEqual(await app('app_panel_takeover', { task_id: '1' }), { task_id: '1', state: 'takeover_done', interrupted_mid_turn: true });
  assert.equal((await app('app_human_turn', { task_id: '1', message: '先把结论写下来' })).state, 'working');
  await s.settle('1');
  s.adapter.last.cb.onThinking!(s.adapter.last.generation, '想一想');
  s.adapter.last.cb.onTurnCompleted(s.adapter.last.generation, '写好了');
  const deadline = Date.now() + 10_000;
  while (s.registry.getTask('1')!.state !== 'takeover_done') {
    assert.ok(Date.now() < deadline, '等人类回合收尾超时');
    await new Promise((r) => setTimeout(r, 20));
  }

  const detail = await app('app_task_detail', { task_id: '1' });
  assert.deepEqual([detail.turns.at(-1).actor, detail.turns.at(-1).final_text, detail.turns.at(-1).thinking], ['human', '写好了', '想一想']);
  assert.equal(detail.unsynced_human_turns, 1);

  const synced = await app('app_sync_to_master', { task_id: '1', human_note: '请接着做' });
  assert.equal(synced.state, 'idle');
  for (const piece of ['task_id=1', '不需要再调用 wait', '我：先把结论写下来', '子代理：写好了', '请接着做', '改动文件']) {
    assert.ok(synced.sync_message.includes(piece), piece);
  }
  assert.equal(s.registry.getTask('1')!.unsyncedHumanFromSeq, null);

  assert.equal((await app('app_archive', { task_id: '1' })).native_synced, false);
  assert.equal((await app('app_archive', { task_id: '1', archived: false })).archived, false);
  for (const name of ['app_resume_limit', 'app_retry']) assert.equal((await call(name, { task_id: '1' })).isError, true, name);
  const gone = await app('app_delete', { task_id: '1' });
  assert.deepEqual([gone.deleted, gone.native_deleted], [true, false]);
  assert.match(gone.note, /Claude CLI 不支持单会话删除/);
  assert.equal(s.registry.getTask('1'), undefined);

  for (const out of seen) {
    assert.ok(!out.includes(owner), out.slice(0, 200));
    assert.ok(!out.includes('owner_token'), out.slice(0, 200));
    assert.ok(!out.includes(s.token), out.slice(0, 200));
  }
});

test('对话作用域、手动打开可交互、app_select_task 定位与失效 scope 保护', async (t) => {
  const s = await startTestServer(t);
  const client = await connect(t, s.dataDir, AGY);
  const spawn = async (prompt: string, name: string): Promise<string> => {
    const r = await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work\\proj', prompt, name } });
    s.adapter.last.cb.onSessionReady(s.adapter.last.generation, `sess-${name}`);
    return (JSON.parse(textOf(r)) as { owner_token: string }).owner_token;
  };
  const mine = await spawn('甲对话', 'alpha-task');
  await spawn('乙对话', 'beta-task');
  await s.settle('2');
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return { error: r.isError === true ? textOf(r) : '', data: r.structuredContent as any };
  };

  // 带 scope_id 时仍严格按对话隔离，不会误操作别的对话
  const opened = await call('open_panel', { owner_token: mine, task_id: '2' });
  assert.deepEqual([opened.data.selected_task_id, opened.data.tasks_count], [null, 1], '别人的任务选不中');
  const scope = opened.data.scope_id as string;
  const scopedSnap = await call('app_snapshot', { scope_id: scope });
  assert.deepEqual(scopedSnap.data.tasks.map((x: any) => x.task_id), ['1']);
  assert.equal(scopedSnap.data.selected_detail?.task.task_id, '1');
  for (const name of ['app_task_detail', 'app_panel_takeover', 'app_abort', 'app_delete', 'app_open_folder', 'app_recycle_idle', 'app_model_options', 'app_set_model']) {
    assert.match((await call(name, { scope_id: scope, task_id: '2' })).error, /不属于这个对话/, name);
  }
  assert.equal(s.registry.getTask('2')!.state, 'working', '带 scope 时未影响别的对话');

  // 手动通过 + / Plugins 打开（不传 scope_id）：默认直达最近活跃对话（open_panel 刚绑定的甲对话），且附带全部对话切换列表
  const manual = await call('app_snapshot', {});
  assert.equal(manual.data.scope, 'conversation');
  assert.equal(manual.data.active_scope_id, scope);
  assert.deepEqual(manual.data.tasks.map((x: any) => x.task_id), ['1']);
  assert.ok(manual.data.scopes.length >= 3, '包含甲对话、乙对话与全部子代理');
  assert.equal(manual.data.scopes.at(-1).id, 'all');
  assert.equal(manual.data.scopes.at(-1).count, 2);

  // 显式切到全部子代理（scope_id: 'all'）可看到全部任务
  const all = await call('app_snapshot', { scope_id: 'all', selected_task_id: '2' });
  assert.deepEqual([all.data.scope, all.data.tasks.length, all.data.selected_detail?.task.task_id], ['global', 2, '2']);

  // 手动打开（不带 scope_id）绝不再被只读锁死：可以直接接管、换模型、归档等
  assert.equal((await call('app_panel_takeover', { task_id: '1' })).error, '');
  assert.equal((await call('app_set_model', { task_id: '1', model: 'opus' })).error, '');
  assert.equal((await call('app_archive', { task_id: '1', archived: true })).error, '');
  assert.equal((await call('app_archive', { task_id: '1', archived: false })).error, '');

  // 内联卡点击触发 app_select_task：下一次 app_snapshot 自动消费并切到该任务所在对话及详情，再下一次不重复
  const queued = await call('app_select_task', { task_id: '#2' });
  assert.deepEqual(queued.data, { task_id: '2', queued: true });
  const afterSelect = await call('app_snapshot', { scope_id: scope });
  assert.equal(afterSelect.data.pending_select_task_id, '2');
  assert.equal(afterSelect.data.selected_detail?.task.task_id, '2');
  assert.ok(afterSelect.data.tasks.some((x: any) => x.task_id === '2'), '自动切换到任务 #2 所在对话');
  const nextSnap = await call('app_snapshot', { scope_id: scope });
  assert.equal(nextSnap.data.pending_select_task_id, undefined, 'pending_select_task_id 消费一次后清空');

  // 失效 scope_... 依然返回 expired 并拒绝越权写入
  const stale = { scope_id: 'scope_00000000000000000000000000000000' };
  const expired = await call('app_snapshot', stale);
  assert.deepEqual([expired.data.scope, expired.data.tasks], ['expired', []]);
  assert.equal((await call('app_abort', { ...stale, task_id: '1' })).error, SCOPE_EXPIRED_MESSAGE);
});

test('主控识别：按 MCP clientInfo 归类，认不出原样记下', () => {
  assert.deepEqual(
    ['Antigravity', 'claude-code', 'codex-mcp-client', 'SomethingElse', undefined].map(detectMasterHost),
    ['antigravity', 'claude', 'codex', 'somethingelse', undefined],
  );
});
