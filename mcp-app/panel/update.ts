// 自动更新交互层：右列发现新版一键更新横条、热升级过渡遮罩与无感重连、升级后「更新了什么」弹窗。
// 拼成单文件后位于 panel/timeline 之后，直接复用同作用域内的 richText（纯 DOM 极简 Markdown 渲染）。

import { appIcon, el, icon } from '../common.js';
import { ACTIVE, POLL_UPGRADE_MS, S, type UpdateSnapshot } from './state.js';
import { call, callUnqueued, poll } from './api.js';
import { copyText, dialogEl, toast } from './dom.js';
import { closeModelPop } from './header.js';
import { closeMenu } from './list.js';
import { render } from './render.js';

declare function richText(text: string): HTMLElement;

interface StartUpdateResult {
  status: 'confirm_active_tasks' | 'restarting';
  active_tasks?: number;
  target_version?: string;
}

function formatUpdateDate(iso: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function blockUpgradeEsc(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || !S.upgradingTo) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}

export function updateBannerKey(): unknown {
  const u = S.update;
  if (!u) return null;
  if (!u.available && u.phase !== 'downloading' && u.phase !== 'restarting') return null;
  return [
    u.phase,
    u.progress_percent,
    u.error,
    u.install_supported,
    u.install_disabled_reason,
    u.available?.version ?? '',
    u.available?.tag_name ?? '',
    S.upgradingTo,
    S.acting,
  ];
}

export function renderUpdateBanner(): HTMLElement | null {
  const u = S.update;
  if (!u) return null;
  const downloading = u.phase === 'downloading';
  const restarting = u.phase === 'restarting';
  const avail = u.available;
  if (!avail && !downloading && !restarting) return null;

  const box = el('div', downloading || restarting ? 'update-banner busy' : 'update-banner');
  const row = el('div', 'update-banner-row');

  if (downloading || restarting) {
    const ver = avail?.version || S.upgradingTo || '';
    const pct =
      typeof u.progress_percent === 'number' && Number.isFinite(u.progress_percent)
        ? Math.max(0, Math.min(100, Math.round(u.progress_percent)))
        : null;
    const label = restarting
      ? `正在重启升级${ver ? ` v${ver}` : ''}…`
      : `正在下载${ver ? ` v${ver}` : ''}${pct !== null ? ` (${pct}%)` : ''}…`;
    const info = el('div', 'update-banner-info');
    info.append(el('span', 'spinner'), el('span', 'ellipsis', label));
    const btn = el('button', 'btn small', restarting ? '重启中…' : '下载中…');
    btn.type = 'button';
    btn.disabled = true;
    row.append(info, btn);
    box.append(row);

    const bar = el('div', 'update-progress');
    const fill = el('div', pct === null ? 'update-progress-fill indeterminate' : 'update-progress-fill');
    if (pct !== null) fill.style.width = `${pct}%`;
    bar.append(fill);
    box.append(bar);
    return box;
  }

  if (!avail) return null;

  const infoBtn = el('button', 'update-banner-info clickable');
  infoBtn.type = 'button';
  infoBtn.title = `查看 v${avail.version} 更新内容`;
  infoBtn.append(icon('bolt'), el('span', 'ellipsis', `发现新版 v${avail.version}`));
  infoBtn.onclick = () => openUpdateNotesDialog(u);

  if (u.install_supported) {
    const btn = el('button', 'btn primary small', '一键更新');
    btn.type = 'button';
    btn.disabled = S.acting || Boolean(S.upgradingTo);
    btn.onclick = () => void triggerOneClickUpdate(false);
    row.append(infoBtn, btn);
  } else {
    const btn = el('button', 'btn small', '查看新版');
    btn.type = 'button';
    btn.onclick = () => openUpdateNotesDialog(u);
    row.append(infoBtn, btn);
  }

  box.append(row);
  if (u.phase === 'error' && u.error) {
    box.append(el('div', 'update-banner-err', u.error));
  }
  return box;
}

function openUpdateNotesDialog(u: UpdateSnapshot): void {
  const avail = u.available;
  if (!avail) return;
  closeMenu();
  closeModelPop();

  const card = el('div', 'dialog whats-new');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', `发现新版本 v${avail.version}`);

  const head = el('div', 'whats-new-head');
  head.append(appIcon('whats-new-icon'));
  const titles = el('div', 'whats-new-titles');
  const dateText = formatUpdateDate(avail.published_at);
  const subParts = [`当前版本 v${u.current_version}`];
  if (dateText) subParts.push(`发布于 ${dateText}`);
  titles.append(
    el('div', 'whats-new-title', `发现新版本 v${avail.version}`),
    el('div', 'whats-new-sub', subParts.join(' · ')),
  );
  head.append(titles);
  card.append(head);

  if (!u.install_supported) {
    const reason = u.install_disabled_reason || '当前安装方式暂不支持自动覆盖升级，请按常规方式手动更新。';
    const note = el('div', 'update-reason-note');
    note.append(icon('alert'), el('span', '', reason));
    card.append(note);
  }

  const body = el('div', 'whats-new-body');
  body.append(richText(avail.notes.trim() || '本次更新包含体验优化与问题修复。'));
  card.append(body);

  const close = (): void => {
    dialogEl.hidden = true;
    dialogEl.replaceChildren();
    dialogEl.onclick = null;
  };

  const actions = el('div', 'dialog-actions');
  if (!u.install_supported && avail.html_url) {
    const copyBtn = el('button', 'btn quiet small', '复制发布页地址');
    copyBtn.type = 'button';
    copyBtn.onclick = () => {
      void copyText(avail.html_url).then((ok) => {
        if (ok) toast('已复制发布页地址');
        else toast('复制失败', 'error');
      });
    };
    actions.append(copyBtn);
  }

  const closeBtn = el('button', 'btn', '关闭');
  closeBtn.type = 'button';
  closeBtn.onclick = close;
  actions.append(closeBtn);

  if (u.install_supported) {
    const upgradeBtn = el('button', 'btn primary', '一键更新');
    upgradeBtn.type = 'button';
    upgradeBtn.onclick = () => {
      close();
      void triggerOneClickUpdate(false);
    };
    actions.append(upgradeBtn);
  }

  card.append(actions);
  dialogEl.replaceChildren(card);
  dialogEl.hidden = false;
  dialogEl.onclick = (e) => {
    if (e.target === dialogEl) close();
  };
  closeBtn.focus();
}

function confirmActiveTasksUpdate(activeCount?: number): void {
  closeMenu();
  closeModelPop();
  const card = el('div', 'dialog');
  card.setAttribute('role', 'alertdialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', '确认现在更新');

  const badge = el('div', 'dialog-icon info');
  badge.append(icon('bolt'));
  const body = el('div', 'dialog-body');
  const countPrefix = activeCount && activeCount > 0 ? `当前有 ${activeCount} 个子代理正在执行本轮任务` : '当前有子代理正在执行本轮任务';
  body.append(
    el('div', 'dialog-title', '确认现在更新？'),
    el('p', '', `${countPrefix}，更新重启会打断当前这一轮（对话记忆会保留，回来后可继续）。确定现在更新吗？`),
  );

  const cancel = el('button', 'btn', '取消');
  cancel.type = 'button';
  const ok = el('button', 'btn primary', '立即更新');
  ok.type = 'button';
  const actions = el('div', 'dialog-actions');
  actions.append(cancel, ok);
  card.append(badge, body, actions);

  const close = (): void => {
    dialogEl.hidden = true;
    dialogEl.replaceChildren();
    dialogEl.onclick = null;
  };

  dialogEl.replaceChildren(card);
  dialogEl.hidden = false;
  dialogEl.onclick = (e) => {
    if (e.target === dialogEl) close();
  };
  cancel.onclick = close;
  ok.onclick = () => {
    close();
    void triggerOneClickUpdate(true);
  };
  cancel.focus();
}

export async function triggerOneClickUpdate(force = false): Promise<void> {
  const u = S.update;
  if (!u?.available || S.upgradingTo || S.updateStarting) return;
  if (u.phase === 'downloading' || u.phase === 'restarting') return;
  if (!u.install_supported) {
    openUpdateNotesDialog(u);
    return;
  }

  if (!force) {
    const activeTasks = S.tasks.filter((t) => !t.archived && ACTIVE.includes(t.state));
    if (activeTasks.length > 0) {
      confirmActiveTasksUpdate(activeTasks.length);
      return;
    }
  }

  const targetVer = u.available.version;
  S.updateStarting = true;
  S.update = { ...u, phase: 'downloading', progress_percent: null, error: null };
  render();
  window.clearTimeout(S.timer);
  S.timer = window.setTimeout(() => void poll(), POLL_UPGRADE_MS);

  try {
    const res = await callUnqueued<StartUpdateResult>('app_start_update', { force });
    S.updateStarting = false;
    if (res.status === 'confirm_active_tasks') {
      if (S.update && S.update.phase === 'downloading') {
        S.update = { ...S.update, phase: 'idle', progress_percent: null };
        render();
      }
      confirmActiveTasksUpdate(res.active_tasks);
      return;
    }
    if (res.status === 'restarting') {
      enterUpgradingTransition(res.target_version || targetVer);
      return;
    }
  } catch (err) {
    S.updateStarting = false;
    const msg = (err as Error).message || '启动更新失败';
    if (S.update) {
      S.update = { ...S.update, phase: 'error', progress_percent: null, error: msg };
      render();
    }
    toast(msg, 'error');
    void poll();
  } finally {
    S.updateStarting = false;
  }
}

export function enterUpgradingTransition(targetVersion: string): void {
  closeMenu();
  closeModelPop();
  S.wizardOpen = false;
  S.upgradingTo = targetVersion;
  S.upgradeStartedAt = Date.now();
  S.upgradeOldStartedAt = S.daemonStartedAt;
  if (S.update) {
    S.update = { ...S.update, phase: 'restarting', progress_percent: 100, error: null };
  }

  const card = el('div', 'dialog upgrading');
  card.setAttribute('role', 'status');
  card.setAttribute('aria-live', 'polite');
  card.setAttribute('aria-modal', 'true');
  card.append(
    appIcon('upgrading-icon'),
    el('div', 'upgrading-title', `正在升级到 v${targetVersion}…`),
    el('div', 'upgrading-sub', '后台正在自动安装新版本并重启，几秒后自动恢复，一切任务与配置都会保留。'),
  );
  const status = el('div', 'upgrading-status');
  status.append(el('span', 'spinner'), el('span', '', '正在等待新版本启动…'));
  card.append(status);

  document.removeEventListener('keydown', blockUpgradeEsc, true);
  document.addEventListener('keydown', blockUpgradeEsc, true);
  dialogEl.onclick = null;
  dialogEl.replaceChildren(card);
  dialogEl.hidden = false;

  render();
  window.clearTimeout(S.timer);
  S.timer = window.setTimeout(() => void poll(), POLL_UPGRADE_MS);
}

export function exitUpgradingTransition(timedOut = false): void {
  if (!S.upgradingTo) return;
  S.upgradingTo = '';
  S.upgradeStartedAt = 0;
  document.removeEventListener('keydown', blockUpgradeEsc, true);
  dialogEl.onclick = null;
  dialogEl.hidden = true;
  dialogEl.replaceChildren();
  if (timedOut) {
    toast('自动重启超时，请双击桌面或安装目录的「让我看看」重新打开', 'error');
  }
  render();
}

function openWhatsNewDialog(wn: NonNullable<UpdateSnapshot['whats_new']>): void {
  closeMenu();
  closeModelPop();

  const card = el('div', 'dialog whats-new');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', `已更新到 v${wn.to_version}`);

  const head = el('div', 'whats-new-head');
  head.append(appIcon('whats-new-icon'));
  const titles = el('div', 'whats-new-titles');
  titles.append(
    el('div', 'whats-new-title', `已更新到 v${wn.to_version}`),
    el('div', 'whats-new-sub', `已从 v${wn.from_version} 自动升级完成，所有配置与任务均已保留`),
  );
  head.append(titles);

  const body = el('div', 'whats-new-body');
  body.append(richText(wn.notes.trim() || '本次更新包含体验优化与问题修复。'));

  let dismissed = false;
  const onKeyDown = (e: KeyboardEvent): void => {
    if (dismissed || dialogEl.hidden || !dialogEl.contains(card)) {
      document.removeEventListener('keydown', onKeyDown, true);
      return;
    }
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    dismiss();
  };

  const dismiss = (): void => {
    if (dismissed) return;
    dismissed = true;
    document.removeEventListener('keydown', onKeyDown, true);
    dialogEl.onclick = null;
    dialogEl.hidden = true;
    dialogEl.replaceChildren();
    void call<UpdateSnapshot>('app_dismiss_whats_new', {})
      .then((u) => {
        S.update = u;
        render();
      })
      .catch(() => undefined);
  };

  const okBtn = el('button', 'btn primary', '知道了');
  okBtn.type = 'button';
  okBtn.onclick = dismiss;
  const actions = el('div', 'dialog-actions');
  actions.append(okBtn);

  card.append(head, body, actions);
  dialogEl.replaceChildren(card);
  dialogEl.hidden = false;
  dialogEl.onclick = (e) => {
    if (e.target === dialogEl) dismiss();
  };
  document.addEventListener('keydown', onKeyDown, true);
  okBtn.focus();
}

export function maybeShowWhatsNew(): void {
  const wn = S.update?.whats_new;
  if (!wn || S.upgradingTo || S.wizardOpen || !dialogEl.hidden) return;
  if (S.whatsNewShownFor === wn.to_version) return;
  S.whatsNewShownFor = wn.to_version;
  openWhatsNewDialog(wn);
}
