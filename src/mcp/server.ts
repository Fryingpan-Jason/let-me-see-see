// 蓝图 #23 · Layer 5：插在主控上的 MCP 插座（stdio，服务名固定 agenthub）。
// 允许导入：node:fs/promises、@modelcontextprotocol/sdk、zod、../shared/types.js、../shared/paths.js、../infra/runtime-file.js、../infra/security.js
// （绝不导入 registry-store 或 adapters）。
//
// - AGENTHUB_CHILD=1（自己是子代理）：返回空工具列表，拒绝一切调用（decisions 第 19 行）。
// - Daemon 没开：所有工具直接返回“AgentHub 未运行，请执行 agenthub start”，绝不暗中拉起（decisions 第 35 行）。
// - 每次调用现读 runtime.json，Daemon 重启换了端口 / 令牌也能自动跟上。
// - 工具描述文案逐字取自 design.md §7.1。
// - 客户端没声明 MCP Apps 能力时只有 7 个纯文本工具：UI 工具与资源默认禁用、spawn 不带 _meta，
//   initialize 声明了能力才打开（design §6.4）。

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpServer, type RegisteredResource, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { HARNESS_TYPES } from '../shared/types.js';
import { normalizeTaskId } from '../shared/paths.js';
import { belongsToHost, buildConversations, defaultSelectedTaskId, formatHostName } from '../shared/panel-snapshot.js';
import { readRuntimeInfo } from '../infra/runtime-file.js';
import { deriveConversationOwnerToken, ownerGroupOf } from '../infra/security.js';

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
/** ChatGPT 桌面端（Codex）的插件扩展入口：对话右侧面板的标签页 + 左侧栏；主控调 open_panel 时也直接开成标签页。 */
const CODEX_PANEL_META = {
  ui: { resourceUri: PANEL_URI },
  'openai/ui': { entrypoints: [{ type: 'thread' }, { type: 'global' }], preferredModelDisplayMode: 'fullscreen' },
};
/** ChatGPT 读的页面级提示：面板默认进标签页；聊天卡片取消它默认的 200px 最小高度（否则卡片下面一大块空白）。 */
const CODEX_RESOURCE_META: Record<string, Record<string, unknown>> = {
  [PANEL_URI]: { 'openai/ui': { preferredDisplayMode: 'fullscreen', availableDisplayModes: ['inline', 'fullscreen'] } },
  [CARD_URI]: { 'openai/widgetMinFrameHeight': 0, 'openai/widgetHeightHint': 72 },
};
const PANEL_LIST_LIMIT = 200;
const PREVIEW_CHARS = 120;
const MAX_PANEL_SCOPES = 200;
export const SCOPE_EXPIRED_MESSAGE = '这个面板的对话绑定已失效，请让主控重新调用 open_panel';

const MODEL_CHEATSHEET =
  'Copy these model names directly; do NOT look them up in CLI help, AgentHub source, or local config files. ' +
  '`codex`: `gpt-6-luna` (cheapest), `gpt-6.2-sol` (balanced), `gpt-6.2-astra` (flagship); effort `low|medium|high|xhigh|max|ultra` (no `ultra` on gpt-6-luna). ' +
  '`claude`: `haiku` | `sonnet` | `opus`; effort `low|medium|high|xhigh|max`. ' +
  '`agy`: `gemini-4-hydrogen-{low,medium,high,xhigh}`, `gemini-4-carbon-{low,medium,high}`, `gemini-4-neon-{low,medium,high,xhigh}`, `claude-sonnet-5-5-{low,medium,high}`, `claude-opus-5-5-{low,medium,high}` (the suffix already sets the effort). ';

/** 进每个主控系统提示词的服务说明：面板在哪看。 */
export const SERVER_INSTRUCTIONS =
  'AgentHub panel: the user watches and steers subagents in the AgentHub panel. ' +
  'If you have a built-in browser tool (for example the Claude desktop app’s `mcp__Claude_Browser__navigate`), the panel lives there: ' +
  'right after each `spawn`, and whenever the user asks to open / see the panel or a subagent, or the AgentHub card tells you the user clicked “打开面板”, ' +
  'navigate the built-in browser to the `panel_page_url` from `spawn` (or from `open_panel` with `window: false`), reusing the AgentHub tab if one is already open. ' +
  'Make sure that pane is visible to the user. When the host says an AgentHub widget / card has context for you, read it and act on it. ' +
  'Do not pop an external window in that case. Without a built-in browser, call `open_panel` and it opens a standalone window. ' +
  'Codex / ChatGPT is the exception: do not use a browser for the panel, call `open_panel` instead (the ChatGPT desktop app shows it in its own UI, where the user can also open “AgentHub” from the side panel; the CLI gets a standalone window). ' +
  'Grouping: if your host gives you no conversation ID, pass the `owner_token` from your first `spawn` on every later `spawn` in this conversation, so its subagents stay in one panel group.';

export const TOOL_DESCRIPTIONS = {
  spawn:
    'Start a subagent using an official local CLI harness. Required: `harness` (`claude` | `codex` | `agy`), `cwd`, `prompt`. Optional: `conversation_id` (ALWAYS pass your host\'s native conversation ID, e.g. Antigravity\'s Conversation ID from `<user_information>`, so all tasks in this conversation deterministically share one `owner_token` and group together in the panel), `conversation_title` (optional short readable title of the current conversation so the panel tree labels it clearly), `owner_token` (or pass your existing `owner_token` when `conversation_id` is unavailable), `name` (name by task intent such as `fix-login-bug`, NOT by model or harness name), `model`, `effort`, `fast`, `owner_label`. ' +
    'Omit `model` / `effort` unless the user asked for specific ones. `fast` defaults to `false` to avoid the 1.5x+ Codex priority (fast) usage surcharge; only set `true` when the user explicitly asks for fast. ' +
    'Cost & context discipline: start a fresh `spawn` with a concise handoff for each new independent work unit — especially when an older session has been idle > 55 minutes (prompt cache expired) — instead of continuously `reply`ing to a huge old session. ' +
    MODEL_CHEATSHEET +
    'Returns immediately with numeric `task_id` (displayed as `#N`), `owner_token`, `latest_seq`, and `status_url`. Does NOT block; call `wait` with `after_seq` to collect results. ' +
    'If an `open_panel` tool is available, call `open_panel({ conversation_id, task_id })` (or `open_panel({ owner_token, task_id })`) once after your first `spawn` so the side panel is bound to this conversation.',
  wait:
    'Wait for new events across your tasks using cursor `after_seq` (events are never deleted on read; pass previous `last_seq` on next call). ' +
    '`timeout_seconds` defaults to 45; keep each call at 50 seconds or less to stay under host MCP hard timeouts (60–180s depending on the app). If it returns `still_running`, simply call `wait` again with the same `after_seq`. ' +
    'Returns immediately on `turn_completed`, `turn_failed`, `handback_completed` (includes optional human note, latest reply, and `handback_package` with the user\'s verbatim messages, the subagent\'s answers, changed files, and a `completeness` flag), `user_takeover` (you may work on other things instead of polling tightly), `user_detached`, `claimed`, `quota_exhausted`, `round_limit_reached`, `watchdog_timeout`, `interrupted_by_restart`, `interrupted_by_stop`, or `failed`. If `cursor_expired`, call `status` to resync.',
  reply:
    'Send a follow-up instruction to an `idle` subagent by `task_id` (accepts `1` or `#1`) and matching `owner_token`. Returns immediately without blocking; collect the result via `wait`. Automatically resumes the underlying official session even after idle recycling or daemon restart. ' +
    'If the user chatted with this subagent in the side panel and has not synced it to you yet, the response carries `unsynced_human_chat` (their messages, the answers, changed files) — read it before relying on your previous understanding.',
  status:
    'Non-blocking snapshot of recent tasks sorted by activity (`limit` / `before` pagination). Use to inspect progress, conflict warnings, or resync `latest_seq`.',
  cancel:
    'Interrupt a running turn and return the task to `idle` (session is preserved for later `reply`). Requires matching `owner_token`.',
  transcript:
    'Read-only conversation history when `wait` output is truncated (`offset`, `limit`). Prefer `tail` (e.g. `tail: 6`) to read just the last N messages and save context; ' +
    '`unsynced_only: true` returns only the side-panel chat the user has not synced to you yet (`unsynced_turns: 0` when there is none) without marking it as synced.',
  claim:
    'Transfer ownership of any existing `task_id` to your conversation. `owner_token` is optional — if omitted (e.g., after context compaction or in a fresh chat), a new `owner_token` is generated and returned. Previous owner is notified via `claimed`.',
} as const;

export const APP_TOOL_DESCRIPTIONS = {
  open_panel:
    'Open the AgentHub panel (a standalone small window, or the AgentHub tab in the Antigravity sidebar), where the user watches subagents live, chats with them directly and syncs the result back to you. ' +
    'Pass `conversation_id` (preferred when available, e.g. Antigravity\'s Conversation ID from `<user_information>`) or the `owner_token` from `spawn` so the panel binds strictly to this conversation; optional `task_id` preselects one. Without either it opens a host-scoped conversation tree and remains interactive. Does not change any task.',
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

/** MCP clientInfo.name → 主控归类；认不出就原样记下。 */
export { formatHostName };

export function detectMasterHost(clientName: string | undefined): string | undefined {
  const name = clientName?.trim().toLowerCase();
  if (!name) return undefined;
  return ['antigravity', 'claude', 'codex'].find((host) => name.includes(host)) ?? name.slice(0, 64);
}

interface ScopeEntry {
  ownerToken: string;
  groupId: string;
  label?: string;
  conversationId?: string;
}

/**
 * 面板的对话作用域：iframe 只拿到不透明的 scope_id，归属令牌只留在本进程内存里。
 * MCP 进程重启后旧 scope_id 失效（返回 expired）。
 */
function createScopes() {
  const entries = new Map<string, ScopeEntry>();
  return {
    bind(ownerToken: string, meta?: { label?: string; conversationId?: string }): string {
      for (const [id, entry] of entries) {
        if (entry.ownerToken === ownerToken) {
          if (meta?.label?.trim()) entry.label = clip(meta.label, 48);
          if (meta?.conversationId?.trim()) entry.conversationId = meta.conversationId.trim();
          return id;
        }
      }
      const id = `scope_${crypto.randomUUID().replace(/-/g, '')}`;
      entries.set(id, {
        ownerToken,
        groupId: ownerGroupOf(ownerToken),
        ...(meta?.label?.trim() ? { label: clip(meta.label, 48) } : {}),
        ...(meta?.conversationId?.trim() ? { conversationId: meta.conversationId.trim() } : {}),
      });
      if (entries.size > MAX_PANEL_SCOPES) {
        const oldest = entries.keys().next().value!;
        entries.delete(oldest);
      }
      return id;
    },
    /** 进程重启后界面还拿着旧 scope_id：宿主能证明是哪个对话时，按原号认回来。 */
    restore(scopeId: string, ownerToken: string, conversationId: string): void {
      entries.set(scopeId, { ownerToken, groupId: ownerGroupOf(ownerToken), conversationId });
    },
    get: (scopeId: string): ScopeEntry | undefined => entries.get(scopeId),
    owner: (scopeId: string): string | undefined => entries.get(scopeId)?.ownerToken,
  };
}

type Scopes = ReturnType<typeof createScopes>;

/** spawn 内联卡片要的精简字段；只取白名单，绝不带归属令牌。 */
async function spawnCard(spawned: Json, args: Json, panelHost: string | null): Promise<Json> {
  let task: Json = {};
  let panelUrl: string | null = null;
  if (panelHost !== null) {
    // 面板小窗模式（Claude 等）：卡片「打开面板」按钮经宿主 ui/open-link 打开这个本机地址，Daemon 再弹小窗
    const rt = await readRuntimeInfo().catch(() => null);
    const q = new URLSearchParams({ task: String(spawned.task_id ?? '') });
    if (panelHost) q.set('host', panelHost);
    if (rt) panelUrl = `http://127.0.0.1:${rt.port}/open-panel?${q.toString()}`;
  }
  const pageUrl = panelHost !== null ? await panelPageUrl(panelHost, String(spawned.task_id ?? '')) : null;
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
    ...(panelUrl ? { panel_url: panelUrl } : {}),
    ...(pageUrl ? { panel_page_url: pageUrl } : {}),
  };
}

/** 面板页面本身的地址（给有内置浏览器的主控直接打开）；Daemon 没在跑返回 null。 */
async function panelPageUrl(host: string, taskId: string | null): Promise<string | null> {
  const rt = await readRuntimeInfo().catch(() => null);
  if (!rt) return null;
  const q = new URLSearchParams();
  if (host) q.set('host', host);
  if (taskId) q.set('task', taskId);
  const qs = q.toString();
  return `http://127.0.0.1:${rt.port}/${qs ? `?${qs}` : ''}`;
}

/** Codex 每次调工具都在 _meta.threadId 带上对话号（模型自己拿不到）；别的宿主返回 undefined。 */
function codexThreadId(host: string | undefined, meta: unknown): string | undefined {
  const id = (meta as { threadId?: unknown } | undefined)?.threadId;
  return host === 'codex' && typeof id === 'string' && id.trim() ? id.trim() : undefined;
}

/** 面板在哪：window = Daemon 弹独立小窗（Claude、Codex CLI 等）；agy-sidecar = Antigravity 侧栏插件；agy-legacy = Antigravity 旧辅助栏面板；codex = ChatGPT 桌面端内嵌面板。 */
type PanelMode = 'window' | 'agy-sidecar' | 'agy-legacy' | 'codex';

/** 注册 MCP Apps 的资源与工具，全部默认禁用；返回的开关在 initialize 之后按能力打开。 */
function registerAppSurface(
  server: McpServer,
  scopes: Scopes,
  getHost: () => string | undefined,
): Array<RegisteredTool | RegisteredResource> & {
  openPanel: RegisteredTool;
  /** 打开面板的最小一套：页面资源 + open_panel。 */
  entry: Array<RegisteredTool | RegisteredResource>;
  setPanelMode(mode: PanelMode): void;
} {
  const items: Array<RegisteredTool | RegisteredResource> = [];
  let pendingSelectTaskId: string | null = null;
  let panelMode: PanelMode = 'window';
  /** 让 Daemon 托管的面板（小窗 / 侧栏）下一次快照选中这个任务；尽力而为，失败不影响调用方。 */
  const selectInDaemonPanel = (id: string): Promise<void> =>
    callDaemon('POST', '/api/panel/call', { name: 'app_select_task', args: { task_id: id, host: getHost() } }).then(
      () => undefined,
      () => undefined,
    );

  for (const [name, uri, file] of [
    ['agenthub-card', CARD_URI, 'card.html'],
    ['agenthub-panel', PANEL_URI, 'panel.html'],
  ] as const) {
    const meta = { ui: { prefersBorder: false } };
    items.push(
      server.registerResource(name, uri, { mimeType: APP_MIME, _meta: meta }, async () => ({
        contents: [
          {
            uri,
            mimeType: APP_MIME,
            text: await readFile(new URL(`../mcp-app/${file}`, import.meta.url), 'utf8'),
            _meta: getHost() === 'codex' ? { ...meta, ...CODEX_RESOURCE_META[uri] } : meta,
          },
        ],
      })),
    );
  }

  const resources = [...items];
  const hasTasks = (owner: string): Promise<boolean> =>
    callDaemon('GET', `/api/tasks${query({ owner_token: owner, limit: 1 })}`).then(
      (r) => Boolean((r as { tasks?: unknown[] }).tasks?.length),
      () => false,
    );

  const openPanel = server.registerTool(
    'open_panel',
    {
      description: APP_TOOL_DESCRIPTIONS.open_panel,
      inputSchema: {
        owner_token: z.string().optional(),
        conversation_id: z.string().optional(),
        task_id: taskIdSchema.optional(),
        window: z
          .boolean()
          .optional()
          .describe('Default true. Pass false when you will show `panel_page_url` in your own built-in browser pane instead of popping a window'),
      },
    },
    async (a, extra) => {
      if (panelMode === 'window') {
        const wanted = a.task_id === undefined ? null : idOf(a.task_id);
        if (a.window === false) {
          const page = await panelPageUrl(getHost() ?? '', wanted);
          if (!page) return { content: [{ type: 'text' as const, text: NOT_RUNNING_MESSAGE }], isError: true };
          if (wanted) await selectInDaemonPanel(wanted);
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify({ panel_page_url: page, note: '在你的内置浏览器打开（已有 AgentHub 标签就在那个标签里导航过去），不弹外部窗口。' }),
              },
            ],
          };
        }
        let result: string;
        try {
          result = ((await callDaemon('POST', '/api/panel/open', { task_id: wanted, host: getHost() })) as { result?: string }).result ?? '';
        } catch (err) {
          if (err instanceof DaemonNotRunning) return { content: [{ type: 'text' as const, text: NOT_RUNNING_MESSAGE }], isError: true };
          throw err;
        }
        const pick = wanted ? `，并切到任务 #${wanted}` : '';
        const text =
          result === 'reused'
            ? `AgentHub 面板小窗已经开着${pick}。请提醒用户切到那个窗口查看。`
            : result === 'opened'
              ? `已在独立小窗打开 AgentHub 面板${pick}。`
              : result === 'throttled'
                ? '面板小窗刚刚打开过，请提醒用户查看已弹出的 AgentHub 窗口。'
                : 'AgentHub 所在机器没有桌面环境，无法弹出面板窗口。';
        return { content: [{ type: 'text' as const, text }] };
      }
      if (panelMode === 'agy-sidecar') {
        const wanted = a.task_id === undefined ? null : idOf(a.task_id);
        if (wanted) await selectInDaemonPanel(wanted);
        return {
          content: [
            {
              type: 'text' as const,
              text: `AgentHub 面板在 Antigravity 侧栏的 AgentHub 标签里，会自动跟随当前对话${wanted ? `，已让它选中任务 #${wanted}` : ''}。请提醒用户在侧栏查看，无需再调用 open_panel。`,
            },
          ],
        };
      }
      let convId = a.conversation_id?.trim() || undefined;
      let effectiveOwner = a.owner_token?.trim() || (convId ? deriveConversationOwnerToken(convId) : undefined);
      // Codex 从侧栏点开时不带参数：本对话派过子代理就绑定本对话，否则看整棵对话树
      const threadId = effectiveOwner ? undefined : codexThreadId(getHost(), extra._meta);
      if (threadId && (await hasTasks(deriveConversationOwnerToken(threadId)))) {
        convId = threadId;
        effectiveOwner = deriveConversationOwnerToken(threadId);
      }
      const scopeId = effectiveOwner ? scopes.bind(effectiveOwner, { conversationId: convId }) : null;
      const currentHost = getHost();
      const r = await run(async () => {
        const wanted = a.task_id === undefined ? null : idOf(a.task_id);
        try {
          const list = (await callDaemon(
            'GET',
            `/api/tasks${query({ include_archived: 0, limit: PANEL_LIST_LIMIT, owner_token: effectiveOwner })}`,
          )) as { tasks: Json[] };
          const visible = effectiveOwner ? list.tasks : list.tasks.filter((t) => belongsToHost(t, currentHost));
          const selected = wanted !== null && visible.some((x) => x.task_id === wanted) ? wanted : null;
          return { selected_task_id: selected, tasks_count: visible.length, note: '' };
        } catch (err) {
          if (!(err instanceof DaemonNotRunning)) throw err;
          return { selected_task_id: wanted, tasks_count: 0, note: NOT_RUNNING_MESSAGE };
        }
      });
      if (r.isError) return r;
      const { note, ...data } = JSON.parse(r.content[0]!.text) as { note: string; selected_task_id: string | null; tasks_count: number };
      const where = scopeId ? '已绑定到本对话' : `${formatHostName(currentHost)} 对话树`;
      return appResult({ scope_id: scopeId, ...data }, note || `已打开 AgentHub 面板（${where}，当前 ${data.tasks_count} 个任务）。`);
    },
  );
  items.push(openPanel);

  const appOnly = { _meta: { ui: { visibility: ['app'] } }, description: APP_TOOL_DESCRIPTIONS.app };
  const byId = { task_id: taskIdSchema, scope_id: z.string().optional() };
  type ById = { task_id: string | number; scope_id?: string | undefined };

  /**
   * 核对任务归属：
   * - 未传 scope_id：放行（手动点 + / Plugins 打开的宿主树模式同样可交互）；
   * - 传了 scope_id：核对绑定未过期且任务严格属于该 owner_token（防止跨对话误操作）。
   */
  const authorize = async (a: ById): Promise<string> => {
    const id = idOf(a.task_id);
    if (!a.scope_id) return id;
    const owner = scopes.owner(a.scope_id);
    if (!owner) throw new Error(SCOPE_EXPIRED_MESSAGE);
    await callDaemon('GET', `/api/tasks${query({ task_id: id, owner_token: owner })}`);
    return id;
  };
  const act = (a: ById, action: string, body: unknown = {}) =>
    appRun(async () => callDaemon('POST', `/api/tasks/${await authorize(a)}/${action}`, body));

  items.push(
    server.registerTool(
      'app_snapshot',
      { ...appOnly, inputSchema: { scope_id: z.string().optional(), selected_task_id: taskIdSchema.optional() } },
      (a, extra) =>
        appRun(async () => {
          const reqScope = a.scope_id?.trim() || undefined;
          const currentHost = getHost();
          const hostName = formatHostName(currentHost);
          // ChatGPT 重启后旧面板仍带着旧 scope_id，但调用里有对话号：认回本对话，不让用户看到“绑定已失效”
          const threadId = reqScope && !scopes.get(reqScope) ? codexThreadId(currentHost, extra._meta) : undefined;
          if (reqScope && threadId) scopes.restore(reqScope, deriveConversationOwnerToken(threadId), threadId);

          if (reqScope) {
            const entry = scopes.get(reqScope);
            if (!entry) {
              return { daemon_ok: true, mode: 'conversation', scope: 'expired', host_name: hostName, error: SCOPE_EXPIRED_MESSAGE, tasks: [] };
            }
            try {
              const [list, health] = (await Promise.all([
                callDaemon('GET', `/api/tasks${query({ include_archived: 1, limit: PANEL_LIST_LIMIT, owner_token: entry.ownerToken })}`),
                callDaemon('GET', '/api/health'),
              ])) as [{ tasks: Json[]; next_before: string | null; latest_seq: number; status_url: string }, Json];
              const tasks = list.tasks ?? [];

              let pendingSelect: string | null = null;
              if (pendingSelectTaskId !== null && tasks.some((t) => t.task_id === pendingSelectTaskId)) {
                pendingSelect = pendingSelectTaskId;
                pendingSelectTaskId = null;
              }

              let targetId: string | null = null;
              if (pendingSelect) {
                targetId = pendingSelect;
              } else if (a.selected_task_id !== undefined) {
                const wanted = idOf(a.selected_task_id);
                targetId = tasks.some((t) => t.task_id === wanted) ? wanted : defaultSelectedTaskId(tasks);
              } else {
                targetId = defaultSelectedTaskId(tasks);
              }
              const selectedDetail = targetId
                ? await callDaemon('GET', `/api/tasks/${targetId}/panel-detail`).catch(() => null)
                : null;

              return {
                daemon_ok: true,
                mode: 'conversation',
                scope: 'conversation',
                host_name: hostName,
                health,
                tasks,
                next_before: list.next_before ?? null,
                latest_seq: list.latest_seq,
                status_url: list.status_url,
                selected_detail: selectedDetail,
                ...(pendingSelect ? { pending_select_task_id: pendingSelect } : {}),
              };
            } catch (err) {
              if (!(err instanceof DaemonNotRunning)) throw err;
              return { daemon_ok: false, mode: 'conversation', scope: 'conversation', host_name: hostName, error: NOT_RUNNING_MESSAGE };
            }
          }

          try {
            const [allList, health] = (await Promise.all([
              callDaemon('GET', `/api/tasks${query({ include_archived: 1, limit: PANEL_LIST_LIMIT })}`),
              callDaemon('GET', '/api/health'),
            ])) as [{ tasks: Json[]; next_before: string | null; latest_seq: number; status_url: string }, Json];
            const tasks = (allList.tasks ?? []).filter((t) => belongsToHost(t, currentHost));
            const conversations = buildConversations(tasks);

            let pendingSelect: string | null = null;
            if (pendingSelectTaskId !== null && tasks.some((t) => t.task_id === pendingSelectTaskId)) {
              pendingSelect = pendingSelectTaskId;
              pendingSelectTaskId = null;
            }

            let targetId: string | null = null;
            if (pendingSelect) {
              targetId = pendingSelect;
            } else if (a.selected_task_id !== undefined) {
              const wanted = idOf(a.selected_task_id);
              targetId = tasks.some((t) => t.task_id === wanted) ? wanted : defaultSelectedTaskId(tasks);
            } else {
              targetId = defaultSelectedTaskId(tasks);
            }
            const selectedDetail = targetId
              ? await callDaemon('GET', `/api/tasks/${targetId}/panel-detail`).catch(() => null)
              : null;

            return {
              daemon_ok: true,
              mode: 'host_tree',
              scope: 'global',
              host_name: hostName,
              conversations,
              health,
              tasks,
              next_before: allList.next_before ?? null,
              latest_seq: allList.latest_seq,
              status_url: allList.status_url,
              selected_detail: selectedDetail,
              ...(pendingSelect ? { pending_select_task_id: pendingSelect } : {}),
            };
          } catch (err) {
            if (!(err instanceof DaemonNotRunning)) throw err;
            return { daemon_ok: false, mode: 'host_tree', scope: 'global', host_name: hostName, error: NOT_RUNNING_MESSAGE };
          }
        }),
    ),
    server.registerTool('app_select_task', { ...appOnly, inputSchema: { task_id: taskIdSchema } }, (a) =>
      appRun(async () => {
        const id = idOf(a.task_id);
        pendingSelectTaskId = id;
        await selectInDaemonPanel(id);
        return { task_id: id, queued: true };
      }),
    ),
    server.registerTool('app_task_detail', { ...appOnly, inputSchema: byId }, (a) =>
      appRun(async () => callDaemon('GET', `/api/tasks/${await authorize(a)}/panel-detail`)),
    ),
    server.registerTool('app_panel_takeover', { ...appOnly, inputSchema: byId }, (a) => act(a, 'panel-takeover')),
    server.registerTool('app_human_turn', { ...appOnly, inputSchema: { ...byId, message: z.string() } }, (a) =>
      act(a, 'human-turn', { text: a.message }),
    ),
    server.registerTool('app_sync_to_master', { ...appOnly, inputSchema: { ...byId, human_note: z.string().optional() } }, (a) =>
      act(a, 'sync-to-master', a.human_note ? { human_note: a.human_note } : {}),
    ),
    server.registerTool('app_resume_limit', { ...appOnly, inputSchema: byId }, (a) => act(a, 'resume-limit')),
    server.registerTool('app_retry', { ...appOnly, inputSchema: byId }, (a) => act(a, 'retry')),
    server.registerTool('app_abort', { ...appOnly, inputSchema: byId }, (a) => act(a, 'abort')),
    server.registerTool('app_archive', { ...appOnly, inputSchema: { ...byId, archived: z.boolean().optional() } }, (a) =>
      act(a, 'archive', { archived: a.archived !== false }),
    ),
    server.registerTool('app_delete', { ...appOnly, inputSchema: byId }, (a) => act(a, 'delete')),
    server.registerTool('app_open_terminal', { ...appOnly, inputSchema: byId }, (a) => act(a, 'handoff', { detach: false })),
    server.registerTool('app_open_folder', { ...appOnly, inputSchema: byId }, (a) =>
      appRun(async () => callDaemon('POST', `/api/tasks/${await authorize(a)}/open-folder`, {})),
    ),
    server.registerTool('app_recycle_idle', { ...appOnly, inputSchema: byId }, (a) =>
      appRun(async () => callDaemon('POST', `/api/tasks/${await authorize(a)}/recycle-idle`, {})),
    ),
    server.registerTool('app_model_options', { ...appOnly, inputSchema: byId }, (a) =>
      appRun(async () => callDaemon('GET', `/api/tasks/${await authorize(a)}/model-options`)),
    ),
    server.registerTool(
      'app_set_model',
      { ...appOnly, inputSchema: { ...byId, model: z.string().optional(), effort: z.string().optional(), fast: z.boolean().optional() } },
      (a) => act(a, 'model', { model: a.model, effort: a.effort, fast: a.fast }),
    ),
    // 面板设置：与独立网页同走 Daemon 的 /api/panel/call，只读写面板开放的那几项
    server.registerTool('app_config', { ...appOnly, inputSchema: {} }, () =>
      appRun(async () => callDaemon('POST', '/api/panel/call', { name: 'app_config', args: {} })),
    ),
    server.registerTool(
      'app_set_config',
      {
        ...appOnly,
        inputSchema: {
          authWrapperPrompt: z.string().optional(),
          watchdogMinutes: z.number().optional(),
          autoRoundLimit: z.number().optional(),
          idleRecycleMinutes: z.number().optional(),
          autoOpenUiOnSpawn: z.boolean().optional(),
          launchAtLogin: z.boolean().optional(),
        },
      },
      (a) => appRun(async () => callDaemon('POST', '/api/panel/call', { name: 'app_set_config', args: a })),
    ),
  );

  for (const item of items) item.enabled = false;
  return Object.assign(items, { openPanel, entry: [...resources, openPanel], setPanelMode: (mode: PanelMode) => void (panelMode = mode) });
}

export function buildAgentHubServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: SERVER_INSTRUCTIONS });
  const scopes = createScopes();
  let ui = false;
  let panelMode: PanelMode = 'window';
  const getHost = (): string | undefined => detectMasterHost(server.server.getClientVersion()?.name);
  const masterHost = (): Json => {
    const host = getHost();
    return host ? { master_host: host } : {};
  };

  const spawn = server.registerTool(
    'spawn',
    {
      description: TOOL_DESCRIPTIONS.spawn,
      inputSchema: {
        harness: z.enum(HARNESS_TYPES as [string, ...string[]]),
        cwd: z.string().describe('Absolute working directory for the subagent'),
        prompt: z.string(),
        conversation_id: z.string().optional().describe('Host native conversation ID (e.g. Antigravity Conversation ID) for deterministic grouping'),
        conversation_title: z.string().optional().describe('Short readable title of the current conversation for panel tree grouping'),
        owner_token: z.string().optional(),
        name: z.string().optional(),
        model: z.string().optional(),
        effort: z.string().optional().describe('Reasoning effort, e.g. low / medium / high / xhigh (claude also max)'),
        profile: z.string().optional(),
        owner_label: z.string().optional(),
        fast: z.boolean().optional().describe('Default false. Codex priority (fast) tier costs 1.5x+; set true only when the user explicitly asks'),
      },
    },
    async (a, extra) => {
      // Codex 主控拿不到自己的对话号，宿主随调用带来：补上，同一对话的子代理归一组
      const threadId = a.owner_token ? undefined : codexThreadId(getHost(), extra._meta);
      const input = threadId ? { ...a, conversation_id: threadId } : a;
      const r = await run(() => callDaemon('POST', '/api/tasks', { ...input, ...masterHost() }));
      if (r.isError) return r;
      const spawned = JSON.parse(r.content[0]!.text) as Json;
      if (typeof spawned.owner_token === 'string' && spawned.owner_token) {
        scopes.bind(spawned.owner_token, { label: a.conversation_title ?? a.owner_label, conversationId: input.conversation_id?.trim() });
      }
      if (!ui) return r;
      const card = await spawnCard(spawned, a, panelMode === 'window' ? (getHost() ?? '') : null);
      if (typeof card.panel_page_url === 'string') {
        // 主控也要看到面板地址：有内置浏览器的宿主（Claude 桌面）按服务说明把它开在右侧
        r.content[0]!.text = JSON.stringify({ ...spawned, panel_page_url: card.panel_page_url });
      }
      return { ...r, structuredContent: card };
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
        tail: z.number().int().min(1).max(200).optional().describe('Only the last N messages (ignores offset)'),
        unsynced_only: z.boolean().optional().describe('Only the not-yet-synced side-panel chat'),
      },
    },
    (a) => {
      const q = query({ offset: a.offset, limit: a.limit, tail: a.tail, unsynced_only: a.unsynced_only ? 1 : undefined });
      return run(() => callDaemon('GET', `/api/tasks/${idOf(a.task_id)}/transcript${q}`));
    },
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
          ...masterHost(),
        }),
      ),
  );

  const appSurface = registerAppSurface(server, scopes, getHost);
  // 能力要到 initialize 才知道，而资源能力必须在连接前注册：所以先全部注册、默认禁用，这里再按客户端打开
  server.server.oninitialized = () => {
    const support = detectUiSupport(server.server.getClientCapabilities());
    ui = support.supportsMcpApps;
    const codex = getHost() === 'codex';
    if (codex) {
      // ChatGPT 桌面端是用一条不声明 MCP Apps 的连接来找侧栏入口的，所以 Codex 的每条连接都要列出入口。
      // Codex CLI 也走这里：它没有界面，调 open_panel 就弹独立小窗。
      appSurface.openPanel.title = 'AgentHub';
      appSurface.openPanel._meta = CODEX_PANEL_META;
      for (const item of appSurface.entry) item.enabled = true;
    }
    if (!ui) return;
    spawn._meta = { ui: { resourceUri: CARD_URI } };
    // 面板只有一份：Antigravity 装了侧栏 sidecar 就在侧栏；ChatGPT 桌面端内嵌；其余宿主（Claude 等）弹独立小窗；
    // 没装 sidecar 的 Antigravity 还沿用旧的辅助栏面板
    panelMode = support.supportsAgyAuxPane ? (agySidecarInstalled() ? 'agy-sidecar' : 'agy-legacy') : codex ? 'codex' : 'window';
    appSurface.setPanelMode(panelMode);
    if (panelMode === 'agy-legacy') {
      appSurface.openPanel._meta = {
        ui: { resourceUri: PANEL_URI },
        [AGY_UI_EXTENSION]: { entrypoints: [{ type: 'aux_pane', title: 'AgentHub' }, { type: 'global', title: 'AgentHub' }] },
      };
    } else if (panelMode !== 'codex') {
      delete appSurface.openPanel._meta;
    }
    for (const item of appSurface) item.enabled = true;
  };

  return server;
}

/** agenthub install-agy 写的 Antigravity 侧栏插件是否在（AGENTHUB_AGY_PLUGINS_DIR 可覆写插件根目录）。 */
function agySidecarInstalled(): boolean {
  const root = process.env.AGENTHUB_AGY_PLUGINS_DIR || path.join(os.homedir(), '.gemini', 'config', 'plugins');
  return existsSync(path.join(root, 'agenthub', 'sidecars', 'agenthub_panel', 'sidecar.json'));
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
