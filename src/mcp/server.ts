// Layer 5：插在主控上的 MCP 插座（stdio，服务名固定 lmss）——组合根，把标准工具、面板界面与宿主识别接成一个 MCP Server。
// 允许导入：node:fs、node:url、@modelcontextprotocol/sdk、../shared/types.js（仅类型）、../shared/harnesses.js（仅类型）、../shared/protocol-utils.js、
//           ./daemon-client.js、./descriptions.js、./host-detect.js、./scopes.js、./tools.js、./apps.js、./tool-util.js（仅类型）、
//           ../shared/panel-snapshot.js（仅再导出 formatHostName）。
// （绝不导入 registry-store 或 adapters；与 Daemon 只经 HTTP 对话，见 daemon-client.ts。）
//
// - 本文件只做组装、initialize 后的能力协商与入口启动；原有对外导出（常量 / 文案 / detectMasterHost 等）沿用原路径，具体实现见各子模块：
//   descriptions（文案）、daemon-client（Daemon 客户端）、tool-util（结果外壳）、host-detect（宿主识别）、scopes（对话作用域）、tools（7 个标准工具）、apps（面板界面）。
// - LMSS_CHILD=1（或过渡期旧 AGENTHUB_CHILD=1，自己是子代理）：返回空工具列表，拒绝一切调用。
// - Daemon 没开：所有工具直接返回引导用户双击打开「让我看看」(lmss.exe) 的提示，绝不暗中拉起。
// - 每次调用现读 runtime.json，Daemon 重启换了端口 / 令牌也能自动跟上。
// - 工具描述见 descriptions.ts。
// - 客户端没声明 MCP Apps 能力时只有 7 个纯文本工具：UI 工具与资源默认禁用、spawn 不带 _meta，
//   initialize 声明了能力才打开。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ModelCatalogSnapshot } from '../shared/types.js';
import type { HarnessId } from '../shared/harnesses.js';
import { isChildProcess } from '../shared/protocol-utils.js';
import { loadSpawnCatalogState } from './daemon-client.js';
import { CHILD_REFUSED_MESSAGE, serverInstructions, spawnDescription, waitDescription, watchCommand } from './descriptions.js';
import {
  AGY_UI_EXTENSION,
  FALLBACK_WAIT_PROFILE,
  agySidecarInstalled,
  detectMasterHost,
  detectUiSupport,
  oneConversationPerProcess,
  waitProfileFor,
  type PanelMode,
  type WaitProfile,
} from './host-detect.js';
import { createScopes } from './scopes.js';
import { registerStandardTools } from './tools.js';
import { CARD_URI, CODEX_PANEL_META, PANEL_URI, registerAppSurface } from './apps.js';
import type { Json } from './tool-util.js';

export const SERVER_NAME = 'lmss';
export const SERVER_TITLE = '让我看看';
export const SERVER_VERSION = '0.1.1';

export { formatHostName } from '../shared/panel-snapshot.js';
export {
  APP_TOOL_DESCRIPTIONS,
  CHILD_REFUSED_MESSAGE,
  NOT_RUNNING_MESSAGE,
  SCOPE_EXPIRED_MESSAGE,
  TOOL_DESCRIPTIONS,
  serverInstructions,
  spawnDescription,
  waitDescription,
  watchCommand,
} from './descriptions.js';
export { AGY_UI_EXTENSION, UI_EXTENSION, detectMasterHost, detectUiSupport } from './host-detect.js';
export { APP_MIME, CARD_URI, PANEL_URI } from './apps.js';

function loadServerIcons(): Array<{ src: string; mimeType: string; sizes: string[] }> | undefined {
  for (const rel of ['../mcp-app/icon-64.png', '../../assets/icon-64.png']) {
    try {
      const png = readFileSync(new URL(rel, import.meta.url));
      return [{ src: `data:image/png;base64,${png.toString('base64')}`, mimeType: 'image/png', sizes: ['64x64'] }];
    } catch {
      /* 尝试下一候选路径 */
    }
  }
  return undefined;
}

const SERVER_ICONS = loadServerIcons();

/** 主控后台跑 lmss watch 用的 CLI 入口（与本文件同在 dist 下；仓库与安装器两种形态一致）。 */
const CLI_ENTRY_JS = fileURLToPath(new URL('../cli/index.js', import.meta.url));

function serverInfo() {
  return {
    name: SERVER_NAME,
    title: SERVER_TITLE,
    version: SERVER_VERSION,
    ...(SERVER_ICONS ? { icons: SERVER_ICONS } : {}),
  };
}

export function buildLmssServer(
  initialCatalog?: Partial<ModelCatalogSnapshot>,
  initialEnabled?: readonly HarnessId[],
): McpServer {
  const server = new McpServer(serverInfo(), { instructions: serverInstructions(agySidecarInstalled()) });
  const scopes = createScopes();
  let ui = false;
  let panelMode: PanelMode = 'window';
  let waitProfile: WaitProfile = FALLBACK_WAIT_PROFILE;
  const getHost = (): string | undefined => detectMasterHost(server.server.getClientVersion()?.name);
  const masterHost = (): Json => {
    const host = getHost();
    return host ? { master_host: host } : {};
  };

  let refreshingCatalog = false;
  const refreshSpawnDescription = (): void => {
    if (refreshingCatalog) return;
    refreshingCatalog = true;
    void loadSpawnCatalogState(250)
      .then(({ catalog, enabled }) => {
        const next = spawnDescription(catalog, enabled);
        if (next !== spawn.description) spawn.update({ description: next });
      })
      .catch(() => undefined)
      .finally(() => {
        refreshingCatalog = false;
      });
  };

  const { spawn, wait } = registerStandardTools(server, scopes, {
    getHost,
    masterHost,
    uiEnabled: () => ui,
    panelMode: () => panelMode,
    waitProfile: () => waitProfile,
    sessionScoped: () => oneConversationPerProcess(server.server.getClientVersion()?.name),
    spawnDescription: spawnDescription(initialCatalog, initialEnabled),
    onCatalogMaybeChanged: refreshSpawnDescription,
  });

  const appSurface = registerAppSurface(server, scopes, getHost);
  // 能力要到 initialize 才知道，而资源能力必须在连接前注册：所以先全部注册、默认禁用，这里再按客户端打开
  server.server.oninitialized = () => {
    // wait：按宿主实测给默认 / 上限秒数；能用后台命令唤醒的宿主附上可直接跑的 watch 命令（tools/list 在 initialized 之后才来，直接改字段即可）
    waitProfile = waitProfileFor(server.server.getClientVersion()?.name);
    wait.description = waitDescription(
      waitProfile,
      waitProfile.watchShell ? watchCommand(waitProfile.watchShell, process.execPath, CLI_ENTRY_JS) : undefined,
      waitProfile.watchShell ?? undefined,
    );
    const support = detectUiSupport(server.server.getClientCapabilities());
    ui = support.supportsMcpApps;
    const codex = getHost() === 'codex';
    if (codex) {
      // ChatGPT 桌面端是用一条不声明 MCP Apps 的连接来找侧栏入口的，所以 Codex 的每条连接都要列出入口。
      // Codex CLI 也走这里：它没有界面，调 open_panel 就弹独立小窗。
      appSurface.openPanel.title = SERVER_TITLE;
      appSurface.openPanel._meta = CODEX_PANEL_META;
      for (const item of appSurface.entry) item.enabled = true;
    }
    if (!ui) return;
    spawn._meta = { ui: { resourceUri: CARD_URI } };
    // 面板只有一份：Antigravity 装了侧栏 sidecar 就在侧栏；ChatGPT 桌面端内嵌；其余宿主（Claude 等）弹独立小窗；
    // 没装 sidecar 的 Antigravity 还沿用旧的辅助栏面板
    panelMode = support.supportsAgyAuxPane ? (agySidecarInstalled() ? 'agy-sidecar' : 'agy-legacy') : codex ? 'codex' : 'window';
    appSurface.setPanelMode(panelMode);
    if (panelMode === 'agy-legacy') {
      appSurface.openPanel._meta = {
        ui: { resourceUri: PANEL_URI },
        [AGY_UI_EXTENSION]: { entrypoints: [{ type: 'aux_pane', title: SERVER_TITLE }, { type: 'global', title: SERVER_TITLE }] },
      };
    } else if (panelMode !== 'codex') {
      delete appSurface.openPanel._meta;
    }
    for (const item of appSurface) item.enabled = true;
  };

  return server;
}

/** 子代理模式：声明工具能力但列表为空，任何调用一律拒绝。 */
export function buildChildModeServer(): Server {
  const server = new Server(serverInfo(), { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({
    content: [{ type: 'text' as const, text: CHILD_REFUSED_MESSAGE }],
    isError: true,
  }));
  return server;
}

function isEntryPoint(): boolean {
  return /[\\/]mcp[\\/]server\.js$/.test(process.argv[1] ?? '');
}

if (isEntryPoint()) {
  const transport = new StdioServerTransport();
  let server: McpServer | Server;
  if (isChildProcess(process.env)) {
    server = buildChildModeServer();
  } else {
    const state = await loadSpawnCatalogState(250).catch(() => ({ catalog: undefined, enabled: undefined }));
    server = buildLmssServer(state.catalog, state.enabled);
  }
  await server.connect(transport);
}
