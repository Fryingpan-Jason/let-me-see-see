// 设置（原旧状态页的设置抽屉，并入面板）：右列对话树顶部齿轮打开。

import { el } from '../common.js';
import { closeMenu } from './list.js';
import { call } from './api.js';
import { dialogEl, toast } from './dom.js';
import { requestOpenSetupWizard } from './setup-wizard.js';

export interface Settings {
  authWrapperPrompt: string;
  watchdogMinutes: number;
  autoRoundLimit: number;
  idleRecycleMinutes: number;
  autoOpenUiOnSpawn: boolean;
  launchAtLogin: boolean;
}

const SETTING_FIELDS: Array<[keyof Settings, string, 'text' | 'num' | 'bool', number?]> = [
  ['authWrapperPrompt', '派任务时给子代理划的授权范围', 'text'],
  ['watchdogMinutes', '多久没动静就提醒（分钟）', 'num', 1440],
  ['autoRoundLimit', '主控与子代理自动来回几轮后先暂停', 'num', 100],
  ['idleRecycleMinutes', '待命多久后关掉后台进程（分钟）', 'num', 1440],
  ['autoOpenUiOnSpawn', '派任务时若面板没开着，自动在浏览器打开', 'bool'],
  ['launchAtLogin', '开机自动静默启动「让我看看」', 'bool'],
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
