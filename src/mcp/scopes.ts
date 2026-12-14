// Layer 5：面板的对话作用域表——scope_id ↔ owner_token 的进程内映射；以及 Claude Code 这类宿主的会话归属令牌。
// 允许导入：../infra/security.js、./tool-util.js。
//
// - iframe 只拿到不透明的 scope_id，归属令牌只留在本进程内存里；MCP 进程重启后旧 scope_id 失效（调用方返回 expired）。
// - 同一 owner_token 重复 bind 返回同一个 scope_id（顺带刷新标签 / 对话号）；最多留 200 条，超出淘汰最早的。
// - createSessionOwner：只在「一个进程一个会话」的宿主上用，令牌只活在本进程内存里，绝不跨进程。

import { ownerGroupOf } from '../infra/security.js';
import { clip } from './tool-util.js';

const MAX_PANEL_SCOPES = 200;

export interface ScopeEntry {
  ownerToken: string;
  groupId: string;
  label?: string;
  conversationId?: string;
}

/**
 * 本进程（= 本会话）的归属令牌：主控没传 owner_token 时由它补上，漏传也不会散成多组。
 * 第一次要用就先生成，而不是等第一个 spawn 返回——主控常在同一轮里并发派好几个。
 */
export function createSessionOwner() {
  let token: string | undefined;
  return {
    get: (): string => (token ??= `own_${crypto.randomUUID().replace(/-/g, '')}`),
    /** spawn / claim 成功后记下实际用的令牌：会话恢复后主控传回旧令牌，之后漏传也跟着它走。 */
    remember(used: string): void {
      token = used;
    },
  };
}

/**
 * 面板的对话作用域：iframe 只拿到不透明的 scope_id，归属令牌只留在本进程内存里。
 * MCP 进程重启后旧 scope_id 失效（返回 expired）。
 */
export function createScopes() {
  const entries = new Map<string, ScopeEntry>();
  return {
    bind(ownerToken: string, meta?: { label?: string; conversationId?: string }): string {
      for (const [id, entry] of entries) {
        if (entry.ownerToken === ownerToken) {
          if (meta?.label?.trim()) entry.label = clip(meta.label, 48);
          if (meta?.conversationId?.trim()) entry.conversationId = meta.conversationId.trim();
          return id;
        }
      }
      const id = `scope_${crypto.randomUUID().replace(/-/g, '')}`;
      entries.set(id, {
        ownerToken,
        groupId: ownerGroupOf(ownerToken),
        ...(meta?.label?.trim() ? { label: clip(meta.label, 48) } : {}),
        ...(meta?.conversationId?.trim() ? { conversationId: meta.conversationId.trim() } : {}),
      });
      if (entries.size > MAX_PANEL_SCOPES) {
        const oldest = entries.keys().next().value!;
        entries.delete(oldest);
      }
      return id;
    },
    /** 进程重启后界面还拿着旧 scope_id：宿主能证明是哪个对话时，按原号认回来。 */
    restore(scopeId: string, ownerToken: string, conversationId: string): void {
      entries.set(scopeId, { ownerToken, groupId: ownerGroupOf(ownerToken), conversationId });
    },
    get: (scopeId: string): ScopeEntry | undefined => entries.get(scopeId),
    owner: (scopeId: string): string | undefined => entries.get(scopeId)?.ownerToken,
  };
}

export type Scopes = ReturnType<typeof createScopes>;
