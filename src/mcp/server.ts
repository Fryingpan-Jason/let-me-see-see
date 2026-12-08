// 蓝图 #23 · Layer 5：插在主控上的 MCP 插座（stdio，服务名固定 agenthub）。
// 允许导入：node:fs/promises、@modelcontextprotocol/sdk、zod、../shared/types.js、../shared/paths.js、../infra/runtime-file.js
// （绝不导入 registry-store 或 adapters）。
//
// - AGENTHUB_CHILD=1（自己是子代理）：返回空工具列表，拒绝一切调用（decisions 第 19 行）。
// - Daemon 没开：所有工具直接返回“AgentHub 未运行，请执行 agenthub start”，绝不暗中拉起（decisions 第 35 行）。
// - 每次调用现读 runtime.json，Daemon 重启换了端口 / 令牌也能自动跟上。
// - 工具描述文案逐字取自 design.md §7.1。
// - 客户端没声明 MCP Apps 能力时只有 7 个纯文本工具：UI 工具与资源默认禁用、spawn 不带 _meta，
//   initialize 声明了能力才打开（design §6.4）。

import { readFile } from 'node:fs/promises';
import { McpServer, type RegisteredResource, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { HARNESS_TYPES } from '../shared/types.js';
import { normalizeTaskId } from '../shared/paths.js';
import { readRuntimeInfo } from '../infra/runtime-file.js';

export const SERVER_NAME = 'agenthub';
export const SERVER_VERSION = '0.1.0';
/**
 * Daemon 未运行时的提示（Aaron 拍板 1.B）：请用户在自己的独立终端里启动。
 * 实测 Antigravity 的 run_command 会在命令结束时回收 agenthub start 拉起的 Daemon，主控别在受限命令框里自己起。
 */
export const NOT_RUNNING_MESSAGE =
  'AgentHub 未运行。请让用户在自己的独立终端里执行 agenthub start（不要在主控的沙箱命令框里直接启动，否则命令结束时会被系统回收）。';
export const CHILD_REFUSED_MESSAGE = '当前进程是 AgentHub 子代理（AGENTHUB_CHILD=1），禁止调用 AgentHub';

/** MCP 侧只给 HTTP 请求留出比 wait 服务端超时更长的余量。 */
const FETCH_TIMEOUT_GRACE_MS = 15_000;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

export const UI_EXTENSION = 'io.modelcontextprotocol/ui';
export const AGY_UI_EXTENSION = 'com.google.antigravity/ui';
export const APP_MIME = 'text/html;profile=mcp-app';
export const CARD_URI = 'ui://agenthub/card.html';
export const PANEL_URI = 'ui://agenthub/panel.html';
const PANEL_LIST_LIMIT = 200;
const PREVIEW_CHARS = 120;
const WAKE_TURNS = 3;
const WAKE_TEXT_CHARS = 80;

export const TOOL_DESCRIPTIONS = {
  spawn:
    'Start a subagent using an official local CLI harness. Required: `harness` (`claude` | `codex` | `agy`), `cwd`, `prompt`. Optional: `owner_token` (pass your existing `owner_token` so multiple tasks in this conversation share one token for `wait`), `name`, `model`, `effort`, `owner_label`. ' +
    'Per-harness quick reference: `claude` — optional `model` (e.g. `opus`, `sonnet`; omit for the default), optional `effort` (`low` | `medium` | `high` | `xhigh` | `max`). `codex` — optional `model` (omit for the default), optional `effort` (`low` | `medium` | `high` | `xhigh`). `agy` — optional `model` (omit for the default), optional `effort` (`low` | `medium` | `high` | `xhigh`). ' +
    'Omit `model` / `effort` unless the user asked for specific ones. Do NOT inspect AgentHub source code or local CLI settings files to look up flags — everything you need is in this description. ' +
    'Returns immediately with numeric `task_id` (displayed as `#N`), `owner_token`, `latest_seq`, and `status_url`. Does NOT block; call `wait` with `after_seq` to collect results. ' +
    'If an `open_panel` tool is available, you may call it once after your first `spawn` to open the live side panel for the user.',
  wait:
    'Wait for new events across your tasks using cursor `after_seq` (events are never deleted on read; pass previous `last_seq` on next call). ' +
    '`timeout_seconds` defaults to 45; keep each call at 50 seconds or less to stay under host MCP hard timeouts (60–180s depending on the app). If it returns `still_running`, simply call `wait` again with the same `after_seq`. ' +
    'Returns immediately on `turn_completed`, `turn_failed`, `handback_completed` (includes optional human note, latest reply, and `handback_package` with the user\'s verbatim messages, the subagent\'s answers, changed files, and a `completeness` flag), `user_takeover` (you may work on other things instead of polling tightly), `user_detached`, `claimed`, `quota_exhausted`, `round_limit_reached`, `watchdog_timeout`, `interrupted_by_restart`, `interrupted_by_stop`, or `failed`. If `cursor_expired`, call `status` to resync.',
  reply:
    'Send a follow-up instruction to an `idle` subagent by `task_id` (accepts `1` or `#1`) and matching `owner_token`. Returns immediately without blocking; collect the result via `wait`. Automatically resumes the underlying official session even after idle recycling or daemon restart.',
  status:
    'Non-blocking snapshot of recent tasks sorted by activity (`limit` / `before` pagination). Use to inspect progress, conflict warnings, or resync `latest_seq`.',
  cancel:
    'Interrupt a running turn and return the task to `idle` (session is preserved for later `reply`). Requires matching `owner_token`.',
  transcript: 'Read paginated full conversation history when `wait` output is truncated (`offset`, `limit`).',
  claim:
    'Transfer ownership of any existing `task_id` to your conversation. `owner_token` is optional — if omitted (e.g., after context compaction or in a fresh chat), a new `owner_token` is generated and returned. Previous owner is notified via `claimed`.',
} as const;

export const APP_TOOL_DESCRIPTIONS = {
  open_panel:
    'Open the AgentHub side panel, where the user watches subagents live, chats with them directly and hands them back to you. Optional `task_id` preselects a task. Does not change any task.',
  app: 'AgentHub side panel internal action. Only the panel UI calls this.',
} as const;

type ToolResult = { content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
type Json = Record<string, unknown>;

const taskIdSchema = z.union([z.string(), z.number()]).describe('Task id, e.g. "1" or "#1"');

class DaemonNotRunning extends Error {}

/** 经 runtime.json 找到 Daemon，带主令牌调本地 HTTP。 */
async function callDaemon(
  method: 'GET' | 'POST',
  pathAndQuery: string,
  body?: unknown,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  cancel?: AbortSignal,
): Promise<unknown> {
  const rt = await readRuntimeInfo();
  if (!rt) throw new DaemonNotRunning();
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${rt.port}${pathAndQuery}`, {
      method,
      headers: { Authorization: `Bearer ${rt.masterToken}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      // 主控取消（MCP notifications/cancelled）与超时任一触发即断开本地 HTTP，Daemon 随即注销等待者
      signal: cancel ? AbortSignal.any([cancel, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if ((err as Error).name === 'TimeoutError') throw new Error('等待 AgentHub 响应超时');
    if (cancel?.aborted) throw new Error('调用已被主控取消');
    throw new DaemonNotRunning(); // 连接被拒：runtime.json 残留但 Daemon 已不在
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : `AgentHub 返回 HTTP ${res.status}`);
  return json;
}

async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    const data = await fn();
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  } catch (err) {
    const message = err instanceof DaemonNotRunning ? NOT_RUNNING_MESSAGE : (err as Error).message;
    return { content: [{ type: 'text', text: message }], isError: true };
  }
}

function idOf(raw: string | number): string {
  return normalizeTaskId(String(raw));
}

function query(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** 客户端在 initialize 里声明的界面能力。 */
export function detectUiSupport(caps: unknown): { supportsMcpApps: boolean; supportsAgyAuxPane: boolean } {
  const extensions = (caps as { extensions?: Record<string, unknown> } | undefined)?.extensions;
  const entrypoints = (extensions?.[AGY_UI_EXTENSION] as { entrypoints?: unknown } | undefined)?.entrypoints;
  return {
    supportsMcpApps: Boolean(extensions?.[UI_EXTENSION]),
    supportsAgyAuxPane: Array.isArray(entrypoints) && entrypoints.includes('aux_pane'),
  };
}

/** 给界面的数据一律先剔掉归属令牌（Daemon 本就不回，这里是第二道）。 */
function withoutOwnerToken(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutOwnerToken);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => k !== 'owner_token')
      .map(([k, v]) => [k, withoutOwnerToken(v)]),
  );
}

function appResult(data: unknown, text?: string): ToolResult {
  const clean = withoutOwnerToken(data) as Json;
  return { content: [{ type: 'text', text: text ?? JSON.stringify(clean) }], structuredContent: clean };
}

async function appRun(fn: () => Promise<unknown>): Promise<ToolResult> {
  const r = await run(fn);
  return r.isError ? r : appResult(JSON.parse(r.content[0]!.text));
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 侧栏拿它调 app.sendMessage() 叫醒主控；以用户口吻写。 */
function wakeMessage(taskId: string, handbackId: string, pkg: Json): string {
  const turns = (pkg.human_turns ?? []) as Array<{ text: string }>;
  const files = (pkg.workspace_diff ?? []) as string[];
  const said = turns.slice(-WAKE_TURNS).map((t) => `「${clip(t.text, WAKE_TEXT_CHARS)}」`);
  const parts = [
    `【AgentHub 交还】子代理 #${taskId} 交还给你继续了（task_id=${taskId}，handback_id=${handbackId}）。`,
    turns.length > 0 ? `我在侧边面板和它聊了 ${turns.length} 轮：${said.join('')}。` : '我没有在面板里给它发新消息。',
    `改动文件 ${files.length} 个。`,
    typeof pkg.human_note === 'string' && pkg.human_note !== '' ? `我的备注：${clip(pkg.human_note, WAKE_TEXT_CHARS * 3)}` : '',
    pkg.completeness === 'complete' ? '' : '这次的记录可能不完整，接着做之前请先核对工作区。',
    '请调用 wait 读取 handback_completed 事件里的 handback_package，然后接着推进。',
  ];
  return parts.filter(Boolean).join('');
}

/** spawn 内联卡片要的精简字段；只取白名单，绝不带归属令牌。 */
async function spawnCard(spawned: Json, args: Json): Promise<Json> {
  let task: Json = {};
  try {
    const list = (await callDaemon('GET', `/api/tasks${query({ task_id: String(spawned.task_id) })}`)) as { tasks?: Json[] };
    task = list.tasks?.[0] ?? {};
  } catch {
    // 任务已经派出去了：卡片拿不到详情就用入参兜底，不能让 spawn 报错
  }
  return {
    task_id: spawned.task_id,
    display_id: spawned.display_id,
    name: task.name ?? args.name ?? '',
    harness: task.harness ?? args.harness,
    model: task.model ?? args.model ?? null,
    effort: task.effort ?? args.effort ?? null,
    cwd: task.cwd ?? args.cwd,
    state: spawned.state,
    prompt_preview: clip(String(args.prompt ?? ''), PREVIEW_CHARS),
  };
}

/** 注册 MCP Apps 的资源与工具，全部默认禁用；返回的开关在 initialize 之后按能力打开。 */
function registerAppSurface(server: McpServer): Array<RegisteredTool | RegisteredResource> & { openPanel: RegisteredTool } {
  const items: Array<RegisteredTool | RegisteredResource> = [];

  for (const [name, uri, file] of [
    ['agenthub-card', CARD_URI, 'card.html'],
    ['agenthub-panel', PANEL_URI, 'panel.html'],
  ] as const) {
    const meta = { ui: { prefersBorder: false } };
    items.push(
      server.registerResource(name, uri, { mimeType: APP_MIME, _meta: meta }, async () => ({
        contents: [{ uri, mimeType: APP_MIME, text: await readFile(new URL(`../mcp-app/${file}`, import.meta.url), 'utf8'), _meta: meta }],
      })),
    );
  }

  const openPanel = server.registerTool(
    'open_panel',
    { description: APP_TOOL_DESCRIPTIONS.open_panel, inputSchema: { task_id: taskIdSchema.optional() } },
    async (a) => {
      const r = await run(async () => {
        const selected = a.task_id === undefined ? null : idOf(a.task_id);
        try {
          const list = (await callDaemon('GET', `/api/tasks${query({ include_archived: 0, limit: PANEL_LIST_LIMIT })}`)) as { tasks: unknown[] };
          return { selected_task_id: selected, tasks_count: list.tasks.length, note: '' };
        } catch (err) {
          if (!(err instanceof DaemonNotRunning)) throw err;
          return { selected_task_id: selected, tasks_count: 0, note: NOT_RUNNING_MESSAGE };
        }
      });
      if (r.isError) return r;
      const { note, ...data } = JSON.parse(r.content[0]!.text) as { note: string; selected_task_id: string | null; tasks_count: number };
      return appResult(data, note || `已打开 AgentHub 面板（当前 ${data.tasks_count} 个任务）。`);
    },
  );
  items.push(openPanel);

  const appOnly = { _meta: { ui: { visibility: ['app'] } }, description: APP_TOOL_DESCRIPTIONS.app };
  const byId = { task_id: taskIdSchema };
  const post = (id: string | number, action: string, body: unknown = {}) => callDaemon('POST', `/api/tasks/${idOf(id)}/${action}`, body);

  items.push(
    server.registerTool('app_snapshot', { ...appOnly, inputSchema: {} }, () =>
      appRun(async () => {
        try {
          const [list, health] = await Promise.all([
            callDaemon('GET', `/api/tasks${query({ include_archived: 1, limit: PANEL_LIST_LIMIT })}`),
            callDaemon('GET', '/api/health'),
          ]);
          return { daemon_ok: true, health, ...(list as Json) };
        } catch (err) {
          if (!(err instanceof DaemonNotRunning)) throw err;
          return { daemon_ok: false, error: NOT_RUNNING_MESSAGE };
        }
      }),
    ),
    server.registerTool('app_task_detail', { ...appOnly, inputSchema: byId }, (a) =>
      appRun(() => callDaemon('GET', `/api/tasks/${idOf(a.task_id)}/panel-detail`)),
    ),
    server.registerTool('app_panel_takeover', { ...appOnly, inputSchema: byId }, (a) => appRun(() => post(a.task_id, 'panel-takeover'))),
    server.registerTool('app_human_turn', { ...appOnly, inputSchema: { ...byId, message: z.string() } }, (a) =>
      appRun(() => post(a.task_id, 'human-turn', { text: a.message })),
    ),
    server.registerTool('app_handback', { ...appOnly, inputSchema: { ...byId, human_note: z.string().optional() } }, (a) =>
      appRun(async () => {
        const r = (await post(a.task_id, 'handback', a.human_note ? { human_note: a.human_note } : {})) as Json;
        return { ...r, wake_message: wakeMessage(String(r.task_id), String(r.handback_id), r.handback_package as Json) };
      }),
    ),
    server.registerTool('app_resume_limit', { ...appOnly, inputSchema: byId }, (a) => appRun(() => post(a.task_id, 'resume-limit'))),
    server.registerTool('app_retry', { ...appOnly, inputSchema: byId }, (a) => appRun(() => post(a.task_id, 'retry'))),
    server.registerTool('app_abort', { ...appOnly, inputSchema: byId }, (a) => appRun(() => post(a.task_id, 'abort'))),
    server.registerTool('app_archive', { ...appOnly, inputSchema: { ...byId, archived: z.boolean().optional() } }, (a) =>
      appRun(() => post(a.task_id, 'archive', { archived: a.archived !== false })),
    ),
    server.registerTool('app_open_terminal', { ...appOnly, inputSchema: byId }, (a) =>
      appRun(() => post(a.task_id, 'handoff', { detach: false })),
    ),
  );

  for (const item of items) item.enabled = false;
  return Object.assign(items, { openPanel });
}

export function buildAgentHubServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  let ui = false;

  const spawn = server.registerTool(
    'spawn',
    {
      description: TOOL_DESCRIPTIONS.spawn,
      inputSchema: {
        harness: z.enum(HARNESS_TYPES as [string, ...string[]]),
        cwd: z.string().describe('Absolute working directory for the subagent'),
        prompt: z.string(),
        owner_token: z.string().optional(),
        name: z.string().optional(),
        model: z.string().optional(),
        effort: z.string().optional().describe('Reasoning effort, e.g. low / medium / high / xhigh (claude also max)'),
        profile: z.string().optional(),
        owner_label: z.string().optional(),
      },
    },
    async (a) => {
      const r = await run(() => callDaemon('POST', '/api/tasks', a));
      if (!ui || r.isError) return r;
      return { ...r, structuredContent: await spawnCard(JSON.parse(r.content[0]!.text) as Json, a) };
    },
  );

  server.registerTool(
    'wait',
    {
      description: TOOL_DESCRIPTIONS.wait,
      inputSchema: {
        owner_token: z.string().optional(),
        task_ids: z.array(taskIdSchema).optional(),
        after_seq: z.number().int().min(0).optional(),
        timeout_seconds: z.number().min(0).max(600).optional(),
      },
    },
    (a, extra) =>
      run(() => {
        const timeoutMs = (a.timeout_seconds ?? 600) * 1000 + FETCH_TIMEOUT_GRACE_MS;
        return callDaemon(
          'GET',
          `/api/events/wait${query({
            owner_token: a.owner_token,
            task_ids: a.task_ids?.map(idOf).join(','),
            after_seq: a.after_seq ?? 0,
            timeout_seconds: a.timeout_seconds,
          })}`,
          undefined,
          timeoutMs,
          extra.signal,
        );
      }),
  );

  server.registerTool(
    'reply',
    {
      description: TOOL_DESCRIPTIONS.reply,
      inputSchema: { task_id: taskIdSchema, message: z.string(), owner_token: z.string() },
    },
    (a) => run(() => callDaemon('POST', `/api/tasks/${idOf(a.task_id)}/reply`, { message: a.message, owner_token: a.owner_token })),
  );

  server.registerTool(
    'status',
    {
      description: TOOL_DESCRIPTIONS.status,
      inputSchema: {
        owner_token: z.string().optional(),
        task_id: taskIdSchema.optional(),
        limit: z.number().int().min(1).max(200).optional(),
        before: z.string().optional(),
      },
    },
    (a) =>
      run(() =>
        callDaemon(
          'GET',
          `/api/tasks${query({
            owner_token: a.owner_token,
            task_id: a.task_id === undefined ? undefined : idOf(a.task_id),
            limit: a.limit,
            before: a.before,
          })}`,
        ),
      ),
  );

  server.registerTool(
    'cancel',
    { description: TOOL_DESCRIPTIONS.cancel, inputSchema: { task_id: taskIdSchema, owner_token: z.string() } },
    (a) => run(() => callDaemon('POST', `/api/tasks/${idOf(a.task_id)}/cancel`, { owner_token: a.owner_token })),
  );

  server.registerTool(
    'transcript',
    {
      description: TOOL_DESCRIPTIONS.transcript,
      inputSchema: {
        task_id: taskIdSchema,
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    (a) => run(() => callDaemon('GET', `/api/tasks/${idOf(a.task_id)}/transcript${query({ offset: a.offset, limit: a.limit })}`)),
  );

  server.registerTool(
    'claim',
    {
      description: TOOL_DESCRIPTIONS.claim,
      inputSchema: { task_id: taskIdSchema, owner_token: z.string().optional(), owner_label: z.string().optional() },
    },
    (a) =>
      run(() =>
        callDaemon('POST', `/api/tasks/${idOf(a.task_id)}/claim`, {
          ...(a.owner_token ? { owner_token: a.owner_token } : {}),
          ...(a.owner_label ? { owner_label: a.owner_label } : {}),
        }),
      ),
  );

  const appSurface = registerAppSurface(server);
  // 能力要到 initialize 才知道，而资源能力必须在连接前注册：所以先全部注册、默认禁用，这里再按客户端打开
  server.server.oninitialized = () => {
    const support = detectUiSupport(server.server.getClientCapabilities());
    ui = support.supportsMcpApps;
    if (!ui) return;
    spawn._meta = { ui: { resourceUri: CARD_URI } };
    appSurface.openPanel._meta = {
      ui: { resourceUri: PANEL_URI },
      ...(support.supportsAgyAuxPane
        ? { [AGY_UI_EXTENSION]: { entrypoints: [{ type: 'aux_pane', title: 'AgentHub' }, { type: 'global', title: 'AgentHub' }] } }
        : {}),
    };
    for (const item of appSurface) item.enabled = true;
  };

  return server;
}

/** 子代理模式：声明工具能力但列表为空，任何调用一律拒绝。 */
export function buildChildModeServer(): Server {
  const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({
    content: [{ type: 'text' as const, text: CHILD_REFUSED_MESSAGE }],
    isError: true,
  }));
  return server;
}

function isEntryPoint(): boolean {
  return /[\\/]mcp[\\/]server\.js$/.test(process.argv[1] ?? '');
}

if (isEntryPoint()) {
  const transport = new StdioServerTransport();
  const server = process.env.AGENTHUB_CHILD === '1' ? buildChildModeServer() : buildAgentHubServer();
  await server.connect(transport);
}
