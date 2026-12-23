import { test } from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir } from '../helpers.js';
import { nativeReference, referenceAttachments } from '../../src/infra/reference-images.js';

test('本地参考文件限定在本任务目录，拒绝跨目录、伪装类型、越权链接和远程资源', async (t) => {
  const cwd = await makeTempDir(t);
  const task = { id: '5', cwd, harness: 'agy', sessionId: 's' };
  const png = await readFile('assets/icon-64.png');
  const prefix = '.local/lmss/references/';
  const dir = path.join(cwd, prefix, '5');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(cwd, 'outside.png'), png);
  await link(path.join(cwd, 'outside.png'), path.join(dir, 'linked.png'));
  await writeFile(path.join(dir, 'fake.jpg'), png);
  await writeFile(path.join(dir, 'bad.png'), '<svg/>');
  const huge = Buffer.from(png);
  huge.writeUInt32BE(65535, 16);
  await writeFile(path.join(dir, 'huge.png'), huge);
  await writeFile(path.join(dir, 'big.png'), Buffer.alloc(4 * 1024 * 1024 + 1));
  await symlink(cwd, path.join(cwd, prefix, '6'), 'junction');
  const refs = ['../outside.png', 'https://example.org/image.png', 'C:/outside.png', '//server/name.png',
    ...['6/outside.png', '5/../../../../outside.png', '5/linked.png', '5/NUL.png', '5/bad.png', '5/fake.jpg',
      '5/huge.png', '5/ok.png:stream.png', '5/missing.png', '5/big.png'].map(n => prefix + n)];
  const { image_attachments: images } = await referenceAttachments([
    { task: { ...task, id: '6' }, text: 'LMSS_IMAGE: ' + prefix + '6/outside.png' },
    { task, text: refs.map(r => 'LMSS_IMAGE: ' + r).join('\r\n') },
  ]);
  assert.equal(images?.length, refs.length + 1);
  assert.ok(images?.every((i) => i.reason && !i.data));
  assert.equal(images.at(-1)?.reason, 'too_large');
  assert.ok(images.at(-1)?.file?.endsWith('big.png'));
  assert.match(nativeReference('s', png.toString('base64'), 'image/jpeg'), /未内联/);
  assert.match(nativeReference('s', 'junk', 'image/png'), /未内联/);
});

test('只读明确标注的参考图，去重、限制张数并给出原因，不从其他执行器读本地文件', async (t) => {
  const cwd = await makeTempDir(t);
  const task = { id: '5', cwd, harness: 'agy', sessionId: 's' };
  const prefix = '.local/lmss/references/5/';
  await mkdir(path.join(cwd, prefix), { recursive: true });
  const png = await readFile('assets/icon-64.png');
  for (const n of [1, 2, 3, 4, 5]) await writeFile(path.join(cwd, prefix, n + '.png'), png);
  const text = [1, 1, 2, 3, 4, 5].map((n) => 'LMSS_IMAGE: ' + prefix + n + '.png').join('\n');
  const r = await referenceAttachments([{ task, text }]);
  assert.equal(r.image_attachments?.length, 5);
  assert.equal(r.image_attachments?.filter(i => i.data).length, 4);
  assert.equal(r.image_attachments?.at(-1)?.reason, 'response_limit');
  assert.deepEqual(await referenceAttachments([{ task: { ...task, harness: 'claude' }, text }]), {});
  assert.deepEqual(await referenceAttachments([{ task, text: 'https://example.org/a.png' }]), {});
  const markdown = await referenceAttachments([{ task, text: '![参考](' + prefix + '1.png)\n![远程](https://example.org/a.png)\n`LMSS_IMAGE: ' + prefix + '2.png`' }]);
  assert.deepEqual(markdown.image_attachments?.map(i => i.data), [png.toString('base64'), png.toString('base64')]);
});
