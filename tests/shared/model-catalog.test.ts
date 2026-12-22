// 动态模型目录格式化、Codex 家族去重（新代自动顶替旧代）、agy models 解析过滤 orchestrator、本地 models-cache.json 读写。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  COMPANION_IDS,
  HARNESS_IDS,
  isCompanionId,
  isHarnessId,
} from '../../src/shared/harnesses.js';
import {
  BUILTIN_MODELS,
  formatDisplayModel,
  formatModelCatalogLines,
  isAgyOrchestratorModel,
  selectCodexCatalogModels,
  splitAgyModel,
  summarizeEfforts,
} from '../../src/shared/model-catalog.js';
import { formatHostName } from '../../src/shared/panel-snapshot.js';
import { parseAgyModelsOutput } from '../../src/adapters/agy.js';
import { parseCodexModels } from '../../src/adapters/codex.js';
import { modelCacheToSnapshot, readModelCache, writeModelCache } from '../../src/infra/model-cache-file.js';
import { makeTempDir } from '../helpers.js';

const REAL_AGY_MODELS_SAMPLE = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
  'gemini-4-carbon-high\tGemini 4 Carbon (High)',
  'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
  'gemini-helium-high\tGemini Helium (High)',
  'gemini-helium-xhigh\tGemini Helium (XHigh)',
  'gemini-helium-medium\tGemini Helium (Medium)',
  'gemini-helium-low\tGemini Helium (Low)',
  'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
  'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
  'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
  'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'gemini-pro-orchestrator-argon\tOrchestrator (Argon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
  'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
].join('\n');

test('parseAgyModelsOutput：聚合后缀档位、按轻→中→旗舰排序，并过滤所有 orchestrator 模型', () => {
  const models = parseAgyModelsOutput(REAL_AGY_MODELS_SAMPLE);
  assert.deepEqual(models, [
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-helium', label: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'] },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'] },
  ]);
  assert.equal(isAgyOrchestratorModel('gemini-pro-orchestrator-neon'), true);
  assert.equal(isAgyOrchestratorModel('gemini-4-carbon'), false);
  assert.deepEqual(splitAgyModel('gemini-4.5-argon-high'), { base: 'gemini-4.5-argon', effort: 'high' });
  assert.deepEqual(splitAgyModel('gemini-helium-high'), { base: 'gemini-helium', effort: 'high' });
  assert.equal(formatDisplayModel('agy', 'gemini-helium-high'), 'Gemini Helium');
});

test('parseCodexModels + selectCodexCatalogModels：保留说明与优先级，按家族自动用新一代顶替旧代', () => {
  const cacheJson = JSON.stringify({
    models: [
      { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', priority: 2, description: 'Fast, go-to model for coding and everyday work.', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }] },
      { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 1, description: 'Frontier model for complex coding and professional work.', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }] },
      { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list', priority: 3, description: 'Previous generation model for complex coding.', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
      { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', priority: 8, description: 'Fast and affordable model for easier tasks.', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }] },
      { slug: 'gpt-5.6-luna', display_name: 'GPT-5.6-Luna', visibility: 'list', priority: 11, description: 'Legacy fast model.', supported_reasoning_levels: [{ effort: 'low' }] },
      { slug: 'gpt-reserve', visibility: 'hide', priority: 0, description: 'Hidden.' },
    ],
  });
  const all = parseCodexModels(cacheJson);
  assert.equal(all[0]!.id, 'gpt-6.3-astra', '按 priority 升序排列');
  assert.equal(all[0]!.description, 'Frontier model for complex coding and professional work.');

  const mainline = selectCodexCatalogModels(all);
  assert.deepEqual(
    mainline.map((m) => m.id),
    ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna'],
    '每个家族只留最高优先级主力，6.3-astra 自动顶掉 6.2-astra、6-luna 顶掉 5.6-luna',
  );
});

test('HARNESS_IDS 与 COMPANION_IDS 绝无重名；formatHostName 识别已知宿主并回退未知宿主', () => {
  const overlap = HARNESS_IDS.filter((id) => (COMPANION_IDS as readonly string[]).includes(id));
  assert.deepEqual(overlap, []);
  assert.equal(isHarnessId('claude'), true);
  assert.equal(isHarnessId('dsh'), false);
  assert.equal(isHarnessId('agy-panel'), false);
  assert.equal(isCompanionId('agy-panel'), true);
  assert.equal(isCompanionId('agy'), false);

  assert.equal(formatHostName('claude'), 'Claude');
  assert.equal(formatHostName('codex'), 'Codex');
  assert.equal(formatHostName('antigravity'), 'Antigravity');
  assert.equal(formatHostName('dsh'), '让我看看');
  assert.equal(formatHostName(undefined), '让我看看');
});

test('summarizeEfforts 与 formatModelCatalogLines：按 enabledHarnesses 裁剪，agy 标明 Carbon 旗舰定位', () => {
  assert.equal(summarizeEfforts(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']), 'low..ultra');
  assert.equal(summarizeEfforts(['low', 'medium', 'high', 'xhigh', 'max']), 'low..max');
  assert.equal(summarizeEfforts(['off', 'low', 'high', 'max']), 'off|low|high|max');
  assert.equal(summarizeEfforts(['low', 'medium', 'high']), 'low|medium|high');

  const text = formatModelCatalogLines({
    codex: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], description: 'Complex coding.' }],
    agy: [...BUILTIN_MODELS.agy, { id: 'gemini-pro-orchestrator', label: 'Orchestrator', efforts: [] }],
  });
  assert.match(text, /- claude \(efforts: low\.\.max\):/);
  assert.match(text, /sonnet = Sonnet 5\.6 \(standard\)/);
  assert.match(text, /opus = Opus 5\.6 \(complex\)/); // 别名带显示名，主控按「Opus 5.6」能对上官方渠道（#8）
  assert.match(text, /gpt-6\.3-astra \[low\.\.ultra\] — Complex coding/);
  assert.match(text, /gemini-4-hydrogen-\{low\|medium\|high\|xhigh\} \(fast\/value\)/);
  assert.match(text, /gemini-helium-\{low\|medium\|high\|xhigh\} \(efficient\/value\)/);
  assert.match(text, /gemini-4-neon-\{low\|medium\|high\|xhigh\} \(mid-frontier\)/);
  assert.match(text, /gemini-4-carbon-\{low\|medium\|high\} \(flagship\)/);
  assert.doesNotMatch(text, /orchestrator/i);
  assert.doesNotMatch(text, /\bdsh\b/i);

  const subset = formatModelCatalogLines(undefined, ['codex', 'claude']);
  const lines = subset.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[1]!, /^- codex:/);
  assert.match(lines[2]!, /^- claude /);
  assert.doesNotMatch(subset, /- agy /);

  assert.equal(
    formatModelCatalogLines(undefined, []),
    'Available models now: (no harnesses enabled — open let-me-see-see Settings → Setup to enable one)',
  );
});

test('models-cache.json：原子读写、缺失与损坏文件优雅回落空缓存', async (t) => {
  const dir = await makeTempDir(t, 'lmss-model-cache-');
  const file = path.join(dir, 'models-cache.json');
  assert.deepEqual(await readModelCache(file), { version: 1, harnesses: {} });

  await writeModelCache(
    {
      version: 1,
      harnesses: {
        agy: { models: [{ id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] }], updatedAt: '2026-12-11T00:00:00.000Z' },
      },
    },
    file,
  );
  const loaded = await readModelCache(file);
  assert.deepEqual(modelCacheToSnapshot(loaded), {
    agy: [{ id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] }],
  });

  await fs.writeFile(file, '{broken-json', 'utf8');
  assert.deepEqual(await readModelCache(file), { version: 1, harnesses: {} });
});
