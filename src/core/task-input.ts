// Layer 4：任务操作的错误类型、入参校验与附件准备。
// 允许导入：../shared/types.js、../shared/harnesses.js、../shared/paths.js、../infra/reference-images.js。

import { prepareAttachments } from '../infra/reference-images.js';
import { isHarnessId } from '../shared/harnesses.js';
import { HARNESS_TYPES, type HarnessType } from '../shared/types.js';
import { normalizeTaskId, normalizeWinPath, type ValidationError } from '../shared/paths.js';

export { isHarnessId };

export const MAX_NAME_CHARS = 64;
export const MAX_OWNER_TOKEN_CHARS = 128;

export type TaskErrorCode = 'not_found' | 'owner_mismatch' | 'invalid_state' | 'invalid_input' | 'readback_failed' | 'harness_unavailable';

export class TaskError extends Error {
  constructor(
    public readonly code: TaskErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TaskError';
  }
}

export function parseTaskId(raw: string): string {
  try {
    return normalizeTaskId(raw);
  } catch (err) {
    throw new TaskError('invalid_input', (err as ValidationError).message);
  }
}

export function parseHarness(raw: string): HarnessType {
  if (!isHarnessId(raw)) {
    throw new TaskError('invalid_input', `harness 只能是 ${HARNESS_TYPES.join(' / ')}：${JSON.stringify(raw)}`);
  }
  return raw;
}

export function isHarnessEnabled(raw: string, enabled: readonly HarnessType[]): raw is HarnessType {
  return isHarnessId(raw) && enabled.includes(raw);
}

export function assertHarnessEnabled(raw: string, enabled: readonly HarnessType[]): HarnessType {
  if (!isHarnessId(raw)) {
    throw new TaskError('harness_unavailable', `不支持的子代理类型：${JSON.stringify(raw)}`);
  }
  if (!enabled.includes(raw)) {
    throw new TaskError(
      'harness_unavailable',
      `子代理 ${raw} 当前未启用，请在「让我看看」设置 →「接入与子代理」中开启（或运行 lmss enable ${raw}）`,
    );
  }
  return raw;
}

export function parseCwd(raw: string): string {
  const cwd = typeof raw === 'string' ? normalizeWinPath(raw) : '';
  if (!/^([a-z]:\\|\\\\)/.test(cwd)) throw new TaskError('invalid_input', `cwd 必须是绝对路径：${JSON.stringify(raw)}`);
  return cwd;
}

export async function taskAttachments(cwd: string, raw: unknown) {
  try {
    return await prepareAttachments(cwd, raw);
  } catch (err) {
    throw new TaskError('invalid_input', (err as Error).message);
  }
}

export function parseNonEmpty(raw: string, field: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') throw new TaskError('invalid_input', `${field} 不能为空`);
  return raw;
}

/** 推理强度只收短的字母数字记号（如 medium、xhigh），防奇怪字符进命令行参数。 */
export function parseEffort(raw: string): string {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!/^[a-z0-9_-]{1,32}$/.test(v)) throw new TaskError('invalid_input', `effort 格式不对：${JSON.stringify(raw)}（如 low / medium / high / xhigh / max）`);
  return v;
}

export function parseOwnerToken(raw: string): string {
  if (typeof raw !== 'string' || !/^[\w.-]+$/.test(raw) || raw.length > MAX_OWNER_TOKEN_CHARS) {
    throw new TaskError('invalid_input', 'owner_token 格式不对（只允许字母、数字、下划线、点、连字符）');
  }
  return raw;
}

export function newOwnerToken(): string {
  return `own_${crypto.randomUUID().replace(/-/g, '')}`;
}
