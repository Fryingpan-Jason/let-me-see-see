// Layer 1：本地门卫。只认本机回环访问，区分程序通道（Bearer 主令牌）与浏览器通道（免登录、只认同源），
// 挡跨站与 DNS 重绑定。
// 允许导入：node:crypto。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export class LocalAuthGuard {
  private readonly masterToken: string; // 每次启动 randomBytes(32)
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly allowedOrigins: ReadonlySet<string>;

  constructor(port: number) {
    this.masterToken = randomBytes(32).toString('base64url');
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
   * 浏览器通道（状态页 / 网页 API / WS /ws/ui）：不要求登录，只校验 Host + 同源 Origin。
   * requireOrigin 由调用方对非 GET/HEAD 请求与 WS 握手置 true；GET 只要带了 Origin 也照样校验。
   */
  public verifyBrowserRequest(host: string | undefined, origin: string | undefined, requireOrigin: boolean): boolean {
    if (!this.validateHostHeader(host)) return false;
    return !(requireOrigin || origin !== undefined) || this.validateOriginHeader(origin);
  }
}

/** 先各自 SHA-256 再定长比较，长度不同也不提前返回，避免时序泄露。 */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

/** 从宿主原生 conversation_id 确定性推导出稳定归属令牌，让同一对话里的多次 spawn 与 open_panel 自动归为一组。 */
export function deriveConversationOwnerToken(conversationId: string): string {
  const digest = createHash('sha256').update(conversationId.trim(), 'utf8').digest('hex').slice(0, 24);
  return `own_conv_${digest}`;
}

/** 对 owner_token 做单向摘要，得到可安全暴露给界面的对话分组 ID（不可逆，绝不泄露原令牌）。 */
export function ownerGroupOf(ownerToken: string): string {
  const digest = createHash('sha256').update(ownerToken, 'utf8').digest('hex').slice(0, 16);
  return `grp_${digest}`;
}

/** 是不是上面那种公开分组号（主控常从 status 里拿它误当 owner_token）。 */
export function isOwnerGroupId(value: unknown): boolean {
  return typeof value === 'string' && /^grp_[0-9a-f]{16}$/.test(value.trim());
}
