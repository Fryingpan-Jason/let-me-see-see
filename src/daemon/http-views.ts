// Layer 5：对外 JSON 视图——把内部记录转成 snake_case 契约，并脱敏（绝不带 owner_token）。
// 允许导入：../shared/types.js、../shared/harnesses.js、../shared/model-catalog.js、../infra/security.js、../core/task-manager.js（仅类型）。
//
// - 纯函数，无状态；REST 路由、面板动作与 WebSocket 推送共用同一份视图，字段形状只在这里定义。
// - taskView 只在记录里本来带 ownerToken 时才附 owner_group（令牌的不可逆分组号），不会把令牌本身送出去。

import type { ConfigCheck, HandbackPackage, HubEvent, PanelTurnItem, TaskRecord, UiStreamMessage } from '../shared/types.js';
import { HARNESSES, isHarnessId } from '../shared/harnesses.js';
import { formatDisplayModel } from '../shared/model-catalog.js';
import { ownerGroupOf } from '../infra/security.js';
import type { ModelOptions } from '../core/task-manager.js';

const PROMPT_PREVIEW_CHARS = 120;

export function currentModelView(c: ModelOptions['current']): Record<string, unknown> {
  return { model: c.model, display_model: c.displayModel, effort: c.effort, fast: c.fast };
}

export function taskView(
  t: TaskRecord | Omit<TaskRecord, 'ownerToken'>,
  enabledHarnesses?: readonly string[],
): Record<string, unknown> {
  let available = true;
  let unavailableReason: string | null = null;
  if (!isHarnessId(t.harness)) {
    available = false;
    unavailableReason = `不支持的子代理类型：${t.harness}`;
  } else if (enabledHarnesses && !enabledHarnesses.includes(t.harness)) {
    available = false;
    unavailableReason = `${HARNESSES[t.harness].displayName} 当前未启用（在设置 →「接入与子代理」中开启）`;
  }
  return {
    task_id: t.id,
    display_id: `#${t.id}`,
    name: t.name,
    harness: t.harness,
    available,
    unavailable_reason: unavailableReason,
    profile: t.profile,
    cwd: t.cwd,
    model: t.model ?? null,
    effort: t.effort ?? null,
    fast: t.fast === true,
    resolved_model: t.resolvedModel ?? null,
    display_model: t.displayModel ?? (t.resolvedModel ? formatDisplayModel(t.harness, t.resolvedModel) : null),
    resolved_effort: t.resolvedEffort ?? null,
    resolved_fast: t.resolvedFast ?? null,
    strict_config: t.strictConfig === true,
    read_only: t.readOnly === true,
    config_check: t.configCheck ? configCheckView(t.configCheck) : null,
    master_host: t.masterHost ?? null,
    conversation_id: t.conversationId ?? null,
    conversation_title: t.conversationTitle ?? null,
    ...('ownerToken' in t && typeof t.ownerToken === 'string' ? { owner_group: ownerGroupOf(t.ownerToken) } : {}),
    unsynced_human_turns: t.unsyncedHumanTurns ?? 0,
    state: t.state,
    session_id: t.sessionId,
    owner_label: t.ownerLabel ?? null,
    parent_task_id: t.parentTaskId,
    detach_mode: t.detachMode,
    stalled_warning: t.stalledWarning,
    auto_rounds: t.autoRounds,
    takeover_channel: t.takeoverChannel ?? null,
    interrupted_mid_turn: t.interruptedMidTurn === true,
    archived: t.archived === true,
    initial_prompt_preview: (t.initialPrompt ?? '').slice(0, PROMPT_PREVIEW_CHARS),
    last_turn_summary: t.lastTurnSummary,
    last_error: t.lastError ?? null,
    touched_files_count: t.touchedFiles.length,
    touched_files: t.touchedFiles,
    possible_conflicts: t.possibleConflicts,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
    last_activity_at: t.lastActivityAt,
  };
}

function configCheckView(c: ConfigCheck): Record<string, unknown> {
  return {
    status: c.status,
    requested_model: c.requestedModel ?? null,
    requested_effort: c.requestedEffort ?? null,
    actual_model: c.actualModel ?? null,
    actual_effort: c.actualEffort ?? null,
    detail: c.detail ?? null,
  };
}

export function eventView(e: HubEvent): Record<string, unknown> {
  return {
    seq: e.seq,
    task_id: e.taskId,
    display_id: `#${e.taskId}`,
    type: e.type,
    timestamp: e.timestamp,
    ...(e.replyText !== undefined ? { reply_text: e.replyText } : {}),
    ...(e.truncated ? { truncated: true } : {}),
    ...(e.humanNote !== undefined ? { human_note: e.humanNote } : {}),
    ...(e.conflictFiles !== undefined ? { conflict_files: e.conflictFiles } : {}),
    ...(e.error !== undefined ? { error: e.error } : {}),
    ...(e.outcome !== undefined ? { outcome: e.outcome } : {}),
    // userText / steps 只供时间线回填，不进事件视图（免得主控把自己的指令又读一遍）
    ...(e.actor !== undefined ? { actor: e.actor } : {}),
    ...(e.files !== undefined ? { files: e.files } : {}),
    ...(e.handbackId !== undefined ? { handback_id: e.handbackId } : {}),
    ...(e.handbackPackage !== undefined ? { handback_package: handbackView(e.handbackPackage) } : {}),
  };
}

/** 面板私聊给主控看的 JSON 形态（reply 带的 unsynced_human_chat 与交还包共用这一份字段）。 */
export function humanChatView(p: HandbackPackage): Record<string, unknown> {
  return {
    interrupted_mid_turn: p.interruptedMidTurn,
    ...(p.humanNote !== undefined ? { human_note: p.humanNote } : {}),
    human_turns: p.humanTurns.map((t) => ({ text: t.text, child_final: t.childFinal, files: t.files })),
    workspace_diff: p.workspaceDiff,
    ...(p.truncated ? { truncated: true } : {}),
  };
}

/** 交还包 = 面板私聊 + 交还编号、完整度与历史起点。 */
export function handbackView(p: HandbackPackage): Record<string, unknown> {
  return {
    handback_id: p.handbackId,
    completeness: p.completeness,
    ...humanChatView(p),
    transcript_ref: { task_id: p.transcriptRef.taskId, from_seq: p.transcriptRef.fromSeq },
  };
}

export function turnView(t: PanelTurnItem): Record<string, unknown> {
  return {
    id: t.id,
    actor: t.actor,
    prompt: t.prompt,
    ...(t.inputImages ? { has_input_images: true } : {}),
    steps: t.steps.map((s) => ({ tool_name: s.toolName ?? null, summary: s.summary, status: s.status, at: s.at })),
    streaming_text: t.streamingText,
    final_text: t.finalText,
    thinking: t.thinking ?? '',
    files: t.files,
    started_at: t.startedAt,
    completed_at: t.completedAt,
    interrupted: t.interrupted,
    error: t.error ?? null,
    outcome: t.outcome ?? null,
  };
}

/** 推给浏览器的状态页消息：task_updated / hub_event 一律经视图脱敏（绝不带 owner_token）。 */
export function uiView(msg: UiStreamMessage, enabledHarnesses?: readonly string[]): Record<string, unknown> {
  switch (msg.kind) {
    case 'task_updated':
      return { kind: 'task_updated', task: taskView(msg.task, enabledHarnesses) };
    case 'task_deleted':
      return { kind: 'task_deleted', task_id: msg.taskId };
    case 'hub_event':
      return { kind: 'hub_event', event: eventView(msg.event) };
    case 'activity':
      return {
        kind: 'activity',
        task_id: msg.taskId,
        summary: msg.summary,
        tool_name: msg.toolName ?? null,
        status: msg.status ?? null,
        detail: msg.detail ?? null,
        timestamp: msg.timestamp,
      };
    case 'text_delta':
      return { kind: 'text_delta', task_id: msg.taskId, text: msg.text };
  }
}
