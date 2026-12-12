// 只看末尾 / 只看未同步私聊、未同步分界点、打开目录、空闲回收、换模型。假适配器，经真实 HTTP；绝不真弹窗。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import type { spawn } from 'node:child_process';
import type { HarnessAdapter } from '../../src/adapters/adapter.js';
import type { TranscriptMessage } from '../../src/shared/types.js';
import { formatDisplayModel, splitAgyModel } from '../../src/shared/model-catalog.js';
import { parseCodexModels } from '../../src/adapters/codex.js';
import { openDirectoryInExplorer } from '../../src/infra/win-process.js';
import { startTestServer, type TestServer } from '../server-harness.js';

async function waitFor(cond: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function finish(s: TestServer, id: string, text: string): Promise<void> {
  await s.settle(id);
  s.adapter.last.cb.onTurnCompleted(s.adapter.last.generation, text);
  await waitFor(() => s.registry.getTask(id)!.state !== 'working');
  await s.settle(id);
}

async function idleTask(t: TestContext, opts: Parameters<typeof startTestServer>[1] = {}) {
  const s = await startTestServer(t, opts);
  const { taskId: id, ownerToken: owner } = await s.working();
  await finish(s, id, '首轮结论');
  const post = (action: string, body: unknown = {}) => s.req('POST', `/api/tasks/${id}/${action}`, { body });
  const get = (path: string) => s.req('GET', `/api/tasks/${id}/${path}`);
  const chat = async (text: string, answer: string): Promise<void> => {
    const r = await post('human-turn', { text });
    assert.equal(r.status, 200, r.text);
    await finish(s, id, answer);
  };
  return { s, id, owner, post, get, chat };
}

const textsOf = (messages: TranscriptMessage[]): string[] => messages.map((m) => (m.blocks[0] as { text: string }).text);

test('transcript tail：取最后 N 条并给出真实 offset / total，忽略 offset；非正数拒绝', async (t) => {
  const { s, get } = await idleTask(t);
  s.adapter.readHistory = async () => Array.from({ length: 10 }, (_, i) => ({ role: 'user' as const, blocks: [{ type: 'text' as const, text: `m${i}` }] }));

  const r = await get('transcript?tail=3&offset=1');
  assert.deepEqual([r.body.total, r.body.offset, textsOf(r.body.messages)], [10, 7, ['m7', 'm8', 'm9']]);
  const all = await get('transcript?tail=99');
  assert.deepEqual([all.body.offset, all.body.messages.length], [0, 10]);
  assert.equal((await get('transcript?tail=0')).status, 400);
  assert.equal('unsynced_turns' in r.body, false);
});

test('transcript unsynced_only 纯只读；panel-detail 指出第一条未同步回合；同步后清零', async (t) => {
  const { s, id, get, post, chat } = await idleTask(t);
  assert.deepEqual((await get('transcript?unsynced_only=1')).body, { task_id: id, total: 0, offset: 0, messages: [], unsynced_turns: 0 });
  assert.equal((await get('panel-detail')).body.first_unsynced_turn_id, null);

  await chat('第一段', '好的一');
  await post('sync-to-master');
  await chat('第二段', '好的二');
  await chat('第三段', '好的三');
  const before = structuredClone(s.registry.getTask(id));
  const seq = s.events.getLatestSeq();

  const r = await get('transcript?unsynced_only=true');
  assert.equal(r.body.unsynced_turns, 2);
  assert.deepEqual(textsOf(r.body.messages), ['第二段', '好的二', '第三段', '好的三']);
  assert.deepEqual(textsOf((await get('transcript?unsynced_only=1&tail=1')).body.messages), ['好的三']);
  assert.deepEqual(s.registry.getTask(id), before, '什么都没改');
  assert.equal(s.events.getLatestSeq(), seq);

  const detail = (await get('panel-detail')).body;
  const second = detail.turns.find((x: { prompt: string }) => x.prompt === '第二段');
  assert.equal(detail.first_unsynced_turn_id, second.id);

  await post('sync-to-master');
  assert.equal((await get('panel-detail')).body.first_unsynced_turn_id, null);
});

test('open-folder：只开任务自己的目录，忽略客户端给的路径', async (t) => {
  const opened: string[] = [];
  const { s, id, post } = await idleTask(t, { openDirectory: (dir) => void opened.push(dir) });
  const r = await post('open-folder', { path: 'C:\\Windows' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(opened, [s.registry.getTask(id)!.cwd]);
  assert.equal((await s.req('POST', '/api/tasks/99/open-folder', { body: {} })).status, 404);
});

test('openDirectoryInExplorer：目录须真实存在；不经 shell，路径整个加引号（防逗号被拆）', () => {
  const calls: unknown[][] = [];
  const fake = ((...args: unknown[]) => {
    calls.push(args);
    return { on: () => undefined, unref: () => undefined };
  }) as unknown as typeof spawn;

  openDirectoryInExplorer(os.tmpdir(), fake);
  const [exe, args, options] = calls[0] as [string, string[], { shell: boolean; detached: boolean }];
  assert.match(exe, /\\explorer\.exe$/i);
  assert.deepEqual(args, [`"${os.tmpdir()}"`]);
  assert.deepEqual([options.shell, options.detached], [false, true]);
  for (const bad of ['D:\\no\\such\\dir-lmss', 'relative', process.execPath]) assert.throws(() => openDirectoryInExplorer(bad, fake), /目录不存在/);
  assert.equal(calls.length, 1);
});

test('recycle-idle：关掉空闲进程、状态与会话不变、幂等；下一回合按会话号 resume；运行中不打断', async (t) => {
  const { s, id, owner, post } = await idleTask(t);
  const handle = s.adapter.last;
  const before = s.registry.getTask(id)!;
  const { state, sessionId } = before;

  assert.deepEqual((await post('recycle-idle')).body, { task_id: id, recycled: true, running: false });
  assert.equal(handle.closed, 1);
  const after = s.registry.getTask(id)!;
  assert.deepEqual([after.state, after.sessionId, after.lastError], [state, sessionId, undefined]);
  assert.deepEqual((await post('recycle-idle')).body, { task_id: id, recycled: false, running: false });

  await post('reply', { message: '继续', owner_token: owner });
  assert.equal(s.adapter.last.opts.resumeSessionId, sessionId);
  assert.deepEqual((await post('recycle-idle')).body, { task_id: id, recycled: false, running: true });
  assert.equal(s.adapter.last.closed, 0);
});

test('换模型：空闲时生效并回收旧进程，下一回合按新参数启动；运行中 409；非法值 400', async (t) => {
  const { s, id, owner, post, get } = await idleTask(t);
  const old = s.adapter.last;
  old.cb.onRuntimeInfo!(old.generation, { model: 'claude-opus-5-5-20261101', effort: 'high' });
  await s.settle(id);

  const options = (await get('model-options')).body;
  assert.deepEqual(options.current, { model: 'opus', display_model: 'Opus 5.5', effort: 'high', fast: false });
  assert.deepEqual([options.can_switch, options.supports_fast, options.models.map((m: { id: string }) => m.id)], [true, false, ['haiku', 'sonnet', 'opus']]);

  for (const body of [{}, { model: 'gpt-6-luna' }, { effort: 'ultra' }, { model: '--help' }, { fast: true }]) {
    assert.equal((await post('model', body)).status, 400, JSON.stringify(body));
  }
  assert.equal(old.closed, 0, '被拒绝的请求不动进程');

  const effortOnly = await post('model', { effort: 'low' });
  assert.equal(s.registry.getTask(id)!.resolvedModel, 'claude-opus-5-5-20261101', '没换模型就保留全名');
  assert.equal(effortOnly.body.recycled, true);

  const r = await post('model', { model: 'haiku' });
  assert.deepEqual(r.body.current, { model: 'haiku', display_model: 'Haiku 5.5', effort: 'low', fast: false });
  const view = (await s.req('GET', `/api/tasks?task_id=${id}`)).body.tasks[0];
  assert.deepEqual([view.model, view.resolved_model, view.display_model, view.resolved_effort], ['haiku', 'haiku', 'Haiku 5.5', 'low']);

  await post('reply', { message: '继续', owner_token: owner });
  assert.deepEqual([s.adapter.last.opts.model, s.adapter.last.opts.effort], ['haiku', 'low']);
  assert.equal((await get('model-options')).body.can_switch, false);
  assert.equal((await post('model', { model: 'opus' })).status, 409);
});

test('换模型：原档位新模型不支持时落到它的最高档', async (t) => {
  const { s, id, post } = await idleTask(t);
  (s.adapter as HarnessAdapter).listModels = async () => [
    { id: 'big', label: 'Big', efforts: ['low', 'high', 'ultra'] },
    { id: 'small', label: 'Small', efforts: ['low', 'max'] },
  ];
  await post('model', { model: 'big', effort: 'ultra' });
  const r = await post('model', { model: 'small' });
  assert.equal(r.body.current.effort, 'max');
  assert.equal(s.registry.getTask(id)!.effort, 'max');
});

test('显示名：Claude / agy 归一化，agy 后缀拆档位，认不出的原样', () => {
  const cases: Array<[Parameters<typeof formatDisplayModel>[0], string, string]> = [
    ['claude', 'claude-haiku-5-5', 'Haiku 5.5'],
    ['claude', 'claude-sonnet-5-5-20261001', 'Sonnet 5.5'],
    ['claude', 'claude-opus-5-5', 'Opus 5.5'],
    ['claude', 'my-proxy-model', 'my-proxy-model'],
    ['codex', 'gpt-6-luna', 'GPT-6-Luna'],
    ['codex', 'gpt-x', 'gpt-x'],
    ['agy', 'gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen'],
    ['agy', 'gemini-4-carbon-high', 'Gemini 4 Carbon'],
    ['agy', 'gemini-4-neon-low', 'Gemini 4 Neon'],
    ['agy', 'claude-sonnet-5-5-medium', 'Sonnet 5.5'],
    ['agy', 'claude-opus-5-5-high', 'Opus 5.5'],
    ['agy', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-neon'],
  ];
  for (const [harness, raw, expected] of cases) assert.equal(formatDisplayModel(harness, raw), expected, raw);
  assert.deepEqual(splitAgyModel('gemini-4-hydrogen-medium'), { base: 'gemini-4-hydrogen', effort: 'medium' });
  assert.deepEqual(splitAgyModel('something-high'), { base: 'something-high' });
});

test('agy 只报带后缀的模型名时，档位从后缀补上', async (t) => {
  const { s, id } = await idleTask(t);
  await s.registry.upsertTask({ ...s.registry.getTask(id)!, harness: 'agy' });
  s.adapter.last.cb.onRuntimeInfo!(s.adapter.last.generation, { model: 'gemini-4-hydrogen-medium' });
  await s.settle(id);
  const task = s.registry.getTask(id)!;
  assert.deepEqual([task.resolvedModel, task.displayModel, task.resolvedEffort], ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen', 'medium']);
});

test('Codex 模型清单：只列官方可见项与各自档位；读不懂返回空', () => {
  const cache = JSON.stringify({
    models: [
      { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'max' }] },
      { slug: 'internal', visibility: 'hide' },
    ],
  });
  assert.deepEqual(parseCodexModels(cache), [{ id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low', 'max'] }]);
  assert.deepEqual(parseCodexModels('不是 JSON'), []);
});

test('GET /api/models + 后台缓存刷新 + 面板换模型复用（零慢阻塞，TTL 期内不重复拉取）', async (t) => {
  const s = await startTestServer(t);
  let agyFetches = 0;
  let dshLive: Array<{ id: string; label: string; efforts: string[] }> = [];
  const baseAdapter = s.adapter as HarnessAdapter;
  baseAdapter.fetchModels = async () => {
    agyFetches += 1;
    return [{ id: 'gemini-4.5-neon', label: 'Gemini 4.5 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }];
  };
  // 模拟：只有 dsh 跑过会话后才通过 listModels 报出实时清单
  const origList = baseAdapter.listModels?.bind(baseAdapter);
  baseAdapter.listModels = async () => (dshLive.length > 0 ? dshLive : origList ? origList({}) : []);

  // 刷新前：GET /api/models 立即返回内建兜底，不触发慢 fetchModels
  const before = await s.req('GET', '/api/models');
  assert.equal(before.status, 200);
  assert.equal(agyFetches, 0, 'GET /api/models 绝不同步调用慢 fetchModels');
  assert.ok(Array.isArray(before.body.models.codex) && before.body.models.codex.length > 0);

  // 后台刷新后：缓存生效，TTL 内再次调用不重复拉取
  await s.tm.refreshModelCatalog();
  const countAfterFirst = agyFetches;
  assert.ok(countAfterFirst > 0);
  await s.tm.refreshModelCatalog();
  assert.equal(agyFetches, countAfterFirst, 'TTL 有效期内不再重复跑慢命令');

  const after = await s.req('GET', '/api/models');
  assert.equal(after.body.models.agy[0].id, 'gemini-4.5-neon');

  // 面板 model-options 直接复用缓存，且会话握手发现的 dsh 模型会被持久化进缓存
  const agySpawn = await s.req('POST', '/api/tasks', { body: { harness: 'agy', cwd: 'D:\\w', prompt: '干活' } });
  const id = agySpawn.body.task_id as string;
  s.adapter.last.cb.onSessionReady(s.adapter.last.generation, 'sess-agy');
  await s.settle(id);
  const panelOpts = (await s.req('GET', `/api/tasks/${id}/model-options`)).body;
  assert.equal(panelOpts.models[0].id, 'gemini-4.5-neon', '面板换模型直接复用后台缓存');

  dshLive = [{ id: 'deepseek-account/deepseek-v5', label: 'DeepSeek-V5 · 账号', efforts: ['off', 'low', 'high', 'max'] }];
  const dshSpawn = await s.req('POST', '/api/tasks', { body: { harness: 'dsh', cwd: 'D:\\w', prompt: '干活' } });
  s.adapter.last.cb.onSessionReady(s.adapter.last.generation, 'sess-dsh');
  await s.settle(dshSpawn.body.task_id as string);
  await new Promise((r) => setTimeout(r, 30));
  dshLive = []; // 模拟 Daemon 重启后内存 knownModels 为空：仍能从缓存读回
  const catalog = await s.tm.modelCatalog();
  assert.equal(catalog.dsh[0]!.id, 'deepseek-account/deepseek-v5');
});
