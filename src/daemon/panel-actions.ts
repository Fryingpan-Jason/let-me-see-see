// Layer 5：面板动作——REST 路由与 POST /api/panel/call 共用的同一份实现（返回对外 snake_case JSON）。
// 允许导入：../shared/paths.js、../shared/panel-snapshot.js、../shared/onboarding.js、./http-types.js、./http-util.js、
//           ./http-views.js、./panel-windows.js、../infra/security.js、../infra/reference-images.js、../core/task-manager.js（仅类型）。
//
// - ops：对 TaskManager 的薄封装（详情、接手、交还、归档、删除、换模型……）；任何状态变更一律经 TaskManager。
// - panelSnapshot：独立网页面板的快照，可按宿主展示对话树，或按 owner_group 展示单个对话。
// - panelCalls：app_* 工具名 → 实现，与 MCP Server 的 app_* 工具一一对应。
// - patchConfig：PATCH /api/config 与 app_set_config 共用；先落盘再改开机自启项，失败回退开关，串行执行。

import { referenceAttachments } from '../infra/reference-images.js';
import { normalizeTaskId } from '../shared/paths.js';
import { isOwnerGroupId, ownerGroupOf } from '../infra/security.js';
import { belongsToHost, buildConversations, defaultSelectedTaskId, formatHostName } from '../shared/panel-snapshot.js';
import { buildOnboardingSnapshot } from '../shared/onboarding.js';
import type { KnownTurns, TaskManager } from '../core/task-manager.js';
import { statusUrl, type DaemonUpdateController, type HttpServerDeps } from './http-types.js';
import { HttpError, optBool, optStr, str, type Body } from './http-util.js';
import { currentModelView, handbackView, taskView, turnView } from './http-views.js';
import type { PanelWindows } from './panel-windows.js';

/** 面板快照一次最多列出的任务数（与 MCP 侧 app_snapshot 一致）。 */
const PANEL_LIST_LIMIT = 200;
const PANEL_SETTING_KEYS = ['authWrapperPrompt', 'watchdogMinutes', 'autoRoundLimit', 'idleRecycleMinutes', 'autoOpenUiOnSpawn', 'launchAtLogin', 'autoCheckUpdates'];

/** 面板设置只读写这几项（与旧状态页设置抽屉一致），其余配置不经面板暴露。 */
const pickSettings = (src: object): Body => {
  const out: Body = {};
  for (const k of PANEL_SETTING_KEYS) if (k in src) out[k] = (src as Body)[k];
  return out;
};

export interface PanelActions {
  ops: ReturnType<typeof createOps>;
  panelSnapshot(a: Body): Promise<Body>;
  /** 面板工具名 → 实现（POST /api/panel/call 按名字分发）。 */
  panelCalls: Map<string, (a: Body) => Promise<unknown>>;
  patchConfig(body: Record<string, unknown>): Promise<unknown>;
}

/**
 * 面板已持有的时间线前缀（增量拉取）：known_timeline / known_turns / known_turn_id 三项齐全才生效，
 * 否则返回完整时间线。REST 查询串与 app_* 参数同名。
 */
export function knownTurnsFrom(get: (k: string) => unknown): KnownTurns | undefined {
  const timelineKey = get('known_timeline');
  const count = Number(get('known_turns'));
  const lastId = get('known_turn_id');
  if (typeof timelineKey !== 'string' || typeof lastId !== 'string' || !Number.isSafeInteger(count) || count <= 0) return undefined;
  return { timelineKey, count, lastId };
}

function createOps(deps: HttpServerDeps, tm: TaskManager) {
  return {
    detail: async (id: string, known?: KnownTurns, mediaTurn?: unknown) => {
      const d = await tm.getPanelTaskDetail(id, mediaTurn ? undefined : known);
      if (mediaTurn) {
        const input = typeof mediaTurn === 'string' && mediaTurn.startsWith('input:');
        const turn = d.turns.find(t => (input ? 'input:' + t.id : t.id) === mediaTurn);
        if (input && turn?.inputImages) {
          return referenceAttachments([{ task: { ...d.task, sessionId: 'input:' + id }, text: turn.inputImages }]);
        }
        if (input || !turn?.completedAt) throw new HttpError(404, '未找到已完成的回合');
        return referenceAttachments([{ task: d.task, text: turn.finalText }]);
      }
      return {
        task: taskView(d.task, deps.config.get().enabledHarnesses),
        initial_prompt: d.initialPrompt,
        turns: d.turns.map(turnView),
        turns_from: d.turnsFrom,
        timeline_key: d.timelineKey,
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
    humanTurn: async (id: string, text: string, attachments?: unknown) => {
      const r = await tm.sendHumanTurn(id, text, attachments);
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
}

export function createPanelActions(deps: HttpServerDeps, windows: PanelWindows): PanelActions {
  const { tm, registry, events, config } = deps;
  const { hostKey, pendingSelect } = windows;
  const ops = createOps(deps, tm);

  /**
   * PATCH /api/config：先校验并落盘，再按需写 / 删开机自启项；自启项改失败就把开关退回原值并报错，
   * 绝不让界面显示“已开启”而实际没开。串行执行，连点两次也不会让开关和注册表对不上。
   * 开关本来就关、这次也没打开时完全不碰注册表；保持打开时重写一次（顺带修正安装目录挪动后的旧路径）。
   */
  let configQueue: Promise<unknown> = Promise.resolve();
  const patchConfig = (body: Record<string, unknown>): Promise<unknown> => {
    const run = configQueue.then(async () => {
      const prev = config.get();
      const before = prev.launchAtLogin;
      const prevEnabled = new Set(prev.enabledHarnesses);
      const next = await config.patch(body);
      if (body.enabledHarnesses !== undefined && next.enabledHarnesses.some((h) => !prevEnabled.has(h))) {
        void tm.refreshModelCatalog().catch(() => undefined);
      }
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

  /**
   * 内置浏览器按宿主和公开分组过滤，分页前筛选，避免其它对话把本组任务挤掉。
   * 分组是同一用户下的显示范围，不替代请求入口的本机同源校验。
   */
  const panelSnapshot = async (a: Body): Promise<Body> => {
    const host = typeof a.host === 'string' && a.host.trim() ? a.host.trim().toLowerCase() : undefined;
    const group = a.owner_group;
    if (group !== undefined && !isOwnerGroupId(group)) throw new HttpError(400, '无效的面板分组');
    const page = registry.listTasks({
      limit: PANEL_LIST_LIMIT,
      match: (t) => (group === undefined || ownerGroupOf(t.ownerToken) === group)
        && belongsToHost({ master_host: t.masterHost, owner_label: t.ownerLabel }, host),
    });
    const enabled = config.get().enabledHarnesses;
    const tasks = page.tasks.map((t) => taskView(t, enabled));
    let target = defaultSelectedTaskId(tasks);
    const raw = a.selected_task_id;
    if (typeof raw === 'string' || typeof raw === 'number') {
      const wanted = String(raw).replace(/^#/, '').trim();
      if (tasks.some((t) => t.task_id === wanted)) target = wanted;
    }
    let picked: string | null = null;
    const key = hostKey(a.host);
    const pending = pendingSelect.get(key);
    if (pending && tasks.some((t) => t.task_id === pending)) {
      picked = target = pending;
      pendingSelect.delete(key);
    }
    const summary = deps.getSetupSummary
      ? await deps.getSetupSummary()
      : { wizardDone: false, connectedHosts: [] };
    const onboarding = buildOnboardingSnapshot({
      wizardDone: summary.wizardDone,
      connectedHosts: summary.connectedHosts,
      hasTasks: page.tasks.length > 0 || registry.listTasks({ limit: 1 }).tasks.length > 0,
      enabledHarnesses: enabled,
      containerHost: host,
    });
    const pendingOpenSetup = key === '' && windows.consumePendingOpenSetup();
    return {
      daemon_ok: true,
      mode: group ? 'conversation' : 'host_tree',
      scope: group ? 'conversation' : 'global',
      host_name: formatHostName(host),
      host_filter: host ?? null,
      conversations: group ? [] : buildConversations(tasks),
      health: { pid: process.pid, port: deps.port, started_at: deps.startedAt },
      tasks,
      next_before: page.nextBefore,
      latest_seq: events.getLatestSeq(),
      status_url: statusUrl(deps.port),
      selected_detail: target ? await ops.detail(target, knownTurnsFrom((k) => a[k])).catch(() => null) : null,
      onboarding,
      ...(deps.updates ? { update: deps.updates.getSnapshot() } : {}),
      ...(picked ? { pending_select_task_id: picked } : {}),
      ...(pendingOpenSetup ? { pending_open_setup: true } : {}),
    };
  };

  const runUpdateOp = async <T>(fn: (u: DaemonUpdateController) => Promise<T>): Promise<T> => {
    if (!deps.updates) throw new HttpError(409, '当前未启用更新服务');
    try {
      return await fn(deps.updates);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(409, (err as Error).message || '更新操作失败');
    }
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
    ['app_task_detail', (a) => ops.detail(tid(a), knownTurnsFrom((k) => a[k]), a.media_turn)],
    ['app_panel_takeover', (a) => ops.takeover(tid(a))],
    ['app_human_turn', (a) => ops.humanTurn(tid(a), str(a.message, 'message'), a.attachments)],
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
    ['app_open_setup_window', async () => ({ result: windows.openPanelWindow(null, undefined, { setup: true }) })],
    ['app_check_update', () => runUpdateOp((u) => u.checkForUpdate({ manual: true }))],
    [
      'app_start_update',
      (a) => {
        const force = optBool(a, 'force') === true;
        return runUpdateOp((u) => u.startUpdate({ force }));
      },
    ],
    ['app_dismiss_whats_new', () => runUpdateOp((u) => u.dismissWhatsNew())],
  ]);

  return { ops, panelSnapshot, panelCalls, patchConfig };
}
