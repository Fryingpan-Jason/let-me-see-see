// 蓝图 #21 · Layer 5：只听 127.0.0.1 的本地门面——鉴权、面板网页（/ 与 /panel）、REST API、两路 WebSocket（/ws/ui、/ws/attach/:id）。
// 允许导入：node:http、node:fs、node:path、node:crypto、ws、../shared/*、../infra/security.js、../store/*、
//           ../core/task-manager.js。
//
// - 对 registry-store 严格只读（只服务列表查询）；任何状态变更一律经 TaskManager。
// - 每个请求先校验 Host 白名单；Bearer 路由只检 Host + Bearer；浏览器路由免登录，对非 GET/HEAD 与 WS 强检同源 Origin，
//   GET 带了 Origin 也检；绝不返回 CORS 放行头。接手类控制接口（handoff / handback / resume-limit / retry / abort）两种凭证任一即可。
// - 对外 JSON 一律 snake_case；任务视图不含 owner_token（列表浏览器免登录可读，避免泄露归属令牌）。
// - 注入了 childGuard 时，每个 HTTP 请求与 WS 升级先查来源：来自活动子代理进程组一律 403（持有主令牌也不例外）。
// - WebSocket 实例只留在本层（attachWsMap），核心层只认字符串 connId；推给浏览器的消息一律经 taskView / eventView 脱敏。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HandbackPackage, HubEvent, PanelTurnItem, TaskRecord, UiStreamMessage } from '../shared/types.js';
import { ValidationError, normalizeTaskId } from '../shared/paths.js';
import { formatDisplayModel } from '../shared/model-catalog.js';
import { belongsToHost, buildConversations, defaultSelectedTaskId, formatHostName } from '../shared/panel-snapshot.js';
import { ownerGroupOf, type LocalAuthGuard } from '../infra/security.js';
import { ConfigError, type ConfigStore } from '../store/config-store.js';
import type { EventStore } from '../store/event-store.js';
import { RegistryError, type RegistryStore } from '../store/registry-store.js';
import { TaskError, type ModelOptions, type StopReport, type TaskManager } from '../core/task-manager.js';

const MAX_BODY_BYTES = 1024 * 1024;
export const CHILD_FORBIDDEN_MESSAGE = '禁止子代理进程组访问 AgentHub';
const MAX_WAIT_SEC = 600;
const DEFAULT_LIST_LIMIT = 20;
const MAX_TASK_EVENTS = 500;
/** 面板快照一次最多列出的任务数（与 MCP 侧 app_snapshot 一致）。 */
const PANEL_LIST_LIMIT = 200;
const PANEL_SETTING_KEYS = ['authWrapperPrompt', 'watchdogMinutes', 'autoRoundLimit', 'idleRecycleMinutes', 'autoOpenUiOnSpawn', 'launchAtLogin'];
const PROMPT_PREVIEW_CHARS = 120;
const WS_PING_MS = 30_000;
/** 新面板（轮询、不连 WS）最近这么久内调用过 /api/panel/call，就算“开着”，spawn 不再自动弹页。 */
const PANEL_ALIVE_MS = 20_000;
/** 手动开面板小窗的最小间隔（防连点、防外部页面刷窗）。 */
const MANUAL_OPEN_INTERVAL_MS = 3_000;
/** spawn 时自动打开状态页的最小间隔：防主控连着两次 spawn 弹出两个标签页。 */
const AUTO_OPEN_UI_INTERVAL_MS = 10_000;
/** 停机关闭 attach 长连接用的关闭码：attach 端据此知道是 Daemon 停了，继续后台重连、不打扰原生 CLI。 */
export const WS_CLOSE_DAEMON_STOPPING = 1001;

export interface HttpServerDeps {
  port: number;
  startedAt: string;
  guard: LocalAuthGuard;
  tm: TaskManager;
  registry: RegistryStore;
  events: EventStore;
  config: ConfigStore;
  /** 面板构建产物目录（dist/mcp-app）；首页 / 与 /panel 读其中的 panel.html。 */
  appRoot: string;
  /** POST /api/daemon/stop：执行优雅停机并返回统计（不关 HTTP 服务）。 */
  onStopRequested: () => Promise<StopReport>;
  /** stop 的响应发完之后调用：关服务、清 runtime.json、退出进程。 */
  onStopResponded: () => void;
  log: (message: string) => void;
  /** 可选：入站连接守卫（main 注入 job-object.ProcessGroupGuard）。按客户端端口判定是否来自子代理进程组。 */
  childGuard?: { isChildConnection(remotePort: number | undefined): Promise<boolean> };
  /** 可选：用系统浏览器打开本机地址（main 注入 win-process.openUrlInBrowser；测试不传或传假函数，绝不弹窗）。 */
  openUiUrl?: (url: string) => void;
  /** 可选：用资源管理器打开本机目录（main 注入；测试只传假函数）。 */
  openDirectory?: (dirPath: string) => void;
  /** 可选：写 / 删开机自启项（main 注入真实注册表实现；测试只传假函数）。不传则无法打开开机自启。 */
  setLaunchAtLogin?: (enabled: boolean) => Promise<void>;
}

/** createHttpServer 的返回：HTTP 服务本体 + 停机时关闭全部 WebSocket。 */
export type AgentHubHttpServer = http.Server & { closeWebSockets(): void };

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Auth = 'bearer' | 'browser' | 'either';
type Handler = (ctx: RequestCtx) => Promise<void>;

interface Route {
  method: string;
  pattern: RegExp;
  auth: Auth;
  handler: Handler;
}

interface RequestCtx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  params: string[];
}

export function statusUrl(port: number): string {
  return `http://127.0.0.1:${port}/`;
}

export function createHttpServer(deps: HttpServerDeps): AgentHubHttpServer {
  const { tm, registry, events, config, guard } = deps;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const uiClients = new Set<WebSocket>();
  const attachWsMap = new Map<string, WebSocket>(); // connId -> WebSocket（核心层只认 connId）
  let stopping = false;
  let lastAutoOpenAt = -Infinity;
  let lastPanelSeenAt = -Infinity;
  /** 按宿主记面板最近一次刷新（'' = 不分宿主的总面板）：判断某宿主的面板小窗 / 侧栏是否还开着。 */
  const panelSeenByHost = new Map<string, number>();
  /** 主控 open_panel / 聊天卡片点击要某宿主面板选中的任务：该宿主面板下一次快照带出后即清空。 */
  const pendingSelect = new Map<string, string>();
  let lastManualOpenAt = -Infinity;
  const hostKey = (h: unknown): string => (typeof h === 'string' ? h.trim().toLowerCase() : '');
  const markPanelSeen = (h: unknown): void => {
    lastPanelSeenAt = Date.now();
    panelSeenByHost.set(hostKey(h), lastPanelSeenAt);
  };

  /**
   * 打开面板小窗：该宿主的面板还开着（20 秒内刷新过）就不再开新的，只让它选中任务；
   * 否则开小窗（3 秒内只开一次，防连点 / 外部页面刷窗）。
   */
  const openPanelWindow = (task: string | null, host: string | undefined): 'reused' | 'opened' | 'throttled' | 'unavailable' => {
    const key = hostKey(host);
    // 不分宿主的总面板（托盘 / agenthub ui 打开的）也算：开着就让它选中，不再开新窗
    const keys = key ? [key, ''] : [''];
    if (task) for (const k of keys) pendingSelect.set(k, task);
    const now = Date.now();
    if (keys.some((k) => now - (panelSeenByHost.get(k) ?? -Infinity) < PANEL_ALIVE_MS)) return 'reused';
    if (!deps.openUiUrl) return 'unavailable';
    if (now - lastManualOpenAt < MANUAL_OPEN_INTERVAL_MS) return 'throttled';
    lastManualOpenAt = now;
    const q = new URLSearchParams();
    if (key) q.set('host', key);
    if (task) q.set('task', task);
    const qs = q.toString();
    deps.openUiUrl(statusUrl(deps.port) + (qs ? `?${qs}` : ''));
    return 'opened';
  };

  /**
   * spawn 成功后：开关打开（默认关）、当前没有浏览器连着状态页、距上次自动弹窗超过 10 秒，就打开状态页。
   * 失败只记日志，绝不影响调用方。
   */
  const maybeAutoOpenUi = (): void => {
    const now = Date.now();
    if (!deps.openUiUrl || !config.get().autoOpenUiOnSpawn || uiClients.size > 0 || now - lastPanelSeenAt < PANEL_ALIVE_MS) return;
    if (now - lastAutoOpenAt < AUTO_OPEN_UI_INTERVAL_MS) return;
    lastAutoOpenAt = now;
    try {
      deps.openUiUrl(statusUrl(deps.port));
    } catch (err) {
      deps.log(`自动打开状态页失败（不影响使用）：${(err as Error).message}`);
    }
  };

  /**
   * PATCH /api/config：先校验并落盘，再按需写 / 删开机自启项；自启项改失败就把开关退回原值并报错，
   * 绝不让界面显示“已开启”而实际没开。串行执行，连点两次也不会让开关和注册表对不上。
   * 开关本来就关、这次也没打开时完全不碰注册表；保持打开时重写一次（顺带修正安装目录挪动后的旧路径）。
   */
  let configQueue: Promise<unknown> = Promise.resolve();
  const patchConfig = (body: Record<string, unknown>): Promise<unknown> => {
    const run = configQueue.then(async () => {
      const before = config.get().launchAtLogin;
      const next = await config.patch(body);
      if (body.launchAtLogin === undefined || (!before && !next.launchAtLogin)) return next;
      try {
        if (!deps.setLaunchAtLogin) throw new Error('当前运行方式不支持开机自启');
        await deps.setLaunchAtLogin(next.launchAtLogin);
      } catch (err) {
        await config.patch({ launchAtLogin: before });
        throw new HttpError(500, `开机自启没有改成（其他设置已保存）：${(err as Error).message}`);
      }
      return next;
    });
    configQueue = run.catch(() => undefined);
    return run;
  };

  tm.setUiBroadcast((msg) => {
    if (uiClients.size === 0) return;
    const text = JSON.stringify(uiView(msg));
    for (const ws of uiClients) if (ws.readyState === ws.OPEN) ws.send(text);
  });
  tm.setDisconnectAttachConn((connId) => attachWsMap.get(connId)?.close(4000, 'disconnected by daemon'));

  // ───────── 面板动作（REST 路由与 /api/panel/call 共用同一份实现，返回对外 snake_case JSON） ─────────
  type Body = Record<string, unknown>;
  const ops = {
    detail: async (id: string) => {
      const d = await tm.getPanelTaskDetail(id);
      return {
        task: taskView(d.task),
        initial_prompt: d.initialPrompt,
        turns: d.turns.map(turnView),
        first_unsynced_turn_id: d.firstUnsyncedTurnId,
        unsynced_human_turns: d.task.unsyncedHumanTurns ?? 0,
        handback_preview: d.handbackPreview ? handbackView(d.handbackPreview) : null,
        conflicts: d.conflicts,
        latest_seq: d.latestSeq,
      };
    },
    takeover: async (id: string) => {
      const r = await tm.panelTakeover(id);
      return { task_id: r.taskId, state: r.state, interrupted_mid_turn: r.interruptedMidTurn };
    },
    humanTurn: async (id: string, text: string) => {
      const r = await tm.sendHumanTurn(id, text);
      return { task_id: r.taskId, state: r.state };
    },
    handback: async (id: string, b: Body) => {
      if (b.human_note !== undefined && b.human_note !== null && typeof b.human_note !== 'string') {
        throw new HttpError(400, 'human_note 必须是字符串');
      }
      const r = await tm.handback(id, typeof b.human_note === 'string' ? b.human_note : undefined);
      return {
        task_id: r.taskId,
        state: r.state,
        handback_id: r.handbackId,
        handback_package: handbackView(r.handbackPackage),
        sync_message: r.syncMessage,
      };
    },
    archive: async (id: string, b: Body) => {
      const r = await tm.archiveTask(id, optBool(b, 'archived') !== false);
      return { task_id: r.taskId, archived: r.archived, native_synced: r.nativeSynced, ...(r.note ? { note: r.note } : {}) };
    },
    remove: async (id: string) => {
      const r = await tm.deleteTask(id);
      return { task_id: r.taskId, deleted: r.deleted, native_deleted: r.nativeDeleted, ...(r.note ? { note: r.note } : {}) };
    },
    resumeLimit: async (id: string) => {
      const r = await tm.resumeRoundLimit(id);
      return { task_id: r.taskId, state: r.state };
    },
    retry: async (id: string) => {
      const r = await tm.retryQuota(id);
      return { task_id: r.taskId, state: r.state };
    },
    abort: async (id: string) => {
      const r = await tm.abort(id);
      return { task_id: r.taskId, state: r.state };
    },
    handoff: async (id: string, b: Body) => {
      const r = await tm.handoff(id, b.detach === true);
      return { task_id: r.taskId, state: r.state, detach_mode: r.detachMode };
    },
    openFolder: async (id: string) => {
      const cwd = tm.taskCwd(id); // 只开任务自己的目录，不收客户端路径
      if (!deps.openDirectory) throw new HttpError(409, '当前运行方式不能打开资源管理器');
      try {
        deps.openDirectory(cwd);
      } catch (err) {
        throw new HttpError(409, (err as Error).message);
      }
      return { task_id: id, cwd, opened: true };
    },
    recycle: async (id: string) => {
      const r = await tm.recycleIdleProcess(id);
      return { task_id: r.taskId, recycled: r.recycled, running: r.running };
    },
    modelOptions: async (id: string) => {
      const r = await tm.modelOptions(id);
      return { harness: r.harness, current: currentModelView(r.current), can_switch: r.canSwitch, supports_fast: r.supportsFast, models: r.models };
    },
    setModel: async (id: string, b: Body) => {
      const fast = optBool(b, 'fast');
      const r = await tm.setModel(id, { ...optStr(b, 'model', 'model'), ...optStr(b, 'effort', 'effort'), ...(fast === undefined ? {} : { fast }) });
      return { task_id: r.taskId, current: currentModelView(r.current), recycled: r.recycled };
    },
  };

  /**
   * 独立网页面板的快照：与 MCP 侧 app_snapshot 的 host_tree 模式同形。
   * host 可选（只看某个宿主）；没有 MCP 进程，也就没有 scope 绑定与 pending-select。
   */
  const panelSnapshot = async (a: Body): Promise<Body> => {
    const host = typeof a.host === 'string' && a.host.trim() ? a.host.trim().toLowerCase() : undefined;
    const page = registry.listTasks({ limit: PANEL_LIST_LIMIT });
    const tasks = page.tasks.map(taskView).filter((t) => belongsToHost(t, host));
    let target = defaultSelectedTaskId(tasks);
    const raw = a.selected_task_id;
    if (typeof raw === 'string' || typeof raw === 'number') {
      const wanted = String(raw).replace(/^#/, '').trim();
      if (tasks.some((t) => t.task_id === wanted)) target = wanted;
    }
    let picked: string | null = null;
    const pending = pendingSelect.get(hostKey(a.host));
    if (pending && tasks.some((t) => t.task_id === pending)) {
      picked = target = pending;
      pendingSelect.delete(hostKey(a.host));
    }
    return {
      daemon_ok: true,
      mode: 'host_tree',
      scope: 'global',
      host_name: formatHostName(host),
      host_filter: host ?? null,
      conversations: buildConversations(tasks),
      health: { pid: process.pid, port: deps.port, started_at: deps.startedAt },
      tasks,
      next_before: page.nextBefore,
      latest_seq: events.getLatestSeq(),
      status_url: statusUrl(deps.port),
      selected_detail: target ? await ops.detail(target).catch(() => null) : null,
      ...(picked ? { pending_select_task_id: picked } : {}),
    };
  };

  /** 面板设置只读写这几项（与旧状态页设置抽屉一致），其余配置不经面板暴露。 */
  const pickSettings = (src: object): Body => {
    const out: Body = {};
    for (const k of PANEL_SETTING_KEYS) if (k in src) out[k] = (src as Body)[k];
    return out;
  };

  /** 面板工具名 → 实现；与 MCP Server 的 app_* 工具一一对应（独立网页面板经 POST /api/panel/call 直调）。 */
  const tid = (a: Body): string => normalizeTaskId(String(a.task_id ?? ''));
  const panelCalls = new Map<string, (a: Body) => Promise<unknown>>([
    ['app_snapshot', panelSnapshot],
    [
      'app_select_task',
      async (a) => {
        const id = tid(a);
        pendingSelect.set(hostKey(a.host), id);
        return { task_id: id, queued: true };
      },
    ],
    ['app_task_detail', (a) => ops.detail(tid(a))],
    ['app_panel_takeover', (a) => ops.takeover(tid(a))],
    ['app_human_turn', (a) => ops.humanTurn(tid(a), str(a.message, 'message'))],
    ['app_sync_to_master', (a) => ops.handback(tid(a), a)],
    ['app_resume_limit', (a) => ops.resumeLimit(tid(a))],
    ['app_retry', (a) => ops.retry(tid(a))],
    ['app_abort', (a) => ops.abort(tid(a))],
    ['app_archive', (a) => ops.archive(tid(a), a)],
    ['app_delete', (a) => ops.remove(tid(a))],
    ['app_open_terminal', (a) => ops.handoff(tid(a), { detach: false })],
    ['app_open_folder', (a) => ops.openFolder(tid(a))],
    ['app_recycle_idle', (a) => ops.recycle(tid(a))],
    ['app_model_options', (a) => ops.modelOptions(tid(a))],
    ['app_set_model', (a) => ops.setModel(tid(a), a)],
    ['app_config', async () => pickSettings(config.get())],
    ['app_set_config', async (a) => pickSettings((await patchConfig(pickSettings(a))) as Body)],
  ]);

  const routes: Route[] = [
    {
      method: 'GET',
      pattern: /^\/api\/health$/,
      auth: 'bearer',
      handler: async ({ res }) => sendJson(res, 200, { pid: process.pid, port: deps.port, started_at: deps.startedAt }),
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
      pattern: /^\/api\/tasks$/,
      auth: 'bearer',
      handler: async ({ req, res }) => {
        const b = await readJsonBody(req);
        const r = await tm.spawn({
          harness: str(b.harness, 'harness'),
          cwd: str(b.cwd, 'cwd'),
          prompt: str(b.prompt, 'prompt'),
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
        });
        maybeAutoOpenUi();
        sendJson(res, 200, {
          task_id: r.taskId,
          display_id: `#${r.taskId}`,
          owner_token: r.ownerToken,
          state: r.state,
          latest_seq: r.latestSeq,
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
        if (taskId) {
          const task = registry.getTask(normalizeTaskId(taskId));
          const asOwner = q.get('owner_token');
          // 同时带了 owner_token 就按归属过滤（面板按对话隔离靠它），不属于就当不存在
          if (!task || (asOwner && task.ownerToken !== asOwner)) throw new HttpError(404, `任务 ${taskId} 不存在或不属于这个对话`);
          sendJson(res, 200, { tasks: [taskView(task)], next_before: null, latest_seq: latest, status_url: statusUrl(deps.port) });
          return;
        }
        const owner = q.get('owner_token');
        const before = q.get('before');
        const page = registry.listTasks({
          limit: intParam(q.get('limit'), DEFAULT_LIST_LIMIT),
          // 默认连归档的一起返回（带 archived 字段，面板自己折叠）；include_archived=0 才过滤掉
          ...(q.get('include_archived') === '0' ? { excludeArchived: true } : {}),
          ...(owner ? { ownerToken: owner } : {}),
          ...(before ? { before } : {}),
        });
        sendJson(res, 200, {
          tasks: page.tasks.map(taskView),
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
      handler: async ({ url, res, params }) => {
        const q = url.searchParams;
        const tail = intParam(q.get('tail'), 0);
        if (q.get('tail') && tail < 1) throw new HttpError(400, 'tail 必须是正整数');
        const flag = q.get('unsynced_only');
        const r = await tm.transcript(params[0]!, intParam(q.get('offset'), 0), intParam(q.get('limit'), 50), {
          ...(tail > 0 ? { tail } : {}),
          unsyncedOnly: flag === 'true' || flag === '1',
        });
        sendJson(res, 200, {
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
      handler: async ({ req, res, params }) => {
        const b = await readJsonBody(req);
        const r = await tm.reply(params[0]!, str(b.owner_token, 'owner_token'), str(b.message, 'message'));
        const chat = r.unsyncedHumanChat;
        sendJson(res, 200, {
          task_id: r.taskId,
          state: r.state,
          ...(chat
            ? {
                unsynced_human_chat: {
                  turns: chat.turns,
                  changed_files: chat.changedFiles,
                  interrupted_mid_turn: chat.interruptedMidTurn,
                  ...(chat.truncated ? { truncated: true } : {}),
                },
              }
            : {}),
        });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/cancel$/,
      auth: 'bearer',
      handler: async ({ req, res, params }) => {
        const b = await readJsonBody(req);
        const r = await tm.cancel(params[0]!, str(b.owner_token, 'owner_token'));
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
          typeof b.owner_token === 'string' ? b.owner_token : undefined,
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
        const owner = q.get('owner_token') || undefined;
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
      handler: async ({ req, res, params }) => sendJson(res, 200, await ops.humanTurn(params[0]!, str((await readJsonBody(req)).text, 'text'))),
    },
    {
      method: 'GET',
      pattern: /^\/api\/tasks\/(\d+)\/panel-detail$/,
      auth: 'bearer',
      handler: async ({ res, params }) => sendJson(res, 200, await ops.detail(params[0]!)),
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
        if (name === 'app_snapshot') markPanelSeen(args.host);
        else lastPanelSeenAt = Date.now();
        sendJson(res, 200, await fn(args));
      },
    },
    // 主控 open_panel（Claude 等）：开面板小窗或让已开的小窗选中任务。只认主令牌。
    {
      method: 'POST',
      pattern: /^\/api\/panel\/open$/,
      auth: 'bearer',
      handler: async ({ req, res }) => {
        const b = await readJsonBody(req);
        const raw = b.task_id;
        const task = typeof raw === 'string' || typeof raw === 'number' ? normalizeTaskId(String(raw)) : null;
        const host = typeof b.host === 'string' ? b.host : undefined;
        sendJson(res, 200, { result: openPanelWindow(task, host) });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/config$/,
      auth: 'browser',
      handler: async ({ res }) => sendJson(res, 200, config.get()),
    },
    {
      method: 'PATCH',
      pattern: /^\/api\/config$/,
      auth: 'browser',
      handler: async ({ req, res }) => sendJson(res, 200, await patchConfig(await readJsonBody(req))),
    },
  ];

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((err: Error) => {
      deps.log(`HTTP 处理异常：${err.stack ?? err.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: '内部错误' });
      else res.destroy();
    });
  });
  server.requestTimeout = 0; // wait 长轮询最长 MAX_WAIT_SEC，由路由自己控时

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy()); // 升级前的异步校验期间对端复位，不能让异常冒泡
    void handleUpgrade(req, socket, head).catch((err: Error) => {
      deps.log(`WebSocket 升级异常：${err.stack ?? err.message}`);
      rejectUpgrade(socket, 500, 'Internal Server Error');
    });
  });

  // 心跳：清理半开的 WebSocket（浏览器睡眠、网线拔掉之类），避免泄漏
  const alive = new WeakMap<WebSocket, boolean>();
  const pinger = setInterval(() => {
    for (const ws of [...uiClients, ...attachWsMap.values()]) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, WS_PING_MS);
  pinger.unref();
  const track = (ws: WebSocket): void => {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
  };

  const result = server as AgentHubHttpServer;
  result.closeWebSockets = () => {
    stopping = true; // 停机期间 attach 断开不改任务状态：原生终端仍在，下次启动进入重连窗口
    clearInterval(pinger);
    for (const ws of uiClients) ws.close(WS_CLOSE_DAEMON_STOPPING, 'daemon stopping');
    for (const ws of attachWsMap.values()) ws.close(WS_CLOSE_DAEMON_STOPPING, 'daemon stopping');
  };
  return result;

  /** null = 放行；否则是要回给对方的拒绝状态与原因。查不清来源时同样拒绝。 */
  async function rejectChild(req: http.IncomingMessage): Promise<{ status: 403 | 503; message: string } | null> {
    if (!deps.childGuard) return null;
    try {
      if (!(await deps.childGuard.isChildConnection(req.socket.remotePort))) return null;
    } catch (err) {
      deps.log(`连接来源核实失败：${(err as Error).message}`);
      return { status: 503, message: '无法核实连接来源，暂不放行（见 daemon.log）' };
    }
    deps.log(`已拦截来自子代理进程组的请求：${req.method} ${req.url}`);
    return { status: 403, message: CHILD_FORBIDDEN_MESSAGE };
  }

  async function handleUpgrade(req: http.IncomingMessage, socket: Parameters<typeof wss.handleUpgrade>[1], head: Buffer): Promise<void> {
    const denied = await rejectChild(req);
    if (denied) return rejectUpgrade(socket, denied.status, denied.status === 403 ? 'Forbidden' : 'Service Unavailable');
    const host = req.headers.host;
    if (!guard.validateHostHeader(host)) return rejectUpgrade(socket, 403, 'Forbidden');
    const pathname = new URL(req.url ?? '/', `http://${host}`).pathname;
    if (stopping) return rejectUpgrade(socket, 503, 'Service Unavailable');

    if (pathname === '/ws/ui') {
      // 浏览器通道：Host + 强检 Origin（防跨站 WebSocket 劫持）
      if (!guard.verifyBrowserRequest(host, req.headers.origin, true)) return rejectUpgrade(socket, 403, 'Forbidden');
      wss.handleUpgrade(req, socket, head, (ws) => {
        uiClients.add(ws);
        track(ws);
        ws.on('close', () => uiClients.delete(ws));
        ws.on('error', () => ws.terminate());
        ws.on('message', () => undefined); // 浏览器只收不发
      });
      return;
    }

    const m = /^\/ws\/attach\/(\d+)$/.exec(pathname);
    if (m) {
      if (!guard.verifyBearerRequest(host, req.headers.authorization)) return rejectUpgrade(socket, 401, 'Unauthorized');
      const taskId = m[1]!;
      if (!(await tm.canAcceptAttach(taskId).catch(() => false))) return rejectUpgrade(socket, 409, 'Conflict');
      wss.handleUpgrade(req, socket, head, (ws) => {
        const connId = randomUUID();
        track(ws);
        ws.on('error', () => ws.terminate());
        tm.onAttachConnected(taskId, connId).then(
          () => {
            // 竞态：等待落盘的几毫秒里客户端已断开，此后 'close' 不会再触发——就地补一次断开处理，防 attachConnId 泄漏
            if (ws.readyState !== ws.OPEN) {
              if (!stopping) void tm.onAttachDisconnected(taskId, connId).catch((e: Error) => deps.log(`attach 断开处理出错：${e.message}`));
              return;
            }
            attachWsMap.set(connId, ws);
            ws.on('close', () => {
              attachWsMap.delete(connId);
              if (!stopping) void tm.onAttachDisconnected(taskId, connId).catch((e: Error) => deps.log(`attach 断开处理出错：${e.message}`));
            });
            // 确认帧：attach 端收到后才允许启动原生 CLI（防双开同写会话）
            ws.send(JSON.stringify({ type: 'accepted', task_id: taskId }));
          },
          (e: Error) => ws.close(4409, truncateReason(e.message)),
        );
      });
      return;
    }
    rejectUpgrade(socket, 404, 'Not Found');
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const denied = await rejectChild(req);
    if (res.destroyed) return;
    if (denied) {
      sendJson(res, denied.status, { error: denied.message });
      return;
    }
    const host = req.headers.host;
    if (!guard.validateHostHeader(host)) {
      sendJson(res, 403, { error: 'Host 不在白名单' });
      return;
    }
    const url = new URL(req.url ?? '/', `http://${host}`);
    const method = req.method ?? 'GET';

    if (url.pathname.startsWith('/api/')) {
      const matched = routes.filter((r) => r.pattern.test(url.pathname));
      if (matched.length === 0) {
        sendJson(res, 404, { error: '没有这个接口' });
        return;
      }
      const route = matched.find((r) => r.method === method);
      if (!route) {
        sendJson(res, 405, { error: `不支持 ${method}` });
        return;
      }
      if (!authorized(req, method, route.auth)) {
        if (route.auth === 'bearer') sendJson(res, 401, { error: '未授权' });
        else sendJson(res, 403, { error: 'Origin 不在白名单' });
        return;
      }
      const params = route.pattern.exec(url.pathname)!.slice(1);
      try {
        await route.handler({ req, res, url, params });
      } catch (err) {
        const { status, message } = toHttpError(err);
        if (status >= 500) deps.log(`接口 ${method} ${url.pathname} 出错：${(err as Error).stack ?? message}`);
        if (!res.headersSent) sendJson(res, status, { error: message, ...(err instanceof TaskError ? { code: err.code } : {}) });
      }
      return;
    }

    // 聊天卡片「打开面板」：宿主用默认浏览器打开这个地址（ui/open-link），Daemon 再开面板小窗。
    // 只接受顶层导航（拒绝 <img> 等子资源），且有节流：外部页面最多只能让本机多弹一个面板窗。
    if (method === 'GET' && url.pathname === '/open-panel') {
      const dest = req.headers['sec-fetch-dest'];
      if (!guard.verifyBrowserRequest(host, undefined, false) || (dest !== undefined && dest !== 'document')) {
        sendJson(res, 403, { error: '不允许的请求' });
        return;
      }
      const rawTask = url.searchParams.get('task');
      let task: string | null = null;
      try {
        task = rawTask ? normalizeTaskId(rawTask) : null;
      } catch {
        task = null;
      }
      const result = openPanelWindow(task, url.searchParams.get('host') ?? undefined);
      const text =
        result === 'unavailable' ? '这台机器上的 AgentHub 没有桌面环境，无法弹出面板窗口。' : 'AgentHub 面板已在独立小窗打开，可以关掉这个页面。';
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(
        `<!doctype html><meta charset="utf-8"><title>AgentHub</title><body style="font:15px system-ui;margin:48px;color:#444">${text}</body>`,
      );
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && (url.pathname === '/' || url.pathname === '/panel')) {
      if (!guard.verifyBrowserRequest(host, req.headers.origin, false)) {
        sendJson(res, 403, { error: 'Origin 不在白名单' });
        return;
      }
      await servePanel(res, url);
      return;
    }

    sendJson(res, 404, { error: '没有这个地址' });
  }

  /**
   * 独立网页面板：读构建好的单文件 panel.html，把首屏快照作为非执行的 JSON 数据块写进页面（首屏零请求），
   * CSP 只按哈希放行页面自带的那段模块脚本。
   */
  async function servePanel(res: http.ServerResponse, url: URL): Promise<void> {
    markPanelSeen(url.searchParams.get('host'));
    const file = path.join(deps.appRoot, 'panel.html');
    let html: string;
    try {
      html = await fs.promises.readFile(file, 'utf8');
    } catch {
      sendHtml(res, 200, page('AgentHub 面板尚未构建', '请在仓库里运行 <code>npm run build</code>。'));
      return;
    }
    const open = '<script type="module">';
    const at = html.indexOf(open);
    const close = html.indexOf('</script>', at);
    if (at < 0 || close < 0) throw new HttpError(500, 'panel.html 结构异常');
    const hash = createHash('sha256').update(html.slice(at + open.length, close), 'utf8').digest('base64');
    const q = url.searchParams;
    const boot = await panelSnapshot({ host: q.get('host') ?? undefined, selected_task_id: q.get('task') ?? undefined }).catch(() => null);
    const json = JSON.stringify(boot).replace(/</g, '\\u003c');
    const body = `${html.slice(0, at)}<script type="application/json" id="agenthub-boot">${json}</script>\n${html.slice(at)}`;
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    });
    res.end(body);
  }

  function authorized(req: http.IncomingMessage, method: string, auth: Auth): boolean {
    const host = req.headers.host;
    if (auth !== 'browser' && guard.verifyBearerRequest(host, req.headers.authorization)) return true;
    if (auth === 'bearer') return false;
    const requireOrigin = method !== 'GET' && method !== 'HEAD';
    return guard.verifyBrowserRequest(host, req.headers.origin, requireOrigin);
  }
}

// ───────────────────────────── 视图（snake_case，对外契约） ─────────────────────────────

function currentModelView(c: ModelOptions['current']): Record<string, unknown> {
  return { model: c.model, display_model: c.displayModel, effort: c.effort, fast: c.fast };
}

export function taskView(t: TaskRecord | Omit<TaskRecord, 'ownerToken'>): Record<string, unknown> {
  return {
    task_id: t.id,
    display_id: `#${t.id}`,
    name: t.name,
    harness: t.harness,
    profile: t.profile,
    cwd: t.cwd,
    model: t.model ?? null,
    effort: t.effort ?? null,
    fast: t.fast === true,
    resolved_model: t.resolvedModel ?? null,
    display_model: t.displayModel ?? (t.resolvedModel ? formatDisplayModel(t.harness, t.resolvedModel) : null),
    resolved_effort: t.resolvedEffort ?? null,
    resolved_fast: t.resolvedFast ?? null,
    master_host: t.masterHost ?? null,
    conversation_id: t.conversationId ?? null,
    conversation_title: t.conversationTitle ?? null,
    ...('ownerToken' in t && typeof t.ownerToken === 'string' ? { owner_group: ownerGroupOf(t.ownerToken) } : {}),
    unsynced_human_turns: t.unsyncedHumanTurns ?? 0,
    state: t.state,
    session_id: t.sessionId,
    owner_label: t.ownerLabel ?? null,
    parent_task_id: t.parentTaskId,
    detach_mode: t.detachMode,
    stalled_warning: t.stalledWarning,
    auto_rounds: t.autoRounds,
    takeover_channel: t.takeoverChannel ?? null,
    interrupted_mid_turn: t.interruptedMidTurn === true,
    archived: t.archived === true,
    initial_prompt_preview: (t.initialPrompt ?? '').slice(0, PROMPT_PREVIEW_CHARS),
    last_turn_summary: t.lastTurnSummary,
    last_error: t.lastError ?? null,
    touched_files_count: t.touchedFiles.length,
    touched_files: t.touchedFiles,
    possible_conflicts: t.possibleConflicts,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
    last_activity_at: t.lastActivityAt,
  };
}

export function eventView(e: HubEvent): Record<string, unknown> {
  return {
    seq: e.seq,
    task_id: e.taskId,
    display_id: `#${e.taskId}`,
    type: e.type,
    timestamp: e.timestamp,
    ...(e.replyText !== undefined ? { reply_text: e.replyText } : {}),
    ...(e.truncated ? { truncated: true } : {}),
    ...(e.humanNote !== undefined ? { human_note: e.humanNote } : {}),
    ...(e.conflictFiles !== undefined ? { conflict_files: e.conflictFiles } : {}),
    ...(e.error !== undefined ? { error: e.error } : {}),
    // userText / steps 只供时间线回填，不进事件视图（免得主控把自己的指令又读一遍）
    ...(e.actor !== undefined ? { actor: e.actor } : {}),
    ...(e.files !== undefined ? { files: e.files } : {}),
    ...(e.handbackId !== undefined ? { handback_id: e.handbackId } : {}),
    ...(e.handbackPackage !== undefined ? { handback_package: handbackView(e.handbackPackage) } : {}),
  };
}

export function handbackView(p: HandbackPackage): Record<string, unknown> {
  return {
    handback_id: p.handbackId,
    completeness: p.completeness,
    interrupted_mid_turn: p.interruptedMidTurn,
    ...(p.humanNote !== undefined ? { human_note: p.humanNote } : {}),
    human_turns: p.humanTurns.map((t) => ({ text: t.text, child_final: t.childFinal, files: t.files })),
    workspace_diff: p.workspaceDiff,
    transcript_ref: { task_id: p.transcriptRef.taskId, from_seq: p.transcriptRef.fromSeq },
    ...(p.truncated ? { truncated: true } : {}),
  };
}

function turnView(t: PanelTurnItem): Record<string, unknown> {
  return {
    id: t.id,
    actor: t.actor,
    prompt: t.prompt,
    steps: t.steps.map((s) => ({ tool_name: s.toolName ?? null, summary: s.summary, status: s.status, at: s.at })),
    streaming_text: t.streamingText,
    final_text: t.finalText,
    thinking: t.thinking ?? '',
    files: t.files,
    started_at: t.startedAt,
    completed_at: t.completedAt,
    interrupted: t.interrupted,
    error: t.error ?? null,
  };
}

/** 推给浏览器的状态页消息：task_updated / hub_event 一律经视图脱敏（绝不带 owner_token）。 */
export function uiView(msg: UiStreamMessage): Record<string, unknown> {
  switch (msg.kind) {
    case 'task_updated':
      return { kind: 'task_updated', task: taskView(msg.task) };
    case 'task_deleted':
      return { kind: 'task_deleted', task_id: msg.taskId };
    case 'hub_event':
      return { kind: 'hub_event', event: eventView(msg.event) };
    case 'activity':
      return {
        kind: 'activity',
        task_id: msg.taskId,
        summary: msg.summary,
        tool_name: msg.toolName ?? null,
        status: msg.status ?? null,
        detail: msg.detail ?? null,
        timestamp: msg.timestamp,
      };
    case 'text_delta':
      return { kind: 'text_delta', task_id: msg.taskId, text: msg.text };
  }
}

// ───────────────────────────── 小工具 ─────────────────────────────

/** 拒绝 WebSocket 升级：用 end() 把状态行完整送达客户端再关（write + destroy 会在客户端读到之前就重置连接）。 */
function rejectUpgrade(socket: { end(s: string): unknown }, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** WebSocket 关闭原因最长 123 字节（UTF-8）。 */
function truncateReason(reason: string): string {
  let r = reason;
  while (Buffer.byteLength(r) > 120) r = r.slice(0, -1);
  return r;
}

function toHttpError(err: unknown): { status: number; message: string } {
  if (err instanceof HttpError) return { status: err.status, message: err.message };
  if (err instanceof TaskError) {
    const status = { not_found: 404, owner_mismatch: 403, invalid_state: 409, invalid_input: 400, readback_failed: 502 }[err.code];
    return { status, message: err.message };
  }
  if (err instanceof ValidationError || err instanceof ConfigError || err instanceof RegistryError || err instanceof RangeError) {
    return { status: 400, message: err.message };
  }
  return { status: 500, message: '内部错误' };
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new HttpError(400, '请求体必须是 JSON 对象');
  return parsed as Record<string, unknown>;
}

function str(v: unknown, field: string): string {
  if (typeof v !== 'string') throw new HttpError(400, `缺少字段 ${field}（字符串）`);
  return v;
}

function optBool(b: Record<string, unknown>, field: string): boolean | undefined {
  const v = b[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new HttpError(400, `字段 ${field} 必须是布尔值`);
  return v;
}

function optStr<K extends string>(b: Record<string, unknown>, from: string, to: K): Partial<Record<K, string>> {
  const v = b[from];
  if (v === undefined || v === null || v === '') return {};
  if (typeof v !== 'string') throw new HttpError(400, `字段 ${from} 必须是字符串`);
  return { [to]: v } as Partial<Record<K, string>>;
}

function intParam(raw: string | null, fallback: number): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, `参数必须是非负整数：${raw}`);
  return n;
}

function numParam(raw: string | null, fallback: number): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `参数必须是非负数：${raw}`);
  return n;
}

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function sendHtml(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'",
  });
  res.end(html);
}

function page(title: string, bodyHtml: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>AgentHub · ${title}</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;color:#222}code{background:#f2f2f2;padding:.1em .4em;border-radius:4px}</style>
</head><body><h1>${title}</h1><p>${bodyHtml}</p></body></html>`;
}
