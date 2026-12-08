// S6 HTTP / WebSocket：attach-spec、网页按钮端点、任务事件历史、WS /ws/ui（鉴权 + 脱敏推送）、WS /ws/attach（准入、确认帧、
// 防双开、断开落位、停机不改状态）、CSP 放行本机 ws。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startTestServer, type TestServer } from '../server-harness.js';

function openWs(s: TestServer, path: string, headers: Record<string, string>): Promise<{ ws?: WebSocket; status?: number; first?: any }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}${path}`, { headers });
    ws.once('unexpected-response', (_req, res) => resolve({ status: res.statusCode! }));
    ws.once('error', () => resolve({ status: -1 }));
    ws.once('open', () => {
      if (!path.startsWith('/ws/attach/')) resolve({ ws });
    });
    ws.once('message', (d) => resolve({ ws, first: JSON.parse(String(d)) }));
  });
}

async function toHandingOff(s: TestServer): Promise<string> {
  const { taskId } = await s.working();
  const h = s.adapter.last;
  h.cb.onTurnCompleted(h.generation, 'ok');
  await s.settle(taskId);
  const r = await s.req('POST', `/api/tasks/${taskId}/handoff`, { token: null, origin: s.origin, body: { detach: false } });
  assert.equal(r.status, 200, r.text);
  await s.settle(taskId);
  return taskId;
}

test('控制类端点：主令牌或同源 Origin 任一即可（MCP app_* 与网页按钮共用）；都没有则 403；状态不允许时 409', async (t) => {
  const s = await startTestServer(t);
  const { taskId } = await s.working();
  const web = { token: null, origin: s.origin };
  for (const p of ['handoff', 'handback', 'resume-limit', 'retry', 'abort']) {
    const url = `/api/tasks/${taskId}/${p}`;
    assert.equal((await s.req('POST', url, { token: 'wrong', body: {} })).status, 403, `${p}：错误令牌且缺 Origin`);
    assert.equal((await s.req('POST', url, { token: null, body: {} })).status, 403, `${p}：缺 Origin`);
    assert.equal((await s.req('POST', url, { token: null, origin: 'http://evil.com', body: {} })).status, 403, p);
  }
  assert.equal(s.registry.getTask(taskId)!.state, 'working', '被拒的请求什么都没改');
  assert.equal((await s.req('POST', `/api/tasks/${taskId}/handback`, { ...web, body: {} })).status, 409, 'working 不能交还');
  assert.equal((await s.req('POST', `/api/tasks/${taskId}/handback`, { ...web, body: { human_note: 5 } })).status, 400);
  assert.equal((await s.req('POST', `/api/tasks/${taskId}/handback`, { body: {} })).status, 409, '只带主令牌同样通过鉴权');
  const ab = await s.req('POST', `/api/tasks/${taskId}/abort`, web);
  assert.deepEqual(ab.body, { task_id: taskId, state: 'idle' });
  const hd = await s.req('POST', `/api/tasks/${taskId}/handoff`, { ...web, body: { detach: true } });
  assert.deepEqual(hd.body, { task_id: taskId, state: 'handing_off', detach_mode: true });
  for (const p of ['resume-limit', 'retry']) {
    assert.equal((await s.req('POST', `/api/tasks/${taskId}/${p}`, web)).status, 409, p);
  }
});

test('attach-spec：只认 Bearer；不在接手中 409；接手中返回 snake_case 规格', async (t) => {
  const s = await startTestServer(t);
  const { taskId } = await s.working();
  assert.equal((await s.req('GET', `/api/tasks/${taskId}/attach-spec`)).status, 409);
  const id = await toHandingOff(s);
  assert.equal((await s.req('GET', `/api/tasks/${id}/attach-spec`, { token: null, origin: s.origin })).status, 401, '浏览器通道不能取 attach-spec');
  const r = await s.req('GET', `/api/tasks/${id}/attach-spec`);
  assert.deepEqual(r.body, { task_id: id, cwd: 'd:\\work\\proj', exe: 'C:\\fake\\claude.exe', args: ['--resume', `sess-${id}`], env_extra: { AGENTHUB_CHILD: '1' } });
});

test('任务事件历史：GET /api/tasks/:id/events 返回该任务事件（视图不含 owner_token）', async (t) => {
  const s = await startTestServer(t);
  const { taskId, ownerToken } = await s.working();
  s.adapter.last.cb.onTurnCompleted(s.adapter.last.generation, '完成');
  await s.settle(taskId);
  const r = await s.req('GET', `/api/tasks/${taskId}/events`, { token: null });
  assert.deepEqual(r.body.events.map((e: any) => [e.type, e.reply_text]), [['turn_completed', '完成']]);
  assert.ok(!r.text.includes(ownerToken));
});

test('WS /ws/ui：缺 / 错误 Origin 与伪造 Host 一律拒绝；同源免登录即连，实时推送且绝不泄露 owner_token', async (t) => {
  const s = await startTestServer(t);
  assert.equal((await openWs(s, '/ws/ui', { Origin: 'http://evil.com' })).status, 403);
  assert.equal((await openWs(s, '/ws/ui', {})).status, 403, 'WS 握手强制要求 Origin');
  assert.equal((await openWs(s, '/ws/ui', { Authorization: `Bearer ${s.token}` })).status, 403, '主令牌也代替不了 Origin');
  assert.equal((await openWs(s, '/ws/ui', { Origin: s.origin, Host: 'evil.com' })).status, 403);
  const { ws } = await openWs(s, '/ws/ui', { Origin: s.origin });
  assert.ok(ws);
  const got: string[] = [];
  ws.on('message', (d) => got.push(String(d)));
  const { taskId, ownerToken } = await s.working();
  s.adapter.last.cb.onActivity(s.adapter.last.generation, '调用工具 Edit', 'Edit', 'started');
  s.adapter.last.cb.onTurnCompleted(s.adapter.last.generation, '好了');
  await s.settle(taskId);
  await new Promise((r) => setTimeout(r, 100));
  const kinds = got.map((m) => JSON.parse(m).kind);
  assert.ok(kinds.includes('task_updated') && kinds.includes('hub_event') && kinds.includes('activity'), kinds.join(','));
  assert.ok(got.every((m) => !m.includes(ownerToken) && !m.includes('owner_token') && !m.includes('ownerToken')), '推送不得含 owner_token');
  const upd = JSON.parse(got.find((m) => JSON.parse(m).kind === 'task_updated')!);
  assert.equal(upd.task.display_id, `#${taskId}`);
  ws.close();
});

test('WS /ws/attach：Bearer 必需；不可准入 409；接手中先收 accepted 确认帧并转 takeover；第二个连接 409；断开 → takeover_done', async (t) => {
  const s = await startTestServer(t);
  const { taskId: idleId } = await s.working();
  const auth = { Authorization: `Bearer ${s.token}` };
  assert.equal((await openWs(s, `/ws/attach/${idleId}`, {})).status, 401);
  assert.equal((await openWs(s, `/ws/attach/${idleId}`, { Origin: s.origin })).status, 401, '浏览器通道进不了 attach');
  assert.equal((await openWs(s, `/ws/attach/${idleId}`, auth)).status, 409);

  const id = await toHandingOff(s);
  assert.deepEqual(s.launched, [id]);
  const first = await openWs(s, `/ws/attach/${id}`, auth);
  assert.deepEqual(first.first, { type: 'accepted', task_id: id });
  await s.settle(id);
  assert.equal(s.registry.getTask(id)!.state, 'takeover');
  assert.equal((await openWs(s, `/ws/attach/${id}`, auth)).status, 409, '防双开');
  first.ws!.close();
  await new Promise((r) => setTimeout(r, 100));
  await s.settle(id);
  assert.equal(s.registry.getTask(id)!.state, 'takeover_done');
});

test('WS /ws/attach 竞态：落盘期间客户端已断开 → 就地补断开处理，attachConnId 不泄漏', async (t) => {
  const s = await startTestServer(t);
  const id = await toHandingOff(s);
  const original = s.tm.onAttachConnected.bind(s.tm);
  let connected!: () => void;
  const connectedDone = new Promise<void>((r) => (connected = r));
  s.tm.onAttachConnected = async (taskId: string, connId: string) => {
    await new Promise((r) => setTimeout(r, 150)); // 模拟落盘慢
    await original(taskId, connId);
    connected();
  };
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws/attach/${id}`, { headers: { Authorization: `Bearer ${s.token}` } });
  await new Promise<void>((r) => ws.once('open', () => r()));
  ws.terminate(); // 确认帧到达前就断开
  await connectedDone;
  await new Promise((r) => setTimeout(r, 100));
  await s.settle(id);
  assert.equal(s.registry.getTask(id)!.state, 'takeover_done', '不会卡在 takeover');
  await s.tm.handoff(id, false);
  await s.settle(id);
  assert.equal(await s.tm.canAcceptAttach(id), true, 'connId 没有泄漏，再次接手能连上');
});

test('停机关闭 WebSocket：attach 被断开但任务保持 takeover（原生终端仍在，下次启动进入重连窗口）', async (t) => {
  const s = await startTestServer(t);
  const id = await toHandingOff(s);
  const { ws } = await openWs(s, `/ws/attach/${id}`, { Authorization: `Bearer ${s.token}` });
  await s.settle(id);
  const closed = new Promise<number>((r) => ws!.once('close', (code) => r(code)));
  s.server.closeWebSockets();
  assert.equal(await closed, 1001);
  await new Promise((r) => setTimeout(r, 100));
  await s.settle(id);
  assert.equal(s.registry.getTask(id)!.state, 'takeover');
  assert.equal((await openWs(s, `/ws/attach/${id}`, { Authorization: `Bearer ${s.token}` })).status, 503, '停机中拒绝新连接');
});

test('静态页 CSP 显式放行本机 ws://127.0.0.1 与 ws://localhost', async (t) => {
  const s = await startTestServer(t);
  const r = await s.req('GET', '/', { token: null });
  assert.equal(r.status, 200);
  const csp = String(r.headers['content-security-policy']);
  assert.match(csp, new RegExp(`connect-src 'self' ws://127\\.0\\.0\\.1:${s.port} ws://localhost:${s.port}`));
});
