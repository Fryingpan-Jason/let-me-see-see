// 真实运行参数上报、Codex fast 档默认关、三家原生会话命令的构造。纯逻辑，不起任何真实 CLI。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeAttachFixture } from '../helpers.js';
import type { AdapterCallbacks, HarnessAdapter, RuntimeModelInfo } from '../../src/adapters/adapter.js';
import { AgyAdapter, agyRuntimeInfo, buildAgyDeleteArgs, createAgyUpdateHandler } from '../../src/adapters/agy.js';
import { ClaudeAdapter, buildClaudeArgs, createClaudeStreamParser } from '../../src/adapters/claude.js';
import {
  CodexAdapter,
  buildCodexSessionArgs,
  codexDisplayName,
  codexRuntimeInfo,
  createCodexEventHandler,
  threadParams,
  requireReadOnly,
  requireDisabledMcp,
  buildCodexArgs,
  findDisabledMcpSections,
  turnStartParams,
} from '../../src/adapters/codex.js';

const ID = '019a3f2e-1111-7222-8333-0123456789ab';

function recorder() {
  const infos: RuntimeModelInfo[] = [];
  const thoughts: string[] = [];
  const cb: AdapterCallbacks = {
    onSessionReady: () => undefined,
    onTextDelta: () => undefined,
    onActivity: () => undefined,
    onFileTouched: () => undefined,
    onTurnCompleted: () => undefined,
    onQuotaExhausted: () => undefined,
    onProcessExited: () => undefined,
    onRuntimeInfo: (_g, i) => void infos.push(i),
    onThinking: (_g, x) => void thoughts.push(x),
  };
  return { cb, infos, thoughts };
}

test('只读适配器：Codex 要求沙箱回执；Claude 新建和续聊均只开放读取工具', () => {
  assert.equal(threadParams('d:\\w', {}).sandbox, 'workspace-write');
  const params = threadParams('d:\\w', { readOnly: true });
  assert.equal(params.sandbox, 'read-only');
  assert.equal(params.approvalPolicy, 'never');
  requireReadOnly({ sandbox: { type: 'readOnly' }, approvalPolicy: 'never' });
  const names = findDisabledMcpSections('[mcp_servers.lmss]\n[mcp_servers."audit-tool".env]\n[mcp_servers.lmss.env]', true);
  assert.deepEqual(names, ['lmss', 'audit-tool']);
  const flags = buildCodexArgs(names, true);
  assert.ok(flags.includes('mcp_servers.audit-tool.enabled=false'));
  assert.ok(flags.includes('features.hooks=false'));
  requireDisabledMcp({ data: [{ runtimeStatus: 'disabled' }], nextCursor: null });
  for (const runtimeStatus of [null, 'notStarted', 'connected', 'failed']) {
    assert.throws(() => requireDisabledMcp({ data: [{ runtimeStatus }], nextCursor: null }), /MCP/);
  }
  assert.throws(() => requireDisabledMcp({ data: [], nextCursor: 'next' }), /MCP/);
  for (const type of ['workspaceWrite', 'dangerFullAccess', 'externalSandbox']) {
    assert.throws(() => requireReadOnly({ sandbox: { type }, approvalPolicy: 'never' }), /未确认只读/);
  }
  assert.throws(() => requireReadOnly({ sandbox: { type: 'readOnly' }, approvalPolicy: 'on-request' }), /未确认只读/);
  for (const resume of [true, false]) {
    const args = buildClaudeArgs(ID, resume, undefined, undefined, undefined, true);
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.ok(args.includes('--restricted'));
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  }
});

test('Codex：默认显式传 serviceTier=default 压掉用户配置里的 priority；fast=true 才用 priority', () => {
  assert.equal(threadParams('d:\\w', {}).serviceTier, 'default');
  assert.equal(threadParams('d:\\w', { fast: false, model: 'gpt-6-luna' }).serviceTier, 'default');
  assert.equal(threadParams('d:\\w', { fast: true }).serviceTier, 'priority');
  assert.equal(turnStartParams('t', 'x', undefined, false).serviceTier, 'default');
  assert.equal(turnStartParams('t', 'x', 'low', true).serviceTier, 'priority');
});

test('Codex：从线程响应取真实模型 ID 与显示名、档位与 fast', () => {
  const cache = JSON.stringify({ models: [{ slug: 'gpt-6-luna', display_name: 'GPT-6-Luna' }] });
  const name = (slug: string) => codexDisplayName(cache, slug);
  assert.deepEqual(codexRuntimeInfo({ model: 'gpt-6-luna', reasoningEffort: 'high', serviceTier: 'default' }, undefined, name), {
    model: 'gpt-6-luna',
    displayModel: 'GPT-6-Luna',
    effort: 'high',
    fast: false,
  });
  assert.deepEqual(codexRuntimeInfo({ model: 'gpt-x', reasoningEffort: 'high', serviceTier: 'priority' }, 'low', name), { model: 'gpt-x', effort: 'low', fast: true });
  assert.equal(codexDisplayName('不是 JSON', 'gpt-6-luna'), undefined);
  const r = recorder();
  createCodexEventHandler(1, r.cb, 'd:\\w', { activeTurnId: null, turnText: '' })('item/reasoning/summaryTextDelta', { delta: '先看目录' });
  assert.deepEqual(r.thoughts, ['先看目录']);
});

test('Codex：归档 / 取消归档 / 删除命令；删除带 --force；会话号不是 UUID 一律拒绝', () => {
  assert.deepEqual(buildCodexSessionArgs('archive', ID, []), ['archive', ID]);
  assert.deepEqual(buildCodexSessionArgs('unarchive', ID, []), ['unarchive', ID]);
  assert.deepEqual(buildCodexSessionArgs('delete', ID, ['lmss']), ['-c', 'mcp_servers.lmss.enabled=false', 'delete', '--force', ID]);
  for (const bad of ['', '--all', 'my-session', `${ID} x`]) {
    assert.throws(() => buildCodexSessionArgs('delete', bad, []), /拒绝执行/);
    assert.throws(() => buildAgyDeleteArgs(bad), /拒绝执行/);
  }
  assert.deepEqual(buildAgyDeleteArgs(ID), ['conversations', 'clean', '--yes', ID]);
});

test('原生能力如实声明：Claude 没有归档 / 删除；agy 只有删除', () => {
  const claude: HarnessAdapter = new ClaudeAdapter();
  const agy: HarnessAdapter = new AgyAdapter();
  assert.deepEqual([claude.archiveSession, claude.deleteSession, agy.archiveSession], [undefined, undefined, undefined]);
  assert.equal(typeof new AgyAdapter().deleteSession, 'function');
  assert.equal(typeof new CodexAdapter().archiveSession, 'function');
});

test('Codex 原生终端接手：默认带 service_tier="default"，fast 任务不带', { skip: process.platform !== 'win32' }, async (t) => {
  const { dir, lookupEnv } = await makeAttachFixture(t, 'codex.exe');
  const spec = (fast: boolean) => new CodexAdapter().buildAttachSpec({ taskId: '1', cwd: 'd:\\w', sessionId: ID, profileDir: dir, fast }, lookupEnv).args;
  assert.ok(spec(false).includes('service_tier="default"'));
  assert.ok(!spec(true).includes('service_tier="default"'));
});

test('Claude：system/init 上报真实模型与档位、思考增量；任务短名用 -n 传入', () => {
  const r = recorder();
  const parse = createClaudeStreamParser(1, r.cb, { effort: 'high' });
  parse({ type: 'system', subtype: 'init', session_id: 's', model: 'claude-sonnet-5-5', fast_mode_state: 'off' });
  parse({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '嗯' } } });
  assert.deepEqual(r.infos, [{ model: 'claude-sonnet-5-5', effort: 'high', fast: false }]);
  assert.deepEqual(r.thoughts, ['嗯']);
  assert.deepEqual(buildClaudeArgs('s', false, undefined, undefined, '界面调研').slice(-2), ['-n', '界面调研']);
  assert.deepEqual(buildClaudeArgs('s', false, undefined, undefined, '--dangerous').slice(-2), ['-n', 'dangerous']);
  assert.ok(!buildClaudeArgs('s', false).includes('-n'));
});

test('agy：从 session/new、set_config_option 与更新通知取当前模型和 thought_level', () => {
  const options = (model: string, level: string) => [
    { id: 'model', currentValue: model },
    { id: 'thought_level', currentValue: level },
  ];
  assert.deepEqual(agyRuntimeInfo({ models: { currentModelId: 'gemini-4-neon-high' }, configOptions: options('gemini-4-neon', 'high') }), {
    model: 'gemini-4-neon-high',
    effort: 'high',
  });
  assert.deepEqual(agyRuntimeInfo({ configOptions: options('gemini-4-hydrogen', 'medium') }), { model: 'gemini-4-hydrogen-medium', effort: 'medium' });
  assert.deepEqual(agyRuntimeInfo({}), {});
  const r = recorder();
  const on = createAgyUpdateHandler(1, r.cb, { sessionId: 's', turnText: '' });
  on('session/update', { sessionId: 's', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' } } });
  on('session/update', { sessionId: 's', update: { sessionUpdate: 'config_option_update', configOptions: options('gemini-4-carbon', 'low') } });
  assert.deepEqual(r.thoughts, ['想']);
  assert.deepEqual(r.infos, [{ model: 'gemini-4-carbon-low', effort: 'low' }]);
});
