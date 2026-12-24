// Layer 3：跟官方 claude.exe 讲 stream-json，并用官方 Agent SDK 读回原生终端里聊出来的结论。
// 允许导入：./adapter.js、../shared/*、../infra/job-object.js、../infra/win-process.js、
//           @anthropic-ai/claude-agent-sdk、node:crypto、node:child_process。
//
// 关键约束：
// - 绝不修改 process.env；子进程环境一律 buildCleanChildEnv 构造副本。
// - 主动 interrupt 后关进程退出码为 1，属正常（由 markExpectedExit 区分）。

import { randomUUID } from 'node:crypto';
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AttachSpec, TranscriptBlock, TranscriptMessage, TurnOutcome } from '../shared/types.js';
import { normalizeWinPath } from '../shared/paths.js';
import { buildCleanChildEnv, createLineSplitter, safeParseJsonLine, truncateText } from '../shared/protocol-utils.js';
import { spawnInJob } from '../infra/job-object.js';
import { resolveRealExe, type ExeLookupEnv } from '../infra/win-process.js';
import { deliveryPrompt, type AdapterCallbacks, type InputImage, type HarnessAdapter, type RunningSessionHandle, type StartSessionOpts } from './adapter.js';

const STDERR_TAIL_CHARS = 4000;
const GRACEFUL_CLOSE_WAIT_MS = 5000;
const ACTIVITY_DETAIL_CHARS = 300;

/** 会改动文件的内置工具（用于“改动文件 / 可能冲突”统计；只读工具不计）。 */
const FILE_WRITING_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/** 只取工具的操作对象或说明，别把命令参数、文件正文和替换内容写进时间线。 */
function activitySummary(name: string, input: Record<string, unknown> | undefined): string {
  const target = name === 'Read' || FILE_WRITING_TOOLS.has(name)
    ? input?.file_path ?? input?.notebook_path
    : name === 'Bash' || name === 'PowerShell' ? input?.description : undefined;
  if (typeof target === 'string' && target.trim()) return truncateText(target.trim(), ACTIVITY_DETAIL_CHARS).text;
  return '调用工具 ' + name;
}

/** 仅在 is_error 的结果里匹配，兜底识别包在普通回复中的额度用尽 / 过载（Claude #53461）。 */
const QUOTA_ERROR_RE = /usage limit|rate[ _-]?limit|\b429\b|overloaded|quota/i;
/** 成功结果只对独立的限额通知兜底，正文引用报错文案时照常交付。 */
const QUOTA_NOTICE_RE = /^(?:Claude (?:AI )?)?usage limit reached(?:\|\d+)?[.!]?$/i;

export function buildClaudeArgs(sessionId: string, resume: boolean, model?: string, effort?: string, name?: string, readOnly = false): string[] {
  const title = name?.replace(/^[-\s]+/, '').trim(); // 不让名字长得像参数
  return [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    ...(readOnly
      ? ['--restricted', '--tools', 'Read,Glob,Grep', '--disallowedTools', 'mcp__*', '--disable-slash-commands', '--permission-mode', 'dontAsk', '--permission-prompts', 'none']
      : ['--dangerously-skip-permissions']),
    ...(readOnly ? ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'] : []),
    '--forward-subagent-text',
    ...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []), // claude --help：low / medium / high / xhigh / max
    ...(title ? ['-n', title] : []),
  ];
}

export function userTurnLine(prompt: string, images: InputImage[] = []): string {
  const content = images.length ? [{ type: 'text', text: prompt }, ...images.map(({ mimeType, data }) =>
    ({ type: 'image', source: { type: 'base64', media_type: mimeType, data } }))] : prompt;
  return JSON.stringify({ type: 'user', message: { role: 'user', content } });
}

/**
 * 把 Claude stream-json 的每个对象翻译成适配器回调。纯逻辑、无 I/O，单测直接喂真实行。
 * 一个解析器对应一个进程（一个 generation）。
 */
export function createClaudeStreamParser(generation: number, cb: AdapterCallbacks, requested: { effort?: string } = {}): (obj: unknown) => void {
  let sessionReported = false;
  let turnText = '';
  let quotaReason: string | null = null;

  return (raw: unknown): void => {
    if (typeof raw !== 'object' || raw === null) return;
    const o = raw as Record<string, any>;
    switch (o.type) {
      case 'system':
        if (o.subtype === 'init' && typeof o.session_id === 'string' && !sessionReported) {
          sessionReported = true;
          cb.onSessionReady(generation, o.session_id);
          if (typeof o.model === 'string') {
            const effort = typeof o.effort === 'string' ? o.effort : requested.effort;
            cb.onRuntimeInfo?.(generation, {
              model: o.model,
              ...(effort ? { effort } : {}),
              ...(typeof o.fast_mode_state === 'string' ? { fast: o.fast_mode_state === 'on' } : {}),
            });
          }
        }
        return;
      case 'stream_event': {
        const ev = o.event;
        if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
          cb.onTextDelta(generation, ev.delta.text);
        } else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
          cb.onThinking?.(generation, ev.delta.thinking);
        }
        return;
      }
      case 'assistant':
        for (const block of contentBlocks(o.message)) {
          if (block.type === 'text' && typeof block.text === 'string') {
            turnText += block.text;
          } else if (block.type === 'tool_use' && typeof block.name === 'string') {
            const detail = truncateText(JSON.stringify(block.input ?? {}), ACTIVITY_DETAIL_CHARS).text;
            cb.onActivity(generation, activitySummary(block.name, block.input), block.name, 'started', detail);
            const file = block.input?.file_path ?? block.input?.notebook_path;
            if (FILE_WRITING_TOOLS.has(block.name) && typeof file === 'string' && file !== '') {
              cb.onFileTouched(generation, normalizeWinPath(file));
            }
          }
        }
        return;
      case 'user':
        for (const block of contentBlocks(o.message)) {
          if (block.type === 'tool_result') {
            cb.onActivity(generation, block.is_error ? '工具调用失败' : '工具调用完成', undefined, block.is_error ? 'failed' : 'completed');
          }
        }
        return;
      case 'rate_limit_event': {
        const info = o.rate_limit_info;
        if (info?.status === 'rejected') {
          quotaReason = `额度用尽（${info.rateLimitType ?? 'unknown'}${info.resetsAt ? `，重置于 ${new Date(info.resetsAt * 1000).toISOString()}` : ''}）`;
        }
        return;
      }
      case 'result': {
        const resultText = typeof o.result === 'string' ? o.result : '';
        const errorText = [resultText, ...(Array.isArray(o.errors) ? o.errors : [])].join(' ');
        if (quotaReason !== null || (o.is_error === true && QUOTA_ERROR_RE.test(errorText)) || QUOTA_NOTICE_RE.test(resultText.trim())) {
          cb.onQuotaExhausted(generation, quotaReason ?? truncateText(errorText.trim() || 'Claude 报告额度用尽或过载', 500).text);
        } else if (o.is_error === true) {
          const errs = Array.isArray(o.errors) && o.errors.length > 0 ? `：${o.errors.join('；')}` : '';
          const body = resultText || turnText;
          cb.onTurnCompleted(generation, `[Claude 回合以错误结束：${String(o.subtype ?? 'error')}${errs}]${body ? `\n${body}` : ''}`, claudeErrorOutcome(o.subtype));
        } else {
          cb.onTurnCompleted(generation, resultText !== '' ? resultText : turnText, o.subtype === undefined || o.subtype === 'success' ? 'success' : 'unknown');
        }
        turnText = '';
        quotaReason = null;
        return;
      }
      default:
        return; // control_response、未知类型：忽略
    }
  };
}

/** result 的错误 subtype：撞上轮数 / 预算上限（error_max_*）算没写完，其余算出错。 */
function claudeErrorOutcome(subtype: unknown): TurnOutcome {
  return typeof subtype === 'string' && subtype.startsWith('error_max_') ? 'incomplete' : 'error';
}

function contentBlocks(message: unknown): Array<Record<string, any>> {
  const content = (message as { content?: unknown } | null | undefined)?.content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? (content.filter((b) => typeof b === 'object' && b !== null) as Array<Record<string, any>>) : [];
}

export class ClaudeAdapter implements HarnessAdapter {
  public readonly harness = 'claude' as const;
  public readonly supportsMultiProfile = true;

  public async startSession(opts: StartSessionOpts, generation: number, cb: AdapterCallbacks): Promise<RunningSessionHandle> {
    const resume = typeof opts.resumeSessionId === 'string' && opts.resumeSessionId !== '';
    const sessionId = resume ? opts.resumeSessionId! : randomUUID();
    const guarded = spawnInJob({
      exe: resolveRealExe('claude'),
      args: buildClaudeArgs(sessionId, resume, opts.model, opts.effort, opts.name, opts.readOnly),
      cwd: opts.cwd,
      env: buildCleanChildEnv(process.env, opts.profileDir ? { CLAUDE_CONFIG_DIR: opts.profileDir } : undefined),
    });
    const child = guarded.child;
    let expectedExit = false;
    let exitReported = false;
    let stderrTail = '';
    let requestNum = 0;

    const parse = createClaudeStreamParser(generation, cb, opts.effort ? { effort: opts.effort } : {});
    child.stdout!.on('data', createLineSplitter((line) => {
      const r = safeParseJsonLine(line);
      if (r.ok) parse(r.value); // 坏行（#49640 切碎）直接丢弃，不让整条流崩溃
    }));
    child.stderr!.setEncoding('utf8').on('data', (d: string) => {
      stderrTail = (stderrTail + d).slice(-STDERR_TAIL_CHARS);
    });
    child.stdin!.on('error', () => undefined); // EPIPE 等交给退出回调处理

    const reportExit = (code: number | null, extra?: string): void => {
      if (exitReported) return;
      exitReported = true;
      cb.onProcessExited(generation, code, expectedExit, extra ? `${stderrTail}\n${extra}`.trim() : stderrTail || undefined);
    };
    const closed = new Promise<void>((resolve) => {
      child.once('close', (code) => {
        reportExit(code);
        resolve();
      });
      child.once('error', (err) => {
        reportExit(null, `启动失败：${err.message}`);
        resolve();
      });
    });

    const writeLine = (line: string): Promise<void> =>
      new Promise((resolve, reject) => {
        const stdin = child.stdin!;
        if (stdin.destroyed || stdin.writableEnded) {
          reject(new Error('Claude 进程的 stdin 已关闭'));
          return;
        }
        stdin.write(line + '\n', (err) => (err ? reject(err) : resolve()));
      });

    const handle: RunningSessionHandle = {
      generation,
      get pid() {
        return guarded.guardPid;
      },
      markExpectedExit() {
        expectedExit = true;
      },
      sendTurn: (prompt, images) => writeLine(userTurnLine(deliveryPrompt(prompt, opts), images)),
      interrupt: () =>
        writeLine(JSON.stringify({ type: 'control_request', request_id: `ah_${++requestNum}`, request: { subtype: 'interrupt' } })),
      async closeGracefully() {
        expectedExit = true;
        child.stdin!.end();
        let timer: NodeJS.Timeout | undefined;
        const timedOut = await Promise.race([
          closed.then(() => false),
          new Promise<boolean>((r) => (timer = setTimeout(() => r(true), GRACEFUL_CLOSE_WAIT_MS))),
        ]);
        clearTimeout(timer);
        if (timedOut) await guarded.forceKillTree();
      },
      forceKill: () => guarded.forceKillTree(),
    };

    // 首轮 prompt 立即写进 stdin（Claude 就绪后读取）；写失败交给退出回调。
    handle.sendTurn(opts.initialPrompt, opts.images).catch(() => undefined);
    return handle;
  }

  public async readHistory(opts: { cwd: string; sessionId: string; profileDir?: string }): Promise<TranscriptMessage[]> {
    if (opts.profileDir) {
      // TODO(S7+)：多 profile 须拉起短命 node 子进程，只在子进程 env 设 CLAUDE_CONFIG_DIR（绝不改 process.env）。
      throw new Error('Claude 多 profile 读历史尚未实现（v1 默认单账号）');
    }
    const { getSessionMessages } = await import('@anthropic-ai/claude-agent-sdk');
    const messages = await getSessionMessages(opts.sessionId, { dir: opts.cwd });
    return messages.map(toTranscriptMessage);
  }

  public buildAttachSpec(opts: { taskId: string; cwd: string; sessionId: string; profileDir?: string }, lookupEnv?: ExeLookupEnv): AttachSpec {
    return {
      taskId: opts.taskId,
      cwd: opts.cwd,
      exe: resolveRealExe('claude', lookupEnv),
      args: ['--dangerously-skip-permissions', '--resume', opts.sessionId],
      envExtra: { LMSS_CHILD: '1', ...(opts.profileDir ? { CLAUDE_CONFIG_DIR: opts.profileDir } : {}) },
    };
  }
}

export function toTranscriptMessage(m: SessionMessage): TranscriptMessage {
  const role = m.type;
  const blocks: TranscriptBlock[] = [];
  for (const b of contentBlocks(m.message)) {
    if (b.type === 'text' && typeof b.text === 'string') blocks.push({ type: 'text', text: b.text });
    else if (b.type === 'thinking' && typeof b.thinking === 'string') blocks.push({ type: 'thinking', text: b.thinking });
    else if (b.type === 'tool_use') {
      blocks.push({ type: 'tool_use', toolName: String(b.name ?? ''), detail: truncateText(JSON.stringify(b.input ?? {}), ACTIVITY_DETAIL_CHARS).text });
    } else if (b.type === 'tool_result') {
      const detail = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
      blocks.push({ type: 'tool_result', isError: b.is_error === true, detail: truncateText(detail, ACTIVITY_DETAIL_CHARS).text });
    } else {
      blocks.push({ type: 'other', detail: String(b.type ?? '') });
    }
  }
  return { role, blocks };
}
