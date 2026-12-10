// 蓝图 #17 · Layer 3：按名字把 claude / codex / agy / dsh 分发到对应适配器（每家一个实例，按需创建）。
// 允许导入：./adapter.js、./claude.js、./codex.js、./agy.js、./dsh.js。

import type { HarnessAdapter } from './adapter.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { AgyAdapter } from './agy.js';
import { DshAdapter } from './dsh.js';

type HarnessType = HarnessAdapter['harness'];

const adapters = new Map<HarnessType, HarnessAdapter>();

export function getAdapter(harness: HarnessType): HarnessAdapter {
  let a = adapters.get(harness);
  if (a) return a;
  switch (harness) {
    case 'claude':
      a = new ClaudeAdapter();
      break;
    case 'codex':
      a = new CodexAdapter();
      break;
    case 'agy':
      a = new AgyAdapter();
      break;
    case 'dsh':
      a = new DshAdapter();
      break;
  }
  adapters.set(harness, a);
  return a;
}
