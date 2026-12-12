// 主控 MCP 配置纯字符串分类与无损编辑单测 + 新人上手引导快照纯函数单测。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CODEX_MANAGED_END,
  CODEX_MANAGED_START,
  classifyCodexTomlConfig,
  classifyJsonMcpConfig,
  removeCodexMcpLmss,
  removeJsonMcpLmss,
  stripCodexManagedBlock,
  upsertCodexMcpLmss,
  upsertJsonMcpLmss,
  type McpExpectedTarget,
} from '../../src/setup/mcp-config-edit.js';
import { buildOnboardingSnapshot } from '../../src/shared/onboarding.js';

const EXPECTED: McpExpectedTarget = {
  nodeExe: 'C:\\Program Files\\nodejs\\node.exe',
  mcpEntryJs: 'D:\\Develop\\Projects\\let-me-see-see\\dist\\mcp\\server.js',
};

test('JSON 分类：覆盖 not_connected / connected（正反斜杠与盘符大小写等价）/ stale / conflict_manual / unreadable', () => {
  assert.deepEqual(classifyJsonMcpConfig(null, EXPECTED), {
    status: 'not_connected',
    mcpConfigured: false,
  });

  assert.equal(classifyJsonMcpConfig('{broken', EXPECTED).status, 'unreadable');
  assert.equal(classifyJsonMcpConfig('[]', EXPECTED).status, 'unreadable');
  assert.equal(classifyJsonMcpConfig('"str"', EXPECTED).status, 'unreadable');
  assert.equal(classifyJsonMcpConfig('{"mcpServers": []}', EXPECTED).status, 'unreadable');
  assert.equal(classifyJsonMcpConfig('{"mcpServers": {"lmss": 123}}', EXPECTED).status, 'unreadable');

  // 无 lmss 键
  assert.deepEqual(
    classifyJsonMcpConfig('{"mcpServers": {"github": {"command": "npx"}}}', EXPECTED),
    { status: 'not_connected', mcpConfigured: false },
  );

  // 同名但并非 lmss 的服务器 → conflict_manual
  const conflict = JSON.stringify({
    mcpServers: {
      lmss: { command: 'C:\\other\\lmss.exe', args: ['--serve'] },
    },
  });
  const conflictCls = classifyJsonMcpConfig(conflict, EXPECTED);
  assert.equal(conflictCls.status, 'conflict_manual');
  assert.equal(conflictCls.mcpConfigured, true);

  // 正斜杠（Antigravity 标准写法）与小写盘符 → connected
  const slashConnected = JSON.stringify({
    mcpServers: {
      lmss: {
        command: 'c:/Program Files/nodejs/node.exe',
        args: ['d:/Develop/Projects/let-me-see-see/dist/mcp/server.js'],
      },
    },
  });
  assert.equal(classifyJsonMcpConfig(slashConnected, EXPECTED).status, 'connected');

  // 反斜杠（agy mcp add / claude mcp add 可能写出）→ 等价视为 connected
  const backslashConnected = JSON.stringify({
    mcpServers: {
      lmss: {
        command: 'C:\\Program Files\\nodejs\\node.exe',
        args: ['D:\\Develop\\Projects\\let-me-see-see\\dist\\mcp\\server.js'],
      },
    },
  });
  assert.equal(classifyJsonMcpConfig(backslashConnected, EXPECTED).status, 'connected');

  // 裸 "node" 或旧目录 → stale
  const bareNode = JSON.stringify({
    mcpServers: {
      lmss: {
        command: 'node',
        args: ['D:/Develop/Projects/let-me-see-see/dist/mcp/server.js'],
      },
    },
  });
  assert.equal(classifyJsonMcpConfig(bareNode, EXPECTED).status, 'stale');

  const oldDir = JSON.stringify({
    mcpServers: {
      lmss: {
        command: 'C:/Program Files/nodejs/node.exe',
        args: ['D:/OldDir/let-me-see-see/dist/mcp/server.js'],
      },
    },
  });
  assert.equal(classifyJsonMcpConfig(oldDir, EXPECTED).status, 'stale');
});

test('JSON 保格式增改删：保留 BOM、缩进（4 空格 / Tab）、CRLF、末尾换行与顶层键顺序，删空保留 {}', () => {
  const original =
    '\uFEFF{\r\n' +
    '    "$schema": "https://example.com/mcp.json",\r\n' +
    '    "mcpServers": {\r\n' +
    '        "github": {\r\n' +
    '            "command": "npx"\r\n' +
    '        }\r\n' +
    '    },\r\n' +
    '    "theme": "dark"\r\n' +
    '}';

  const upserted = upsertJsonMcpLmss(original, EXPECTED, { slashPaths: true });
  assert.ok(upserted.startsWith('\uFEFF'), '保留 UTF-8 BOM');
  assert.ok(upserted.includes('\r\n'), '保留 CRLF');
  assert.ok(!upserted.endsWith('\r\n'), '原文件无末尾换行时保持无末尾换行');
  assert.match(upserted, /^\uFEFF\{\r\n    "\$schema":/);
  assert.equal(classifyJsonMcpConfig(upserted, EXPECTED).status, 'connected');

  const parsed = JSON.parse(upserted.slice(1)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), ['$schema', 'mcpServers', 'theme'], '顶层键顺序保持不变');
  assert.deepEqual((parsed.mcpServers as Record<string, unknown>).lmss, {
    command: 'C:/Program Files/nodejs/node.exe',
    args: ['D:/Develop/Projects/let-me-see-see/dist/mcp/server.js'],
  });

  // 移除后恢复原有其他服务与格式
  const removed = removeJsonMcpLmss(upserted, EXPECTED);
  assert.equal(removed, original);

  // 只有一个 lmss 时删完保留 mcpServers: {}，以及 Tab 缩进保留
  const tabOnlyLmss =
    '{\n\t"mcpServers": {\n\t\t"lmss": {\n\t\t\t"command": "node",\n\t\t\t"args": [\n\t\t\t\t"D:/x/dist/mcp/server.js"\n\t\t\t]\n\t\t}\n\t}\n}\n';
  const afterTabRemove = removeJsonMcpLmss(tabOnlyLmss, EXPECTED)!;
  assert.equal(afterTabRemove, '{\n\t"mcpServers": {}\n}\n');

  // conflict_manual 与 unreadable 严禁覆盖或删除
  const conflict = JSON.stringify({ mcpServers: { lmss: { command: 'other', args: ['foo'] } } });
  assert.throws(() => upsertJsonMcpLmss(conflict, EXPECTED), /不会覆盖/);
  assert.throws(() => removeJsonMcpLmss(conflict, EXPECTED), /不会覆盖/);
  assert.throws(() => upsertJsonMcpLmss('{bad', EXPECTED), /无法解析/);
});

test('Codex TOML 分类：标记配对校验、标记段外手写表/点键检测、注释防误判与 stale 检测', () => {
  assert.equal(classifyCodexTomlConfig(null, EXPECTED).status, 'not_connected');

  // 注释掉的 [mcp_servers.lmss] 与前缀相似的 lmss_other 不得误判
  const commented = '# [mcp_servers.lmss]\n[mcp_servers.lmss_other]\ncommand = "x"\n';
  assert.deepEqual(classifyCodexTomlConfig(commented, EXPECTED), {
    status: 'not_connected',
    mcpConfigured: false,
  });

  // 标记外各种手写形式 → connected_manual
  const manualVariants = [
    '[mcp_servers.lmss]\ncommand = "node"\n',
    '[mcp_servers."lmss"]\ncommand = "node"\n',
    "[mcp_servers.'lmss']\ncommand = 'node'\n",
    '[mcp_servers.lmss.env]\nFOO = "1"\n',
    'mcp_servers.lmss.command = "node"\n',
    '[mcp_servers]\nlmss = { command = "node" }\n',
  ];
  for (const toml of manualVariants) {
    const cls = classifyCodexTomlConfig(toml, EXPECTED);
    assert.equal(cls.status, 'connected_manual', `应识别为 connected_manual: ${toml}`);
    assert.equal(cls.mcpConfigured, true);
    assert.throws(() => upsertCodexMcpLmss(toml, EXPECTED));
    assert.throws(() => removeCodexMcpLmss(toml, EXPECTED));
  }

  // 标记不配对、多段、倒置、段内外重复、段内混入其他表 → unreadable
  const unreadableVariants = [
    `${CODEX_MANAGED_START}\n[mcp_servers.lmss]\ncommand = "node"\n`,
    `[mcp_servers.lmss]\n${CODEX_MANAGED_END}\n`,
    `${CODEX_MANAGED_END}\n${CODEX_MANAGED_START}\n`,
    `${CODEX_MANAGED_START}\n${CODEX_MANAGED_END}\n${CODEX_MANAGED_START}\n${CODEX_MANAGED_END}\n`,
    `[mcp_servers.lmss]\ncommand = "node"\n\n${CODEX_MANAGED_START}\n[mcp_servers.lmss]\ncommand = "node"\n${CODEX_MANAGED_END}\n`,
    `${CODEX_MANAGED_START}\n[mcp_servers.lmss]\ncommand = "node"\n[other_table]\na = 1\n${CODEX_MANAGED_END}\n`,
  ];
  for (const bad of unreadableVariants) {
    assert.equal(classifyCodexTomlConfig(bad, EXPECTED).status, 'unreadable');
    assert.throws(() => upsertCodexMcpLmss(bad, EXPECTED));
    assert.throws(() => removeCodexMcpLmss(bad, EXPECTED));
  }

  // 合法标记段但路径旧 → stale；支持短标记头 `# >>> lmss managed`
  const staleToml =
    '# >>> lmss managed\n' +
    '[mcp_servers.lmss]\n' +
    'command = "C:\\\\OldNode\\\\node.exe"\n' +
    `args = ['${EXPECTED.mcpEntryJs}']\n` +
    '# <<< lmss managed\n';
  assert.equal(classifyCodexTomlConfig(staleToml, EXPECTED).status, 'stale');
});

test('Codex TOML 无损增改删：各类换行/BOM/空行/无尾换行/中间段全部满足剥离后逐字节相等', () => {
  const samples = [
    '',
    'model = "gpt-5.4"\n',
    'model = "gpt-5.4"\r\napproval_policy = "on-request"\r\n',
    '# 顶部注释\r\n\r\n',
    '\uFEFFmodel = "o3"\r\n',
    'model = "no-trailing-newline"',
  ];

  for (const orig of samples) {
    const upserted = upsertCodexMcpLmss(orig, EXPECTED);
    assert.equal(classifyCodexTomlConfig(upserted, EXPECTED).status, 'connected');

    // 剥离标记段后必须与原文本逐字节一致
    assert.equal(
      Buffer.compare(
        Buffer.from(stripCodexManagedBlock(upserted), 'utf8'),
        Buffer.from(stripCodexManagedBlock(orig), 'utf8'),
      ),
      0,
      `upsert 破坏了段外字节: ${JSON.stringify(orig)}`,
    );

    // 二次更新路径（模拟搬目录）仍然逐字节无损
    const movedTarget: McpExpectedTarget = {
      nodeExe: 'D:\\Node22\\node.exe',
      mcpEntryJs: 'E:\\lmss-new\\dist\\mcp\\server.js',
    };
    assert.equal(classifyCodexTomlConfig(upserted, movedTarget).status, 'stale');
    const updated = upsertCodexMcpLmss(upserted, movedTarget);
    assert.equal(classifyCodexTomlConfig(updated, movedTarget).status, 'connected');
    assert.equal(
      Buffer.compare(
        Buffer.from(stripCodexManagedBlock(updated), 'utf8'),
        Buffer.from(orig, 'utf8'),
      ),
      0,
    );

    // 移除标记段后与初始原文逐字节 100% 相等
    const removed = removeCodexMcpLmss(updated, movedTarget);
    assert.equal(removed, orig);
    assert.equal(Buffer.compare(Buffer.from(removed!, 'utf8'), Buffer.from(orig, 'utf8')), 0);
  }

  // 标记段位于文件正中间时，原位更新不触碰前后任何字节
  const middleOrig =
    'model = "gpt-5"\n\n' +
    '# >>> lmss managed\n[mcp_servers.lmss]\ncommand = "node"\nargs = ["old"]\n# <<< lmss managed\n\n' +
    '[projects."D:\\\\work"]\ntrust_level = "trusted"\n';
  const middleUpdated = upsertCodexMcpLmss(middleOrig, EXPECTED);
  assert.equal(classifyCodexTomlConfig(middleUpdated, EXPECTED).status, 'connected');
  assert.equal(stripCodexManagedBlock(middleUpdated), stripCodexManagedBlock(middleOrig));
  assert.ok(middleUpdated.startsWith('model = "gpt-5"\n\n'));
  assert.ok(middleUpdated.endsWith('\n\n[projects."D:\\\\work"]\ntrust_level = "trusted"\n'));
});

test('buildOnboardingSnapshot：容器宿主优先（含 agy 映射）且跨家帮手优先排在首位', () => {
  // 主控是 claude，帮手启用了 claude + codex + agy → 跨家 codex, agy 排前面，同家 claude 排最后
  const snap1 = buildOnboardingSnapshot({
    wizardDone: true,
    hasTasks: false,
    enabledHarnesses: ['claude', 'codex', 'agy'],
    connectedHosts: ['claude', 'antigravity'],
  });
  assert.deepEqual(snap1.master, { id: 'claude', label: 'Claude Code' });
  assert.deepEqual(
    snap1.helpers.map((h) => h.id),
    ['codex', 'agy', 'claude'],
  );
  assert.deepEqual(snap1.hosts_connected, ['claude', 'antigravity']);

  // 侧栏传入 containerHost = 'agy' → 映射为 antigravity 主控，同家 agy 排到最后
  const snap2 = buildOnboardingSnapshot({
    wizardDone: true,
    hasTasks: true,
    enabledHarnesses: ['agy', 'claude'],
    connectedHosts: ['claude'],
    containerHost: 'agy',
  });
  assert.deepEqual(snap2.master, { id: 'antigravity', label: 'Antigravity' });
  assert.deepEqual(
    snap2.helpers.map((h) => h.id),
    ['claude', 'agy'],
  );

  // 尚未接入任何主控
  const snap3 = buildOnboardingSnapshot({
    wizardDone: false,
    hasTasks: false,
    enabledHarnesses: ['codex'],
    connectedHosts: [],
  });
  assert.equal(snap3.master, null);
  assert.deepEqual(snap3.helpers, [{ id: 'codex', label: 'Codex' }]);
});
