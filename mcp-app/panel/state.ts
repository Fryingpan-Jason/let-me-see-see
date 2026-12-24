// 面板共享层：类型、常量、唯一的可变状态对象 S，以及只读 S 的选择器。
// 拼成单文件后它排在 common 之后、其余面板模块之前；本文件不依赖任何其他面板模块。

import type { TaskView } from '../common.js';

const STATE_TEXT: Record<string, string> = {
  starting: '启动中',
  working: '干活中',
  handing_off: '交接中',
  idle: '待命',
  takeover: '终端接手中',
  takeover_done: '待命',
  detached: '已转原生终端',
  paused_round_limit: '轮数用尽',
  quota_exhausted: '额度用尽',
  failed: '出错',
};

export const stateText = (state: string): string => STATE_TEXT[state] ?? state;

export interface Step {
  tool_name: string | null;
  summary: string;
  status: string;
  at?: string;
}

export interface Turn {
  id: string;
  actor: 'orchestrator' | 'human';
  prompt: string;
  has_input_images?: boolean;
  steps: Step[];
  thinking?: string | null;
  streaming_text: string;
  final_text: string;
  files: string[];
  started_at: string;
  completed_at: string | null;
  interrupted: boolean;
  error: string | null;
  /** 客户端怎么结束这一轮：success / error / cancelled / incomplete / unknown；旧回合没有。 */
  outcome?: string | null;
}

export interface Detail {
  task: TaskView;
  initial_prompt: string;
  /** 从第 turns_from 个回合起的部分（增量拉取）；合并进本地后恒为完整时间线、turns_from 为 0。 */
  turns: Turn[];
  turns_from?: number;
  /** 时间线标识：变了说明 Daemon 重建过时间线，本地前缀作废。 */
  timeline_key?: string;
  conflicts?: string[];
  unsynced_human_turns?: number;
  first_unsynced_turn_id?: string | null;
}

export interface ModelOption {
  id: string;
  label: string;
  efforts: string[];
}

export interface ModelOptions {
  harness: string;
  can_switch: boolean;
  supports_fast: boolean;
  current: { model: string | null; display_model: string | null; effort: string | null; fast: boolean };
  models: ModelOption[];
}

export interface ConversationSummary {
  group_id: string;
  title: string;
  conversation_id: string | null;
  count: number;
  latest_at: string;
}

export interface OnboardingSnapshot {
  wizard_done: boolean;
  has_tasks: boolean;
  master: { id: string; label: string } | null;
  helpers: Array<{ id: string; label: string }>;
  hosts_connected: string[];
}

export interface UpdateSnapshot {
  current_version: string;
  auto_check: boolean;
  last_checked_at: string | null;
  install_supported: boolean;
  install_disabled_reason: string | null;
  phase: 'idle' | 'checking' | 'downloading' | 'restarting' | 'error';
  progress_percent: number | null;
  error: string | null;
  available: {
    version: string;
    tag_name: string;
    notes: string;
    published_at: string | null;
    html_url: string;
    asset_size: number | null;
  } | null;
  whats_new: {
    from_version: string;
    to_version: string;
    notes: string;
    published_at: string | null;
  } | null;
}

export interface Snapshot {
  daemon_ok: boolean;
  health?: { pid?: number; port?: number; started_at?: string };
  mode?: 'conversation' | 'host_tree';
  scope?: 'conversation' | 'global' | 'expired';
  host_name?: string;
  host_filter?: string | null;
  conversations?: ConversationSummary[];
  error?: string;
  tasks?: TaskView[];
  selected_detail?: Detail | null;
  pending_select_task_id?: string;
  onboarding?: OnboardingSnapshot;
  pending_open_setup?: boolean;
  update?: UpdateSnapshot;
}

export const POLL_ACTIVE_MS = 2000;
export const POLL_IDLE_MS = 5000;
export const POLL_HIDDEN_MS = 12_000;
export const POLL_UPGRADE_MS = 800;
export const UPGRADE_TIMEOUT_MS = 45_000;
export const SCOPE_WAIT_MS = 80;
export const INLINE_HEIGHT_PX = 560;
export const LONG_PROMPT_CHARS = 400;
export const ACTIVE = ['starting', 'working', 'handing_off'];
export const LOCK_TEXT = '正在执行主控的任务。点「中止并接手」可直接和子代理聊。';
export const draftFiles = new Map<string, string[]>();
export const drafts = new Map<string, string>();
export const openState = new Map<string, boolean>();
export const convOpenState = new Map<string, boolean>();
export const signatures = new Map<Element, string>();

/** 只有 Daemon 托管的页面才带首屏快照数据块；MCP Apps iframe 里永远没有它。 */
export const bootEl = document.getElementById('lmss-boot');

export const DIRECT = bootEl !== null;
const pageQuery = new URLSearchParams(location.search);

/** Antigravity 侧栏给 sidecar 页面带的访问令牌，按钮请求都要带上。 */
export const sidecarToken = pageQuery.get('token') ?? '';
export const directGroup = DIRECT && !sidecarToken ? pageQuery.get('group') : null;

/** 面板唯一的可变状态：拼成单文件后所有模块共用一个作用域，因此顶层不再散落 `let`，一律走这个对象。 */
export interface PanelState {
  tasks: TaskView[];
  detail: Detail | null;
  selected: string | null;
  daemonError: string;
  /** 用户点按钮期间锁住全部操作按钮防连击。 */
  acting: boolean;
  showArchived: boolean;
  /** 轮询定时器。 */
  timer: number | undefined;
  /** 绑定的对话 scope_id（由 open_panel 传入）；空 = 手动通过插件菜单打开的宿主两级对话树。 */
  scopeId: string;
  panelMode: 'conversation' | 'host_tree';
  hostName: string;
  conversations: ConversationSummary[];
  /** open_panel 的结果到了（或短等 80ms 后）即拉首屏快照。 */
  ready: boolean;
  receivedSnapshot: boolean;
  polling: boolean;
  /** 推送提前刷新（仅独立网页）：去抖定时器；轮询进行中收到推送则记下，本轮结束立刻再拉一次。 */
  nudgeTimer: number | undefined;
  nudgeAgain: boolean;
  copiedFor: string;
  copiedConvId: string;
  /** 用户刚在输入框发送过消息时，等子代理回完自动把焦点平滑还回输入框。 */
  wantComposerFocus: boolean;
  lastCanChat: boolean;
  lastAutoExpandedTask: string | null;
  /** 独立网页可用 ?host=antigravity 只看某个宿主；Antigravity 侧栏（sidecar）由首屏快照的 host_filter 带过来。 */
  directHost: string;
  /** Antigravity 侧栏的当前主控对话（?conversationId= 或 workspace-change 推送）：自动展开并选中本对话的子代理。 */
  followConvId: string;
  followedConvId: string;
  /** 后台调用串行链（api.ts 的 call 把请求依次接在它后面）。 */
  chain: Promise<unknown>;
  toastTimer: number | undefined;
  convCopyTimer: number | undefined;
  copyTimer: number | undefined;
  /** 当前打开三点菜单的任务。 */
  menuFor: string | null;
  modelPopFor: string | null;
  modelPopAnchor: HTMLElement | null;
  modelPopData: ModelOptions | null;
  modelPopBusy: boolean;
  onboarding: OnboardingSnapshot | null;
  guideHelper: string;
  guideExpanded: boolean;
  setupBootChecked: boolean;
  wizardOpen: boolean;
  update: UpdateSnapshot | null;
  updateStarting: boolean;
  upgradingTo: string;
  upgradeStartedAt: number;
  upgradeOldStartedAt: string;
  whatsNewShownFor: string;
  daemonStartedAt: string;
}

export const S: PanelState = {
  tasks: [],
  detail: null,
  selected: DIRECT ? pageQuery.get('task') : null,
  daemonError: '',
  acting: false,
  showArchived: false,
  timer: undefined,
  scopeId: '',
  panelMode: 'host_tree',
  hostName: '让我看看',
  conversations: [],
  ready: false,
  receivedSnapshot: false,
  polling: false,
  nudgeTimer: undefined,
  nudgeAgain: false,
  copiedFor: '',
  copiedConvId: '',
  wantComposerFocus: false,
  lastCanChat: false,
  lastAutoExpandedTask: null,
  directHost: DIRECT ? (pageQuery.get('host') ?? '') : '',
  followConvId: DIRECT ? (pageQuery.get('conversationId') ?? '') : '',
  followedConvId: '',
  chain: Promise.resolve(),
  toastTimer: undefined,
  convCopyTimer: undefined,
  copyTimer: undefined,
  menuFor: null,
  modelPopFor: null,
  modelPopAnchor: null,
  modelPopData: null,
  modelPopBusy: false,
  onboarding: null,
  guideHelper: '',
  guideExpanded: false,
  setupBootChecked: false,
  wizardOpen: false,
  update: null,
  updateStarting: false,
  upgradingTo: '',
  upgradeStartedAt: 0,
  upgradeOldStartedAt: '',
  whatsNewShownFor: '',
  daemonStartedAt: '',
};

export const GROUPS = ['需关注', '干活中', '待命'] as const;

export function groupOf(t: TaskView): string {
  if (t.archived) return '已归档';
  if (t.stalled_warning || ['failed', 'quota_exhausted', 'paused_round_limit'].includes(t.state)) return '需关注';
  if (ACTIVE.includes(t.state)) return '干活中';
  return '待命';
}

export function defaultSelection(): string | null {
  for (const g of [...GROUPS, '已归档']) {
    const hit = S.tasks.find((t) => groupOf(t) === g);
    if (hit) return hit.task_id;
  }
  return null;
}

const norm = (p: string): string => p.replace(/[\\/]+$/, '').toLowerCase();

export const siblingsRunning = (task: TaskView): TaskView[] =>
  S.tasks.filter((t) => t.task_id !== task.task_id && !t.archived && ACTIVE.includes(t.state) && norm(t.cwd) === norm(task.cwd));
