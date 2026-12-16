// 单文件安装器、安全卸载器、LZMS 打包工具与发布打包脚本的 100% 隔离端到端测试。
// 所有原生安装/卸载调用均强制注入 LMSS_INSTALLER_TEST=1 与隔离的 LMSS_DATA_DIR / 桌面 / 开始菜单目录，
// 绝不触碰宿主机注册表、真实桌面、开始菜单或宿主机正在运行的 Daemon。

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT, makeDataDir, makeTempDir } from '../helpers.js';

const skip = process.platform !== 'win32';
const INSTALLER_BUILD_DIR = path.join(REPO_ROOT, '.local', 'build', 'installer');
const PACK_LZMS_EXE = path.join(INSTALLER_BUILD_DIR, 'pack-lzms.exe');
const UNINSTALL_EXE = path.join(INSTALLER_BUILD_DIR, 'uninstall.exe');
const SMOKE_SETUP_EXE = path.join(INSTALLER_BUILD_DIR, 'lmss-setup-smoke.exe');
const PACK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'pack-installer.ps1');
const SHORTCUT_NAME = '让我看看 (lmss).lnk';

function makeCleanEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const overrideUpper = new Set(Object.keys(overrides).map((k) => k.toUpperCase()));
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (
      upper === 'LMSS_CHILD' ||
      upper === 'AGENTHUB_CHILD' ||
      upper === 'LMSS_NODE' ||
      upper === 'LMSS_DATA_DIR' ||
      upper === 'LMSS_INSTALLER_TEST' ||
      upper === 'LMSS_TEST_DESKTOP_DIR' ||
      upper === 'LMSS_TEST_STARTMENU_DIR' ||
      upper === 'LMSS_TEST_RUN_STOP'
    ) {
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

async function prepareInstallerIsolation(t: TestContext): Promise<{
  dataDir: string;
  desktopDir: string;
  startMenuDir: string;
  env: NodeJS.ProcessEnv;
}> {
  const dataDir = await makeDataDir(t);
  const shortcutRoot = await makeTempDir(t, 'installer-iso-');
  const desktopDir = path.join(shortcutRoot, 'desktop');
  const startMenuDir = path.join(shortcutRoot, 'startmenu');
  await fsp.mkdir(desktopDir, { recursive: true });
  await fsp.mkdir(startMenuDir, { recursive: true });

  const env = makeCleanEnv({
    LMSS_INSTALLER_TEST: '1',
    LMSS_DATA_DIR: dataDir,
    LMSS_TEST_DESKTOP_DIR: desktopDir,
    LMSS_TEST_STARTMENU_DIR: startMenuDir,
  });
  return { dataDir, desktopDir, startMenuDir, env };
}

function runCmd(
  command: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number },
): SpawnSyncReturns<string> {
  const res = spawnSync(command, args, {
    env: opts.env,
    cwd: opts.cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: opts.timeoutMs ?? 60_000,
  });
  assert.equal(
    res.error,
    undefined,
    `执行 ${command} ${args.join(' ')} 出错：${res.error?.message}`,
  );
  return res;
}

function parseKeyValueLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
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

async function makeExternalTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fsp.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
}

test('烟雾安装 / COM 快捷方式 / 安全卸载保护用户文件 / 缺清单拒删闭环', { skip }, async (t) => {
  assert.ok(fs.existsSync(PACK_LZMS_EXE), `缺少 ${PACK_LZMS_EXE}，请先运行 npm run build:native`);
  assert.ok(fs.existsSync(UNINSTALL_EXE), `缺少 ${UNINSTALL_EXE}，请先运行 npm run build:native`);
  assert.ok(fs.existsSync(SMOKE_SETUP_EXE), `缺少 ${SMOKE_SETUP_EXE}，请先运行 npm run build:native`);

  const iso = await prepareInstallerIsolation(t);
  const workDir = await makeTempDir(t, 'installer-smoke-');

  // 1) 构造含多层目录、中文文件名与 uninstall.exe 的自定义 stage，验证 pack-lzms.exe 稳定打包
  const customStage = path.join(workDir, 'custom-stage');
  await fsp.mkdir(path.join(customStage, 'nested', 'deep'), { recursive: true });
  await fsp.mkdir(path.join(customStage, '中文目录'), { recursive: true });
  await fsp.writeFile(path.join(customStage, 'nested', 'deep', 'data.txt'), 'nested-ok\n', 'utf8');
  await fsp.writeFile(path.join(customStage, '中文目录', '说明文档.txt'), '你好，让我看看\n', 'utf8');
  await fsp.copyFile(UNINSTALL_EXE, path.join(customStage, 'uninstall.exe'));

  const customLzms = path.join(workDir, 'custom.lzms');
  const packRes = runCmd(PACK_LZMS_EXE, [customStage, customLzms], { env: iso.env });
  assert.equal(packRes.status, 0, `pack-lzms.exe 失败：stdout=${packRes.stdout} stderr=${packRes.stderr}`);
  assert.match(packRes.stdout, /\bfiles=3\b/, `pack-lzms.exe 文件数不符：${packRes.stdout}`);
  assert.ok(fs.existsSync(customLzms) && fs.statSync(customLzms).size > 0, 'custom.lzms 应非空');

  // 2) 运行 lmss-setup-smoke.exe --silent --dir <installDir> --no-launch
  const installDir = path.join(workDir, 'install-target');
  const setupRes = runCmd(
    SMOKE_SETUP_EXE,
    ['--silent', '--dir', installDir, '--no-launch'],
    { env: iso.env },
  );
  assert.equal(setupRes.status, 0, `lmss-setup-smoke.exe 失败：stderr=${setupRes.stderr}`);

  const smokeFile = path.join(installDir, 'smoke.txt');
  const manifestFile = path.join(installDir, '.lmss-installed-files.txt');
  const receiptFile = path.join(installDir, '.lmss-test-receipt.txt');
  assert.equal(await fsp.readFile(smokeFile, 'utf8'), 'lmss-installer-smoke\n');
  assert.ok(fs.existsSync(manifestFile), '应生成 .lmss-installed-files.txt');
  assert.ok(fs.existsSync(receiptFile), '测试隔离模式应生成 .lmss-test-receipt.txt');

  const manifestLines = (await fsp.readFile(manifestFile, 'utf8'))
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
  assert.ok(manifestLines.includes('smoke.txt'), `安装清单应包含 smoke.txt：${manifestLines.join(', ')}`);

  const desktopLnk = path.join(iso.desktopDir, SHORTCUT_NAME);
  const startMenuLnk = path.join(iso.startMenuDir, SHORTCUT_NAME);
  assert.ok(fs.existsSync(desktopLnk) && fs.statSync(desktopLnk).size > 0, `桌面快捷方式缺失或为空：${desktopLnk}`);
  assert.ok(
    fs.existsSync(startMenuLnk) && fs.statSync(startMenuLnk).size > 0,
    `开始菜单快捷方式缺失或为空：${startMenuLnk}`,
  );

  const receipt = parseKeyValueLines(await fsp.readFile(receiptFile, 'utf8'));
  assert.equal(receipt.UNINSTALL_REG_WRITTEN, '1');
  assert.ok(sameWinPath(receipt.INSTALL_DIR ?? '', installDir), `回执 INSTALL_DIR 不符：${receipt.INSTALL_DIR}`);
  assert.ok(sameWinPath(receipt.DESKTOP_LNK ?? '', desktopLnk), `回执 DESKTOP_LNK 不符：${receipt.DESKTOP_LNK}`);
  assert.ok(sameWinPath(receipt.STARTMENU_LNK ?? '', startMenuLnk), `回执 STARTMENU_LNK 不符：${receipt.STARTMENU_LNK}`);
  assert.equal(receipt.LAUNCHED, '0');

  // 2b) 覆盖升级：旧清单登记、新版已没有的文件与空目录要清掉；没登记的用户文件、目录外路径绝不动
  const staleFile = path.join(installDir, 'old-mod', 'deep', 'gone.js');
  const mixedStale = path.join(installDir, 'mixed', 'gone.js');
  const mixedUser = path.join(installDir, 'mixed', 'user.txt');
  const outside = path.join(workDir, 'outside.txt');
  await fsp.mkdir(path.dirname(staleFile), { recursive: true });
  await fsp.mkdir(path.dirname(mixedStale), { recursive: true });
  for (const f of [staleFile, mixedStale, mixedUser, outside]) await fsp.writeFile(f, 'x', 'utf8');
  await fsp.appendFile(manifestFile, 'old-mod\\deep\\gone.js\nmixed\\gone.js\n..\\outside.txt\n', 'utf8');
  const upgradeRes = runCmd(SMOKE_SETUP_EXE, ['--silent', '--dir', installDir, '--no-launch'], { env: iso.env });
  assert.equal(upgradeRes.status, 0, `覆盖升级失败：${upgradeRes.stderr}`);
  assert.equal(fs.existsSync(path.join(installDir, 'old-mod')), false, '旧版遗留文件与空目录应清掉');
  assert.equal(fs.existsSync(mixedStale), false);
  assert.ok(fs.existsSync(mixedUser) && fs.existsSync(outside), '未登记的用户文件与安装目录外的文件绝不能删');
  assert.equal(await fsp.readFile(smokeFile, 'utf8'), 'lmss-installer-smoke\n');
  assert.deepEqual((await fsp.readFile(manifestFile, 'utf8')).split('\n').filter(Boolean), manifestLines);
  await fsp.rm(path.join(installDir, 'mixed'), { recursive: true });

  // 3) 放入模拟用户私人文件与中文已登记文件，再执行 uninstall.exe --silent --no-self-delete
  await fsp.mkdir(path.join(installDir, '已安装子目录', '深层'), { recursive: true });
  const managedZhFile = path.join(installDir, '已安装子目录', '深层', '受管中文.txt');
  await fsp.writeFile(managedZhFile, 'managed-zh\n', 'utf8');
  await fsp.appendFile(manifestFile, '已安装子目录\\深层\\受管中文.txt\n', 'utf8');

  const userNote = path.join(installDir, 'my-notes.txt');
  const userKeepFile = path.join(installDir, 'user-keep', 'keep.txt');
  await fsp.writeFile(userNote, 'user-private-notes\n', 'utf8');
  await fsp.mkdir(path.dirname(userKeepFile), { recursive: true });
  await fsp.writeFile(userKeepFile, 'keep-forever\n', 'utf8');

  const installedUninstall = path.join(installDir, 'uninstall.exe');
  await fsp.copyFile(UNINSTALL_EXE, installedUninstall);

  const uninstRes = runCmd(installedUninstall, ['--silent', '--no-self-delete'], {
    env: iso.env,
    cwd: workDir,
  });
  assert.equal(uninstRes.status, 0, `uninstall.exe 失败：stderr=${uninstRes.stderr}`);

  // 安装清单内文件、空受管子目录、元数据与两个 .lnk 必须全部删净
  assert.equal(fs.existsSync(smokeFile), false, 'smoke.txt 应被卸载删除');
  assert.equal(fs.existsSync(managedZhFile), false, '清单内中文文件应被卸载删除');
  assert.equal(fs.existsSync(path.join(installDir, '已安装子目录')), false, '空受管子目录应自深向浅删除');
  assert.equal(fs.existsSync(manifestFile), false, '.lmss-installed-files.txt 应被卸载删除');
  assert.equal(fs.existsSync(receiptFile), false, '.lmss-test-receipt.txt 应被卸载删除');
  assert.equal(fs.existsSync(desktopLnk), false, '桌面快捷方式应被卸载删除');
  assert.equal(fs.existsSync(startMenuLnk), false, '开始菜单快捷方式应被卸载删除');

  // 用户私人文件与目录必须 100% 完好无损保留
  assert.equal(await fsp.readFile(userNote, 'utf8'), 'user-private-notes\n');
  assert.equal(await fsp.readFile(userKeepFile, 'utf8'), 'keep-forever\n');

  // 4) 缺少 .lmss-installed-files.txt 时，uninstall.exe --silent 必须以退出码 2 拒绝删除任何文件
  const noManifestDir = path.join(workDir, 'no-manifest-dir');
  await fsp.mkdir(noManifestDir, { recursive: true });
  const innocentFile = path.join(noManifestDir, 'innocent.txt');
  await fsp.writeFile(innocentFile, 'do-not-delete\n', 'utf8');
  const strayUninstall = path.join(noManifestDir, 'uninstall.exe');
  await fsp.copyFile(UNINSTALL_EXE, strayUninstall);

  const refusedRes = runCmd(strayUninstall, ['--silent'], { env: iso.env, cwd: workDir });
  assert.equal(refusedRes.status, 2, `缺少安装清单时应以 2 拒绝退出，实际：${refusedRes.status}`);
  assert.match(refusedRes.stderr, /^UNINSTALL_ERROR=/m, `应向 stderr 输出 UNINSTALL_ERROR=：${refusedRes.stderr}`);
  assert.equal(await fsp.readFile(innocentFile, 'utf8'), 'do-not-delete\n', '拒删时不得触碰目录内任何文件');
});

test('热升级 --no-shortcuts 保留自定义快捷方式和未创建状态', { skip }, async (t) => {
  const iso = await prepareInstallerIsolation(t);
  const workDir = await makeTempDir(t, 'installer-hot-upgrade-');
  const installDir = path.join(workDir, 'install-target');
  const desktopLnk = path.join(iso.desktopDir, SHORTCUT_NAME);
  const startMenuLnk = path.join(iso.startMenuDir, SHORTCUT_NAME);
  const installArgs = ['--silent', '--dir', installDir, '--no-shortcuts', '--no-launch'];
  const upgradeArgs = [...installArgs, '--upgrade-restart'];

  const install = runCmd(SMOKE_SETUP_EXE, installArgs, { env: iso.env });
  assert.equal(install.status, 0, `初次安装失败：${install.stderr}`);

  const withoutShortcuts = runCmd(SMOKE_SETUP_EXE, upgradeArgs, { env: iso.env });
  assert.equal(withoutShortcuts.status, 0, `热升级失败：${withoutShortcuts.stderr}`);
  assert.deepEqual(await fsp.readdir(iso.desktopDir), [], '热升级不应新建桌面快捷方式');
  assert.deepEqual(await fsp.readdir(iso.startMenuDir), [], '热升级不应新建开始菜单快捷方式');

  const createShortcuts = runCmd(
    'pwsh',
    ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $shell = New-Object -ComObject WScript.Shell
      foreach ($file in $env:LMSS_TEST_DESKTOP_LNK, $env:LMSS_TEST_STARTMENU_LNK) {
        $shortcut = $shell.CreateShortcut($file)
        $shortcut.TargetPath = $env:LMSS_TEST_SHORTCUT_TARGET
        $shortcut.Arguments = '--custom "user settings"'
        $shortcut.WorkingDirectory = Split-Path -Parent $file
        $shortcut.Save()
      }
    `],
    {
      env: {
        ...iso.env,
        LMSS_TEST_DESKTOP_LNK: desktopLnk,
        LMSS_TEST_STARTMENU_LNK: startMenuLnk,
        LMSS_TEST_SHORTCUT_TARGET: process.execPath,
      },
    },
  );
  assert.equal(createShortcuts.status, 0, `创建自定义快捷方式失败：${createShortcuts.stderr}`);
  const customDesktop = await fsp.readFile(desktopLnk);
  const customStartMenu = await fsp.readFile(startMenuLnk);

  const withShortcuts = runCmd(SMOKE_SETUP_EXE, upgradeArgs, { env: iso.env });
  assert.equal(withShortcuts.status, 0, `热升级失败：${withShortcuts.stderr}`);
  assert.ok((await fsp.readFile(desktopLnk)).equals(customDesktop), '桌面快捷方式的字节应原样保留');
  assert.ok((await fsp.readFile(startMenuLnk)).equals(customStartMenu), '开始菜单快捷方式的字节应原样保留');

  const receiptFile = path.join(installDir, '.lmss-test-receipt.txt');
  const receipt = parseKeyValueLines(await fsp.readFile(receiptFile, 'utf8'));
  assert.equal(receipt.UPGRADE_RESTART, '1');
});

test('真实发布包构建（pack-installer.ps1）与独立目录可运行验证', { skip }, async (t) => {
  assert.ok(fs.existsSync(PACK_SCRIPT), `缺少 ${PACK_SCRIPT}`);

  const pkg = JSON.parse(await fsp.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    version: string;
  };
  const iso = await prepareInstallerIsolation(t);
  const outDir = await makeTempDir(t, 'installer-release-out-');
  const tempInstallerExe = path.join(outDir, `lmss-setup-${pkg.version}-test.exe`);

  // 1) 调用一键打包脚本（-SkipBuild）生成完整单文件安装器
  const packRes = runCmd(
    'pwsh',
    ['-NoProfile', '-File', PACK_SCRIPT, '-SkipBuild', '-OutPath', tempInstallerExe],
    { env: iso.env, cwd: REPO_ROOT, timeoutMs: 180_000 },
  );
  assert.equal(
    packRes.status,
    0,
    `pack-installer.ps1 失败：stdout=${packRes.stdout}\nstderr=${packRes.stderr}`,
  );
  assert.ok(fs.existsSync(tempInstallerExe), `未生成单文件安装器：${tempInstallerExe}`);

  const installerBytes = fs.statSync(tempInstallerExe).size;
  assert.ok(
    installerBytes >= 1 * 1024 * 1024 && installerBytes < 30 * 1024 * 1024,
    `安装器体积应在 [1 MB, 30 MB) 之间，实际为 ${(installerBytes / 1024 / 1024).toFixed(2)} MB`,
  );

  // 2) 解压完整应用到全新独立临时目录（位于 os.tmpdir()，完全远离仓库目录）
  const isolatedParent = await makeExternalTempDir(t, 'lmss-isolated-app-');
  const isolatedAppDir = path.join(isolatedParent, 'app');

  const installRes = runCmd(
    tempInstallerExe,
    ['--silent', '--dir', isolatedAppDir, '--no-launch', '--no-shortcuts'],
    { env: iso.env, timeoutMs: 120_000 },
  );
  assert.equal(
    installRes.status,
    0,
    `单文件安装器静默解压失败：stderr=${installRes.stderr}`,
  );

  // 3) 校验关键文件存在、禁止文件不存在、且 --no-shortcuts 未创建快捷方式
  assert.ok(fs.existsSync(path.join(isolatedAppDir, 'lmss.exe')), '缺少 lmss.exe');
  assert.ok(fs.existsSync(path.join(isolatedAppDir, 'uninstall.exe')), '缺少 uninstall.exe');
  assert.ok(fs.existsSync(path.join(isolatedAppDir, 'bin', 'job-guard.exe')), '缺少 bin\\job-guard.exe');
  assert.ok(fs.existsSync(path.join(isolatedAppDir, 'bin', 'lmss-tray.exe')), '缺少 bin\\lmss-tray.exe');
  assert.ok(fs.existsSync(path.join(isolatedAppDir, 'bin', 'lmss.cmd')), '缺少 bin\\lmss.cmd');
  assert.ok(fs.existsSync(path.join(isolatedAppDir, 'dist', 'cli', 'index.js')), '缺少 dist\\cli\\index.js');
  assert.ok(fs.existsSync(path.join(isolatedAppDir, '.lmss-installed-files.txt')), '缺少安装清单');
  assert.ok(fs.existsSync(path.join(isolatedAppDir, '.lmss-test-receipt.txt')), '缺少测试隔离回执');

  assert.equal(fs.existsSync(path.join(isolatedAppDir, 'lmss.ini')), false, '不得打包本机 lmss.ini');
  assert.equal(
    fs.existsSync(path.join(isolatedAppDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk-win32-x64')),
    false,
    '不得打包 363 MB optional 包 claude-agent-sdk-win32-x64',
  );
  assert.equal(
    fs.existsSync(path.join(isolatedAppDir, 'node_modules', 'typescript')),
    false,
    '不得打包 dev 包 typescript',
  );
  assert.equal(
    fs.existsSync(path.join(isolatedAppDir, 'node_modules', '@types')),
    false,
    '不得打包 dev 包 @types',
  );
  assert.equal(fs.existsSync(path.join(iso.desktopDir, SHORTCUT_NAME)), false, '--no-shortcuts 不应建桌面快捷方式');
  assert.equal(fs.existsSync(path.join(iso.startMenuDir, SHORTCUT_NAME)), false, '--no-shortcuts 不应建开始菜单快捷方式');

  // 4) 在独立目录运行 lmss.exe --dry-run，验证 ROOT 与合格 Node 探测
  const dryRun = runCmd(path.join(isolatedAppDir, 'lmss.exe'), ['--dry-run'], {
    env: iso.env,
    cwd: isolatedAppDir,
  });
  assert.equal(dryRun.status, 0, `独立目录 lmss.exe --dry-run 失败：stdout=${dryRun.stdout} stderr=${dryRun.stderr}`);
  const dryKv = parseKeyValueLines(dryRun.stdout);
  assert.ok(
    sameWinPath(dryKv.ROOT ?? '', isolatedAppDir),
    `ROOT 应等于独立目录 ${isolatedAppDir}，实际=${dryKv.ROOT}`,
  );
  assert.ok(
    dryKv.NODE && /\.exe$/i.test(dryKv.NODE) && fs.existsSync(dryKv.NODE),
    `NODE 应为存在的 .exe：${dryKv.NODE}`,
  );
  const verMatch = /^(\d+)\.(\d+)\.(\d+)$/.exec(dryKv.NODE_VERSION ?? '');
  assert.ok(verMatch, `NODE_VERSION 格式异常：${dryKv.NODE_VERSION}`);
  const major = Number(verMatch[1]);
  const minor = Number(verMatch[2]);
  assert.ok(major > 22 || (major === 22 && minor >= 15), `NODE_VERSION 应 >= 22.15：${dryKv.NODE_VERSION}`);

  // 5) 在完全脱离仓库的独立目录运行 node dist\cli\index.js --version，验证生产依赖链完整可运行
  const cliVer = runCmd(
    process.execPath,
    [path.join(isolatedAppDir, 'dist', 'cli', 'index.js'), '--version'],
    { env: iso.env, cwd: isolatedAppDir },
  );
  assert.equal(
    cliVer.status,
    0,
    `独立目录 CLI --version 失败：stdout=${cliVer.stdout} stderr=${cliVer.stderr}`,
  );
  assert.equal(cliVer.stdout.trim(), pkg.version, `CLI --version 输出应为 ${pkg.version}`);
});
