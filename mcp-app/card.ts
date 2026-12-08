// 聊天里的内联卡：只交代“派给谁、干什么、去哪看”。静态快照，不轮询（宿主的并发与隐藏帧额度留给侧边栏）。

import { badge, createApp, dot, el, title } from './common.js';

interface CardData {
  task_id?: string;
  name?: string;
  harness?: string;
  model?: string | null;
  effort?: string | null;
  state?: string;
  prompt_preview?: string;
}

const root = document.getElementById('root')!;
let data: CardData = {};
let error = '';

function render(): void {
  const card = el('div', 'card');
  const head = el('div', 'card-head');
  head.append(dot(error ? 'failed' : data.task_id ? (data.state ?? 'starting') : 'idle'));
  head.append(el('strong', 'ellipsis', data.task_id ? title({ task_id: data.task_id, name: data.name ?? '' }) : '子代理'));
  if (data.harness) head.append(badge({ harness: data.harness, model: data.model ?? null, effort: data.effort ?? null }));
  head.append(el('span', 'muted push', error ? '派发失败' : data.task_id ? '已派发' : '派发中…'));
  card.append(head);
  card.append(el('div', 'ellipsis', error || data.prompt_preview || ''));
  if (!error) card.append(el('div', 'muted small', '在右侧 AgentHub 面板查看实时过程与单聊'));
  root.replaceChildren(card);
}

const { app, connect } = createApp('agenthub-card', true);
app.ontoolinput = (params) => {
  const args = (params.arguments ?? {}) as Record<string, string | undefined>;
  data = {
    ...data,
    harness: args.harness ?? '',
    name: args.name ?? '',
    model: args.model ?? null,
    effort: args.effort ?? null,
    prompt_preview: (args.prompt ?? '').slice(0, 120),
  };
  render();
};
app.ontoolresult = (result) => {
  if (result.isError) {
    const first = result.content?.[0];
    error = first?.type === 'text' ? first.text.slice(0, 160) : '没有拿到结果';
  } else if (result.structuredContent) {
    data = { ...data, ...(result.structuredContent as CardData) };
  }
  render();
};
render();
void connect();
