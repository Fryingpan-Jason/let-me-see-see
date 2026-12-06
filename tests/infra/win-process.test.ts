import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ExeNotFoundError, resolveRealExe, unwrapScoopShim } from '../../src/infra/win-process.js';
import { makeTempDir } from '../helpers.js';

const skip = process.platform !== 'win32';

test('unwrapScoopShim：有 .shim 返回真实 exe；没有原样返回；指向非 .exe 或不存在则报错', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const real = path.join(dir, 'app', 'real-tool.exe');
  fs.mkdirSync(path.dirname(real));
  fs.writeFileSync(real, '');
  const shim = path.join(dir, 'tool.exe');
  fs.writeFileSync(shim, '');
  fs.writeFileSync(path.join(dir, 'tool.shim'), `path = "${real}"\r\nargs = --foo\r\n`);
  assert.equal(unwrapScoopShim(shim), real);

  const plain = path.join(dir, 'plain.exe');
  fs.writeFileSync(plain, '');
  assert.equal(unwrapScoopShim(plain), plain);

  const bad = path.join(dir, 'bad.exe');
  fs.writeFileSync(bad, '');
  fs.writeFileSync(path.join(dir, 'bad.shim'), `path = "${path.join(dir, 'evil.cmd')}"\n`);
  assert.throws(() => unwrapScoopShim(bad), ExeNotFoundError);
});

test('resolveRealExe：codex 绝不返回 .cmd/.ps1，而是 npm 包内原生 codex.exe（扁平与嵌套两种布局）', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex.cmd'), '@echo off');
  const native = path.join(bin, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  fs.mkdirSync(path.dirname(native), { recursive: true });
  fs.writeFileSync(native, '');
  assert.equal(resolveRealExe('codex', { PATH: `C:\\nowhere;${bin}` }), native);
  assert.throws(() => resolveRealExe('codex', { PATH: 'C:\\nowhere' }), ExeNotFoundError);
});

test('resolveRealExe：PATH 找不到时 claude 退回 %USERPROFILE%\\.local\\bin，agy 报错', { skip }, async (t) => {
  const home = await makeTempDir(t);
  const claude = path.join(home, '.local', 'bin', 'claude.exe');
  fs.mkdirSync(path.dirname(claude), { recursive: true });
  fs.writeFileSync(claude, '');
  assert.equal(resolveRealExe('claude', { PATH: '', USERPROFILE: home }), claude);
  assert.throws(() => resolveRealExe('agy', { PATH: '' }), ExeNotFoundError);
});

test('本机实测：三家都解析到真实存在的 .exe（不是 .cmd、不是 Scoop 转发壳）', { skip }, (t) => {
  for (const harness of ['claude', 'codex', 'agy'] as const) {
    let exe: string;
    try {
      exe = resolveRealExe(harness);
    } catch (err) {
      t.diagnostic(`${harness}：本机未安装，跳过（${(err as Error).message}）`);
      continue;
    }
    t.diagnostic(`${harness} -> ${exe}`);
    assert.match(exe, /\.exe$/i);
    assert.ok(fs.statSync(exe).isFile());
    assert.ok(!fs.existsSync(exe.replace(/\.exe$/i, '.shim')), `${exe} 仍是 Scoop 转发壳`);
  }
});
