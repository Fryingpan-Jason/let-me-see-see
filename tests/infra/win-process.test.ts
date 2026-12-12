import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildDshSandboxCleanupScript, clearDshSandboxMarks, DSH_SANDBOX_PENDING_FILE, ExeNotFoundError, markDshSandboxDir, sweepDshSandboxMarks, unmarkDshSandboxDir, launchAttachTerminal, openConsoleStdio, resolveRealExe, setLaunchAtLogin, unwrapScoopShim } from '../../src/infra/win-process.js';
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
  const dir = await makeTempDir(t);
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

test('job-guard.exe 内嵌清单：被资源管理器启动时不自动分配控制台（开机自启不闪黑框）', { skip: process.platform !== 'win32' }, () => {
  const exe = fs.readFileSync(path.join(REPO_ROOT, 'bin', 'job-guard.exe')).toString('latin1');
  assert.match(exe, /<consoleAllocationPolicy[^>]*>detached<\/consoleAllocationPolicy>/);
});

test('buildDshSandboxCleanupScript：路径里的单引号翻倍；只认 S-1-4-* 允许项和 Everyone 只拦删除子项的拒绝项', () => {
  const script = buildDshSandboxCleanupScript("D:\\it's here");
  assert.match(script, /\$p = 'D:\\it''s here'/);
  assert.match(script, /-like 'S-1-4-\*' -and \$_\.AccessControlType -eq 'Allow'/);
  assert.match(script, /'S-1-1-0' -and \$_\.AccessControlType -eq 'Deny' -and \[int\]\$_\.FileSystemRights -eq 64/);
  assert.match(script, /if \(\$sandbox\.Count -eq 0\) \{ 'none'; exit 0 \}/);
});

function runPs(script: string): string {
  const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH'));
  return execFileSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', env });
}

test('clearDshSandboxMarks：撕掉仿造的 DSH 沙箱三样标记，别的拒绝项不动；再跑一次报 none', { skip }, async (t) => {
  const dir = path.join(await makeTempDir(t, 'dsh-acl-'), "it's ws");
  fs.mkdirSync(dir);
  const lit = `'${dir.replace(/'/g, "''")}'`;
  runPs([
    `$p = ${lit}`,
    '$acl = Get-Acl -LiteralPath $p',
    "$mk = { param($sid, $rights, $inh, $type) New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier $sid), $rights, $inh, 'None', $type) }",
    "$acl.AddAccessRule((& $mk 'S-1-4-111-222' 'Write, Delete, DeleteSubdirectoriesAndFiles' 'ContainerInherit, ObjectInherit' 'Allow'))",
    "$acl.AddAccessRule((& $mk 'S-1-1-0' 'DeleteSubdirectoriesAndFiles' 'ContainerInherit' 'Deny'))",
    "$acl.AddAccessRule((& $mk 'S-1-5-32-546' 'Write' 'ContainerInherit, ObjectInherit' 'Deny'))",
    'Set-Acl -LiteralPath $p -AclObject $acl',
    "& icacls.exe $p /setintegritylevel '(OI)(CI)low' | Out-Null",
  ].join('\n'));
  const before = execFileSync('icacls.exe', [dir], { encoding: 'utf8' });
  assert.match(before, /S-1-4-111-222/);
  assert.match(before, /Low Mandatory Level/);

  assert.equal(await clearDshSandboxMarks(dir), 'cleared');
  const after = execFileSync('icacls.exe', [dir], { encoding: 'utf8' });
  assert.doesNotMatch(after, /S-1-4-/);
  assert.doesNotMatch(after, /Mandatory Label/, '标签整个删掉，不留显式 Medium（否则目录里的 exe 会被钉在 Medium）');
  assert.doesNotMatch(after, /Everyone:\(CI\)\(DENY\)\(DC\)/);
  assert.match(after, /Guests:\(OI\)\(CI\)\(DENY\)/, '用户自己的拒绝项（Guests 禁写）保留');
  assert.equal(await clearDshSandboxMarks(dir), 'none');
});

test('DSH 沙箱待清单：同一目录不重复登记（不分大小写、斜杠与结尾斜杠），注销后清单为空就删文件', { skip }, async (t) => {
  const dataDir = await makeTempDir(t);
  const file = path.join(dataDir, DSH_SANDBOX_PENDING_FILE);
  markDshSandboxDir('D:\\Work\\Proj', dataDir);
  markDshSandboxDir('d:/work/proj/', dataDir);
  markDshSandboxDir('D:\\Other', dataDir);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), ['D:\\Work\\Proj', 'D:\\Other']);
  unmarkDshSandboxDir('d:\\work\\proj', dataDir);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), ['D:\\Other']);
  unmarkDshSandboxDir('D:\\Other', dataDir);
  assert.equal(fs.existsSync(file), false);
});

test('sweepDshSandboxMarks：撕干净或目录已不在的注销，失败的留到下次', { skip }, async (t) => {
  const dataDir = await makeTempDir(t);
  const ok = await makeTempDir(t);
  const clean = await makeTempDir(t);
  const bad = await makeTempDir(t);
  const gone = path.join(dataDir, 'gone');
  for (const d of [ok, clean, bad, gone]) markDshSandboxDir(d, dataDir);
  const seen: string[] = [];
  const results = await sweepDshSandboxMarks(dataDir, async (dir) => {
    seen.push(dir);
    if (dir === path.win32.resolve(bad)) throw new Error('boom');
    return dir === path.win32.resolve(ok) ? 'cleared' : 'none';
  });
  assert.deepEqual(results.map((r) => r.outcome), ['cleared', 'none', 'failed', 'missing']);
  assert.equal(seen.length, 3, '不存在的目录不去清');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, DSH_SANDBOX_PENDING_FILE), 'utf8')), [path.win32.resolve(bad)]);
  assert.deepEqual(await sweepDshSandboxMarks(path.join(dataDir, 'empty')), [], '没有待清单就什么都不做');
});
