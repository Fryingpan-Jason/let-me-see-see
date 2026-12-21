// MCP Apps 条件暴露：按 initialize 能力降级、零依赖 SEP-1865 桥（card < 20KB、panel < 96KB）、
// conversation_id / conversation_title、单对话严格隔离（mode: 'conversation'）与按宿主过滤的两级对话树（mode: 'host_tree'）、
// 单次往返 app_snapshot、卡片定位 app_select_task、归属令牌零泄露。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { NOT_RUNNING_MESSAGE, SCOPE_EXPIRED_MESSAGE, detectMasterHost, formatHostName } from '../../src/mcp/server.js';
import { CODEX_SHOW_PANEL } from '../../src/mcp/tools.js';
import { deriveConversationOwnerToken } from '../../src/infra/security.js';
import { REPO_ROOT, makeDataDir } from '../helpers.js';
import { startTestServer } from '../server-harness.js';

const MCP_ENTRY = path.join(REPO_ROOT, 'dist', 'mcp', 'server.js');
const PLAIN_TOOLS = ['cancel', 'claim', 'reply', 'spawn', 'status', 'transcript', 'wait'];
const APP_TOOLS = [
  'app_check_update',
  'app_config',
  'app_dismiss_whats_new',
  'app_set_config',
  'app_model_options',
  'app_open_folder',
  'app_open_setup_window',
  'app_recycle_idle',
  'app_select_task',
  'app_set_model',
  'app_start_update',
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

async function connect(t: TestContext, dataDir: string, extensions?: Record<string, object>, name = 'lmss-test', agyPluginsDir?: string): Promise<Client> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== 'LMSS_CHILD' && k.toUpperCase() !== 'AGENTHUB_CHILD') env[k] = v;
  env.LMSS_DATA_DIR = dataDir;
  // 默认指向不存在的插件目录：结果不受本机是否装了 Antigravity 侧栏插件影响
  env.LMSS_AGY_PLUGINS_DIR = agyPluginsDir ?? path.join(dataDir, 'no-agy-plugins');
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
    await assert.rejects(client.readResource({ uri: 'ui://lmss/panel.html' }));
    for (const name of ['open_panel', 'app_snapshot', 'app_select_task', 'app_sync_to_master', 'app_delete']) {
      const r = await client.callTool({ name, arguments: { task_id: '1' } }).catch(() => ({ isError: true }));
      assert.equal(r.isError, true, name);
    }
    const spawned = await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work', prompt: '干活' } });
    assert.equal(spawned.structuredContent, undefined);
    assert.match(textOf(spawned), /owner_token/);
  }
});

const CODEX_ENTRY = {
  ui: { resourceUri: 'ui://lmss/panel.html' },
  'openai/ui': { entrypoints: [{ type: 'thread' }, { type: 'global' }], preferredModelDisplayMode: 'fullscreen' },
};

test('Codex 无界面连接（CLI、ChatGPT 找侧栏入口用的连接）：多出带侧栏入口的 open_panel 与页面资源，不暴露 app 工具', async (t) => {
  const client = await connect(t, await makeDataDir(t), undefined, 'codex-mcp-client');
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map((x) => x.name).sort(), [...PLAIN_TOOLS, 'open_panel'].sort());
  const panel = tools.find((x) => x.name === 'open_panel')!;
  assert.deepEqual(metaOf(panel), CODEX_ENTRY);
  assert.equal(panel.title, '让我看看');
  assert.deepEqual((await client.listResources()).resources.map((r) => r.uri).sort(), ['ui://lmss/card.html', 'ui://lmss/panel.html']);
  // 没有界面：open_panel 走独立小窗（Daemon 没开时如实说明）
  const opened = await client.callTool({ name: 'open_panel', arguments: {} });
  assert.equal(textOf(opened), NOT_RUNNING_MESSAGE);
  assert.equal(opened.structuredContent, undefined);
});

test('ChatGPT 桌面端：open_panel 内嵌面板带侧栏入口；按 _meta.threadId 归组并绑定本对话', async (t) => {
  const s = await startTestServer(t);
  const client = await connect(t, s.dataDir, UI, 'codex-mcp-client');
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map((x) => x.name).sort(), [...PLAIN_TOOLS, ...APP_TOOLS, 'open_panel'].sort());
  assert.deepEqual(metaOf(tools.find((x) => x.name === 'open_panel')!), CODEX_ENTRY);
  const pageMeta = async (uri: string): Promise<any> => ((await client.readResource({ uri })).contents[0] as { _meta?: unknown })._meta;
  assert.equal((await pageMeta('ui://lmss/panel.html'))['openai/ui'].preferredDisplayMode, 'fullscreen', '面板默认开成标签页');
  assert.equal((await pageMeta('ui://lmss/card.html'))['openai/widgetMinFrameHeight'], 0, '卡片不要 ChatGPT 默认的 200px 最小高度');

  // 本对话还没派过子代理：不绑定，看整棵对话树
  const empty = await client.callTool({ name: 'open_panel', arguments: {}, _meta: { threadId: 'thread-1' } });
  assert.deepEqual(empty.structuredContent, { scope_id: null, selected_task_id: null, tasks_count: 0 });

  const spawned = await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work', prompt: '干活' }, _meta: { threadId: 'thread-1' } });
  const { owner_token } = JSON.parse(textOf(spawned)) as { owner_token: string };
  assert.equal(owner_token, deriveConversationOwnerToken('thread-1'));
  assert.equal((spawned.structuredContent as { panel_url?: string }).panel_url, undefined, '卡片不再弹外部窗口');
  const page = JSON.parse(textOf(spawned)).panel_page_url;
  assert.match(page, /^http:\/\/127\.0\.0\.1:\d+\/\?host=codex&group=grp_[0-9a-f]{16}&task=1$/);
  const card = spawned.structuredContent as { panel_page_url: string; panel_host: string };
  assert.equal(card.panel_page_url, page);
  assert.equal(card.panel_host, 'codex');
  const direct = await client.callTool({ name: 'open_panel', arguments: { task_id: 1, window: false }, _meta: { threadId: 'thread-1' } });
  assert.equal(JSON.parse(textOf(direct)).panel_page_url, page);
  const plain = await connect(t, s.dataDir, undefined, 'codex-mcp-client');
  const another = await plain.callTool({ name: 'spawn', arguments: { harness: 'agy', cwd: 'D:\\work', prompt: '另一个对话' }, _meta: { threadId: 'thread-2' } });
  const otherPage = JSON.parse(textOf(another)).panel_page_url;
  assert.ok(otherPage && !otherPage.includes('own_'));
  assert.notEqual(new URL(otherPage).searchParams.get('group'), new URL(page).searchParams.get('group'));
  assert.equal((spawned.structuredContent as { show_panel?: string }).show_panel, CODEX_SHOW_PANEL);
  assert.equal((JSON.parse(textOf(spawned)) as { show_panel?: string }).show_panel, CODEX_SHOW_PANEL);
  assert.equal((spawned.structuredContent as { task_id?: string }).task_id, JSON.parse(textOf(spawned)).task_id, '卡片字段照旧');

  const opened = await client.callTool({ name: 'open_panel', arguments: {}, _meta: { threadId: 'thread-1' } });
  const bound = opened.structuredContent as { scope_id: string | null; tasks_count: number };
  assert.match(bound.scope_id ?? '', /^scope_/);
  assert.equal(bound.tasks_count, 1);

  assert.doesNotMatch(JSON.stringify(opened), /own_/, 'scope_id 由分组推出，不带令牌');

  // ChatGPT 桌面端几乎每个请求都新起一个 lmss 进程：面板随后的调用落在别的进程里，
  // 不带对话号、甚至带着别的对话号（分支对话 / 侧栏标签页），也要看到本对话的任务（#7）
  const fresh = await connect(t, s.dataDir, UI, 'codex-mcp-client');
  const scoped = { scope_id: bound.scope_id! };
  for (const meta of [undefined, { threadId: 'some-other-thread' }]) {
    const r = await fresh.callTool({ name: 'app_snapshot', arguments: scoped, ...(meta ? { _meta: meta } : {}) });
    const snap = r.structuredContent as { scope: string; tasks: Array<{ task_id: string }> };
    assert.equal(snap.scope, 'conversation', JSON.stringify(meta));
    assert.deepEqual(snap.tasks.map((x) => x.task_id), [JSON.parse(textOf(spawned)).task_id], JSON.stringify(meta));
  }
  const detail = await fresh.callTool({ name: 'app_task_detail', arguments: { ...scoped, task_id: JSON.parse(textOf(spawned)).task_id } });
  assert.notEqual(detail.isError, true);
  // 别的对话的任务仍然不让这个 scope 碰
  const other = await fresh.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work', prompt: '别的' }, _meta: { threadId: 'thread-2' } });
  const denied = await fresh.callTool({ name: 'app_task_detail', arguments: { ...scoped, task_id: JSON.parse(textOf(other)).task_id } });
  assert.equal(denied.isError, true, '跨对话的任务按不存在处理');

  // 旧版随机 scope_id（升级前开着的面板）：没有对话号仍按失效处理，带了对话号按原号认回
  const legacy = { scope_id: `scope_${'a'.repeat(32)}` };
  assert.equal(((await fresh.callTool({ name: 'app_snapshot', arguments: legacy })).structuredContent as { scope: string }).scope, 'expired');
  const restored = await fresh.callTool({ name: 'app_snapshot', arguments: legacy, _meta: { threadId: 'thread-1' } });
  assert.equal((restored.structuredContent as { tasks: unknown[] }).tasks.length, 1);
});

test('Antigravity 界面客户端：零依赖 card (< 20KB) 与 panel (< 96KB)、open_panel 带 aux_pane + global；零 innerHTML / eval / 外链', async (t) => {
  const client = await connect(t, await makeDataDir(t), AGY, 'antigravity-client');
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map((x) => x.name).sort(), [...PLAIN_TOOLS, ...APP_TOOLS, 'open_panel'].sort());
  const byName = new Map(tools.map((x) => [x.name, x]));
  assert.deepEqual(metaOf(byName.get('spawn')!), { ui: { resourceUri: 'ui://lmss/card.html' } });
  assert.deepEqual(metaOf(byName.get('open_panel')!), {
    ui: { resourceUri: 'ui://lmss/panel.html' },
    'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: '让我看看' }, { type: 'global', title: '让我看看' }] },
  });
  assert.equal((byName.get('open_panel')!.inputSchema as { required?: string[] }).required, undefined, '参数全部可选');
  for (const name of APP_TOOLS) assert.deepEqual(metaOf(byName.get(name)!), { ui: { visibility: ['app'] } }, name);

  const unscopedAlertRule = /(?:^|[{},])\s*\.alert(?=[{\s.,:>])/m;
  const stylesSource = (await readFile(path.join(REPO_ROOT, 'mcp-app', 'styles.css'), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(stylesSource, unscopedAlertRule, 'styles.css 不得存在未限定作用域的 .alert 规则（会与 .brand-badge.alert / .dot.alert 冲突）');
  assert.match(stylesSource, /\.alerts\s*>\s*\.alert\b/, 'styles.css 的提示条规则必须限定在 .alerts > .alert 内');

  const { resources } = await client.listResources();
  assert.deepEqual(resources.map((r) => r.uri).sort(), ['ui://lmss/card.html', 'ui://lmss/panel.html']);
  for (const { uri } of resources) {
    const c = (await client.readResource({ uri })).contents[0] as { mimeType?: string; text: string; _meta?: unknown };
    assert.equal(c.mimeType, 'text/html;profile=mcp-app');
    assert.deepEqual(c._meta, { ui: { prefersBorder: false } });
    const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(c.text);
    assert.ok(styleMatch, `${uri} 必须包含内联样式`);
    assert.doesNotMatch(styleMatch[1]!, unscopedAlertRule, `${uri} 编译后的 CSS 不得存在未限定作用域的 .alert 规则`);
    assert.match(c.text, /ui\/initialize/, `${uri} 内置零依赖 SEP-1865 握手`);
    assert.match(c.text, /<link rel="icon" type="image\/png" href="data:image\/png;base64,/, `${uri} 内联 V2 PNG favicon`);
    if (uri === 'ui://lmss/card.html') {
      assert.match(c.text, /app_select_task/, 'card.html 支持点击通知面板定位');
    } else {
      assert.match(styleMatch[1]!, /\.alerts\s*>\s*\.alert\b/, 'panel.html 提示条规则必须限定在 .alerts > .alert 内');
      assert.doesNotMatch(c.text, /等你同步/, '右列不再有等你同步焦虑分组');
      assert.doesNotMatch(c.text, /全局只读总览/, '移除全局只读死胡同提示');
      assert.doesNotMatch(c.text, /scope-btn|scope-pop/, '移除旧对话切换下拉菜单');
      assert.match(c.text, /当前是通过插件菜单手动打开的/, '包含手动打开模式下的同步二次确认提示');
    }
    assert.doesNotMatch(c.text, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|=Function\b/, uri);
    assert.doesNotMatch(c.text, /<script[^>]*\ssrc=|<link\b(?![^>]*\brel="icon"[^>]*\bhref="data:image\/png;base64,)|<img\b|<iframe\b|@import|url\(\s*['"]?(https?:)?\/\//, uri);
    // 去掉 ext-apps 大包后，两份 HTML 里唯一的 URL 只剩内联 SVG 的 XML 命名空间，绝不发任何外部请求
    for (const url of c.text.match(/https?:[/][/][^ "'`)<]+/g) ?? []) {
      assert.equal(url, 'http://www.w3.org/2000/svg', `${uri} 出现意外外链：${url}`);
    }
  }

  // Daemon 没开：面板照样能打开，快照优雅返回 host_tree 降级态
  const opened = await client.callTool({ name: 'open_panel', arguments: {} });
  assert.notEqual(opened.isError, true);
  assert.equal(textOf(opened), NOT_RUNNING_MESSAGE);
  assert.deepEqual(opened.structuredContent, { scope_id: null, selected_task_id: null, tasks_count: 0 });
  const snap = await client.callTool({ name: 'app_snapshot', arguments: {} });
  assert.notEqual(snap.isError, true);
  assert.deepEqual(snap.structuredContent, {
    daemon_ok: false,
    mode: 'host_tree',
    scope: 'global',
    host_name: 'Antigravity',
    error: NOT_RUNNING_MESSAGE,
  });
});

test('只声明标准 MCP Apps（Claude）：open_panel 不带面板 UI，改由 Daemon 弹独立小窗；spawn 卡片不带「打开面板」地址，只带面板页地址供提示', async (t) => {
  const opened: string[] = [];
  const s = await startTestServer(t, { openUiUrl: (u) => void opened.push(u) });
  const client = await connect(t, s.dataDir, UI, 'claude-ai');
  const tools = (await client.listTools()).tools;
  assert.equal(metaOf(tools.find((x) => x.name === 'open_panel')!), undefined);
  assert.deepEqual(metaOf(tools.find((x) => x.name === 'spawn')!), { ui: { resourceUri: 'ui://lmss/card.html' } });

  const sp = await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:/work/proj', prompt: 'hi' } });
  const card = sp.structuredContent as { task_id: string; panel_url?: string; panel_page_url?: string };
  assert.equal(card.panel_url, undefined, 'Claude 桌面拒绝本机链接：卡片不放「打开面板」按钮');
  const page = `http://127.0.0.1:${s.port}/?host=claude&task=${card.task_id}`;
  assert.equal(card.panel_page_url, page);
  assert.equal(JSON.parse(textOf(sp)).panel_page_url, page, '主控在文字结果里也看得到面板地址');
  const text = JSON.parse(textOf(sp)) as Record<string, unknown>;
  for (const key of ['task_id', 'owner_token', 'latest_seq', 'state', 'panel_page_url']) {
    assert.ok(text[key] !== undefined, key);
    assert.deepEqual((sp.structuredContent as Record<string, unknown>)[key], text[key], `只看 structuredContent 的主控也拿得到 ${key}`);
  }
  assert.match(String(text.show_panel), /built-in browser[\s\S]*panel_page_url[\s\S]*do not call open_panel/i, 'Claude 的 spawn 结果就近提醒在内置浏览器打开面板');
  assert.match(client.getInstructions() ?? '', /built-in browser[\s\S]*panel_page_url[\s\S]*bring the browser pane into view/, '服务说明进主控提示词：有内置浏览器就开在里面，并切到可见');

  const r = await client.callTool({ name: 'open_panel', arguments: { task_id: card.task_id } });
  assert.notEqual(r.isError, true);
  assert.match(textOf(r), /独立小窗/);
  assert.match(textOf(r), new RegExp(`内置浏览器[\\s\\S]*/\\?host=claude&task=${card.task_id}`), 'Claude 调 open_panel 也给出面板地址，提醒在内置浏览器打开');
  assert.equal(r.structuredContent, undefined);
  assert.deepEqual(opened, [`http://127.0.0.1:${s.port}/?host=claude&task=${card.task_id}`]);

  // 有内置浏览器的主控：window: false 只要地址、不弹窗，并让已开的面板选中任务
  const quiet = await client.callTool({ name: 'open_panel', arguments: { task_id: card.task_id, window: false } });
  assert.equal(JSON.parse(textOf(quiet)).panel_page_url, page);
  assert.equal(opened.length, 1, 'window: false 不弹窗');
  assert.equal((await s.req('POST', '/api/panel/call', { body: { name: 'app_snapshot', args: { host: 'claude' } } })).body.pending_select_task_id, card.task_id);
});

test('只声明标准 MCP Apps（Claude 以外的小窗宿主）：卡片照旧带「打开面板」地址，structuredContent 只有卡片字段', async (t) => {
  const s = await startTestServer(t, { openUiUrl: () => undefined });
  const client = await connect(t, s.dataDir, UI, 'some-other-host');
  const sp = await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:/work/proj', prompt: 'hi' } });
  const card = sp.structuredContent as Record<string, unknown>;
  assert.equal(card.panel_url, `http://127.0.0.1:${s.port}/open-panel?task=${String(card.task_id)}&host=some-other-host`);
  assert.equal(card.owner_token, undefined, '只对 Claude 把主控字段并进 structuredContent');
  assert.equal(card.latest_seq, undefined);
  assert.equal(JSON.parse(textOf(sp)).show_panel, undefined, 'show_panel 只给 Claude 与 ChatGPT 内嵌面板');
  assert.equal(card.show_panel, undefined);
  assert.ok(JSON.parse(textOf(sp)).owner_token, '文字结果照旧带令牌');
});

test('conversation_id 与 conversation_title：多次 spawn 与 open_panel 确定性归组并透传可读标题', async (t) => {
  const s = await startTestServer(t);
  const client = await connect(t, s.dataDir, AGY, 'antigravity-client');
  const convId = 'conv-uuid-1234-5678';
  const expectedOwner = deriveConversationOwnerToken(convId);
  assert.match(expectedOwner, /^own_conv_[0-9a-f]{24}$/);

  const sp1 = JSON.parse(
    textOf(
      await client.callTool({
        name: 'spawn',
        arguments: {
          harness: 'claude',
          cwd: 'D:\\work\\proj',
          prompt: '任务一',
          name: 'fix-login-bug',
          conversation_id: convId,
          conversation_title: '登录页问题排查',
        },
      }),
    ),
  ) as { task_id: string; owner_token: string };
  const sp2 = JSON.parse(
    textOf(
      await client.callTool({
        name: 'spawn',
        arguments: { harness: 'codex', cwd: 'D:\\work\\proj', prompt: '任务二', name: 'write-unit-tests', conversation_id: `  ${convId}  ` },
      }),
    ),
  ) as { task_id: string; owner_token: string };
  assert.equal(sp1.owner_token, expectedOwner);
  assert.equal(sp2.owner_token, expectedOwner);
  assert.equal(s.registry.getTask('1')!.conversationId, convId);
  assert.equal(s.registry.getTask('1')!.conversationTitle, '登录页问题排查');
  assert.equal(s.registry.getTask('2')!.conversationId, convId);

  // 另一个对话的子代理，确保不串组
  await client.callTool({ name: 'spawn', arguments: { harness: 'agy', cwd: 'D:\\work\\proj', prompt: '其他对话', name: 'other-work', conversation_id: 'conv-other' } });

  const openByConv = (await client.callTool({ name: 'open_panel', arguments: { conversation_id: convId, task_id: '2' } })).structuredContent as any;
  assert.match(openByConv.scope_id, /^scope_[0-9a-f]{16}$/);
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
  assert.match(opened.scope_id, /^scope_[0-9a-f]{16}$/);
  assert.equal((await app('open_panel', { owner_token: owner })).scope_id, opened.scope_id, '同一对话复用同一个 scope');
  scope = opened.scope_id;
  const snap = await app('app_snapshot');
  assert.deepEqual([snap.daemon_ok, snap.mode, snap.scope, snap.tasks.length], [true, 'conversation', 'conversation', 1]);
  assert.equal(snap.health.port, s.port);
  assert.equal(snap.selected_detail?.task.task_id, '1', '单次往返直接带回选中任务详情');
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
  for (const piece of ['task_id=1', '无需再 wait', '我：先把结论写下来', '它：写好了', '备注：请接着做', '改动：']) {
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

test('mode: conversation 严格单对话隔离 vs mode: host_tree 按宿主过滤两级对话树、app_select_task 与失效 scope 保护', async (t) => {
  const s = await startTestServer(t);
  const agyClient = await connect(t, s.dataDir, AGY, 'Antigravity Desktop');
  const claudeClient = await connect(t, s.dataDir, UI, 'claude-code');
  const codexClient = await connect(t, s.dataDir, UI, 'codex-mcp-client');

  const callOn = async (c: Client, name: string, args: Record<string, unknown>) => {
    const r = await c.callTool({ name, arguments: args });
    return { error: r.isError === true ? textOf(r) : '', data: r.structuredContent as any, raw: JSON.stringify(r) };
  };
  const spawnOn = async (c: Client, args: Record<string, unknown>): Promise<{ taskId: string; owner: string }> => {
    const r = await c.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work\\proj', ...args } });
    const parsed = JSON.parse(textOf(r)) as { task_id: string; owner_token: string };
    s.adapter.last.cb.onSessionReady(s.adapter.last.generation, `sess-${parsed.task_id}`);
    await s.settle(parsed.task_id);
    return { taskId: parsed.task_id, owner: parsed.owner_token };
  };

  // Antigravity 对话 A（带 conversation_title）
  const agyA1 = await spawnOn(agyClient, { prompt: '甲一', name: 'alpha-1', conversation_id: 'conv-alpha-1111', conversation_title: '重构侧边栏' });
  const agyA2 = await spawnOn(agyClient, { prompt: '甲二', name: 'alpha-2', conversation_id: 'conv-alpha-1111' });
  // Antigravity 对话 B（仅 conversation_id，无 title / owner_label）
  const agyB = await spawnOn(agyClient, { prompt: '乙一', name: 'beta-1', conversation_id: 'conv-beta-2222' });
  // 其他宿主：Claude 与 Codex（严禁出现在 Antigravity host_tree 中）
  const claudeTask = await spawnOn(claudeClient, { prompt: '克劳德', name: 'claude-work', conversation_id: 'conv-claude-1', conversation_title: 'Claude 对话' });
  const codexTask = await spawnOn(codexClient, { prompt: '科德斯', name: 'codex-work', conversation_id: 'conv-codex-1', conversation_title: 'Codex 对话' });

  // 两条历史遗留任务（无 masterHost）：一条 ownerLabel 以 Antigravity 开头（应归入 Antigravity），一条不是（应被过滤）
  const legacyAgy = await s.tm.spawn({ harness: 'claude', cwd: 'D:\\work\\proj', prompt: '旧版 agy', name: 'legacy-agy', ownerLabel: 'Antigravity Legacy' });
  const legacyOther = await s.tm.spawn({ harness: 'claude', cwd: 'D:\\work\\proj', prompt: '旧版其他', name: 'legacy-other', ownerLabel: 'Claude Legacy' });
  await s.settle(legacyOther.taskId);

  // 1) mode: 'conversation' —— 绑定对话 A 后，只返回对话 A 的 2 个任务，绝不混入其他对话
  const openedA = await callOn(agyClient, 'open_panel', { conversation_id: 'conv-alpha-1111', task_id: agyB.taskId });
  assert.deepEqual([openedA.data.selected_task_id, openedA.data.tasks_count], [null, 2], '跨对话 task_id 选不中');
  const scopeA = openedA.data.scope_id as string;
  const scopedSnap = await callOn(agyClient, 'app_snapshot', { scope_id: scopeA });
  assert.equal(scopedSnap.data.mode, 'conversation');
  assert.deepEqual(scopedSnap.data.tasks.map((x: any) => x.task_id).sort(), [agyA1.taskId, agyA2.taskId].sort());
  assert.ok([agyA1.taskId, agyA2.taskId].includes(scopedSnap.data.selected_detail?.task.task_id));
  for (const name of ['app_task_detail', 'app_panel_takeover', 'app_abort', 'app_delete', 'app_open_folder', 'app_recycle_idle', 'app_model_options', 'app_set_model']) {
    assert.match((await callOn(agyClient, name, { scope_id: scopeA, task_id: agyB.taskId })).error, /不属于这个对话/, name);
  }
  // 在单对话绑定模式下，即使其他对话发来 app_select_task，也绝不突破单对话隔离
  await callOn(agyClient, 'app_select_task', { task_id: `#${agyB.taskId}` });
  const stillIsolated = await callOn(agyClient, 'app_snapshot', { scope_id: scopeA });
  assert.equal(stillIsolated.data.mode, 'conversation');
  assert.deepEqual(stillIsolated.data.tasks.map((x: any) => x.task_id).sort(), [agyA1.taskId, agyA2.taskId].sort());
  assert.equal(stillIsolated.data.pending_select_task_id, undefined, '跨对话任务不得覆盖单对话绑定');

  // 2) mode: 'host_tree' —— 手动打开（不传 scope_id），按宿主过滤并返回两级对话树 + 单次往返 selected_detail
  // 刚才未消费的 app_select_task（指向 agyB）会在 host_tree 模式下被消费并直达 agyB
  const agyTree = await callOn(agyClient, 'app_snapshot', {});
  assert.equal(agyTree.data.mode, 'host_tree');
  assert.equal(agyTree.data.host_name, 'Antigravity');
  assert.equal(agyTree.data.pending_select_task_id, agyB.taskId);
  assert.equal(agyTree.data.selected_detail?.task.task_id, agyB.taskId);
  const agyTaskIds = agyTree.data.tasks.map((x: any) => x.task_id).sort();
  assert.deepEqual(
    agyTaskIds,
    [agyA1.taskId, agyA2.taskId, agyB.taskId, legacyAgy.taskId].sort(),
    'Antigravity 仅含本宿主与旧版 Antigravity 任务，严格排除 Claude / Codex / 其他遗留任务',
  );
  assert.ok(!agyTree.raw.includes(agyA1.owner) && !agyTree.raw.includes('owner_token'), 'conversations 与 tasks 绝不泄露 owner_token');

  // 验证 conversations[] 结构、标题回退优先级与按 latest_at 降序排列
  const convs = agyTree.data.conversations as Array<{ group_id: string; title: string; conversation_id: string | null; count: number; latest_at: string }>;
  assert.equal(convs.length, 3);
  for (let i = 1; i < convs.length; i++) {
    assert.ok(convs[i - 1]!.latest_at >= convs[i]!.latest_at, 'conversations 必须按 latest_at 降序排列');
  }
  const byTitle = new Map(convs.map((c) => [c.title, c]));
  assert.deepEqual(
    [byTitle.get('重构侧边栏')?.count, byTitle.get('重构侧边栏')?.conversation_id],
    [2, 'conv-alpha-1111'],
  );
  assert.deepEqual(
    [byTitle.get('对话 conv-bet')?.count, byTitle.get('对话 conv-bet')?.conversation_id],
    [1, 'conv-beta-2222'],
  );
  assert.deepEqual(
    [byTitle.get('Antigravity Legacy')?.count, byTitle.get('Antigravity Legacy')?.conversation_id],
    [1, null],
  );

  // 下一次 snapshot 不重复消费 pending_select_task_id
  const agyTreeNext = await callOn(agyClient, 'app_snapshot', {});
  assert.equal(agyTreeNext.data.pending_select_task_id, undefined);

  // Claude 与 Codex 客户端各自只看到自己宿主的任务
  const claudeTree = await callOn(claudeClient, 'app_snapshot', {});
  assert.deepEqual(
    [claudeTree.data.mode, claudeTree.data.host_name, claudeTree.data.tasks.map((x: any) => x.task_id)],
    ['host_tree', 'Claude', [claudeTask.taskId]],
  );
  assert.equal(claudeTree.data.conversations[0].title, 'Claude 对话');

  const codexTree = await callOn(codexClient, 'app_snapshot', {});
  assert.deepEqual(
    [codexTree.data.mode, codexTree.data.host_name, codexTree.data.tasks.map((x: any) => x.task_id)],
    ['host_tree', 'Codex', [codexTask.taskId]],
  );
  assert.equal(codexTree.data.conversations[0].title, 'Codex 对话');

  // 手动打开（不带 scope_id）保持完全可交互：接管、换模型、归档
  assert.equal((await callOn(agyClient, 'app_panel_takeover', { task_id: agyA1.taskId })).error, '');
  assert.equal((await callOn(agyClient, 'app_set_model', { task_id: agyA1.taskId, model: 'opus' })).error, '');
  assert.equal((await callOn(agyClient, 'app_archive', { task_id: agyA1.taskId, archived: true })).error, '');
  assert.equal((await callOn(agyClient, 'app_archive', { task_id: agyA1.taskId, archived: false })).error, '');

  // 同对话内的 app_select_task 在 mode: 'conversation' 下正常生效
  await callOn(agyClient, 'app_select_task', { task_id: `#${agyA2.taskId}` });
  const inConvSelect = await callOn(agyClient, 'app_snapshot', { scope_id: scopeA });
  assert.equal(inConvSelect.data.pending_select_task_id, agyA2.taskId);
  assert.equal(inConvSelect.data.selected_detail?.task.task_id, agyA2.taskId);

  // 失效 scope_... 依然返回 expired 并拒绝越权写入
  const stale = { scope_id: 'scope_00000000000000000000000000000000' };
  const expired = await callOn(agyClient, 'app_snapshot', stale);
  assert.deepEqual([expired.data.scope, expired.data.tasks], ['expired', []]);
  assert.equal((await callOn(agyClient, 'app_abort', { ...stale, task_id: agyA1.taskId })).error, SCOPE_EXPIRED_MESSAGE);
});

test('主控识别与可读宿主名：按 MCP clientInfo 归类，未知宿主回退 让我看看', () => {
  assert.deepEqual(
    ['Antigravity', 'claude-code', 'codex-mcp-client', 'dsh-mcp-client', 'SomethingElse', undefined].map(detectMasterHost),
    ['antigravity', 'claude', 'codex', 'dsh-mcp-client', 'somethingelse', undefined],
  );
  assert.deepEqual(
    ['antigravity', 'claude', 'codex', 'dsh-mcp-client', 'dsh', 'somethingelse', undefined].map(formatHostName),
    ['Antigravity', 'Claude', 'Codex', '让我看看', '让我看看', '让我看看', '让我看看'],
  );
});

test('Antigravity 已装侧栏 sidecar：open_panel 不再声明旧辅助栏入口、不带面板 UI，只提示并让侧栏选中任务', async (t) => {
  const s = await startTestServer(t);
  const plugins = path.join(s.dataDir, 'agy-plugins');
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(path.join(plugins, 'lmss', 'sidecars', 'lmss_panel'), { recursive: true });
  await writeFile(path.join(plugins, 'lmss', 'sidecars', 'lmss_panel', 'sidecar.json'), '{}');
  const client = await connect(t, s.dataDir, AGY, 'antigravity-client', plugins);
  const tools = (await client.listTools()).tools;
  const openPanel = tools.find((x) => x.name === 'open_panel')!;
  assert.equal(metaOf(openPanel), undefined, '没有 ui.resourceUri，也没有 com.google.antigravity/ui 入口');
  assert.deepEqual(metaOf(tools.find((x) => x.name === 'spawn')!), { ui: { resourceUri: 'ui://lmss/card.html' } }, '聊天卡片照旧');
  const sp = await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:/work/proj', prompt: 'hi' } });
  const taskId = (sp.structuredContent as { task_id: string; panel_url?: string }).task_id;
  assert.equal((sp.structuredContent as { panel_url?: string }).panel_url, undefined, 'Antigravity 卡片仍是点击定位侧栏，不带小窗地址');
  const r = await client.callTool({ name: 'open_panel', arguments: { task_id: taskId } });
  assert.notEqual(r.isError, true);
  assert.match(textOf(r), /侧栏的「让我看看」标签/);
  assert.equal(r.structuredContent, undefined);
  const snap = await s.req('POST', '/api/panel/call', { body: { name: 'app_snapshot', args: { host: 'antigravity' } } });
  assert.equal(snap.body.pending_select_task_id, taskId, '侧栏面板下一次快照选中它');
});
