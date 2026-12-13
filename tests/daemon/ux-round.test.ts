// 体验优化：spawn 自动打开状态页、effort 透传、
// MCP 描述速查与等待纪律、Daemon 未运行提示、rundll32 打开浏览器。全部注入假函数，绝不真弹浏览器。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startTestServer } from '../server-harness.js';
import { openPanelWindow, openUrlInBrowser, resolveDefaultBrowserExe } from '../../src/infra/win-process.js';
import { NOT_RUNNING_MESSAGE, TOOL_DESCRIPTIONS } from '../../src/mcp/server.js';
import { DEFAULT_CONFIG } from '../../src/shared/types.js';

const spawnBody = (extra: Record<string, unknown> = {}) => ({ body: { harness: 'claude', cwd: 'D:\\work', prompt: 'x', ...extra } });

test('spawn 自动打开状态页：没有浏览器连着时直接打开纯净地址；10 秒内不重复', async (t) => {
  const opened: string[] = [];
  const s = await startTestServer(t, { openUiUrl: (u) => void opened.push(u) });
  await s.req('PATCH', '/api/config', { token: null, origin: s.origin, body: { autoOpenUiOnSpawn: true } });
  const r1 = await s.req('POST', '/api/tasks', spawnBody());
  assert.equal(r1.status, 200);
  assert.equal(r1.body.status_url, `http://127.0.0.1:${s.port}/`);
  assert.deepEqual(opened, [`http://127.0.0.1:${s.port}/`], '不带任何登录码');
  await s.req('POST', '/api/tasks', spawnBody());
  assert.equal(opened.length, 1, '10 秒内连着两次 spawn 只弹一次');
});

test('spawn 自动打开状态页：已有浏览器连着 / 开关关闭 / 打开失败时都不弹，且 spawn 照常成功', async (t) => {
  const opened: string[] = [];
  let fail = false;
  let attempts = 0;
  const s = await startTestServer(t, {
    openUiUrl: (u) => {
      attempts += 1;
      if (fail) throw new Error('rundll32 不存在');
      opened.push(u);
    },
  });
  const web = { token: null, origin: s.origin };
  await s.req('PATCH', '/api/config', { ...web, body: { autoOpenUiOnSpawn: true } });
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws/ui`, { headers: { Origin: s.origin } });
  await new Promise<void>((r) => ws.once('open', () => r()));
  assert.equal((await s.req('POST', '/api/tasks', spawnBody())).status, 200);
  assert.equal(opened.length, 0, '已有浏览器连着状态页：不弹');
  ws.close();
  await new Promise((r) => setTimeout(r, 100));

  const off = await s.req('PATCH', '/api/config', { ...web, body: { autoOpenUiOnSpawn: false } });
  assert.equal(off.body.autoOpenUiOnSpawn, false);
  assert.equal((await s.req('POST', '/api/tasks', spawnBody())).status, 200);
  assert.equal(opened.length, 0, '开关关闭：不弹');

  await s.req('PATCH', '/api/config', { ...web, body: { autoOpenUiOnSpawn: true } });
  fail = true;
  const r = await s.req('POST', '/api/tasks', spawnBody());
  assert.equal(r.status, 200, '打开浏览器失败绝不影响 spawn');
  assert.equal(r.body.task_id, '3');
  assert.equal(attempts, 1, '确实尝试打开过（失败被吞掉），前两次按条件跳过');
});

test('默认配置下 spawn 不弹页；没有注入 openUiUrl（测试 / 非 Windows）时打开开关也不尝试弹窗', async (t) => {
  const opened: string[] = [];
  const s = await startTestServer(t, { openUiUrl: (u) => void opened.push(u) });
  assert.equal((await s.req('POST', '/api/tasks', spawnBody())).status, 200);
  assert.equal(opened.length, 0);
  const bare = await startTestServer(t);
  await bare.req('PATCH', '/api/config', { token: null, origin: bare.origin, body: { autoOpenUiOnSpawn: true } });
  assert.equal((await bare.req('POST', '/api/tasks', spawnBody())).status, 200);
});

test('effort：经 POST /api/tasks 透传到任务卡片、适配器启动参数与任务视图；格式不对 400', async (t) => {
  const s = await startTestServer(t);
  const r = await s.req('POST', '/api/tasks', spawnBody({ model: 'opus', effort: 'Medium' }));
  assert.equal(r.status, 200);
  assert.equal(s.adapter.last.opts.effort, 'medium', '统一小写');
  assert.equal(s.adapter.last.opts.model, 'opus');
  const v = await s.req('GET', `/api/tasks?task_id=${r.body.task_id}`);
  assert.equal(v.body.tasks[0].effort, 'medium');
  assert.equal((await s.req('POST', '/api/tasks', spawnBody({ effort: 'high; rm -rf' }))).status, 400);
  const none = await s.req('POST', '/api/tasks', spawnBody());
  assert.equal((await s.req('GET', `/api/tasks?task_id=${none.body.task_id}`)).body.tasks[0].effort, null);
});

test('openUrlInBrowser：经 System32\\rundll32.exe url.dll,FileProtocolHandler 打开（不经 cmd / explorer）；非本机地址拒绝', () => {
  const calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
  const fakeSpawn = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
    calls.push({ cmd, args, opts });
    return { unref: () => undefined };
  }) as unknown as typeof import('node:child_process').spawn;
  const url = 'http://127.0.0.1:43900/';
  openUrlInBrowser(url, fakeSpawn);
  const sysRoot = process.env.SystemRoot ?? 'C:\\Windows';
  assert.equal(calls[0]!.cmd.toLowerCase(), `${sysRoot}\\System32\\rundll32.exe`.toLowerCase());
  assert.deepEqual(calls[0]!.args, ['url.dll,FileProtocolHandler', url]);
  assert.equal(calls[0]!.opts.detached, true);
  for (const bad of ['http://evil.com/', 'https://127.0.0.1:43900/', 'http://127.0.0.1:43900/x"&calc', 'file:///C:/Windows', 'http://localhost:43900/a b']) {
    assert.throws(() => openUrlInBrowser(bad, fakeSpawn), /只允许打开本机状态页地址/, bad);
  }
  assert.equal(calls.length, 1, '被拒的地址绝不 spawn');
});

test('openPanelWindow：默认浏览器是 Chromium 系就用 --app 独立小窗，Firefox 等退回普通打开；非本机地址拒绝', () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const fakeSpawn = ((cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    return { unref: () => undefined };
  }) as unknown as typeof import('node:child_process').spawn;
  const url = 'http://127.0.0.1:43900/?host=claude&task=7';
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  assert.equal(openPanelWindow(url, { spawnFn: fakeSpawn, browserExe: chrome }), 'app');
  assert.equal(calls[0]!.cmd, chrome);
  assert.equal(calls[0]!.args[0], `--app=${url}`);
  assert.equal(openPanelWindow(url, { spawnFn: fakeSpawn, browserExe: 'C:\\Program Files\\Mozilla Firefox\\firefox.exe' }), 'browser');
  assert.equal(openPanelWindow(url, { spawnFn: fakeSpawn, browserExe: null }), 'browser');
  assert.deepEqual(calls.slice(1).map((c) => c.args[0]), ['url.dll,FileProtocolHandler', 'url.dll,FileProtocolHandler']);
  assert.throws(() => openPanelWindow('http://evil.com/', { spawnFn: fakeSpawn, browserExe: chrome }), /只允许打开本机状态页地址/);
  assert.equal(calls.length, 3);
});

test('resolveDefaultBrowserExe：先读 UserChoiceLatest（新版 Windows）再读 UserChoice，按 ProgId 找 open 命令里的 exe', () => {
  const reg: Record<string, string> = {
    'https\\UserChoiceLatest\\ProgId': '    ProgId    REG_SZ    ChromeHTML\r\n',
    'https\\UserChoice': '    ProgId    REG_SZ    MSEdgeHTM\r\n',
    'HKCR\\ChromeHTML\\shell\\open\\command': '    (Default)    REG_SZ    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --single-argument %1\r\n',
  };
  const query = (args: string[]): string => {
    const hit = Object.keys(reg).find((k) => args[1]!.endsWith(k));
    if (!hit) throw new Error('not found');
    return reg[hit]!;
  };
  assert.equal(resolveDefaultBrowserExe(query), 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
  delete reg['https\\UserChoiceLatest\\ProgId'];
  assert.equal(resolveDefaultBrowserExe(query), null, '旧位置的 Edge 找不到 open 命令时返回 null，不乱猜');
  assert.equal(resolveDefaultBrowserExe(() => { throw new Error('x'); }), null);
});

test('MCP 文案：spawn 带实时模型清单、三档难度选型与“禁止联网查”，不再要求模型传 conversation_id；保底 wait 写明默认 45 秒、上限 50 秒、still_running 原样重调；未运行提示要求用户在独立终端启动', () => {
  const spawn = TOOL_DESCRIPTIONS.spawn;
  for (const s of [
    '- claude',
    '- codex:',
    '- agy',
    'Simple',
    'Standard',
    'Complex',
    'ALWAYS pass `model` and `effort`',
    'do NOT omit them',
    'do NOT web-search models or inspect CLI configs',
    'keep `fast` false unless asked',
    'opus',
    'gpt-6-luna',
    'gemini-4-hydrogen-',
    'gemini-4-carbon-',
    'fix-login-bug',
    '55 minutes',
  ]) {
    assert.ok(spawn.includes(s), `spawn 描述应含 ${s}`);
  }
  assert.doesNotMatch(spawn, /deepseek-flash|\bdsh\b/i, 'spawn 文案不含已移除的 DSH');
  assert.doesNotMatch(spawn, /conversation_id/, '对话号由宿主 _meta 自动带来，不再要求模型传');
  const wait = TOOL_DESCRIPTIONS.wait;
  for (const s of ['defaults to 45 (max 50)', '`still_running`', 'same `after_seq`']) assert.ok(wait.includes(s), `wait 描述应含 ${s}`);
  assert.match(NOT_RUNNING_MESSAGE, /请让用户双击打开「让我看看」\(lmss\.exe\) 启动后台服务/);
  assert.match(NOT_RUNNING_MESSAGE, /不要在主控的沙箱命令框里直接启动/);
});

test('配置：自动弹页与开机自启默认都关', () => {
  assert.equal(DEFAULT_CONFIG.autoOpenUiOnSpawn, false);
  assert.equal(DEFAULT_CONFIG.launchAtLogin, false);
});
