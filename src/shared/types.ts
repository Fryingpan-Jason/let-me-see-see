// Layer 0：全仓数据结构与消息格式字典（前后端与 CLI 共用）。
// 允许导入：./harnesses.js。

import { HARNESS_IDS, type HarnessId } from './harnesses.js';

export type HarnessType = HarnessId;

export const HARNESS_TYPES: readonly HarnessType[] = HARNESS_IDS;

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
  | 'human_message' // 面板接管时用户发给子代理的一句话
  | 'failed';

/**
 * 回合怎么结束的（只看客户端怎么返回，不判断任务目标是否达成，那仍由主控判断）：
 * success 正常返回；error 客户端明确报错；cancelled 被取消 / 打断；incomplete 撞上长度或轮数上限等没写完；unknown 认不出。
 * 只附在适配器上报的回合结束事件（turn_completed / round_limit_reached）上；turn_failed、quota_exhausted 的事件类型本身已说明结果。
 */
export type TurnOutcome = 'success' | 'error' | 'cancelled' | 'incomplete' | 'unknown';

/**
 * 指定的模型 / 思考强度有没有生效（目前只有 agy 核实：它的模型是会话建好后另行设置的）。
 * ok 回报值与请求一致；mismatch 回报值不同；rejected 客户端拒绝了设置；unverified 设置没报错但客户端没回报实际值。
 */
export interface ConfigCheck {
  status: 'ok' | 'mismatch' | 'rejected' | 'unverified';
  requestedModel?: string;
  requestedEffort?: string;
  actualModel?: string;
  actualEffort?: string;
  detail?: string;
}

export type TurnActor = 'orchestrator' | 'human';
export type EventActor = TurnActor | 'subagent';
/** 用户怎么接手的：侧边面板直接聊，或弹原生终端（逃生口）。 */
export type TakeoverChannel = 'panel' | 'terminal';

/** 回合里的一步工具调用。 */
export interface TurnStep {
  toolName?: string;
  summary: string;
  status: 'started' | 'completed' | 'failed';
  at: string;
}

/** 面板时间线的一轮：指令 → 执行过程 → 最终输出。 */
export interface PanelTurnItem {
  id: string; // "turn-1"…，任务内递增
  actor: TurnActor;
  prompt: string;
  inputImages?: string; // 仅内存中的会话图片引用，面板按需取图
  steps: TurnStep[];
  streamingText: string; // 进行中的流式文本；结束后清空
  finalText: string;
  thinking?: string; // 适配器给出的推理摘要（只供界面折叠展示，不进主控）
  files: string[];
  startedAt: string;
  completedAt: string | null;
  interrupted: boolean;
  error?: string;
  outcome?: TurnOutcome; // 旧事件回填出来的回合没有
}

/** 交还给主控的分层带预算数据包。 */
export interface HandbackPackage {
  handbackId: string;
  /** complete：按事件流精确切出；best_effort：靠官方历史读回；possibly_incomplete：读不全或来源不明。 */
  completeness: 'complete' | 'best_effort' | 'possibly_incomplete';
  interruptedMidTurn: boolean;
  humanNote?: string;
  humanTurns: Array<{ text: string; childFinal: string; files: string[] }>;
  workspaceDiff: string[];
  transcriptRef: { taskId: string; fromSeq: number };
  truncated?: boolean;
}

export interface TaskRecord {
  id: string; // 纯数字字符串，如 "1"（展示时拼 "#1"）
  name: string; // 可读短名，如 "codex-review"
  harness: HarnessType;
  profile: string; // 默认 "default"
  cwd: string;
  model?: string;
  effort?: string; // 推理强度（如 low / medium / high / xhigh / max），各家按自己的方式透传
  fast?: boolean; // 请求的 fast 档（默认 false；目前只有 Codex 支持）
  resolvedModel?: string; // CLI 运行时上报的真实模型 ID
  displayModel?: string; // 它的人类可读显示名
  resolvedEffort?: string;
  resolvedFast?: boolean;
  /** 严格模式：指定的模型 / 强度被拒或回报不一致时不发送任务（默认关；目前只对 agy 生效）。 */
  strictConfig?: boolean;
  /** 创建任务时固定，旧任务缺省沿用原有写权限。 */
  readOnly?: boolean;
  /** 最近一次启动进程时的配置核实结果；没指定模型 / 强度或该家不核实时没有。 */
  configCheck?: ConfigCheck;
  masterHost?: string; // 派发它的主控（按 MCP clientInfo 识别：antigravity / claude / codex…）
  masterSessionId?: string;
  conversationId?: string; // 宿主原生对话 ID（用于确定性归组，不靠模型手动传 owner_token）
  conversationTitle?: string; // 宿主对话可读标题（用于面板树状展示）
  /** 面板里还没同步给主控的私聊起点（全局事件号）；null / 缺省 = 没有。 */
  unsyncedHumanFromSeq?: number | null;
  unsyncedHumanTurns?: number;
  nativeArchived?: boolean; // 原生 CLI 那边也归档了：续聊前要先取消
  sessionId: string | null; // 官方 session_id / thread_id
  ownerToken: string;
  ownerLabel?: string;
  parentTaskId: string | null;
  state: TaskState;
  detachMode: boolean; // handing_off / takeover 退出后的目标态标记
  stalledWarning: boolean; // 看门狗告警标记（不改变 working 状态）
  autoRounds: number; // 无人值守连续往返轮数
  lastAttachments?: string[]; // 重试时只从工作目录重新校验路径，不持久化图片字节
  initialPrompt?: string; // 首轮原始指令（不含授权包装语）
  takeoverChannel?: TakeoverChannel | null;
  takeoverStartSeq?: number | null; // 接手起点的全局事件号，交还时从这里往后切
  terminalUsed?: boolean; // 本次接手动用过原生终端（那部分对话事件流里没有）
  interruptedMidTurn?: boolean; // 接手时打断了进行中的回合
  archived?: boolean; // 仅影响面板分组；任务本身没有终点
  lastHandbackId?: string | null;
  lastPrompt: string; // 主控指令原文，供时间线和限额重试使用
  retryAuthWrapper?: string; // 首轮派发时的授权语，旧任务或未启用时缺省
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
  outcome?: TurnOutcome; // 见 TurnOutcome；旧事件没有
  actor?: EventActor; // 'human' 的事件是面板私聊过程，不推给主控的 wait
  userText?: string; // 该回合的指令原文（时间线回填用，不进对外事件视图）
  turnStartedAt?: string;
  thinking?: string; // 时间线回填用，不进对外事件视图
  steps?: TurnStep[];
  files?: string[];
  handbackId?: string;
  handbackPackage?: HandbackPackage;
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
  launchAtLogin: boolean; // 默认 false：开机自动静默启动（HKCU\...\Run 的 let-me-see-see 项）
  autoCheckUpdates: boolean; // 默认 true：每 24 小时静默检查一次 GitHub Releases 新版本
  enabledHarnesses: HarnessType[]; // 当前已启用的子代理 Harness 列表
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
  envExtra: Record<string, string>; // 必含 LMSS_CHILD="1"
}

// ---- 会话历史、界面推送与默认配置 ----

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
 * 推送给界面的消息。
 */
export type UiStreamMessage =
  | { kind: 'task_updated'; task: TaskRecord }
  | { kind: 'task_deleted'; taskId: string }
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

/** 首轮注入的限定授权包装语默认值。 */
export const DEFAULT_AUTH_WRAPPER_PROMPT = [
  'You are a subagent invoked through LMSS. You must not invoke LMSS yourself, directly or indirectly.',
  'You may read and write within the working directory and run routine local commands (build, test, inspect) without further confirmation.',
  'Stop and report to the controller before commits, pushes, installs, uninstalls, releases, deployments, paid actions or irreversible external actions.',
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
  autoCheckUpdates: true,
  enabledHarnesses: [...HARNESS_IDS],
  profiles: {
    claude: { default: {} },
    codex: { default: {} },
    agy: { default: {} },
  },
};

/** 某个 Harness 可切换到的一款模型。 */
export interface ModelOption {
  id: string;
  label: string;
  efforts: string[];
  /** 官方或内建的一句话用途说明（例如 Codex models_cache.json 的 description）。 */
  description?: string;
  /** 官方排序优先级（越小越靠前）。 */
  priority?: number;
}

/** 单个 Harness 持久化进本地缓存的模型清单。 */
export interface CachedHarnessModels {
  models: ModelOption[];
  updatedAt: string;
}

/** 各已启用 Harness 当前可见模型快照（供 Daemon /api/models 与 MCP 动态拼进 spawn 描述）。 */
export type ModelCatalogSnapshot = Partial<Record<HarnessType, ModelOption[]>>;
