// 图形化「接入与子代理」向导：只在独立面板页面（DIRECT && !sidecarToken）直连 /api/setup/*；
// 侧栏与 MCP Apps iframe 中一律经 app_open_setup_window 唤起独立窗口，绝不在受限容器发写请求。

import { appIcon, brandIcon, el, icon } from '../common.js';
import { DIRECT, S, sidecarToken } from './state.js';
import { call, poll } from './api.js';
import { closeModelPop } from './header.js';
import { closeMenu } from './list.js';
import { copyText, dialogEl, toast } from './dom.js';

export type SetupHostStatus =
  | 'not_detected'
  | 'not_connected'
  | 'connected'
  | 'stale'
  | 'connected_manual'
  | 'conflict_manual'
  | 'unreadable';

export interface SetupHostReport {
  id: 'claude' | 'codex' | 'antigravity';
  name: string;
  setupLabel: string;
  detected: boolean;
  cliAvailable: boolean;
  canAutoConnect: boolean;
  mcpConfigured: boolean;
  status: SetupHostStatus;
  statusDetail?: string;
  method: string;
  configPath: string;
  connectHint: { kind: 'command' | 'snippet'; text: string };
}

export interface SetupHarnessReport {
  id: 'claude' | 'codex' | 'agy';
  name: string;
  enabled: boolean;
  explicitConfig: boolean;
  detected: { found: true; exe: string } | { found: false; error: string };
}

export interface SetupCompanionReport {
  id: 'agy-panel';
  name: string;
  host: string;
  hostDetected: boolean;
  installed: boolean;
  dir: string;
}

export interface SetupReport {
  hosts: SetupHostReport[];
  harnesses: SetupHarnessReport[];
  companions: SetupCompanionReport[];
  wizard: { completed: boolean; completedAt: string | null; manualHosts: boolean };
  fingerprint: string;
}

export interface SetupTouch {
  target: string;
  label: string;
  op: 'connect' | 'update' | 'remove' | 'install' | 'uninstall' | 'update-config';
  path: string;
  willBackup: boolean;
  method: string;
}

export interface SetupPlan {
  touches: SetupTouch[];
  blockers: string[];
  warnings: string[];
  fingerprint: string;
}

export interface SetupHostApplyResult {
  host: string;
  label: string;
  op: string;
  ok: boolean;
  via?: string;
  configPath: string;
  backupPath?: string;
  error?: string;
}

export interface SetupApplyResult {
  hostResults: SetupHostApplyResult[];
  restartRequired: Array<{ host: string; label: string }>;
  backupsDir: string;
  warnings: string[];
  report: SetupReport;
}

function setupClearUrlParam(): void {
  const params = new URLSearchParams(location.search);
  if (!params.has('setup')) return;
  params.delete('setup');
  const qs = params.toString();
  window.history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
}

async function setupFetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; ok: boolean; data: T & { error?: string } }> {
  if (!DIRECT || sidecarToken) throw new Error('请在独立窗口中打开接入向导。');
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new Error('连不上「让我看看」。请双击打开 lmss.exe 启动，页面会自动连上。');
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  return { status: res.status, ok: res.ok, data };
}

function wizardTouchOpLabel(op: SetupTouch['op']): string {
  switch (op) {
    case 'connect':
      return '将接入';
    case 'update':
      return '将更新路径';
    case 'remove':
      return '将移除接入';
    case 'install':
      return '将安装';
    case 'uninstall':
      return '将卸载';
    case 'update-config':
      return '将更新配置';
    default:
      return '将修改';
  }
}

function wizardHostReason(h: SetupHostReport): string {
  if (h.statusDetail) return h.statusDetail;
  if (h.status === 'not_detected') return '本机未检测到该软件';
  if (h.status === 'unreadable') return '配置文件格式异常，为保护原文件不自动修改';
  if (h.status === 'conflict_manual') return '检测到同名手动配置，为避免覆盖不自动修改';
  if (!h.cliAvailable) return '本机未检测到官方 CLI，无法自动写入';
  return '当前不支持自动修改，请按下方方式手动接入';
}

function wizardMatchTouch(plan: SetupPlan | null, id: string, prefix: string): SetupTouch | undefined {
  if (!plan) return undefined;
  return plan.touches.find((t) => t.target === id || t.target === `${prefix}:${id}`);
}

function wizardHintBlock(host: SetupHostReport, showTitle: boolean): HTMLElement {
  const box = el('div', 'wizard-hint-box');
  const head = el('div', 'wizard-hint-head');
  const left = el('div', 'wizard-hint-title');
  if (showTitle) left.append(brandIcon(host.id), el('span', '', host.setupLabel || host.name));
  left.append(el('span', 'wizard-hint-kind', host.connectHint.kind === 'command' ? '终端命令' : '配置片段'));
  const copyBtn = el('button', 'btn small quiet');
  copyBtn.type = 'button';
  copyBtn.append(icon('copy'), el('span', '', '复制'));
  copyBtn.onclick = () => {
    void copyText(host.connectHint.text).then((ok) => {
      if (ok) toast(`已复制 ${host.name} 接入内容`);
      else toast('复制失败，请手动选中复制', 'error');
    });
  };
  head.append(left, copyBtn);
  const pre = el('pre', 'code-block wizard-code');
  pre.append(el('code', '', host.connectHint.text));
  box.append(head, pre);
  return box;
}

function wizardLocalBlockers(
  report: SetupReport,
  selectedHosts: Record<string, boolean>,
  selectedHarnesses: Set<string>,
  manualHosts: boolean,
): string[] {
  const out: string[] = [];
  if (selectedHarnesses.size === 0) out.push('请至少勾选 1 个干活帮手');
  const hasManualConnected = report.hosts.some((h) => h.status === 'connected_manual');
  const hasSelectedHost = report.hosts.some((h) => h.canAutoConnect && selectedHosts[h.id]);
  if (!manualHosts && !hasManualConnected && !hasSelectedHost) {
    out.push('请至少勾选 1 个聊天软件，或勾选“我手动配置”');
  }
  return out;
}

function wizardOpenModal(): void {
  S.wizardOpen = true;
  let closed = false;
  let report: SetupReport | null = null;
  let currentPlan: SetupPlan | null = null;
  let currentFingerprint = '';
  let selectedHosts: Record<string, boolean> = {};
  let selectedCompanions: Record<string, boolean> = {};
  let selectedHarnesses = new Set<string>();
  let manualHosts = false;
  let companionTouched = false;
  let loading = true;
  let refreshing = false;
  let planning = false;
  let applying = false;
  let loadError = '';
  let actionError = '';
  let applyResult: SetupApplyResult | null = null;
  let planSeq = 0;
  const expandedHints = new Set<string>();

  const card = el('div', 'dialog wizard');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', '接入与子代理');
  dialogEl.replaceChildren(card);
  dialogEl.hidden = false;

  const isAlive = (): boolean => !closed && !dialogEl.hidden && dialogEl.contains(card);

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || !isAlive()) return;
    if (applying) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    closeWizard();
  };
  document.addEventListener('keydown', onKeyDown, true);

  const closeWizard = (): void => {
    if (closed) return;
    closed = true;
    S.wizardOpen = false;
    document.removeEventListener('keydown', onKeyDown, true);
    setupClearUrlParam();
    dialogEl.onclick = null;
    dialogEl.hidden = true;
    dialogEl.replaceChildren();
  };

  dialogEl.onclick = (e) => {
    if (e.target === dialogEl && !applying) closeWizard();
  };

  const buildHostsPayload = (): Record<string, boolean> => {
    if (!report || manualHosts) return {};
    const out: Record<string, boolean> = {};
    for (const h of report.hosts) {
      if (h.canAutoConnect) out[h.id] = Boolean(selectedHosts[h.id]);
    }
    return out;
  };

  const buildCompanionsPayload = (): Record<string, boolean> => {
    if (!report) return {};
    const out: Record<string, boolean> = {};
    for (const c of report.companions) {
      if (c.hostDetected || c.installed) out[c.id] = Boolean(selectedCompanions[c.id]);
    }
    return out;
  };

  const initChoicesFromReport = (r: SetupReport, preserve: boolean): void => {
    if (!preserve) {
      manualHosts = Boolean(r.wizard.manualHosts);
      const anyConnected = r.hosts.some((h) => h.status === 'connected' || h.status === 'stale' || h.status === 'connected_manual');
      selectedHosts = {};
      for (const h of r.hosts) {
        if (h.status === 'connected' || h.status === 'stale' || h.status === 'connected_manual') {
          selectedHosts[h.id] = true;
        } else if (!r.wizard.completed && !anyConnected && h.detected && h.canAutoConnect) {
          selectedHosts[h.id] = true;
        } else {
          selectedHosts[h.id] = false;
        }
      }
      selectedCompanions = {};
      for (const c of r.companions) {
        if (c.installed) selectedCompanions[c.id] = true;
        else if (!r.wizard.completed && c.hostDetected && selectedHosts[c.host]) selectedCompanions[c.id] = true;
        else selectedCompanions[c.id] = false;
      }
      selectedHarnesses = new Set<string>();
      const hasExplicit = r.wizard.completed || r.harnesses.some((h) => h.explicitConfig);
      for (const h of r.harnesses) {
        if (hasExplicit ? h.enabled : h.detected.found) selectedHarnesses.add(h.id);
      }
      return;
    }

    const nextHosts: Record<string, boolean> = {};
    for (const h of r.hosts) {
      if (h.status === 'connected_manual') nextHosts[h.id] = true;
      else if (h.canAutoConnect) nextHosts[h.id] = Boolean(selectedHosts[h.id]);
      else nextHosts[h.id] = false;
    }
    selectedHosts = nextHosts;

    const nextCompanions: Record<string, boolean> = {};
    for (const c of r.companions) {
      nextCompanions[c.id] = c.hostDetected || c.installed ? Boolean(selectedCompanions[c.id]) : false;
    }
    selectedCompanions = nextCompanions;

    const nextHarnesses = new Set<string>();
    for (const h of r.harnesses) {
      if (selectedHarnesses.has(h.id) && (h.detected.found || h.enabled)) nextHarnesses.add(h.id);
    }
    selectedHarnesses = nextHarnesses;
  };

  const requestPlan = async (): Promise<void> => {
    if (!report || !isAlive()) return;
    const seq = ++planSeq;
    planning = true;
    actionError = '';
    paintWizard();
    try {
      const res = await setupFetchJson<SetupPlan>('/api/setup/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          harnesses: [...selectedHarnesses],
          hosts: buildHostsPayload(),
          companions: buildCompanionsPayload(),
          manualHosts,
        }),
      });
      if (!isAlive() || seq !== planSeq) return;
      if (!res.ok) {
        actionError = res.data.error || `校验配置失败（${res.status}）`;
        currentPlan = null;
      } else {
        currentPlan = res.data;
        if (res.data.fingerprint) currentFingerprint = res.data.fingerprint;
      }
    } catch (err) {
      if (!isAlive() || seq !== planSeq) return;
      actionError = (err as Error).message;
      currentPlan = null;
    } finally {
      if (isAlive() && seq === planSeq) {
        planning = false;
        paintWizard();
      }
    }
  };

  const loadState = async (refresh: boolean, preserve: boolean): Promise<void> => {
    if (refresh) refreshing = true;
    else loading = true;
    loadError = '';
    actionError = '';
    paintWizard();
    try {
      const res = await setupFetchJson<SetupReport>(refresh ? '/api/setup/state?refresh=1' : '/api/setup/state');
      if (!isAlive()) return;
      if (!res.ok) throw new Error(res.data.error || `读取本机配置失败（${res.status}）`);
      report = res.data;
      currentFingerprint = res.data.fingerprint;
      initChoicesFromReport(res.data, preserve);
      loading = false;
      refreshing = false;
      paintWizard();
      await requestPlan();
    } catch (err) {
      if (!isAlive()) return;
      loading = false;
      refreshing = false;
      if (preserve) {
        actionError = (err as Error).message;
        toast(actionError, 'error');
      } else {
        loadError = (err as Error).message;
      }
      paintWizard();
    }
  };

  const submitApply = async (): Promise<void> => {
    if (!report || applying || planning) return;
    applying = true;
    actionError = '';
    paintWizard();
    try {
      const res = await setupFetchJson<SetupApplyResult>('/api/setup/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          choices: {
            harnesses: [...selectedHarnesses],
            hosts: buildHostsPayload(),
            companions: buildCompanionsPayload(),
            manualHosts,
            markCompleted: true,
          },
          fingerprint: currentFingerprint || report.fingerprint,
        }),
      });
      if (!isAlive()) return;
      if (res.status === 409) {
        applying = false;
        toast('检测到本机配置刚发生变动，已重新读取最新状态，请确认后再点一次完成设置', 'error');
        await loadState(false, true);
        return;
      }
      if (!res.ok) {
        applying = false;
        actionError = res.data.error || `应用设置失败（${res.status}）`;
        paintWizard();
        return;
      }
      applying = false;
      setupClearUrlParam();
      const hasFailure = (res.data.hostResults ?? []).some((item) => !item.ok);
      const needRestart = (res.data.restartRequired?.length ?? 0) > 0;
      if (!hasFailure && !needRestart) {
        closeWizard();
        void poll();
        toast('设置已完成');
        return;
      }
      applyResult = res.data;
      paintWizard();
    } catch (err) {
      if (!isAlive()) return;
      applying = false;
      actionError = (err as Error).message;
      paintWizard();
    }
  };

  const renderResultView = (result: SetupApplyResult): Node[] => {
    const hasFailure = (result.hostResults ?? []).some((r) => !r.ok);
    const head = el('div', 'wizard-head');
    const titleRow = el('div', 'wizard-title-row');
    titleRow.append(appIcon('wizard-app-icon'), el('div', 'wizard-title', hasFailure ? '设置已部分完成' : '设置已完成'));
    head.append(titleRow, el('div', 'wizard-sub', hasFailure ? '以下为各项配置的执行结果，失败项可稍后重试或按手动方式接入' : '各项配置已写入完成'));

    const body = el('div', 'wizard-body');
    if (result.restartRequired && result.restartRequired.length > 0) {
      const names = result.restartRequired.map((r) => r.label).join('、');
      const note = el('div', 'wizard-restart-note');
      note.append(icon('alert'), el('span', '', `检测到 ${names} 正在运行，重开一次它就能看到「让我看看」了`));
      body.append(note);
    }

    if (result.hostResults && result.hostResults.length > 0) {
      const list = el('div', 'wizard-result-list');
      for (const item of result.hostResults) {
        const row = el('div', item.ok ? 'wizard-result-row ok' : 'wizard-result-row fail');
        const mark = el('span', 'wizard-result-mark');
        mark.append(icon(item.ok ? 'check' : 'x'));
        const info = el('div', 'wizard-result-info');
        const top = el('div', 'wizard-result-top');
        const opText = item.ok ? (item.op === 'remove' ? '已移除接入' : item.op === 'update' ? '已更新路径' : '已接入') : '未完成';
        top.append(el('span', 'wizard-result-name', item.label), el('span', item.ok ? 'wizard-badge ok' : 'wizard-badge danger', opText));
        info.append(top);
        if (item.error) info.append(el('div', 'wizard-result-err', item.error));
        if (item.configPath) info.append(el('div', 'wizard-row-path', item.configPath));
        if (item.backupPath) info.append(el('div', 'wizard-row-path', `已备份原文件：${item.backupPath}`));
        row.append(mark, info);
        list.append(row);
      }
      body.append(list);
    }

    if (result.warnings && result.warnings.length > 0) {
      const warnBox = el('div', 'wizard-warnings');
      for (const w of result.warnings) warnBox.append(el('div', 'wizard-warning-item', w));
      body.append(warnBox);
    }

    const anyBackup = (result.hostResults ?? []).some((r) => Boolean(r.backupPath));
    if (result.backupsDir && anyBackup) {
      body.append(el('div', 'wizard-backup-note', `原配置文件备份目录：${result.backupsDir}`));
    }

    const foot = el('div', 'wizard-foot');
    const actions = el('div', 'wizard-foot-actions');
    const startBtn = el('button', 'btn primary', '开始使用');
    startBtn.type = 'button';
    startBtn.onclick = () => {
      closeWizard();
      void poll();
    };
    actions.append(startBtn);
    foot.append(el('div', 'wizard-foot-msg'), actions);
    return [head, body, foot];
  };

  const paintWizard = (): void => {
    if (!isAlive()) return;
    const prevBody = card.querySelector('.wizard-body') as HTMLElement | null;
    const keepScroll = prevBody ? prevBody.scrollTop : 0;

    if (applyResult) {
      card.replaceChildren(...renderResultView(applyResult));
      return;
    }

    const head = el('div', 'wizard-head');
    const titleRow = el('div', 'wizard-title-row');
    titleRow.append(appIcon('wizard-app-icon'), el('div', 'wizard-title', '接入与子代理'));
    head.append(titleRow, el('div', 'wizard-sub', '选好你在哪儿跟 AI 聊天、派谁去干活，点完成即可开用'));

    const body = el('div', 'wizard-body');

    if (loading) {
      const loadingBox = el('div', 'wizard-state-box');
      loadingBox.append(el('div', 'shimmer', '正在检测本机 AI 软件与接入状态…'));
      body.append(loadingBox);
      const foot = el('div', 'wizard-foot');
      const actions = el('div', 'wizard-foot-actions');
      const cancelBtn = el('button', 'btn quiet', '取消');
      cancelBtn.type = 'button';
      cancelBtn.onclick = closeWizard;
      actions.append(cancelBtn);
      foot.append(el('div', 'wizard-foot-msg'), actions);
      card.replaceChildren(head, body, foot);
      return;
    }

    if (loadError || !report) {
      const errBox = el('div', 'wizard-state-box');
      errBox.append(el('div', 'wizard-err-text', loadError || '未能读取配置状态'));
      body.append(errBox);
      const foot = el('div', 'wizard-foot');
      const actions = el('div', 'wizard-foot-actions');
      const closeBtn = el('button', 'btn', '关闭');
      closeBtn.type = 'button';
      closeBtn.onclick = closeWizard;
      const retryBtn = el('button', 'btn primary', '重试');
      retryBtn.type = 'button';
      retryBtn.onclick = () => void loadState(false, false);
      actions.append(closeBtn, retryBtn);
      foot.append(el('div', 'wizard-foot-msg'), actions);
      card.replaceChildren(head, body, foot);
      return;
    }

    const r = report;

    // ── 第一组：聊天软件（主控） ──
    const g1 = el('section', 'wizard-group');
    const g1Head = el('div', 'wizard-group-head');
    const g1Titles = el('div', 'wizard-group-titles');
    g1Titles.append(el('div', 'wizard-group-title', '1. 你平时在哪儿跟 AI 聊天？'), el('div', 'wizard-group-sub', '在那里直接用大白话给 lmss 下指令'));
    g1Head.append(g1Titles);
    g1.append(g1Head);

    const hostsList = el('div', 'wizard-list');
    for (const h of r.hosts) {
      const isManualConnected = h.status === 'connected_manual';
      const locked = !h.canAutoConnect || manualHosts || applying;
      const checked = isManualConnected ? true : Boolean(selectedHosts[h.id]);
      const row = el('div', !h.canAutoConnect && !isManualConnected ? 'wizard-row disabled' : manualHosts && !isManualConnected ? 'wizard-row muted-row' : 'wizard-row');

      const main = el('label', 'wizard-row-main');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = checked;
      cb.disabled = isManualConnected || locked;
      cb.onchange = () => {
        selectedHosts[h.id] = cb.checked;
        if (h.id === 'antigravity' && cb.checked && !companionTouched && !r.wizard.completed) {
          for (const c of r.companions) {
            if (c.host === 'antigravity' && c.hostDetected) selectedCompanions[c.id] = true;
          }
        }
        paintWizard();
        void requestPlan();
      };

      const nameWrap = el('span', 'wizard-row-name');
      nameWrap.append(brandIcon(h.id), el('span', '', h.setupLabel || h.name));

      const badges = el('span', 'wizard-row-badges');
      if (isManualConnected) badges.append(el('span', 'wizard-badge ok', '已手动接入'));
      else if (h.status === 'connected') badges.append(el('span', 'wizard-badge ok', '已接入'));
      else if (h.status === 'stale') badges.append(el('span', 'wizard-badge warn', '路径需更新'));
      else if (h.status === 'unreadable') badges.append(el('span', 'wizard-badge danger', '配置格式异常'));
      else if (h.status === 'conflict_manual') badges.append(el('span', 'wizard-badge warn', '手动配置冲突'));

      main.append(cb, nameWrap, badges);
      row.append(main);

      const meta = el('div', 'wizard-row-meta');
      const touch = !manualHosts ? wizardMatchTouch(currentPlan, h.id, 'host') : undefined;
      if (isManualConnected) {
        meta.append(el('div', 'wizard-row-path', `保留你手写的配置，lmss 不会改动 · ${h.configPath}`));
      } else if (!h.canAutoConnect) {
        meta.append(el('div', 'wizard-row-reason', wizardHostReason(h)));
        if (h.configPath) meta.append(el('div', 'wizard-row-path', h.configPath));
        const open = expandedHints.has(h.id);
        const toggle = el('button', open ? 'wizard-hint-toggle open' : 'wizard-hint-toggle');
        toggle.type = 'button';
        toggle.append(icon('chevron', 'turn-chev'), el('span', '', '查看手动接入方式'));
        toggle.onclick = () => {
          if (expandedHints.has(h.id)) expandedHints.delete(h.id);
          else expandedHints.add(h.id);
          paintWizard();
        };
        meta.append(toggle);
        if (open) meta.append(wizardHintBlock(h, false));
      } else if (touch) {
        const backupNote = touch.willBackup ? '（自动备份原文件）' : '';
        const actionCls = touch.op === 'remove' ? 'wizard-row-path warn' : 'wizard-row-path accent';
        meta.append(el('div', actionCls, `${wizardTouchOpLabel(touch.op)} · ${touch.path || h.configPath}${backupNote}`));
      } else if (h.status === 'connected') {
        meta.append(el('div', 'wizard-row-path', `已接入 · ${h.configPath}`));
      } else if (h.status === 'stale') {
        meta.append(el('div', 'wizard-row-path warn', `旧路径配置 · ${h.configPath}`));
      } else {
        meta.append(el('div', 'wizard-row-path', h.configPath));
      }
      row.append(meta);
      hostsList.append(row);

      // Antigravity 缩进子项（侧栏面板插件）
      for (const comp of r.companions) {
        if (comp.host !== h.id) continue;
        const compDisabled = (!comp.hostDetected && !comp.installed) || applying;
        const compRow = el('div', compDisabled ? 'wizard-row indent disabled' : 'wizard-row indent');
        const compMain = el('label', 'wizard-row-main');
        const compCb = el('input');
        compCb.type = 'checkbox';
        compCb.checked = Boolean(selectedCompanions[comp.id]);
        compCb.disabled = compDisabled;
        compCb.onchange = () => {
          companionTouched = true;
          selectedCompanions[comp.id] = compCb.checked;
          paintWizard();
          void requestPlan();
        };
        const compName = el('span', 'wizard-row-name');
        compName.append(el('span', '', '在侧栏显示「让我看看」面板'));
        const compBadges = el('span', 'wizard-row-badges');
        if (comp.installed) compBadges.append(el('span', 'wizard-badge ok', '已安装'));
        compMain.append(compCb, compName, compBadges);
        compRow.append(compMain);

        const compMeta = el('div', 'wizard-row-meta');
        const compTouch = wizardMatchTouch(currentPlan, comp.id, 'companion');
        if (!comp.hostDetected && !comp.installed) {
          compMeta.append(el('div', 'wizard-row-reason', '未检测到 Antigravity 插件目录'));
        } else if (compTouch) {
          const cls = compTouch.op === 'uninstall' ? 'wizard-row-path warn' : 'wizard-row-path accent';
          compMeta.append(el('div', cls, `${wizardTouchOpLabel(compTouch.op)} · ${compTouch.path || comp.dir}`));
        } else if (comp.installed) {
          compMeta.append(el('div', 'wizard-row-path', `已安装 · ${comp.dir}`));
        } else {
          compMeta.append(el('div', 'wizard-row-path', comp.dir));
        }
        compRow.append(compMeta);
        hostsList.append(compRow);
      }
    }
    g1.append(hostsList);

    const manualRow = el('label', 'wizard-manual-toggle');
    const manualCb = el('input');
    manualCb.type = 'checkbox';
    manualCb.checked = manualHosts;
    manualCb.disabled = applying;
    manualCb.onchange = () => {
      manualHosts = manualCb.checked;
      paintWizard();
      void requestPlan();
    };
    manualRow.append(manualCb, el('span', '', '我自己手动配置聊天软件（不自动修改上述配置文件）'));
    g1.append(manualRow);

    if (manualHosts) {
      const manualList = el('div', 'wizard-manual-list');
      for (const h of r.hosts) manualList.append(wizardHintBlock(h, true));
      g1.append(manualList);
    }

    body.append(g1);

    // ── 第二组：干活帮手（子代理） ──
    const g2 = el('section', 'wizard-group');
    const g2Head = el('div', 'wizard-group-head');
    const g2Titles = el('div', 'wizard-group-titles');
    g2Titles.append(el('div', 'wizard-group-title', '2. 派谁去干活？'), el('div', 'wizard-group-sub', '勾上你想派去执行任务的子代理'));
    const refreshBtn = el('button', 'btn small quiet');
    refreshBtn.type = 'button';
    refreshBtn.disabled = refreshing || applying;
    refreshBtn.append(icon('retry'), el('span', '', refreshing ? '检测中…' : '重新检测'));
    refreshBtn.onclick = () => void loadState(true, true);
    g2Head.append(g2Titles, refreshBtn);
    g2.append(g2Head);

    const harnessList = el('div', 'wizard-list');
    for (const h of r.harnesses) {
      const found = h.detected.found;
      const checked = selectedHarnesses.has(h.id);
      const canToggle = !applying && (found || checked);
      const row = el('div', !found && !checked ? 'wizard-row disabled' : 'wizard-row');
      const main = el('label', 'wizard-row-main');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = checked;
      cb.disabled = !canToggle;
      cb.onchange = () => {
        if (cb.checked) selectedHarnesses.add(h.id);
        else selectedHarnesses.delete(h.id);
        paintWizard();
        void requestPlan();
      };
      const nameWrap = el('span', 'wizard-row-name');
      nameWrap.append(brandIcon(h.id), el('span', '', h.name));
      const badges = el('span', 'wizard-row-badges');
      if (found) badges.append(el('span', 'wizard-badge ok', '已就绪'));
      else badges.append(el('span', 'wizard-badge muted', '未检测到'));
      main.append(cb, nameWrap, badges);
      row.append(main);

      const meta = el('div', 'wizard-row-meta');
      if (h.detected.found) {
        const pathEl = el('div', 'wizard-row-path', h.detected.exe);
        pathEl.title = h.detected.exe;
        meta.append(pathEl);
      } else {
        const reason = el('div', 'wizard-row-reason', '本机未检测到 CLI（安装后点右上角“重新检测”即可亮起）');
        if (h.detected.error) reason.title = h.detected.error;
        meta.append(reason);
      }
      row.append(meta);
      harnessList.append(row);
    }
    g2.append(harnessList);
    body.append(g2);

    if (currentPlan && currentPlan.warnings.length > 0) {
      const warnBox = el('div', 'wizard-warnings');
      for (const w of currentPlan.warnings) warnBox.append(el('div', 'wizard-warning-item', w));
      body.append(warnBox);
    }

    // ── 底部操作栏与实时校验 ──
    const localBlockers = wizardLocalBlockers(r, selectedHosts, selectedHarnesses, manualHosts);
    const blockers = currentPlan ? currentPlan.blockers : localBlockers;
    const touches = currentPlan ? currentPlan.touches : [];

    const foot = el('div', 'wizard-foot');
    const footMsg = el('div', 'wizard-foot-msg');
    if (blockers.length > 0) {
      footMsg.className = 'wizard-foot-msg blocker';
      footMsg.append(icon('alert'), el('span', '', blockers[0]!));
    } else if (actionError) {
      footMsg.className = 'wizard-foot-msg error';
      footMsg.append(icon('alert'), el('span', '', actionError));
    }

    const actions = el('div', 'wizard-foot-actions');
    const secondary = el('button', r.wizard.completed ? 'btn' : 'btn quiet', r.wizard.completed ? '取消' : '稍后再说');
    secondary.type = 'button';
    secondary.disabled = applying;
    secondary.onclick = closeWizard;

    const submitLabel = applying
      ? '正在应用…'
      : touches.length > 0
        ? `完成设置（将修改 ${touches.length} 处配置）`
        : '完成设置';
    const primary = el('button', 'btn primary', submitLabel);
    primary.type = 'button';
    primary.disabled = blockers.length > 0 || planning || applying || refreshing;
    primary.onclick = () => void submitApply();

    actions.append(secondary, primary);
    foot.append(footMsg, actions);

    card.replaceChildren(head, body, foot);
    body.scrollTop = keepScroll;
  };

  void loadState(false, false);
}

export function requestOpenSetupWizard(): void {
  closeMenu();
  closeModelPop();
  if (!DIRECT || sidecarToken) {
    void call<{ result?: string }>('app_open_setup_window', {})
      .then(() => toast('已在「让我看看」独立窗口打开接入向导，如未置顶请看任务栏黄脸图标'))
      .catch((e: Error) => toast(e.message, 'error'));
    return;
  }
  if (S.wizardOpen && !dialogEl.hidden) return;
  wizardOpenModal();
}
