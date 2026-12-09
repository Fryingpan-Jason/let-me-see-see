// Antigravity 侧栏插件安装器：把 AgentHub 面板以 sidecar 形式写进 ~/.gemini/config/plugins/agenthub。
// 允许导入：node:fs/promises、node:path、node:os。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PLUGIN_NAME = 'agenthub';

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
  <circle cx="12" cy="12" r="3"/>
  <path d="M12 9V5.5M14.6 13.5l3 1.7M9.4 13.5l-3 1.7"/>
  <circle cx="12" cy="4" r="1.5"/>
  <circle cx="19" cy="16" r="1.5"/>
  <circle cx="5" cy="16" r="1.5"/>
</svg>
`;

export function agyPluginsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGENTHUB_AGY_PLUGINS_DIR;
  if (override) return override;
  return path.join(os.homedir(), '.gemini', 'config', 'plugins');
}

export async function installAgyPlugin(opts: {
  pluginsDir: string;
  nodeExe: string;
  sidecarJs: string;
  version: string;
}): Promise<{ dir: string; files: string[] }> {
  if (!path.isAbsolute(opts.nodeExe)) throw new Error(`node 路径必须是绝对路径：${opts.nodeExe}`);
  if (!path.isAbsolute(opts.sidecarJs)) throw new Error(`sidecar 入口必须是绝对路径：${opts.sidecarJs}`);
  try {
    await fs.access(opts.sidecarJs);
  } catch {
    throw new Error(`找不到 sidecar 入口：${opts.sidecarJs}，请先运行 npm run build`);
  }

  const dir = path.resolve(opts.pluginsDir, PLUGIN_NAME);
  const pluginJson = {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: PLUGIN_NAME,
    displayName: 'AgentHub',
    version: opts.version,
    description: '调度 Claude Code / Codex / Antigravity 子代理，在侧栏实时看、插话、交还主控。',
    logo: 'assets/icon.svg',
  };
  const sidecarJson = {
    command: opts.nodeExe,
    args: [opts.sidecarJs],
    restart_policy: 'always',
    display_name: 'AgentHub',
    has_web_ui: true,
    agent_permissions: { allows_user_interactions: false },
    ui_config: {
      display_name: 'AgentHub',
      views: [
        { path: '/', entrypoint: 'SIDECAR_UI_ENTRYPOINT_SIDEBAR', title: 'AgentHub' },
        { path: '/', entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE', title: 'AgentHub' },
      ],
    },
  };

  const entries: Array<[string, string]> = [
    [path.join(dir, 'plugin.json'), JSON.stringify(pluginJson, null, 2) + '\n'],
    [path.join(dir, 'sidecars', 'agenthub_panel', 'sidecar.json'), JSON.stringify(sidecarJson, null, 2) + '\n'],
    [path.join(dir, 'assets', 'icon.svg'), ICON_SVG],
  ];
  for (const [file, content] of entries) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, 'utf8');
  }
  return { dir, files: entries.map(([f]) => f) };
}

export async function uninstallAgyPlugin(pluginsDir: string): Promise<boolean> {
  const dir = path.resolve(pluginsDir, PLUGIN_NAME);
  try {
    await fs.access(dir);
  } catch {
    return false;
  }
  let name: unknown;
  try {
    name = (JSON.parse(await fs.readFile(path.join(dir, 'plugin.json'), 'utf8')) as { name?: unknown }).name;
  } catch {
    throw new Error(`${dir} 里没有可识别的 plugin.json，不是 AgentHub 安装的，已拒绝删除`);
  }
  if (name !== PLUGIN_NAME) throw new Error(`${dir} 的 plugin.json 名称不是 agenthub，不是 AgentHub 安装的，已拒绝删除`);
  await fs.rm(dir, { recursive: true, force: true });
  return true;
}
