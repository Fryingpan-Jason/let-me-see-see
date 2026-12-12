// 总渲染入口：按当前状态分发给各分区；各分区按内容签名决定是否真的重画。

import { appIcon, el, icon } from '../common.js';
import { S } from './state.js';
import { alertsEl, composerEl, emptyEl, headerEl, paint, timelineEl } from './dom.js';
import { renderList } from './list.js';
import { renderAlerts, renderHeader } from './header.js';
import { renderTimeline } from './timeline.js';
import { renderComposer } from './composer.js';

function renderEmpty(): void {
  const key = JSON.stringify([S.daemonError, S.selected, S.ready]);
  paint(emptyEl, key, () => {
    const mark = el('div', 'empty-mark');
    mark.append(S.daemonError ? icon('alert') : appIcon());
    if (S.daemonError) return [mark, el('div', 'empty-title', '暂时连不上'), el('div', 'empty-sub', S.daemonError)];
    if (!S.ready || S.selected) return [el('div', 'shimmer', '读取中…')];
    return [mark, el('div', 'empty-title', '还没有子代理'), el('div', 'empty-sub', '让主控派一个任务，它会出现在这里。')];
  });
}

export function render(): void {
  renderList();
  const d = S.detail && S.detail.task.task_id === S.selected && !S.daemonError ? S.detail : null;
  emptyEl.hidden = d !== null;
  if (!d) renderEmpty();
  headerEl.hidden = timelineEl.hidden = d === null;
  composerEl.hidden = d === null;
  if (!d) {
    alertsEl.hidden = true;
    return;
  }
  renderHeader(d.task);
  renderAlerts(d.task);
  renderTimeline(d);
  renderComposer(d);
}
