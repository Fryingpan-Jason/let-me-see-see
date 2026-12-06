// 蓝图 #17 · Layer 3：按名字把 claude / codex / agy 分发到对应适配器。
// 允许导入：./adapter.js、./claude.js、./codex.js、./agy.js。
// S4 只接入 Claude；Codex 与 agy 适配器在 S7 落地。

import type { HarnessAdapter } from './adapter.js';

type HarnessType = HarnessAdapter['harness'];
import { ClaudeAdapter } from './claude.js';

const adapters = new Map<HarnessType, HarnessAdapter>();

export function getAdapter(harness: HarnessType): HarnessAdapter {
  let a = adapters.get(harness);
  if (a) return a;
  switch (harness) {
    case 'claude':
      a = new ClaudeAdapter();
      break;
    case 'codex':
    case 'agy':
      throw new Error(`${harness} 适配器尚未实现（阶段 4 S7）`);
  }
  adapters.set(harness, a);
  return a;
}
