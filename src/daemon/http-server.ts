// 蓝图 #21 · Layer 5：只听 127.0.0.1 的本地门面——鉴权、静态网页、REST API（S6 再加两路 WebSocket）。
// 允许导入：node:http、node:fs、node:path、node:crypto、ws、../shared/*、../infra/security.js、../store/*、
//           ../core/task-manager.js。
//
// - 对 registry-store 严格只读（只服务列表查询）；任何状态变更一律经 TaskManager。
// - 每个请求先校验 Host 白名单；Bearer 路由只检 Host + Bearer；Cookie 路由对非 GET/HEAD 强检 Origin，GET 带了 Origin 也检。
// - 对外 JSON 一律 snake_case；任务视图不含 owner_token（列表可经 Cookie 读，避免泄露归属令牌）。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { HubEvent, TaskRecord } from '../shared/types.js';
import { ValidationError, normalizeTaskId } from '../shared/paths.js';
import type { LocalAuthGuard } from '../infra/security.js';
import { ConfigError, type ConfigStore } from '../store/config-store.js';
import type { EventStore } from '../store/event-store.js';
import { RegistryError, type RegistryStore } from '../store/registry-store.js';
import { TaskError, type StopReport, type TaskManager } from '../core/task-manager.js';

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_WAIT_SEC = 600;
const DEFAULT_LIST_LIMIT = 20;

/** 状态页静态资源白名单（S6 落地 web/ 后由 tsc 编到 dist/web/）。 */
const STATIC_FILES: Record<string, string> = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/styles.css': 'styles.css',
  '/app.js': 'app.js',
  '/api.js': 'api.js',
};
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

export interface HttpServerDeps {
  port: number;
  startedAt: string;
  guard: LocalAuthGuard;
  tm: TaskManager;
  registry: RegistryStore;
  events: EventStore;
  config: ConfigStore;
  webRoot: string;
  /** POST /api/daemon/stop：执行优雅停机并返回统计（不关 HTTP 服务）。 */
  onStopRequested: () => Promise<StopReport>;
  /** stop 的响应发完之后调用：关服务、清 runtime.json、退出进程。 */
  onStopResponded: () => void;
  log: (message: string) => void;
}

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Auth = 'bearer' | 'cookie' | 'either';
type Handler = (ctx: RequestCtx) => Promise<void>;

interface Route {
  method: string;
  pattern: RegExp;
  auth: Auth;
  handler: Handler;
}

interface RequestCtx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  params: string[];
}

export function statusUrl(port: number): string {
  return `http://127.0.0.1:${port}/`;
}

export function createHttpServer(deps: HttpServerDeps): http.Server {
  const { tm, registry, events, config, guard } = deps;

  const routes: Route[] = [
    {
      method: 'GET',
      pattern: /^\/api\/health$/,
      auth: 'bearer',
      handler: async ({ res }) => sendJson(res, 200, { pid: process.pid, port: deps.port, started_at: deps.startedAt }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/auth\/login-code$/,
      auth: 'bearer',
      handler: async ({ res }) => sendJson(res, 200, { code: guard.issueOneTimeCode() }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/daemon\/stop$/,
      auth: 'bearer',
      handler: async ({ res }) => {
        // 幂等收尾：响应发完（finish）或客户端提前断开（close）都要触发，且只触发一次，保证停机一定收尾
        let responded = false;
        const respondedOnce = (): void => {
          if (responded) return;
          responded = true;
          deps.onStopResponded();
        };
        res.once('finish', respondedOnce);
        res.once('close', respondedOnce);
        const report = await deps.onStopRequested();
        if (res.destroyed || res.writableEnded) {
          respondedOnce();
          return;
        }
        sendJson(res, 200, {
          graceful_closed: report.gracefulClosed,
          force_killed: report.forceKilled,
          remaining_pids: report.remainingPids,
        });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks$/,
      auth: 'bearer',
      handler: async ({ req, res }) => {
        const b = await readJsonBody(req);
        const r = await tm.spawn({
          harness: str(b.harness, 'harness'),
          cwd: str(b.cwd, 'cwd'),
          prompt: str(b.prompt, 'prompt'),
          ...optStr(b, 'owner_token', 'ownerToken'),
          ...optStr(b, 'owner_label', 'ownerLabel'),
          ...optStr(b, 'name', 'name'),
          ...optStr(b, 'model', 'model'),
          ...optStr(b, 'profile', 'profile'),
        });
        sendJson(res, 200, {
          task_id: r.taskId,
          display_id: `#${r.taskId}`,
          owner_token: r.ownerToken,
          state: r.state,
          latest_seq: r.latestSeq,
          status_url: statusUrl(deps.port),
        });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/tasks$/,
      auth: 'either',
      handler: async ({ url, res }) => {
        const q = url.searchParams;
        const latest = events.getLatestSeq();
        const taskId = q.get('task_id');
        if (taskId) {
          const task = registry.getTask(normalizeTaskId(taskId));
          if (!task) throw new HttpError(404, `任务 ${taskId} 不存在`);
          sendJson(res, 200, { tasks: [taskView(task)], next_before: null, latest_seq: latest, status_url: statusUrl(deps.port) });
          return;
        }
        const owner = q.get('owner_token');
        const before = q.get('before');
        const page = registry.listTasks({
          limit: intParam(q.get('limit'), DEFAULT_LIST_LIMIT),
          ...(owner ? { ownerToken: owner } : {}),
          ...(before ? { before } : {}),
        });
        sendJson(res, 200, {
          tasks: page.tasks.map(taskView),
          next_before: page.nextBefore,
          latest_seq: latest,
          status_url: statusUrl(deps.port),
        });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/tasks\/(\d+)\/transcript$/,
      auth: 'either',
      handler: async ({ url, res, params }) => {
        const r = await tm.transcript(params[0]!, intParam(url.searchParams.get('offset'), 0), intParam(url.searchParams.get('limit'), 50));
        sendJson(res, 200, { task_id: r.taskId, total: r.total, offset: r.offset, messages: r.messages });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/reply$/,
      auth: 'bearer',
      handler: async ({ req, res, params }) => {
        const b = await readJsonBody(req);
        const r = await tm.reply(params[0]!, str(b.owner_token, 'owner_token'), str(b.message, 'message'));
        sendJson(res, 200, { task_id: r.taskId, state: r.state });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/cancel$/,
      auth: 'bearer',
      handler: async ({ req, res, params }) => {
        const b = await readJsonBody(req);
        const r = await tm.cancel(params[0]!, str(b.owner_token, 'owner_token'));
        sendJson(res, 200, { task_id: r.taskId, state: r.state });
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/tasks\/(\d+)\/claim$/,
      auth: 'bearer',
      handler: async ({ req, res, params }) => {
        const b = await readJsonBody(req);
        const r = await tm.claim(
          params[0]!,
          typeof b.owner_token === 'string' ? b.owner_token : undefined,
          typeof b.owner_label === 'string' ? b.owner_label : undefined,
        );
        sendJson(res, 200, { task_id: r.taskId, owner_token: r.ownerToken, state: r.state });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/events\/wait$/,
      auth: 'bearer',
      handler: async ({ url, res }) => {
        const q = url.searchParams;
        const owner = q.get('owner_token') || undefined;
        const taskIds = q.get('task_ids')
          ? q.get('task_ids')!.split(',').filter((s) => s.trim() !== '').map((s) => normalizeTaskId(s))
          : undefined;
        if (!owner && !taskIds?.length) throw new HttpError(400, 'wait 需要 owner_token 或 task_ids');
        const afterSeq = intParam(q.get('after_seq'), 0);
        const timeoutSec = Math.min(numParam(q.get('timeout_seconds'), config.get().defaultWaitTimeoutSec), MAX_WAIT_SEC);
        const ac = new AbortController();
        res.once('close', () => ac.abort());
        const r = await events.waitForEvents({
          afterSeq,
          timeoutSec,
          signal: ac.signal,
          ...(owner ? { ownerToken: owner } : {}),
          ...(taskIds ? { taskIds } : {}),
        });
        if (res.destroyed) return;
        if (r.status === 'cursor_expired') {
          sendJson(res, 200, { status: 'cursor_expired', latest_seq: r.latestSeq, message: '游标过期，请调用 status 同步' });
          return;
        }
        sendJson(res, 200, {
          status: r.events.length > 0 ? 'ok' : 'still_running',
          events: r.events.map(eventView),
          last_seq: r.lastSeq,
          has_more: r.hasMore,
        });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/config$/,
      auth: 'cookie',
      handler: async ({ res }) => sendJson(res, 200, config.get()),
    },
    {
      method: 'PATCH',
      pattern: /^\/api\/config$/,
      auth: 'cookie',
      handler: async ({ req, res }) => sendJson(res, 200, await config.patch(await readJsonBody(req))),
    },
  ];

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((err: Error) => {
      deps.log(`HTTP 处理异常：${err.stack ?? err.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: '内部错误' });
      else res.destroy();
    });
  });
  server.requestTimeout = 0; // wait 长轮询最长 MAX_WAIT_SEC，由路由自己控时
  return server;

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = req.headers.host;
    if (!guard.validateHostHeader(host)) {
      sendJson(res, 403, { error: 'Host 不在白名单' });
      return;
    }
    const url = new URL(req.url ?? '/', `http://${host}`);
    const method = req.method ?? 'GET';

    if (method === 'GET' && url.pathname === '/auth/callback') {
      const setCookie = guard.consumeOneTimeCode(url.searchParams.get('code') ?? '');
      if (!setCookie) {
        sendHtml(res, 403, page('登录码无效或已过期', '请在终端重新运行 <code>agenthub ui</code>。'));
        return;
      }
      res.writeHead(302, { 'Set-Cookie': setCookie, Location: '/', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      const matched = routes.filter((r) => r.pattern.test(url.pathname));
      if (matched.length === 0) {
        sendJson(res, 404, { error: '没有这个接口' });
        return;
      }
      const route = matched.find((r) => r.method === method);
      if (!route) {
        sendJson(res, 405, { error: `不支持 ${method}` });
        return;
      }
      if (!authorized(req, method, route.auth)) {
        sendJson(res, 401, { error: '未授权' });
        return;
      }
      const params = route.pattern.exec(url.pathname)!.slice(1);
      try {
        await route.handler({ req, res, url, params });
      } catch (err) {
        const { status, message } = toHttpError(err);
        if (status >= 500) deps.log(`接口 ${method} ${url.pathname} 出错：${(err as Error).stack ?? message}`);
        if (!res.headersSent) sendJson(res, status, { error: message, ...(err instanceof TaskError ? { code: err.code } : {}) });
      }
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && url.pathname in STATIC_FILES) {
      if (!guard.verifyCookieRequest(host, req.headers.origin, req.headers.cookie, false)) {
        sendHtml(res, 200, page('请先登录', '请在终端运行 <code>agenthub ui</code>，它会在浏览器里打开并登录本状态页。'));
        return;
      }
      serveStatic(res, deps.webRoot, STATIC_FILES[url.pathname]!);
      return;
    }
    sendJson(res, 404, { error: '没有这个地址' });
  }

  function authorized(req: http.IncomingMessage, method: string, auth: Auth): boolean {
    const host = req.headers.host;
    const bearer = auth !== 'cookie' && guard.verifyBearerRequest(host, req.headers.authorization);
    if (bearer) return true;
    if (auth === 'bearer') return false;
    const requireOrigin = method !== 'GET' && method !== 'HEAD';
    return guard.verifyCookieRequest(host, req.headers.origin, req.headers.cookie, requireOrigin);
  }
}

// ───────────────────────────── 视图（snake_case，对外契约） ─────────────────────────────

export function taskView(t: TaskRecord): Record<string, unknown> {
  return {
    task_id: t.id,
    display_id: `#${t.id}`,
    name: t.name,
    harness: t.harness,
    profile: t.profile,
    cwd: t.cwd,
    model: t.model ?? null,
    state: t.state,
    session_id: t.sessionId,
    owner_label: t.ownerLabel ?? null,
    parent_task_id: t.parentTaskId,
    detach_mode: t.detachMode,
    stalled_warning: t.stalledWarning,
    auto_rounds: t.autoRounds,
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
  };
}

// ───────────────────────────── 小工具 ─────────────────────────────

function toHttpError(err: unknown): { status: number; message: string } {
  if (err instanceof HttpError) return { status: err.status, message: err.message };
  if (err instanceof TaskError) {
    const status = { not_found: 404, owner_mismatch: 403, invalid_state: 409, invalid_input: 400 }[err.code];
    return { status, message: err.message };
  }
  if (err instanceof ValidationError || err instanceof ConfigError || err instanceof RegistryError || err instanceof RangeError) {
    return { status: 400, message: err.message };
  }
  return { status: 500, message: '内部错误' };
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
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

function str(v: unknown, field: string): string {
  if (typeof v !== 'string') throw new HttpError(400, `缺少字段 ${field}（字符串）`);
  return v;
}

function optStr<K extends string>(b: Record<string, unknown>, from: string, to: K): Partial<Record<K, string>> {
  const v = b[from];
  if (v === undefined || v === null || v === '') return {};
  if (typeof v !== 'string') throw new HttpError(400, `字段 ${from} 必须是字符串`);
  return { [to]: v } as Partial<Record<K, string>>;
}

function intParam(raw: string | null, fallback: number): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, `参数必须是非负整数：${raw}`);
  return n;
}

function numParam(raw: string | null, fallback: number): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `参数必须是非负数：${raw}`);
  return n;
}

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function sendHtml(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'",
  });
  res.end(html);
}

function page(title: string, bodyHtml: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>AgentHub · ${title}</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;color:#222}code{background:#f2f2f2;padding:.1em .4em;border-radius:4px}</style>
</head><body><h1>${title}</h1><p>${bodyHtml}</p></body></html>`;
}

function serveStatic(res: http.ServerResponse, webRoot: string, file: string): void {
  const full = path.join(webRoot, file);
  let body: Buffer;
  try {
    body = fs.readFileSync(full);
  } catch {
    if (file === 'index.html') {
      sendHtml(res, 200, page('AgentHub 已登录', '状态页将在阶段 4 切片 S6 落地。当前可用 MCP 工具与 <code>agenthub</code> 命令行操作。'));
      return;
    }
    sendJson(res, 404, { error: '没有这个文件' });
    return;
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'Content-Security-Policy': "default-src 'self'; connect-src 'self'",
  });
  res.end(body);
}
