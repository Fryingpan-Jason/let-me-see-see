// 路线 B：Daemon 直接托管的独立网页面板——GET /panel（首屏快照内嵌 + CSP 哈希）与 POST /api/panel/call（app_* 分发、同源鉴权）。

import { test } from 'node:test';
import { ownerGroupOf } from '../../src/infra/security.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { makeTempDir } from '../helpers.js';
import { createHash } from 'node:crypto';
import { startTestServer, type TestServer } from '../server-harness.js';

/** 浏览器同源调用：不带主令牌，只带同源 Origin。 */
const call = (s: TestServer, name: string, args: Record<string, unknown> = {}, origin = s.origin) =>
  s.req('POST', '/api/panel/call', { token: null, origin, body: { name, args } });

test('面板按回合获取双向附件，只接受已记录的引用，普通快照不带图片', async (t) => {
  const s = await startTestServer(t);
  const cwd = await makeTempDir(t);
  const png = await readFile('assets/icon-64.png');
  await writeFile(path.join(cwd, 'in.png'), png);
  const { taskId } = await s.working(cwd);
  const h = s.adapter.last;
  const prefix = '.local/lmss/references/' + taskId + '/';
  await mkdir(path.join(cwd, prefix), { recursive: true });
  await writeFile(path.join(cwd, prefix, 'out.png'), png);
  await writeFile(path.join(cwd, prefix, 'result.txt'), 'abc');
  h.cb.onTurnCompleted(h.generation, 'LMSS_IMAGE: ' + prefix + 'out.png\nLMSS_FILE: ' + prefix + 'result.txt', 'success');
  await s.settle(taskId);
  const media = (media_turn: string, extra = {}) => call(s, 'app_task_detail', { task_id: taskId, media_turn, ...extra });
  assert.equal((await media('../in.png')).status, 404);
  assert.equal((await media('turn-1', { owner_group: ownerGroupOf('wrong') })).status, 404);
  const reply = await media('turn-1');
  assert.equal(reply.body.image_attachments[0].data, png.toString('base64'));
  assert.equal(reply.body.reference_files[0].size, 3);
  const send = (file: string) => call(s, 'app_human_turn', { task_id: taskId, message: '请对比图片', attachments: [file] });
  assert.equal((await send('../outside.png')).status, 400);
  assert.equal((await send('in.png')).status, 200);
  assert.equal((await media('input:turn-2')).body.image_attachments[0].data, png.toString('base64'));
  assert.equal((await media('turn-2')).status, 404);
  const snap = await call(s, 'app_snapshot', { selected_task_id: taskId });
  assert.ok(!snap.text.includes(png.toString('base64')));
  assert.equal(s.adapter.last.images.length, 1);
});

test('GET /panel：免登录可开，首屏快照写进页面，CSP 只按哈希放行自带模块脚本', async (t) => {
  const s = await startTestServer(t);
  const { taskId } = await s.working();
  const r = await s.req('GET', `/panel?task=${taskId}`, { token: null });
  assert.equal(r.status, 200, r.text);
  assert.match(String(r.headers['content-type']), /text\/html/);
  assert.equal(r.headers['x-frame-options'], 'DENY', '面板原页禁止被任意 iframe 直接嵌入');

  const boot = /<script type="application\/json" id="lmss-boot">([\s\S]*?)<\/script>/.exec(r.text);
  assert.ok(boot, '页面里有首屏快照数据块');
  const snap = JSON.parse(boot[1]!);
  assert.equal(snap.daemon_ok, true);
  assert.equal(snap.mode, 'host_tree');
  assert.deepEqual(snap.tasks.map((x: { task_id: string }) => x.task_id), [taskId]);
  assert.equal(snap.selected_detail.task.task_id, taskId);
  assert.ok(!boot[1]!.includes('owner_token'), '快照不带归属令牌');

  const mod = /<script type="module">([\s\S]*?)<\/script>/.exec(r.text)!;
  const hash = createHash('sha256').update(mod[1]!, 'utf8').digest('base64');
  const csp = String(r.headers['content-security-policy']);
  assert.ok(csp.includes(`script-src 'sha256-${hash}'`), csp);
  assert.ok(csp.includes("connect-src 'self'"));
  assert.ok(csp.includes("frame-ancestors 'none'"), '禁止任何来源经 iframe 直接嵌入');
  assert.ok(!/frame-ancestors[^;]*(\*|https?:|'self'|dsh-app)/.test(csp), '不放行任何外部来源');

  assert.equal((await s.req('GET', '/panel', { token: null, origin: 'http://evil.example' })).status, 403, '带了外站 Origin 的 GET 也拒');
});

test('首页 / 就是面板（托盘双击、lmss ui 打开它）；自带 V2 PNG favicon 与 /favicon.ico；旧状态页已删除', async (t) => {
  const s = await startTestServer(t);
  const home = await s.req('GET', '/', { token: null });
  assert.equal(home.status, 200);
  assert.match(home.text, /id="lmss-boot"/);
  assert.match(home.text, /<link rel="icon" type="image\/png" href="data:image\/png;base64,/);
  const ico = await s.req('GET', '/favicon.ico', { token: null });
  assert.equal(ico.status, 200);
  assert.equal(ico.headers['content-type'], 'image/x-icon');
  for (const p of ['/legacy', '/index.html', '/app.js', '/styles.css']) {
    assert.equal((await s.req('GET', p, { token: null })).status, 404, p);
  }
});

test('新面板开着（刚打开或在轮询）时 spawn 不再自动弹页', async (t) => {
  const opened: string[] = [];
  const s = await startTestServer(t, { openUiUrl: (u) => void opened.push(u) });
  await s.req('PATCH', '/api/config', { token: null, origin: s.origin, body: { autoOpenUiOnSpawn: true } });
  assert.equal((await call(s, 'app_snapshot')).status, 200);
  assert.equal((await s.req('POST', '/api/tasks', { body: { harness: 'claude', cwd: 'D:/work', prompt: 'x' } })).status, 200);
  assert.deepEqual(opened, []);
});

test('面板设置：只读写开放的 7 项，越界值被拒，其余配置不暴露', async (t) => {
  const s = await startTestServer(t);
  const got = await call(s, 'app_config');
  assert.equal(got.status, 200, got.text);
  assert.deepEqual(Object.keys(got.body).sort(), ['authWrapperPrompt', 'autoCheckUpdates', 'autoOpenUiOnSpawn', 'autoRoundLimit', 'idleRecycleMinutes', 'launchAtLogin', 'watchdogMinutes']);
  assert.equal(got.body.autoCheckUpdates, true);
  const set = await call(s, 'app_set_config', { watchdogMinutes: 9, autoRoundLimit: 3, autoCheckUpdates: false, port: 1 });
  assert.equal(set.status, 200, set.text);
  assert.equal(set.body.watchdogMinutes, 9);
  assert.equal(set.body.autoCheckUpdates, false);
  assert.equal(set.body.port, undefined);
  assert.notEqual((await s.req('GET', '/api/config', { token: null })).body.port, 1, '面板改不了端口');
  assert.equal((await call(s, 'app_set_config', { watchdogMinutes: 0 })).status, 400);
});

test('开面板小窗：同宿主面板开着就只让它选中、不再开新窗；3 秒节流；/open-panel 只接受顶层导航', async (t) => {
  const opened: string[] = [];
  const s = await startTestServer(t, { openUiUrl: (u) => void opened.push(u) });
  const spawned = await s.req('POST', '/api/tasks', { body: { harness: 'claude', cwd: 'D:/work/proj', prompt: 'x', master_host: 'claude' } });
  const a = { taskId: String(spawned.body.task_id) };
  const open = (body: Record<string, unknown>) => s.req('POST', '/api/panel/open', { body });

  assert.equal((await open({ task_id: a.taskId, host: 'claude' })).body.result, 'opened');
  assert.deepEqual(opened, [`http://127.0.0.1:${s.port}/?host=claude&task=${a.taskId}`]);
  assert.equal((await open({ host: 'codex' })).body.result, 'throttled', '3 秒内不再开第二个窗');
  assert.equal((await s.req('POST', '/api/panel/open', { token: null, origin: s.origin, body: {} })).status, 401, '浏览器不能调');

  // 小窗加载后在刷新：再点只让它选中
  assert.equal((await call(s, 'app_snapshot', { host: 'claude' })).status, 200);
  assert.equal((await open({ task_id: a.taskId, host: 'claude' })).body.result, 'reused');
  assert.equal((await call(s, 'app_snapshot', { host: 'claude' })).body.pending_select_task_id, a.taskId);
  assert.equal(opened.length, 1);

  // 聊天卡片经宿主打开的地址：顶层导航可以，<img> 等子资源不行
  const img = await s.req('GET', `/open-panel?task=${a.taskId}&host=claude`, { token: null, headers: { 'Sec-Fetch-Dest': 'image' } });
  assert.equal(img.status, 403);
  const nav = await s.req('GET', `/open-panel?task=${a.taskId}&host=claude`, { token: null, headers: { 'Sec-Fetch-Dest': 'document' } });
  assert.equal(nav.status, 200);
  assert.match(nav.text, /独立小窗打开/);
  assert.match(String(nav.headers['content-security-policy']), /default-src 'none'/);
  assert.equal((await s.req('GET', '/open-panel', { token: null, host: 'evil.example' })).status, 403, 'Host 不在白名单');
});

test('app_select_task：下一次快照选中该任务并带 pending_select_task_id，只生效一次', async (t) => {
  const s = await startTestServer(t);
  const a = await s.working();
  await s.working();
  assert.equal((await call(s, 'app_select_task', { task_id: a.taskId })).status, 200);
  const first = await call(s, 'app_snapshot', { selected_task_id: '2' });
  assert.equal(first.body.pending_select_task_id, a.taskId);
  assert.equal(first.body.selected_detail.task.task_id, a.taskId);
  const second = await call(s, 'app_snapshot', { selected_task_id: '2' });
  assert.equal(second.body.pending_select_task_id, undefined);
  assert.equal(second.body.selected_detail.task.task_id, '2');
});

test('POST /api/panel/call：浏览器必须同源 Origin；主令牌照样可用；未知操作 404', async (t) => {
  const s = await startTestServer(t);
  await s.working();
  assert.equal((await call(s, 'app_snapshot', {}, 'http://evil.example')).status, 403);
  assert.equal((await s.req('POST', '/api/panel/call', { token: null, body: { name: 'app_snapshot' } })).status, 403, '没 Origin 也没令牌');
  assert.equal((await s.req('POST', '/api/panel/call', { body: { name: 'app_snapshot', args: {} } })).status, 200, '主令牌');
  const bad = await call(s, 'constructor');
  assert.equal(bad.status, 404);
  assert.match(bad.body.error, /没有这个面板操作/);

  const snap = await call(s, 'app_snapshot', { host: 'codex' });
  assert.equal(snap.status, 200, snap.text);
  assert.equal(snap.body.host_name, 'Codex');
  assert.deepEqual(snap.body.tasks, [], '按宿主过滤：这条任务没有 master_host，不属于 codex');
});

test('内置浏览器：首屏、轮询和直接操作限定在当前宿主与对话，拒绝旧任务行和错误分组', async (t) => {
  const s = await startTestServer(t);
  const spawn = async (host: string, conversation: string) => (await s.req('POST', '/api/tasks', {
    body: { harness: 'claude', master_host: host, conversation_id: conversation, prompt: '检查 ' + conversation, cwd: 'D:/work' },
  })).body;
  const first = await spawn('codex', 'a');
  const second = await spawn('codex', 'a');
  const other = await spawn('codex', 'b');
  const otherHost = await spawn('claude', 'a');
  const group = ownerGroupOf(first.owner_token);
  const scope = { host: 'codex', owner_group: group };
  await call(s, 'app_select_task', { host: 'codex', task_id: other.task_id });
  const r = await s.req('GET', '/?host=codex&group=' + group + '&task=' + first.task_id, { token: null });
  const boot = /id="lmss-boot">([\s\S]*?)<\/script>/.exec(r.text)![1]!;
  const snap = JSON.parse(boot);
  assert.equal(snap.mode, 'conversation');
  assert.equal(snap.selected_detail.task.task_id, first.task_id);
  assert.deepEqual(snap.tasks.map((v: any) => v.task_id).sort(), [first.task_id, second.task_id]);
  assert.ok(!boot.includes('检查 b') && !boot.includes('owner_token'));
  const refreshed = await call(s, 'app_snapshot', { ...scope, selected_task_id: other.task_id });
  assert.equal(refreshed.body.tasks.length, 2);
  assert.notEqual(refreshed.body.selected_detail.task.task_id, other.task_id);
  assert.equal((await call(s, 'app_snapshot', { ...scope, owner_group: '' })).status, 400);
  for (const id of [other.task_id, otherHost.task_id]) {
    for (const name of ['app_task_detail', 'app_abort', 'app_human_turn', 'app_delete']) {
      assert.equal((await call(s, name, { ...scope, task_id: id, message: '不要送出' })).status, 404);
    }
  }
  assert.equal((await call(s, 'app_task_detail', { ...scope, task_id: first.task_id })).status, 200);
});

test('POST /api/panel/call：详情 → 接手 → 插话 → 同步给主控 → 停下，全程不经 MCP', async (t) => {
  const s = await startTestServer(t);
  const { taskId } = await s.working();

  const detail = await call(s, 'app_task_detail', { task_id: taskId });
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.body.task.task_id, taskId);

  const take = await call(s, 'app_panel_takeover', { task_id: `#${taskId}` });
  assert.equal(take.status, 200, take.text);
  assert.equal(take.body.state, 'takeover_done');
  await s.settle(taskId);

  const turn = await call(s, 'app_human_turn', { task_id: taskId, message: '换成方案 B' });
  assert.equal(turn.status, 200, turn.text);
  assert.equal(turn.body.state, 'working');
  assert.deepEqual(s.adapter.last.sent.at(-1), '换成方案 B');
  assert.equal((await call(s, 'app_human_turn', { task_id: taskId })).status, 400, '缺 message');

  const abort = await call(s, 'app_abort', { task_id: taskId });
  assert.equal(abort.status, 200, abort.text);
  await s.settle(taskId);

  const sync = await call(s, 'app_sync_to_master', { task_id: taskId });
  assert.equal(sync.status, 200, sync.text);
  assert.equal(typeof sync.body.sync_message, 'string');
  assert.ok(sync.body.sync_message.length > 0);
});

test('面板增量详情的线上格式：带 timeline_key 与 turns_from；已持有前缀参数不全或不合法时回完整时间线', async (t) => {
  const s = await startTestServer(t);
  const { taskId } = await s.working();
  const full = await call(s, 'app_task_detail', { task_id: taskId });
  assert.equal(full.status, 200, full.text);
  assert.equal(full.body.turns_from, 0);
  assert.equal(typeof full.body.timeline_key, 'string');
  const n = full.body.turns.length;
  for (const bad of [{ known_turns: 1 }, { known_timeline: full.body.timeline_key, known_turns: 'x', known_turn_id: 'turn-1' }, { known_timeline: full.body.timeline_key, known_turns: -1, known_turn_id: 'turn-1' }]) {
    const r = await call(s, 'app_task_detail', { task_id: taskId, ...bad });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.turns_from, 0);
    assert.equal(r.body.turns.length, n);
  }
  const rest = await s.req('GET', `/api/tasks/${taskId}/panel-detail?known_timeline=${full.body.timeline_key}&known_turns=1&known_turn_id=turn-1`);
  assert.equal(rest.status, 200, rest.text);
  assert.equal(rest.body.turns_from, 0, '只有一个回合：永远整份发');
  const snap = await call(s, 'app_snapshot', { selected_task_id: taskId, known_timeline: 'tl_x', known_turns: 1, known_turn_id: 'turn-1' });
  assert.equal(snap.status, 200, snap.text);
  assert.equal(snap.body.selected_detail.turns_from, 0);
});
