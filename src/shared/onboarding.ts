// Layer 0：面板主页新人上手引导快照纯函数（根据容器宿主、已接入主控与已启用子代理选出推荐跨家组合）。
// 允许导入：./harnesses.js。

import {
  HARNESS_IDS,
  HARNESSES,
  HOST_IDS,
  HOSTS,
  isHostId,
  type HarnessId,
  type HostId,
} from './harnesses.js';

export interface OnboardingSnapshot {
  wizard_done: boolean;
  has_tasks: boolean;
  master: { id: HostId; label: string } | null;
  helpers: Array<{ id: HarnessId; label: string }>;
  hosts_connected: HostId[];
}

/** 将侧栏/容器传入的宿主名归一为内建 HostId（'agy' 映射为 'antigravity'）。 */
export function resolveContainerHostId(containerHost?: string | null): HostId | null {
  if (typeof containerHost !== 'string') return null;
  const norm = containerHost.trim().toLowerCase();
  if (!norm) return null;
  if (norm === 'agy') return 'antigravity';
  if (norm === 'claude-code') return 'claude';
  if (isHostId(norm)) return norm;
  return null;
}

export function buildOnboardingSnapshot(input: {
  wizardDone: boolean;
  hasTasks: boolean;
  enabledHarnesses: readonly HarnessId[];
  connectedHosts: readonly HostId[];
  containerHost?: string | null;
}): OnboardingSnapshot {
  const connectedSet = new Set<HostId>(input.connectedHosts);
  const hostsConnected = HOST_IDS.filter((id) => connectedSet.has(id));

  const containerHostId = resolveContainerHostId(input.containerHost);
  const masterId: HostId | null = containerHostId ?? hostsConnected[0] ?? null;
  const master = masterId ? { id: masterId, label: HOSTS[masterId].setupLabel } : null;
  const masterFamily: HarnessId | null = masterId ? HOSTS[masterId].family : null;

  const enabledSet = new Set<HarnessId>(input.enabledHarnesses);
  const enabledOrdered = HARNESS_IDS.filter((id) => enabledSet.has(id));

  const orderedHelpers: HarnessId[] =
    masterFamily === null
      ? enabledOrdered
      : [
          ...enabledOrdered.filter((id) => id !== masterFamily),
          ...enabledOrdered.filter((id) => id === masterFamily),
        ];

  return {
    wizard_done: input.wizardDone,
    has_tasks: input.hasTasks,
    master,
    helpers: orderedHelpers.map((id) => ({
      id,
      label: HARNESSES[id].displayName,
    })),
    hosts_connected: hostsConnected,
  };
}
