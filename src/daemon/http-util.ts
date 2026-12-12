// Layer 5：HTTP 层的无状态小工具——响应头 / JSON 与 HTML 发送、请求体与查询参数解析、错误到状态码的映射、路由类型。
// 允许导入：node:http（仅类型）、../shared/paths.js、../store/config-store.js、../store/registry-store.js、../core/task-manager.js。
//
// - 不持有任何状态；所有响应都带 SECURITY_HEADERS，绝不返回 CORS 放行头。
// - HttpError 是路由里主动抛出的“带状态码”错误；toHttpError 把它与核心层 / 存储层的已知错误统一映射成 4xx，其余一律 500「内部错误」。

import type http from 'node:http';
import { ValidationError } from '../shared/paths.js';
import { ConfigError } from '../store/config-store.js';
import { RegistryError } from '../store/registry-store.js';
import { TaskError } from '../core/task-manager.js';

const MAX_BODY_BYTES = 1024 * 1024;

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Auth = 'bearer' | 'browser' | 'either';
export type Handler = (ctx: RequestCtx) => Promise<void>;
export type Body = Record<string, unknown>;

export interface Route {
  method: string;
  pattern: RegExp;
  auth: Auth;
  handler: Handler;
}

export interface RequestCtx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  params: string[];
}

export function toHttpError(err: unknown): { status: number; message: string } {
  if (err instanceof HttpError) return { status: err.status, message: err.message };
  if (err instanceof TaskError) {
    const status = {
      not_found: 404,
      owner_mismatch: 403,
      invalid_state: 409,
      invalid_input: 400,
      readback_failed: 502,
      harness_unavailable: 409,
    }[err.code];
    return { status, message: err.message };
  }
  if (err instanceof ValidationError || err instanceof ConfigError || err instanceof RegistryError || err instanceof RangeError) {
    return { status: 400, message: err.message };
  }
  return { status: 500, message: '内部错误' };
}

export async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new HttpError(400, '请求体必须是 JSON 对象');
  return parsed as Record<string, unknown>;
}

export function str(v: unknown, field: string): string {
  if (typeof v !== 'string') throw new HttpError(400, `缺少字段 ${field}（字符串）`);
  return v;
}

export function optBool(b: Record<string, unknown>, field: string): boolean | undefined {
  const v = b[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new HttpError(400, `字段 ${field} 必须是布尔值`);
  return v;
}

export function optStr<K extends string>(b: Record<string, unknown>, from: string, to: K): Partial<Record<K, string>> {
  const v = b[from];
  if (v === undefined || v === null || v === '') return {};
  if (typeof v !== 'string') throw new HttpError(400, `字段 ${from} 必须是字符串`);
  return { [to]: v } as Partial<Record<K, string>>;
}

export function intParam(raw: string | null, fallback: number): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, `参数必须是非负整数：${raw}`);
  return n;
}

export function numParam(raw: string | null, fallback: number): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `参数必须是非负数：${raw}`);
  return n;
}

export const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

export function sendHtml(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'",
  });
  res.end(html);
}

export function page(title: string, bodyHtml: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>让我看看 · ${title}</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;color:#222}code{background:#f2f2f2;padding:.1em .4em;border-radius:4px}</style>
</head><body><h1>${title}</h1><p>${bodyHtml}</p></body></html>`;
}
