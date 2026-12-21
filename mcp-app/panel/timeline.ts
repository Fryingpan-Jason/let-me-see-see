// 左列对话流：极简 Markdown（纯 DOM，绝不拼 HTML）、轮次 / 过程 / 文件渲染与滚动位置保持。

import { el, icon } from '../common.js';
import { ACTIVE, LONG_PROMPT_CHARS, openState, signatures, type Detail, type Turn } from './state.js';
import { paint, timelineEl } from './dom.js';

const CODE_LANG = /^[\w#+.-]{1,24}$/;

function inline(host: HTMLElement, line: string): void {
  for (const part of line.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)) {
    if (!part) continue;
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) host.append(el('code', 'inline-code', part.slice(1, -1)));
    else if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) host.append(el('strong', '', part.slice(2, -2)));
    else host.append(document.createTextNode(part));
  }
}

/** 极简 Markdown：代码块、行内代码、粗体、标题、列表。纯 DOM，绝不拼 HTML。 */
function richText(text: string): HTMLElement {
  const box = el('div', 'rich');
  text.replace(/\r\n?/g, '\n').split('```').forEach((part, i) => {
    if (i % 2 === 1) {
      const nl = part.indexOf('\n');
      const first = nl >= 0 ? part.slice(0, nl).trim() : '';
      const hasLang = nl >= 0 && CODE_LANG.test(first);
      const pre = el('pre', 'code-block');
      if (hasLang) pre.append(el('span', 'code-lang', first));
      pre.append(el('code', '', (hasLang ? part.slice(nl + 1) : part.replace(/^\n/, '')).replace(/\n$/, '')));
      box.append(pre);
      return;
    }
    for (const para of part.split(/\n{2,}/)) {
      if (!para.trim()) continue;
      const p = el('div', 'para');
      for (const raw of para.replace(/^\n+|\n+$/g, '').split('\n')) {
        const heading = /^#{1,4}\s+(.*)$/.exec(raw);
        const bullet = /^\s*[-*•]\s+(.*)$/.exec(raw);
        const line = el('div', heading ? 'ln heading' : bullet ? 'ln bullet' : 'ln');
        inline(line, heading ? heading[1]! : bullet ? bullet[1]! : raw);
        if (!raw) line.append(document.createTextNode(' '));
        p.append(line);
      }
      box.append(p);
    }
  });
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
  bubble.append(el('div', 'bubble-text', prompt));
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
  if (text) reply.append(richText(text));
  // 运行中一直挂着波浪点：整段返回的子代理也能看出“还在回”，不像卡住了
  if (running) reply.append(replyingNode(text || t.steps.length || t.thinking ? '正在回复' : '思考中'));
  if (t.files.length) reply.append(filesNode(t.files));
  if (t.error) reply.append(el('div', 'reply-error', t.error));
  if (t.interrupted) reply.append(el('div', 'reply-note', '本轮已中断'));
  else if (!t.error && t.outcome && OUTCOME_NOTES[t.outcome]) reply.append(el('div', 'reply-note', OUTCOME_NOTES[t.outcome]!));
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
      out.push(cachedTurnNode(id, t, prompt, live && i === d.turns.length - 1));
    });
    return out;
  });
  timelineEl.scrollTop = pinned || switched ? timelineEl.scrollHeight : keep;
}
