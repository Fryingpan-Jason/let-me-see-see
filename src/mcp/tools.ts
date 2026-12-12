// Layer 5：7 个标准工具（spawn / wait / reply / status / cancel / transcript / claim）及 spawn 的内联卡片字段。
// 允许导入：@modelcontextprotocol/sdk、zod、../shared/types.js、./daemon-client.js、./descriptions.js、./host-detect.js、./scopes.js（仅类型）、./tool-util.js。
//
// - 描述文案取自 descriptions.ts；全部经 callDaemon 转发给 Daemon，本进程不碰任何任务状态。
// - spawn 成功后把返回的 owner_token 绑进 scopes；声明了 MCP Apps 能力的客户端另得到内联卡片（structuredContent），卡片只取白名单字段，绝不带归属令牌。
// - 注册顺序即 tools/list 顺序：spawn、wait、reply、status、cancel、transcript、claim。

import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { HARNESS_TYPES } from '../shared/types.js';
import { FETCH_TIMEOUT_GRACE_MS, callDaemon, daemonOrigin, panelPageUrl, query } from './daemon-client.js';
import { TOOL_DESCRIPTIONS } from './descriptions.js';
import { codexThreadId, type PanelMode } from './host-detect.js';
import type { Scopes } from './scopes.js';
import { clip, idOf, run, taskIdSchema, type Json } from './tool-util.js';

const PREVIEW_CHARS = 120;

/** 标准工具需要从连接状态里读的几样东西（initialize 之后才确定，所以都是取值函数）。 */
export interface ToolHostState {
  getHost(): string | undefined;
  /** 有宿主名时给 Daemon 调用附上 { master_host }。 */
  masterHost(): Json;
  /** 客户端是否声明了 MCP Apps 能力（决定 spawn 是否带内联卡片）。 */
  uiEnabled(): boolean;
  panelMode(): PanelMode;
  /** 动态渲染好的 spawn 工具描述；缺省退回静态内建描述。 */
  spawnDescription?: string;
  /** 某次 spawn 成功后通知 server 异步检查模型缓存是否更新（绝不阻塞工具返回）。 */
  onCatalogMaybeChanged?: () => void;
}

/** spawn 内联卡片要的精简字段；只取白名单，绝不带归属令牌。 */
async function spawnCard(spawned: Json, args: Json, panelHost: string | null): Promise<Json> {
  let task: Json = {};
  let panelUrl: string | null = null;
  if (panelHost !== null) {
    // 面板小窗模式（Claude 等）：卡片「打开面板」按钮经宿主 ui/open-link 打开这个本机地址，Daemon 再弹小窗
    const origin = await daemonOrigin();
    const q = new URLSearchParams({ task: String(spawned.task_id ?? '') });
    if (panelHost) q.set('host', panelHost);
    if (origin) panelUrl = `${origin}/open-panel?${q.toString()}`;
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

/** 注册 7 个标准工具；返回 spawn（initialize 之后按能力给它挂卡片 _meta）。 */
export function registerStandardTools(server: McpServer, scopes: Scopes, state: ToolHostState): RegisteredTool {
  const { getHost, masterHost } = state;

  const spawn = server.registerTool(
    'spawn',
    {
      description: state.spawnDescription ?? TOOL_DESCRIPTIONS.spawn,
      inputSchema: {
        harness: z.enum(HARNESS_TYPES as [string, ...string[]]),
        cwd: z.string().describe('Absolute working directory'),
        prompt: z.string(),
        conversation_id: z.string().optional().describe('Your host\'s conversation ID'),
        conversation_title: z.string().optional().describe('Short title of this conversation'),
        owner_token: z.string().optional(),
        name: z.string().optional(),
        model: z.string().optional().describe('Pick from spawn live model list by task difficulty (always set unless user asked for default)'),
        effort: z.string().optional().describe('Match task difficulty (dsh: off|low|high|max; omit for agy suffixed models)'),
        profile: z.string().optional(),
        owner_label: z.string().optional(),
        fast: z.boolean().optional().describe('Codex only, costs extra'),
      },
    },
    async (a, extra) => {
      // Codex 主控拿不到自己的对话号，宿主随调用带来：补上，同一对话的子代理归一组
      const threadId = a.owner_token ? undefined : codexThreadId(getHost(), extra._meta);
      const input = threadId ? { ...a, conversation_id: threadId } : a;
      const r = await run(() => callDaemon('POST', '/api/tasks', { ...input, ...masterHost() }));
      if (r.isError) return r;
      state.onCatalogMaybeChanged?.();
      const spawned = JSON.parse(r.content[0]!.text) as Json;
      if (typeof spawned.owner_token === 'string' && spawned.owner_token) {
        scopes.bind(spawned.owner_token, { label: a.conversation_title ?? a.owner_label, conversationId: input.conversation_id?.trim() });
      }
      if (!state.uiEnabled()) return r;
      const card = await spawnCard(spawned, a, state.panelMode() === 'window' ? (getHost() ?? '') : null);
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

  return spawn;
}
