// 蓝图 #6 · Layer 1：本地门卫。只认本机回环访问，区分程序令牌（Bearer）与浏览器 Cookie，挡跨站与 DNS 重绑定。
// 允许导入：node:crypto。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE_NAME = 'ah_session';
export const ONE_TIME_CODE_TTL_MS = 15_000;

export class LocalAuthGuard {
  private readonly masterToken: string; // 每次启动 randomBytes(32)
  private readonly cookieToken: string; // 每次启动 randomBytes(32)，重启即作废旧 Cookie
  private readonly oneTimeCodes = new Map<string, number>(); // code -> expiresAtMs
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly allowedOrigins: ReadonlySet<string>;

  /** now 仅为测试注入时钟。 */
  constructor(
    private readonly port: number,
    private readonly now: () => number = Date.now,
  ) {
    this.masterToken = randomBytes(32).toString('base64url');
    this.cookieToken = randomBytes(32).toString('base64url');
    this.allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    this.allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  }

  public getMasterToken(): string {
    return this.masterToken;
  }

  /** 仅放行 "127.0.0.1:<port>" 与 "localhost:<port>"（主机名不分大小写）。 */
  public validateHostHeader(host: string | undefined): boolean {
    return host !== undefined && this.allowedHosts.has(host.trim().toLowerCase());
  }

  /** 仅放行 "http://127.0.0.1:<port>" 与 "http://localhost:<port>"。 */
  public validateOriginHeader(origin: string | undefined): boolean {
    return origin !== undefined && this.allowedOrigins.has(origin.trim().toLowerCase());
  }

  /** Bearer 通道（MCP / CLI / attach / watch）：校验 Host + 主令牌，不要求 Origin。 */
  public verifyBearerRequest(host: string | undefined, authHeader: string | undefined): boolean {
    if (!this.validateHostHeader(host)) return false;
    const m = /^Bearer (\S+)$/.exec(authHeader?.trim() ?? '');
    return m !== null && safeEqual(m[1]!, this.masterToken);
  }

  /**
   * Cookie 通道（网页 API / WS）：校验 Host + Cookie。
   * requireOrigin 由调用方对非 GET/HEAD 请求与 WS 握手置 true；GET 只要带了 Origin 也照样校验。
   */
  public verifyCookieRequest(
    host: string | undefined,
    origin: string | undefined,
    cookieHeader: string | undefined,
    requireOrigin: boolean,
  ): boolean {
    if (!this.validateHostHeader(host)) return false;
    if ((requireOrigin || origin !== undefined) && !this.validateOriginHeader(origin)) return false;
    return parseCookieValues(cookieHeader, SESSION_COOKIE_NAME).some((v) => safeEqual(v, this.cookieToken));
  }

  /** 为 agenthub ui 签发 15 秒一次性登录码；顺手清掉过期码。 */
  public issueOneTimeCode(): string {
    const nowMs = this.now();
    for (const [code, exp] of this.oneTimeCodes) {
      if (exp <= nowMs) this.oneTimeCodes.delete(code);
    }
    const code = randomBytes(24).toString('base64url');
    this.oneTimeCodes.set(code, nowMs + ONE_TIME_CODE_TTL_MS);
    return code;
  }

  /** 核验后无论成败都立刻删除该码；有效则返回 Set-Cookie 头的值，否则 null。 */
  public consumeOneTimeCode(code: string): string | null {
    const exp = this.oneTimeCodes.get(code);
    this.oneTimeCodes.delete(code);
    if (exp === undefined || exp <= this.now()) return null;
    return `${SESSION_COOKIE_NAME}=${this.cookieToken}; HttpOnly; SameSite=Strict; Path=/`;
  }
}

/** 先各自 SHA-256 再定长比较，长度不同也不提前返回，避免时序泄露。 */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

function parseCookieValues(cookieHeader: string | undefined, name: string): string[] {
  if (!cookieHeader) return [];
  const out: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) out.push(part.slice(eq + 1).trim());
  }
  return out;
}
