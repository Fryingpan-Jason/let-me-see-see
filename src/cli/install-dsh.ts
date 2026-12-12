// DeepSeek Harness 桌面端插件安装器：把仓库里的 dsh-plugin/ 填上本机路径生成到数据目录，
// 再用 DSH 自带的 pnpm 装进桌面端 profile（~/.dsh/profiles/desktop），并把它登记为 profile 的 bundle——与 DSH 插件管理器装本地插件做的是同一件事。
// 允许导入：node:child_process、node:fs/promises、node:path、node:os。

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** 插件包名（dsh-plugin/package.json 的 name）；profile 的 dependencies 与 dsh.profile.bundles 都按它登记。 */
export const DSH_PLUGIN_PACKAGE = 'lmss-dsh';

/** 模板里的占位符：都写成 JS 字符串字面量 "…"，安装时整段换成 JSON.stringify(值)，转义一次到位。 */
export interface DshPluginValues {
  nodeExe: string;
  mcpServerJs: string;
  panelUrl: string;
  iconDataUri: string;
}
const PLACEHOLDERS: Record<string, keyof DshPluginValues> = {
  __LMSS_NODE_EXE__: 'nodeExe',
  __LMSS_MCP_SERVER_JS__: 'mcpServerJs',
  __LMSS_PANEL_URL__: 'panelUrl',
  __LMSS_ICON_DATA_URI__: 'iconDataUri',
};
const TEMPLATED_EXT = new Set(['.js', '.mjs']);

/** DSH 桌面端 profile 目录（DSH_HOME 可覆盖 ~/.dsh）。 */
export function dshDesktopProfileDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
  return path.join(home, 'profiles', 'desktop');
}

/** DSH 安装包自带的 pnpm 入口（由 Node 运行）。 */
export function dshPnpmEntry(dshExe: string): string {
  return path.join(path.dirname(dshExe), 'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs');
}

/** 把模板目录原样复制到 outDir（先清空），.js / .mjs 里的占位符换成本机值；有占位符没换掉就报错。 */
export async function renderDshPlugin(templateDir: string, outDir: string, values: DshPluginValues): Promise<string[]> {
  const files: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const e of await fs.readdir(path.join(templateDir, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) await walk(r);
      else if (e.isFile()) files.push(r);
    }
  };
  await walk('');
  if (!files.includes('package.json')) throw new Error(`插件模板不完整：${templateDir} 里没有 package.json`);
  await fs.rm(outDir, { recursive: true, force: true });
  for (const rel of files) {
    const dest = path.join(outDir, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    if (!TEMPLATED_EXT.has(path.extname(rel))) {
      await fs.copyFile(path.join(templateDir, rel), dest);
      continue;
    }
    let text = await fs.readFile(path.join(templateDir, rel), 'utf8');
    for (const [token, key] of Object.entries(PLACEHOLDERS)) text = text.split(`"${token}"`).join(JSON.stringify(values[key]));
    const left = /__LMSS_[A-Z_]+__/.exec(text);
    if (left) throw new Error(`插件模板 ${rel} 里有不认识的占位符 ${left[0]}`);
    await fs.writeFile(dest, text, 'utf8');
  }
  return files.sort();
}

interface ProfileManifest {
  dependencies?: Record<string, string>;
  dsh?: { profile?: { bundles?: string[] } & Record<string, unknown> } & Record<string, unknown>;
  [k: string]: unknown;
}

async function readManifest(profileDir: string): Promise<ProfileManifest> {
  let text: string;
  try {
    text = await fs.readFile(path.join(profileDir, 'package.json'), 'utf8');
  } catch {
    throw new Error(`找不到 DeepSeek Harness 桌面端配置（${profileDir}\\package.json）：请先打开一次 DeepSeek Harness 桌面端`);
  }
  return JSON.parse(text) as ProfileManifest;
}

/** 与 DSH 写 profile package.json 的格式一致：两格缩进、结尾换行；先写临时文件再改名。 */
async function writeManifest(profileDir: string, m: ProfileManifest): Promise<void> {
  const file = path.join(profileDir, 'package.json');
  const tmp = `${file}.lmss-${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(m, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, file);
}

/** 把插件加进 / 移出 profile 的 bundle 清单（DSH 只加载清单里的 bundle）；没变化不写。 */
async function setBundleListed(profileDir: string, listed: boolean): Promise<void> {
  const m = await readManifest(profileDir);
  const bundles = m.dsh?.profile?.bundles ?? [];
  const has = bundles.includes(DSH_PLUGIN_PACKAGE);
  if (has === listed) return;
  const next = listed ? [...bundles, DSH_PLUGIN_PACKAGE] : bundles.filter((b) => b !== DSH_PLUGIN_PACKAGE);
  m.dsh = { ...m.dsh, profile: { ...m.dsh?.profile, bundles: next } };
  await writeManifest(profileDir, m);
}

/** 在 profile 目录里跑一次 pnpm；非 0 退出抛错并带上输出尾巴。 */
export type PnpmRunner = (args: string[], cwd: string) => Promise<void>;

export function nodePnpmRunner(nodeExe: string, pnpmEntry: string): PnpmRunner {
  return (args, cwd) =>
    new Promise((resolve, reject) => {
      const child = spawn(nodeExe, [pnpmEntry, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false });
      let out = '';
      const keep = (d: Buffer): void => void (out = (out + d.toString('utf8')).slice(-4000));
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
      child.once('error', reject);
      child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`pnpm ${args[0]} 失败（退出码 ${code}）：${out.trim()}`))));
    });
}

/**
 * pnpm 的 store 位置：profile 已装过依赖就沿用当时那个（记在 node_modules/.modules.yaml 的 storeDir，带 v<主版本> 后缀；
 * 换 store pnpm 会拒绝，实测 ERR_PNPM_UNEXPECTED_STORE），否则放在 profile 里（与 DSH 插件管理器一致），不落到用户目录的全局 store。
 */
export async function dshPnpmStoreDir(profileDir: string): Promise<string> {
  try {
    const text = await fs.readFile(path.join(profileDir, 'node_modules', '.modules.yaml'), 'utf8');
    let dir: string | undefined;
    try {
      const v = (JSON.parse(text) as { storeDir?: unknown }).storeDir;
      if (typeof v === 'string') dir = v;
    } catch {
      dir = /^storeDir:\s*['"]?(.+?)['"]?\s*$/m.exec(text)?.[1];
    }
    if (dir) return /^v\d+$/.test(path.basename(dir)) ? path.dirname(dir) : dir;
  } catch {
    /* 还没装过依赖 */
  }
  return path.join(profileDir, '.pnpm-store');
}

const pnpmCommon = async (profileDir: string): Promise<string[]> => [`--store-dir=${await dshPnpmStoreDir(profileDir)}`];

/** profile 里 pnpm 会改的两个文件：失败时原样恢复。 */
const RESTORED_FILES = ['package.json', 'pnpm-lock.yaml'];

async function snapshot(profileDir: string): Promise<Map<string, string | null>> {
  const m = new Map<string, string | null>();
  for (const f of RESTORED_FILES) m.set(f, await fs.readFile(path.join(profileDir, f), 'utf8').catch(() => null));
  return m;
}

async function restore(profileDir: string, snap: Map<string, string | null>): Promise<void> {
  for (const [f, text] of snap) {
    const file = path.join(profileDir, f);
    if (text === null) await fs.rm(file, { force: true });
    else await fs.writeFile(file, text, 'utf8');
  }
}

/**
 * 装进 DSH 桌面端 profile：pnpm add link:<pluginDir>（已装过会把链接改指到 pluginDir），再登记为 bundle。
 * 任何一步失败都把 package.json / pnpm-lock.yaml 恢复原样。
 */
export async function installDshPlugin(opts: { profileDir: string; pluginDir: string; pnpm: PnpmRunner }): Promise<void> {
  await readManifest(opts.profileDir); // 没有 profile 先报错，什么都不动
  const snap = await snapshot(opts.profileDir);
  try {
    await opts.pnpm(['add', `link:${opts.pluginDir.replace(/\\/g, '/')}`, ...(await pnpmCommon(opts.profileDir))], opts.profileDir);
    const m = await readManifest(opts.profileDir);
    if (!m.dependencies?.[DSH_PLUGIN_PACKAGE]) throw new Error(`pnpm 没有把 ${DSH_PLUGIN_PACKAGE} 加进依赖`);
    await setBundleListed(opts.profileDir, true);
  } catch (e) {
    await restore(opts.profileDir, snap).catch(() => undefined);
    throw e;
  }
}

/** pnpm remove 在 hoisted 布局下会留下指向插件目录的链接（实测）：只删链接本身，绝不跟进去删目标；不是链接就不动。 */
async function removeLeftoverLink(link: string): Promise<void> {
  const st = await fs.lstat(link).catch(() => null);
  if (!st?.isSymbolicLink()) return;
  await fs.unlink(link).catch(() => fs.rmdir(link));
}

/** 从 DSH 桌面端 profile 移除：先取消 bundle 登记，再 pnpm remove。本来没装返回 false。 */
export async function uninstallDshPlugin(opts: { profileDir: string; pnpm: PnpmRunner }): Promise<boolean> {
  const m = await readManifest(opts.profileDir);
  const listed = (m.dsh?.profile?.bundles ?? []).includes(DSH_PLUGIN_PACKAGE);
  const depended = Boolean(m.dependencies?.[DSH_PLUGIN_PACKAGE]);
  if (!listed && !depended) return false;
  const snap = await snapshot(opts.profileDir);
  try {
    await setBundleListed(opts.profileDir, false);
    if (depended) await opts.pnpm(['remove', DSH_PLUGIN_PACKAGE, ...(await pnpmCommon(opts.profileDir))], opts.profileDir);
    await removeLeftoverLink(path.join(opts.profileDir, 'node_modules', DSH_PLUGIN_PACKAGE));
  } catch (e) {
    await restore(opts.profileDir, snap).catch(() => undefined);
    throw e;
  }
  return true;
}
