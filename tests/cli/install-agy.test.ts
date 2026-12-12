import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeDataDir, REPO_ROOT } from '../helpers.js';
import { agyPluginsDir, installAgyPlugin, uninstallAgyPlugin } from '../../src/cli/install-agy.js';

const ICON_PNG = path.join(REPO_ROOT, 'assets', 'icon-256.png');

async function setup(t: Parameters<typeof makeDataDir>[0]) {
  const root = await makeDataDir(t);
  const pluginsDir = path.join(root, 'plugins');
  const sidecarJs = path.join(root, 'agy-sidecar.js');
  await fs.writeFile(sidecarJs, '// dummy\n');
  const nodeExe = path.join(root, 'node.exe');
  return { root, pluginsDir, sidecarJs, nodeExe, iconPng: ICON_PNG };
}

test('installAgyPlugin 写入三个文件且结构正确（使用 V2 PNG 图标）', async (t) => {
  const s = await setup(t);
  const r = await installAgyPlugin({ pluginsDir: s.pluginsDir, nodeExe: s.nodeExe, sidecarJs: s.sidecarJs, iconPng: s.iconPng, version: '1.2.3' });
  assert.equal(r.dir, path.join(s.pluginsDir, 'lmss'));
  assert.equal(r.files.length, 3);
  const plugin = JSON.parse(await fs.readFile(path.join(r.dir, 'plugin.json'), 'utf8'));
  assert.equal(plugin.name, 'lmss');
  assert.equal(plugin.displayName, '让我看看');
  assert.equal(plugin.version, '1.2.3');
  assert.equal(plugin.logo, 'assets/icon.png');
  const sc = JSON.parse(await fs.readFile(path.join(r.dir, 'sidecars', 'lmss_panel', 'sidecar.json'), 'utf8'));
  assert.equal(sc.command, s.nodeExe);
  assert.deepEqual(sc.args, [s.sidecarJs]);
  assert.equal(sc.restart_policy, 'always');
  assert.equal(sc.display_name, '让我看看');
  assert.equal(sc.has_web_ui, true);
  assert.deepEqual(sc.agent_permissions, { allows_user_interactions: false });
  assert.deepEqual(
    sc.ui_config.views.map((v: { entrypoint: string }) => v.entrypoint),
    ['SIDECAR_UI_ENTRYPOINT_SIDEBAR', 'SIDECAR_UI_ENTRYPOINT_AUX_PANE'],
  );
  const png = await fs.readFile(path.join(r.dir, 'assets', 'icon.png'));
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], '复制的是合法 PNG 文件');
});

test('installAgyPlugin 重复安装幂等', async (t) => {
  const s = await setup(t);
  const opts = { pluginsDir: s.pluginsDir, nodeExe: s.nodeExe, sidecarJs: s.sidecarJs, iconPng: s.iconPng, version: '1.0.0' };
  const a = await installAgyPlugin(opts);
  const before = await fs.readFile(a.files[1]!, 'utf8');
  const b = await installAgyPlugin(opts);
  assert.deepEqual(a.files, b.files);
  assert.equal(await fs.readFile(b.files[1]!, 'utf8'), before);
});

test('installAgyPlugin 拒绝相对路径与缺失的 sidecar 入口或图标', async (t) => {
  const s = await setup(t);
  await assert.rejects(installAgyPlugin({ pluginsDir: s.pluginsDir, nodeExe: 'node', sidecarJs: s.sidecarJs, iconPng: s.iconPng, version: '1' }), /绝对路径/);
  await assert.rejects(installAgyPlugin({ pluginsDir: s.pluginsDir, nodeExe: s.nodeExe, sidecarJs: 'dist/sidecar.js', iconPng: s.iconPng, version: '1' }), /绝对路径/);
  await assert.rejects(installAgyPlugin({ pluginsDir: s.pluginsDir, nodeExe: s.nodeExe, sidecarJs: s.sidecarJs, iconPng: 'assets/icon.png', version: '1' }), /绝对路径/);
  const missing = path.join(s.root, 'nope.js');
  await assert.rejects(
    installAgyPlugin({ pluginsDir: s.pluginsDir, nodeExe: s.nodeExe, sidecarJs: missing, iconPng: s.iconPng, version: '1' }),
    (e: Error) => e.message.includes('找不到 sidecar 入口') && e.message.includes('npm run build'),
  );
});

test('uninstallAgyPlugin 只删自己的插件', async (t) => {
  const s = await setup(t);
  assert.equal(await uninstallAgyPlugin(s.pluginsDir), false);
  await installAgyPlugin({ pluginsDir: s.pluginsDir, nodeExe: s.nodeExe, sidecarJs: s.sidecarJs, iconPng: s.iconPng, version: '1.0.0' });
  assert.equal(await uninstallAgyPlugin(s.pluginsDir), true);
  await assert.rejects(fs.access(path.join(s.pluginsDir, 'lmss')));
});

test('uninstallAgyPlugin 拒绝删除别人的 plugin.json 或缺失 plugin.json', async (t) => {
  const s = await setup(t);
  const dir = path.join(s.pluginsDir, 'lmss');
  await fs.mkdir(dir, { recursive: true });
  await assert.rejects(uninstallAgyPlugin(s.pluginsDir));
  await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'other' }));
  await assert.rejects(uninstallAgyPlugin(s.pluginsDir));
  await fs.access(path.join(dir, 'plugin.json'));
});

test('agyPluginsDir 优先用 LMSS_AGY_PLUGINS_DIR', () => {
  assert.equal(agyPluginsDir({ LMSS_AGY_PLUGINS_DIR: 'X:\\plugins' }), 'X:\\plugins');
  assert.match(agyPluginsDir({}), /\.gemini[\\/]config[\\/]plugins$/);
});
