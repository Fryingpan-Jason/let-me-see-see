import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JsonRpcPeer, RpcError } from '../../src/shared/protocol-utils.js';

function make(jsonrpc: boolean, onRequest?: (m: string, p: unknown) => unknown) {
  const sent: any[] = [];
  const notes: Array<[string, unknown]> = [];
  const peer = new JsonRpcPeer((line) => sent.push(JSON.parse(line)), { jsonrpc, onNotification: (m, p) => notes.push([m, p]), ...(onRequest ? { onRequest } : {}) });
  return { peer, sent, notes };
}

test('请求 / 响应按 id 配对；Codex 模式不带 jsonrpc 字段，ACP 模式带 "2.0"', async () => {
  const codex = make(false);
  const p1 = codex.peer.request('thread/start', { cwd: 'd:\\w' });
  const p2 = codex.peer.request('turn/start');
  assert.deepEqual(codex.sent, [{ id: 1, method: 'thread/start', params: { cwd: 'd:\\w' } }, { id: 2, method: 'turn/start' }]);
  codex.peer.handle({ id: 2, result: { turn: { id: 't' } } });
  codex.peer.handle({ id: 1, result: { thread: { id: 'th' } } });
  assert.deepEqual(await p1, { thread: { id: 'th' } });
  assert.deepEqual(await p2, { turn: { id: 't' } });
  const acp = make(true);
  const pendingInit = acp.peer.request('initialize', { protocolVersion: 2 }).catch((e: Error) => e.message);
  acp.peer.notify('session/cancel', { sessionId: 's' });
  assert.deepEqual(acp.sent, [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } }, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } }]);
  acp.peer.failAll(new Error('测试结束'));
  assert.equal(await pendingInit, '测试结束', 'failAll 让在等的请求立即失败');
});

test('错误响应 → RpcError（带 code）；超时与 failAll 都让等待方失败；未知 id 的响应被忽略', async () => {
  const { peer } = make(false);
  const p = peer.request('thread/read');
  peer.handle({ id: 99, result: {} });
  peer.handle({ id: 1, error: { code: -32600, message: 'thread not found' } });
  await assert.rejects(p, (e: unknown) => e instanceof RpcError && e.code === -32600 && e.message === 'thread not found');
  await assert.rejects(peer.request('x', undefined, 20), /超时/);
  const pending = peer.request('y');
  peer.failAll(new Error('进程已退出'));
  await assert.rejects(pending, /进程已退出/);
});

test('通知交给 onNotification；对端请求用 onRequest 的返回值作答，未处理的回 -32601', () => {
  const { peer, sent, notes } = make(true, (m) => (m === 'session/request_permission' ? { outcome: { outcome: 'cancelled' } } : undefined));
  peer.handle({ jsonrpc: '2.0', method: 'session/update', params: { a: 1 } });
  peer.handle({ jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: {} });
  peer.handle({ jsonrpc: '2.0', id: 8, method: 'fs/read_text_file', params: {} });
  peer.handle('garbage');
  assert.deepEqual(notes, [['session/update', { a: 1 }]]);
  assert.deepEqual(sent, [
    { jsonrpc: '2.0', id: 7, result: { outcome: { outcome: 'cancelled' } } },
    { jsonrpc: '2.0', id: 8, error: { code: -32601, message: '不支持的请求：fs/read_text_file' } },
  ]);
});

test('应答对端请求时 stdin 恰好已关：写失败被吞掉，handle 不抛出（不会击穿 stdout 的 data 回调）', () => {
  let attempts = 0;
  const peer = new JsonRpcPeer(() => {
    attempts += 1;
    throw new Error('stdin 已关闭');
  }, { jsonrpc: true, onNotification: () => undefined, onRequest: () => ({ ok: true }) });
  assert.doesNotThrow(() => peer.handle({ jsonrpc: '2.0', id: 3, method: 'session/request_permission', params: {} }));
  assert.doesNotThrow(() => peer.handle({ jsonrpc: '2.0', id: 4, method: 'unknown/request' }));
  assert.equal(attempts, 2);
});

test('写入失败（stdin 已关）时 request 立即拒绝，不留悬挂', async () => {
  const peer = new JsonRpcPeer(() => {
    throw new Error('stdin 已关闭');
  }, { jsonrpc: false, onNotification: () => undefined });
  await assert.rejects(peer.request('turn/start'), /stdin 已关闭/);
});
