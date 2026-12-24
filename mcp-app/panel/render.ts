// 总渲染入口：按当前状态分发给各分区；各分区按内容签名决定是否真的重画。

import { el, icon } from '../common.js';
import { DIRECT, S, sidecarToken } from './state.js';
import { alertsEl, composerEl, emptyEl, headerEl, paint, timelineEl } from './dom.js';
import { renderList } from './list.js';
import { renderAlerts, renderHeader } from './header.js';
import { renderTimeline } from './timeline.js';
import { renderComposer } from './composer.js';
import { renderEmptyGuide } from './guide.js';

function renderEmpty(): void {
  const key = JSON.stringify([
    S.daemonError,
    S.selected,
    S.receivedSnapshot,
    S.onboarding,
    S.guideHelper,
    S.guideExpanded,
    S.tasks.length,
    S.hostName,
    S.directHost,
    Boolean(sidecarToken),
    DIRECT,
  ]);
  paint(emptyEl, key, () => {
    if (S.daemonError) {
      const mark = el('div', 'empty-mark');
      mark.append(icon('alert'));
      return [mark, el('div', 'empty-title', '暂时连不上'), el('div', 'empty-sub', S.daemonError)];
    }
    if (!S.receivedSnapshot || S.selected) {
      const loading = el('div', 'chat-loading');
      loading.setAttribute('role', 'status');
      loading.setAttribute('aria-label', '正在加载对话');
      loading.append(el('i'), el('i'), el('i'), el('i'));
      return [loading];
    }
    return renderEmptyGuide();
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
