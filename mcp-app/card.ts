// 聊天里的内联卡：复用零依赖 SEP-1865 桥（< 20 KB），交代派给谁、用什么模型、干什么。
// Antigravity：点击通知侧栏面板定位该任务；Claude 等：只看，带「打开面板」按钮弹独立小窗。

import { brandIcon, createMcpAppBridge, dot, el, icon, modelInfo, taskName } from './common.js';

interface CardData {
  task_id?: string;
  name?: string;
  harness?: string;
  model?: string | null;
  effort?: string | null;
  fast?: boolean;
  resolved_model?: string | null;
  display_model?: string | null;
  resolved_effort?: string | null;
  resolved_fast?: boolean | null;
  state?: string;
  prompt_preview?: string;
  /** 面板小窗模式（Claude 等）：「打开面板」按钮经宿主 ui/open-link 打开的本机地址。 */
  panel_url?: string;
}

const root = document.getElementById('root')!;
const app = createMcpAppBridge({ name: 'agenthub-card', version: '0.1.0', autoResize: true });
let data: CardData = {};
let error = '';
let feedback = '';
let feedbackTimer: number | undefined;

function selectInPanel(): void {
  if (error || !data.task_id) return;
  feedback = '已通知右侧面板切换 · 如未展开可点下方 ↗ 打开';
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
  let ok = false;
  try {
    ok = !(await app.openLink(url)).isError;
  } catch {
    ok = false;
  }
  if (!ok) {
    // 宿主不支持 / 拒绝 open-link：退为复制地址，让用户粘到浏览器
    const copied = await navigator.clipboard?.writeText(url).then(
      () => true,
      () => false,
    );
    showFeedback(copied ? '已复制面板地址，粘贴到浏览器地址栏打开' : `请在浏览器打开 ${url}`);
    return;
  }
  showFeedback('正在打开 AgentHub 面板小窗…');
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

function render(): void {
  const clickable = !error && Boolean(data.task_id) && !data.panel_url;
  const card = el('div', error ? 'card failed' : clickable ? 'card clickable' : 'card');
  if (clickable) {
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.title = '通知右侧 AgentHub 面板定位此子代理';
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
    if (info.fast) line.append(el('span', 'tag fast', 'Fast'));
  }
  const status = el('span', 'card-status', error ? '派发失败' : data.task_id ? '已派发' : '派发中…');
  line.append(status);
  const subText = error || feedback || data.prompt_preview?.replace(/\s+/g, ' ') || '';
  const subCls = error ? 'card-sub error ellipsis' : feedback ? 'card-sub feedback ellipsis' : 'card-sub ellipsis';
  body.append(line, el('div', subCls, subText));

  card.append(mark, body);
  if (!error && data.panel_url) {
    const btn = el('button', 'card-open', '打开面板');
    btn.type = 'button';
    btn.title = '在独立小窗打开 AgentHub 面板并定位此子代理';
    btn.append(icon('external'));
    btn.onclick = () => void openPanel();
    card.append(btn);
  } else if (!error) {
    const hint = el('div', 'card-hint');
    hint.append(el('span', '', clickable ? '点击定位到右侧面板' : '右侧 AgentHub 面板查看'));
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
    prompt_preview: (str(args.prompt) ?? '').slice(0, 160),
  };
  render();
};

app.ontoolresult = (result) => {
  if (result.isError) {
    const first = result.content?.[0];
    error = first?.type === 'text' && first.text ? first.text.slice(0, 160) : '没有拿到结果';
  } else if (result.structuredContent) {
    const next = result.structuredContent as CardData;
    data = { ...data, ...next, model: next.model ?? data.model ?? null, effort: next.effort ?? data.effort ?? null };
  }
  render();
};

render();
void app.connect().catch(() => undefined);
