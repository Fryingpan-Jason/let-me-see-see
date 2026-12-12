// 主页左列空状态新人上手引导 & 右列顶部「?」帮助例句弹窗。

import { ICONS, appIcon, brandIcon, el, icon } from '../common.js';
import { DIRECT, S, sidecarToken } from './state.js';
import { copyText, dialogEl, toast } from './dom.js';
import { closeModelPop } from './header.js';
import { closeMenu } from './list.js';
import { render } from './render.js';
import { requestOpenSetupWizard } from './setup-wizard.js';

Object.assign(ICONS, {
  help: [
    'M12 21a9 9 0 1 0 0-18a9 9 0 1 0 0 18z',
    'M9.4 9.2a2.7 2.7 0 0 1 5.1 1.1c0 1.5-2.5 1.9-2.5 3.4',
    'M12 17.2h.01',
  ],
});

function guideHelpers(): Array<{ id: string; label: string }> {
  return S.onboarding?.helpers ?? [];
}

function guideActiveHelper(helpers: Array<{ id: string; label: string }>): { id: string; label: string } | null {
  if (helpers.length === 0) return null;
  return helpers.find((h) => h.id === S.guideHelper) ?? helpers[0] ?? null;
}

function guidePromptText(helperLabel: string): string {
  return `用 lmss 派 ${helperLabel} 帮我看看当前项目的目录结构和核心模块，整理一份简短说明。`;
}

function guideMasterLead(): string {
  if (Boolean(sidecarToken) || S.directHost === 'antigravity') {
    return '在旁边的 Antigravity 对话框里说：';
  }
  if (!DIRECT) {
    const label = S.onboarding?.master?.label || S.hostName || 'AI';
    return `就在旁边的 ${label} 对话框里说：`;
  }
  const masterLabel = S.onboarding?.master?.label;
  if (masterLabel) return `打开 ${masterLabel}，在聊天框里直接说：`;
  return '打开你配好 lmss 的 AI 聊天框，直接说：';
}

function guideCopyExample(text: string): void {
  void copyText(text).then((ok) => {
    if (ok) toast('已复制例句，去聊天框粘贴发送即可');
    else toast('复制失败，请手动选中例句复制', 'error');
  });
}

function guideNeedsSetup(): boolean {
  const ob = S.onboarding;
  if (!ob) return true;
  if (ob.helpers.length === 0) return true;
  if (!ob.wizard_done && !ob.master && ob.hosts_connected.length === 0 && DIRECT && !sidecarToken) return true;
  return false;
}

function guideHelperPills(helpers: Array<{ id: string; label: string }>, activeId: string, onPick: (id: string) => void): HTMLElement {
  const row = el('div', 'guide-helpers');
  for (const h of helpers) {
    const active = h.id === activeId;
    const pill = el('button', active ? 'guide-helper active' : 'guide-helper');
    pill.type = 'button';
    pill.append(brandIcon(h.id), el('span', '', h.label));
    pill.onclick = () => onPick(h.id);
    row.append(pill);
  }
  return row;
}

function guideCardNode(opts: {
  title: string;
  showMark: boolean;
  onPickHelper: (id: string) => void;
  onCollapse?: () => void;
}): HTMLElement {
  const helpers = guideHelpers();
  const active = guideActiveHelper(helpers);
  const promptText = guidePromptText(active?.label ?? '子代理');

  const card = el('div', 'guide-card');
  const head = el('div', 'guide-head');
  const titleWrap = el('div', 'guide-head-main');
  if (opts.showMark) {
    const mark = el('div', 'empty-mark guide-mark');
    mark.append(appIcon());
    titleWrap.append(mark);
  }
  titleWrap.append(el('div', 'guide-title', opts.title));
  head.append(titleWrap);
  if (opts.onCollapse) {
    const collapseBtn = el('button', 'btn small quiet', '收起');
    collapseBtn.type = 'button';
    collapseBtn.onclick = opts.onCollapse;
    head.append(collapseBtn);
  }
  card.append(head);

  card.append(el('div', 'guide-lead', guideMasterLead()));

  if (helpers.length >= 2 && active) {
    card.append(guideHelperPills(helpers, active.id, opts.onPickHelper));
  }

  const box = el('div', 'guide-prompt-box');
  box.append(el('div', 'guide-prompt-text', promptText));
  const copyBtn = el('button', 'btn primary');
  copyBtn.type = 'button';
  copyBtn.append(icon('copy'), el('span', '', '一键复制例句'));
  copyBtn.onclick = () => guideCopyExample(promptText);
  const actions = el('div', 'guide-actions');
  actions.append(copyBtn);
  box.append(actions);
  card.append(box);

  return card;
}

function guideSetupWelcomeNode(): HTMLElement {
  const card = el('div', 'guide-card guide-welcome');
  const mark = el('div', 'empty-mark');
  mark.append(appIcon());
  const btn = el('button', 'btn primary', '打开「接入与子代理」完成设置');
  btn.type = 'button';
  btn.onclick = () => requestOpenSetupWizard();
  card.append(
    mark,
    el('div', 'empty-title', '欢迎使用「让我看看」'),
    el('div', 'empty-sub', '先选好你平时跟 AI 聊天的软件和干活帮手，点几下就能开用。'),
    btn,
  );
  return card;
}

export function renderEmptyGuide(): Node[] {
  const ob = S.onboarding;
  const hasTasksGlobal = ob?.has_tasks === true;
  const hasTasksLocal = S.tasks.length > 0;

  // 情况 C：当前列表有任务但未选中任何任务
  if (hasTasksLocal && !S.selected) {
    if (!S.guideExpanded) {
      const mark = el('div', 'empty-mark');
      mark.append(appIcon());
      const trigger = el('button', 'btn small quiet guide-expand-btn', '怎么派新任务？');
      trigger.type = 'button';
      trigger.onclick = () => {
        S.guideExpanded = true;
        render();
      };
      return [mark, el('div', 'empty-title', '选择一个任务查看过程'), trigger];
    }
    if (guideNeedsSetup()) {
      return [guideSetupWelcomeNode()];
    }
    return [
      guideCardNode({
        title: '怎么派新任务？',
        showMark: false,
        onPickHelper: (id) => {
          S.guideHelper = id;
          render();
        },
        onCollapse: () => {
          S.guideExpanded = false;
          render();
        },
      }),
    ];
  }

  // 情况 B：全局已有历史任务（老用户），但当前视图任务列表为空
  if (hasTasksGlobal && !hasTasksLocal) {
    const mark = el('div', 'empty-mark');
    mark.append(appIcon());
    const helpers = guideHelpers();
    const active = guideActiveHelper(helpers);
    if (!active) {
      const setupBtn = el('button', 'btn small quiet', '打开「接入与子代理」设置');
      setupBtn.type = 'button';
      setupBtn.onclick = () => requestOpenSetupWizard();
      return [mark, el('div', 'empty-title', '当前对话还没有子代理'), setupBtn];
    }
    const promptText = guidePromptText(active.label);
    const compact = el('div', 'guide-compact');
    compact.append(el('div', 'guide-compact-lead', guideMasterLead()));
    if (helpers.length >= 2) {
      compact.append(
        guideHelperPills(helpers, active.id, (id) => {
          S.guideHelper = id;
          render();
        }),
      );
    }
    const line = el('div', 'guide-compact-line');
    line.append(el('span', 'guide-compact-text', promptText));
    const copyBtn = el('button', 'btn small');
    copyBtn.type = 'button';
    copyBtn.append(icon('copy'), el('span', '', '复制例句'));
    copyBtn.onclick = () => guideCopyExample(promptText);
    line.append(copyBtn);
    compact.append(line);
    return [mark, el('div', 'empty-title', '当前对话还没有子代理'), compact];
  }

  // 情况 A：全局还没有任何子代理任务（真新人）
  if (guideNeedsSetup()) {
    return [guideSetupWelcomeNode()];
  }

  return [
    guideCardNode({
      title: '派第一个子代理试试',
      showMark: true,
      onPickHelper: (id) => {
        S.guideHelper = id;
        render();
      },
    }),
  ];
}

export function openGuideDialog(): void {
  closeMenu();
  closeModelPop();
  const card = el('div', 'dialog guide-dialog');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', '怎么派新任务');

  const close = (): void => {
    dialogEl.hidden = true;
    dialogEl.replaceChildren();
    dialogEl.onclick = null;
  };

  const paintDialog = (): void => {
    const out: Node[] = [];
    if (guideNeedsSetup()) {
      out.push(
        el('div', 'dialog-title', '怎么派新任务？'),
        el('p', 'muted', '还没有启用干活帮手或接入聊天软件，先完成设置就能直接派任务。'),
      );
      const actions = el('div', 'dialog-actions');
      const closeBtn = el('button', 'btn', '关闭');
      closeBtn.type = 'button';
      closeBtn.onclick = close;
      const setupBtn = el('button', 'btn primary', '打开「接入与子代理」');
      setupBtn.type = 'button';
      setupBtn.onclick = () => {
        close();
        requestOpenSetupWizard();
      };
      actions.append(closeBtn, setupBtn);
      out.push(actions);
      card.replaceChildren(...out);
      return;
    }

    const helpers = guideHelpers();
    const active = guideActiveHelper(helpers);
    const promptText = guidePromptText(active?.label ?? '子代理');

    out.push(el('div', 'dialog-title', '怎么派新任务？'), el('div', 'guide-lead', guideMasterLead()));
    if (helpers.length >= 2 && active) {
      out.push(
        guideHelperPills(helpers, active.id, (id) => {
          S.guideHelper = id;
          paintDialog();
          render();
        }),
      );
    }

    const box = el('div', 'guide-prompt-box');
    box.append(el('div', 'guide-prompt-text', promptText));
    out.push(box);

    const actions = el('div', 'dialog-actions guide-dialog-actions');
    const setupLink = el('button', 'btn quiet small', '接入与子代理…');
    setupLink.type = 'button';
    setupLink.onclick = () => {
      close();
      requestOpenSetupWizard();
    };
    const right = el('div', 'guide-dialog-right');
    const closeBtn = el('button', 'btn', '关闭');
    closeBtn.type = 'button';
    closeBtn.onclick = close;
    const copyBtn = el('button', 'btn primary');
    copyBtn.type = 'button';
    copyBtn.append(icon('copy'), el('span', '', '一键复制例句'));
    copyBtn.onclick = () => guideCopyExample(promptText);
    right.append(closeBtn, copyBtn);
    actions.append(setupLink, right);
    out.push(actions);

    card.replaceChildren(...out);
  };

  paintDialog();
  dialogEl.replaceChildren(card);
  dialogEl.hidden = false;
  dialogEl.onclick = (e) => {
    if (e.target === dialogEl) close();
  };
}
