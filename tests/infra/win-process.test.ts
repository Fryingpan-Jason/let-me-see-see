import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { readFreshLookupEnv } from '../../src/infra/win-host.js';
import { detectHarnessExe, ExeNotFoundError, launchAttachTerminal, openConsoleStdio, resolveRealExe, setLaunchAtLogin, unwrapScoopShim } from '../../src/infra/win-process.js';
import { REPO_ROOT, makeTempDir } from '../helpers.js';

const skip = process.platform !== 'win32';

function makeFile(...parts: string[]): string {
  const file = path.join(...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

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

test('Claude Desktop：跨安装目录按数字版本、同版本按 exe 修改时间选取，忽略残缺版本与无关目录', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const env = { LOCALAPPDATA: dir, APPDATA: path.join(dir, 'roaming') };
  const data = path.join(dir, 'Claude-Data');
  const msix = path.join(data, 'claude_one', 'claude-code');
  const classic = path.join(env.APPDATA, 'Claude', 'claude-code');
  makeFile(data, 'other', 'claude-code', '9.0.0', 'claude.exe');
  makeFile(msix, '2.2.0-beta', 'claude.exe');
  makeFile(msix, '2.2.0', 'abc', 'claude.cmd');
  fs.mkdirSync(path.join(msix, '2.3.0', 'claude.exe'), { recursive: true });
  makeFile(msix, '2.1.9', 'claude.exe');
  const hashed = makeFile(msix, '2.1.10', 'abc', 'claude.exe');
  fs.utimesSync(hashed, 100, 100);
  assert.equal(resolveRealExe('claude', env), hashed);

  const direct = makeFile(data, 'claude_two', 'claude-code', '2.1.10', 'claude.exe');
  fs.utimesSync(direct, 200, 200);
  assert.equal(resolveRealExe('claude', env), direct);
  fs.utimesSync(hashed, 300, 300);
  assert.equal(resolveRealExe('claude', env), hashed);
  const newest = makeFile(classic, '2.1.11', 'claude.exe');
  assert.equal(resolveRealExe('claude', env), newest);
  assert.equal(resolveRealExe('claude', { APPDATA: env.APPDATA }), newest);
  assert.throws(() => resolveRealExe('claude', { PATH: '' }), /Claude Desktop/);
});

test('Claude：当前 PATH > .local\\bin > 刷新 PATH > 桌面端，提前刷新不改变顺序', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const env = { PATH: path.join(dir, 'bin'), USERPROFILE: dir, LOCALAPPDATA: dir };
  const desktop = makeFile(dir, 'Claude-Data', 'claude_test', 'claude-code', '2.1.0', 'abc', 'claude.exe');
  const freshCli = makeFile(dir, 'new', 'claude.exe');
  let calls = 0;
  const query = () => {
    calls++;
    return '    Path    REG_EXPAND_SZ    %USERPROFILE%\\new\r\n';
  };
  const onPath = makeFile(env.PATH, 'claude.exe');
  const local = makeFile(dir, '.local', 'bin', 'claude.exe');
  assert.equal(resolveRealExe('claude', env, query), onPath);
  assert.equal(calls, 0);
  const fresh = readFreshLookupEnv(env, query);
  assert.equal(resolveRealExe('claude', fresh), onPath);
  fs.unlinkSync(onPath);
  assert.equal(resolveRealExe('claude', env, query), local);
  assert.equal(resolveRealExe('claude', fresh), local);
  assert.equal(calls, 2);
  fs.unlinkSync(local);
  assert.equal(resolveRealExe('claude', env, query), freshCli);
  assert.equal(resolveRealExe('claude', fresh), freshCli);
  fs.unlinkSync(freshCli);
  assert.deepEqual(detectHarnessExe('claude', fresh), { found: true, exe: desktop });
  assert.equal(calls, 4);
});

const packagesKey = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';

test('隔离环境：即使本机查不到 Store 包，也要验证没有调用 reg.exe', { skip }, (t) => {
  const exec = t.mock.method(childProcess, 'execFileSync', () => '');
  syncBuiltinESMExports();
  try {
    const env = { PATH: 'C:\\nowhere' };
    assert.throws(() => resolveRealExe('codex', env), ExeNotFoundError);
    assert.equal(detectHarnessExe('codex', env).found, false);
    assert.equal(detectHarnessExe('claude', env).found, false);
    assert.equal(exec.mock.callCount(), 0);
  } finally {
    exec.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Store Codex：按数字版本逐个查询主包，跳过运行库、无效版本、不可读和缺失 exe 的包', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const previous = 'OpenAI.Codex_1.9.0.0_x64__test';
  const latest = 'OpenAI.Codex_1.10.0.0_x64__test';
  const missing = 'OpenAI.Codex_1.11.0.0_x64__test';
  const denied = 'OpenAI.Codex_1.12.0.0_x64__test';
  const names = [previous, latest, 'OpenAI.CodexPrimaryRuntime.foo_9.0.0.0_x64__test', 'OpenAI.Codex_9.bad_x64__test', missing, denied];
  const root = path.join(dir, 'Store Apps');
  const old = makeFile(root, previous, 'app', 'resources', 'codex.exe');
  const current = makeFile(root, latest, 'app', 'resources', 'codex.exe');
  makeFile(root, missing, 'app', 'resources', 'codex.cmd');
  const calls: string[][] = [];
  const query = (args: string[]) => {
    calls.push(args);
    if (args[3] === 'Path') return '';
    if (args[1] === packagesKey) {
      return names.map((name) => packagesKey.replace('HKCU', 'HKEY_CURRENT_USER') + '\\' + name).join('\r\n');
    }
    const name = path.win32.basename(args[1]!);
    if (name === denied) throw new Error('拒绝访问');
    return '    PackageRootFolder    REG_SZ    ' + path.join(root, name) + '\r\n';
  };
  assert.equal(resolveRealExe('codex', { PATH: '' }, query), current);
  assert.deepEqual(calls.slice(2), [
    ['query', packagesKey],
    ...[denied, missing, latest].map((name) => ['query', packagesKey + '\\' + name, '/v', 'PackageRootFolder']),
  ]);
  fs.unlinkSync(current);
  assert.equal(resolveRealExe('codex', { PATH: '' }, query), old);
  assert.throws(() => resolveRealExe('codex', {}, () => { throw new Error('拒绝访问'); }), /Microsoft Store/);
});

test('Codex：当前 PATH 的 npm 原生程序和直接入口均优先于刷新 PATH，最后才查 Store', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const env = { PATH: path.join(dir, 'bin') };
  makeFile(env.PATH, 'codex.cmd');
  const npm = makeFile(env.PATH, 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  const direct = makeFile(env.PATH, 'codex.exe');
  const freshCli = makeFile(dir, 'new', 'codex.exe');
  const store = makeFile(dir, 'app', 'resources', 'codex.exe');
  const queries: string[] = [];
  const query = (args: string[]) => {
    queries.push(args[3] ?? 'Packages');
    if (args[3] === 'Path') return '    Path    REG_SZ    ' + path.dirname(freshCli);
    if (args[1] === packagesKey) return packagesKey + '\\OpenAI.Codex_1.0.0.0_x64__test';
    return '    PackageRootFolder    REG_SZ    ' + dir;
  };
  assert.equal(resolveRealExe('codex', env, query), npm);
  fs.unlinkSync(npm);
  assert.equal(resolveRealExe('codex', env, query), direct);
  assert.deepEqual(queries, []);
  const fresh = readFreshLookupEnv(env, query);
  assert.equal(resolveRealExe('codex', fresh), direct);
  fs.unlinkSync(direct);
  assert.equal(resolveRealExe('codex', env, query), freshCli);
  assert.equal(resolveRealExe('codex', fresh), freshCli);
  assert.deepEqual(queries, ['Path', 'Path', 'Path', 'Path']);
  fs.unlinkSync(freshCli);
  assert.deepEqual(detectHarnessExe('codex', fresh), { found: true, exe: store });
  assert.deepEqual(queries.slice(4), ['Packages', 'PackageRootFolder']);
  assert.equal(detectHarnessExe('codex', { ...fresh }).found, false);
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
