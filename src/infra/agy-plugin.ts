// Layer 1：Antigravity 侧栏插件安装器与探测——把「让我看看」面板以 sidecar 形式写进 ~/.gemini/config/plugins/lmss。
// 允许导入：node:fs、node:fs/promises、node:os、node:path。

import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PLUGIN_NAME = 'lmss';
const DISPLAY_NAME = '让我看看';

export function agyGeminiDir(_env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.gemini');
}

export function agyPluginsDir(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  const override = env.LMSS_AGY_PLUGINS_DIR?.trim();
  if (override) return override;
  return path.join(agyGeminiDir(env, homeDir), 'config', 'plugins');
}

/** 是否检测到 Antigravity 宿主环境：配置了覆写目录或本机已有 ~/.gemini 目录。 */
export function isAgyHostDetected(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): boolean {
  if (env.LMSS_AGY_PLUGINS_DIR?.trim()) return true;
  return existsSync(agyGeminiDir(env, homeDir));
}

/** Antigravity 侧栏 sidecar 插件是否已安装（LMSS_AGY_PLUGINS_DIR 可覆写插件根目录）。 */
export function agySidecarInstalled(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): boolean {
  return existsSync(path.join(agyPluginsDir(env, homeDir), PLUGIN_NAME, 'sidecars', 'lmss_panel', 'sidecar.json'));
}

export async function installAgyPlugin(opts: {
  pluginsDir: string;
  nodeExe: string;
  sidecarJs: string;
  iconPng: string;
  version: string;
}): Promise<{ dir: string; files: string[] }> {
  if (!path.isAbsolute(opts.nodeExe)) throw new Error(`node 路径必须是绝对路径：${opts.nodeExe}`);
  if (!path.isAbsolute(opts.sidecarJs)) throw new Error(`sidecar 入口必须是绝对路径：${opts.sidecarJs}`);
  if (!path.isAbsolute(opts.iconPng)) throw new Error(`图标路径必须是绝对路径：${opts.iconPng}`);
  try {
    await fs.access(opts.sidecarJs);
  } catch {
    throw new Error(`找不到 sidecar 入口：${opts.sidecarJs}，请先运行 npm run build`);
  }
  try {
    await fs.access(opts.iconPng);
  } catch {
    throw new Error(`找不到插件图标：${opts.iconPng}`);
  }

  const dir = path.resolve(opts.pluginsDir, PLUGIN_NAME);
  const pluginJson = {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: PLUGIN_NAME,
    displayName: DISPLAY_NAME,
    version: opts.version,
    description: '调度 Claude Code / Codex / Antigravity 子代理，在侧栏实时看、插话、交还主控。',
    logo: 'assets/icon.png',
  };
  const sidecarJson = {
    command: opts.nodeExe,
    args: [opts.sidecarJs],
    restart_policy: 'always',
    display_name: DISPLAY_NAME,
    has_web_ui: true,
    agent_permissions: { allows_user_interactions: false },
    ui_config: {
      display_name: DISPLAY_NAME,
      views: [
        { path: '/', entrypoint: 'SIDECAR_UI_ENTRYPOINT_SIDEBAR', title: DISPLAY_NAME },
        { path: '/', entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE', title: DISPLAY_NAME },
      ],
    },
  };

  const textEntries: Array<[string, string]> = [
    [path.join(dir, 'plugin.json'), JSON.stringify(pluginJson, null, 2) + '\n'],
    [path.join(dir, 'sidecars', 'lmss_panel', 'sidecar.json'), JSON.stringify(sidecarJson, null, 2) + '\n'],
  ];
  for (const [file, content] of textEntries) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, 'utf8');
  }
  const iconDest = path.join(dir, 'assets', 'icon.png');
  await fs.mkdir(path.dirname(iconDest), { recursive: true });
  await fs.copyFile(opts.iconPng, iconDest);
  return { dir, files: [...textEntries.map(([f]) => f), iconDest] };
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
    throw new Error(`${dir} 里没有可识别的 plugin.json，不是「让我看看」安装的，已拒绝删除`);
  }
  if (name !== PLUGIN_NAME) throw new Error(`${dir} 的 plugin.json 名称不是 ${PLUGIN_NAME}，不是「让我看看」安装的，已拒绝删除`);
  await fs.rm(dir, { recursive: true, force: true });
  return true;
}
