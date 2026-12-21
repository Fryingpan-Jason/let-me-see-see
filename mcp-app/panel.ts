// 右侧双列面板入口：左列是当前子代理的会话（标题 / 真实模型 / 对话流 / 唯一输入框），右列是本对话子代理或宿主对话树。
// 零外部依赖；同一份页面跑在 MCP Apps iframe（复用 common.ts SEP-1865 桥）或 Daemon 托管的 /panel 独立网页（直连 /api/panel/call）；所有后台调用排成一条队；DOM 分区按内容签名重画，输入框常驻不重建。
// 本文件只负责装配与启动：骨架节点挂载、全局事件、宿主桥回调与首屏引导；业务都在 panel/ 下的模块里（拼接顺序见 scripts/build-mcp-app.mjs）。

import { app, applyFollow, applySnapshot, poll, subscribePush } from './panel/api.js';
import { bindComposer } from './panel/composer.js';
import { actionsEl, alertsEl, boxEl, composerEl, conflictEl, dialogEl, emptyEl, headerEl, inputEl, listEl, mainEl, menuEl, modelPopEl, timelineEl, toast, toastEl } from './panel/dom.js';
import { closeModelPop } from './panel/header.js';
import { closeMenu, select } from './panel/list.js';
import { render } from './panel/render.js';
import { DIRECT, INLINE_HEIGHT_PX, POLL_ACTIVE_MS, S, SCOPE_WAIT_MS, bootEl, type Snapshot } from './panel/state.js';

app.onhostcontextchanged = (context) => {
  // 内联在聊天里时给固定高度；挪进标签页 / 侧栏后撤掉，尺寸交给宿主
  const inline = context?.displayMode === 'inline';
  document.documentElement.style.height = inline ? `${INLINE_HEIGHT_PX}px` : '';
  if (inline) app.sendSizeChanged({ height: INLINE_HEIGHT_PX });
  render();
};

toastEl.hidden = true;
toastEl.setAttribute('role', 'status');
menuEl.hidden = true;
menuEl.setAttribute('role', 'menu');
modelPopEl.hidden = true;
modelPopEl.setAttribute('role', 'dialog');
dialogEl.hidden = true;
bindComposer();
boxEl.append(inputEl, actionsEl);
composerEl.append(conflictEl, boxEl);
mainEl.append(emptyEl, headerEl, alertsEl, timelineEl, toastEl, composerEl);
document.getElementById('root')!.replaceChildren(mainEl, listEl);
document.body.append(menuEl, modelPopEl, dialogEl);

function bindScrollFade(node: HTMLElement): void {
  let fadeTimer: number | undefined;
  node.addEventListener(
    'scroll',
    () => {
      node.classList.add('scrolling');
      window.clearTimeout(fadeTimer);
      fadeTimer = window.setTimeout(() => node.classList.remove('scrolling'), 900);
    },
    { passive: true },
  );
}

bindScrollFade(timelineEl);
bindScrollFade(listEl);
bindScrollFade(inputEl);
bindScrollFade(modelPopEl);

document.addEventListener('pointerdown', (e) => {
  const target = e.target as Element | null;
  if (S.menuFor !== null && !menuEl.contains(target) && !target?.closest('.kebab')) closeMenu();
  if (S.modelPopFor !== null && !modelPopEl.contains(target) && !target?.closest('.meta-model-btn')) closeModelPop();
  if (S.wantComposerFocus && target && !boxEl.contains(target)) S.wantComposerFocus = false;
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!dialogEl.hidden) {
    dialogEl.hidden = true;
    dialogEl.replaceChildren();
  } else if (S.modelPopFor !== null) closeModelPop();
  else closeMenu();
});

window.addEventListener('resize', () => (closeMenu(), closeModelPop()));
listEl.addEventListener('scroll', () => closeMenu(), { passive: true });

function preselect(value: unknown): void {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  select(String(value).replace(/^#/, ''));
}

function begin(): void {
  if (S.ready) return;
  S.ready = true;
  window.clearTimeout(S.timer);
  void poll();
}

app.ontoolinput = (params) => preselect(params.arguments?.task_id);

app.ontoolresult = (result) => {
  const data = result.structuredContent as { selected_task_id?: unknown; scope_id?: unknown } | undefined;
  const next = typeof data?.scope_id === 'string' ? data.scope_id : '';
  if (next !== S.scopeId) {
    S.scopeId = next;
    S.receivedSnapshot = false;
    S.daemonError = '';
    S.conversations = [];
    S.tasks = [];
    S.selected = null;
    S.detail = null;
    S.lastAutoExpandedTask = null;
    S.nudgeAgain = S.polling;
    render();
  }
  S.panelMode = S.scopeId ? 'conversation' : 'host_tree';
  preselect(data?.selected_task_id);
  if (S.ready) void poll();
  // 初始化完成之前收到结果时只记下绑定，等 connect 成功再轮询。
  else if (app.getHostCapabilities()) begin();
};

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void poll();
});

function applyHostTheme(vars: Record<string, unknown>): void {
  const pick = (...keys: string[]): string => {
    for (const k of keys) if (typeof vars[k] === 'string' && vars[k]) return vars[k] as string;
    return '';
  };
  const root = document.documentElement;
  const bg = pick('--vscode-sideBar-background', '--vscode-editor-background', '--background');
  const fg = pick('--vscode-sideBar-foreground', '--vscode-foreground', '--foreground');
  const m = /^#([0-9a-f]{6})$/i.exec(bg);
  if (m) {
    const n = parseInt(m[1]!, 16);
    const dark = 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) < 128;
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    root.style.colorScheme = dark ? 'dark' : 'light';
  }
  if (bg) root.style.setProperty('--color-background-primary', bg);
  if (fg) root.style.setProperty('--color-text-primary', fg);
}

render();

if (DIRECT) {
  // 独立网页：Daemon 已把首屏快照写进页面，直接画出来，零请求；之后照常轮询
  S.ready = true;
  let boot: Snapshot | null = null;
  try {
    boot = JSON.parse(bootEl?.textContent || 'null') as Snapshot | null;
  } catch {
    boot = null;
  }
  if (boot?.host_filter && !S.directHost) S.directHost = boot.host_filter;
  // Antigravity 侧栏推主题：{ type: 'theme-change', payload: { cssVariables } }（VS Code 风格变量名）
  window.addEventListener('message', (e: MessageEvent) => {
    if (e.source !== window.parent) return;
    const d = e.data as { type?: string; payload?: { cssVariables?: Record<string, unknown>; conversationId?: unknown } } | null;
    if (d?.type === 'theme-change') applyHostTheme(d.payload?.cssVariables ?? {});
    else if (d?.type === 'workspace-change' && typeof d.payload?.conversationId === 'string') {
      S.followConvId = d.payload.conversationId;
      applyFollow();
    }
  });
  if (boot) {
    void applySnapshot(boot)
      .catch((err: Error) => toast(err.message, 'error'))
      .finally(() => (S.timer = window.setTimeout(() => void poll(), POLL_ACTIVE_MS)));
  } else void poll();
  subscribePush();
} else void app.connect().then(() => {
  // 极短等待（80ms）：open_panel 结果若到达则直接绑定；手动通过 + / Plugins 打开则立刻拉宿主对话树
  S.timer = window.setTimeout(begin, SCOPE_WAIT_MS);
}).catch((err: Error) => {
  S.daemonError = err.message + '。请重新打开面板，或让主控在内置浏览器打开。';
  render();
});
