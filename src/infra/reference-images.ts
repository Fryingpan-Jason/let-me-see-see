// Layer 1：调研图片只在已鉴权的主控读取结果时装配。绝不抓取 URL、遍历工作区或解释任意文件路径。
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

const MAX_FILE = 4 * 1024 * 1024;
const MAX_TOTAL = 6 * 1024 * 1024;
const MAX_IMAGES = 4;
const MAX_REFS = 16;
const MAX_CACHE = 32 * 1024 * 1024;
const folder = (id: string) => '.local/lmss/references/' + id + '/';

export function researchPrompt(prompt: string, id?: string, model?: string): string {
  if (!id || !/^\d+$/.test(id) || (model && !/^gemini(?:-|$)/i.test(model))) return prompt;
  return prompt + '\n\n【lmss 调研交付偏好】仅在图片有助于回答的调研中适用，服从用户指定格式、只读和授权边界。' +
    '优先把最有用的真实参考画面直接作为图片附件发给主控，附简短出处、原链接和必要的时间码。' +
    '无法直接附图时，如获准保存，可将有权使用的图片存入工作目录下 ' + folder(id) +
    '，在答复开头每图单独写一行，例如 LMSS_IMAGE: ' + folder(id) + '01.png 。' +
    '用真实文件名，优先 PNG、JPEG、WebP。优先给 1 至 4 张，每张不超过 4 MiB、合计不超过 6 MiB。大图保留原件，另附清晰局部。' +
    '不代传隐私、凭证或无权外发的内容，不绕过站点限制。取不到图就给可定位的来源和原因，勿冒充已看图。非视觉问题照常回答。';
}

type Picture = { bytes: Buffer; mimeType: string };
type Task = { id: string; harness: string; cwd: string; sessionId: string | null };
export type ReferenceSource = { task: Task | undefined; text: string; seq?: number; message?: number };
type Attachment = { task_id: string; seq?: number; message?: number; file?: string; mimeType?: string; data?: string; reason?: string };

// 原生 ACP 图只在内存中短暂保留。事件里仅有会话绑定的摘要，历史重放可重新填充。
const cache = new Map<string, Picture>();
let cacheBytes = 0;

function sizeOK(w: number, h: number): boolean {
  return w > 0 && h > 0 && w <= 16384 && h <= 16384 && w * h <= 32_000_000;
}

// 只检查容器、像素预算和类型，不在特权进程解压任何外部图片。
function matches(b: Buffer, mime: string): boolean {
  if (mime === 'image/png') {
    return b.length >= 57 && b.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452' &&
      sizeOK(b.readUInt32BE(16), b.readUInt32BE(20)) && b.subarray(-12).toString('hex') === '0000000049454e44ae426082';
  }
  if (mime === 'image/jpeg') {
    if (b.length < 15 || b.readUInt16BE(0) !== 0xffd8 || b.readUInt16BE(b.length - 2) !== 0xffd9) return false;
    let pos = 2;
    while (pos + 9 < b.length && b[pos] === 0xff) {
      if (b[pos + 1] === 0xff) { pos++; continue; }
      const tag = b[pos + 1]!;
      const len = b.readUInt16BE(pos + 2);
      if (len < 2 || pos + 2 + len > b.length || tag === 0xda) return false;
      if (tag >= 0xc0 && tag <= 0xc3) return len >= 11 && sizeOK(b.readUInt16BE(pos + 7), b.readUInt16BE(pos + 5));
      pos += 2 + len;
    }
    return false;
  }
  if (mime !== 'image/webp' || b.length < 30 || b.toString('latin1', 0, 4) !== 'RIFF' ||
      b.toString('latin1', 8, 12) !== 'WEBP' || b.readUInt32LE(4) + 8 !== b.length) return false;
  switch (b.toString('latin1', 12, 16)) {
    case 'VP8 ': return b.readUIntLE(23, 3) === 0x2a019d && sizeOK(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    case 'VP8L': return b[20] === 0x2f && sizeOK((b.readUInt32LE(21) & 0x3fff) + 1, ((b.readUInt32LE(21) >>> 14) & 0x3fff) + 1);
    case 'VP8X': return !(b[20]! & 2) && sizeOK(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
    default: return false;
  }
}

export function nativeReference(session: string | null, data: unknown, mimeType: unknown): string {
  const unavailable = '\n[lmss 图片未内联，请提供获准保存的本地图片或来源]\n';
  if (!session || typeof data !== 'string' || typeof mimeType !== 'string' ||
      data.length > 4 * Math.ceil(MAX_FILE / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return unavailable;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_FILE || !matches(bytes, mimeType)) return unavailable;
  const key = createHash('sha256').update(session).update('\0').update(bytes).digest('hex');
  const cacheKey = session + ':' + key;
  if (!cache.has(cacheKey)) {
    while (cacheBytes + bytes.length > MAX_CACHE || cache.size >= 128) {
      const first = cache.keys().next().value!;
      cacheBytes -= cache.get(first)!.bytes.length;
      cache.delete(first);
    }
    cache.set(cacheKey, { bytes, mimeType });
    cacheBytes += bytes.length;
  }
  return '\nLMSS_IMAGE: acp:' + key + '\n';
}

async function fileImage(task: Task, ref: string, left: number): Promise<{ file?: string; picture?: Picture; reason?: string }> {
  const skip = { reason: 'invalid_or_unavailable' };
  const prefix = folder(task.id);
  const name = ref.slice(prefix.length);
  if (!/^\d+$/.test(task.id) || !ref.startsWith(prefix) || !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,155}\.(png|jpe?g|webp)$/iu.test(name) ||
      /^(con(in\$|out\$)?|aux|prn|nul|com[0-9¹²³]|lpt[0-9¹²³]) *\./i.test(name)) return skip;
  if (!path.isAbsolute(task.cwd) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(task.cwd))) return skip;
  const root = await realpath(task.cwd);
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(root)) return skip;
  let dir = root;
  for (const segment of prefix.split('/').filter(Boolean)) {
    dir = path.join(dir, segment);
    const stat = await lstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return skip;
  }
  const file = path.join(dir, name);
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.isSymbolicLink() || await realpath(file) !== file) return skip;
  if (before.size > BigInt(MAX_FILE)) return { file, reason: 'too_large' };
  if (before.size > BigInt(left)) return { file, reason: 'response_limit' };
  const fd = await open(file, 'r');
  try {
    const now = await fd.stat({ bigint: true });
    if (!now.isFile() || now.nlink !== 1n || before.ino !== now.ino || before.dev !== now.dev ||
        before.size !== now.size || await realpath(file) !== file) return skip;
    const bytes = Buffer.alloc(Number(now.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return skip;
      offset += bytesRead;
    }
    const mimeType = 'image/' + path.extname(name).slice(1).toLowerCase().replace(/^jpg$/, 'jpeg');
    return matches(bytes, mimeType) ? { file, picture: { bytes, mimeType } } : skip;
  } finally {
    await fd.close();
  }
}

// 只解析已交付给该主控的助手答复。不解析工具日志、网页链接、用户输入或思考内容。
export async function referenceAttachments(sources: Iterable<ReferenceSource>): Promise<{ image_attachments?: Attachment[] }> {
  const seen = new Set<string>();
  const entries: Attachment[] = [];
  let left = MAX_TOTAL, count = 0;
  for (const { task, text, seq, message } of sources) {
    if (!task || task.harness !== 'agy' || (!text.includes('LMSS_IMAGE:') && !text.includes('.local/lmss/references/'))) continue;
    // 兼容助手自动添加的行内代码或 Markdown 图片语法。后者只匹配专用目录。
    const references = /^[ \t]*`?LMSS_IMAGE:[ \t]*([^`\r\n]{1,300})`?[ \t]*$|!\[[^\]\r\n]{0,200}\]\((\.local\/lmss\/references\/[^)\r\n]{1,260})\)/gm;
    for (const m of text.matchAll(references)) {
      const ref = (m[1] ?? m[2]!).trim().replaceAll('\\', '/');
      if (seen.has(task.id + ':' + ref)) continue;
      seen.add(task.id + ':' + ref);
      const entry: Attachment = { task_id: task.id, seq, message };
      entries.push(entry);
      if (count >= MAX_IMAGES) {
        entry.reason = 'response_limit';
      } else {
        const source = /^acp:[a-f0-9]{64}$/.test(ref)
          ? { picture: cache.get(task.sessionId + ':' + ref.slice(4)), reason: 'replay_transcript', file: undefined }
          : await fileImage(task, ref, left).catch(() => ({ reason: 'invalid_or_unavailable', picture: undefined, file: undefined }));
        if (source.file) entry.file = source.file;
        if (!source.picture) entry.reason = source.reason;
        else if (source.picture.bytes.length > left) entry.reason = 'response_limit';
        else {
          entry.mimeType = source.picture.mimeType;
          entry.data = source.picture.bytes.toString('base64');
          left -= source.picture.bytes.length;
          count++;
        }
      }
      if (entries.length >= MAX_REFS) return { image_attachments: entries };
    }
  }
  return entries.length ? { image_attachments: entries } : {};
}
