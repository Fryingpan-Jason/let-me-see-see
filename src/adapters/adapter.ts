// 蓝图 #13 · Layer 3：三家 CLI 共同遵守的插座标准，带代际号 generation 防旧进程迟到捣乱。
// 允许导入：../shared/types.js。
//
// 适配器只管跟官方 CLI 说 JSON 话，通过回调向上报事件；绝不导入 store / core。

import type { AttachSpec, HarnessType, TranscriptMessage } from '../shared/types.js';

export interface AdapterCallbacks {
  onSessionReady(generation: number, sessionId: string): void;
  onTextDelta(generation: number, text: string): void;
  onActivity(generation: number, summary: string, toolName?: string, status?: 'started' | 'completed' | 'failed', detail?: string): void;
  onFileTouched(generation: number, normalizedPath: string): void;
  onTurnCompleted(generation: number, finalText: string): void;
  onQuotaExhausted(generation: number, reason: string): void;
  onProcessExited(generation: number, exitCode: number | null, expected: boolean, stderrTail?: string): void;
}

export interface RunningSessionHandle {
  readonly generation: number;
  readonly pid: number | undefined;
  markExpectedExit(): void; // 主动关闭前标记，防退出回调误报崩溃
  sendTurn(prompt: string): Promise<void>;
  interrupt(): Promise<void>;
  closeGracefully(): Promise<void>;
  forceKill(): Promise<void>;
}

export interface StartSessionOpts {
  cwd: string;
  profileDir?: string;
  model?: string;
  effort?: string; // 推理强度；适配器按各家方式透传，不支持的安全忽略
  resumeSessionId?: string | null;
  initialPrompt: string;
  agyDisableDefaultCustomizations?: boolean;
}

export interface HarnessAdapter {
  readonly harness: HarnessType;
  readonly supportsMultiProfile: boolean;
  startSession(opts: StartSessionOpts, generation: number, callbacks: AdapterCallbacks): Promise<RunningSessionHandle>;
  readHistory(opts: { cwd: string; sessionId: string; profileDir?: string }): Promise<TranscriptMessage[]>;
  buildAttachSpec(opts: { taskId: string; cwd: string; sessionId: string; profileDir?: string }): AttachSpec;
}

/** 倒序找最后一条含非空 text 块的 assistant 消息（绕开 Claude 独立 thinking 块与 /compact 命令回执）。 */
export function extractLatestAssistantText(messages: TranscriptMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'assistant') continue;
    const text = m.blocks
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();
    if (text !== '') return text;
  }
  return null;
}
