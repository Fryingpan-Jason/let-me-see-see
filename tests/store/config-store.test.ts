import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ConfigError, ConfigStore } from '../../src/store/config-store.js';
import { readEnabledHarnesses } from '../../src/infra/config-file.js';
import { DEFAULT_CONFIG } from '../../src/shared/types.js';
import { HARNESS_IDS } from '../../src/shared/harnesses.js';
import { makeTempDir } from '../helpers.js';

test('首次 load：文件不存在则写出默认配置', async (t) => {
  const file = path.join(await makeTempDir(t), 'config.json');
  const store = new ConfigStore(file);
  assert.deepEqual(await store.load(), DEFAULT_CONFIG);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), DEFAULT_CONFIG);
});

test('load：旧文件缺字段时用默认值补齐（含 profiles 子项）', async (t) => {
  const file = path.join(await makeTempDir(t), 'config.json');
  await fs.writeFile(file, JSON.stringify({ watchdogMinutes: 9, profiles: { codex: { work: { configDir: 'D:\\c' } } } }));
  const cfg = await new ConfigStore(file).load();
  assert.equal(cfg.watchdogMinutes, 9);
  assert.equal(cfg.autoRoundLimit, DEFAULT_CONFIG.autoRoundLimit);
  assert.deepEqual(cfg.profiles.codex, { work: { configDir: 'D:\\c' } });
  assert.deepEqual(cfg.profiles.claude, DEFAULT_CONFIG.profiles.claude);
});

test('load：非法值、未知字段、损坏 JSON 都拒绝启动（不静默回落）', async (t) => {
  const dir = await makeTempDir(t);
  const cases: Array<[string, RegExp]> = [
    [JSON.stringify({ watchdogMinutes: 0 }), /watchdogMinutes/],
    [JSON.stringify({ port: 'abc' }), /port/],
    [JSON.stringify({ typoField: 1 }), /不合法/],
    [JSON.stringify({ profiles: [] }), /profiles/],
    [JSON.stringify({ profiles: 'x' }), /profiles/],
    [JSON.stringify({ profiles: null }), /profiles/],
    ['{"port":', /已损坏/],
  ];
  for (const [i, [content, pattern]] of cases.entries()) {
    const file = path.join(dir, `c${i}.json`);
    await fs.writeFile(file, content);
    await assert.rejects(new ConfigStore(file).load(), pattern);
  }
});

test('patch：校验后落盘并立即生效；未知字段与越界值被拒且不改原配置', async (t) => {
  const file = path.join(await makeTempDir(t), 'config.json');
  const store = new ConfigStore(file);
  await store.load();
  const updated = await store.patch({ autoRoundLimit: 3, authWrapperPrompt: '新包装语' });
  assert.equal(updated.autoRoundLimit, 3);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).authWrapperPrompt, '新包装语');
  await assert.rejects(store.patch({ bogus: 1 }), ConfigError);
  await assert.rejects(store.patch({ maxWaitTextChars: 10 }), ConfigError);
  assert.equal(store.get().maxWaitTextChars, DEFAULT_CONFIG.maxWaitTextChars);
  assert.equal((await new ConfigStore(file).load()).autoRoundLimit, 3, '重启后仍是修改后的值');
});

test('patch：并发修改不同字段互不覆盖', async (t) => {
  const file = path.join(await makeTempDir(t), 'config.json');
  const store = new ConfigStore(file);
  await store.load();
  await Promise.all([store.patch({ watchdogMinutes: 7 }), store.patch({ idleRecycleMinutes: 20 }), store.patch({ autoRoundLimit: 2 })]);
  const reloaded = await new ConfigStore(file).load();
  assert.equal(reloaded.watchdogMinutes, 7);
  assert.equal(reloaded.idleRecycleMinutes, 20);
  assert.equal(reloaded.autoRoundLimit, 2);
});

test('get 返回副本；未 load 就用会报错', async (t) => {
  const file = path.join(await makeTempDir(t), 'config.json');
  const store = new ConfigStore(file);
  assert.throws(() => store.get(), /尚未 load/);
  await store.load();
  const c = store.get();
  c.port = 1;
  c.profiles.claude.x = {};
  assert.equal(store.get().port, DEFAULT_CONFIG.port);
  assert.equal(store.get().profiles.claude.x, undefined);
});

test('enabledHarnesses：默认值、hasExplicitEnabledHarnesses、旧文件 profiles.dsh 自动剥离、patch 拒绝非法 id', async (t) => {
  const dir = await makeTempDir(t);
  const freshFile = path.join(dir, 'fresh.json');
  const fresh = new ConfigStore(freshFile);
  const freshCfg = await fresh.load();
  assert.deepEqual(freshCfg.enabledHarnesses, [...HARNESS_IDS]);
  assert.equal(fresh.hasExplicitEnabledHarnesses(), false, '首次无文件创建时不视为用户显式选择');

  await fresh.patch({ enabledHarnesses: ['claude', 'codex', 'claude'] });
  assert.deepEqual(fresh.get().enabledHarnesses, ['claude', 'codex'], '自动去重');
  assert.equal(fresh.hasExplicitEnabledHarnesses(), true, 'patch 后标记为显式配置');
  await assert.rejects(fresh.patch({ enabledHarnesses: ['claude', 'dsh'] }), ConfigError);
  await assert.rejects(fresh.patch({ enabledHarnesses: ['bogus'] }), ConfigError);
  await assert.rejects(fresh.patch({ profiles: { claude: {}, codex: {}, agy: {}, dsh: {} } }), ConfigError);

  // 老版本 config.json：不含 enabledHarnesses，但含有已移除的 profiles.dsh
  const legacyFile = path.join(dir, 'legacy.json');
  await fs.writeFile(legacyFile, JSON.stringify({ watchdogMinutes: 6, profiles: { claude: { default: {} }, dsh: { default: {} } } }));
  const legacy = new ConfigStore(legacyFile);
  const legacyCfg = await legacy.load();
  assert.equal(legacy.hasExplicitEnabledHarnesses(), false);
  assert.deepEqual(legacyCfg.enabledHarnesses, [...HARNESS_IDS]);
  assert.equal('dsh' in legacyCfg.profiles, false);

  // 含旧字符串 dsh 的 enabledHarnesses 加载时自动剥离并保留 explicit=true
  const mixedFile = path.join(dir, 'mixed.json');
  await fs.writeFile(mixedFile, JSON.stringify({ enabledHarnesses: ['codex', 'dsh', 'codex'] }));
  const mixed = new ConfigStore(mixedFile);
  assert.deepEqual((await mixed.load()).enabledHarnesses, ['codex']);
  assert.equal(mixed.hasExplicitEnabledHarnesses(), true);
});

test('readEnabledHarnesses：轻量只读，缺失/损坏回落全开，存在数组时去重过滤未知 id', async (t) => {
  const dir = await makeTempDir(t);
  assert.deepEqual(await readEnabledHarnesses(dir), { enabled: [...HARNESS_IDS], explicit: false });

  const file = path.join(dir, 'config.json');
  await fs.writeFile(file, JSON.stringify({ watchdogMinutes: 5 }));
  assert.deepEqual(await readEnabledHarnesses(dir), { enabled: [...HARNESS_IDS], explicit: false });

  await fs.writeFile(file, JSON.stringify({ enabledHarnesses: ['agy', 'dsh', 'claude', 'agy'] }));
  assert.deepEqual(await readEnabledHarnesses(dir), { enabled: ['agy', 'claude'], explicit: true });

  await fs.writeFile(file, '{broken');
  assert.deepEqual(await readEnabledHarnesses(dir), { enabled: [...HARNESS_IDS], explicit: false });
});
