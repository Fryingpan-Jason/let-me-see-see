// 蓝图 #7 TODO：job-guard 端到端转义、退出码与 stdio 透传、强杀整棵子孙、父进程死亡连坐、--detach-launch。
// 依赖 scripts/build-job-guard.ps1 的产物：bin/job-guard.exe 与 .local/build/test-bin/print-argv.exe。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { JOB_GUARD_ERROR_EXIT_CODE, assertRealExe, spawnInJob } from '../../src/infra/job-object.js';
import { buildCleanChildEnv } from '../../src/shared/protocol-utils.js';
import { REPO_ROOT, makeTempDir } from '../helpers.js';

const JOB_GUARD = path.join(REPO_ROOT, 'bin', 'job-guard.exe');
const PRINT_ARGV = path.join(REPO_ROOT, '.local', 'build', 'test-bin', 'print-argv.exe');
const FIXTURES = path.join(REPO_ROOT, 'tests', 'fixtures');
const NODE = process.execPath;
const skip = process.platform !== 'win32';

test('前置：job-guard.exe 与 print-argv.exe 已编译', { skip }, () => {
  for (const exe of [JOB_GUARD, PRINT_ARGV]) {
    assert.ok(fs.existsSync(exe), `缺少 ${exe}，请先运行 pwsh -NoProfile -File scripts/build-job-guard.ps1`);
  }
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitUntil(cond: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function collect(child: ChildProcess): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (d: string) => (stdout += d));
  child.stderr?.setEncoding('utf8').on('data', (d: string) => (stderr += d));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function firstJsonLine<T>(child: ChildProcess): Promise<T> {
  return new Promise((resolve, reject) => {
    let buf = '';
    child.stdout!.setEncoding('utf8').on('data', (d: string) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)) as T);
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`进程提前退出，code=${code}`)));
  });
}

function guardEnv(): NodeJS.ProcessEnv {
  return buildCleanChildEnv(process.env);
}

test('端到端转义：Node → job-guard（C 侧 MSVC 转义）→ print-argv.exe 原样收到 argv', { skip }, async (t) => {
  const args = [
    '',
    'plain',
    'a b',
    'C:\\my dir\\',
    'a"b',
    'a\\"b',
    '\\\\server\\share\\',
    '{"mcpServers":{}}',
    'x & y | z % ^ ; <>',
    '中文 参数😀',
    '"',
    '\\',
    ' ',
    '--',
    '--parent-pid',
  ];
  const cwd = await makeTempDir(t);
  const g = spawnInJob({ exe: PRINT_ARGV, args, cwd, env: guardEnv(), jobGuardExe: JOB_GUARD });
  const r = await collect(g.child);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), args);
});

test('退出码透明透传（含 Claude 打断后的 exit 1）', { skip }, async (t) => {
  const cwd = await makeTempDir(t);
  for (const code of [0, 1, 42]) {
    const g = spawnInJob({ exe: NODE, args: ['-e', `process.exit(${code})`], cwd, env: guardEnv(), jobGuardExe: JOB_GUARD });
    assert.equal((await collect(g.child)).code, code);
  }
});

test('stdin / stdout / stderr 管道透传，stdin 关闭后目标收到 EOF；cwd 与 env 生效', { skip }, async (t) => {
  const cwd = await makeTempDir(t);
  const script = [
    "let s='';",
    "process.stdin.setEncoding('utf8').on('data',d=>s+=d).on('end',()=>{",
    "process.stdout.write(JSON.stringify({s,cwd:process.cwd(),child:process.env.AGENTHUB_CHILD}));",
    "process.stderr.write('err-ok');});",
  ].join('');
  const g = spawnInJob({ exe: NODE, args: ['-e', script], cwd, env: guardEnv(), jobGuardExe: JOB_GUARD });
  const done = collect(g.child);
  g.child.stdin!.end('第一行\n{"type":"user"}\n');
  const r = await done;
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { s: '第一行\n{"type":"user"}\n', cwd, child: '1' });
  assert.equal(r.stderr, 'err-ok');
});

test('TS 侧拒绝 .cmd / 相对路径 / 不存在的 exe', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const cmd = path.join(dir, 'evil.cmd');
  fs.writeFileSync(cmd, '@echo pwned');
  assert.throws(() => assertRealExe(cmd), /真实 \.exe/);
  assert.throws(() => assertRealExe('node.exe'), /绝对路径/);
  assert.throws(() => assertRealExe(path.join(dir, 'missing.exe')), /不存在/);
  assert.throws(() => spawnInJob({ exe: cmd, args: [], cwd: dir, env: guardEnv(), jobGuardExe: JOB_GUARD }), /真实 \.exe/);
});

test('C 侧同样拒绝 .cmd、相对路径、非法或已退出的父 PID（退出码 125）', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const cmd = path.join(dir, 'evil.cmd');
  fs.writeFileSync(cmd, '@echo pwned');
  const self = String(process.pid);
  const exited = spawnSync(NODE, ['-e', '0']).pid!;
  const cases: Array<[string[], RegExp]> = [
    [['--parent-pid', self, '--', cmd], /real \.exe/],
    [['--parent-pid', self, '--', 'node.exe'], /absolute path/],
    [['--parent-pid', 'abc', '--', NODE], /digits/],
    [['--parent-pid', String(exited), '--', NODE, '-e', '0'], /parent/],
    [['--detach-launch', '--', cmd], /real \.exe/],
    [['--bogus'], /usage/],
  ];
  for (const [args, pattern] of cases) {
    const r = spawnSync(JOB_GUARD, args, { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, JOB_GUARD_ERROR_EXIT_CODE, `参数 ${JSON.stringify(args)}：${r.stderr}`);
    assert.match(r.stderr, pattern);
  }
});

test('forceKillTree：目标与 detached 孙进程一起被销毁', { skip }, async (t) => {
  const cwd = await makeTempDir(t);
  const g = spawnInJob({ exe: NODE, args: [path.join(FIXTURES, 'tree-sleeper.mjs')], cwd, env: guardEnv(), jobGuardExe: JOB_GUARD });
  const info = await firstJsonLine<{ pid: number; grand: number }>(g.child);
  assert.ok(isAlive(info.pid) && isAlive(info.grand), '强杀前目标与孙进程都应存活');
  await g.forceKillTree();
  await waitUntil(() => !isAlive(info.pid) && !isAlive(info.grand), 5_000, '目标与孙进程退出');
  assert.equal(isAlive(g.guardPid!), false);
});

test('父进程（Daemon）死亡：job-guard、目标、孙进程全部连坐退出', { skip }, async () => {
  const parent = spawn(NODE, [path.join(FIXTURES, 'guard-parent.mjs'), JOB_GUARD, path.join(FIXTURES, 'tree-sleeper.mjs')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const info = await firstJsonLine<{ pid: number; grand: number; parentPid: number; guardPid: number }>(parent);
  const all = [info.guardPid, info.pid, info.grand];
  assert.ok(all.every(isAlive), '杀父进程前三者都应存活');
  parent.kill();
  await waitUntil(() => all.every((p) => !isAlive(p)), 5_000, 'job-guard、目标、孙进程退出');
});

test('--detach-launch：输出 CHILD_PID 后立即退出，Daemon 继续存活；记录能否脱离父 Job', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const pidFile = path.join(dir, 'daemon.pid');
  const r = spawnSync(JOB_GUARD, ['--detach-launch', '--', NODE, path.join(FIXTURES, 'detached-daemon.mjs'), pidFile], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(r.status, 0, r.stderr);
  const m = /CHILD_PID=(\d+)/.exec(r.stdout);
  assert.ok(m, `应输出 CHILD_PID：${r.stdout}`);
  const pid = Number(m[1]);
  const fallback = /DETACH_FALLBACK=1/.test(r.stdout);
  t.diagnostic(`breakaway ${fallback ? '被父 Job 拒绝（DETACH_FALLBACK=1）' : '成功'}`);
  try {
    await waitUntil(() => fs.existsSync(pidFile), 5_000, 'Daemon 写出 pid 文件');
    assert.equal(Number(fs.readFileSync(pidFile, 'utf8')), pid);
    assert.ok(isAlive(pid), 'job-guard 退出后 Daemon 应继续存活');
  } finally {
    if (isAlive(pid)) process.kill(pid);
  }
});

test('--new-console：目标有自己的控制台，启动它的 Node 进程退出后目标及其子进程仍存活（接手终端不被 Daemon 带走）', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const out = path.join(dir, 'pids.json');
  const script = path.join(dir, 'lifetime.mjs');
  // daemon：按生产方式经 job-guard 拉起后退出；attach：再起一个子进程（相当于原生 CLI）并记录两者 PID 与是否有控制台
  fs.writeFileSync(
    script,
    `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const [role, out] = process.argv.slice(2);
if (role === 'daemon') {
  const g = spawn(${JSON.stringify(JOB_GUARD)}, ['--new-console', '--hidden', '--', process.execPath, process.argv[1], 'attach', out], { stdio: 'ignore', windowsHide: true });
  g.on('exit', () => setTimeout(() => process.exit(0), 800));
} else if (role === 'attach') {
  const c = spawn(process.execPath, [process.argv[1], 'cli', out], { stdio: 'inherit' });
  fs.writeFileSync(out, JSON.stringify({ attach: process.pid, cli: c.pid, tty: Boolean(process.stdin.isTTY && process.stdout.isTTY) }));
  setTimeout(() => {}, 20000);
} else {
  setTimeout(() => {}, 20000);
}
`,
  );
  const daemon = spawn(NODE, [script, 'daemon', out], { stdio: 'ignore', windowsHide: true });
  await new Promise((r) => daemon.once('exit', r));
  await waitUntil(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').endsWith('}'), 10_000, 'attach 记录 PID');
  const p = JSON.parse(fs.readFileSync(out, 'utf8')) as { attach: number; cli: number; tty: boolean };
  t.after(() => {
    for (const pid of [p.cli, p.attach]) if (isAlive(pid)) process.kill(pid);
  });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(isAlive(p.attach), true, 'attach 存活');
  assert.equal(isAlive(p.cli), true, '原生 CLI 存活');
  assert.equal(p.tty, true, '有真实控制台可交互');
});
