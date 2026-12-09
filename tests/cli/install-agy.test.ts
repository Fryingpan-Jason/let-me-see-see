import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeDataDir } from '../helpers.js';
import { agyPluginsDir, installAgyPlugin, uninstallAgyPlugin } from '../../src/cli/install-agy.js';

async function setup(t: Parameters<typeof makeDataDir>[0]) {
  const root = await makeDataDir(t);
  const pluginsDir = path.join(root, 'plugins');
  const sidecarJs = path.join(root, 'agy-sidecar.js');
  await fs.writeFile(sidecarJs, '// dummy\n');
  const nodeExe = path.join(root, 'node.exe');
  return { root, pluginsDir, sidecarJs, nodeExe };
}

test('installAgyPlugin 写入三个文件且结构正确', async (t) => {
  const s = await setup(t);
  const r = await installAgyPlugin({ pluginsDir: s.pluginsDir, nodeExe: s.nodeExe, sidecarJs: s.sidecarJs, version: '1.2.3' });
  assert.equal(r.dir, path.join(s.pluginsDir, 'agenthub'));
  assert.equal(r.files.length, 3);
  const plugin = JSON.parse(await fs.readFile(path.join(r.dir, 'plugin.json'), 'utf8'));
  assert.equal(plugin.name, 'agenthub');
  assert.equal(plugin.version, '1.2.3');
  assert.equal(plugin.logo, 'assets/icon.svg');
  const sc = JSON.parse(await fs.readFile(path.join(r.dir, 'sidecars', 'agenthub_panel', 'sidecar.json'), 'utf8'));
  assert.equal(sc.command, s.nodeExe);
  assert.deepEqual(sc.args, [s.sidecarJs]);
  assert.equal(sc.restart_policy, 'always');
  assert.equal(sc.has_web_ui, true);
  assert.deepEqual(sc.agent_permissions, { allows_user_interactions: false });
  assert.deepEqual(
    sc.ui_config.views.map((v: { entrypoint: string }) => v.entrypoint),
    ['SIDECAR_UI_ENTRYPOINT_SIDEBAR', 'SIDECAR_UI_ENTRYPOINT_AUX_PANE'],
  );
  const svg = await fs.readFile(path.join(r.dir, 'assets', 'icon.svg'), 'utf8');
  assert.match(svg, /currentColor/);
  assert.ok(svg.length < 1024);
});

test('installAgyPlugin 重复安装幂等', async (t) => {
  const s = await setup(t);
  const opts = { pluginsDir: s.pluginsDir, nodeExe: s.nodeExe, sidecarJs: s.sidecarJs, version: '1.0.0' };
  const a = await installAgyPlugin(opts);
  const before = await fs.readFile(a.files[1]!, 'utf8');
  const b = await installAgyPlugin(opts);
  assert.deepEqual(a.files, b.files);
  assert.equal(await fs.readFile(b.files[1]!, 'utf8'), before);
});

test('installAgyPlugin 拒绝相对路径与缺失的 sidecar 入口', async (t) => {
  const s = await setup(t);
  await assert.rejects(installAgyPlugin({ pluginsDir: s.pluginsDir, nodeExe: 'node', sidecarJs: s.sidecarJs, version: '1' }), /绝对路径/);
  await assert.rejects(installAgyPlugin({ pluginsDir: s.pluginsDir, nodeExe: s.nodeExe, sidecarJs: 'dist/sidecar.js', version: '1' }), /绝对路径/);
  const missing = path.join(s.root, 'nope.js');
  await assert.rejects(
    installAgyPlugin({ pluginsDir: s.pluginsDir, nodeExe: s.nodeExe, sidecarJs: missing, version: '1' }),
    (e: Error) => e.message.includes('找不到 sidecar 入口') && e.message.includes('npm run build'),
  );
});

test('uninstallAgyPlugin 只删自己的插件', async (t) => {
  const s = await setup(t);
  assert.equal(await uninstallAgyPlugin(s.pluginsDir), false);
  await installAgyPlugin({ pluginsDir: s.pluginsDir, nodeExe: s.nodeExe, sidecarJs: s.sidecarJs, version: '1.0.0' });
  assert.equal(await uninstallAgyPlugin(s.pluginsDir), true);
  await assert.rejects(fs.access(path.join(s.pluginsDir, 'agenthub')));
});

test('uninstallAgyPlugin 拒绝删除别人的 plugin.json 或缺失 plugin.json', async (t) => {
  const s = await setup(t);
  const dir = path.join(s.pluginsDir, 'agenthub');
  await fs.mkdir(dir, { recursive: true });
  await assert.rejects(uninstallAgyPlugin(s.pluginsDir));
  await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'other' }));
  await assert.rejects(uninstallAgyPlugin(s.pluginsDir));
  await fs.access(path.join(dir, 'plugin.json'));
});

test('agyPluginsDir 优先用 AGENTHUB_AGY_PLUGINS_DIR', () => {
  assert.equal(agyPluginsDir({ AGENTHUB_AGY_PLUGINS_DIR: 'X:\\plugins' }), 'X:\\plugins');
  assert.match(agyPluginsDir({}), /\.gemini[\\/]config[\\/]plugins$/);
});
