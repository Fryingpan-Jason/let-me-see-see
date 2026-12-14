// Layer 4：面板时间线与交还包的纯逻辑（无 I/O、无状态）——把适配器回调和事件日志折算成“指令 → 过程 → 结论”。
// 允许导入：../shared/types.js、../shared/protocol-utils.js。

import type { HandbackPackage, HubEvent, HubEventType, PanelTurnItem, TaskRecord, TurnActor, TurnOutcome, TurnStep } from '../shared/types.js';
import { truncateText } from '../shared/protocol-utils.js';

export const MAX_TIMELINE_TURNS = 100;
export const MAX_LIVE_STEPS = 200;
/** 每个回合结束事件里落盘的步骤上限（控制 events.jsonl 体积）。 */
export const MAX_PERSISTED_STEPS = 40;
const MAX_STREAMING_CHARS = 20_000;
const STEP_SUMMARY_CHARS = 160;
const MAX_LIVE_THINKING_CHARS = 8000;
const MAX_PERSISTED_THINKING_CHARS = 2000;
/** 人类原话再长，最后一轮子代理回复也至少保留这么多字。 */
const MIN_LAST_FINAL_CHARS = 500;
/** 预算用尽时改动文件清单至少保留的条数。 */
const MIN_DIFF_FILES = 20;

/** 能结束一个回合的事件类型。 */
const TURN_END_TYPES: ReadonlySet<HubEventType> = new Set([
  'turn_completed',
  'turn_failed',
  'round_limit_reached',
  'quota_exhausted',
  'interrupted_by_restart',
  'interrupted_by_stop',
  'user_takeover',
  'user_detached',
  'failed',
]);
const INTERRUPTING_TYPES: ReadonlySet<HubEventType> = new Set(['interrupted_by_restart', 'interrupted_by_stop', 'user_takeover', 'user_detached']);

export function newTurn(items: PanelTurnItem[], actor: TurnActor, prompt: string, at: string): PanelTurnItem {
  const last = items.at(-1);
  const num = last ? Number(last.id.slice('turn-'.length)) + 1 : 1;
  const turn: PanelTurnItem = {
    id: `turn-${num}`,
    actor,
    prompt,
    steps: [],
    streamingText: '',
    finalText: '',
    files: [],
    startedAt: at,
    completedAt: null,
    interrupted: false,
  };
  items.push(turn);
  if (items.length > MAX_TIMELINE_TURNS) items.splice(0, items.length - MAX_TIMELINE_TURNS);
  return turn;
}

export function appendStream(turn: PanelTurnItem, text: string): void {
  turn.streamingText = (turn.streamingText + text).slice(-MAX_STREAMING_CHARS);
}

export function appendThinking(turn: PanelTurnItem, text: string): void {
  turn.thinking = ((turn.thinking ?? '') + text).slice(-MAX_LIVE_THINKING_CHARS);
}

/** 完成 / 失败回执优先合并进对应的“进行中”步骤（Claude 的回执不带工具名，就合并到最近一条）。 */
export function appendStep(turn: PanelTurnItem, step: TurnStep): void {
  if (step.status !== 'started') {
    for (let i = turn.steps.length - 1; i >= 0; i--) {
      const s = turn.steps[i]!;
      if (s.status !== 'started' || (step.toolName !== undefined && s.toolName !== step.toolName)) continue;
      s.status = step.status;
      return;
    }
  }
  turn.steps.push({ ...step, summary: truncateText(step.summary, STEP_SUMMARY_CHARS).text });
  if (turn.steps.length > MAX_LIVE_STEPS) turn.steps.splice(0, turn.steps.length - MAX_LIVE_STEPS);
}

export function addTurnFiles(turn: PanelTurnItem, files: Iterable<string>): void {
  turn.files = [...new Set([...turn.files, ...files])];
}

export function closeTurn(
  turn: PanelTurnItem,
  at: string,
  result: { finalText?: string; interrupted?: boolean; error?: string; outcome?: TurnOutcome },
): void {
  turn.completedAt = at;
  turn.finalText = result.finalText ?? turn.streamingText;
  turn.streamingText = '';
  turn.interrupted = result.interrupted ?? false;
  if (result.error !== undefined) turn.error = result.error;
  if (result.outcome !== undefined) turn.outcome = result.outcome;
}

/** 回合结束事件要附带的字段：重启后靠它们把时间线回填出来。 */
export function turnEventFields(turn: PanelTurnItem): Pick<HubEvent, 'actor' | 'userText' | 'files' | 'steps' | 'thinking' | 'turnStartedAt'> {
  return {
    actor: turn.actor,
    userText: turn.prompt,
    turnStartedAt: turn.startedAt,
    ...(turn.files.length > 0 ? { files: turn.files } : {}),
    ...(turn.thinking ? { thinking: turn.thinking.slice(-MAX_PERSISTED_THINKING_CHARS) } : {}),
    ...(turn.steps.length > 0 ? { steps: turn.steps.slice(-MAX_PERSISTED_STEPS) } : {}),
  };
}

/** Daemon 重启后按事件日志回填时间线；事件已被裁剪时用任务卡片兜底出最后一轮。 */
export function rebuildTimeline(task: TaskRecord, events: HubEvent[]): PanelTurnItem[] {
  const items: PanelTurnItem[] = [];
  let open: PanelTurnItem | null = null; // 已发出、还没看到结束事件的人类回合
  for (const e of events) {
    if (e.type === 'human_message') {
      open = newTurn(items, 'human', e.userText ?? '', e.timestamp);
      continue;
    }
    if (!TURN_END_TYPES.has(e.type)) continue;
    const human = e.actor === 'human';
    if (!human && e.userText === undefined) continue; // 没打断任何回合的接手事件等
    const turn: PanelTurnItem = human && open ? open : newTurn(items, human ? 'human' : 'orchestrator', e.userText ?? '', e.turnStartedAt ?? e.timestamp);
    if (human) open = null;
    turn.steps = e.steps ?? [];
    if (e.thinking !== undefined) turn.thinking = e.thinking;
    addTurnFiles(turn, e.files ?? []);
    closeTurn(turn, e.timestamp, {
      finalText: e.replyText ?? '',
      interrupted: INTERRUPTING_TYPES.has(e.type),
      ...(e.error !== undefined ? { error: e.error } : {}),
      ...(e.outcome !== undefined ? { outcome: e.outcome } : {}),
    });
  }
  if (items.length === 0 && task.lastTurnSummary !== '') {
    const turn = newTurn(items, 'orchestrator', task.initialPrompt ?? task.lastPrompt, task.createdAt);
    closeTurn(turn, task.lastActivityAt, { finalText: task.lastTurnSummary });
  }
  return items;
}

/** 从接管起点之后的事件里切出“人类原话 → 子代理最终回复 → 改动文件”。 */
export function sliceHumanTurns(events: HubEvent[]): HandbackPackage['humanTurns'] {
  const out: HandbackPackage['humanTurns'] = [];
  let open: HandbackPackage['humanTurns'][number] | null = null;
  for (const e of events) {
    if (e.type === 'human_message') {
      open = { text: e.userText ?? '', childFinal: '', files: [] };
      out.push(open);
      continue;
    }
    if (!open || e.actor !== 'human' || !TURN_END_TYPES.has(e.type)) continue;
    const note = e.error !== undefined ? `（这一轮没有完成：${e.error}）` : '';
    open.childFinal = [note, e.replyText ?? ''].filter(Boolean).join('\n');
    open.files = e.files ?? [];
    open = null;
  }
  if (open) open.childFinal = '（这一轮没有完成）';
  return out;
}

/** 时间线里第一条主控还没同步到的人类回合；没有则 null。 */
export function firstUnsyncedTurnId(turns: PanelTurnItem[], unsyncedTurns: number): string | null {
  if (unsyncedTurns <= 0) return null;
  const human = turns.filter((t) => t.actor === 'human');
  return (human.at(-unsyncedTurns) ?? human[0])?.id ?? null;
}

/**
 * 「同步给主控」的文字版（交还包 HandbackPackage 唯一的文字形态；JSON 形态见 daemon/http-views 的 humanChatView）：
 * 以用户口吻写，主控据此继续、不用再 wait。fallbackReply：这段没有面板私聊时（停下后直接同步、或在原生终端里聊的）用它交代结论。
 */
export function buildSyncMessage(task: Pick<TaskRecord, 'id' | 'name'>, pkg: HandbackPackage, fallbackReply: string): string {
  const lines = [`【让我看看 同步】#${task.id}「${task.name}」（task_id=${task.id}，无需再 wait）`];
  if (pkg.humanNote) lines.push(`备注：${pkg.humanNote}`);
  if (pkg.humanTurns.length > 0) for (const t of pkg.humanTurns) lines.push('', `我：${t.text}`, `它：${t.childFinal || '（没有回复）'}`);
  else lines.push('', `面板里没有新对话。它最近的结论：${fallbackReply || '（没有）'}`);
  lines.push('', `改动：${pkg.workspaceDiff.length > 0 ? pkg.workspaceDiff.join('、') : '无'}`);
  const notes = [
    pkg.interruptedMidTurn ? '中途被叫停，原任务可能没做完' : '',
    pkg.completeness !== 'complete' ? '记录可能不完整，请核对工作区' : '',
    pkg.truncated ? '内容过长已截断，全文用 transcript 查' : '',
  ].filter(Boolean);
  if (notes.length > 0) lines.push(`注意：${notes.join('；')}`);
  return lines.join('\n');
}

/**
 * 按预算裁剪交还包。优先级：人类原话（逐字，绝不裁）> 每轮子代理最终回复（新的优先）> 改动文件清单。
 */
export function fitHandbackBudget(pkg: HandbackPackage, budget: number): HandbackPackage {
  let left = budget - pkg.humanTurns.reduce((n, t) => n + t.text.length, 0);
  let truncated = pkg.truncated ?? false;
  const humanTurns = pkg.humanTurns.map((t) => ({ ...t, files: [...t.files] }));

  for (let i = humanTurns.length - 1; i >= 0; i--) {
    const t = humanTurns[i]!;
    const allow = Math.max(left, i === humanTurns.length - 1 ? MIN_LAST_FINAL_CHARS : 0);
    const cut = truncateText(t.childFinal, Math.max(0, allow));
    if (cut.truncated) truncated = true;
    t.childFinal = cut.text;
    left -= cut.text.length;
  }

  const fit = (files: string[], floor: number): string[] => {
    const kept: string[] = [];
    for (const f of files) {
      if (kept.length >= floor && left < f.length) break;
      kept.push(f);
      left -= f.length;
    }
    if (kept.length < files.length) truncated = true;
    return kept;
  };
  const workspaceDiff = fit(pkg.workspaceDiff, MIN_DIFF_FILES);
  for (const t of humanTurns) t.files = fit(t.files, 0);

  return { ...pkg, humanTurns, workspaceDiff, ...(truncated ? { truncated: true } : {}) };
}
