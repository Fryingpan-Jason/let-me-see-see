// 左列对话流：极简 Markdown（纯 DOM，绝不拼 HTML）、轮次 / 过程 / 文件渲染与滚动位置保持。

import { el, icon } from '../common.js';
import { ACTIVE, LONG_PROMPT_CHARS, openState, signatures, type Detail, type Turn } from './state.js';
import { call } from './api.js';
import { copyText, dialogEl, paint, timelineEl, toast } from './dom.js';

const CODE_LANG = /^[\w#+.-]{1,24}$/;

function inline(host: HTMLElement, line: string): void {
  for (const part of line.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)) {
    if (!part) continue;
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) host.append(el('code', 'inline-code', part.slice(1, -1)));
    else if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) host.append(el('strong', '', part.slice(2, -2)));
    else host.append(document.createTextNode(part));
  }
}

function copyAction(value: string, title: string): HTMLButtonElement {
  const button = el('button', 'copy-action');
  button.title = title;
  button.setAttribute('aria-label', title);
  button.append(icon('copy'));
  button.onclick = async () => {
    if (!await copyText(value)) return toast('复制失败，请手动选择内容', 'error');
    button.replaceChildren(icon('check'));
    window.setTimeout(() => button.replaceChildren(icon('copy')), 1500);
  };
  return button;
}

function tableCells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
}

function tableBlock(lines: string[], start: number, parent: HTMLElement): number {
  const header = tableCells(lines[start]!);
  const separator = tableCells(lines[start + 1] ?? '');
  if (header.length < 2 || separator.length !== header.length || !separator.every(s => /^:?-{3,}:?$/.test(s))) return start;
  const wrap = el('div', 'table-wrap');
  const table = el('table');
  let i = start;
  while (i < lines.length && lines[i]!.includes('|')) {
    if (i !== start + 1) {
      const row = el('tr');
      for (const value of tableCells(lines[i]!)) {
        const cell = el(i === start ? 'th' : 'td');
        inline(cell, value);
        row.append(cell);
      }
      table.append(row);
    }
    i++;
  }
  wrap.append(table);
  parent.append(wrap);
  return i;
}

function attachmentCard(file: string, size?: number): HTMLElement {
  const row = el('div', 'attachment-card');
  row.title = file;
  row.append(icon('file'), el('span', 'ellipsis', file.split(/[\\/]/).pop() || file));
  if (size !== undefined) row.append(el('small', '', size < 1024 ? size + ' B' : Math.ceil(size / 1024) + ' KB'));
  row.append(copyAction(file, '复制文件路径'));
  return row;
}

type MediaItem = { file?: string; size?: number; data?: string; mimeType?: string; reason?: string };
type TurnMedia = { image_attachments?: MediaItem[]; reference_files?: MediaItem[] };

function mediaNode(taskId: string, turnId: string): HTMLElement {
  const box = el('div', 'turn-media');
  box.append(el('span', 'shimmer', '加载附件…'));
  const load = async (): Promise<void> => {
    const media = await call<TurnMedia>('app_task_detail', { task_id: taskId, media_turn: turnId });
    if (!box.isConnected) return;
    const pinned = timelineEl.scrollHeight - timelineEl.scrollTop - timelineEl.clientHeight < 48;
    box.replaceChildren();
    for (const item of [...(media.image_attachments ?? []), ...(media.reference_files ?? [])]) {
      if (item.data && /^image\/(png|jpeg|webp)$/.test(item.mimeType ?? '')) {
        const img = el('img');
        img.alt = item.file?.split(/[\\/]/).pop() || '图片附件';
        img.onload = () => { if (pinned && box.isConnected) timelineEl.scrollTop = timelineEl.scrollHeight; };
        img.src = 'data:' + item.mimeType + ';base64,' + item.data;
        const zoom = el('button', 'image-preview');
        zoom.title = '放大图片';
        zoom.append(img);
        zoom.onclick = () => {
          dialogEl.replaceChildren(img.cloneNode());
          dialogEl.hidden = false;
          dialogEl.onclick = () => { dialogEl.hidden = true; dialogEl.replaceChildren(); };
        };
        box.append(zoom);
      }
      if (item.file) box.append(attachmentCard(item.file, item.size));
      if (item.reason) box.append(el('div', 'reply-note', item.reason === 'replay_transcript' ? '图片缓存已过期' : item.reason === 'response_limit' || item.reason === 'too_large' ? '图片超过预览限制' : '附件不可用'));
    }
    if (!box.childElementCount) box.append(el('div', 'reply-note', '没有可显示的附件'));
  };
  const observer = new IntersectionObserver(entries => {
    if (!box.isConnected) return observer.disconnect();
    if (!entries.some(e => e.isIntersecting)) return;
    observer.disconnect();
    void load().catch(() => box.replaceChildren(el('span', 'reply-note', '附件加载失败')));
  }, { root: timelineEl, rootMargin: '240px' });
  observer.observe(box);
  return box;
}

function richText(text: string, media?: () => HTMLElement, sender = false): HTMLElement {
  const box = el('div', 'rich');
  let hasMedia = false;
  text.replace(/\r\n?/g, '\n').split('```').forEach((part, i) => {
    if (i % 2 === 1) {
      const nl = part.indexOf('\n');
      const first = nl >= 0 ? part.slice(0, nl).trim() : '';
      const hasLang = nl >= 0 && CODE_LANG.test(first);
      const code = (hasLang ? part.slice(nl + 1) : part.replace(/^\n/, '')).replace(/\n$/, '');
      const block = el('div', 'code-panel');
      const bar = el('div', 'code-bar');
      bar.append(el('span', 'code-lang', hasLang ? first : '代码'), copyAction(code, '复制代码'));
      const pre = el('pre', 'code-block');
      pre.append(el('code', '', code));
      block.append(bar, pre);
      box.append(block);
      return;
    }
    for (const para of part.split(/\n{2,}/)) {
      if (!para.trim()) continue;
      const p = el('div', 'para');
      const lines = para.trim().split('\n');
      for (let index = 0; index < lines.length; index++) {
        const raw = lines[index]!;
        if (sender && raw.startsWith('LMSS_INPUT: ')) {
          p.append(attachmentCard(raw.slice(12)));
          continue;
        }
        if (media && (/^`?LMSS_(IMAGE|FILE):\s*[^\n]+`?$/.test(raw.trim()) || /^!\[[^\]]*\]\(\.local\/lmss\/references\/[^)]+\)$/.test(raw.trim()))) {
          hasMedia = true;
          continue;
        }
        if (raw.includes('|')) {
          const end = tableBlock(lines, index, p);
          if (end > index) { index = end - 1; continue; }
        }
        if (raw.startsWith('> ')) {
          const quote = el('blockquote');
          inline(quote, raw.slice(2));
          p.append(quote);
          continue;
        }
        const heading = /^#{1,4}\s+(.*)$/.exec(raw);
        const bullet = /^\s*[-*•]\s+(.*)$/.exec(raw);
        const line = el('div', heading ? 'ln heading' : bullet ? 'ln bullet' : 'ln');
        inline(line, heading ? heading[1]! : bullet ? bullet[1]! : raw);
        if (!raw) line.append(document.createTextNode(' '));
        p.append(line);
      }
      if (p.childElementCount) box.append(p);
    }
  });
  if (media && hasMedia) box.append(media());
  return box;
}

function duration(t: Turn): string {
  const end = t.completed_at ? Date.parse(t.completed_at) : Date.now();
  const s = Math.max(0, Math.round((end - Date.parse(t.started_at)) / 1000));
  if (!Number.isFinite(s)) return '';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function toggleable(key: string, node: HTMLElement, trigger: HTMLElement, openByDefault = false): void {
  const apply = (open: boolean): void => {
    node.classList.toggle('open', open);
    trigger.setAttribute('aria-expanded', String(open));
  };
  apply(openState.get(key) ?? openByDefault);
  trigger.onclick = () => {
    const open = !node.classList.contains('open');
    openState.set(key, open);
    apply(open);
  };
}

function senderNode(taskId: string, t: Turn, prompt: string): HTMLElement {
  const wrap = el('div', t.actor === 'human' ? 'sender human' : 'sender');
  wrap.append(el('div', 'sender-label', t.actor === 'human' ? '你' : '主控'));
  const bubble = el('div', 'bubble');
  const content = richText(prompt, undefined, true);
  content.classList.add('bubble-text');
  bubble.append(content);
  if (t.has_input_images && t.completed_at) bubble.append(mediaNode(taskId, 'input:' + t.id));
  if (prompt.length > LONG_PROMPT_CHARS) {
    bubble.classList.add('long');
    const more = el('button', 'bubble-more');
    const label = el('span', '', '展开全文');
    more.append(label, icon('chevron'));
    bubble.append(more);
    const key = `${taskId}/${t.id}/prompt`;
    toggleable(key, bubble, more);
    const sync = (): void => void (label.textContent = bubble.classList.contains('open') ? '收起' : '展开全文');
    sync();
    const inner = more.onclick;
    more.onclick = (e) => (inner?.call(more, e), sync());
  }
  wrap.append(bubble);
  return wrap;
}

function processNode(taskId: string, t: Turn, running: boolean): HTMLElement {
  const box = el('div', running ? 'process running' : 'process');
  const head = el('button', 'process-head');
  const parts = [running ? '执行中' : '执行记录'];
  if (t.steps.length) parts.push(`${t.steps.length} 步`);
  const spent = duration(t);
  if (spent && !running) parts.push(spent);
  head.append(el('span', 'process-label', parts.join(' · ')), icon('chevron', 'turn-chev'));
  const body = el('div', 'process-body');
  if (t.steps.length) {
    const list = el('ol', 'steps');
    for (const s of t.steps) {
      const li = el('li', `step ${s.status}`);
      const mark = el('span', 'step-mark');
      if (s.status === 'failed') mark.append(icon('x'));
      else if (s.status === 'started') mark.append(el('span', 'spinner'));
      else mark.append(icon('check'));
      li.append(mark);
      const text = el('span', 'step-text');
      if (s.tool_name) text.append(el('span', 'step-tool', s.tool_name));
      text.append(document.createTextNode(s.summary));
      li.append(text);
      list.append(li);
    }
    body.append(list);
  }
  if (t.thinking?.trim()) body.append(el('div', 'thinking', t.thinking.trim()));
  box.append(head, body);
  // 不展开整个过程也能看到最近动作。只展示客户端报告的工具名和摘要。
  const latest = t.steps.at(-1);
  if (running && latest) {
    const action = latest.summary === '调用工具 ' + latest.tool_name
      ? latest.summary
      : [latest.tool_name, latest.summary].filter(Boolean).join('  ');
    if (action) box.append(el('div', 'latest-action', action));
  }
  toggleable(`${taskId}/${t.id}/process`, box, head);
  return box;
}

function filesNode(files: string[]): HTMLElement {
  const row = el('div', 'files');
  for (const f of files.slice(0, 12)) {
    const chip = el('span', 'file-chip');
    chip.title = f;
    chip.append(icon('file'), el('span', 'ellipsis', f.split(/[\\/]/).pop() || f));
    row.append(chip);
  }
  if (files.length > 12) row.append(el('span', 'file-chip more', `+${files.length - 12}`));
  return row;
}

/** 〰 三个点依次起伏的“正在回复”提示。 */
function replyingNode(label: string): HTMLElement {
  const box = el('div', 'replying');
  box.setAttribute('role', 'status');
  const dots = el('span', 'wave-dots');
  dots.setAttribute('aria-hidden', 'true');
  dots.append(el('i'), el('i'), el('i'));
  box.append(dots, el('span', 'replying-label', label));
  return box;
}

/** 客户端没正常结束的回合在回复下方标一句（正文里已有的错误前缀照旧保留）。 */
const OUTCOME_NOTES: Record<string, string> = {
  error: '子代理客户端报告本轮出错',
  cancelled: '本轮被取消',
  incomplete: '本轮没写完（撞上长度或轮数上限）',
};

function turnNode(taskId: string, t: Turn, prompt: string, live: boolean): HTMLElement {
  const box = el('section', 'turn');
  if (prompt) box.append(senderNode(taskId, t, prompt));
  const reply = el('div', 'reply');
  const running = !t.completed_at && !t.interrupted && !t.error && live;
  if (t.thinking?.trim() || t.steps.length) reply.append(processNode(taskId, t, running));
  const text = (t.completed_at ? t.final_text || t.streaming_text : t.streaming_text || t.final_text).trim();
  if (text) reply.append(richText(text, t.completed_at ? () => mediaNode(taskId, t.id) : undefined));
  // 运行中一直挂着波浪点：整段返回的子代理也能看出“还在回”，不像卡住了
  if (running) reply.append(replyingNode(text || t.steps.length || t.thinking ? '正在回复' : '等待子代理回复'));
  if (t.files.length) reply.append(filesNode(t.files));
  if (t.error) reply.append(el('div', 'reply-error', t.error));
  if (t.interrupted) reply.append(el('div', 'reply-note', '本轮已中断'));
  else if (!t.error && t.outcome && OUTCOME_NOTES[t.outcome]) reply.append(el('div', 'reply-note', OUTCOME_NOTES[t.outcome]!));
  if (text && t.completed_at) reply.append(copyAction(text, '复制回复'));
  if (reply.childElementCount) box.append(reply);
  return box;
}

const WAVE_NS = 'http://www.w3.org/2000/svg';

function waveLine(): SVGSVGElement {
  const svg = document.createElementNS(WAVE_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 120 8');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'unsynced-wave');
  const path = document.createElementNS(WAVE_NS, 'path');
  path.setAttribute('d', 'M0 4 Q 7.5 1.2 15 4 T 30 4 T 45 4 T 60 4 T 75 4 T 90 4 T 105 4 T 120 4');
  svg.append(path);
  return svg;
}

function unsyncedDivider(): HTMLElement {
  const row = el('div', 'unsynced-divider');
  row.append(waveLine(), el('span', 'unsynced-label', '以下对话信息主控暂未同步'), waveLine());
  return row;
}

/**
 * 增量拉取后，面板已持有的不变回合在多次快照间是同一个对象：
 * 内容签名按对象缓存只算一次，节点按（对象 + 渲染参数）缓存直接复用，只有新回合和末尾回合重算重画。
 */
const turnSigs = new WeakMap<Turn, string>();
const turnNodes = new WeakMap<Turn, { sig: string; node: HTMLElement }>();

function turnSig(t: Turn): string {
  let sig = turnSigs.get(t);
  if (sig === undefined) {
    sig = JSON.stringify(t);
    turnSigs.set(t, sig);
  }
  return sig;
}

function cachedTurnNode(taskId: string, t: Turn, prompt: string, live: boolean): HTMLElement {
  const sig = JSON.stringify([taskId, prompt, live]);
  const hit = turnNodes.get(t);
  if (hit && hit.sig === sig) return hit.node;
  const node = turnNode(taskId, t, prompt, live);
  turnNodes.set(t, { sig, node });
  return node;
}

export function renderTimeline(d: Detail): void {
  const live = ACTIVE.includes(d.task.state);
  const firstUnsynced = d.first_unsynced_turn_id ?? null;
  const key = `${JSON.stringify([d.task.task_id, d.initial_prompt, live, firstUnsynced])}\n${d.turns.map(turnSig).join('\n')}`;
  if (signatures.get(timelineEl) === key) return;
  const switched = timelineEl.dataset.task !== d.task.task_id;
  const pinned = timelineEl.scrollHeight - timelineEl.scrollTop - timelineEl.clientHeight < 48;
  const keep = timelineEl.scrollTop;
  timelineEl.dataset.task = d.task.task_id;
  paint(timelineEl, key, () => {
    const id = d.task.task_id;
    const out: Node[] = [];
    if (d.turns.length === 0) {
      const ghost: Turn = { id: 'initial', actor: 'orchestrator', prompt: d.initial_prompt, steps: [], streaming_text: '', final_text: '', files: [], started_at: '', completed_at: null, interrupted: false, error: null };
      if (d.initial_prompt) out.push(turnNode(id, ghost, d.initial_prompt, false));
      out.push(el('div', live ? 'shimmer' : 'quiet', live ? '子代理准备中…' : '还没有可显示的过程。'));
    }
    d.turns.forEach((t, i) => {
      if (firstUnsynced && t.id === firstUnsynced) out.push(unsyncedDivider());
      // 首轮主控指令只在气泡里出现一次；轮次里没带就用 initial_prompt 补
      const prompt = t.prompt || (i === 0 && t.actor === 'orchestrator' ? d.initial_prompt : '');
      out.push(cachedTurnNode(id, t, prompt, live && !t.completed_at && i === d.turns.length - 1));
    });
    return out;
  });
  timelineEl.scrollTop = pinned || switched ? timelineEl.scrollHeight : keep;
}
