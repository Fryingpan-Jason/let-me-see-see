// 架构守卫：每个源文件的“允许导入白名单”（分层说明见 docs/architecture.md）。
// 新增 src 文件或改白名单时，必须同步这里（未登记的文件直接判失败），防止越层导入与循环依赖悄悄混入。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { REPO_ROOT } from './helpers.js';

const SHARED = [
  'src/shared/harnesses.ts',
  'src/shared/types.ts',
  'src/shared/paths.ts',
  'src/shared/protocol-utils.ts',
  'src/shared/model-catalog.ts',
  'src/shared/panel-snapshot.ts',
];
const STORES = ['src/store/config-store.ts', 'src/store/registry-store.ts', 'src/store/event-store.ts'];
const ADAPTER_COMMON = [
  'src/adapters/adapter.ts',
  ...SHARED,
  'src/infra/job-object.ts',
  'src/infra/win-process.ts',
];

/** 键：src 内文件；值：允许的导入（仓库相对 .ts 路径、node:* 模块名或第三方包名）。 */
const WHITELIST: Record<string, string[]> = {
  // Layer 0
  'src/shared/harnesses.ts': [],
  'src/shared/types.ts': ['src/shared/harnesses.ts'],
  'src/shared/paths.ts': ['node:path', 'node:os'],
  'src/shared/protocol-utils.ts': [],
  'src/shared/model-catalog.ts': ['src/shared/types.ts', 'src/shared/harnesses.ts'],
  // 面板快照纯函数：MCP app_snapshot 与 Daemon /api/panel/call 共用（路线 B，2026-12-09）
  'src/shared/panel-snapshot.ts': ['src/shared/harnesses.ts'],
  'src/shared/onboarding.ts': ['src/shared/harnesses.ts'],
  // Layer 1
  'src/infra/atomic-fs.ts': ['node:fs/promises', 'node:path', 'node:crypto'],
  'src/infra/runtime-file.ts': ['node:path', 'src/shared/types.ts', 'src/shared/paths.ts', 'src/infra/atomic-fs.ts'],
  'src/infra/model-cache-file.ts': ['node:path', 'src/shared/types.ts', 'src/shared/paths.ts', 'src/infra/atomic-fs.ts'],
  'src/infra/config-file.ts': ['node:fs/promises', 'src/shared/paths.ts', 'src/shared/harnesses.ts'],
  'src/infra/setup-state-file.ts': ['node:fs/promises', 'src/shared/paths.ts', 'src/infra/atomic-fs.ts'],
  'src/infra/update-state-file.ts': ['node:fs/promises', 'src/shared/paths.ts', 'src/infra/atomic-fs.ts'],
  'src/infra/agy-plugin.ts': ['node:fs', 'node:fs/promises', 'node:os', 'node:path'],
  'src/infra/security.ts': ['node:crypto'],
  // node:url 用于（fileURLToPath 定位 bin/job-guard.exe）
  'src/infra/job-object.ts': ['node:child_process', 'node:path', 'node:fs', 'node:url'],
  'src/infra/win-process.ts': ['node:child_process', 'node:fs', 'node:path', 'src/shared/types.ts'],
  'src/infra/win-host.ts': ['node:child_process', 'node:path', 'src/infra/win-process.ts', 'src/shared/harnesses.ts'],
  'src/infra/workspace-diff.ts': ['node:child_process', 'node:fs/promises', 'src/shared/paths.ts'],
  'src/infra/reference-images.ts': ['node:crypto', 'node:fs/promises', 'node:path'],
  // Layer 2
  'src/store/config-store.ts': ['src/shared/types.ts', 'src/shared/harnesses.ts', 'src/infra/atomic-fs.ts', 'zod'],
  'src/store/registry-store.ts': ['src/shared/types.ts', 'src/infra/atomic-fs.ts'],
  'src/store/event-store.ts': ['src/shared/types.ts', 'src/infra/atomic-fs.ts'],
  // Layer 3
  'src/adapters/adapter.ts': ['src/shared/types.ts'],
  'src/adapters/claude.ts': [...ADAPTER_COMMON, '@anthropic-ai/claude-agent-sdk', 'node:crypto', 'node:child_process'],
  'src/adapters/codex.ts': [...ADAPTER_COMMON, 'node:fs', 'node:path', 'node:os'],
  'src/adapters/agy.ts': [...ADAPTER_COMMON, 'node:fs', 'node:os', 'src/infra/reference-images.ts'],
  'src/adapters/index.ts': ['src/adapters/adapter.ts', 'src/adapters/claude.ts', 'src/adapters/codex.ts', 'src/adapters/agy.ts'],
  // Layer 4
  'src/core/state-machine.ts': ['src/shared/types.ts'],
  'src/core/conflict-tracker.ts': ['src/shared/paths.ts', 'src/infra/workspace-diff.ts'],
  'src/core/panel-timeline.ts': ['src/shared/types.ts', 'src/shared/protocol-utils.ts'],
  // task-manager 拆分（2026-12-09）：task-manager.ts 只做薄门面与组装根，依赖自上而下
  // task-manager → task-orchestrator / task-panel → task-process → task-handoff → task-native / task-turns → task-context → task-input
  'src/core/task-input.ts': ['src/infra/reference-images.ts', 'src/shared/types.ts', 'src/shared/harnesses.ts', 'src/shared/paths.ts'],
  'src/core/task-context.ts': [
    'src/shared/types.ts',
    'src/shared/paths.ts',
    ...STORES,
    'src/adapters/adapter.ts',
    'src/core/state-machine.ts',
    'src/core/conflict-tracker.ts',
    'src/core/task-input.ts',
  ],
  'src/core/task-turns.ts': ['src/infra/reference-images.ts', 'src/adapters/adapter.ts', 'src/shared/types.ts', 'src/shared/protocol-utils.ts', 'src/core/panel-timeline.ts', 'src/core/task-context.ts'],
  'src/core/task-native.ts': [
    'src/shared/types.ts',
    'src/shared/model-catalog.ts',
    'src/infra/model-cache-file.ts',
    'src/adapters/adapter.ts',
    'src/core/task-input.ts',
    'src/core/task-context.ts',
  ],
  'src/core/task-handoff.ts': [
    'src/shared/types.ts',
    'src/core/task-input.ts',
    'src/core/task-context.ts',
    'src/core/task-turns.ts',
    'src/core/task-native.ts',
  ],
  'src/core/task-process.ts': [
    'src/shared/types.ts',
    'src/shared/protocol-utils.ts',
    'src/shared/model-catalog.ts',
    'src/adapters/adapter.ts',
    'src/core/state-machine.ts',
    'src/core/panel-timeline.ts',
    'src/core/task-context.ts',
    'src/core/task-turns.ts',
    'src/core/task-handoff.ts',
  ],
  'src/core/task-panel.ts': [
    'src/shared/types.ts',
    'src/shared/protocol-utils.ts',
    'src/adapters/adapter.ts',
    'src/core/state-machine.ts',
    'src/core/panel-timeline.ts',
    'src/core/task-input.ts',
    'src/core/task-context.ts',
    'src/core/task-turns.ts',
    'src/core/task-native.ts',
    'src/core/task-process.ts',
  ],
  'src/core/task-orchestrator.ts': [
    'src/shared/types.ts',
    'src/shared/paths.ts',
    'src/shared/protocol-utils.ts',
    'src/infra/security.ts',
    'src/adapters/adapter.ts',
    'src/core/panel-timeline.ts',
    'src/core/task-input.ts',
    'src/core/task-context.ts',
    'src/core/task-turns.ts',
    'src/core/task-native.ts',
    'src/core/task-process.ts',
  ],
  'src/core/task-manager.ts': [
    'src/shared/types.ts',
    ...STORES,
    'src/infra/win-process.ts',
    'src/adapters/adapter.ts',
    'src/adapters/index.ts',
    'src/core/conflict-tracker.ts',
    'src/core/task-input.ts',
    'src/core/task-context.ts',
    'src/core/task-turns.ts',
    'src/core/task-native.ts',
    'src/core/task-handoff.ts',
    'src/core/task-process.ts',
    'src/core/task-panel.ts',
    'src/core/task-orchestrator.ts',
  ],
  // Layer 5：setup（三步纯数据安装与开关核心，为 CLI 与图形接入向导共用）
  'src/setup/mcp-config-edit.ts': ['node:path'],
  'src/setup/host-connect.ts': [
    'node:crypto',
    'node:fs/promises',
    'node:path',
    'src/shared/harnesses.ts',
    'src/shared/paths.ts',
    'src/infra/atomic-fs.ts',
    'src/infra/win-host.ts',
    'src/infra/win-process.ts',
    'src/infra/agy-plugin.ts',
    'src/setup/mcp-config-edit.ts',
  ],
  'src/setup/setup-service.ts': [
    'node:fs/promises',
    'node:os',
    'node:path',
    'src/shared/types.ts',
    'src/shared/harnesses.ts',
    'src/shared/paths.ts',
    'src/infra/win-process.ts',
    'src/infra/win-host.ts',
    'src/infra/runtime-file.ts',
    'src/infra/config-file.ts',
    'src/infra/setup-state-file.ts',
    'src/infra/agy-plugin.ts',
    'src/store/config-store.ts',
    'src/setup/host-connect.ts',
  ],
  'src/setup/update-service.ts': [
    'node:crypto',
    'node:fs',
    'node:fs/promises',
    'node:path',
    'src/shared/paths.ts',
    'src/infra/update-state-file.ts',
    'src/infra/win-process.ts',
  ],
  // Layer 5：daemon（http-server 组合根 + 子模块；各文件只列实际用到的导入，子模块绝不反向导入 http-server）
  'src/daemon/http-types.ts': [
    'node:http',
    'src/shared/harnesses.ts',
    'src/infra/security.ts',
    'src/store/config-store.ts',
    'src/store/event-store.ts',
    'src/store/registry-store.ts',
    'src/core/task-manager.ts',
    'src/setup/setup-service.ts',
    'src/setup/update-service.ts',
  ],
  'src/daemon/http-util.ts': [
    'node:http',
    'src/shared/paths.ts',
    'src/store/config-store.ts',
    'src/store/registry-store.ts',
    'src/core/task-manager.ts',
  ],
  'src/daemon/http-views.ts': [
    'src/shared/types.ts',
    'src/shared/harnesses.ts',
    'src/shared/model-catalog.ts',
    'src/infra/security.ts',
    'src/core/task-manager.ts',
  ],
  'src/daemon/request-guard.ts': ['node:http', 'src/daemon/http-util.ts', 'src/daemon/http-types.ts'],
  'src/daemon/panel-windows.ts': ['src/daemon/http-types.ts'],
  'src/daemon/panel-actions.ts': [
    'src/infra/reference-images.ts',
    'src/infra/security.ts',
    'src/shared/paths.ts',
    'src/shared/panel-snapshot.ts',
    'src/shared/onboarding.ts',
    'src/core/task-manager.ts',
    'src/daemon/http-types.ts',
    'src/daemon/http-util.ts',
    'src/daemon/http-views.ts',
    'src/daemon/panel-windows.ts',
  ],
  'src/daemon/panel-page.ts': [
    'node:http',
    'node:fs',
    'node:path',
    'node:crypto',
    'src/shared/paths.ts',
    'src/daemon/http-types.ts',
    'src/daemon/http-util.ts',
    'src/daemon/panel-windows.ts',
    'src/daemon/panel-actions.ts',
  ],
  'src/daemon/ws-hub.ts': [
    'node:http',
    'node:crypto',
    'ws',
    'src/daemon/http-types.ts',
    'src/daemon/http-views.ts',
  ],
  'src/daemon/api-routes.ts': [
    'src/infra/reference-images.ts',
    'src/shared/paths.ts',
    'src/infra/security.ts',
    'src/daemon/http-types.ts',
    'src/daemon/http-util.ts',
    'src/daemon/http-views.ts',
    'src/daemon/panel-actions.ts',
    'src/daemon/panel-windows.ts',
  ],
  'src/daemon/setup-routes.ts': [
    'src/shared/harnesses.ts',
    'src/infra/setup-state-file.ts',
    'src/setup/setup-service.ts',
    'src/daemon/http-types.ts',
    'src/daemon/http-util.ts',
    'src/daemon/panel-actions.ts',
  ],
  'src/daemon/router.ts': [
    'node:http',
    'src/core/task-manager.ts',
    'src/daemon/http-types.ts',
    'src/daemon/http-util.ts',
    'src/daemon/request-guard.ts',
    'src/daemon/panel-page.ts',
  ],
  'src/daemon/http-server.ts': [
    'node:http',
    'src/daemon/http-types.ts',
    'src/daemon/http-util.ts',
    'src/daemon/http-views.ts',
    'src/daemon/request-guard.ts',
    'src/daemon/ws-hub.ts',
    'src/daemon/panel-windows.ts',
    'src/daemon/panel-actions.ts',
    'src/daemon/panel-page.ts',
    'src/daemon/api-routes.ts',
    'src/daemon/setup-routes.ts',
    'src/daemon/router.ts',
  ],
  // src/infra/atomic-fs.ts 用于写 daemon.log
  'src/daemon/main.ts': [
    'src/infra/atomic-fs.ts',
    'src/shared/harnesses.ts',
    'src/shared/paths.ts',
    'src/infra/runtime-file.ts',
    'src/infra/config-file.ts',
    'src/infra/security.ts',
    'src/infra/win-process.ts',
    'src/infra/win-host.ts',
    ...STORES,
    'src/core/task-manager.ts',
    'src/setup/setup-service.ts',
    'src/setup/update-service.ts',
    'src/daemon/http-types.ts',
    'src/daemon/http-server.ts',
  ],
  // Layer 5：mcp（server 组合根 + 子模块；各文件只列实际用到的导入，子模块绝不反向导入 server）
  'src/mcp/descriptions.ts': ['src/shared/types.ts', 'src/shared/harnesses.ts', 'src/shared/model-catalog.ts'],
  'src/mcp/daemon-client.ts': [
    'src/infra/security.ts',
    'src/shared/types.ts',
    'src/shared/harnesses.ts',
    'src/infra/runtime-file.ts',
    'src/infra/model-cache-file.ts',
    'src/infra/config-file.ts',
  ],
  'src/mcp/tool-util.ts': ['zod', 'src/shared/paths.ts', 'src/mcp/daemon-client.ts', 'src/mcp/descriptions.ts'],
  'src/mcp/host-detect.ts': ['src/shared/harnesses.ts', 'src/infra/agy-plugin.ts'],
  'src/mcp/scopes.ts': ['src/infra/security.ts', 'src/mcp/tool-util.ts'],
  'src/mcp/tools.ts': [
    '@modelcontextprotocol/sdk',
    'zod',
    'src/shared/harnesses.ts',
    'src/mcp/daemon-client.ts',
    'src/mcp/descriptions.ts',
    'src/mcp/host-detect.ts',
    'src/mcp/scopes.ts',
    'src/mcp/tool-util.ts',
  ],
  'src/mcp/apps.ts': [
    'node:fs/promises',
    '@modelcontextprotocol/sdk',
    'zod',
    'src/shared/harnesses.ts',
    'src/shared/onboarding.ts',
    'src/shared/panel-snapshot.ts',
    'src/infra/security.ts',
    'src/mcp/daemon-client.ts',
    'src/mcp/descriptions.ts',
    'src/mcp/host-detect.ts',
    'src/mcp/scopes.ts',
    'src/mcp/tool-util.ts',
  ],
  'src/mcp/server.ts': [
    'node:fs',
    'node:url',
    '@modelcontextprotocol/sdk',
    'src/shared/types.ts',
    'src/shared/harnesses.ts',
    'src/shared/panel-snapshot.ts',
    'src/mcp/daemon-client.ts',
    'src/mcp/descriptions.ts',
    'src/mcp/host-detect.ts',
    'src/mcp/scopes.ts',
    'src/mcp/tools.ts',
    'src/mcp/apps.ts',
    'src/mcp/tool-util.ts',
  ],
  // 路线 B：Antigravity 侧栏 sidecar（薄转发到 Daemon 的唯一面板），2026-12-09
  'src/sidecar/agy-sidecar.ts': ['node:http', 'node:crypto', 'src/infra/runtime-file.ts'],
  'src/cli/launch.ts': [
    'src/shared/types.ts',
    'src/shared/paths.ts',
    'src/infra/runtime-file.ts',
    'src/infra/win-process.ts',
  ],
  // src/shared/protocol-utils.ts 供 attach（用 buildCleanChildEnv 构造原生 CLI 环境）
  'src/cli/index.ts': [
    'node:child_process',
    'node:readline/promises',
    'ws',
    'src/shared/types.ts',
    'src/shared/harnesses.ts',
    'src/shared/paths.ts',
    'src/shared/protocol-utils.ts',
    'src/infra/runtime-file.ts',
    'src/infra/win-process.ts',
    'src/setup/setup-service.ts',
    'src/cli/launch.ts',
  ],
};

async function listTsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listTsFiles(full)));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function toRepoRel(abs: string): string {
  return path.relative(REPO_ROOT, abs).split(path.sep).join('/');
}

/** 取出所有静态导入 / 再导出 / 动态导入的模块说明符。 */
function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const patterns = [
    /^\s*import\s[^'"]*?from\s*['"]([^'"]+)['"]/gm,
    /^\s*import\s*['"]([^'"]+)['"]/gm,
    /^\s*export\s[^'"]*?from\s*['"]([^'"]+)['"]/gm,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of source.matchAll(re)) specs.push(m[1]!);
  }
  return specs;
}

/** 说明符 → 白名单里的写法：相对路径换成仓库相对 .ts；第三方包取包名（含 scope）；node:* 原样。 */
function canonical(spec: string, fromFile: string): string {
  if (spec.startsWith('.')) {
    const abs = path.resolve(path.dirname(path.join(REPO_ROOT, fromFile)), spec);
    return toRepoRel(abs).replace(/\.js$/, '.ts');
  }
  if (spec.startsWith('node:')) return spec;
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

test('src 下每个文件都登记在白名单里，且只导入白名单内的模块', async () => {
  const files = (await listTsFiles(path.join(REPO_ROOT, 'src'))).map(toRepoRel);
  assert.ok(files.length > 0);
  const violations: string[] = [];
  for (const file of files) {
    const allowed = WHITELIST[file];
    if (!allowed) {
      violations.push(`${file}：未登记在白名单（新文件须在本测试里登记）`);
      continue;
    }
    const source = await fs.readFile(path.join(REPO_ROOT, file), 'utf8');
    for (const spec of importSpecifiers(source)) {
      const c = canonical(spec, file);
      if (!allowed.includes(c)) violations.push(`${file} 导入了白名单外的 ${spec}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('全仓禁止非字符串字面量的动态 import(...)', async () => {
  const files = (await listTsFiles(path.join(REPO_ROOT, 'src'))).map(toRepoRel);
  const nonLiteralDynamicImport = /\bimport\s*\(\s*(?!['"])/;
  const hits: string[] = [];
  for (const file of files) {
    const lines = (await fs.readFile(path.join(REPO_ROOT, file), 'utf8')).split('\n');
    lines.forEach((line, i) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      if (nonLiteralDynamicImport.test(line)) hits.push(`${file}:${i + 1}  ${trimmed}`);
    });
  }
  assert.deepEqual(hits, []);
});

test('全仓禁止修改 process.env', async () => {
  const files = (await listTsFiles(path.join(REPO_ROOT, 'src'))).map(toRepoRel);
  const forbidden = [
    /process\.env(\.\w+|\[[^\]]+\])\s*(=(?!=)|\+=|\?\?=|\|\|=)/,
    /delete\s+process\.env/,
    /Object\.assign\(\s*process\.env/,
    /process\.env\s*=(?!=)/,
  ];
  const hits: string[] = [];
  for (const file of files) {
    const lines = (await fs.readFile(path.join(REPO_ROOT, file), 'utf8')).split('\n');
    lines.forEach((line, i) => {
      if (forbidden.some((re) => re.test(line))) hits.push(`${file}:${i + 1}  ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, []);
});

test('全仓各入口与原生资源版本号与 package.json 严格一致', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version?: string };
  const version = pkg.version;
  assert.ok(typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version), `package.json version 格式无效：${String(version)}`);

  const [major, minor, patch] = version.split('.');
  const commaVer = `${major},${minor},${patch},0`;
  const dotFourVer = `${version}.0`;

  const expectations: Array<{ file: string; snippets: string[] }> = [
    { file: 'src/cli/index.ts', snippets: [`export const CLI_VERSION = '${version}';`] },
    { file: 'src/mcp/server.ts', snippets: [`export const SERVER_VERSION = '${version}';`] },
    { file: 'src/adapters/codex.ts', snippets: [`version: '${version}'`] },
    { file: 'mcp-app/panel/api.ts', snippets: [`version: '${version}'`] },
    { file: 'mcp-app/card.ts', snippets: [`version: '${version}'`] },
    { file: 'native/lmss-setup.c', snippets: [`#define APP_VERSION_STR L"${version}"`] },
    {
      file: 'native/lmss.rc',
      snippets: [
        `FILEVERSION ${commaVer}`,
        `PRODUCTVERSION ${commaVer}`,
        `"FileVersion", "${dotFourVer}"`,
        `"ProductVersion", "${dotFourVer}"`,
      ],
    },
    {
      file: 'native/lmss-setup.rc',
      snippets: [
        `FILEVERSION ${commaVer}`,
        `PRODUCTVERSION ${commaVer}`,
        `"FileVersion", "${dotFourVer}"`,
        `"ProductVersion", "${dotFourVer}"`,
      ],
    },
    {
      file: 'native/lmss-uninstall.rc',
      snippets: [
        `FILEVERSION ${commaVer}`,
        `PRODUCTVERSION ${commaVer}`,
        `"FileVersion", "${dotFourVer}"`,
        `"ProductVersion", "${dotFourVer}"`,
      ],
    },
    { file: 'README.md', snippets: [`当前版本 ${version}`] },
  ];

  const mismatches: string[] = [];
  for (const { file, snippets } of expectations) {
    const content = await fs.readFile(path.join(REPO_ROOT, file), 'utf8');
    for (const snippet of snippets) {
      if (!content.includes(snippet)) {
        mismatches.push(`${file} 缺少预期片段：${snippet}`);
      }
    }
  }
  assert.deepEqual(mismatches, []);
});
