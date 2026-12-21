// 主控等待策略：wait 心跳（notifications/progress）、按宿主的默认 / 上限秒数与 watch 指引、宿主 _meta 对话号自动归组。
// 宿主数值依据 2026-12-12 本机实测（见 src/mcp/host-detect.ts 的 WaitProfile 注释）。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TOOL_DESCRIPTIONS, serverInstructions, waitDescription, watchCommand } from '../../src/mcp/server.js';
import { FALLBACK_WAIT_PROFILE, hostConversationId, oneConversationPerProcess, waitProfileFor } from '../../src/mcp/host-detect.js';
import { WAIT_HEARTBEAT_MS, WAIT_SEGMENT_SEC, resolveWaitSeconds, startWaitHeartbeat, waitInSegments, withWaitHeartbeat, type HeartbeatExtra } from '../../src/mcp/tools.js';
import { deriveConversationOwnerToken, ownerGroupOf } from '../../src/infra/security.js';
import { REPO_ROOT, makeDataDir } from '../helpers.js';
import { startTestServer } from '../server-harness.js';

const MCP_ENTRY = path.join(REPO_ROOT, 'dist', 'mcp', 'server.js');

type Sent = { progressToken: string | number; progress: number };

function fakeExtra(token?: string | number, send?: (p: Sent) => Promise<void>): { extra: HeartbeatExtra; sent: Sent[]; ac: AbortController } {
  const sent: Sent[] = [];
  const ac = new AbortController();
  const extra: HeartbeatExtra = {
    ...(token === undefined ? {} : { _meta: { progressToken: token } }),
    signal: ac.signal,
    sendNotification: (n) => {
      sent.push(n.params);
      return send ? send(n.params) : Promise.resolve();
    },
  };
  return { extra, sent, ac };
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('心跳：带 progressToken 时每 15 秒一条、progress 递增；正常返回后清掉定时器', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { extra, sent } = fakeExtra('tok-1');
  const d = deferred<string>();
  const pending = withWaitHeartbeat(extra, () => d.promise);
  t.mock.timers.tick(WAIT_HEARTBEAT_MS - 1);
  assert.equal(sent.length, 0);
  t.mock.timers.tick(1);
  t.mock.timers.tick(WAIT_HEARTBEAT_MS);
  assert.deepEqual(sent, [
    { progressToken: 'tok-1', progress: 1 },
    { progressToken: 'tok-1', progress: 2 },
  ]);
  d.resolve('done');
  assert.equal(await pending, 'done');
  t.mock.timers.tick(WAIT_HEARTBEAT_MS * 5);
  assert.equal(sent.length, 2, '返回后不再发');
});

test('心跳：没有 progressToken 一条都不发；signal 已取消也不发', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const none = fakeExtra(undefined);
  const stop = startWaitHeartbeat(none.extra);
  t.mock.timers.tick(WAIT_HEARTBEAT_MS * 4);
  assert.equal(none.sent.length, 0);
  stop();

  const aborted = fakeExtra(7);
  aborted.ac.abort();
  startWaitHeartbeat(aborted.extra);
  t.mock.timers.tick(WAIT_HEARTBEAT_MS * 4);
  assert.equal(aborted.sent.length, 0);
});

test('心跳：fn 抛错照样清定时器并原样抛出；宿主取消（abort）立即停发', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const failing = fakeExtra(1);
  const d = deferred<never>();
  const pending = withWaitHeartbeat(failing.extra, () => d.promise);
  t.mock.timers.tick(WAIT_HEARTBEAT_MS);
  d.reject(new Error('daemon down'));
  await assert.rejects(pending, /daemon down/);
  t.mock.timers.tick(WAIT_HEARTBEAT_MS * 3);
  assert.equal(failing.sent.length, 1);

  const cancelled = fakeExtra(2);
  const d2 = deferred<string>();
  const pending2 = withWaitHeartbeat(cancelled.extra, () => d2.promise);
  t.mock.timers.tick(WAIT_HEARTBEAT_MS);
  cancelled.ac.abort();
  t.mock.timers.tick(WAIT_HEARTBEAT_MS * 3);
  assert.equal(cancelled.sent.length, 1, 'abort 之后不再发');
  d2.resolve('late');
  assert.equal(await pending2, 'late');
});

test('心跳：发送同步抛错或异步拒绝都被吞掉，不打断 wait、后续照常发', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let calls = 0;
  const { extra } = fakeExtra('x', () => {
    calls += 1;
    if (calls === 1) throw new Error('sync boom');
    return Promise.reject(new Error('async boom'));
  });
  const d = deferred<string>();
  const pending = withWaitHeartbeat(extra, () => d.promise);
  t.mock.timers.tick(WAIT_HEARTBEAT_MS * 3);
  assert.equal(calls, 3);
  d.resolve('ok');
  assert.equal(await pending, 'ok');
  await new Promise((r) => setImmediate(r)); // 让被吞掉的拒绝走完，确认没有未处理拒绝
});

test('按宿主的等待策略：clientInfo 精确归类、默认 / 上限秒数与收紧', () => {
  assert.deepEqual(waitProfileFor('claude-code'), { defaultSec: 540, maxSec: 600, watchShell: 'bash' });
  assert.deepEqual(waitProfileFor('codex-mcp-client'), { defaultSec: 270, maxSec: 280, watchShell: null });
  assert.deepEqual(waitProfileFor('antigravity-client'), { defaultSec: 150, maxSec: 160, watchShell: 'powershell' });
  // Claude app 普通聊天（claude-ai）与未知宿主：保底 45 秒、不提 watch
  for (const name of ['claude-ai', 'lmss-test', '', undefined]) assert.deepEqual(waitProfileFor(name), FALLBACK_WAIT_PROFILE, String(name));

  const codex = waitProfileFor('codex-mcp-client');
  assert.equal(resolveWaitSeconds(undefined, codex), 270);
  assert.equal(resolveWaitSeconds(600, codex), 280, '超过宿主硬上限的请求被收紧');
  assert.equal(resolveWaitSeconds(5, codex), 5);
  assert.equal(resolveWaitSeconds(undefined, FALLBACK_WAIT_PROFILE), 45);
});

test('宿主 _meta 对话号：Codex 取 threadId，Antigravity 取 antigravity.google/conversation_id，别家不认', () => {
  assert.equal(hostConversationId('codex', { threadId: ' t-1 ' }), 't-1');
  assert.equal(hostConversationId('antigravity', { 'antigravity.google/conversation_id': 'afe3-uuid' }), 'afe3-uuid');
  assert.equal(hostConversationId('antigravity', { threadId: 't-1' }), undefined);
  assert.equal(hostConversationId('claude', { threadId: 't-1', 'antigravity.google/conversation_id': 'x' }), undefined);
  assert.equal(hostConversationId('codex', { threadId: '   ' }), undefined);
  assert.equal(hostConversationId('codex', undefined), undefined);
});

test('watch 命令与 wait 描述：bash 用正斜杠，PowerShell 加调用符；保底描述不提 watch', () => {
  const node = 'C:\\Program Files\\nodejs\\node.exe';
  const cli = 'C:\\Users\\a b\\AppData\\Local\\Programs\\let-me-see-see\\dist\\cli\\index.js';
  assert.equal(
    watchCommand('bash', node, cli),
    '"C:/Program Files/nodejs/node.exe" "C:/Users/a b/AppData/Local/Programs/let-me-see-see/dist/cli/index.js" watch --owner <owner_token> --after-seq <latest_seq> --timeout 3600',
  );
  assert.equal(watchCommand('powershell', node, cli), `& "${node}" "${cli}" watch --owner <owner_token> --after-seq <latest_seq> --timeout 3600`);

  assert.match(TOOL_DESCRIPTIONS.wait, /defaults to 45 \(max 50\)/);
  assert.doesNotMatch(TOOL_DESCRIPTIONS.wait, /background command/);
  const withWatch = waitDescription({ defaultSec: 540, maxSec: 600 }, 'CMD', 'bash');
  assert.match(withWatch, /defaults to 540 \(max 600\)/);
  assert.match(withWatch, /background command[\s\S]*Trust the `status`[\s\S]*not the exit code[\s\S]*`& `\):\nCMD$/, '以 status 为准；bash 写法提示 PowerShell 加 &');
  assert.doesNotMatch(waitDescription({ defaultSec: 150, maxSec: 160 }, 'CMD', 'powershell'), /prefix the command/, 'PowerShell 写法本身已带 &');
  assert.match(serverInstructions(false), /read the `wait` description/);
  for (const sidecar of [false, true]) {
    assert.match(serverInstructions(sidecar), /no built-in browser: call `open_panel`/);
    assert.match(serverInstructions(sidecar), /Codex \/ ChatGPT with an in-app browser/);
    assert.match(serverInstructions(sidecar), /Prefer your own built-in subagents when delegating within the same provider family/);
  }
  assert.doesNotMatch(serverInstructions(false), /Pass `conversation_id`/);
});

async function connectAs(t: TestContext, dataDir: string, name: string): Promise<Client> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== 'LMSS_CHILD' && k.toUpperCase() !== 'AGENTHUB_CHILD') env[k] = v;
  env.LMSS_DATA_DIR = dataDir;
  env.LMSS_AGY_PLUGINS_DIR = path.join(dataDir, 'no-agy-plugins');
  const client = new Client({ name, version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_ENTRY], env, stderr: 'pipe' }));
  t.after(() => client.close());
  return client;
}

test('tools/list：wait 描述按宿主改写，Claude Code / Antigravity 附可直接跑的 watch 命令（node 绝对路径 + dist/cli/index.js）', async (t) => {
  const dataDir = await makeDataDir(t);
  const cliJs = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');
  const waitOf = async (name: string): Promise<string> =>
    (await (await connectAs(t, dataDir, name)).listTools()).tools.find((x) => x.name === 'wait')!.description!;

  const claude = await waitOf('claude-code');
  assert.match(claude, /defaults to 540 \(max 600\)/);
  assert.ok(claude.endsWith(watchCommand('bash', process.execPath, cliJs)), claude);

  const agy = await waitOf('antigravity-client');
  assert.match(agy, /defaults to 150 \(max 160\)/);
  assert.ok(agy.endsWith(watchCommand('powershell', process.execPath, cliJs)), agy);

  const codex = await waitOf('codex-mcp-client');
  assert.match(codex, /defaults to 270 \(max 280\)/);
  assert.doesNotMatch(codex, /background command/, 'Codex 后台终端退出不唤醒模型：不提 watch');

  assert.equal(await waitOf('claude-ai'), TOOL_DESCRIPTIONS.wait);
});

test('Antigravity：模型不传 conversation_id，lmss 从 _meta 取对话号归组（且以宿主为准）；带 progressToken 的 wait 照常返回', async (t) => {
  const s = await startTestServer(t);
  const client = await connectAs(t, s.dataDir, 'antigravity-client');
  const meta = { 'antigravity.google/conversation_id': 'afe364a0-conv' };
  const first = JSON.parse(
    ((await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work', prompt: '一' }, _meta: meta })).content as Array<{ text: string }>)[0]!.text,
  ) as { task_id: string; owner_token: string; latest_seq: number };
  assert.equal(first.owner_token, deriveConversationOwnerToken('afe364a0-conv'));
  s.adapter.last.cb.onSessionReady(s.adapter.last.generation, `sess-${first.task_id}`);
  await s.settle(first.task_id);

  // 模型误传了别的对话号：宿主 _meta 说了算
  const second = JSON.parse(
    (
      (await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work', prompt: '二', conversation_id: 'wrong' }, _meta: meta })).content as Array<{
        text: string;
      }>
    )[0]!.text,
  ) as { task_id: string; owner_token: string };
  assert.equal(second.owner_token, first.owner_token);
  assert.equal(s.registry.getTask(second.task_id)!.conversationId, 'afe364a0-conv');

  s.adapter.last.cb.onSessionReady(s.adapter.last.generation, `sess-${second.task_id}`);
  s.adapter.last.cb.onTurnCompleted(s.adapter.last.generation, '好了');
  await s.settle(second.task_id);
  const progress: unknown[] = [];
  const waited = await client.callTool(
    { name: 'wait', arguments: { owner_token: first.owner_token, after_seq: first.latest_seq, timeout_seconds: 5 } },
    undefined,
    { onprogress: (p) => progress.push(p) },
  );
  const body = JSON.parse((waited.content as Array<{ text: string }>)[0]!.text) as { status: string; events: Array<{ type: string }> };
  assert.equal(body.status, 'ok');
  assert.ok(body.events.some((e) => e.type === 'turn_completed'));
  assert.deepEqual(progress, [], '秒回时来不及发心跳');
});

type Spawned = { task_id: string; owner_token: string };
const spawnVia = async (client: Client, extra: Record<string, unknown> = {}): Promise<Spawned> => {
  const r = await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work', prompt: '干活', ...extra } });
  return JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as Spawned;
};

test('Claude Code 没有对话号：同一 MCP 进程里漏传 owner_token 的 spawn（含并发）归一组；传了的以传的为准；绝不跨进程', async (t) => {
  assert.deepEqual(['claude-code', ' Claude-Code ', 'claude-ai', 'codex-mcp-client', 'antigravity-client', '', undefined].map(oneConversationPerProcess), [
    true, true, false, false, false, false, false,
  ]);
  const s = await startTestServer(t);
  const client = await connectAs(t, s.dataDir, 'claude-code');
  // 主控常在同一轮并发派好几个：谁都来不及拿到别人的令牌
  const batch = await Promise.all([spawnVia(client), spawnVia(client), spawnVia(client)]);
  const owner = batch[0]!.owner_token;
  assert.match(owner, /^own_[0-9a-f]{32}$/);
  assert.deepEqual(batch.map((x) => x.owner_token), [owner, owner, owner]);
  assert.equal((await spawnVia(client)).owner_token, owner);

  // 会话恢复后主控从上下文里传回旧令牌：照用，之后漏传也跟着它
  assert.equal((await spawnVia(client, { owner_token: 'own_resumed' })).owner_token, 'own_resumed');
  assert.equal((await spawnVia(client)).owner_token, 'own_resumed');
  // 失败的 spawn（误传分组号）不会污染记住的令牌
  const bad = await client.callTool({ name: 'spawn', arguments: { harness: 'claude', cwd: 'D:\\work', prompt: 'x', owner_token: ownerGroupOf(owner) } });
  assert.equal(bad.isError, true);
  assert.equal((await spawnVia(client)).owner_token, 'own_resumed');

  // 另一个会话 = 另一个进程：各归各的
  assert.notEqual((await spawnVia(await connectAs(t, s.dataDir, 'claude-code'))).owner_token, owner);
  // Claude app 普通聊天可能一个进程服务多个对话：不兜底
  const chat = await connectAs(t, s.dataDir, 'claude-ai');
  assert.notEqual((await spawnVia(chat)).owner_token, (await spawnVia(chat)).owner_token);
});

test('Claude Code 漏传 owner_token 的 claim：认领进本会话组；传了的以传的为准；失败不污染', async (t) => {
  const s = await startTestServer(t);
  const other = await spawnVia(await connectAs(t, s.dataDir, 'claude-code'));
  const client = await connectAs(t, s.dataDir, 'claude-code');
  const claim = async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: 'claim', arguments: args });
    return { isError: r.isError === true, text: (r.content as Array<{ text: string }>)[0]!.text };
  };
  const tokenOf = (r: { text: string }): string => (JSON.parse(r.text) as Spawned).owner_token;

  // 先认领后派发（会话恢复、令牌丢了）：两者归一组
  const owner = tokenOf(await claim({ task_id: other.task_id }));
  assert.notEqual(owner, other.owner_token);
  assert.equal((await spawnVia(client)).owner_token, owner);

  // 显式传的令牌照用，之后漏传跟着它
  assert.equal(tokenOf(await claim({ task_id: other.task_id, owner_token: 'own_resumed' })), 'own_resumed');
  assert.equal((await spawnVia(client)).owner_token, 'own_resumed');

  // 认领失败不改记住的令牌
  assert.equal((await claim({ task_id: '999999', owner_token: 'own_wrong' })).isError, true);
  assert.equal((await spawnVia(client)).owner_token, 'own_resumed');
});

test('wait 误传 owner_group（grp_…）：立刻报错并指明改用 owner_token 或 task_ids，不空等', async (t) => {
  const s = await startTestServer(t);
  const client = await connectAs(t, s.dataDir, 'claude-code');
  const { owner_token } = await spawnVia(client);
  const started = Date.now();
  const r = await client.callTool({ name: 'wait', arguments: { owner_token: ownerGroupOf(owner_token), after_seq: 0, timeout_seconds: 30 } });
  assert.equal(r.isError, true);
  assert.match((r.content as Array<{ text: string }>)[0]!.text, /owner_group[\s\S]*owner_token[\s\S]*task_ids/);
  assert.ok(Date.now() - started < 10_000);
  assert.match(serverInstructions(false), /`owner_group`[\s\S]*never pass it as `owner_token`/);
});

test('长 wait 分段轮询：单段不超过 240 秒（避开 fetch 的 300 秒响应头上限），有结果立刻返回，等满总时长才报 still_running', async () => {
  assert.ok(WAIT_SEGMENT_SEC < 300);
  const script = async (total: number, results: unknown[]): Promise<{ parts: number[]; result: unknown }> => {
    let clock = 0;
    const parts: number[] = [];
    const result = await waitInSegments(
      total,
      async (sec) => {
        parts.push(sec);
        const r = results.shift() ?? { status: 'still_running' };
        if ((r as { status: string }).status === 'still_running') clock += sec * 1000;
        return r;
      },
      () => clock,
    );
    return { parts, result };
  };

  assert.deepEqual(await script(540, []), { parts: [240, 240, 60], result: { status: 'still_running' } });
  assert.deepEqual(await script(45, []), { parts: [45], result: { status: 'still_running' } });
  assert.deepEqual(await script(0, []), { parts: [0], result: { status: 'still_running' } });
  assert.deepEqual(await script(600, [{ status: 'still_running' }, { status: 'ok' }]), { parts: [240, 240], result: { status: 'ok' } });
  assert.deepEqual(await script(600, [{ status: 'cursor_expired' }]), { parts: [240], result: { status: 'cursor_expired' } });

  // 中途断连（Daemon 停了 / 主控取消）原样抛出，不再重试
  let calls = 0;
  await assert.rejects(
    waitInSegments(600, async () => {
      calls += 1;
      throw new Error('down');
    }),
    /down/,
  );
  assert.equal(calls, 1);
});
