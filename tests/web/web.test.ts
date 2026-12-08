// 状态页：操作栏逐状态对照且与状态机一致、人话文案与分组；编译产物零外部资源、零 innerHTML。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TASK_STATES, transition, type StateAction } from '../../src/core/state-machine.js';
import { REPO_ROOT } from '../helpers.js';

const WEB_DIST = path.join(REPO_ROOT, 'dist', 'web');

type Attention = { state: string; stalled_warning: boolean; possible_conflicts: string[] };

interface Btn {
  label: string;
  action: string;
  body?: { detach?: boolean };
  needsNote?: boolean;
}

test('actionsFor：10 个状态的按钮对照（没有“彻底接管”和归档）', async () => {
  const api = await loadTipApi();
  const show = (s: string) => api.actionsFor(s).map((b) => `${b.label}:${b.action}${b.action === 'handoff' ? `(${b.body?.detach})` : ''}`);
  const CHAT = '点开亲自聊:handoff(false)';
  assert.deepEqual(show('starting'), ['停下:abort'], '启动中还没有会话，接不了手');
  assert.deepEqual(show('working'), [CHAT, '停下:abort']);
  assert.deepEqual(show('idle'), [CHAT]);
  assert.deepEqual(show('paused_round_limit'), ['交给主控继续:resume-limit', CHAT]);
  assert.deepEqual(show('quota_exhausted'), ['重试:retry', CHAT]);
  assert.deepEqual(show('handing_off'), []);
  assert.deepEqual(show('takeover'), []);
  assert.deepEqual(show('takeover_done'), ['交给主控继续:handback', CHAT]);
  assert.deepEqual(show('detached'), ['交给主控继续:handback', '点开亲自聊:handoff(true)'], '状态机只认 detach=true 重开终端');
  assert.deepEqual(show('failed'), []);
  assert.equal(api.actionsFor('takeover_done')[0]!.needsNote, true, '读回结论前先展开可选备注确认条');
  assert.equal(api.actionsFor('paused_round_limit')[0]!.needsNote, undefined);
});

test('操作栏每个按钮都能被状态机接受（界面不给点了必 409 的按钮）', async () => {
  const api = await loadTipApi();
  for (const state of TASK_STATES) {
    for (const b of api.actionsFor(state)) {
      const action: StateAction =
        b.action === 'handoff' ? (b.body?.detach ? 'detach_start' : 'handoff_start')
        : b.action === 'handback' ? 'handback_succeeded'
        : b.action === 'resume-limit' ? 'resume_round_limit'
        : b.action === 'retry' ? 'retry_quota'
        : 'cancel';
      assert.equal(transition(state, action, { hasSessionId: true, detachMode: state === 'detached' }).ok, true, `${state} ${b.label}`);
    }
  }
});

test('状态文案与左侧分组：全说人话；需关注 / 干活中 / 你在聊 / 已暂停 / 待命', async () => {
  const api = await loadTipApi();
  assert.deepEqual(
    STATES.map((s) => api.STATE_LABELS[s]),
    ['启动中', '干活中', '待命', '达轮数上限暂停', '额度用尽', '正在打开终端', '你在原生终端里聊', '已暂停', '已暂停', '启动失败'],
  );
  assert.deepEqual(api.GROUPS.map((g) => g.title), ['需关注', '干活中', '你在聊', '已暂停', '待命']);
  const group = (state: string, stalled = false, conflicts: string[] = []) =>
    api.GROUPS.find((g) => g.match({ state, stalled_warning: stalled, possible_conflicts: conflicts }))!.title;
  assert.deepEqual(
    STATES.map((s) => group(s)),
    ['干活中', '干活中', '待命', '需关注', '需关注', '你在聊', '你在聊', '已暂停', '已暂停', '需关注'],
  );
  assert.equal(group('working', true), '需关注', '看门狗长时间无活动');
  assert.equal(group('idle', false, ['d:\\a']), '需关注', '文件可能冲突');
  assert.equal(api.TAKEOVER_HINT, '原生终端已打开，聊完直接关掉终端窗口即可');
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
  assert.match(html, /<input id="s-autoopen" type="checkbox" \/> <span>派发任务时若未打开状态页，自动弹出浏览器</);
  assert.match(html, /<input id="s-login" type="checkbox" \/> <span>开机自动静默启动 AgentHub</);
  assert.doesNotMatch(all, /彻底接管/);
});

interface TipApi {
  STATE_TIPS: Record<string, string>;
  STATE_LABELS: Record<string, string>;
  GROUPS: Array<{ title: string; color: string; tip: string; match: (t: Attention) => boolean }>;
  TAKEOVER_HINT: string;
  TIP_DELAY_MS: number;
  actionsFor: (s: string) => Btn[];
  actionTip: (s: string, b: Btn) => string;
  dotInfo: (t: Attention) => { color: string; tip: string };
  createHoverTip: (deps: Record<string, unknown>) => { move(x: number, y: number): void; over(t: string | null): void; dismiss(): void; leave(): void };
  placeTip: (x: number, y: number, w: number, h: number, vw: number, vh: number) => { left: number; top: number };
}

const loadTipApi = async (): Promise<TipApi> => (await import(pathToFileURL(path.join(WEB_DIST, 'api.js')).href)) as TipApi;
const STATES = TASK_STATES;

test('悬停文案：10 个状态、每个状态下的每个按钮、各色圆点与分组标题都有说明', async () => {
  const api = await loadTipApi();
  assert.deepEqual(Object.keys(api.STATE_TIPS).sort(), [...STATES].sort());
  const colors = new Set<string>();
  for (const state of STATES) {
    assert.ok(api.STATE_TIPS[state]!.length > 8, state);
    for (const b of api.actionsFor(state)) assert.ok(api.actionTip(state, b).length > 8, `${state} ${b.label}`);
    for (const stalled of [false, true]) {
      for (const conflicts of [[], ['d:\\a']]) {
        const dot = api.dotInfo({ state, stalled_warning: stalled, possible_conflicts: conflicts });
        colors.add(dot.color);
        assert.ok(dot.tip.length > 5);
      }
    }
  }
  assert.deepEqual([...colors].sort(), ['blue', 'green', 'orange', 'red', 'white', 'yellow']);
  const css = fs.readFileSync(path.join(WEB_DIST, 'styles.css'), 'utf8');
  for (const c of colors) assert.ok(css.includes(`.dot.${c} {`), `圆点颜色有样式：${c}`);
  for (const g of api.GROUPS) assert.ok(g.tip.length > 8, g.title);
});

test('悬停文案：说清后果且随状态变化', async () => {
  const api = await loadTipApi();
  const tipFor = (state: string, label: string) => api.actionTip(state, api.actionsFor(state).find((b) => b.label === label)!);
  assert.match(tipFor('working', '点开亲自聊'), /暂停后台代理.*原生终端.*保持暂停.*主控不会主动碰它/);
  assert.match(tipFor('idle', '点开亲自聊'), /原生终端.*保持暂停/);
  assert.match(tipFor('takeover_done', '点开亲自聊'), /接回原会话/);
  assert.match(tipFor('takeover_done', '交给主控继续'), /最新结论.*备注.*交还给主控/);
  assert.match(tipFor('paused_round_limit', '交给主控继续'), /清零/);
  assert.match(tipFor('quota_exhausted', '重试'), /原样重发/);
  assert.match(tipFor('working', '停下'), /打断这一轮.*对话记忆/);
  assert.match(tipFor('starting', '停下'), /启动失败/);
  assert.match(api.STATE_TIPS.takeover_done!, /主控目前被锁住.*交给主控继续/);
});

test('静态页：每个固定按钮、设置项与连接状态都带 data-tip；不混用原生 title', () => {
  const html = fs.readFileSync(path.join(WEB_DIST, 'index.html'), 'utf8');
  for (const tag of html.match(/<(button|label)\b[^>]*>/g)!) assert.match(tag, /data-tip="[^"]+"/, tag);
  assert.match(html, /<span id="conn"[^>]*data-tip=/);
  assert.doesNotMatch(html, /\stitle="/);
  assert.match(html, /<div id="tip" class="tip" role="tooltip" hidden>/);
});

test('悬停计时：停满 1 秒才弹；移开 / 点击滚动立即收起；列表重绘不重新计时', async () => {
  const api = await loadTipApi();
  assert.equal(api.TIP_DELAY_MS, 1000);
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers]) {
      if (t.at <= now) {
        timers.delete(id);
        t.fn();
      }
    }
  };
  let visible: [string, number, number] | null = null;
  let under: string | null = 'A';
  const hover = api.createHoverTip({
    show: (text: string, x: number, y: number) => (visible = [text, x, y]),
    hide: () => (visible = null),
    tipAt: () => under,
    setTimer: (fn: () => void, ms: number) => {
      timers.set(++nextId, { at: now + ms, fn });
      return nextId;
    },
    clearTimer: (id: number) => void timers.delete(id),
  });
  const shown = () => visible as [string, number, number] | null;

  hover.move(1, 1);
  hover.over('A');
  advance(600);
  hover.over('A'); // 同一提示的新元素
  hover.move(30, 40);
  advance(399);
  assert.equal(shown(), null, '不到 1 秒不弹');
  advance(1);
  assert.deepEqual(shown(), ['A', 30, 40], '弹在鼠标当前位置');
  hover.over(null);
  assert.equal(shown(), null, '移开立即收起');

  hover.over('A');
  advance(1000);
  hover.dismiss();
  assert.equal(shown(), null, '点击 / 滚动立即收起');
  hover.over('A');
  advance(5000);
  assert.equal(shown(), null, '没移开过就不再弹同一条');
  hover.leave();
  hover.over('A');
  hover.dismiss();
  advance(5000);
  assert.equal(shown(), null, '计时中点击：取消');

  hover.leave();
  under = null; // 到点时元素已经不在鼠标下
  hover.over('A');
  advance(1000);
  assert.equal(shown(), null);
});

test('悬停定位：默认鼠标右下；靠右 / 靠下时翻到另一侧，绝不超出视口', async () => {
  const api = await loadTipApi();
  assert.deepEqual(api.placeTip(100, 100, 200, 50, 1000, 800), { left: 112, top: 118 });
  assert.deepEqual(api.placeTip(990, 790, 200, 50, 1000, 800), { left: 778, top: 728 });
  assert.deepEqual(api.placeTip(10, 10, 300, 100, 320, 120), { left: 8, top: 8 });
});

test('样式：hidden 的元素一定不显示（交还确认条、任务详情自带 display:flex）', () => {
  assert.match(fs.readFileSync(path.join(WEB_DIST, 'styles.css'), 'utf8'), /^\[hidden\] \{ display: none !important; \}/m);
});
