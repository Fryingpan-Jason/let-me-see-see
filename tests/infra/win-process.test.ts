import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { detectHarnessExe, ExeNotFoundError, launchAttachTerminal, openConsoleStdio, resolveRealExe, setLaunchAtLogin, unwrapScoopShim } from '../../src/infra/win-process.js';
import { REPO_ROOT, makeTempDir } from '../helpers.js';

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

test('launchAttachTerminal：优先 wt 真身（参数 -- node cli attach id）；任一参数含 ";" 或无 wt 时走新控制台兜底；非法 id 拒绝', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const realWt = path.join(dir, 'wt-app', 'wt.exe');
  fs.mkdirSync(path.dirname(realWt));
  fs.writeFileSync(realWt, '');
  const shims = path.join(dir, 'shims');
  fs.mkdirSync(shims);
  fs.writeFileSync(path.join(shims, 'wt.exe'), '');
  fs.writeFileSync(path.join(shims, 'wt.shim'), `path = "${realWt}"\n`);
  const calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
  const fakeSpawn = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
    calls.push({ cmd, args, opts });
    return { on: () => undefined, unref: () => undefined };
  }) as unknown as typeof import('node:child_process').spawn;

  assert.equal(launchAttachTerminal('C:\\node\\node.exe', 'D:\\let-me-see-see\\dist\\cli\\index.js', '7', { PATH: shims }, fakeSpawn), 'wt');
  assert.deepEqual(calls[0], {
    cmd: realWt,
    args: ['--', 'C:\\node\\node.exe', 'D:\\let-me-see-see\\dist\\cli\\index.js', 'attach', '7'],
    opts: { detached: true, stdio: 'ignore' },
  });

  assert.equal(launchAttachTerminal('C:\\node\\node.exe', 'D:\\a;b\\dist\\cli\\index.js', '7', { PATH: shims }, fakeSpawn), 'new-console');
  assert.equal(calls[1]!.cmd, 'D:\\a;b\\bin\\job-guard.exe', '含分号时绝不经 wt（wt 会把 ; 当作子命令分隔符）');
  assert.deepEqual(calls[1]!.args, ['--new-console', '--', 'C:\\node\\node.exe', 'D:\\a;b\\dist\\cli\\index.js', 'attach', '7']);
  assert.equal(calls[1]!.opts.detached, undefined);

  assert.equal(launchAttachTerminal('C:\\node\\node.exe', 'D:\\cli.js', '7', { PATH: '' }, fakeSpawn), 'new-console');
  assert.deepEqual(calls[2]!.args, ['--new-console', '--', 'C:\\node\\node.exe', 'D:\\cli.js', 'attach', '7']);
  assert.throws(() => launchAttachTerminal('C:\\node\\node.exe', 'D:\\cli.js', '7 & calc', { PATH: '' }, fakeSpawn), /非法任务编号/);
  assert.equal(calls.length, 3);
});

test('openConsoleStdio：已是 TTY 直接 inherit；没有控制台时退回 inherit 不抛错', () => {
  assert.equal(openConsoleStdio(true, true), 'inherit');
  const r = openConsoleStdio(false, false);
  if (r !== 'inherit') {
    for (const fd of new Set(r)) fs.closeSync(fd);
  }
  assert.ok(r === 'inherit' || (Array.isArray(r) && r.length === 3));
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

test('setLaunchAtLogin：经注入的 reg 运行器写 / 删 HKCU Run 的 let-me-see-see 项（绝不碰真实注册表）', { skip: process.platform !== 'win32' }, async (t) => {
  // 模拟命令中目录重复三次，用带空格的相对路径，避免仓库绝对路径长度左右成功用例。
  const dir = path.relative(process.cwd(), await makeTempDir(t, 'login test-'));
  const layout = { jobGuardExe: path.join(dir, 'job-guard.exe'), nodeExe: path.join(dir, 'node.exe'), daemonEntryJs: path.join(dir, 'main.js') };
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  const calls: string[][] = [];
  const reg = (...codes: number[]) => async (args: string[]) => {
    calls.push(args);
    return codes.shift() ?? 0;
  };

  await assert.rejects(setLaunchAtLogin(true, layout, reg()), /找不到/);
  assert.equal(calls.length, 0, '文件没编译出来就不写');
  for (const f of Object.values(layout)) fs.writeFileSync(f, '');

  await setLaunchAtLogin(true, layout, reg(0));
  const command = `"${layout.jobGuardExe}" --detach-launch -- "${layout.nodeExe}" "${layout.daemonEntryJs}"`;
  assert.deepEqual(calls.pop(), ['add', key, '/v', 'let-me-see-see', '/t', 'REG_SZ', '/d', command, '/f']);
  await assert.rejects(setLaunchAtLogin(true, layout, reg(1)), /写入开机自启项失败/);

  calls.length = 0;
  await setLaunchAtLogin(false, layout, reg(0));
  assert.deepEqual(calls, [['delete', key, '/v', 'let-me-see-see', '/f']]);
  await setLaunchAtLogin(false, layout, reg(1, 1)); // 本来就没有这一项
  await assert.rejects(setLaunchAtLogin(false, layout, reg(1, 0)), /删除开机自启项失败/);
});

test('setLaunchAtLogin：启动命令超过 260 字符时不调用注册表', { skip }, async (t) => {
  const dir = path.relative(process.cwd(), await makeTempDir(t));
  const layout = {
    jobGuardExe: path.join(dir, 'g'.repeat(60) + '.exe'),
    nodeExe: path.join(dir, 'n'.repeat(60) + '.exe'),
    daemonEntryJs: path.join(dir, 'm'.repeat(60) + '.js'),
  };
  for (const f of Object.values(layout)) fs.writeFileSync(f, '');
  await assert.rejects(setLaunchAtLogin(true, layout, async () => assert.fail('不应调用 reg')), /超过 260 字符/);
});

test('job-guard.exe 内嵌清单：被资源管理器启动时不自动分配控制台（开机自启不闪黑框）', { skip: process.platform !== 'win32' }, () => {
  const exe = fs.readFileSync(path.join(REPO_ROOT, 'bin', 'job-guard.exe')).toString('latin1');
  assert.match(exe, /<consoleAllocationPolicy[^>]*>detached<\/consoleAllocationPolicy>/);
});

test('detectHarnessExe：找到返回 found=true 与 exe；找不到返回 found=false 与原因；codex 兜底支持 PATH 上的 codex.exe', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const realCodex = path.join(dir, 'app', 'codex.exe');
  fs.mkdirSync(path.dirname(realCodex), { recursive: true });
  fs.writeFileSync(realCodex, '');
  const shims = path.join(dir, 'shims');
  fs.mkdirSync(shims);
  fs.writeFileSync(path.join(shims, 'codex.exe'), '');
  fs.writeFileSync(path.join(shims, 'codex.shim'), `path = "${realCodex}"\n`);

  assert.deepEqual(detectHarnessExe('codex', { PATH: shims }), { found: true, exe: realCodex });
  const miss = detectHarnessExe('agy', { PATH: '' });
  assert.equal(miss.found, false);
  if (!miss.found) assert.match(miss.error, /agy\.exe/);
});

test('resolveRealExe：首次未找到时可经注册表 HKLM/HKCU Environment\\Path 展开 %VAR% 重试找到新装 CLI，且绝不改动 process.env', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const newBin = path.join(dir, 'fresh-cli');
  fs.mkdirSync(newBin, { recursive: true });
  const agyExe = path.join(newBin, 'agy.exe');
  fs.writeFileSync(agyExe, '');

  const envPathBefore = process.env.PATH;
  const fakeReg = (args: string[]): string => {
    const key = args[1] ?? '';
    if (key.startsWith('HKCU\\')) {
      return `HKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\fresh-cli\r\n`;
    }
    return `HKEY_LOCAL_MACHINE\\...\r\n    Path    REG_SZ    C:\\nowhere\r\n`;
  };

  const found = resolveRealExe('agy', { PATH: '', USERPROFILE: dir }, fakeReg);
  assert.equal(found, agyExe);
  assert.equal(process.env.PATH, envPathBefore, '绝不修改 process.env.PATH');
});
