// 原生启动器（lmss.exe）与进程快照枚举（job-guard.exe --list-processes）端到端测试。
// 依赖 scripts/build-job-guard.ps1 的产物：lmss.exe 与 bin/job-guard.exe。
// 全程使用 --dry-run、LMSS_CHILD / AGENTHUB_CHILD 守卫或 LMSS_LAUNCHER_TEST=1 无弹窗钩子，绝不弹真 GUI 提示框或浏览器窗口。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { REPO_ROOT, makeTempDir } from '../helpers.js';

const LAUNCHER = path.join(REPO_ROOT, 'lmss.exe');
const JOB_GUARD = path.join(REPO_ROOT, 'bin', 'job-guard.exe');
const skip = process.platform !== 'win32';

function makeChildEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const overrideUpper = new Set(Object.keys(overrides).map((k) => k.toUpperCase()));
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (upper === 'LMSS_CHILD' || upper === 'AGENTHUB_CHILD' || upper === 'LMSS_NODE' || upper === 'LMSS_LAUNCHER_TEST') {
      continue;
    }
    if (overrideUpper.has(upper)) continue;
    if (v !== undefined) env[k] = v;
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) env[k] = v;
  }
  return env;
}

function makeIsolatedEnv(emptyDir: string, overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return makeChildEnv({
    PATH: emptyDir,
    NVM_SYMLINK: emptyDir,
    VOLTA_HOME: emptyDir,
    SCOOP: emptyDir,
    USERPROFILE: emptyDir,
    ProgramFiles: emptyDir,
    ...overrides,
  });
}

function runExe(exePath: string, args: string[], env: NodeJS.ProcessEnv): SpawnSyncReturns<string> {
  const res = spawnSync(exePath, args, {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  assert.equal(res.error, undefined, `执行 ${exePath} ${args.join(' ')} 出错：${res.error?.message}`);
  return res;
}

function parseKeyValueLines(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const eq = rawLine.indexOf('=');
    if (eq <= 0) continue;
    out[rawLine.slice(0, eq)] = rawLine.slice(eq + 1);
  }
  return out;
}

function sameWinPath(actual: string, expected: string): boolean {
  if (!actual || !expected) return false;
  return path.win32.resolve(actual).toLowerCase() === path.win32.resolve(expected).toLowerCase();
}

async function prepareIsolatedLauncher(
  t: TestContext,
  opts: { withCliEntry?: boolean; nestedInBin?: boolean } = {},
): Promise<{ dir: string; exe: string; emptyDir: string }> {
  const dir = await makeTempDir(t);
  const emptyDir = path.join(dir, 'empty-env');
  await fsp.mkdir(emptyDir, { recursive: true });

  const exe = opts.nestedInBin ? path.join(dir, 'bin', 'lmss.exe') : path.join(dir, 'lmss.exe');
  await fsp.mkdir(path.dirname(exe), { recursive: true });
  await fsp.copyFile(LAUNCHER, exe);

  if (opts.withCliEntry !== false) {
    const cliJs = path.join(dir, 'dist', 'cli', 'index.js');
    await fsp.mkdir(path.dirname(cliJs), { recursive: true });
    await fsp.writeFile(cliJs, '');
  }

  return { dir, exe, emptyDir };
}

test('Node 最低版本常量一致性守卫：package.json engines.node 与 native/lmss.c MIN_NODE_* 严格一致（22.15）', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    engines?: { node?: string };
  };
  const enginesMatch = /^>=(\d+)\.(\d+)\.\d+$/.exec(pkg.engines?.node ?? '');
  assert.ok(enginesMatch, `package.json engines.node 格式异常：${pkg.engines?.node}`);
  const pkgMajor = Number(enginesMatch[1]);
  const pkgMinor = Number(enginesMatch[2]);

  const cSource = fs.readFileSync(path.join(REPO_ROOT, 'native', 'lmss.c'), 'utf8');
  const majorMatch = /^#define\s+MIN_NODE_MAJOR\s+(\d+)\b/m.exec(cSource);
  const minorMatch = /^#define\s+MIN_NODE_MINOR\s+(\d+)\b/m.exec(cSource);
  assert.ok(majorMatch, 'native/lmss.c 缺少 #define MIN_NODE_MAJOR');
  assert.ok(minorMatch, 'native/lmss.c 缺少 #define MIN_NODE_MINOR');
  const cMajor = Number(majorMatch[1]);
  const cMinor = Number(minorMatch[1]);

  assert.equal(pkgMajor, 22);
  assert.equal(pkgMinor, 15);
  assert.equal(cMajor, 22);
  assert.equal(cMinor, 15);
  assert.equal(cMajor, pkgMajor);
  assert.equal(cMinor, pkgMinor);
});

test('lmss.exe：LMSS_CHILD=1 与 AGENTHUB_CHILD=1 防子代理递归守卫立即静默退出 2', { skip }, () => {
  assert.ok(fs.existsSync(LAUNCHER), `缺少 ${LAUNCHER}，请先运行 pwsh -NoProfile -File scripts/build-job-guard.ps1 -Only launcher`);
  for (const key of ['LMSS_CHILD', 'AGENTHUB_CHILD'] as const) {
    for (const args of [[], ['--dry-run']] as const) {
      const r = runExe(LAUNCHER, [...args], makeChildEnv({ [key]: '1' }));
      assert.equal(r.status, 2, `${key}=1 ${args.join(' ')} 应以 2 退出`);
      assert.equal(r.stdout, '', `${key}=1 不应产生任何输出`);
      assert.equal(r.stderr, '');
    }
  }
});

test('lmss.exe --dry-run：定位仓库根与合格 Node（默认环境、LMSS_NODE、lmss.ini、Scoop .shim 与双层布局）', { skip }, async (t) => {
  assert.ok(fs.existsSync(LAUNCHER), `缺少 ${LAUNCHER}，请先运行 pwsh -NoProfile -File scripts/build-job-guard.ps1 -Only launcher`);

  // 1. 默认环境（仅剥离防递归变量）
  const def = runExe(LAUNCHER, ['--dry-run'], makeChildEnv());
  assert.equal(def.status, 0, def.stdout || def.stderr);
  const defKv = parseKeyValueLines(def.stdout);
  assert.ok(sameWinPath(defKv.ROOT ?? '', REPO_ROOT), `ROOT=${defKv.ROOT} 应等于 ${REPO_ROOT}`);
  assert.ok(defKv.NODE && /\.exe$/i.test(defKv.NODE) && fs.existsSync(defKv.NODE), `NODE 应为存在的 .exe：${defKv.NODE}`);
  assert.ok(!fs.existsSync(defKv.NODE.replace(/\.exe$/i, '.shim')), `NODE 不应停留在 Scoop shim：${defKv.NODE}`);
  const verMatch = /^(\d+)\.(\d+)\.(\d+)$/.exec(defKv.NODE_VERSION ?? '');
  assert.ok(verMatch, `NODE_VERSION 格式异常：${defKv.NODE_VERSION}`);
  const major = Number(verMatch[1]);
  const minor = Number(verMatch[2]);
  assert.ok(major > 22 || (major === 22 && minor >= 15), `NODE_VERSION 应 >= 22.15：${defKv.NODE_VERSION}`);
  assert.ok(defKv.WINDOW === '0' || defKv.WINDOW === '1', `WINDOW 应为 0 或 1：${defKv.WINDOW}`);

  // 2. 注入 LMSS_NODE
  const byEnv = runExe(LAUNCHER, ['--dry-run'], makeChildEnv({ LMSS_NODE: process.execPath }));
  assert.equal(byEnv.status, 0, byEnv.stdout || byEnv.stderr);
  const envKv = parseKeyValueLines(byEnv.stdout);
  assert.ok(sameWinPath(envKv.ROOT ?? '', REPO_ROOT));
  assert.ok(sameWinPath(envKv.NODE ?? '', process.execPath));
  assert.equal(envKv.NODE_VERSION, process.versions.node);
  assert.ok(envKv.WINDOW === '0' || envKv.WINDOW === '1');

  // 3. 隔离目录：UTF-16LE BOM 的 lmss.ini 旁路配置
  const isoIni = await prepareIsolatedLauncher(t);
  await fsp.writeFile(path.join(isoIni.dir, 'lmss.ini'), `\uFEFF[lmss]\r\nnode=${process.execPath}\r\n`, { encoding: 'utf16le' });
  const byIni = runExe(isoIni.exe, ['--dry-run'], makeIsolatedEnv(isoIni.emptyDir));
  assert.equal(byIni.status, 0, byIni.stdout || byIni.stderr);
  const iniKv = parseKeyValueLines(byIni.stdout);
  assert.ok(sameWinPath(iniKv.ROOT ?? '', isoIni.dir));
  assert.ok(sameWinPath(iniKv.NODE ?? '', process.execPath));
  assert.equal(iniKv.NODE_VERSION, process.versions.node);

  // 4. 隔离目录：PATH 上的 Scoop node.shim 解包（node.exe 为空文件，唯有成功解包 .shim 才能读到版本）
  const isoShim = await prepareIsolatedLauncher(t);
  const shimsDir = path.join(isoShim.dir, 'shims');
  await fsp.mkdir(shimsDir, { recursive: true });
  await fsp.writeFile(path.join(shimsDir, 'node.exe'), '');
  await fsp.writeFile(path.join(shimsDir, 'node.shim'), `path = "${process.execPath}"\r\n`, 'utf8');
  const byShim = runExe(isoShim.exe, ['--dry-run'], makeIsolatedEnv(isoShim.emptyDir, { PATH: shimsDir }));
  assert.equal(byShim.status, 0, byShim.stdout || byShim.stderr);
  const shimKv = parseKeyValueLines(byShim.stdout);
  assert.ok(sameWinPath(shimKv.NODE ?? '', process.execPath), `Scoop shim 应解包到真身：${shimKv.NODE}`);
  assert.equal(shimKv.NODE_VERSION, process.versions.node);

  // 5. 双层布局自适应：<exeDir>\..\dist\cli\index.js
  const nested = await prepareIsolatedLauncher(t, { nestedInBin: true });
  const byNested = runExe(nested.exe, ['--dry-run'], makeIsolatedEnv(nested.emptyDir, { LMSS_NODE: process.execPath }));
  assert.equal(byNested.status, 0, byNested.stdout || byNested.stderr);
  const nestedKv = parseKeyValueLines(byNested.stdout);
  assert.ok(sameWinPath(nestedKv.ROOT ?? '', nested.dir));
});

test('lmss.exe：LMSS_LAUNCHER_TEST=1 无弹窗测试钩子覆盖缺入口、缺 Node、低版本 Node、--background 静默与未知参数', { skip }, async (t) => {
  assert.ok(fs.existsSync(LAUNCHER), `缺少 ${LAUNCHER}，请先运行 pwsh -NoProfile -File scripts/build-job-guard.ps1 -Only launcher`);

  // 未知命令行参数直接以 2 退出
  const bad = runExe(LAUNCHER, ['--bad-flag'], makeChildEnv({ LMSS_LAUNCHER_TEST: '1' }));
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.equal(bad.stderr, '');

  // 1. 先检查 dist\cli\index.js：缺失时退出码 1 并输出 DIALOG= 中文提示
  const noCli = await prepareIsolatedLauncher(t, { withCliEntry: false });
  const noCliRes = runExe(noCli.exe, [], makeIsolatedEnv(noCli.emptyDir, { LMSS_LAUNCHER_TEST: '1' }));
  assert.equal(noCliRes.status, 1, `stdout=${noCliRes.stdout}`);
  assert.match(noCliRes.stdout, /^DIALOG=让我看看: .*dist\\cli\\index\.js/m);

  // 2. 存在 dist\cli\index.js 但找不到 Node：前台退出码 3 且输出 DIALOG= 中文提示；--background 静默退出 3 且无 DIALOG=
  const iso = await prepareIsolatedLauncher(t, { withCliEntry: true });
  const missingNode = path.join(iso.emptyDir, 'missing-node.exe');
  const missingEnv = makeIsolatedEnv(iso.emptyDir, { LMSS_LAUNCHER_TEST: '1', LMSS_NODE: missingNode });

  const noNodeFg = runExe(iso.exe, [], missingEnv);
  assert.equal(noNodeFg.status, 3, `stdout=${noNodeFg.stdout}`);
  assert.match(noNodeFg.stdout, /^DIALOG=让我看看: .*未检测到 Node\.js.*22\.15/m);

  const noNodeBg = runExe(iso.exe, ['--background'], missingEnv);
  assert.equal(noNodeBg.status, 3, `stdout=${noNodeBg.stdout}`);
  assert.equal(noNodeBg.stdout, '');

  // 3. 低版本候选程序（如系统 cmd.exe 版本 10.0.x < 22.15）：前台退出码 3 且提示版本过低；--background 静默退出 3
  const lowVerExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
  assert.ok(fs.existsSync(lowVerExe), `缺少 ${lowVerExe}`);
  const lowEnv = makeIsolatedEnv(iso.emptyDir, { LMSS_LAUNCHER_TEST: '1', LMSS_NODE: lowVerExe });

  const lowFg = runExe(iso.exe, [], lowEnv);
  assert.equal(lowFg.status, 3, `stdout=${lowFg.stdout}`);
  assert.match(lowFg.stdout, /^DIALOG=让我看看: .*需要 Node\.js 22\.15 或更高版本.*v\d+\.\d+\.\d+/m);

  const lowBg = runExe(iso.exe, ['--background'], lowEnv);
  assert.equal(lowBg.status, 3, `stdout=${lowBg.stdout}`);
  assert.equal(lowBg.stdout, '');
});

test('job-guard.exe --list-processes：枚举系统进程输出 <pid>\\t<ppid>\\t<exe>，包含当前 process.pid', { skip }, () => {
  assert.ok(fs.existsSync(JOB_GUARD), `缺少 ${JOB_GUARD}，请先运行 pwsh -NoProfile -File scripts/build-job-guard.ps1 -Only guard`);
  const r = runExe(JOB_GUARD, ['--list-processes'], makeChildEnv());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');

  const lines = r.stdout.trimEnd().split(/\r?\n/).filter((line) => line.length > 0);
  assert.ok(lines.length > 5, `进程快照行数过少：${lines.length}`);

  let selfRow: { pid: number; ppid: number; exe: string } | undefined;
  for (const line of lines) {
    const parts = line.split('\t');
    assert.equal(parts.length, 3, `行格式应为 <pid>\\t<ppid>\\t<exe>：${JSON.stringify(line)}`);
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const exe = parts[2] ?? '';
    assert.ok(Number.isInteger(pid) && pid >= 0, `非法 pid：${parts[0]}`);
    assert.ok(Number.isInteger(ppid) && ppid >= 0, `非法 ppid：${parts[1]}`);
    assert.ok(exe.length > 0, `空 exe 名：${JSON.stringify(line)}`);
    if (pid === process.pid) {
      selfRow = { pid, ppid, exe };
    }
  }

  assert.ok(selfRow, `进程列表中未找到当前 process.pid=${process.pid}`);
  assert.equal(selfRow.ppid, process.ppid);
  assert.equal(selfRow.exe.toLowerCase(), path.win32.basename(process.execPath).toLowerCase());
});
