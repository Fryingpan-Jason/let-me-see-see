// 面板视图基础层：面板专用图标、页面骨架节点（只创建，装配与事件绑定在 panel.ts）、按内容签名重画的 paint、轻提示、剪贴板与通用按钮。
// 拼成单文件后排在 state 之后；顶层只做 `el()` 创建节点，不依赖任何后面的模块。

import { ICONS, el, icon } from '../common.js';
import { S, signatures } from './state.js';

Object.assign(ICONS, {
  copy: ['M9 9h10v10H9z', 'M5 15V5h10'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  more: ['M12 5.5h.01', 'M12 12h.01', 'M12 18.5h.01'],
  chevron: ['M9.5 6l6 6-6 6'],
  down: ['M6 9.5l6 6 6-6'],
  send: ['M12 19V5', 'M6 11l6-6 6 6'],
  stop: ['M8 8h8v8H8z'],
  sync: ['M4 12a8 8 0 0 1 13.7-5.6L20 8.5', 'M20 4v4.5h-4.5', 'M20 12a8 8 0 0 1-13.7 5.6L4 15.5', 'M4 20v-4.5h4.5'],
  archive: ['M4 5h16v4H4z', 'M5.5 9v10h13V9', 'M10 13h4'],
  unarchive: ['M4 5h16v4H4z', 'M5.5 9v10h13V9', 'M12 17v-5', 'M9.5 14.5L12 12l2.5 2.5'],
  trash: ['M4.5 7h15', 'M10 7V4.5h4V7', 'M6.5 7l1 12.5h9l1-12.5', 'M10.5 11v5', 'M13.5 11v5'],
  file: ['M7 3.5h7l4 4v13H7z', 'M14 3.5v4h4'],
  folder: ['M3.5 6.5h6l2 2h9v10h-17z'],
  pause: ['M9 6v12', 'M15 6v12'],
  play: ['M8 5.5l11 6.5-11 6.5z'],
  retry: ['M4.5 12a7.5 7.5 0 1 0 2.2-5.3', 'M4.5 4.5v4h4'],
  bolt: ['M13 3L5.5 13.5H12L11 21l7.5-10.5H12z'],
  x: ['M6.5 6.5l11 11', 'M17.5 6.5l-11 11'],
  arrow: ['M5 12h13', 'M13 7l5 5-5 5'],
  gear: ['M12 8.8a3.2 3.2 0 1 0 0 6.4a3.2 3.2 0 1 0 0-6.4z', 'M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M5.6 18.4l1.6-1.6M16.8 7.2l1.6-1.6'],
});

export function toast(text: string, kind: 'ok' | 'error' = 'ok'): void {
  window.clearTimeout(S.toastTimer);
  toastEl.className = `toast ${kind}`;
  toastEl.replaceChildren(icon(kind === 'ok' ? 'check' : 'alert'), el('span', '', text));
  toastEl.hidden = false;
  S.toastTimer = window.setTimeout(() => (toastEl.hidden = true), kind === 'ok' ? 2400 : 6000);
}

export function paint(host: Element, key: string, build: () => Node[]): boolean {
  if (signatures.get(host) === key) return false;
  signatures.set(host, key);
  host.replaceChildren(...build());
  return true;
}

export function pillButton(label: string, ico: string, onClick: () => void, className = ''): HTMLButtonElement {
  const b = el('button', `btn ${className}`.trim());
  b.append(icon(ico), el('span', '', label));
  b.disabled = S.acting;
  b.onclick = onClick;
  return b;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // iframe 里剪贴板权限常被收走，走下面的兜底
  }
  const focused = document.activeElement as HTMLElement | null;
  const ta = el('textarea', 'offscreen');
  ta.value = text;
  ta.setAttribute('readonly', '');
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  focused?.focus?.();
  return ok;
}

export const headerEl = el('header', 'head');
export const alertsEl = el('div', 'alerts');
export const timelineEl = el('div', 'timeline');
export const toastEl = el('div', 'toast');
export const conflictEl = el('div', 'conflict');
export const inputEl = el('textarea', 'input');
export const actionsEl = el('div', 'composer-actions');
export const sendEl = el('button', 'send');
export const boxEl = el('div', 'composer-box');
export const composerEl = el('div', 'composer');
export const emptyEl = el('div', 'empty');
export const mainEl = el('main', 'main');
export const listEl = el('aside', 'list');
export const menuEl = el('div', 'menu');
export const modelPopEl = el('div', 'model-pop');
export const dialogEl = el('div', 'overlay');
