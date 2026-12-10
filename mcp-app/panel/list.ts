// 右列：会话清单与对话树、行内三点菜单与删除确认。

import { brandIcon, el, harnessName, icon, taskName, tone, type TaskView } from '../common.js';
import { ACTIVE, GROUPS, S, convOpenState, groupOf, groupRank, stateText, type ConversationSummary } from './state.js';
import { closeModelPop } from './header.js';
import { render } from './render.js';
import { act, call, poll, run } from './api.js';
import { copyText, dialogEl, listEl, menuEl, paint, toast } from './dom.js';
import { openSettings } from './settings.js';

function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(s)) return '';
  if (s < 45) return '刚刚';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} 分钟前`;
  if (s < 86_400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 172_800) return '昨天';
  return `${Math.floor(s / 86_400)} 天前`;
}

/** 列表行左侧品牌图标：运行中带蓝色呼吸角标，异常带红色角标，待命与私聊态保持安静无角标。 */
function brandBadge(harness: string, state: string, stalled = false): HTMLElement {
  const wrap = el('span', 'brand-wrap');
  wrap.setAttribute('aria-hidden', 'true');
  wrap.append(brandIcon(harness));
  const kind = tone(state, stalled);
  if (kind === 'busy' || kind === 'alert') wrap.append(el('span', `brand-badge ${kind}`));
  return wrap;
}

export function select(id: string): void {
  if (id === S.selected) return;
  S.selected = id;
  S.detail = null;
  S.wantComposerFocus = false;
  closeMenu();
  closeModelPop();
  render();
  void poll();
}

function copyConversationId(conversationId: string): void {
  void copyText(conversationId).then((ok) => {
    if (!ok) return toast('复制失败', 'error');
    S.copiedConvId = conversationId;
    toast('已复制对话 ID');
    render();
    window.clearTimeout(S.convCopyTimer);
    S.convCopyTimer = window.setTimeout(() => ((S.copiedConvId = ''), render()), 1500);
  });
}

function rowNode(t: TaskView): HTMLElement {
  const row = el('div', t.task_id === S.selected ? 'row selected' : 'row');
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.title = `${taskName(t)}\n${harnessName(t.harness)} · ${stateText(t.state)} · ${t.cwd}`;
  row.append(brandBadge(t.harness, t.state, t.stalled_warning), el('span', 'row-name ellipsis', taskName(t)));
  row.append(el('span', 'row-time', ago(t.last_activity_at)));
  const more = el('button', 'kebab');
  more.title = '更多操作';
  more.setAttribute('aria-label', `「${taskName(t)}」的更多操作`);
  more.append(icon('more'));
  more.onclick = (e) => {
    e.stopPropagation();
    if (S.menuFor === t.task_id) closeMenu();
    else openMenu(t, more);
  };
  row.append(more);
  row.onclick = () => select(t.task_id);
  row.onkeydown = (e) => {
    if (e.target !== row || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    select(t.task_id);
  };
  return row;
}

function archivedSection(archived: TaskView[]): HTMLElement {
  const group = el('div', S.showArchived ? 'group archived open' : 'group archived');
  const head = el('button', 'group-toggle');
  head.setAttribute('aria-expanded', String(S.showArchived));
  head.append(icon('chevron', 'turn-chev'), el('span', '', '已归档'), el('span', 'list-count', String(archived.length)));
  head.onclick = () => ((S.showArchived = !S.showArchived), render());
  group.append(head);
  if (S.showArchived) group.append(...archived.map(rowNode));
  return group;
}

export function renderList(): void {
  const archived = S.tasks.filter((t) => t.archived);
  const activeCount = S.tasks.length - archived.length;
  const brief = (t: TaskView): unknown[] => [t.task_id, t.name, t.harness, t.state, t.stalled_warning, ago(t.last_activity_at), t.owner_group ?? ''];

  if (S.panelMode === 'conversation') {
    const live = GROUPS.map((g) => ({ g, items: S.tasks.filter((t) => groupOf(t) === g) })).filter((x) => x.items.length > 0);
    const key = JSON.stringify(['conversation', S.selected, S.showArchived, activeCount, live.map((r) => [r.g, r.items.map(brief)]), archived.map(brief)]);
    paint(listEl, key, () => {
      const out: Node[] = [];
      const top = el('div', 'list-head');
      top.append(el('span', 'list-title ellipsis', '本对话的子代理'));
      if (activeCount > 0) top.append(el('span', 'list-count', String(activeCount)));
      out.push(top);
      for (const { g, items } of live) {
        const group = el('div', 'group');
        group.append(el('div', 'group-label', g), ...items.map(rowNode));
        out.push(group);
      }
      if (archived.length > 0) out.push(archivedSection(archived));
      if (S.tasks.length === 0 && !S.daemonError) out.push(el('div', 'list-empty', '暂无子代理'));
      return out;
    });
    return;
  }

  const activeTasks = S.tasks.filter((t) => !t.archived);
  const byGroup = new Map<string, TaskView[]>();
  for (const t of activeTasks) {
    const gid = t.owner_group || 'grp_unknown';
    let list = byGroup.get(gid);
    if (!list) {
      list = [];
      byGroup.set(gid, list);
    }
    list.push(t);
  }
  const treeEntries: Array<{ conv: ConversationSummary; items: TaskView[] }> = [];
  const seenGroups = new Set<string>();
  for (const conv of S.conversations) {
    const items = byGroup.get(conv.group_id);
    if (!items || items.length === 0) continue;
    seenGroups.add(conv.group_id);
    items.sort((a, b) => groupRank(a) - groupRank(b));
    treeEntries.push({ conv, items });
  }
  for (const [gid, items] of byGroup) {
    if (seenGroups.has(gid)) continue;
    items.sort((a, b) => groupRank(a) - groupRank(b));
    const first = items[0]!;
    treeEntries.push({
      conv: {
        group_id: gid,
        title: first.conversation_title || (first.conversation_id ? `对话 ${first.conversation_id.slice(0, 8)}` : '未命名对话'),
        conversation_id: first.conversation_id ?? null,
        count: items.length,
        latest_at: first.last_activity_at,
      },
      items,
    });
  }

  const selectedTask = activeTasks.find((t) => t.task_id === S.selected);
  const selectedGroup = selectedTask ? selectedTask.owner_group || 'grp_unknown' : null;
  const openFlags = treeEntries.map(({ conv }, idx) =>
    convOpenState.has(conv.group_id) ? convOpenState.get(conv.group_id)! : selectedGroup ? conv.group_id === selectedGroup : idx === 0,
  );

  const key = JSON.stringify([
    'host_tree',
    S.hostName,
    S.selected,
    S.showArchived,
    S.copiedConvId,
    activeCount,
    treeEntries.map(({ conv, items }, idx) => [conv.group_id, conv.title, conv.conversation_id, openFlags[idx], items.map(brief)]),
    archived.map(brief),
  ]);

  paint(listEl, key, () => {
    const out: Node[] = [];
    const top = el('div', 'list-head');
    top.append(el('span', 'list-title ellipsis', `${S.hostName} 的对话`));
    if (activeCount > 0) top.append(el('span', 'list-count', String(activeCount)));
    const gear = el('button', 'gear');
    gear.title = '设置';
    gear.setAttribute('aria-label', '设置');
    gear.append(icon('gear'));
    gear.onclick = () => void openSettings();
    top.append(gear);
    out.push(top);

    treeEntries.forEach(({ conv, items }, idx) => {
      const isOpen = openFlags[idx] === true;
      const node = el('div', isOpen ? 'tree-node open' : 'tree-node');
      const headRow = el('div', 'tree-head-row');
      const toggle = el('button', 'tree-toggle');
      toggle.title = conv.title;
      toggle.setAttribute('aria-expanded', String(isOpen));
      toggle.append(icon('chevron', 'turn-chev'), el('span', 'tree-title ellipsis', conv.title), el('span', 'list-count', String(items.length)));
      toggle.onclick = () => {
        convOpenState.set(conv.group_id, !isOpen);
        render();
      };
      headRow.append(toggle);
      if (conv.conversation_id) {
        const cid = conv.conversation_id;
        const copied = S.copiedConvId === cid;
        const copyBtn = el('button', copied ? 'tree-copy copied' : 'tree-copy');
        copyBtn.title = copied ? '已复制对话 ID' : `复制对话 ID：${cid}`;
        copyBtn.setAttribute('aria-label', '复制对话 ID');
        copyBtn.append(icon(copied ? 'check' : 'copy'));
        copyBtn.onclick = (e) => {
          e.stopPropagation();
          copyConversationId(cid);
        };
        headRow.append(copyBtn);
      }
      node.append(headRow);
      if (isOpen) {
        const children = el('div', 'tree-children');
        children.append(...items.map(rowNode));
        node.append(children);
      }
      out.push(node);
    });

    if (archived.length > 0) out.push(archivedSection(archived));
    if (S.tasks.length === 0 && !S.daemonError) out.push(el('div', 'list-empty', '暂无子代理'));
    return out;
  });
}

function menuItem(label: string, ico: string, onClick: () => void, danger = false): HTMLButtonElement {
  const b = el('button', danger ? 'menu-item danger' : 'menu-item');
  b.setAttribute('role', 'menuitem');
  b.append(icon(ico), el('span', '', label));
  b.disabled = S.acting;
  b.onclick = (e) => {
    e.stopPropagation();
    onClick();
  };
  return b;
}

function openMenu(t: TaskView, anchor: HTMLElement): void {
  closeModelPop();
  S.menuFor = t.task_id;
  const id = t.task_id;
  menuEl.replaceChildren(
    t.archived
      ? menuItem('取消归档', 'unarchive', () => run('app_archive', id, { archived: false }))
      : menuItem('归档', 'archive', () => run('app_archive', id, { archived: true })),
    menuItem('删除', 'trash', () => (closeMenu(), confirmDelete(t)), true),
  );
  menuEl.hidden = false;
  const a = anchor.getBoundingClientRect();
  const m = menuEl.getBoundingClientRect();
  const left = Math.max(8, Math.min(a.right - m.width, window.innerWidth - m.width - 8));
  const below = a.bottom + 4 + m.height <= window.innerHeight - 8;
  menuEl.style.left = `${left}px`;
  menuEl.style.top = `${below ? a.bottom + 4 : Math.max(8, a.top - m.height - 4)}px`;
  anchor.classList.add('open');
  (menuEl.firstElementChild as HTMLElement | null)?.focus();
}

export function closeMenu(): void {
  if (S.menuFor === null) return;
  S.menuFor = null;
  menuEl.hidden = true;
  for (const k of listEl.querySelectorAll('.kebab.open')) k.classList.remove('open');
}

function confirmDelete(t: TaskView): void {
  const h = t.harness.toLowerCase();
  const native =
    h === 'codex' || h === 'agy' || h === 'antigravity'
      ? `也会同步删除 ${harnessName(t.harness)} 原生 CLI 里的这段会话。`
      : `${harnessName(t.harness)} CLI 不支持单会话删除：这里只会从 AgentHub 移除，原生会话文件仍保留在本机。`;
  const card = el('div', 'dialog');
  card.setAttribute('role', 'alertdialog');
  card.setAttribute('aria-modal', 'true');
  const badge = el('div', 'dialog-icon');
  badge.append(icon('trash'));
  const body = el('div', 'dialog-body');
  body.append(el('div', 'dialog-title', `删除「${taskName(t)}」？`), el('p', '', '删除后不可恢复，这段会话的对话与执行过程都会消失。'), el('p', 'muted', native));
  if (ACTIVE.includes(t.state)) body.append(el('p', 'warn', '它还在运行，会先被终止。'));
  const cancel = el('button', 'btn', '取消');
  const ok = el('button', 'btn danger', '删除');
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
    void act(async () => {
      const r = await call<{ deleted: boolean; note?: string }>('app_delete', { task_id: t.task_id });
      if (S.selected === t.task_id) [S.selected, S.detail] = [null, null];
      S.tasks = S.tasks.filter((x) => x.task_id !== t.task_id);
      toast(r.note ? `已删除。${r.note}` : '已删除');
    });
  };
  cancel.focus();
}
