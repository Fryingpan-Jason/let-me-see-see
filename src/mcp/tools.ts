// Layer 5：7 个标准工具（spawn / wait / reply / status / cancel / transcript / claim）及 spawn 的内联卡片字段。
// 允许导入：@modelcontextprotocol/sdk、zod、../shared/harnesses.js、./daemon-client.js、./descriptions.js、./host-detect.js、./scopes.js、./tool-util.js。
//
// - 描述文案取自 descriptions.ts；全部经 callDaemon 转发给 Daemon，本进程不碰任何任务状态。
// - spawn 成功后把返回的 owner_token 绑进 scopes；声明了 MCP Apps 能力的客户端另得到内联卡片（structuredContent）。
//   Claude 只把 structuredContent 给模型（实测），所以对它 structuredContent = 主控要的全部字段 + 卡片字段；其余宿主只给卡片白名单字段。
// - 归属令牌的来源优先级：主控传的 owner_token → 宿主 / 主控给的对话号 → 本会话令牌（仅「一进程一会话」的宿主）→ Daemon 新发。
// - 注册顺序即 tools/list 顺序：spawn、wait、reply、status、cancel、transcript、claim。
// - wait：秒数按宿主策略（默认 / 上限，见 host-detect 的 WaitProfile）；宿主带 progressToken 时挂起期间发心跳（withWaitHeartbeat），结束一律清定时器。

import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { HARNESS_IDS } from '../shared/harnesses.js';
import { FETCH_TIMEOUT_GRACE_MS, callDaemon, daemonOrigin, panelPageUrl, query } from './daemon-client.js';
import { TOOL_DESCRIPTIONS } from './descriptions.js';
import { FALLBACK_WAIT_PROFILE, hostConversationId, type PanelMode, type WaitProfile } from './host-detect.js';
import { createSessionOwner, type Scopes } from './scopes.js';
import { clip, idOf, run, runWithImages, taskIdSchema, type Json } from './tool-util.js';

const attachments = z.array(z.string().min(1).max(300)).max(4).optional().describe('Files relative to cwd. PNG/JPEG/WebP as images, other files by local reference.');
const PREVIEW_CHARS = 120;

/** Claude 主控的 spawn 结果里就近提醒怎么给用户看面板（服务说明里也有，但主控常忽略）。 */
export const CLAUDE_SHOW_PANEL =
  'Built-in browser (Claude desktop): navigate it to panel_page_url now (reuse the let-me-see-see tab) and bring the browser pane into view; do not call open_panel. No built-in browser: call open_panel.';

/**
 * ChatGPT 的内置浏览器能直连本机网页并接收实时推送。没有浏览器的客户端仍走 open_panel。
 * 内嵌面板不经 Daemon，Daemon 不知道它开没开，所以每次都附，措辞让主控只在本对话还没开时调。
 */
export const CODEX_SHOW_PANEL =
  'Show panel_page_url in the visible ChatGPT in-app browser (iab) before wait. Reuse one tab per group, keep it open as a deliverable. Do not switch away from a user chat. Without iab, call open_panel with task_id.';

/** wait 挂起期间发 notifications/progress 的间隔。 */
export const WAIT_HEARTBEAT_MS = 15_000;

/** 心跳只用到工具调用上下文里的这三样（结构上兼容 SDK 的 RequestHandlerExtra）。 */
export interface HeartbeatExtra {
  _meta?: { progressToken?: string | number } | undefined;
  signal: AbortSignal;
  sendNotification(notification: { method: 'notifications/progress'; params: { progressToken: string | number; progress: number } }): Promise<void>;
}

/**
 * 宿主带了 progressToken 时按间隔发进度通知（只在宿主与本进程之间传，不进模型上下文、不耗 Token），
 * 给「进度可重置单次工具超时」的宿主当保底续命。实测 Claude Code / Codex / Antigravity 都不靠它（见 host-detect 的 WaitProfile）。
 * 发送失败一律吞掉；返回停止函数，宿主取消（signal abort）时也自动停。
 */
export function startWaitHeartbeat(extra: HeartbeatExtra, intervalMs = WAIT_HEARTBEAT_MS): () => void {
  const token = extra._meta?.progressToken;
  if (token === undefined || extra.signal.aborted) return () => undefined;
  let progress = 0;
  const timer = setInterval(() => {
    progress += 1;
    try {
      extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress } }).catch(() => undefined);
    } catch {
      /* 心跳只是保底，失败不影响 wait */
    }
  }, intervalMs);
  timer.unref?.();
  const stop = (): void => {
    clearInterval(timer);
    extra.signal.removeEventListener('abort', stop);
  };
  extra.signal.addEventListener('abort', stop, { once: true });
  return stop;
}

/** 在心跳陪同下执行 fn；无论正常返回、抛错还是取消，结束时都清掉定时器。 */
export async function withWaitHeartbeat<T>(extra: HeartbeatExtra, fn: () => Promise<T>, intervalMs = WAIT_HEARTBEAT_MS): Promise<T> {
  const stop = startWaitHeartbeat(extra, intervalMs);
  try {
    return await fn();
  } finally {
    stop();
  }
}

/** 按宿主策略定本次 wait 秒数：没传用默认，传了也不超过上限（避免撞上宿主的硬超时）。 */
export function resolveWaitSeconds(requested: number | undefined, profile: WaitProfile): number {
  return Math.min(requested ?? profile.defaultSec, profile.maxSec);
}

/** 单次本地长轮询的最长秒数：Node 内置 fetch 等响应头超过 300 秒会自行断开，会被误当成 Daemon 没在跑。 */
export const WAIT_SEGMENT_SEC = 240;

/** 把一次长 wait 拆成若干段本地长轮询：中途没有事件就接着等，有结果 / 报错 / 等满总时长才返回，主控只看到一次调用。 */
export async function waitInSegments(totalSec: number, poll: (seconds: number) => Promise<unknown>, now: () => number = Date.now): Promise<unknown> {
  const deadline = now() + totalSec * 1000;
  let seconds = Math.min(totalSec, WAIT_SEGMENT_SEC);
  for (;;) {
    const result = await poll(seconds);
    const left = Math.floor((deadline - now()) / 1000);
    if ((result as { status?: unknown } | null)?.status !== 'still_running' || left < 1) return result;
    seconds = Math.min(left, WAIT_SEGMENT_SEC);
  }
}

/** 标准工具需要从连接状态里读的几样东西（initialize 之后才确定，所以都是取值函数）。 */
export interface ToolHostState {
  getHost(): string | undefined;
  /** 有宿主名时给 Daemon 调用附上 { master_host }。 */
  masterHost(): Json;
  /** 客户端是否声明了 MCP Apps 能力（决定 spawn 是否带内联卡片）。 */
  uiEnabled(): boolean;
  panelMode(): PanelMode;
  /** 当前宿主是否一个 MCP 进程只服务一个会话且不带对话号（initialize 之后才确定）；缺省按否。 */
  sessionScoped?(): boolean;
  /** 当前宿主的等待策略（initialize 之后才确定）；缺省按未知宿主保底。 */
  waitProfile?(): WaitProfile;
  /** 动态渲染好的 spawn 工具描述；缺省退回静态内建描述。 */
  spawnDescription?: string;
  /** 某次 spawn 成功后通知 server 异步检查模型缓存是否更新（绝不阻塞工具返回）。 */
  onCatalogMaybeChanged?: () => void;
}

/** spawn 内联卡片要的精简字段（显示用）；主控要用的字段由调用方另外并进 structuredContent。 */
async function spawnCard(spawned: Json, args: Json, panelHost: string | null): Promise<Json> {
  let task: Json = {};
  let panelUrl: string | null = null;
  if (panelHost !== null && panelHost !== 'claude') {
    // 面板小窗模式（Claude 以外）：卡片「打开面板」按钮经宿主 ui/open-link 打开这个本机地址，Daemon 再弹小窗。
    // Claude 桌面拒绝本机 http 链接，按钮没用：不给 panel_url，卡片改成文字提示，面板由主控按服务说明开在内置浏览器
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
    ...(spawned.read_only === true ? { read_only: true } : {}),
    prompt_preview: clip(String(args.prompt ?? ''), PREVIEW_CHARS),
    ...(panelUrl ? { panel_url: panelUrl } : {}),
    ...(pageUrl ? { panel_page_url: pageUrl } : {}),
  };
}

/** 注册 7 个标准工具；返回 spawn（initialize 之后按能力给它挂卡片 _meta）与 wait（initialize 之后按宿主改写描述）。 */
export function registerStandardTools(server: McpServer, scopes: Scopes, state: ToolHostState): { spawn: RegisteredTool; wait: RegisteredTool } {
  const { getHost, masterHost } = state;
  const sessionOwner = createSessionOwner();

  const spawn = server.registerTool(
    'spawn',
    {
      description: state.spawnDescription ?? TOOL_DESCRIPTIONS.spawn,
      inputSchema: {
        harness: z.enum(HARNESS_IDS as unknown as [string, ...string[]]),
        cwd: z.string().describe('Absolute working directory'),
        prompt: z.string(),
        attachments,
        conversation_id: z.string().optional().describe('Usually omit: detected automatically'),
        conversation_title: z.string().optional().describe('Short title of this conversation'),
        owner_token: z.string().optional(),
        name: z.string().optional(),
        model: z.string().optional().describe('Pick from spawn live model list by task difficulty (always set unless user asked for default)'),
        effort: z.string().optional().describe('Match task difficulty (omit for agy suffixed models)'),
        profile: z.string().optional(),
        owner_label: z.string().optional(),
        fast: z.boolean().optional().describe('Codex only, costs extra'),
        read_only: z.boolean().optional().describe('Use true for read-only reviews. Codex or Claude Code only. Fixed for this task; no native terminal takeover.'),
        strict_config: z
          .boolean()
          .optional()
          .describe('agy only: do not run the prompt if the requested model/effort is rejected or reported differently (for model-comparison work)'),
      },
    },
    async (a, extra) => {
      // Codex / Antigravity 的对话号由宿主随调用带来（不靠模型传）：以它为准，同一对话的子代理归一组
      const threadId = a.owner_token ? undefined : hostConversationId(getHost(), extra._meta);
      const sessionScoped = state.sessionScoped?.() === true;
      const input = threadId
        ? { ...a, conversation_id: threadId }
        : sessionScoped && !a.owner_token && !a.conversation_id?.trim()
          ? { ...a, owner_token: sessionOwner.get() }
          : a;
      // 旧 Daemon 会忽略陌生字段。只读请求用独立路由，让旧版明确拒绝。
      const route = a.read_only ? '/api/tasks/read-only' : '/api/tasks';
      const r = await run(() => callDaemon('POST', route, { ...input, ...masterHost() }));
      if (r.isError) return r;
      state.onCatalogMaybeChanged?.();
      const spawned = JSON.parse(r.content[0]!.text) as Json;
      if (typeof spawned.owner_token === 'string' && spawned.owner_token) {
        if (sessionScoped) sessionOwner.remember(spawned.owner_token);
        scopes.bind(spawned.owner_token, { label: a.conversation_title ?? a.owner_label, conversationId: input.conversation_id?.trim() });
      }
      // Codex 有时用未声明 MCP Apps 的连接调用工具。两种连接都给主控直连地址。
      const codexPage = getHost() === 'codex' && typeof spawned.owner_token === 'string'
        ? await panelPageUrl('codex', String(spawned.task_id), spawned.owner_token)
        : null;
      const browser = codexPage ? { panel_page_url: codexPage, show_panel: CODEX_SHOW_PANEL } : {};
      if (codexPage) r.content[0]!.text = JSON.stringify({ ...spawned, ...browser });
      if (!state.uiEnabled()) return r;
      const card = await spawnCard(spawned, a, state.panelMode() === 'window' ? (getHost() ?? '') : null);
      if (typeof card.panel_page_url === 'string') {
        // 主控也要看到面板地址：有内置浏览器的宿主（Claude 桌面）按服务说明把它开在右侧
        r.content[0]!.text = JSON.stringify({ ...spawned, panel_page_url: card.panel_page_url });
      }
      // Claude 只把 structuredContent 给模型（实测），所以只对它并进主控要用的字段（owner_token / latest_seq 等）；其余宿主保持只给卡片字段。
      // Claude 另附 show_panel：服务说明离得太远，主控常改调 open_panel 弹小窗（Claude 桌面里用户看不到），就近再提醒一次
      // 卡片 iframe 因此看得到 owner_token，但没有新增暴露：按 MCP Apps 规范宿主本就把整个结果（含上面的文字）发给它，
      // 且它能调的 app_* 工具不需要令牌；卡片收到后立即丢弃（见 mcp-app/card.ts）
      if (state.panelMode() === 'codex') {
        // ChatGPT 把文字结果与 structuredContent 都给模型：两处都带上提醒；卡片不认这个字段，照常渲染
        return { ...r, structuredContent: { ...card, ...browser, panel_host: 'codex' } };
      }
      if (getHost() !== 'claude') return { ...r, structuredContent: card };
      const forModel: Json = { ...spawned, ...(card.panel_page_url ? { panel_page_url: card.panel_page_url, show_panel: CLAUDE_SHOW_PANEL } : {}) };
      r.content[0]!.text = JSON.stringify(forModel);
      return { ...r, structuredContent: { ...forModel, ...card } };
    },
  );

  const wait = server.registerTool(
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
    (a, extra) => {
      const seconds = resolveWaitSeconds(a.timeout_seconds, state.waitProfile?.() ?? FALLBACK_WAIT_PROFILE);
      return withWaitHeartbeat(extra, () =>
        runWithImages(() =>
          waitInSegments(seconds, (part) =>
            callDaemon(
              'GET',
              `/api/events/wait${query({
                include_images: 1,
                owner_token: a.owner_token,
                task_ids: a.task_ids?.map(idOf).join(','),
                after_seq: a.after_seq ?? 0,
                timeout_seconds: part,
              })}`,
              undefined,
              part * 1000 + FETCH_TIMEOUT_GRACE_MS,
              extra.signal,
            ),
          ),
        ),
      );
    },
  );

  server.registerTool(
    'reply',
    {
      description: TOOL_DESCRIPTIONS.reply,
      inputSchema: { task_id: taskIdSchema, message: z.string(), attachments, owner_token: z.string() },
    },
    (a) => runWithImages(() => callDaemon('POST', `/api/tasks/${idOf(a.task_id)}/reply?include_images=1`, { message: a.message, attachments: a.attachments, owner_token: a.owner_token })),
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
      const q = query({ offset: a.offset, limit: a.limit, tail: a.tail, unsynced_only: a.unsynced_only ? 1 : undefined, include_images: 1 });
      return runWithImages(() => callDaemon('GET', `/api/tasks/${idOf(a.task_id)}/transcript${q}`));
    },
  );

  server.registerTool(
    'claim',
    {
      description: TOOL_DESCRIPTIONS.claim,
      inputSchema: { task_id: taskIdSchema, owner_token: z.string().optional(), owner_label: z.string().optional() },
    },
    async (a) => {
      // 与 spawn 同一套会话令牌：认领来的任务要和本会话派的归一组，一次 wait 才收得齐
      const sessionScoped = state.sessionScoped?.() === true;
      const ownerToken = a.owner_token || (sessionScoped ? sessionOwner.get() : undefined);
      const r = await run(() =>
        callDaemon('POST', `/api/tasks/${idOf(a.task_id)}/claim`, {
          ...(ownerToken ? { owner_token: ownerToken } : {}),
          ...(a.owner_label ? { owner_label: a.owner_label } : {}),
          ...masterHost(),
        }),
      );
      if (!r.isError && sessionScoped) {
        const claimed = JSON.parse(r.content[0]!.text) as Json;
        if (typeof claimed.owner_token === 'string' && claimed.owner_token) sessionOwner.remember(claimed.owner_token);
      }
      return r;
    },
  );

  return { spawn, wait };
}
