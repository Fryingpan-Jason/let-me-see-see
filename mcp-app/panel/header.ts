// 左列标题区：标题与模型 / 目录 / 会话 ID 元信息、模型与思考强度浮层、顶部提示条。

import { dot, el, harnessName, icon, modelInfo, taskName, type TaskView } from '../common.js';
import { alertsEl, copyText, headerEl, modelPopEl, paint, pillButton, toast } from './dom.js';
import { ACTIVE, S, siblingsRunning, stateText, type ModelOptions } from './state.js';
import { render } from './render.js';
import { call, poll, run } from './api.js';
import { closeMenu } from './list.js';

function shortPath(p: string): string {
  if (p.length <= 44) return p;
  const parts = p.split(/[\\/]+/).filter(Boolean);
  const sep = p.includes('\\') ? '\\' : '/';
  return `…${sep}${parts.slice(-2).join(sep)}`;
}

function copySession(taskId: string, sessionId: string): void {
  void copyText(sessionId).then((ok) => {
    if (!ok) return toast('复制失败，请手动选中会话 ID', 'error');
    S.copiedFor = sessionId;
    render();
    window.clearTimeout(S.copyTimer);
    S.copyTimer = window.setTimeout(() => ((S.copiedFor = ''), render()), 1500);
    // 顺手回收空闲后台进程，避免用户在外部 CLI 打开同一 session_id 时双进程分叉
    void call<{ recycled: boolean; running: boolean }>('app_recycle_idle', { task_id: taskId })
      .then((r) => {
        if (r.running) toast('已复制 ID（任务运行中，请等本轮结束后再从外部 CLI 打开，避免会话分叉）');
      })
      .catch(() => undefined);
  });
}

function openFolder(taskId: string): void {
  void call<{ opened: boolean }>('app_open_folder', { task_id: taskId }).catch((err) => {
    toast((err as Error).message, 'error');
  });
}

function placePopover(pop: HTMLElement, anchor: HTMLElement): void {
  const a = anchor.getBoundingClientRect();
  const m = pop.getBoundingClientRect();
  const left = Math.max(8, Math.min(a.left, window.innerWidth - m.width - 8));
  const below = a.bottom + 6 + m.height <= window.innerHeight - 8;
  pop.style.left = `${left}px`;
  pop.style.top = `${below ? a.bottom + 6 : Math.max(8, a.top - m.height - 6)}px`;
}

export function closeModelPop(): void {
  if (S.modelPopFor === null) return;
  S.modelPopFor = null;
  S.modelPopData = null;
  S.modelPopBusy = false;
  S.modelPopAnchor?.classList.remove('open');
  S.modelPopAnchor = null;
  modelPopEl.hidden = true;
  modelPopEl.replaceChildren();
}

function applyModelChange(taskId: string, patch: { model?: string; effort?: string; fast?: boolean }): void {
  if (S.modelPopBusy) return;
  S.modelPopBusy = true;
  renderModelPop();
  void call<{ current: ModelOptions['current'] }>('app_set_model', { task_id: taskId, ...patch })
    .then((r) => {
      if (S.modelPopData) S.modelPopData = { ...S.modelPopData, current: r.current };
      const label = [r.current.display_model ?? r.current.model, r.current.effort, r.current.fast ? 'Fast' : ''].filter(Boolean).join(' · ');
      toast(`已切换为 ${label}，下一轮生效`);
      void poll();
    })
    .catch((err) => {
      toast((err as Error).message, 'error');
    })
    .finally(() => {
      S.modelPopBusy = false;
      if (S.modelPopFor === taskId) renderModelPop();
    });
}

function renderModelPop(): void {
  const taskId = S.modelPopFor;
  if (!taskId) return;
  const data = S.modelPopData;
  if (!data) {
    modelPopEl.replaceChildren(el('div', 'pop-loading', '正在读取官方模型选项…'));
    if (S.modelPopAnchor) placePopover(modelPopEl, S.modelPopAnchor);
    return;
  }
  const out: Node[] = [];
  const curModel = data.current.model;
  const activeOption = data.models.find((m) => m.id === curModel) ?? data.models[0];

  const modelSec = el('div', 'pop-section');
  modelSec.append(el('div', 'pop-title', `${harnessName(data.harness)} 模型`));
  const modelList = el('div', 'pop-models');
  for (const m of data.models) {
    const active = m.id === curModel;
    const b = el('button', active ? 'pop-model active' : 'pop-model');
    b.disabled = S.modelPopBusy || !data.can_switch;
    b.append(el('span', 'ellipsis', m.label));
    if (active) b.append(icon('check'));
    b.onclick = () => {
      if (active) return;
      const keepEffort = data.current.effort && m.efforts.includes(data.current.effort) ? data.current.effort : undefined;
      applyModelChange(taskId, keepEffort ? { model: m.id, effort: keepEffort } : { model: m.id });
    };
    modelList.append(b);
  }
  modelSec.append(modelList);
  out.push(modelSec);

  const efforts = activeOption?.efforts ?? [];
  if (efforts.length > 0) {
    const effSec = el('div', 'pop-section');
    effSec.append(el('div', 'pop-title', '思考强度'));
    const effRow = el('div', 'pop-efforts');
    for (const ef of efforts) {
      const active = ef === data.current.effort;
      const b = el('button', active ? 'pop-effort active' : 'pop-effort', ef);
      b.disabled = S.modelPopBusy || !data.can_switch;
      b.onclick = () => {
        if (active) return;
        applyModelChange(taskId, { effort: ef });
      };
      effRow.append(b);
    }
    effSec.append(effRow);
    out.push(effSec);
  }

  if (data.supports_fast) {
    const fastSec = el('div', 'pop-section');
    const row = el('button', 'pop-fast-row');
    row.disabled = S.modelPopBusy || !data.can_switch;
    const lbl = el('span', 'pop-fast-label');
    lbl.append(icon('bolt'), el('span', '', 'Fast 模式（1.5×）'));
    const sw = el('span', data.current.fast ? 'switch on' : 'switch');
    row.append(lbl, sw);
    row.onclick = () => applyModelChange(taskId, { fast: !data.current.fast });
    fastSec.append(row);
    out.push(fastSec);
  }

  modelPopEl.replaceChildren(...out);
  if (S.modelPopAnchor) placePopover(modelPopEl, S.modelPopAnchor);
}

function openModelPop(task: TaskView, anchor: HTMLElement): void {
  closeMenu();
  if (S.modelPopFor === task.task_id) {
    closeModelPop();
    return;
  }
  S.modelPopFor = task.task_id;
  S.modelPopAnchor = anchor;
  S.modelPopData = null;
  anchor.classList.add('open');
  modelPopEl.hidden = false;
  renderModelPop();
  const id = task.task_id;
  void call<ModelOptions>('app_model_options', { task_id: id })
    .then((opts) => {
      if (S.modelPopFor !== id) return;
      S.modelPopData = opts;
      renderModelPop();
    })
    .catch((err) => {
      if (S.modelPopFor === id) closeModelPop();
      toast((err as Error).message, 'error');
    });
}

export function renderHeader(task: TaskView): void {
  const info = modelInfo(task);
  const canSwitch = task.available !== false && !ACTIVE.includes(task.state) && task.state !== 'takeover';
  const popOpen = S.modelPopFor === task.task_id;
  paint(headerEl, JSON.stringify([task.task_id, task.name, task.cwd, task.session_id, task.state, task.read_only, info, canSwitch, popOpen, S.copiedFor === task.session_id]), () => {
    const h = el('h1', 'title', taskName(task));
    h.title = taskName(task);
    const meta = el('div', 'meta');
    const modelWrap = canSwitch ? el('button', popOpen ? 'meta-model-btn open' : 'meta-model-btn') : el('span', 'meta-model-wrap');
    const model = el('span', 'meta-model');
    model.append(dot(task.state, task.stalled_warning), el('span', 'ellipsis', info.model));
    modelWrap.append(model);
    if (task.read_only) modelWrap.append(el('span', 'tag', '只读'));
    if (info.effort) modelWrap.append(el('span', 'tag', info.effort));
    if (info.fast) {
      const fast = el('span', 'tag fast');
      fast.append(icon('bolt'), el('span', '', 'Fast'));
      modelWrap.append(fast);
    }
    if (info.pending && task.state === 'starting') modelWrap.append(el('span', 'tag soft', '启动中'));
    if (canSwitch) {
      modelWrap.append(icon('down', 'chev-down'));
      modelWrap.title = `${stateText(task.state)} · 点击切换模型或思考强度`;
      modelWrap.onclick = (e) => {
        e.stopPropagation();
        openModelPop(task, modelWrap);
      };
      if (popOpen) S.modelPopAnchor = modelWrap;
    } else {
      modelWrap.title = `${stateText(task.state)} · ${info.model}`;
    }
    meta.append(modelWrap);

    const cwd = el('button', 'meta-cwd');
    cwd.title = `点击打开文件夹：${task.cwd}`;
    cwd.append(icon('folder'), el('span', 'ellipsis', shortPath(task.cwd)));
    cwd.onclick = () => openFolder(task.task_id);
    meta.append(cwd);

    if (task.session_id) {
      const sid = task.session_id;
      const copied = S.copiedFor === sid;
      const session = el('button', copied ? 'session copied' : 'session');
      session.title = copied ? '已复制' : `复制会话 ID：${sid}`;
      session.append(el('span', 'session-id', sid), icon(copied ? 'check' : 'copy'));
      if (copied) session.append(el('span', 'session-done', '已复制'));
      session.onclick = () => copySession(task.task_id, sid);
      meta.append(session);
    }
    return [h, meta];
  });
}

export function renderAlerts(task: TaskView): void {
  const id = task.task_id;
  const siblings = siblingsRunning(task);
  const unavailable = task.available === false;
  const key = JSON.stringify([id, task.state, task.last_error, task.available, task.unavailable_reason, task.stalled_warning, task.possible_conflicts, siblings.length, S.acting]);
  paint(alertsEl, key, () => {
    const items: Node[] = [];
    const add = (kind: 'warn' | 'danger', ico: string, text: string, action?: HTMLButtonElement): void => {
      const bar = el('div', `alert ${kind}`);
      bar.append(icon(ico), el('span', 'alert-text', text));
      if (action) bar.append(action);
      items.push(bar);
    };
    if (task.state === 'paused_round_limit') {
      add('warn', 'pause', '已跑满自动轮数，暂停等你决定。', unavailable ? undefined : pillButton('继续跑 6 轮', 'play', () => run('app_resume_limit', id), 'small'));
    } else if (task.state === 'quota_exhausted') {
      add('warn', 'alert', task.last_error || '模型额度用尽，稍后可重试。', unavailable ? undefined : pillButton('重试', 'retry', () => run('app_retry', id), 'small'));
    } else if (task.state === 'failed') {
      add('danger', 'alert', task.last_error || '这次运行出错了。', unavailable ? undefined : pillButton('重试', 'retry', () => run('app_retry', id), 'small'));
    } else if (task.last_error) {
      add('danger', 'alert', task.last_error);
    }
    if (unavailable && !task.last_error && task.unavailable_reason) {
      add('warn', 'alert', task.unavailable_reason);
    }
    if (task.stalled_warning) add('warn', 'alert', '好一阵没有新动静了，可能卡住。');
    if (task.possible_conflicts.length > 0 && siblings.length === 0) {
      const files = task.possible_conflicts.slice(0, 3).join('、') + (task.possible_conflicts.length > 3 ? ` 等 ${task.possible_conflicts.length} 个` : '');
      add('warn', 'alert', `与同目录其他子代理可能改到同一文件：${files}`);
    }
    return items;
  });
  alertsEl.hidden = alertsEl.childElementCount === 0;
}
