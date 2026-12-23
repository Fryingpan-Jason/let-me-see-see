// Layer 5：工具调用的公共外壳——结果包装、任务号 / 参数小工具、归属令牌脱敏。
// 允许导入：zod、../shared/paths.js、./daemon-client.js、./descriptions.js。
//
// - run：把一次 Daemon 调用包成 MCP 文本结果；DaemonNotRunning 统一转成“「让我看看」未运行”提示（isError），其余错误原样带出消息。
// - appRun / appResult：给面板（MCP Apps）的结构化结果，一律先剔掉归属令牌（Daemon 本就不回，这里是第二道）。

import { z } from 'zod';
import { normalizeTaskId } from '../shared/paths.js';
import { DaemonNotRunning } from './daemon-client.js';
import { NOT_RUNNING_MESSAGE } from './descriptions.js';

export type ToolResult = { content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
export type Json = Record<string, unknown>;

export const taskIdSchema = z.union([z.string(), z.number()]).describe('Task id, e.g. "1" or "#1"');

export async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    const data = await fn();
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  } catch (err) {
    const message = err instanceof DaemonNotRunning ? NOT_RUNNING_MESSAGE : (err as Error).message;
    return { content: [{ type: 'text', text: message }], isError: true };
  }
}

export function idOf(raw: string | number): string {
  return normalizeTaskId(String(raw));
}

/** 第一个块保留原有 JSON 契约。图片单独发送，拒绝把 base64 拼进模型正文。 */
export async function runWithImages(fn: () => Promise<unknown>) {
  const pictures: Array<{ type: 'image'; mimeType: string; data: string }> = [];
  const result = await run(async () => {
    const value = await fn() as Json;
    if (!Array.isArray(value?.image_attachments)) return value;
    const { image_attachments, ...base } = value;
    const references = image_attachments.map(({ data, ...meta }: Json) => {
      if (typeof data !== 'string' || typeof meta.mimeType !== 'string') return meta;
      const content_index = pictures.push({ type: 'image', mimeType: meta.mimeType, data });
      return { ...meta, content_index };
    });
    return { ...base, reference_images: references };
  });
  return !result.isError && pictures.length ? { content: [...result.content, ...pictures] } : result;
}

/** 给界面的数据一律先剔掉归属令牌（Daemon 本就不回，这里是第二道）。 */
function withoutOwnerToken(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutOwnerToken);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => k !== 'owner_token')
      .map(([k, v]) => [k, withoutOwnerToken(v)]),
  );
}

export function appResult(data: unknown, text?: string): ToolResult {
  const clean = withoutOwnerToken(data) as Json;
  return { content: [{ type: 'text', text: text ?? JSON.stringify(clean) }], structuredContent: clean };
}

export async function appRun(fn: () => Promise<unknown>): Promise<ToolResult> {
  const r = await run(fn);
  return r.isError ? r : appResult(JSON.parse(r.content[0]!.text));
}

export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
