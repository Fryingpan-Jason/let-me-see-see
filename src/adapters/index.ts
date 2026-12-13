// Layer 3：按名字把 claude / codex / agy 分发到对应适配器（每家一个实例，按需创建）。
// 允许导入：./adapter.js、./claude.js、./codex.js、./agy.js。

import type { HarnessAdapter } from './adapter.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { AgyAdapter } from './agy.js';

type HarnessId = HarnessAdapter['harness'];

const FACTORIES: Record<HarnessId, () => HarnessAdapter> = {
  claude: () => new ClaudeAdapter(),
  codex: () => new CodexAdapter(),
  agy: () => new AgyAdapter(),
};

const adapters = new Map<HarnessId, HarnessAdapter>();

export function getAdapter(harness: HarnessId): HarnessAdapter {
  let a = adapters.get(harness);
  if (a) return a;
  const factory = Object.prototype.hasOwnProperty.call(FACTORIES, harness) ? FACTORIES[harness] : undefined;
  if (!factory) throw new Error(`不支持的 harness：${String(harness)}`);
  a = factory();
  adapters.set(harness, a);
  return a;
}
