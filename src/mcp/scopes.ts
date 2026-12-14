// Layer 5：面板的对话作用域——scope_id ↔ 对话分组；以及 Claude Code 这类宿主的会话归属令牌。
// 允许导入：../infra/security.js、./tool-util.js。
//
// - scope_id 由 owner_group（令牌的不可逆摘要）确定性推出：`scope_` + 16 位十六进制。iframe 拿不到令牌，
//   但任何 MCP 进程都能凭它按分组查任务——ChatGPT 桌面端几乎每个请求都新起一个 lmss 进程，进程内存靠不住（#7）。
// - 进程内另记标签 / 对话号 / 令牌，只作补充；查任务一律按分组。
// - 旧版随机 scope_id（`scope_` + 32 位）认不出分组：进程里没有就算过期，宿主带了对话号时由调用方 restore。
// - createSessionOwner：只在「一个进程一个会话」的宿主上用，令牌只活在本进程内存里，绝不跨进程。

import { ownerGroupOf } from '../infra/security.js';
import { clip } from './tool-util.js';

const MAX_PANEL_SCOPES = 200;

export interface ScopeEntry {
  /** 只有本进程 bind / restore 过才有；别的进程凭 scope_id 认出的条目没有令牌，只有分组。 */
  ownerToken?: string;
  groupId: string;
  label?: string;
  conversationId?: string;
}

const DERIVED_SCOPE = /^scope_([0-9a-f]{16})$/;

/** 由分组号推出的 scope_id（不可逆、跨进程稳定）。 */
export function scopeIdOf(ownerToken: string): string {
  return `scope_${ownerGroupOf(ownerToken).slice('grp_'.length)}`;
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
 * 面板的对话作用域：iframe 只拿到由分组推出的 scope_id，归属令牌只留在本进程内存里。
 * 新起的进程也认得这种 scope_id（按分组查）；只有旧版随机 scope_id 会过期。
 */
export function createScopes() {
  const entries = new Map<string, ScopeEntry>();
  return {
    bind(ownerToken: string, meta?: { label?: string; conversationId?: string }): string {
      const id = scopeIdOf(ownerToken);
      const entry = entries.get(id) ?? { ownerToken, groupId: ownerGroupOf(ownerToken) };
      entry.ownerToken = ownerToken;
      if (meta?.label?.trim()) entry.label = clip(meta.label, 48);
      if (meta?.conversationId?.trim()) entry.conversationId = meta.conversationId.trim();
      entries.delete(id); // 重新插入：最近用过的排在最后，淘汰时先走最早的
      entries.set(id, entry);
      if (entries.size > MAX_PANEL_SCOPES) {
        const oldest = entries.keys().next().value!;
        entries.delete(oldest);
      }
      return id;
    },
    /** 旧版随机 scope_id 回来了：宿主能证明是哪个对话时，按原号认回来。 */
    restore(scopeId: string, ownerToken: string, conversationId: string): void {
      entries.set(scopeId, { ownerToken, groupId: ownerGroupOf(ownerToken), conversationId });
    },
    /** 本进程记过的条目优先；没记过但是由分组推出的 scope_id，直接认出分组（不需要令牌）。 */
    get(scopeId: string): ScopeEntry | undefined {
      const known = entries.get(scopeId);
      if (known) return known;
      const derived = DERIVED_SCOPE.exec(scopeId);
      return derived ? { groupId: `grp_${derived[1]}` } : undefined;
    },
  };
}

export type Scopes = ReturnType<typeof createScopes>;
