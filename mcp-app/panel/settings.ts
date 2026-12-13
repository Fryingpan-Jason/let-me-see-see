// 设置（原旧状态页的设置抽屉，并入面板）：右列对话树顶部齿轮打开。

import { el } from '../common.js';
import { S, type UpdateSnapshot } from './state.js';
import { closeMenu } from './list.js';
import { call } from './api.js';
import { dialogEl, toast } from './dom.js';
import { render } from './render.js';
import { requestOpenSetupWizard } from './setup-wizard.js';
import { triggerOneClickUpdate } from './update.js';

export interface Settings {
  authWrapperPrompt: string;
  watchdogMinutes: number;
  autoRoundLimit: number;
  idleRecycleMinutes: number;
  autoOpenUiOnSpawn: boolean;
  launchAtLogin: boolean;
  autoCheckUpdates: boolean;
}

const SETTING_FIELDS: Array<[keyof Settings, string, 'text' | 'num' | 'bool', number?]> = [
  ['authWrapperPrompt', '派任务时给子代理划的授权范围', 'text'],
  ['watchdogMinutes', '多久没动静就提醒（分钟）', 'num', 1440],
  ['autoRoundLimit', '主控与子代理自动来回几轮后先暂停', 'num', 100],
  ['idleRecycleMinutes', '待命多久后关掉后台进程（分钟）', 'num', 1440],
  ['autoOpenUiOnSpawn', '派任务时若面板没开着，自动在浏览器打开', 'bool'],
  ['launchAtLogin', '开机自动静默启动「让我看看」', 'bool'],
  ['autoCheckUpdates', '每天自动检查新版本', 'bool'],
];

export async function openSettings(): Promise<void> {
  closeMenu();
  let cfg: Settings;
  try {
    cfg = await call<Settings>('app_config');
  } catch (err) {
    return toast((err as Error).message, 'error');
  }
  const close = (): void => {
    dialogEl.hidden = true;
    dialogEl.replaceChildren();
    dialogEl.onclick = null;
  };
  const card = el('div', 'dialog settings');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', '设置');
  card.append(el('div', 'dialog-title', '设置'));

  const banner = el('div', 'setup-banner');
  const bannerInfo = el('div', 'setup-banner-info');
  bannerInfo.append(
    el('div', 'setup-banner-title', '接入与子代理'),
    el('div', 'setup-banner-sub', '管理在哪儿聊天接入 lmss、启用哪些干活帮手'),
  );
  const setupBtn = el('button', 'btn small', '配置…');
  setupBtn.type = 'button';
  setupBtn.onclick = () => {
    close();
    requestOpenSetupWizard();
  };
  banner.append(bannerInfo, setupBtn);
  card.append(banner);

  const verCard = el('div', 'setup-banner update-settings-card');
  let checkingUpdate = false;
  const paintVerCard = (): void => {
    const u = S.update;
    const curVer = u?.current_version || '0.1.0';
    const avail = u?.available ?? null;
    const canSelfUpdate = Boolean(avail && u?.install_supported);
    const busy = u?.phase === 'downloading' || u?.phase === 'restarting';

    let sub = '点击右侧可手动检查新版本';
    if (checkingUpdate) sub = '正在检查新版本…';
    else if (busy) {
      const pct = typeof u?.progress_percent === 'number' ? ` (${Math.round(u.progress_percent)}%)` : '';
      sub = u?.phase === 'restarting' ? '正在自动安装并重启…' : `正在下载新版本${pct}…`;
    } else if (avail && u?.install_supported) {
      sub = `发现新版本 v${avail.version}，支持一键热更新`;
    } else if (avail && !u?.install_supported) {
      sub = u?.install_disabled_reason ? `发现新版 v${avail.version}（${u.install_disabled_reason}）` : `发现新版本 v${avail.version}`;
    } else if (u?.phase === 'error' && u.error) {
      sub = `检查失败：${u.error}`;
    } else if (u?.last_checked_at) {
      sub = '当前已是最新版本';
    }

    const verInfo = el('div', 'setup-banner-info');
    verInfo.append(el('div', 'setup-banner-title', `当前版本 v${curVer}`), el('div', 'setup-banner-sub', sub));

    let verBtn: HTMLButtonElement;
    if (canSelfUpdate && avail && !busy) {
      verBtn = el('button', 'btn primary small', `一键更新到 v${avail.version}`);
      verBtn.type = 'button';
      verBtn.onclick = () => {
        close();
        void triggerOneClickUpdate(false);
      };
    } else if (busy) {
      verBtn = el('button', 'btn small', '更新中…');
      verBtn.type = 'button';
      verBtn.disabled = true;
    } else {
      verBtn = el('button', 'btn small', checkingUpdate ? '检查中…' : '检查更新');
      verBtn.type = 'button';
      verBtn.disabled = checkingUpdate;
      verBtn.onclick = async () => {
        checkingUpdate = true;
        paintVerCard();
        try {
          const fresh = await call<UpdateSnapshot>('app_check_update', {});
          S.update = fresh;
          render();
          checkingUpdate = false;
          paintVerCard();
          if (fresh.available) {
            toast(
              fresh.install_supported
                ? `发现新版本 v${fresh.available.version}`
                : `发现新版本 v${fresh.available.version}（${fresh.install_disabled_reason || '请手动更新'}）`,
            );
          } else if (fresh.phase === 'error' && fresh.error) {
            toast(fresh.error, 'error');
          } else {
            toast('当前已是最新版本');
          }
        } catch (err) {
          checkingUpdate = false;
          paintVerCard();
          toast((err as Error).message, 'error');
        }
      };
    }

    verCard.replaceChildren(verInfo, verBtn);
  };
  paintVerCard();
  card.append(verCard);
  const inputs = new Map<keyof Settings, HTMLInputElement | HTMLTextAreaElement>();
  for (const [key, label, kind, max] of SETTING_FIELDS) {
    const row = el('label', kind === 'bool' ? 'setting check' : 'setting');
    if (kind === 'text') {
      const ta = el('textarea');
      ta.rows = 5;
      ta.value = String(cfg[key] ?? '');
      inputs.set(key, ta);
      row.append(el('span', 'setting-label', label), ta);
    } else {
      const input = el('input');
      input.type = kind === 'bool' ? 'checkbox' : 'number';
      if (kind === 'bool') input.checked = cfg[key] === true;
      else {
        input.min = '1';
        input.max = String(max);
        input.value = String(cfg[key]);
      }
      inputs.set(key, input);
      if (kind === 'bool') row.append(input, el('span', '', label));
      else row.append(el('span', 'setting-label', label), input);
    }
    card.append(row);
  }
  const msg = el('p', 'setting-error');
  msg.hidden = true;
  const cancel = el('button', 'btn', '取消');
  const save = el('button', 'btn primary', '保存');
  const actions = el('div', 'dialog-actions');
  actions.append(cancel, save);
  card.append(msg, actions);
  dialogEl.replaceChildren(card);
  dialogEl.hidden = false;
  dialogEl.onclick = (e) => e.target === dialogEl && close();
  cancel.onclick = close;
  save.onclick = async () => {
    const patch: Record<string, unknown> = {};
    for (const [key, , kind] of SETTING_FIELDS) {
      const input = inputs.get(key)!;
      patch[key] = kind === 'bool' ? (input as HTMLInputElement).checked : kind === 'num' ? Number(input.value) : input.value;
    }
    save.disabled = true;
    try {
      await call('app_set_config', patch);
      close();
      toast('设置已保存，立即生效');
    } catch (err) {
      msg.textContent = (err as Error).message;
      msg.hidden = false;
      save.disabled = false;
    }
  };
  cancel.focus();
}
