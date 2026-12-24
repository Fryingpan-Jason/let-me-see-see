// Layer 5：REST 路由表——主控接口（spawn / wait / reply / cancel / claim / status / transcript）、面板接口、配置接口。
// 允许导入：../shared/paths.js、../infra/security.js、../infra/reference-images.js、./http-types.js、./http-util.js、./http-views.js、./panel-actions.js（仅类型）、./panel-windows.js（仅类型）。
//
// - 只描述“哪个路径、哪种方法、要哪种凭证、调谁”：每条路由的鉴权类别在这里定死，真正的校验由 router 经 request-guard 完成。
// - 对 registry-store 严格只读（只服务列表查询）；任何状态变更一律经 TaskManager（或 panel-actions 的 ops）。
// - 面板接口里只认 Bearer 的几条（panel-takeover / human-turn / panel-detail / archive / delete / panel/open）绝不开放给免登录浏览器通道；
//   接手类控制接口（handoff / handback / resume-limit / retry / abort）两种凭证任一即可。
// - 收 owner_token 的接口一律先过 notOwnerGroup：误传公开分组号 owner_group 立刻 400，不让 wait / watch 空等到超时。

import { normalizeTaskId } from '../shared/paths.js';
import { isOwnerGroupId, ownerGroupOf } from '../infra/security.js';
import { referenceAttachments } from '../infra/reference-images.js';
import { statusUrl, type HttpServerDeps } from './http-types.js';
import { HttpError, intParam, numParam, optBool, optStr, readJsonBody, sendJson, str, type Body, type Route } from './http-util.js';
import { eventView, humanChatView, taskView } from './http-views.js';
import { knownTurnsFrom, type PanelActions } from './panel-actions.js';
import type { PanelWindows } from './panel-windows.js';

const MAX_WAIT_SEC = 600;
const DEFAULT_LIST_LIMIT = 20;
const MAX_TASK_EVENTS = 500;

/** owner_group（grp_…）只是面板分组号，谁的归属都匹配不上：当场报错并告诉主控该用什么。 */
function notOwnerGroup<T>(ownerToken: T): T {
  if (isOwnerGroupId(ownerToken)) {
    throw new HttpError(
      400,
      '传入的是 owner_group（grp_…，只是面板分组号），不是 owner_token：请改用 spawn 返回的 owner_token（own_…），或按任务编号等待（wait 传 task_ids，命令行用 lmss watch <task_id>）；令牌丢了用 claim 认领',
    );
  }
  return ownerToken;
}

/** 面板按对话分组查任务（scope_id 由分组推出，任何 MCP 进程都能用，#7）；格式不对当场 400。 */
function groupParam(raw: string | null): string | undefined {
  if (raw === null || raw === '') return undefined;
  if (!isOwnerGroupId(raw)) throw new HttpError(400, 'owner_group 格式不对（应为 grp_ 加 16 位十六进制）');
  return raw.trim();
}

export function createApiRoutes(deps: HttpServerDeps, actions: PanelActions, windows: PanelWindows): Route[] {
  const { tm, registry, events, config } = deps;
  const { ops, panelCalls, patchConfig } = actions;

  return [
    {
      method: 'GET',
      pattern: /^\/api\/health$/,
      auth: 'bearer',
      handler: async ({ res }) => sendJson(res, 200, { pid: process.pid, port: deps.port, started_at: deps.startedAt }),
    },
    {
      method: 'GET',
      pattern: /^\/api\/models$/,
      auth: 'bearer',
      handler: async ({ res }) => sendJson(res, 200, { models: await tm.modelCatalog(), enabled_harnesses: config.get().enabledHarnesses }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/daemon\/stop$/,
      auth: 'bearer',
      handler: async ({ res }) => {
        // 幂等收尾：响应发完（finish）或客户端提前断开（close）都要触发，且只触发一次，保证停机一定收尾
        let responded = false;
        const respondedOnce = (): void => {
          if (responded) return;
          responded = true;
          deps.onStopResponded();
        };
        res.once('finish', respondedOnce);
        res.once('close', respondedOnce);
        const report = await deps.onStopRequested();
        if (res.destroyed || res.writableEnded) {
          respondedOnce();
          return;
        }
        sendJson(res, 200, {
          graceful_closed: report.gracefulClosed,
          force_killed: report.forceKilled,
          remaining_pids: report.remainingPids,
        });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks(?:\/read-only)?$/,
      auth: 'bearer',
      handler: async ({ req, res, url }) => {
        const b = await readJsonBody(req);
        if (b.read_only !== undefined && typeof b.read_only !== 'boolean') throw new HttpError(400, '字段 read_only 必须是布尔值');
        const readOnly = url.pathname.endsWith('/read-only') || b.read_only === true;
        notOwnerGroup(b.owner_token);
        const r = await tm.spawn({
          harness: str(b.harness, 'harness'),
          cwd: str(b.cwd, 'cwd'),
          prompt: str(b.prompt, 'prompt'),
          attachments: b.attachments,
          ...optStr(b, 'owner_token', 'ownerToken'),
          ...optStr(b, 'owner_label', 'ownerLabel'),
          ...optStr(b, 'name', 'name'),
          ...optStr(b, 'model', 'model'),
          ...optStr(b, 'effort', 'effort'),
          ...optStr(b, 'profile', 'profile'),
          ...optStr(b, 'master_host', 'masterHost'),
          ...optStr(b, 'master_session_id', 'masterSessionId'),
          ...optStr(b, 'conversation_id', 'conversationId'),
          ...optStr(b, 'conversation_title', 'conversationTitle'),
          fast: optBool(b, 'fast') === true,
          readOnly,
          ...(optBool(b, 'strict_config') === true ? { strictConfig: true } : {}),
        });
        windows.maybeAutoOpenUi();
        sendJson(res, 200, {
          task_id: r.taskId,
          display_id: `#${r.taskId}`,
          owner_token: r.ownerToken,
          state: r.state,
          latest_seq: r.latestSeq,
          ...(readOnly ? { read_only: true } : {}),
          status_url: statusUrl(deps.port),
        });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/tasks$/,
      auth: 'either',
      handler: async ({ url, res }) => {
        const q = url.searchParams;
        const latest = events.getLatestSeq();
        const taskId = q.get('task_id');
        const enabled = config.get().enabledHarnesses;
        const group = groupParam(q.get('owner_group'));
        const inGroup = group ? (t: { ownerToken: string }) => ownerGroupOf(t.ownerToken) === group : undefined;
        if (taskId) {
          const task = registry.getTask(normalizeTaskId(taskId));
          const asOwner = notOwnerGroup(q.get('owner_token'));
          // 同时带了 owner_token / owner_group 就按归属过滤（面板按对话隔离靠它），不属于就当不存在
          if (!task || (asOwner && task.ownerToken !== asOwner) || (inGroup && !inGroup(task))) {
            throw new HttpError(404, `任务 ${taskId} 不存在或不属于这个对话`);
          }
          sendJson(res, 200, { tasks: [taskView(task, enabled)], next_before: null, latest_seq: latest, status_url: statusUrl(deps.port) });
          return;
        }
        const owner = notOwnerGroup(q.get('owner_token'));
        const before = q.get('before');
        const page = registry.listTasks({
          limit: intParam(q.get('limit'), DEFAULT_LIST_LIMIT),
          // 默认连归档的一起返回（带 archived 字段，面板自己折叠）；include_archived=0 才过滤掉
          ...(q.get('include_archived') === '0' ? { excludeArchived: true } : {}),
          ...(owner ? { ownerToken: owner } : {}),
          ...(inGroup ? { match: inGroup } : {}),
          ...(before ? { before } : {}),
        });
        sendJson(res, 200, {
          tasks: page.tasks.map((t) => taskView(t, enabled)),
          next_before: page.nextBefore,
          latest_seq: latest,
          status_url: statusUrl(deps.port),
        });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/tasks\/(\d+)\/transcript$/,
      auth: 'either',
      handler: async ({ url, res, params, req }) => {
        const q = url.searchParams;
        const images = q.get('include_images') === '1';
        if (images && !deps.guard.verifyBearerRequest(req.headers.host, req.headers.authorization)) {
          throw new HttpError(403, '此接口仅向主控程序返回附件');
        }
        const tail = intParam(q.get('tail'), 0);
        if (q.get('tail') && tail < 1) throw new HttpError(400, 'tail 必须是正整数');
        const flag = q.get('unsynced_only');
        const r = await tm.transcript(params[0]!, intParam(q.get('offset'), 0), intParam(q.get('limit'), 50), {
          ...(tail > 0 ? { tail } : {}),
          unsyncedOnly: flag === 'true' || flag === '1',
        });
        const task = images ? registry.getTask(r.taskId) : undefined;
        sendJson(res, 200, {
          ...(task ? await referenceAttachments(r.messages.flatMap((m, i) => m.role !== 'assistant' ? [] :
            m.blocks.flatMap((b) => b.type === 'text' ? [{ task, text: b.text, message: r.offset + i }] : []))) : {}),
          task_id: r.taskId,
          total: r.total,
          offset: r.offset,
          messages: r.messages,
          ...(r.unsyncedTurns === undefined ? {} : { unsynced_turns: r.unsyncedTurns }),
        });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/open-folder$/,
      auth: 'either',
      handler: async ({ res, params }) => sendJson(res, 200, await ops.openFolder(params[0]!)),
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/recycle-idle$/,
      auth: 'either',
      handler: async ({ res, params }) => sendJson(res, 200, await ops.recycle(params[0]!)),
    },
    {
      method: 'GET',
      pattern: /^\/api\/tasks\/(\d+)\/model-options$/,
      auth: 'either',
      handler: async ({ res, params }) => sendJson(res, 200, await ops.modelOptions(params[0]!)),
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/model$/,
      auth: 'either',
      handler: async ({ req, res, params }) => sendJson(res, 200, await ops.setModel(params[0]!, await readJsonBody(req))),
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/reply$/,
      auth: 'bearer',
      handler: async ({ req, res, params, url }) => {
        const b = await readJsonBody(req);
        const r = await tm.reply(params[0]!, notOwnerGroup(str(b.owner_token, 'owner_token')), str(b.message, 'message'), b.attachments);
        sendJson(res, 200, {
          task_id: r.taskId,
          state: r.state,
          ...(r.unsyncedHumanChat && url.searchParams.get('include_images') === '1' ? await referenceAttachments(
            r.unsyncedHumanChat.humanTurns.map(turn => ({ task: registry.getTask(r.taskId), text: turn.childFinal }))) : {}),
          ...(r.unsyncedHumanChat ? { unsynced_human_chat: humanChatView(r.unsyncedHumanChat) } : {}),
        });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/cancel$/,
      auth: 'bearer',
      handler: async ({ req, res, params }) => {
        const b = await readJsonBody(req);
        const r = await tm.cancel(params[0]!, notOwnerGroup(str(b.owner_token, 'owner_token')));
        sendJson(res, 200, { task_id: r.taskId, state: r.state });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/claim$/,
      auth: 'bearer',
      handler: async ({ req, res, params }) => {
        const b = await readJsonBody(req);
        const r = await tm.claim(
          params[0]!,
          typeof b.owner_token === 'string' ? notOwnerGroup(b.owner_token) : undefined,
          typeof b.owner_label === 'string' ? b.owner_label : undefined,
          typeof b.master_host === 'string' ? b.master_host : undefined,
        );
        sendJson(res, 200, { task_id: r.taskId, owner_token: r.ownerToken, state: r.state });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/events\/wait$/,
      auth: 'bearer',
      handler: async ({ url, res }) => {
        const q = url.searchParams;
        const owner = notOwnerGroup(q.get('owner_token')) || undefined;
        const taskIds = q.get('task_ids')
          ? q.get('task_ids')!.split(',').filter((s) => s.trim() !== '').map((s) => normalizeTaskId(s))
          : undefined;
        if (!owner && !taskIds?.length) throw new HttpError(400, 'wait 需要 owner_token 或 task_ids');
        const afterSeq = intParam(q.get('after_seq'), 0);
        const timeoutSec = Math.min(numParam(q.get('timeout_seconds'), config.get().defaultWaitTimeoutSec), MAX_WAIT_SEC);
        const ac = new AbortController();
        res.once('close', () => ac.abort());
        const r = await events.waitForEvents({
          excludeActor: 'human', // 面板里的人类私聊过程不推给主控，交还时才打包给它
          afterSeq,
          timeoutSec,
          signal: ac.signal,
          ...(owner ? { ownerToken: owner } : {}),
          ...(taskIds ? { taskIds } : {}),
        });
        if (res.destroyed) return;
        if (r.status === 'cursor_expired') {
          sendJson(res, 200, { status: 'cursor_expired', latest_seq: r.latestSeq, message: '游标过期，请调用 status 同步' });
          return;
        }
        sendJson(res, 200, {
          ...(q.get('include_images') === '1' ? await referenceAttachments(r.events.flatMap((event) => {
            const texts = [event.replyText, ...(event.handbackPackage?.humanTurns.map((turn) => turn.childFinal) ?? [])];
            return texts.flatMap((text) => text && (text.includes('LMSS_IMAGE:') || text.includes('LMSS_FILE:') || text.includes('.local/lmss/references/'))
              ? [{ task: registry.getTask(event.taskId), text, seq: event.seq }] : []);
          })) : {}),
          status: r.events.length > 0 ? 'ok' : 'still_running',
          events: r.events.map(eventView),
          last_seq: r.lastSeq,
          has_more: r.hasMore,
        });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/tasks\/(\d+)\/events$/,
      auth: 'either',
      handler: async ({ url, res, params }) => {
        // 状态页折叠事件流的历史部分：该任务最近 N 条事件（新事件走 WS /ws/ui 实时推送）
        const id = normalizeTaskId(params[0]!);
        const limit = Math.min(intParam(url.searchParams.get('limit'), 200), MAX_TASK_EVENTS);
        const r = events.query({ taskIds: [id], afterSeq: 0, limit: 1_000_000 });
        const list = r.status === 'ok' ? r.events.slice(-limit) : [];
        sendJson(res, 200, { task_id: id, events: list.map(eventView), latest_seq: events.getLatestSeq() });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/tasks\/(\d+)\/attach-spec$/,
      auth: 'bearer',
      handler: async ({ res, params }) => {
        const spec = await tm.getAttachSpec(params[0]!);
        sendJson(res, 200, { task_id: spec.taskId, cwd: spec.cwd, exe: spec.exe, args: spec.args, env_extra: spec.envExtra });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/handoff$/,
      auth: 'either',
      handler: async ({ req, res, params }) => sendJson(res, 200, await ops.handoff(params[0]!, await readJsonBody(req))),
    },
    // 交还与“同步给主控”是同一个动作：切出私聊、回 idle、写 handback_completed，并给一条可直接发给主控的 sync_message
    ...['handback', 'sync-to-master'].map(
      (action): Route => ({
        method: 'POST',
        pattern: new RegExp(`^/api/tasks/(\\d+)/${action}$`),
        auth: 'either',
        handler: async ({ req, res, params }) => sendJson(res, 200, await ops.handback(params[0]!, await readJsonBody(req))),
      }),
    ),
    // 以下面板接口只认 Bearer：绝不开放给免登录的浏览器通道
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/panel-takeover$/,
      auth: 'bearer',
      handler: async ({ res, params }) => sendJson(res, 200, await ops.takeover(params[0]!)),
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/human-turn$/,
      auth: 'bearer',
      handler: async ({ req, res, params }) => {
        const b = await readJsonBody(req);
        sendJson(res, 200, await ops.humanTurn(params[0]!, str(b.text, 'text'), b.attachments));
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/tasks\/(\d+)\/panel-detail$/,
      auth: 'bearer',
      handler: async ({ res, params, url }) =>
        sendJson(res, 200, await ops.detail(params[0]!, knownTurnsFrom((k) => url.searchParams.get(k) ?? undefined), url.searchParams.get('media_turn'))),
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/archive$/,
      auth: 'bearer',
      handler: async ({ req, res, params }) => sendJson(res, 200, await ops.archive(params[0]!, await readJsonBody(req))),
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/delete$/,
      auth: 'bearer',
      handler: async ({ res, params }) => sendJson(res, 200, await ops.remove(params[0]!)),
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/resume-limit$/,
      auth: 'either',
      handler: async ({ res, params }) => sendJson(res, 200, await ops.resumeLimit(params[0]!)),
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/retry$/,
      auth: 'either',
      handler: async ({ res, params }) => sendJson(res, 200, await ops.retry(params[0]!)),
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/abort$/,
      auth: 'either',
      handler: async ({ res, params }) => sendJson(res, 200, await ops.abort(params[0]!)),
    },
    // 独立网页面板的统一入口（路线 B）：按 app_* 名字分发。either：带主令牌，或浏览器同源 POST（强检 Origin）。
    {
      method: 'POST',
      pattern: /^\/api\/panel\/call$/,
      auth: 'either',
      handler: async ({ req, res }) => {
        const b = await readJsonBody(req);
        const name = str(b.name, 'name');
        const fn = panelCalls.get(name);
        if (!fn) throw new HttpError(404, `没有这个面板操作：${name}`);
        const args = b.args && typeof b.args === 'object' && !Array.isArray(b.args) ? (b.args as Body) : {};
        // 已绑定页面上的旧行（例如任务被别的对话认领）不能再操作原任务。
        if (args.owner_group !== undefined && args.task_id !== undefined) {
          if (!isOwnerGroupId(args.owner_group)) throw new HttpError(400, '无效的面板分组');
          const t = registry.getTask(normalizeTaskId(String(args.task_id)));
          if (!t || ownerGroupOf(t.ownerToken) !== args.owner_group ||
              (args.host !== undefined && t.masterHost !== args.host)) {
            throw new HttpError(404, '任务不存在或不属于这个对话');
          }
        }
        if (name === 'app_snapshot') windows.markPanelSeen(args.host);
        else windows.touchPanelActivity();
        sendJson(res, 200, await fn(args));
      },
    },
    // 主控 open_panel（Claude 等）及 CLI / 托盘打开面板与向导：开面板小窗或让已开的小窗选中任务 / 弹向导。只认主令牌。
    {
      method: 'POST',
      pattern: /^\/api\/panel\/open$/,
      auth: 'bearer',
      handler: async ({ req, res }) => {
        const b = await readJsonBody(req);
        const raw = b.task_id;
        const task = typeof raw === 'string' || typeof raw === 'number' ? normalizeTaskId(String(raw)) : null;
        const host = typeof b.host === 'string' ? b.host : undefined;
        const setup = optBool(b, 'setup');
        const openLocally = optBool(b, 'open_locally');
        sendJson(res, 200, {
          result: windows.openPanelWindow(task, host, {
            ...(setup !== undefined ? { setup } : {}),
            ...(openLocally !== undefined ? { openLocally } : {}),
          }),
        });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/update\/status$/,
      auth: 'either',
      handler: async ({ res }) => sendJson(res, 200, deps.updates ? deps.updates.getSnapshot() : null),
    },
    {
      method: 'GET',
      pattern: /^\/api\/config$/,
      auth: 'either',
      handler: async ({ res }) => sendJson(res, 200, config.get()),
    },
    {
      method: 'PATCH',
      pattern: /^\/api\/config$/,
      auth: 'either',
      handler: async ({ req, res }) => sendJson(res, 200, await patchConfig(await readJsonBody(req))),
    },
  ];
}
