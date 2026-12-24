// Layer 5：MCP Apps 面板界面——ui:// 资源、open_panel、以及只给面板 UI 调用的 app_* 隐藏工具。
// 允许导入：node:fs/promises、@modelcontextprotocol/sdk、zod、../shared/harnesses.js、../shared/onboarding.js、../shared/panel-snapshot.js、
//           ../infra/security.js、./daemon-client.js、./descriptions.js、./host-detect.js、./scopes.js（仅类型）、./tool-util.js。
//
// - 全部先注册、默认禁用（资源能力必须在连接前注册，而客户端能力要到 initialize 才知道）；返回的数组由 server.ts 在 oninitialized 里按宿主打开。
// - app_* 工具 visibility 仅 app：模型看不到；带 scope_id 的调用要核对绑定未过期且任务严格属于该 owner_token，防止跨对话误操作。
// - Codex（ChatGPT 桌面端）的插件入口 _meta 与资源页面级提示集中在这里：面板进标签页，聊天卡片取消默认最小高度。
// - 面板页面由构建产物 dist/mcp-app/{card,panel}.html 提供（相对本文件 ../mcp-app/）。

import { readFile } from 'node:fs/promises';
import type { McpServer, RegisteredResource, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { HARNESS_IDS, isHarnessId, isHostId } from '../shared/harnesses.js';
import { buildOnboardingSnapshot } from '../shared/onboarding.js';
import { belongsToHost, buildConversations, defaultSelectedTaskId, formatHostName } from '../shared/panel-snapshot.js';
import { deriveConversationOwnerToken } from '../infra/security.js';
import { DaemonNotRunning, callDaemon, panelPageUrl, query } from './daemon-client.js';
import { APP_TOOL_DESCRIPTIONS, NOT_RUNNING_MESSAGE, SCOPE_EXPIRED_MESSAGE } from './descriptions.js';
import { hostConversationId, type PanelMode } from './host-detect.js';
import type { Scopes } from './scopes.js';
import { appResult, appRun, idOf, run, taskIdSchema, type Json } from './tool-util.js';

export const APP_MIME = 'text/html;profile=mcp-app';
export const CARD_URI = 'ui://lmss/card.html';
export const PANEL_URI = 'ui://lmss/panel.html';
/** ChatGPT 桌面端（Codex）的插件扩展入口：对话右侧面板的标签页 + 左侧栏；主控调 open_panel 时也直接开成标签页。 */
export const CODEX_PANEL_META = {
  ui: { resourceUri: PANEL_URI },
  'openai/ui': { entrypoints: [{ type: 'thread' }, { type: 'global' }], preferredModelDisplayMode: 'fullscreen' },
};
/** ChatGPT 读的页面级提示：面板默认进标签页；聊天卡片取消它默认的 200px 最小高度（否则卡片下面一大块空白）。 */
const CODEX_RESOURCE_META: Record<string, Record<string, unknown>> = {
  [PANEL_URI]: { 'openai/ui': { preferredDisplayMode: 'fullscreen', availableDisplayModes: ['inline', 'fullscreen'] } },
  [CARD_URI]: { 'openai/widgetMinFrameHeight': 0, 'openai/widgetHeightHint': 72 },
};
const PANEL_LIST_LIMIT = 200;

/** 注册 MCP Apps 的资源与工具，全部默认禁用；返回的开关在 initialize 之后按能力打开。 */
export function registerAppSurface(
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
    ['lmss-card', CARD_URI, 'card.html'],
    ['lmss-panel', PANEL_URI, 'panel.html'],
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
      if (panelMode === 'window' || (panelMode === 'codex' && a.window === false)) {
        const wanted = a.task_id === undefined ? null : idOf(a.task_id);
        if (a.window === false) {
          const thread = hostConversationId(getHost(), extra._meta);
          const owner = getHost() === 'codex' ? a.owner_token?.trim() || (thread && deriveConversationOwnerToken(thread)) : undefined;
          const page = await panelPageUrl(getHost() ?? '', wanted, owner);
          if (!page) return { content: [{ type: 'text' as const, text: NOT_RUNNING_MESSAGE }], isError: true };
          if (wanted && !owner) await selectInDaemonPanel(wanted);
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify({ panel_page_url: page, note: '在你的内置浏览器打开（已有「让我看看」标签就在那个标签里导航过去），并把浏览器窗格切到用户看得见的位置；不弹外部窗口。' }),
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
        // Claude：「小窗已开着」可能是别的会话内置浏览器里的面板（按宿主判断），本会话的用户未必看得到；
        // 同时给出面板地址，让有内置浏览器的主控（Claude 桌面）在自己的浏览器里打开并切到可见
        const claudePage = getHost() === 'claude' ? await panelPageUrl('claude', wanted) : null;
        const claudeHint = claudePage
          ? `\n如果你有内置浏览器（Claude 桌面），以它里面的面板为准（上面说的小窗未必在本会话用户眼前）：现在就把内置浏览器导航到 ${claudePage}（已有「让我看看」标签就在那个标签里导航），并把浏览器窗格切到可见。`
          : '';
        const text0 =
          result === 'reused'
            ? `「让我看看」面板小窗已经开着${pick}。请提醒用户切到那个窗口查看。`
            : result === 'opened'
              ? `已在独立小窗打开「让我看看」面板${pick}。`
              : result === 'throttled'
                ? '面板小窗刚刚打开过，请提醒用户查看已弹出的「让我看看」窗口。'
                : '「让我看看」所在机器没有桌面环境，无法弹出面板窗口。';
        const text = text0 + claudeHint;
        return { content: [{ type: 'text' as const, text }] };
      }
      if (panelMode === 'agy-sidecar') {
        const wanted = a.task_id === undefined ? null : idOf(a.task_id);
        if (wanted) await selectInDaemonPanel(wanted);
        return {
          content: [
            {
              type: 'text' as const,
              text: `「让我看看」面板在 Antigravity 侧栏的「让我看看」标签里，会自动跟随当前对话${wanted ? `，已让它选中任务 #${wanted}` : ''}。请提醒用户在侧栏查看，无需再调用 open_panel。`,
            },
          ],
        };
      }
      let convId = a.conversation_id?.trim() || undefined;
      let effectiveOwner = a.owner_token?.trim() || (convId ? deriveConversationOwnerToken(convId) : undefined);
      // 宿主（Codex / Antigravity）随调用带了对话号、模型没传参数：本对话派过子代理就绑定本对话，否则看整棵对话树
      const threadId = effectiveOwner ? undefined : hostConversationId(getHost(), extra._meta);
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
      return appResult({ scope_id: scopeId, ...data }, note || `已打开「让我看看」面板（${where}，当前 ${data.tasks_count} 个任务）。`);
    },
  );
  items.push(openPanel);

  const appOnly = { _meta: { ui: { visibility: ['app'] } }, description: APP_TOOL_DESCRIPTIONS.app };
  const byId = { task_id: taskIdSchema, scope_id: z.string().optional() };
  /** 面板已持有的时间线前缀（增量拉取），原样转给 Daemon 的 panel-detail；缺任一项即拉完整时间线。 */
  const knownTurns = { known_timeline: z.string().optional(), known_turns: z.number().int().optional(), known_turn_id: z.string().optional() };
  type KnownArgs = { media_turn?: string | undefined; known_timeline?: string | undefined; known_turns?: number | undefined; known_turn_id?: string | undefined };
  const detailPath = (id: string, k: KnownArgs) =>
    `/api/tasks/${id}/panel-detail${query({ media_turn: k.media_turn, known_timeline: k.known_timeline, known_turns: k.known_turns, known_turn_id: k.known_turn_id })}`;
  type ById = { task_id: string | number; scope_id?: string | undefined };

  /**
   * 核对任务归属：
   * - 未传 scope_id：放行（手动点 + / Plugins 打开的宿主树模式同样可交互）；
   * - 传了 scope_id：核对绑定未过期且任务严格属于该 owner_token（防止跨对话误操作）。
   */
  const authorize = async (a: ById): Promise<string> => {
    const id = idOf(a.task_id);
    if (!a.scope_id) return id;
    const entry = scopes.get(a.scope_id);
    if (!entry) throw new Error(SCOPE_EXPIRED_MESSAGE);
    const found = (await callDaemon('GET', `/api/tasks${query({ task_id: id, owner_group: entry.groupId })}`)) as { tasks?: Json[] };
    // 再核一遍：升级过渡期旧 Daemon 不认 owner_group，不能因此放行别的对话的任务
    if (found.tasks?.[0]?.owner_group !== entry.groupId) throw new Error(`任务 ${id} 不存在或不属于这个对话`);
    return id;
  };
  const act = (a: ById, action: string, body: unknown = {}) =>
    appRun(async () => callDaemon('POST', `/api/tasks/${await authorize(a)}/${action}`, body));

  interface SetupSummaryPayload {
    wizard_done?: unknown;
    has_tasks?: unknown;
    enabled_harnesses?: unknown;
    hosts_connected?: unknown;
  }

  const toOnboarding = (
    summary: SetupSummaryPayload,
    fallbackHasTasks: boolean,
    containerHost: string | undefined,
  ) =>
    buildOnboardingSnapshot({
      wizardDone: Boolean(summary.wizard_done),
      hasTasks: typeof summary.has_tasks === 'boolean' ? summary.has_tasks : fallbackHasTasks,
      enabledHarnesses: Array.isArray(summary.enabled_harnesses)
        ? summary.enabled_harnesses.filter((x): x is typeof HARNESS_IDS[number] => typeof x === 'string' && isHarnessId(x))
        : HARNESS_IDS,
      connectedHosts: Array.isArray(summary.hosts_connected)
        ? summary.hosts_connected.filter((x) => typeof x === 'string' && isHostId(x))
        : [],
      containerHost,
    });

  items.push(
    server.registerTool(
      'app_snapshot',
      { ...appOnly, inputSchema: { scope_id: z.string().optional(), selected_task_id: taskIdSchema.optional(), ...knownTurns } },
      (a, extra) =>
        appRun(async () => {
          const reqScope = a.scope_id?.trim() || undefined;
          const currentHost = getHost();
          const hostName = formatHostName(currentHost);
          // 由分组推出的 scope_id 任何进程都认得；只有旧版随机 scope_id 才需要靠调用里的对话号认回，不让用户看到“绑定已失效”
          const threadId = reqScope && !scopes.get(reqScope) ? hostConversationId(currentHost, extra._meta) : undefined;
          if (reqScope && threadId) scopes.restore(reqScope, deriveConversationOwnerToken(threadId), threadId);

          if (reqScope) {
            const entry = scopes.get(reqScope);
            if (!entry) {
              return { daemon_ok: true, mode: 'conversation', scope: 'expired', host_name: hostName, error: SCOPE_EXPIRED_MESSAGE, tasks: [] };
            }
            try {
              const [list, health, summary, rawUpdate] = (await Promise.all([
                callDaemon('GET', `/api/tasks${query({ include_archived: 1, limit: PANEL_LIST_LIMIT, owner_group: entry.groupId })}`),
                callDaemon('GET', '/api/health'),
                callDaemon('GET', '/api/setup/summary').catch((): SetupSummaryPayload => ({})),
                callDaemon('GET', '/api/update/status').catch(() => undefined),
              ])) as [{ tasks: Json[]; next_before: string | null; latest_seq: number; status_url: string }, Json, SetupSummaryPayload, unknown];
              const update = rawUpdate && typeof rawUpdate === 'object' ? (rawUpdate as Json) : undefined;
              // 再按分组过滤一遍：升级过渡期旧 Daemon 不认 owner_group 会返回全部任务
              const tasks = (list.tasks ?? []).filter((t) => t.owner_group === entry.groupId);
              const onboarding = toOnboarding(summary, tasks.length > 0, currentHost);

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
                ? await callDaemon('GET', detailPath(targetId, a)).catch(() => null)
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
                onboarding,
                ...(update ? { update } : {}),
                ...(pendingSelect ? { pending_select_task_id: pendingSelect } : {}),
              };
            } catch (err) {
              if (!(err instanceof DaemonNotRunning)) throw err;
              return { daemon_ok: false, mode: 'conversation', scope: 'conversation', host_name: hostName, error: NOT_RUNNING_MESSAGE };
            }
          }

          try {
            const [allList, health, summary, rawUpdate] = (await Promise.all([
              callDaemon('GET', `/api/tasks${query({ include_archived: 1, limit: PANEL_LIST_LIMIT })}`),
              callDaemon('GET', '/api/health'),
              callDaemon('GET', '/api/setup/summary').catch((): SetupSummaryPayload => ({})),
              callDaemon('GET', '/api/update/status').catch(() => undefined),
            ])) as [{ tasks: Json[]; next_before: string | null; latest_seq: number; status_url: string }, Json, SetupSummaryPayload, unknown];
            const update = rawUpdate && typeof rawUpdate === 'object' ? (rawUpdate as Json) : undefined;
            const allTasks = allList.tasks ?? [];
            const tasks = allTasks.filter((t) => belongsToHost(t, currentHost));
            const conversations = buildConversations(tasks);
            const onboarding = toOnboarding(summary, allTasks.length > 0, currentHost);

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
              ? await callDaemon('GET', detailPath(targetId, a)).catch(() => null)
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
              onboarding,
              ...(update ? { update } : {}),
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
    server.registerTool('app_task_detail', { ...appOnly, inputSchema: { ...byId, ...knownTurns, media_turn: z.string().optional() } }, (a) =>
      appRun(async () => callDaemon('GET', detailPath(await authorize(a), a))),
    ),
    server.registerTool('app_panel_takeover', { ...appOnly, inputSchema: byId }, (a) => act(a, 'panel-takeover')),
    server.registerTool('app_human_turn', { ...appOnly, inputSchema: { ...byId, message: z.string(), attachments: z.array(z.string().max(300)).max(4).optional() } }, (a) =>
      act(a, 'human-turn', { text: a.message, attachments: a.attachments }),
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
          autoCheckUpdates: z.boolean().optional(),
        },
      },
      (a) => appRun(async () => callDaemon('POST', '/api/panel/call', { name: 'app_set_config', args: a })),
    ),
    server.registerTool('app_open_setup_window', { ...appOnly, inputSchema: {} }, () =>
      appRun(async () => callDaemon('POST', '/api/panel/open', { setup: true })),
    ),
    server.registerTool('app_check_update', { ...appOnly, inputSchema: {} }, () =>
      appRun(async () => callDaemon('POST', '/api/panel/call', { name: 'app_check_update', args: {} })),
    ),
    server.registerTool('app_start_update', { ...appOnly, inputSchema: { force: z.boolean().optional() } }, (a) =>
      appRun(async () =>
        callDaemon(
          'POST',
          '/api/panel/call',
          { name: 'app_start_update', args: a.force === undefined ? {} : { force: a.force } },
          5 * 60_000 + 15_000,
        ),
      ),
    ),
    server.registerTool('app_dismiss_whats_new', { ...appOnly, inputSchema: {} }, () =>
      appRun(async () => callDaemon('POST', '/api/panel/call', { name: 'app_dismiss_whats_new', args: {} })),
    ),
  );

  for (const item of items) item.enabled = false;
  return Object.assign(items, { openPanel, entry: [...resources, openPanel], setPanelMode: (mode: PanelMode) => void (panelMode = mode) });
}
