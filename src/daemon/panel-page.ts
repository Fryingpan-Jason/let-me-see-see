// Layer 5：面板网页的两个非 API 入口——GET / 与 /panel（独立网页面板，内联首屏快照 + CSP 哈希）、GET /open-panel（聊天卡片唤起小窗）。
// 允许导入：node:http（仅类型）、node:fs、node:path、node:crypto、../shared/paths.js、./http-types.js、./http-util.js、./panel-windows.js、./panel-actions.js（仅类型）。
//
// - 面板页：读构建好的单文件 panel.html，把首屏快照作为非执行的 JSON 数据块写进页面（首屏零请求），CSP 只按哈希放行页面自带的那段模块脚本；
//   只允许 DSH 桌面窗口（dsh-app://app）嵌入，其它网站仍不能把它放进 iframe。
// - /open-panel：聊天卡片「打开面板」由宿主用默认浏览器打开这个地址，Daemon 再开面板小窗。
//   只接受顶层导航（拒绝 <img> 等子资源），且有节流：外部页面最多只能让本机多弹一个面板窗。
// - 免登录的浏览器通道：Host 已在路由入口校验，这里再按各自要求检同源 Origin。

import type http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeTaskId } from '../shared/paths.js';
import type { HttpServerDeps } from './http-types.js';
import { HttpError, SECURITY_HEADERS, page, sendHtml, sendJson } from './http-util.js';
import type { PanelWindows } from './panel-windows.js';
import type { PanelActions } from './panel-actions.js';

/** 能把面板页嵌进 iframe 的来源：只有 DSH 桌面窗口（页面来源固定为 dsh-app://app，DS 实测）。 */
export const PANEL_FRAME_ANCESTORS = 'dsh-app://app';

export interface PanelPages {
  /** GET /open-panel：已校验 Host，由这里完成来源校验与响应。 */
  serveOpenPanel(req: http.IncomingMessage, res: http.ServerResponse, url: URL, host: string | undefined): void;
  /** GET|HEAD / 与 /panel：已校验 Host，由这里完成 Origin 校验与响应。 */
  servePanelPage(req: http.IncomingMessage, res: http.ServerResponse, url: URL, host: string | undefined): Promise<void>;
  /** GET|HEAD /favicon.ico：返回 V2 多尺寸托盘/窗口图标。 */
  serveFavicon(req: http.IncomingMessage, res: http.ServerResponse, host: string | undefined): Promise<void>;
}

export function createPanelPages(
  deps: Pick<HttpServerDeps, 'guard' | 'appRoot'>,
  windows: PanelWindows,
  panelSnapshot: PanelActions['panelSnapshot'],
): PanelPages {
  const { guard } = deps;

  /**
   * 独立网页面板：读构建好的单文件 panel.html，把首屏快照作为非执行的 JSON 数据块写进页面（首屏零请求），
   * CSP 只按哈希放行页面自带的那段模块脚本。
   */
  async function servePanel(res: http.ServerResponse, url: URL): Promise<void> {
    windows.markPanelSeen(url.searchParams.get('host'));
    const file = path.join(deps.appRoot, 'panel.html');
    let html: string;
    try {
      html = await fs.promises.readFile(file, 'utf8');
    } catch {
      sendHtml(res, 200, page('「让我看看」面板尚未构建', '请在仓库里运行 <code>npm run build</code>。'));
      return;
    }
    const open = '<script type="module">';
    const at = html.indexOf(open);
    const close = html.indexOf('</script>', at);
    if (at < 0 || close < 0) throw new HttpError(500, 'panel.html 结构异常');
    const hash = createHash('sha256').update(html.slice(at + open.length, close), 'utf8').digest('base64');
    const q = url.searchParams;
    const boot = await panelSnapshot({ host: q.get('host') ?? undefined, selected_task_id: q.get('task') ?? undefined }).catch(() => null);
    const json = JSON.stringify(boot).replace(/</g, '\\u003c');
    const body = `${html.slice(0, at)}<script type="application/json" id="lmss-boot">${json}</script>\n${html.slice(at)}`;
    // 只允许 DSH 桌面窗口把面板嵌进右侧栏：X-Frame-Options 只有 DENY / SAMEORIGIN 两档，
    // 放行单个来源只能靠 CSP frame-ancestors，所以这一页不发 X-Frame-Options
    const { 'X-Frame-Options': _denyAll, ...headers } = SECURITY_HEADERS;
    res.writeHead(200, {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors ${PANEL_FRAME_ANCESTORS}`,
    });
    res.end(body);
  }

  return {
    serveOpenPanel(req, res, url, host) {
      const dest = req.headers['sec-fetch-dest'];
      if (!guard.verifyBrowserRequest(host, undefined, false) || (dest !== undefined && dest !== 'document')) {
        sendJson(res, 403, { error: '不允许的请求' });
        return;
      }
      const rawTask = url.searchParams.get('task');
      let task: string | null = null;
      try {
        task = rawTask ? normalizeTaskId(rawTask) : null;
      } catch {
        task = null;
      }
      const result = windows.openPanelWindow(task, url.searchParams.get('host') ?? undefined);
      const text =
        result === 'unavailable' ? '这台机器上的「让我看看」没有桌面环境，无法弹出面板窗口。' : '「让我看看」面板已在独立小窗打开，可以关掉这个页面。';
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(
        `<!doctype html><meta charset="utf-8"><title>让我看看</title><body style="font:15px system-ui;margin:48px;color:#444">${text}</body>`,
      );
    },

    async servePanelPage(req, res, url, host) {
      if (!guard.verifyBrowserRequest(host, req.headers.origin, false)) {
        sendJson(res, 403, { error: 'Origin 不在白名单' });
        return;
      }
      await servePanel(res, url);
    },

    async serveFavicon(req, res, host) {
      if (!guard.verifyBrowserRequest(host, req.headers.origin, false)) {
        sendJson(res, 403, { error: 'Origin 不在白名单' });
        return;
      }
      try {
        const ico = await fs.promises.readFile(path.join(deps.appRoot, 'favicon.ico'));
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'image/x-icon',
          'Content-Length': ico.byteLength,
        });
        res.end(req.method === 'HEAD' ? undefined : ico);
      } catch {
        res.writeHead(404, SECURITY_HEADERS);
        res.end();
      }
    },
  };
}
