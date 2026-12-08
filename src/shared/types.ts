// 蓝图 #1 · Layer 0：全仓数据结构与消息格式字典（前后端与 CLI 共用）。
// 允许导入：无。

export type HarnessType = 'claude' | 'codex' | 'agy';

export const HARNESS_TYPES: readonly HarnessType[] = ['claude', 'codex', 'agy'];

export type TaskState =
  | 'starting'
  | 'working'
  | 'idle'
  | 'paused_round_limit'
  | 'quota_exhausted'
  | 'handing_off'
  | 'takeover'
  | 'takeover_done'
  | 'detached'
  | 'failed';

export type HubEventType =
  | 'turn_completed'
  | 'turn_failed'
  | 'handback_completed'
  | 'user_takeover'
  | 'user_detached'
  | 'claimed'
  | 'watchdog_timeout'
  | 'round_limit_reached'
  | 'quota_exhausted'
  | 'interrupted_by_restart'
  | 'interrupted_by_stop'
  | 'resumed_by_user'
  | 'failed';

export interface TaskRecord {
  id: string; // 纯数字字符串，如 "1"（展示时拼 "#1"）
  name: string; // 可读短名，如 "codex-review"
  harness: HarnessType;
  profile: string; // 默认 "default"
  cwd: string;
  model?: string;
  effort?: string; // 推理强度（如 low / medium / high / xhigh / max），各家按自己的方式透传
  sessionId: string | null; // 官方 session_id / thread_id
  ownerToken: string;
  ownerLabel?: string;
  parentTaskId: string | null;
  state: TaskState;
  detachMode: boolean; // handing_off / takeover 退出后的目标态标记
  stalledWarning: boolean; // 看门狗告警标记（不改变 working 状态）
  autoRounds: number; // 无人值守连续往返轮数
  lastPrompt: string; // 供 quota_exhausted [重试] 原样重发
  lastTurnSummary: string;
  lastError?: string;
  touchedFiles: string[];
  possibleConflicts: string[];
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
}

export interface HubEvent {
  seq: number; // 全局单调递增
  taskId: string; // 纯数字字符串 "1"
  ownerToken: string;
  type: HubEventType;
  timestamp: string;
  replyText?: string;
  truncated?: boolean;
  humanNote?: string;
  conflictFiles?: string[];
  error?: string;
}

export interface HarnessProfile {
  configDir?: string;
}

export interface HubConfig {
  port: number; // 默认 43900
  authWrapperPrompt: string; // 限定范围授权包装语（网页可改）
  watchdogMinutes: number; // 默认 5
  autoRoundLimit: number; // 默认 6
  idleRecycleMinutes: number; // 默认 10
  defaultWaitTimeoutSec: number; // 暂定 45
  handoffInterruptTimeoutSec: number; // 默认 10
  attachConnectTimeoutSec: number; // 默认 30
  maxWaitTextChars: number; // 默认 8000
  eventRetentionMaxTotal: number; // 全局保留条数上限，默认 5000
  eventRetentionDays: number; // 全局保留天数上限，默认 7
  agyDisableDefaultCustomizations: boolean; // 默认 false，待阶段 4 实测后定
  autoOpenUiOnSpawn: boolean; // 默认 false：派任务时若没有浏览器连着状态页，自动打开
  launchAtLogin: boolean; // 默认 false：开机自动静默启动（HKCU\...\Run 的 AgentHub 项）
  profiles: Record<HarnessType, Record<string, HarnessProfile>>;
}

export interface RuntimeInfo {
  pid: number;
  port: number;
  masterToken: string;
  startedAt: string;
}

export interface AttachSpec {
  taskId: string;
  cwd: string;
  exe: string; // 真实 .exe 绝对路径
  args: string[];
  envExtra: Record<string, string>; // 必含 AGENTHUB_CHILD="1"
}

// ---- 以下为蓝图 #1 TODO 补全项 ----

/** 统一后的会话历史块：三家官方读回接口的结果都折算成这一形状。 */
export type TranscriptBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_use'; toolName: string; detail?: string }
  | { type: 'tool_result'; toolName?: string; detail?: string; isError?: boolean }
  | { type: 'other'; detail?: string };

/** 一条会话消息（供 transcript 分页与 extractLatestAssistantText 使用）。 */
export interface TranscriptMessage {
  role: 'user' | 'assistant' | 'system';
  blocks: TranscriptBlock[];
  timestamp?: string;
}

/**
 * Daemon 经 WS /ws/ui 推给状态页的消息。
 * 暂定形状：S5/S6 实现 http-server 与 web/ 时按需细化，变更须同步评审包。
 */
export type UiStreamMessage =
  | { kind: 'task_updated'; task: TaskRecord }
  | { kind: 'hub_event'; event: HubEvent }
  | {
      kind: 'activity';
      taskId: string;
      summary: string;
      toolName?: string;
      status?: 'started' | 'completed' | 'failed';
      detail?: string;
      timestamp: string;
    }
  | { kind: 'text_delta'; taskId: string; text: string };

/** 首轮注入的限定授权包装语默认值（decisions.md 2026-12-06 第 17 行）。 */
export const DEFAULT_AUTH_WRAPPER_PROMPT = [
  '【AgentHub 授权范围】你是由主控代理派发的子代理，本轮以全自动模式运行。',
  '你只被授权：在当前工作目录内读写文件，以及执行常规本地命令（如构建、测试、查看状态），上述已授权范围内的操作无需再向用户口头请求确认。',
  '以下操作一律不得执行，须停下并在回复中说明原因与建议，交由主控决定：',
  'git 提交或推送、安装或卸载任何软件与依赖、发布或部署、任何付费操作、任何对外部系统不可逆的操作。',
].join('\n');

export const DEFAULT_CONFIG: HubConfig = {
  port: 43900,
  authWrapperPrompt: DEFAULT_AUTH_WRAPPER_PROMPT,
  watchdogMinutes: 5,
  autoRoundLimit: 6,
  idleRecycleMinutes: 10,
  defaultWaitTimeoutSec: 45,
  handoffInterruptTimeoutSec: 10,
  attachConnectTimeoutSec: 30,
  maxWaitTextChars: 8000,
  eventRetentionMaxTotal: 5000,
  eventRetentionDays: 7,
  agyDisableDefaultCustomizations: false,
  autoOpenUiOnSpawn: false,
  launchAtLogin: false,
  profiles: {
    claude: { default: {} },
    codex: { default: {} },
    agy: { default: {} },
  },
};
