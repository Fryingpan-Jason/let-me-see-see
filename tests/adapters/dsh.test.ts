// dsh 适配器纯逻辑：桌面端默认模型、configOptions 映射、set_config_option 计划、session/update 翻译、回合结算、
// 授权拒绝、会话日志读回、程序定位。形状取自 DSH 0.2.2-rc.5 实测（.local/dsh-probe/acp.log.ndjson）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  dshErrorText,
  answerDshPermission,
  buildDshArgs,
  DSH_PATCH_CONTENT,
  DSH_PATCH_FILE_NAME,
  ensureDshPatchFile,
  holdDshCwd,
  dshCwd,
  createDshUpdateHandler,
  DshAdapter,
  dshConfigUpdates,
  dshLogToTranscript,
  dshModelOptions,
  dshRuntimeInfo,
  findDshSessionLog,
  newDshTurnState,
  parseDesktopDefaultModel,
  readDshSessionLog,
  settleDshTurn,
} from '../../src/adapters/dsh.js';
import { dshCliEntry, ExeNotFoundError, resolveDshExe } from '../../src/infra/win-process.js';
import { BUILTIN_MODELS, matchModelOption, normalizeDshEffort } from '../../src/shared/model-catalog.js';
import { buildCleanChildEnv, RpcError } from '../../src/shared/protocol-utils.js';
import type { AdapterCallbacks } from '../../src/adapters/adapter.js';
import { makeTempDir } from '../helpers.js';

function recorder() {
  const calls: Array<[string, ...unknown[]]> = [];
  const rec = (name: string) => (...args: unknown[]) => void calls.push([name, ...args.slice(1)]);
  const cb: AdapterCallbacks = {
    onSessionReady: rec('session'),
    onTextDelta: rec('delta'),
    onActivity: rec('activity'),
    onFileTouched: rec('file'),
    onTurnCompleted: rec('done'),
    onQuotaExhausted: rec('quota'),
    onProcessExited: rec('exit'),
    onThinking: rec('thinking'),
    onRuntimeInfo: rec('runtime'),
  };
  return { cb, calls };
}

/** 实测 session/new 返回的 configOptions（节选）。 */
const CONFIG = [
  {
    id: 'model',
    category: 'model',
    type: 'select',
    currentValue: '["deepseek-official","deepseek-v4-flash"]',
    options: [
      {
        group: 'deepseek-official',
        name: 'DeepSeek',
        options: [
          { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
          { value: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
          { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
        ],
      },
      {
        group: 'deepseek-account',
        name: 'DeepSeek Account',
        options: [
          { value: '["deepseek-account","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
          { value: '["deepseek-account","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
        ],
      },
    ],
  },
  {
    id: 'reasoning_effort',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: [{ value: 'off' }, { value: 'low' }, { value: 'high' }, { value: 'max' }],
  },
];

const DESKTOP_PATCH = [
  '- id: ui-settings-general',
  '  name: "@deepseek-ai/dsh-client-ui-settings-general"',
  '  config:',
  '    welcomeNoticeVersion: 2026-08-13.1',
  '- id: agent-default-model',
  '  name: "@deepseek-ai/dsh-agent-default-model"',
  '  config:',
  '    provider: deepseek-account',
  '    model: deepseek-flash',
  '    reasoningEffort: high',
  '- id: ui-theme',
  '  config:',
  '    model: not-this-one',
].join('\r\n');

test('buildDshArgs：桌面端自带 CLI 入口 + --profile acp + --patch 叠加；子进程环境去掉 DEEPSEEK_API_KEY', () => {
  const exe = 'D:\\App\\DeepSeek Harness\\DeepSeek Harness.exe';
  assert.deepEqual(buildDshArgs(exe, 'C:\\data\\dsh-acp.patch.yml'), ['--expose-internals', dshCliEntry(exe), '--profile', 'acp', '--patch', 'C:\\data\\dsh-acp.patch.yml']);
  assert.equal(dshCliEntry(exe), path.join('D:\\App\\DeepSeek Harness', 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'));
  const env = buildCleanChildEnv({ deepseek_api_key: 'x', PATH: 'p' }, { ELECTRON_RUN_AS_NODE: '1' });
  assert.equal(env.deepseek_api_key, undefined);
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(dshCwd('d:\\work\\proj'), 'D:\\work\\proj');
  assert.equal(dshCwd('\\\\server\\share'), '\\\\server\\share');
});

test('ensureDshPatchFile：写进数据目录，只设“工作区沙箱 + 不过问”；内容不变不重写', async (t) => {
  const dir = path.join(await makeTempDir(t, 'dsh-patch-'), 'nested');
  const file = ensureDshPatchFile(dir);
  assert.equal(file, path.join(dir, DSH_PATCH_FILE_NAME));
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text, DSH_PATCH_CONTENT);
  assert.match(text, /sandbox: workspace-write/);
  assert.match(text, /approval: never/);
  assert.match(text, /defaultPreset: lmss-workspace/);
  assert.doesNotMatch(text, /danger-full-access/);
  const old = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(file, old, old);
  ensureDshPatchFile(dir);
  assert.equal(fs.statSync(file).mtimeMs, old.getTime(), '内容相同不应重写');
  fs.writeFileSync(file, 'stale', 'utf8');
  ensureDshPatchFile(dir);
  assert.equal(fs.readFileSync(file, 'utf8'), DSH_PATCH_CONTENT, '被改过就写回');
});

test('holdDshCwd：同一目录（不分大小写、斜杠方向与结尾斜杠）最后一个进程退出才算“最后一个”，重复释放无效', () => {
  const live = new Map<string, number>();
  const a = holdDshCwd('D:\\Work\\Proj', live);
  const b = holdDshCwd('d:\\work\\proj', live);
  const c = holdDshCwd('d:/work/proj/', live);
  const other = holdDshCwd('D:\\Other', live);
  assert.equal(a(), false);
  assert.equal(a(), false, '重复释放不再计数');
  assert.equal(c(), false);
  assert.equal(b(), true);
  assert.equal(other(), true);
  assert.equal(live.size, 0);
});

test('parseDesktopDefaultModel：只取 agent-default-model 段，不串到下一段', () => {
  assert.deepEqual(parseDesktopDefaultModel(DESKTOP_PATCH), { provider: 'deepseek-account', model: 'deepseek-flash', effort: 'high' });
  assert.equal(parseDesktopDefaultModel('- id: ui-theme\n  config:\n    preference: light\n'), null);
  assert.equal(parseDesktopDefaultModel('- id: agent-default-model\n  config:\n    model: x\n'), null); // 缺 provider
});

test('dshModelOptions / dshRuntimeInfo：provider/model 为 ID，显示名带账号/API，账号在前', () => {
  const models = dshModelOptions(CONFIG);
  assert.deepEqual(models.map((m) => m.id), [
    'deepseek-account/deepseek-flash',
    'deepseek-account/deepseek-v4-pro',
    'deepseek-official/deepseek-v4-flash',
    'deepseek-official/deepseek-flash',
    'deepseek-official/deepseek-v4-pro',
  ]);
  assert.equal(models[0]!.label, 'DeepSeek-V4.1-Flash · 账号');
  assert.deepEqual(models[0]!.efforts, ['off', 'low', 'high', 'max']);
  assert.deepEqual(dshRuntimeInfo(CONFIG), { model: 'deepseek-official/deepseek-v4-flash', displayModel: 'deepseek-v4-flash · API', effort: 'high' });
  assert.deepEqual(dshModelOptions(undefined), []);
});

test('dshConfigUpdates：没指定就跟随桌面端；只写模型名按桌面端 provider 补全；相同值不发；effort 就近映射', () => {
  const desktop = { provider: 'deepseek-account', model: 'deepseek-flash', effort: 'high' };
  assert.deepEqual(dshConfigUpdates(CONFIG, undefined, undefined, desktop), [{ configId: 'model', value: '["deepseek-account","deepseek-flash"]' }]);
  assert.deepEqual(dshConfigUpdates(CONFIG, 'deepseek-v4-pro', 'xhigh', desktop), [
    { configId: 'model', value: '["deepseek-account","deepseek-v4-pro"]' },
    { configId: 'reasoning_effort', value: 'max' },
  ]);
  assert.deepEqual(dshConfigUpdates(CONFIG, 'deepseek-official/deepseek-v4-flash', 'medium', null), []); // 与当前值相同
  assert.deepEqual(dshConfigUpdates(CONFIG, undefined, 'off', null), [{ configId: 'reasoning_effort', value: 'off' }]);
  assert.deepEqual(dshConfigUpdates(CONFIG, undefined, undefined, null), []); // 续聊且没指定：保持会话现状
  assert.equal(normalizeDshEffort('minimal'), 'off');
});

test('模型清单兜底与匹配：只写模型名时取账号那一项；默认兜底只有 deepseek-flash', () => {
  assert.deepEqual(BUILTIN_MODELS.dsh.map((m) => m.id), ['deepseek-account/deepseek-flash', 'deepseek-official/deepseek-flash']);
  const hit = matchModelOption('dsh', BUILTIN_MODELS.dsh, 'deepseek-flash');
  assert.equal(hit?.id, 'deepseek-account/deepseek-flash');
  assert.equal(matchModelOption('dsh', BUILTIN_MODELS.dsh, 'DeepSeek-V4.1-Flash · API')?.id, 'deepseek-official/deepseek-flash');
});

test('session/update：整段消息按 messageId 合并、步与步之间空一行；工具更新沿用标题并记写入文件；只认本会话', () => {
  const { cb, calls } = recorder();
  const state = newDshTurnState();
  state.sessionId = 's1';
  const on = createDshUpdateHandler(1, cb, state, 'D:\\ws');
  const upd = (u: Record<string, unknown>, sessionId = 's1') => on('session/update', { sessionId, update: u });
  upd({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '先看看文件。' } });
  upd({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'write_file', kind: 'other', status: 'in_progress', rawInput: { path: 'a.txt', content: 'x' } });
  upd({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [] });
  upd({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想一下' } });
  upd({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '写好了。' } });
  upd({ sessionUpdate: 'agent_message_chunk', messageId: 'm9', content: { type: 'text', text: '别的会话' } }, 's2');
  assert.deepEqual(calls, [
    ['delta', '先看看文件。'],
    ['activity', '调用工具 write_file', 'write_file', 'started', '{"path":"a.txt","content":"x"}'],
    ['activity', '调用工具 write_file', 'write_file', 'completed', undefined],
    ['file', 'd:\\ws\\a.txt'],
    ['thinking', '想一下'],
    ['delta', '\n\n写好了。'],
  ]);
  assert.deepEqual(state.messages.map((m) => m.text), ['先看看文件。', '写好了。']);
});

test('settleDshTurn：结论取最后一步；取消、额度、登录错误分别处理', () => {
  const run = (outcome: { stopReason?: string } | Error, texts: string[] = []) => {
    const { cb, calls } = recorder();
    const state = newDshTurnState();
    state.messages = texts.map((text, i) => ({ id: `m${i}`, text }));
    settleDshTurn(1, cb, state, outcome);
    assert.equal(state.messages.length, 0);
    return calls;
  };
  assert.deepEqual(run({ stopReason: 'end_turn' }, ['过程', '结论']), [['done', '结论']]);
  assert.deepEqual(run({ stopReason: 'cancelled' }, ['半截']), [['done', '[DeepSeek Harness 回合被取消]\n半截']]);
  assert.deepEqual(run(new Error('Internal error: turn failed: Request quota exhausted.')), [['quota', 'DeepSeek Harness：Request quota exhausted.']]);
  const auth = run(new Error('Internal error: turn failed: Authentication Fails, Your api key: ****4cb8 is invalid'));
  assert.equal(auth[0]![0], 'done');
  assert.match(String(auth[0]![1]), /请打开 DeepSeek Harness 桌面端确认已登录/);
  assert.deepEqual(run(new Error('boom')), [['done', '[DeepSeek Harness 回合以错误结束：boom]']]);
});

test('answerDshPermission：一律选拒绝项，没有就 cancelled', () => {
  const opts = [
    { optionId: 'a', kind: 'allow_once' },
    { optionId: 'r', kind: 'reject_once' },
  ];
  assert.deepEqual(answerDshPermission({ options: opts }), { outcome: { outcome: 'selected', optionId: 'r' } });
  assert.deepEqual(answerDshPermission({ options: [{ optionId: 'a', kind: 'allow_once' }] }), { outcome: { outcome: 'cancelled' } });
});

const LOG = [
  { type: 'session', version: 4, id: 'session-x', cwd: 'D:\\ws' },
  { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '列出文件' }], source: { kind: 'user' }, role: 'user' } },
  { type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '用 glob' }, { type: 'text', text: '我来看看' }] } } },
  { type: 'tool/call', seq: 3, data: { callId: 'c1', name: 'glob', arguments: '{"pattern":"*"}' } },
  { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'No files found' }], isError: false } }, surfaceOp: 'append' },
  { type: 'tool/result', seq: 5, data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: '重复' }] } }, surfaceOp: 'replace' },
  { type: 'user/message', seq: 6, data: { content: [{ type: 'text', text: '系统注入' }], source: { kind: 'system' } } },
  { type: 'assistant/message', seq: 7, data: { message: { role: 'assistant', content: [{ type: 'text', text: '没有文件。' }] } } },
]
  .map((e) => JSON.stringify(e))
  .join('\n');

test('dshLogToTranscript：用户消息、思考、正文、工具调用与结果；跳过非用户来源与非 append 结果', () => {
  assert.deepEqual(dshLogToTranscript(LOG + '\n{坏行'), [
    { role: 'user', blocks: [{ type: 'text', text: '列出文件' }] },
    {
      role: 'assistant',
      blocks: [
        { type: 'thinking', text: '用 glob' },
        { type: 'text', text: '我来看看' },
        { type: 'tool_use', toolName: 'glob', detail: '{"pattern":"*"}' },
        { type: 'tool_result', toolName: 'glob', isError: false, detail: 'No files found' },
        { type: 'text', text: '没有文件。' },
      ],
    },
  ]);
});

test('findDshSessionLog / readHistory：ACP 会话目录（裸 UUID）与 session-<id>，取版本最高的 zstd 日志', async (t) => {
  const home = await makeTempDir(t, 'dsh-home-');
  const id = '08d19e2e-b458-4be4-a208-e7490cdd1b97';
  const dir = path.join(home, 'sessions', '--D-ws--', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v3.jsonl'), '{"type":"session"}\n');
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(LOG)));
  const file = findDshSessionLog(home, id);
  assert.equal(file, path.join(dir, 'session.v4.jsonl.zstd'));
  assert.equal(dshLogToTranscript(readDshSessionLog(file!)).length, 2);
  const legacy = path.join(home, 'sessions', '--D-ws--', 'session-abc');
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'session.jsonl'), LOG);
  assert.equal(findDshSessionLog(home, 'abc'), path.join(legacy, 'session.jsonl'));
  assert.equal(findDshSessionLog(home, '../x'), null);
  assert.equal(findDshSessionLog(home, 'nope'), null);
});

test('DshAdapter：不提供原生终端接手；没跑过会话时 listModels 为空（由内建清单兜底）', async () => {
  const a = new DshAdapter();
  assert.equal((a as { buildAttachSpec?: unknown }).buildAttachSpec, undefined);
  assert.equal(a.supportsMultiProfile, false);
  assert.ok(Array.isArray(await a.listModels()));
});

test('resolveDshExe：先认 dsh:// 协议登记，再看 %LOCALAPPDATA%\\Programs；要求旁边有 resources\\app.asar', async (t) => {
  const root = await makeTempDir(t, 'dsh-exe-');
  const make = (dir: string, withAsar = true): string => {
    fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
    const exe = path.join(dir, 'DeepSeek Harness.exe');
    fs.writeFileSync(exe, '');
    if (withAsar) fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), '');
    return exe;
  };
  const registered = make(path.join(root, 'App', 'DeepSeek Harness'));
  const reg = (exe: string) => () => `\r\nHKEY_CURRENT_USER\\Software\\Classes\\dsh\\shell\\open\\command\r\n    (Default)    REG_SZ    "${exe}" "%1"\r\n`;
  assert.equal(resolveDshExe({}, reg(registered)), registered);
  const local = path.join(root, 'Local');
  const fallback = make(path.join(local, 'Programs', 'DeepSeek Harness'));
  const noReg = () => {
    throw new Error('not found');
  };
  assert.equal(resolveDshExe({ LOCALAPPDATA: local }, noReg), fallback);
  const broken = make(path.join(root, 'Broken'), false);
  assert.equal(resolveDshExe({ LOCALAPPDATA: local }, reg(broken)), fallback); // 登记的那个缺 app.asar，退到默认目录
  assert.throws(() => resolveDshExe({}, noReg), ExeNotFoundError);
});

test('dshErrorText：Internal error 带上 details；会话被桌面端占着时说清楚怎么办', () => {
  assert.equal(dshErrorText(new RpcError(-32603, 'Internal error', { details: 'disk full' })), 'Internal error：disk full');
  assert.equal(dshErrorText(new Error('plain')), 'plain');
  const owned = dshErrorText(new RpcError(-32603, 'Internal error', { details: 'session "abc" is already owned by an active write handle' }));
  assert.match(owned, /桌面端/);
  assert.match(owned, /再发一次/);
});
