// 面板快照的纯函数（MCP Server 的 app_snapshot 与 Daemon 的 /api/panel/call 共用一份）：宿主归属、默认选中、按对话归组。
// 允许导入：./harnesses.js；入参都是对外 snake_case 任务视图（taskView 的输出），绝不含 owner_token。

import { HOSTS, type HostId } from './harnesses.js';

type Json = Record<string, unknown>;

export interface ConversationSummary {
  group_id: string;
  title: string;
  conversation_id: string | null;
  count: number;
  latest_at: string;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 宿主规范名 → 面板展示用可读名。 */
export function formatHostName(host: string | undefined): string {
  if (host && Object.prototype.hasOwnProperty.call(HOSTS, host)) {
    return HOSTS[host as HostId].displayName;
  }
  return '让我看看';
}

/** 判断一条任务是否属于指定宿主（严禁跨宿主串任务）；未指定宿主时全部放行。 */
export function belongsToHost(task: Json, currentHost: string | undefined): boolean {
  if (!currentHost) return true;
  const host = typeof task.master_host === 'string' ? task.master_host.trim().toLowerCase() : '';
  if (host) return host === currentHost;
  if (currentHost === 'antigravity') {
    const label = typeof task.owner_label === 'string' ? task.owner_label.trim().toLowerCase() : '';
    return label.startsWith('antigravity');
  }
  return false;
}

const ACTIVE_STATES = new Set(['starting', 'working', 'handing_off']);
const ALERT_STATES = new Set(['failed', 'quota_exhausted', 'paused_round_limit']);

/** 与面板右列分组一致的默认选中优先级：需关注 → 干活中 → 待命 → 已归档。 */
export function defaultSelectedTaskId(tasks: Json[]): string | null {
  const rank = (t: Json): number => {
    if (t.archived === true) return 3;
    const state = String(t.state ?? '');
    if (t.stalled_warning === true || ALERT_STATES.has(state)) return 0;
    if (ACTIVE_STATES.has(state)) return 1;
    return 2;
  };
  let best: { id: string; rank: number } | null = null;
  for (const t of tasks) {
    if (typeof t.task_id !== 'string') continue;
    const r = rank(t);
    if (!best || r < best.rank) {
      best = { id: t.task_id, rank: r };
      if (r === 0) break;
    }
  }
  return best?.id ?? null;
}

/** 按任务的 owner_group 聚合成按最近活跃降序排列的父对话清单（绝不含 owner_token）。 */
export function buildConversations(tasks: Json[]): ConversationSummary[] {
  const timeOf = (t: Json): string =>
    typeof t.last_activity_at === 'string' && t.last_activity_at
      ? t.last_activity_at
      : typeof t.created_at === 'string'
        ? t.created_at
        : '';
  const ordered = [...tasks].sort((a, b) => timeOf(b).localeCompare(timeOf(a)));
  const byGroup = new Map<
    string,
    { group_id: string; convTitle: string | null; ownerLabel: string | null; convId: string | null; count: number; latest_at: string }
  >();
  for (const t of ordered) {
    const groupId = typeof t.owner_group === 'string' && t.owner_group ? t.owner_group : 'grp_unknown';
    let bucket = byGroup.get(groupId);
    if (!bucket) {
      bucket = { group_id: groupId, convTitle: null, ownerLabel: null, convId: null, count: 0, latest_at: '' };
      byGroup.set(groupId, bucket);
    }
    bucket.count += 1;
    const at = timeOf(t);
    if (at && (!bucket.latest_at || at > bucket.latest_at)) bucket.latest_at = at;
    if (!bucket.convTitle && typeof t.conversation_title === 'string' && t.conversation_title.trim()) {
      bucket.convTitle = clip(t.conversation_title, 48);
    }
    if (!bucket.ownerLabel && typeof t.owner_label === 'string' && t.owner_label.trim()) {
      bucket.ownerLabel = clip(t.owner_label, 48);
    }
    if (!bucket.convId && typeof t.conversation_id === 'string' && t.conversation_id.trim()) {
      bucket.convId = t.conversation_id.trim();
    }
  }
  return [...byGroup.values()]
    .map((b) => ({
      group_id: b.group_id,
      title: b.convTitle || b.ownerLabel || (b.convId ? `对话 ${b.convId.slice(0, 8)}` : '未命名对话'),
      conversation_id: b.convId,
      count: b.count,
      latest_at: b.latest_at,
    }))
    .sort((a, b) => b.latest_at.localeCompare(a.latest_at));
}
