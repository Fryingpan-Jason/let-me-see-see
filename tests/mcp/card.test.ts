// 聊天卡片：在 node:vm 里跑构建产物 dist/mcp-app/card.html 的脚本，用假宿主答 ui/* 请求。
// Claude（只有 panel_page_url）：不放按钮，只提示右侧 Browser / 托盘 / 本机地址；其余小窗宿主（带 panel_url）：「打开面板」按原逻辑 ui/open-link → ui/update-model-context。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { REPO_ROOT } from '../helpers.js';

/** 卡片只用到 createElement / append / textContent 这一小撮 DOM。 */
class FakeNode {
  children: FakeNode[] = [];
  className = '';
  textContent = '';
  style = { setProperty: () => undefined } as Record<string, unknown>;
  onclick?: () => void;
  constructor(readonly tag: string) {}
  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.children = nodes;
  }
  setAttribute(): void {}
  getBoundingClientRect(): { height: number } {
    return { height: 0 };
  }
  find(cls: string): FakeNode | undefined {
    if (this.className.split(' ').includes(cls)) return this;
    for (const c of this.children) {
      const hit = c.find(cls);
      if (hit) return hit;
    }
    return undefined;
  }
}

type Answer = { result?: unknown; error?: { message: string } };
type Rpc = { id?: number; method: string; params: any };

const PAGE = 'http://127.0.0.1:43900/?host=claude&task=20';
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

async function openCard(answers: Record<string, Answer>, hostCapabilities: Record<string, unknown>, withPanelUrl: boolean, codex = false) {
  const html = await readFile(path.join(REPO_ROOT, 'dist', 'mcp-app', 'card.html'), 'utf8');
  const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!).join('\n');
  const root = new FakeNode('div');
  const sent: Rpc[] = [];
  let deliver: (e: unknown) => void = () => undefined;
  const parent = {
    postMessage(msg: Rpc): void {
      if (msg.id === undefined) return;
      sent.push(msg);
      const answer = msg.method === 'ui/initialize' ? { result: { hostCapabilities } } : (answers[msg.method] ?? { error: { message: 'no such method' } });
      setImmediate(() => deliver({ source: parent, data: { jsonrpc: '2.0', id: codex ? String(msg.id) : msg.id, ...answer } }));
    },
  };
  const window = {
    parent,
    innerWidth: 400,
    addEventListener: (type: string, fn: (e: unknown) => void) => void (type === 'message' && (deliver = fn)),
    requestAnimationFrame: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  };
  const document = {
    documentElement: new FakeNode('html'),
    body: new FakeNode('body'),
    getElementById: () => root,
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
  };
  vm.runInNewContext(script, { window, document });
  await flush();
  deliver({
    source: parent,
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: {
          task_id: '20', owner_token: 'own_secret', latest_seq: 3, name: 'demo', harness: 'claude', state: 'starting', prompt_preview: 'hi',
          ...(withPanelUrl ? { panel_url: 'http://127.0.0.1:43900/open-panel?task=20&host=other' } : {}), panel_page_url: PAGE,
          ...(codex ? { panel_host: 'codex', panel_page_url: 'http://127.0.0.1:43900/?host=codex&group=grp_0123456789abcdef&task=20' } : {}),
        },
      },
    },
  });
  const click = (): void => root.find('card-open')!.onclick!();
  return {
    sent,
    click,
    root,
    sub: () => root.find('card-sub')!.textContent,
    asked: () => sent.map((m) => m.method).filter((m) => m !== 'ui/initialize'),
  };
}

const REFUSED: Answer = { result: { isError: true } };
const CAPS = { openLinks: {}, message: { text: {} }, updateModelContext: { text: {} } };

test('Codex 直连卡片兼容字符串 RPC id，点击只定位任务，不弹窗也不显示 Claude 提示', async () => {
  const c = await openCard({ 'tools/call': { result: {} } }, CAPS, false, true);
  assert.equal(c.root.find('card-tip'), undefined);
  assert.equal(c.root.find('card-open'), undefined);
  c.root.find('clickable')!.onclick!();
  await flush();
  assert.deepEqual(c.asked(), ['tools/call']);
  assert.equal(c.sent.at(-1)?.params.name, 'app_select_task');
  assert.equal(c.sent.at(-1)?.params.arguments.task_id, '20');
  assert.ok(!JSON.stringify(c.sent).includes('own_secret'));
});

test('Claude 卡片：不放「打开面板」按钮，提示右侧 Browser、托盘或本机地址；不调任何 ui/* 打开面板；令牌不外传', async () => {
  const c = await openCard({}, CAPS, false);
  await flush();
  assert.equal(c.root.find('card-open'), undefined);
  assert.equal(c.root.find('card-tip')!.textContent, '看面板：Code 会话点右侧的 Browser；没有的话右键托盘图标「打开「让我看看」」，或在浏览器打开 http://127.0.0.1:43900');
  assert.deepEqual(c.asked(), []);
  assert.ok(!JSON.stringify(c.sent).includes('own_secret'));
});

test('其余小窗宿主「打开面板」：宿主肯开链接就只开链接', async () => {
  const c = await openCard({ 'ui/open-link': { result: {} } }, CAPS, true);
  assert.equal(c.root.find('card-tip'), undefined);
  c.click();
  await flush();
  assert.deepEqual(c.asked(), ['ui/open-link']);
  assert.match(c.sub(), /正在打开/);
});

test('其余小窗宿主「打开面板」：宿主拒绝链接 → 附进主控上下文；再不行提示用户自己说；不发用户消息', async () => {
  const refused = await openCard({ 'ui/open-link': REFUSED, 'ui/update-model-context': { result: {} } }, CAPS, true);
  refused.click();
  await flush();
  assert.deepEqual(refused.asked(), ['ui/open-link', 'ui/update-model-context']);
  assert.match(refused.sub(), /已告诉主控.*#20/);

  const failed = await openCard({ 'ui/open-link': REFUSED }, CAPS, true);
  failed.click();
  await flush();
  assert.match(failed.sub(), /对主控说「打开面板」/);
});
