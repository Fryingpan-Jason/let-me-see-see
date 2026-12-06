// 状态页：操作栏与 requirements §4“网页可用主操作”列（含 D1）逐行对照；编译产物零外部资源、零 innerHTML。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from '../helpers.js';

const WEB_DIST = path.join(REPO_ROOT, 'dist', 'web');

interface Btn {
  label: string;
  action: string;
  body?: { detach?: boolean };
  needsNote?: boolean;
}

test('actionsFor：10 个状态的按钮与许可矩阵一致', async () => {
  const api = (await import(pathToFileURL(path.join(WEB_DIST, 'api.js')).href)) as { actionsFor: (s: string, d: boolean) => Btn[] };
  const show = (s: string, d = false) =>
    api.actionsFor(s, d).map((b) => `${b.label}${b.action === 'handoff' ? `(${b.body?.detach ? 'detach' : 'take'})` : ''}`);
  assert.deepEqual(show('starting'), ['中止']);
  assert.deepEqual(show('working'), ['接手(take)', '彻底接管(detach)', '中止']);
  assert.deepEqual(show('idle'), ['接手(take)', '彻底接管(detach)']);
  assert.deepEqual(show('paused_round_limit'), ['继续放行', '接手(take)', '彻底接管(detach)']);
  assert.deepEqual(show('quota_exhausted'), ['重试', '接手(take)', '彻底接管(detach)']);
  assert.deepEqual(show('handing_off'), ['彻底接管(detach)']);
  assert.deepEqual(show('handing_off', true), [], '已彻底接管不再显示升级按钮');
  assert.deepEqual(show('takeover'), ['彻底接管(detach)']);
  assert.deepEqual(show('takeover', true), []);
  assert.deepEqual(show('takeover_done'), ['交还给主控', '再次接手(take)', '彻底接管(detach)']);
  assert.deepEqual(show('detached'), ['交还给主控', '再次接手(detach)']);
  assert.deepEqual(show('failed'), []);
  assert.equal(api.actionsFor('takeover_done', false)[0]!.needsNote, true, '交还先展开可选备注确认条');
});

test('mergeHistory：点选前已收到的实时推送不挡历史加载；按 seq 去重；未结束的 work 分组保留在后', async () => {
  const api = (await import(pathToFileURL(path.join(WEB_DIST, 'api.js')).href)) as {
    mergeHistory: (h: Array<{ seq: number }>, live: Array<{ kind: string; event?: { seq: number } }>) => Array<{ kind: string; event?: { seq: number } }>;
  };
  const ev = (seq: number) => ({ seq, task_id: '1', type: 'turn_completed', timestamp: 't' });
  const work = { kind: 'work', startedAt: 1, lastAt: 2, activities: [], textTail: '…' };
  const live = [{ kind: 'event', event: ev(5) }, work, { kind: 'event', event: ev(6) }];
  const merged = api.mergeHistory([ev(3), ev(4), ev(5)], live);
  assert.deepEqual(
    merged.map((i) => (i.kind === 'event' ? i.event!.seq : 'work')),
    [3, 4, 5, 'work', 6],
    '历史 3、4、5 在前；实时流里重复的 5 去掉；work 与新事件 6 保留',
  );
  assert.deepEqual(api.mergeHistory([], [work]).map((i) => i.kind), ['work']);
});

test('编译产物：4 个静态文件齐全；不引用外部资源；不用 innerHTML / eval；无归档 / 聊天 / Diff 功能', () => {
  for (const f of ['index.html', 'styles.css', 'app.js', 'api.js']) assert.ok(fs.existsSync(path.join(WEB_DIST, f)), f);
  const all = ['index.html', 'styles.css', 'app.js', 'api.js']
    .map((f) => fs.readFileSync(path.join(WEB_DIST, f), 'utf8').replace(/<!--[\s\S]*?-->/g, ''))
    .join('\n');
  assert.doesNotMatch(all, /https?:\/\/(?!127\.0\.0\.1|localhost)[a-z0-9.-]+\.[a-z]{2,}/i, '不得引用任何外部 URL / CDN');
  assert.doesNotMatch(all, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(/);
  assert.doesNotMatch(all, /归档|archive/i);
  const html = fs.readFileSync(path.join(WEB_DIST, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<textarea[^>]*id="(chat|message)/i, '不做网页内聊天');
});
