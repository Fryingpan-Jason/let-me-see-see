// 底部唯一输入框：可对话状态判定、同步给主控（含手动打开时的二次确认）、发送与草稿。

import { el, icon, taskName, type TaskView } from '../common.js';
import { act, app, call, hostCanMessage, run } from './api.js';
import { DIRECT, LOCK_TEXT, S, directGroup, draftFiles, drafts, siblingsRunning, type Detail } from './state.js';
import { actionsEl, boxEl, conflictEl, copyText, dialogEl, inputEl, paint, pillButton, sendEl, toast } from './dom.js';

function editAttachments(id: string): void {
  const card = el('div', 'dialog');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', '添加附件');
  const paths = el('textarea', 'attachment-paths');
  paths.rows = 4;
  paths.placeholder = 'assets/example.png\ndocs/report.pdf';
  paths.value = (draftFiles.get(id) ?? []).join('\n');
  const close = (): void => { dialogEl.hidden = true; dialogEl.replaceChildren(); };
  const controls = el('div', 'dialog-actions');
  const cancel = el('button', 'btn', '取消');
  cancel.onclick = close;
  const ok = el('button', 'btn primary', '确定');
  ok.onclick = () => {
    const files = paths.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (files.length > 4) return toast('每条消息最多添加 4 个附件', 'error');
    draftFiles.set(id, files);
    close();
    if (S.detail?.task.task_id === id) renderComposer(S.detail);
    inputEl.focus();
  };
  controls.append(cancel, ok);
  card.append(el('div', 'dialog-title', '添加工作区附件'), el('p', '', '每行一个相对路径，最多 4 个。图片每张最大 4 MiB，合计 6 MiB。'), el('code', 'inline-code', S.detail?.task.cwd), paths, controls);
  dialogEl.replaceChildren(card);
  dialogEl.hidden = false;
  dialogEl.onclick = e => { if (e.target === dialogEl) close(); };
  paths.focus();
}

async function syncToMaster(id: string): Promise<void> {
  const r = await call<{ sync_message: string }>('app_sync_to_master', { task_id: id });
  if (directGroup && S.directHost === 'codex') {
    return toast('已交还。主控等待时会收到结果，否则请告诉主控继续。');
  }
  if (DIRECT) {
    // 独立网页没有宿主的发消息能力：同步已落账，把消息放进剪贴板交给用户粘贴
    return toast((await copyText(r.sync_message)) ? '已同步并复制，回到主控对话粘贴即可' : '已同步。请回到主控对话告诉它继续');
  }
  const content = [{ type: 'text' as const, text: r.sync_message }];
  const host = app.getHostCapabilities();
  try {
    if (host?.message && !(await app.sendMessage({ role: 'user', content })).isError) return toast('已同步给主控');
    if (host?.updateModelContext) {
      await app.updateModelContext({ content });
      return toast('已同步给主控，回到对话发一句“继续”即可');
    }
  } catch {
    // 同步本身已成功，只是通知不到主控
  }
  toast('已同步。请回到主控对话告诉它继续', 'ok');
}

function confirmSync(id: string): void {
  const card = el('div', 'dialog');
  card.setAttribute('role', 'alertdialog');
  card.setAttribute('aria-modal', 'true');
  const badge = el('div', 'dialog-icon info');
  badge.append(icon('sync'));
  const body = el('div', 'dialog-body');
  body.append(
    el('div', 'dialog-title', '确认同步给主控？'),
    el('p', '', '当前是通过插件菜单手动打开的，会把结论同步到左侧当前打开的对话窗口，确认同步吗？'),
  );
  const cancel = el('button', 'btn', '取消');
  const ok = el('button', 'btn primary', '确认同步');
  const actions = el('div', 'dialog-actions');
  actions.append(cancel, ok);
  card.append(badge, body, actions);
  dialogEl.replaceChildren(card);
  dialogEl.hidden = false;
  const close = (): void => {
    dialogEl.hidden = true;
    dialogEl.replaceChildren();
  };
  dialogEl.onclick = (e) => e.target === dialogEl && close();
  cancel.onclick = close;
  ok.onclick = () => {
    close();
    void act(() => syncToMaster(id));
  };
  cancel.focus();
}

export interface ComposerMode {
  canChat: boolean;
  placeholder: string;
  action?: { label: string; ico: string; tool: string };
}

function composerMode(task: TaskView): ComposerMode {
  const replying = task.state === 'working' && task.takeover_channel === 'panel';
  if (replying) return { canChat: false, placeholder: '正在思考回复…', action: { label: '停止', ico: 'stop', tool: 'app_abort' } };
  if (task.state === 'working' || task.state === 'starting') return { canChat: false, placeholder: LOCK_TEXT, action: { label: '中止并接手', ico: 'stop', tool: 'app_panel_takeover' } };
  if (task.available === false) {
    return { canChat: false, placeholder: task.unavailable_reason || '该子代理当前未启用，暂不可继续对话。' };
  }
  if (task.state === 'idle' || task.state === 'takeover_done') return { canChat: true, placeholder: `继续和「${taskName(task)}」聊…  Enter 发送 · Shift+Enter 换行` };
  if (task.state === 'paused_round_limit' || task.state === 'quota_exhausted') {
    return { canChat: false, placeholder: '任务已暂停。可在上方继续，或接过来直接聊。', action: { label: '接过来聊', ico: 'arrow', tool: 'app_panel_takeover' } };
  }
  if (task.state === 'handing_off') return { canChat: false, placeholder: '正在交接…' };
  if (task.state === 'takeover') return { canChat: false, placeholder: '你正在原生终端里和它对话；退出终端后可回到这里继续。' };
  if (task.state === 'detached') return { canChat: false, placeholder: '这个会话已转到原生终端。' };
  if (task.state === 'failed') return { canChat: false, placeholder: '会话没有建立起来，暂时无法对话。' };
  return { canChat: false, placeholder: '当前状态暂不可对话。' };
}

export function renderComposer(d: Detail): void {
  const task = d.task;
  const id = task.task_id;
  const mode = composerMode(task);
  const unsynced = d.unsynced_human_turns ?? task.unsynced_human_turns ?? 0;
  const canSync = hostCanMessage() && (unsynced > 0 || task.state === 'takeover_done');
  const replying = task.state === 'working' && task.takeover_channel === 'panel';

  if (inputEl.dataset.task !== id) {
    inputEl.dataset.task = id;
    inputEl.value = drafts.get(id) ?? '';
    autosize();
  }
  const becameChat = mode.canChat && !S.lastCanChat;
  S.lastCanChat = mode.canChat;
  inputEl.disabled = !mode.canChat;
  inputEl.placeholder = mode.placeholder;
  boxEl.classList.toggle('locked', !mode.canChat);
  if (mode.canChat && !S.acting && S.wantComposerFocus && dialogEl.hidden && S.menuFor === null && S.modelPopFor === null) {
    if (becameChat) S.wantComposerFocus = false;
    if (becameChat || document.activeElement !== inputEl) {
      window.requestAnimationFrame(() => {
        if (!inputEl.disabled && dialogEl.hidden && S.menuFor === null && S.modelPopFor === null) inputEl.focus({ preventScroll: true });
      });
    }
  }

  const siblings = siblingsRunning(task);
  conflictEl.hidden = siblings.length === 0;
  if (siblings.length) {
    const names = siblings.slice(0, 2).map((s) => `「${taskName(s)}」`).join('');
    conflictEl.replaceChildren(el('span', 'conflict-dot'), el('span', 'ellipsis', `同目录还有 ${names}${siblings.length > 2 ? ` 等 ${siblings.length} 个` : ''}在跑，注意别互相覆盖文件`));
  }

  const files = draftFiles.get(id) ?? [];
  paint(actionsEl, JSON.stringify([id, files, S.panelMode, mode.action, mode.canChat, canSync, unsynced, replying, S.acting]), () => {
    const out: Node[] = [];
    if (mode.canChat) {
      const attach = pillButton(files.length ? '附件 · ' + files.length : '附件', 'file', () => editAttachments(id), 'small quiet attach');
      attach.title = files.join('\n') || '添加工作区文件';
      out.push(attach);
    }
    if (canSync) {
      const sync = el('button', 'btn sync');
      sync.title = '把你和它的私聊结论交给主控继续';
      sync.append(icon('sync'), el('span', '', '同步给主控'));
      if (unsynced > 0) sync.append(el('span', 'pill', `${unsynced} 轮`));
      sync.disabled = S.acting || replying;
      sync.onclick = () => (S.panelMode === 'host_tree' ? confirmSync(id) : void act(() => syncToMaster(id)));
      out.push(sync);
    }
    if (mode.action) {
      const { label, ico, tool } = mode.action;
      out.push(pillButton(label, ico, () => run(tool, id), 'small quiet'));
    } else {
      out.push(sendEl);
    }
    return out;
  });
  sendEl.disabled = !mode.canChat || S.acting || inputEl.value.trim() === '';
}

function autosize(): void {
  inputEl.style.overflowY = 'hidden';
  inputEl.style.height = 'auto';
  const h = inputEl.scrollHeight;
  inputEl.style.height = `${Math.min(h, 168)}px`;
  inputEl.style.overflowY = h > 168 ? 'auto' : 'hidden';
}

function send(): void {
  const id = inputEl.dataset.task;
  const message = inputEl.value.trim();
  if (!id || !message || inputEl.disabled || S.acting) return;
  S.wantComposerFocus = true;
  void act(async () => {
    await call('app_human_turn', { task_id: id, message, attachments: draftFiles.get(id) });
    draftFiles.delete(id);
    drafts.delete(id);
    if (inputEl.dataset.task === id) {
      inputEl.value = '';
      autosize();
    }
  });
}

/** 输入框与发送键的静态属性和事件：输入框常驻，不随重画重建。 */
export function bindComposer(): void {
  sendEl.title = '发送（Enter）';
  sendEl.setAttribute('aria-label', '发送');
  sendEl.append(icon('send'));
  inputEl.rows = 1;
  inputEl.maxLength = 20_000;
  inputEl.style.overflowY = 'hidden';
  inputEl.oninput = () => {
    if (inputEl.dataset.task) drafts.set(inputEl.dataset.task, inputEl.value);
    sendEl.disabled = inputEl.disabled || S.acting || inputEl.value.trim() === '';
    autosize();
  };
  inputEl.onkeydown = (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    send();
  };
  sendEl.onclick = send;
}
