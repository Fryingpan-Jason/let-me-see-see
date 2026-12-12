// 系统托盘：拉起参数（绝不含主令牌）、真实 exe 的参数校验与父进程监视（--no-icon，屏幕上什么都不出现）、
// 退出确认守卫（源码检查）。依赖 scripts/build-job-guard.ps1 的产物 bin/lmss-tray.exe。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { launchTrayIcon, resolveInstallLayout } from '../../src/infra/win-process.js';
import { REPO_ROOT, makeTempDir } from '../helpers.js';

const TRAY = path.join(REPO_ROOT, 'bin', 'lmss-tray.exe');
const CLI = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');
const skip = process.platform !== 'win32';

test('launchTrayIcon：detached 拉起，命令行只有 PID / 端口 / 安装路径；exe 缺失返回 false；启动错误交给回调', { skip }, async (t) => {
  const dir = await makeTempDir(t);
  const exe = path.join(dir, 'lmss-tray.exe');
  const calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
  let onError: ((e: Error) => void) | undefined;
  const fakeSpawn = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
    calls.push({ cmd, args, opts });
    return { on: (_: string, fn: (e: Error) => void) => void (onError = fn), unref: () => undefined };
  }) as unknown as typeof spawn;
  const errors: string[] = [];
  const opts = { trayExe: exe, parentPid: 42, port: 43900, nodeExe: 'C:\\node\\node.exe', cliEntryJs: 'D:\\let-me-see-see\\dist\\cli\\index.js' };

  assert.equal(launchTrayIcon(opts, (e) => errors.push(e.message), fakeSpawn), false);
  assert.equal(calls.length, 0);

  fs.writeFileSync(exe, '');
  assert.equal(launchTrayIcon(opts, (e) => errors.push(e.message), fakeSpawn), true);
  assert.deepEqual(calls[0], {
    cmd: exe,
    args: ['--parent-pid', '42', '--port', '43900', '--node', 'C:\\node\\node.exe', '--cli', 'D:\\let-me-see-see\\dist\\cli\\index.js'],
    opts: { detached: true, stdio: 'ignore' },
  });
  onError!(new Error('EACCES'));
  assert.deepEqual(errors, ['EACCES']);
  assert.equal(resolveInstallLayout(CLI).trayExe, TRAY);

  // 传了真实存在的 dataDir 时追加 --data-dir；不存在的目录自动忽略不破坏启动
  assert.equal(launchTrayIcon({ ...opts, dataDir: dir }, (e) => errors.push(e.message), fakeSpawn), true);
  assert.deepEqual(calls[1]!.args, [
    '--parent-pid',
    '42',
    '--port',
    '43900',
    '--node',
    'C:\\node\\node.exe',
    '--cli',
    'D:\\let-me-see-see\\dist\\cli\\index.js',
    '--data-dir',
    dir,
  ]);
  assert.equal(launchTrayIcon({ ...opts, dataDir: path.join(dir, 'missing-dir') }, (e) => errors.push(e.message), fakeSpawn), true);
  assert.equal(calls[2]!.args.includes('--data-dir'), false);
});

const trayArgs = (parentPid: number | string, extra: string[] = []): string[] => [
  '--parent-pid',
  String(parentPid),
  '--port',
  '43900',
  '--node',
  process.execPath,
  '--cli',
  CLI,
  '--no-icon',
  ...extra,
];

const exited = (child: ChildProcess): Promise<number | null> => new Promise((r) => child.once('exit', (code) => r(code)));

test('lmss-tray.exe：参数不合法或父进程不存在时以 2 退出', { skip }, () => {
  assert.ok(fs.existsSync(TRAY), `缺少 ${TRAY}，请先运行 pwsh -NoProfile -File scripts/build-job-guard.ps1 -Only tray`);
  const run = (args: string[]) => spawnSync(TRAY, args, { timeout: 10_000, windowsHide: true }).status;
  assert.equal(run([]), 2);
  assert.equal(run(trayArgs('abc')), 2);
  assert.equal(run(trayArgs(process.pid, ['--token', 'x'])), 2, '没有接收令牌的参数');
  assert.equal(run(trayArgs(process.pid).map((a) => (a === '43900' ? '70000' : a))), 2);
  assert.equal(run(trayArgs(process.pid).map((a) => (a === CLI ? 'relative.js' : a))), 2);
  assert.equal(run(trayArgs(4294967294)), 2, '父进程不存在');
});

test('lmss-tray.exe：父进程活着就常驻，父进程一退出立刻跟着退出（不留幽灵图标）', { skip }, async (t) => {
  const parent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => void parent.kill());
  await new Promise((r) => setTimeout(r, 200));
  const tray = spawn(TRAY, trayArgs(parent.pid!), { stdio: 'ignore' });
  t.after(() => void tray.kill());
  const done = exited(tray);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(tray.exitCode, null, '父进程在时常驻');
  parent.kill();
  const timeout = new Promise<string>((r) => setTimeout(() => r('超时'), 5000).unref());
  assert.equal(await Promise.race([done, timeout]), 0);
});

test('退出守卫：只有确认框点了“确定”才执行 stop；默认焦点在“取消”；菜单三项；文案写清影响', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'native', 'lmss-tray.c'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /MB_OKCANCEL \| MB_ICONWARNING \| MB_DEFBUTTON2/);
  assert.match(src, /if \(answer != IDOK\) \{\n\s+g_dialogOpen = 0;\n\s+return;\n\s+\}/);
  assert.equal(src.match(/run_lmss_stop\(\)/g)!.length, 1, 'stop 只有确认之后这一个调用点');
  assert.ok(src.indexOf('if (answer != IDOK)') < src.indexOf('run_lmss_stop()'));
  assert.deepEqual([...src.matchAll(/AppendMenuW\(menu, MF_STRING, \w+, L"([^"]+)"\)/g)].map((m) => m[1]), [
    '打开「让我看看」',
    '接入与子代理…',
    '退出「让我看看」',
  ]);
  const text = /CONFIRM_TEXT\[\] =([\s\S]*?);\n/.exec(src)![1]!.replace(/"\s*\n\s*L"/g, '');
  for (const s of ['优雅关闭', '会中断', '续聊', '启动失败', '点开亲自聊的原生 CLI 终端窗口完全独立', '不会关闭', '无法收到新的子代理回报']) {
    assert.ok(text.includes(s), `确认框应写明：${s}`);
  }
  assert.doesNotMatch(src, /masterToken|Authorization|Bearer/, '托盘不碰主令牌');
});
