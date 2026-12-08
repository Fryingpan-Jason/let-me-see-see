// 聊天里的内联卡：只交代“派给谁、用什么模型、干什么、去哪看”。静态快照，不轮询（宿主的并发与隐藏帧额度留给侧边栏）。

import { createApp, dot, el, icon, modelInfo, taskName } from './common.js';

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
}

const root = document.getElementById('root')!;
let data: CardData = {};
let error = '';

function render(): void {
  const card = el('div', error ? 'card failed' : 'card');
  const mark = el('div', 'card-mark');
  mark.append(icon(error ? 'alert' : 'spark'), dot(error ? 'failed' : data.task_id ? (data.state ?? 'starting') : 'starting'));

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
  body.append(line, el('div', error ? 'card-sub error ellipsis' : 'card-sub ellipsis', error || data.prompt_preview?.replace(/\s+/g, ' ') || ''));

  card.append(mark, body);
  if (!error) {
    const hint = el('div', 'card-hint');
    hint.append(el('span', '', '右侧 AgentHub 面板查看实时过程'), icon('chevron'));
    card.append(hint);
  }
  root.replaceChildren(card);
}

const { app, connect } = createApp('agenthub-card', true);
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
    error = first?.type === 'text' ? first.text.slice(0, 160) : '没有拿到结果';
  } else if (result.structuredContent) {
    const next = result.structuredContent as CardData;
    // 结果里没给的模型/档位保留入参
    data = { ...data, ...next, model: next.model ?? data.model ?? null, effort: next.effort ?? data.effort ?? null };
  }
  render();
};
render();
void connect();
