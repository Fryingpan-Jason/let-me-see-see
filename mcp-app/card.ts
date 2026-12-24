// 聊天里的内联卡：复用零依赖 SEP-1865 桥，交代派给谁、用什么模型、干什么。
// Antigravity：点击通知侧栏面板定位该任务；Claude：只看，附一行提示告诉用户面板在哪看（宿主拒绝本机链接，面板由主控按服务说明开在内置浏览器）；
// 其余小窗模式宿主：只看，带「打开面板」按钮弹独立小窗。

import { brandIcon, createMcpAppBridge, dot, el, icon, modelInfo, taskName } from './common.js';

interface CardData {
  task_id?: string;
  name?: string;
  harness?: string;
  model?: string | null;
  effort?: string | null;
  fast?: boolean;
  read_only?: boolean;
  resolved_model?: string | null;
  display_model?: string | null;
  resolved_effort?: string | null;
  resolved_fast?: boolean | null;
  state?: string;
  prompt_preview?: string;
  /** 面板小窗模式（Claude 以外）：「打开面板」按钮经宿主 ui/open-link 打开的本机地址。 */
  panel_url?: string;
  /** 面板页面本身的地址：Claude 卡片取其中的本机地址提示用户；其余宿主拒绝 open-link 时交给主控在内置浏览器打开。 */
  panel_page_url?: string;
  panel_host?: string;
}

const root = document.getElementById('root')!;
const app = createMcpAppBridge({ name: 'lmss-card', version: '0.1.3', autoResize: true });
let data: CardData = {};
let error = '';
let feedback = '';
let feedbackTimer: number | undefined;

function selectInPanel(): void {
  if (error || !data.task_id) return;
  feedback = '右侧「让我看看」面板已切到它 · 面板没开的话先从右侧打开';
  render();
  window.clearTimeout(feedbackTimer);
  feedbackTimer = window.setTimeout(() => {
    feedback = '';
    render();
  }, 3600);
  void app.callServerTool({ name: 'app_select_task', arguments: { task_id: data.task_id } }).catch(() => undefined);
}

async function openPanel(): Promise<void> {
  const url = data.panel_url;
  if (!url) return;
  // 1. 宿主肯打开本机地址（ui/open-link）：Daemon 弹独立小窗
  const opened = await app.openLink(url).then(
    (r) => !r.isError,
    () => false,
  );
  if (opened) return showFeedback('正在打开「让我看看」面板小窗…');
  // 2. 宿主不肯：不在对话里留消息，悄悄写进主控上下文，主控下一次行动时在内置浏览器打开
  const id = data.task_id ?? '';
  const page = data.panel_page_url ?? '';
  const told = await app
    .updateModelContext({
      content: [
        {
          type: 'text',
          text: `用户在「让我看看」卡片上点了「打开面板」：请在你的内置浏览器打开 ${page}（已有「让我看看」标签就在那个标签里导航过去），定位任务 #${id}。`,
        },
      ],
    })
    .then(
      () => true,
      () => false,
    );
  showFeedback(told ? `已告诉主控：它下一次行动时会在右侧打开 #${id}` : '对主控说「打开面板」即可在右侧打开');
}

function showFeedback(text: string): void {
  feedback = text;
  render();
  window.clearTimeout(feedbackTimer);
  feedbackTimer = window.setTimeout(() => {
    feedback = '';
    render();
  }, 4200);
}

/** 面板提示（Claude）：右侧 Browser，或托盘 / 浏览器打开本机地址（地址取自 panel_page_url 的源）。 */
function panelTip(page: string): string {
  const origin = /^https?:\/\/[^/?#]+/.exec(page)?.[0] ?? '';
  return `看面板：Code 会话点右侧的 Browser；没有的话右键托盘图标「打开「让我看看」」${origin ? `，或在浏览器打开 ${origin}` : ''}`;
}

function render(): void {
  const clickable = !error && Boolean(data.task_id) && !data.panel_url && (!data.panel_page_url || data.panel_host === 'codex');
  const card = el('div', error ? 'card failed' : clickable ? 'card clickable' : 'card');
  if (clickable) {
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.title = '通知右侧「让我看看」面板定位此子代理';
    card.onclick = selectInPanel;
    card.onkeydown = (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      selectInPanel();
    };
  }

  const mark = el('div', 'card-mark');
  const markGlyph = error ? icon('alert') : data.harness ? brandIcon(data.harness) : icon('spark');
  mark.append(markGlyph, dot(error ? 'failed' : data.task_id ? (data.state ?? 'starting') : 'starting'));

  const body = el('div', 'card-body');
  const line = el('div', 'card-line');
  line.append(el('strong', 'card-name ellipsis', data.name?.trim() ? taskName(data) : '子代理'));
  if (data.harness) {
    const info = modelInfo({ ...data, harness: data.harness });
    line.append(el('span', 'card-model ellipsis', info.model));
    if (info.effort) line.append(el('span', 'tag', info.effort));
    if (data.read_only) line.append(el('span', 'tag', '只读'));
    if (info.fast) line.append(el('span', 'tag fast', 'Fast'));
  }
  const status = el('span', 'card-status', error ? '派发失败' : data.task_id ? '已派发' : '派发中…');
  line.append(status);
  const subText = error || feedback || data.prompt_preview?.replace(/\s+/g, ' ') || '';
  const subCls = error ? 'card-sub error ellipsis' : feedback ? 'card-sub feedback ellipsis' : 'card-sub ellipsis';
  body.append(line, el('div', subCls, subText));
  if (!error && !data.panel_url && data.panel_page_url && !clickable) body.append(el('div', 'card-tip', panelTip(data.panel_page_url)));

  card.append(mark, body);
  if (!error && data.panel_url) {
    const btn = el('button', 'card-open', '打开面板');
    btn.type = 'button';
    btn.title = '在独立小窗打开「让我看看」面板并定位此子代理';
    btn.append(icon('external'));
    btn.onclick = () => void openPanel();
    card.append(btn);
  } else if (!error && !data.panel_page_url) {
    const hint = el('div', 'card-hint');
    hint.append(el('span', '', clickable ? '点击定位到右侧面板' : '右侧「让我看看」面板查看'));
    card.append(hint);
  }
  root.replaceChildren(card);
}

app.ontoolinput = (params) => {
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
  data = {
    ...data,
    harness: str(args.harness) ?? '',
    name: str(args.name) ?? '',
    model: str(args.model),
    effort: str(args.effort),
    fast: args.fast === true,
    read_only: args.read_only === true,
    prompt_preview: (str(args.prompt) ?? '').slice(0, 160),
  };
  render();
};

app.ontoolresult = (result) => {
  if (result.isError) {
    const first = result.content?.[0];
    error = first?.type === 'text' && first.text ? first.text.slice(0, 160) : '没有拿到结果';
  } else if (result.structuredContent) {
    // 结果里带着给主控用的 owner_token：卡片用不上，不留存
    const { owner_token: _unused, ...next } = result.structuredContent as CardData & { owner_token?: unknown };
    data = { ...data, ...next, model: next.model ?? data.model ?? null, effort: next.effort ?? data.effort ?? null };
  }
  render();
};

render();
void app.connect().catch(() => undefined);
