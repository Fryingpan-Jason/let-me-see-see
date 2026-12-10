import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeDataDir, REPO_ROOT } from '../helpers.js';
import { DSH_PLUGIN_PACKAGE, dshDesktopProfileDir, dshPnpmStoreDir, installDshPlugin, renderDshPlugin, uninstallDshPlugin, type PnpmRunner } from '../../src/cli/install-dsh.js';

const VALUES = { nodeExe: "C:\\Program Files\\node's\\node.exe", mcpServerJs: 'D:\\AgentHub\\dist\\mcp\\server.js', panelUrl: 'http://127.0.0.1:43901/?host=dsh' };

const BASE_MANIFEST = { name: 'dsh-profile-desktop', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } };

async function profile(t: Parameters<typeof makeDataDir>[0], manifest: object = BASE_MANIFEST): Promise<string> {
  const dir = path.join(await makeDataDir(t), 'desktop');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  await fs.writeFile(path.join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  return dir;
}

const readJson = async (file: string): Promise<any> => JSON.parse(await fs.readFile(file, 'utf8'));

/** 假 pnpm：按 add / remove 改 profile 的 dependencies 与锁文件，记下每次参数。 */
function fakePnpm(calls: string[][], fail = false): PnpmRunner {
  return async (args, cwd) => {
    calls.push(args);
    const file = path.join(cwd, 'package.json');
    const m = await readJson(file);
    if (args[0] === 'add') m.dependencies = { ...m.dependencies, [DSH_PLUGIN_PACKAGE]: args[1] };
    if (args[0] === 'remove') delete m.dependencies?.[args[1]!];
    await fs.writeFile(file, JSON.stringify(m, null, 2) + '\n');
    await fs.writeFile(path.join(cwd, 'pnpm-lock.yaml'), 'changed\n');
    if (fail) throw new Error('pnpm boom');
  };
}

test('dshDesktopProfileDir：DSH_HOME 优先，否则 ~/.dsh', () => {
  assert.equal(dshDesktopProfileDir({ DSH_HOME: 'E:\\dsh' }), path.join('E:\\dsh', 'profiles', 'desktop'));
  assert.match(dshDesktopProfileDir({}), /\.dsh[\\/]profiles[\\/]desktop$/);
});

test('renderDshPlugin：仓库模板填上本机值（JSON 转义），非脚本文件原样复制，重装先清空旧文件', async (t) => {
  const out = path.join(await makeDataDir(t), 'dsh-plugin');
  await fs.mkdir(out, { recursive: true });
  await fs.writeFile(path.join(out, 'stale.txt'), 'old');
  const files = await renderDshPlugin(path.join(REPO_ROOT, 'dsh-plugin'), out, VALUES);
  assert.ok(files.includes('package.json') && files.includes(path.join('dsh', 'index.mjs')) && files.includes(path.join('dsh', 'client.js')));
  await assert.rejects(fs.access(path.join(out, 'stale.txt')));
  const index = await fs.readFile(path.join(out, 'dsh', 'index.mjs'), 'utf8');
  const client = await fs.readFile(path.join(out, 'dsh', 'client.js'), 'utf8');
  assert.ok(index.includes(JSON.stringify(VALUES.nodeExe)) && index.includes(JSON.stringify(VALUES.mcpServerJs)));
  assert.ok(client.includes(JSON.stringify(VALUES.panelUrl)));
  assert.doesNotMatch(index + client, /__AGENTHUB_/);
  assert.equal((await readJson(path.join(out, 'package.json'))).name, DSH_PLUGIN_PACKAGE, '包名与安装器登记的一致');
});

test('renderDshPlugin：模板里有不认识的占位符就报错', async (t) => {
  const root = await makeDataDir(t);
  const tpl = path.join(root, 'tpl');
  await fs.mkdir(tpl);
  await fs.writeFile(path.join(tpl, 'package.json'), '{}');
  await fs.writeFile(path.join(tpl, 'a.js'), 'const x = "__AGENTHUB_UNKNOWN__";');
  await assert.rejects(renderDshPlugin(tpl, path.join(root, 'out'), VALUES), /__AGENTHUB_UNKNOWN__/);
});

test('installDshPlugin：pnpm add link: 正斜杠路径、store 放在 profile 里；登记 bundle 且重装不重复', async (t) => {
  const dir = await profile(t);
  const calls: string[][] = [];
  await installDshPlugin({ profileDir: dir, pluginDir: 'C:\\Data\\AgentHub\\dsh-plugin', pnpm: fakePnpm(calls) });
  await installDshPlugin({ profileDir: dir, pluginDir: 'C:\\Data\\AgentHub\\dsh-plugin', pnpm: fakePnpm(calls) });
  assert.deepEqual(calls[0], ['add', 'link:C:/Data/AgentHub/dsh-plugin', `--store-dir=${path.join(dir, '.pnpm-store')}`]);
  const m = await readJson(path.join(dir, 'package.json'));
  assert.deepEqual(m.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', DSH_PLUGIN_PACKAGE]);
  assert.equal(m.name, 'dsh-profile-desktop', '其余字段原样保留');
});

test('installDshPlugin：pnpm 失败时 package.json 与锁文件恢复原样', async (t) => {
  const dir = await profile(t);
  const before = await fs.readFile(path.join(dir, 'package.json'), 'utf8');
  await assert.rejects(installDshPlugin({ profileDir: dir, pluginDir: 'C:\\x', pnpm: fakePnpm([], true) }), /pnpm boom/);
  assert.equal(await fs.readFile(path.join(dir, 'package.json'), 'utf8'), before);
  assert.equal(await fs.readFile(path.join(dir, 'pnpm-lock.yaml'), 'utf8'), "lockfileVersion: '9.0'\n");
});

test('installDshPlugin：没打开过 DSH（没有 profile）就报错，什么都不跑', async (t) => {
  const calls: string[][] = [];
  await assert.rejects(installDshPlugin({ profileDir: path.join(await makeDataDir(t), 'nope'), pluginDir: 'C:\\x', pnpm: fakePnpm(calls) }), /请先打开一次 DeepSeek Harness/);
  assert.equal(calls.length, 0);
});

test('uninstallDshPlugin：取消 bundle 登记并 pnpm remove；没装返回 false 且不跑 pnpm', async (t) => {
  const dir = await profile(t);
  const calls: string[][] = [];
  assert.equal(await uninstallDshPlugin({ profileDir: dir, pnpm: fakePnpm(calls) }), false);
  assert.equal(calls.length, 0);
  await installDshPlugin({ profileDir: dir, pluginDir: 'C:\\x', pnpm: fakePnpm(calls) });
  // pnpm remove 留下的目录链接：卸载只删链接，目标原封不动
  const target = path.join(path.dirname(dir), 'plugin-target');
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'keep.txt'), 'x');
  await fs.mkdir(path.join(dir, 'node_modules'));
  await fs.symlink(target, path.join(dir, 'node_modules', DSH_PLUGIN_PACKAGE), 'junction');
  assert.equal(await uninstallDshPlugin({ profileDir: dir, pnpm: fakePnpm(calls) }), true);
  await assert.rejects(fs.lstat(path.join(dir, 'node_modules', DSH_PLUGIN_PACKAGE)));
  assert.equal(await fs.readFile(path.join(target, 'keep.txt'), 'utf8'), 'x');
  assert.deepEqual(calls.at(-1)?.slice(0, 2), ['remove', DSH_PLUGIN_PACKAGE]);
  const m = await readJson(path.join(dir, 'package.json'));
  assert.deepEqual(m.dsh.profile.bundles, BASE_MANIFEST.dsh.profile.bundles);
  assert.equal(m.dependencies[DSH_PLUGIN_PACKAGE], undefined);
});

test('dshPnpmStoreDir：沿用已装依赖时的 store（去掉 v<主版本> 后缀，JSON 或 YAML 都认），没装过用 profile 里的', async (t) => {
  const dir = await profile(t);
  assert.equal(await dshPnpmStoreDir(dir), path.join(dir, '.pnpm-store'));
  await fs.mkdir(path.join(dir, 'node_modules'));
  const meta = path.join(dir, 'node_modules', '.modules.yaml');
  await fs.writeFile(meta, JSON.stringify({ storeDir: 'D:\\Env\\pnpm\\store\\v11' }));
  assert.equal(await dshPnpmStoreDir(dir), 'D:\\Env\\pnpm\\store');
  await fs.writeFile(meta, "layoutVersion: 5\nstoreDir: 'E:\\store'\n");
  assert.equal(await dshPnpmStoreDir(dir), 'E:\\store');
});
