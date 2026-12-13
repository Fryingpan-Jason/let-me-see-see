// Antigravity 侧栏 sidecar（路线 B）：Antigravity 按插件里的 sidecar.json 拉起本进程并守护，把它的网页显示在侧栏 / 辅助栏。
// 只做薄转发、不放业务逻辑：页面 = Daemon 的唯一面板（只看 Antigravity 的任务），按钮 = 转给 Daemon 的 /api/panel/call。
// - 只听 127.0.0.1，端口 / 访问令牌由 Antigravity 经 ANTIGRAVITY_SIDECAR_WEB_PORT / ANTIGRAVITY_SIDECAR_UI_TOKEN 给出；
// - /api/* 只认 X-Sidecar-Token（定长比较），没配令牌一律拒绝；Host 主机名必须是本机回环（防 DNS 重绑定，端口不限：Antigravity 会代理）；
// - 页面要被 Antigravity 嵌进侧栏：转发时去掉 Daemon 的禁止嵌入头（X-Frame-Options / frame-ancestors），其余 CSP 原样保留；
// - 主令牌只在本进程内存里用于转发，绝不回给页面。

import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readRuntimeInfo } from '../infra/runtime-file.js';

const MAX_BODY_BYTES = 1024 * 1024;
const NOT_RUNNING = '「让我看看」未运行。请双击打开「让我看看」(lmss.exe)，侧栏会自动连上。';
const SIDECAR_HOST = 'antigravity';
const FORWARD_TIMEOUT_MS = 30_000;
/** 一键更新要等安装包下载完才返回，不能按普通按钮的时限掐断（Daemon 自己的下载上限是 5 分钟）。 */
const UPDATE_FORWARD_TIMEOUT_MS = 330_000;

export interface DaemonTarget {
  port: number;
  masterToken: string;
}

export interface AgySidecarOptions {
  /** 本 sidecar 实际监听的端口（Host 校验用；端口 0 时在 listen 回调里补上）。 */
  port: number;
  token: string;
  /** 找到正在运行的 Daemon；默认读 runtime.json。 */
  findDaemon?: () => Promise<DaemonTarget | null>;
}

export type AgySidecar = http.Server & { setPort(port: number): void };

export function createAgySidecar(opts: AgySidecarOptions): AgySidecar {
  let port = opts.port;
  const findDaemon = opts.findDaemon ?? (async () => readRuntimeInfo());

  const server = http.createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 502, { error: NOT_RUNNING });
      else res.destroy();
    });
  }) as AgySidecar;
  server.setPort = (p) => (port = p);
  return server;

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = (req.headers.host ?? '').trim().toLowerCase();
    if (!isLoopbackHost(host)) return sendJson(res, 403, { error: `Host 不在白名单：${host.slice(0, 80)}` });
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const method = req.method ?? 'GET';

    if (url.pathname === '/api/panel/call') {
      if (method !== 'POST') return sendJson(res, 405, { error: `不支持 ${method}` });
      if (!tokenOk(opts.token, req.headers['x-sidecar-token'])) return sendJson(res, 401, { error: '未授权' });
      const body = await readBody(req);
      if (body === null) return sendJson(res, 413, { error: '请求体过大' });
      const daemon = await findDaemon();
      if (!daemon) return sendJson(res, 503, { error: NOT_RUNNING });
      const r = await forward(daemon, 'POST', '/api/panel/call', body).catch(() => null);
      if (!r) return sendJson(res, 503, { error: NOT_RUNNING });
      res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(r.body);
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && (url.pathname === '/' || url.pathname === '/panel')) {
      const daemon = await findDaemon();
      const task = url.searchParams.get('task');
      const q = new URLSearchParams({ host: SIDECAR_HOST, ...(task ? { task } : {}) });
      const r = daemon ? await forward(daemon, 'GET', `/?${q.toString()}`).catch(() => null) : null;
      if (!r || r.status !== 200) return sendWaiting(res);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        ...(r.csp ? { 'Content-Security-Policy': embeddableCsp(r.csp) } : {}),
      });
      res.end(method === 'HEAD' ? undefined : r.body);
      return;
    }
    sendJson(res, 404, { error: '没有这个地址' });
  }
}

/**
 * Antigravity 的 language_server 会代理侧栏请求，Host 里的端口不一定是本进程端口；
 * 只要求主机名是本机回环（防 DNS 重绑定：外站域名无法伪装成这些名字），端口不限。
 */
export function isLoopbackHost(host: string): boolean {
  const m = /^(\[[^\]]+\]|[^:]+)(?::\d{1,5})?$/.exec(host);
  if (!m) return false;
  const name = m[1]!;
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || name.endsWith('.localhost');
}

/** 去掉 frame-ancestors，让 Antigravity 能把页面嵌进侧栏；其余指令（脚本哈希、connect-src 'self' 等）不动。 */
export function embeddableCsp(csp: string): string {
  return csp
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d && !/^frame-ancestors\b/i.test(d))
    .join('; ');
}

function tokenOk(expected: string, got: string | string[] | undefined): boolean {
  if (!expected || typeof got !== 'string') return false;
  const a = createHash('sha256').update(expected, 'utf8').digest();
  const b = createHash('sha256').update(got, 'utf8').digest();
  return timingSafeEqual(a, b);
}

function forward(
  daemon: DaemonTarget,
  method: string,
  path: string,
  body?: Buffer,
): Promise<{ status: number; body: Buffer; csp: string | undefined }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${daemon.masterToken}` };
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(body.length);
    }
    const timeout = body?.includes('"app_start_update"') ? UPDATE_FORWARD_TIMEOUT_MS : FORWARD_TIMEOUT_MS;
    const req = http.request({ host: '127.0.0.1', port: daemon.port, method, path, headers, timeout }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const csp = res.headers['content-security-policy'];
        resolve({ status: res.statusCode ?? 502, body: Buffer.concat(chunks), csp: typeof csp === 'string' ? csp : undefined });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

async function readBody(req: http.IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}

/** Daemon 没开：给一个零脚本的等待页，每 5 秒自己刷新，Daemon 一起来侧栏就自动出面板。 */
function sendWaiting(res: http.ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
  });
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>让我看看</title>
<style>:root{color-scheme:light dark}body{margin:0;display:grid;place-items:center;min-height:100vh;font:13px/1.6 'Segoe UI','Microsoft YaHei UI',sans-serif;color:light-dark(#6b6f76,#9aa0a6);background:transparent;text-align:center;padding:16px;box-sizing:border-box}code{padding:1px 6px;border-radius:6px;background:light-dark(#f3f4f6,#26272a)}</style>
</head><body><p>「让我看看」未运行<br>请双击打开「让我看看」(lmss.exe)<br>侧栏会自动连上</p></body></html>`);
}

function isEntryPoint(): boolean {
  return /[\\/]sidecar[\\/]agy-sidecar\.js$/.test(process.argv[1] ?? '');
}

if (isEntryPoint()) {
  const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const sidecar = createAgySidecar({ port, token: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? '' });
  sidecar.listen(port, '127.0.0.1', () => {
    const addr = sidecar.address();
    if (addr && typeof addr === 'object') sidecar.setPort(addr.port);
    process.stdout.write(`let-me-see-see sidecar 已就绪：http://127.0.0.1:${addr && typeof addr === 'object' ? addr.port : port}/\n`);
  });
}
