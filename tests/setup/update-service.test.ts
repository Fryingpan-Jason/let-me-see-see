import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { ValidationError, resolveDataFiles } from '../../src/shared/paths.js';
import { readUpdateState, writeUpdateState } from '../../src/infra/update-state-file.js';
import { resolveInstallLayout, spawnDetachedViaGuard, type InstallLayout } from '../../src/infra/win-process.js';
import {
  UpdateService,
  assertAllowedUpdateUrl,
  compareSemver,
  detectSelfUpdateSupport,
  parseSemver,
} from '../../src/setup/update-service.js';
import { REPO_ROOT, makeDataDir, makeTempDir } from '../helpers.js';

function makeFakeLayout(rootDir: string, jobGuardExe?: string): InstallLayout {
  return {
    root: rootDir,
    launcherExe: path.join(rootDir, 'lmss.exe'),
    nodeExe: process.execPath,
    cliEntryJs: path.join(rootDir, 'dist', 'cli', 'index.js'),
    daemonEntryJs: path.join(rootDir, 'dist', 'daemon', 'main.js'),
    mcpEntryJs: path.join(rootDir, 'dist', 'mcp', 'server.js'),
    jobGuardExe: jobGuardExe ?? path.join(rootDir, 'bin', 'job-guard.exe'),
    trayExe: path.join(rootDir, 'bin', 'lmss-tray.exe'),
    appRoot: path.join(rootDir, 'dist', 'mcp-app'),
    agySidecarJs: path.join(rootDir, 'dist', 'sidecar', 'agy-sidecar.js'),
  };
}

/** 构造带合法 'MZ' DOS 头的模拟安装包二进制与对应 SHA-256。 */
function makeFakeMzPayload(extraText = 'lmss-fake-installer-payload'): { buf: Buffer; sha256: string } {
  const header = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
  const body = Buffer.from(extraText.repeat(256), 'utf8');
  const buf = Buffer.concat([header, body]);
  const sha256 = createHash('sha256').update(buf).digest('hex').toLowerCase();
  return { buf, sha256 };
}

async function startLocalHttpServer(
  t: TestContext,
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { baseUrl: `http://127.0.0.1:${addr.port}`, server };
}

test('parseSemver 与 compareSemver：v/V 前缀、预发布版优先级与非法输入拦截', () => {
  assert.deepEqual(parseSemver('v0.2.0'), {
    major: 0,
    minor: 2,
    patch: 0,
    prerelease: [],
    version: '0.2.0',
  });
  assert.deepEqual(parseSemver('V1.12.3-rc.1+build.42'), {
    major: 1,
    minor: 12,
    patch: 3,
    prerelease: ['rc', '1'],
    version: '1.12.3-rc.1',
  });

  assert.equal(parseSemver(''), null);
  assert.equal(parseSemver('1.2'), null);
  assert.equal(parseSemver('v01.2.3'), null);
  assert.equal(parseSemver('1.2.3-'), null);
  assert.equal(parseSemver('nightly'), null);

  assert.equal(compareSemver('0.1.0', 'v0.1.0'), 0);
  assert.equal(compareSemver('0.2.0', '0.1.9'), 1);
  assert.equal(compareSemver('0.2.0', '0.10.0'), -1);
  // 正式版 > 同号预发布版
  assert.equal(compareSemver('0.2.0', '0.2.0-rc.1'), 1);
  assert.equal(compareSemver('0.2.0-rc.1', '0.2.0'), -1);
  assert.equal(compareSemver('0.2.0-beta.10', '0.2.0-beta.2'), 1);
  assert.equal(compareSemver('0.2.0-alpha.1', '0.2.0-alpha'), 1);

  assert.throws(() => compareSemver('invalid', '0.1.0'), ValidationError);
});

test('update-state-file：缺失或损坏纯只读回落默认态，writeUpdateState 串行原子合并', async (t) => {
  const dataDir = await makeDataDir(t);
  const files = resolveDataFiles(dataDir);

  const initial = await readUpdateState(dataDir);
  assert.deepEqual(initial, {
    schema: 1,
    lastCheckedAt: null,
    latestRelease: null,
    pendingWhatsNew: null,
  });
  assert.equal(fsSync.existsSync(files.updateState), false, '纯只读不得创建文件');

  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(files.updateState, '{broken json', 'utf8');
  const broken = await readUpdateState(dataDir);
  assert.equal(broken.lastCheckedAt, null);

  const longNotes = 'A'.repeat(20_000);
  const sha = 'A1'.repeat(32);
  const written = await writeUpdateState(dataDir, {
    lastCheckedAt: '2026-12-12T12:00:00.000Z',
    latestRelease: {
      version: '0.2.0',
      tagName: 'v0.2.0',
      notes: longNotes,
      publishedAt: '2026-12-12T10:00:00.000Z',
      htmlUrl: 'https://github.com/Fryingpan-Jason/let-me-see-see/releases/tag/v0.2.0',
      assetName: 'lmss-setup-0.2.0-win-x64.exe',
      assetUrl: 'https://github.com/Fryingpan-Jason/let-me-see-see/releases/download/v0.2.0/lmss-setup-0.2.0-win-x64.exe',
      assetSize: 123456,
      assetSha256: `sha256:${sha}`,
      sha256AssetUrl: null,
    },
  });

  assert.equal(written.latestRelease?.notes.length, 16_000);
  assert.equal(written.latestRelease?.assetSha256, sha.toLowerCase());

  const reread = await readUpdateState(dataDir);
  assert.equal(reread.lastCheckedAt, '2026-12-12T12:00:00.000Z');
  assert.equal(reread.latestRelease?.version, '0.2.0');
});

test('detectSelfUpdateSupport：.git 目录拒更、缺安装清单拒更、标准安装器目录放行', async (t) => {
  const gitRepoDir = await makeTempDir(t, 'git-repo-');
  await fs.mkdir(path.join(gitRepoDir, '.git'), { recursive: true });
  await fs.writeFile(path.join(gitRepoDir, '.lmss-installed-files.txt'), 'lmss.exe\n', 'utf8');
  const rGit = detectSelfUpdateSupport(gitRepoDir);
  assert.equal(rGit.supported, false);
  assert.match(rGit.reason ?? '', /Git 源码开发目录/);

  const gitWorktreeDir = await makeTempDir(t, 'git-wt-');
  await fs.writeFile(path.join(gitWorktreeDir, '.git'), 'gitdir: ../main/.git/worktrees/wt', 'utf8');
  assert.equal(detectSelfUpdateSupport(gitWorktreeDir).supported, false);

  const plainDir = await makeTempDir(t, 'plain-');
  const rPlain = detectSelfUpdateSupport(plainDir);
  assert.equal(rPlain.supported, false);
  assert.match(rPlain.reason ?? '', /不是由安装器部署的目录/);

  const installedDir = await makeTempDir(t, 'installed-');
  await fs.writeFile(path.join(installedDir, '.lmss-installed-files.txt'), 'lmss.exe\n', 'utf8');
  const rInstalled = detectSelfUpdateSupport(installedDir);
  assert.deepEqual(rInstalled, { supported: true, reason: null });
});

test('HTTPS 与官方域名白名单 + 逐跳重定向防 HTTP 降级与 SSRF 拦截', async (t) => {
  assert.doesNotThrow(() => assertAllowedUpdateUrl('https://api.github.com/repos/a/b/releases/latest'));
  assert.doesNotThrow(() => assertAllowedUpdateUrl('https://github.com/a/b/releases/download/v1.0.0/a.exe'));
  assert.doesNotThrow(() => assertAllowedUpdateUrl('https://objects.githubusercontent.com/github-production-release-asset/1'));
  assert.doesNotThrow(() => assertAllowedUpdateUrl('https://release-assets.githubusercontent.com/github-production-release-asset/1'));

  assert.throws(() => assertAllowedUpdateUrl('http://api.github.com/repos/a/b/releases/latest'), /拦截/);
  assert.throws(() => assertAllowedUpdateUrl('https://evil.example.com/lmss.exe'), /拦截/);
  assert.throws(() => assertAllowedUpdateUrl('https://user:pass@github.com/a/b'), /凭据/);
  assert.throws(() => assertAllowedUpdateUrl('https://github.com:8443/a/b'), /拦截/);
  assert.throws(() => assertAllowedUpdateUrl('http://127.0.0.1:8080/test', false), /拦截/);
  assert.doesNotThrow(() => assertAllowedUpdateUrl('http://127.0.0.1:8080/test', true));

  const dataDir = await makeDataDir(t);
  const installDir = await makeTempDir(t, 'inst-');
  await fs.writeFile(path.join(installDir, '.lmss-installed-files.txt'), 'lmss.exe\n', 'utf8');

  let evilHitCount = 0;
  const evilServer = await startLocalHttpServer(t, (_req, res) => {
    evilHitCount++;
    res.writeHead(200);
    res.end('evil');
  });
  // 把 127.0.0.1 换成 localhost 以触发非白名单拦截（allowLoopbackHttp 只认 127.0.0.1）
  const evilUrl = evilServer.baseUrl.replace('127.0.0.1', 'localhost') + '/pwn';

  const apiServer = await startLocalHttpServer(t, (req, res) => {
    if (req.url?.endsWith('/releases/latest')) {
      res.writeHead(302, { Location: evilUrl });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const svc = new UpdateService({
    dataDir,
    layout: makeFakeLayout(installDir),
    currentVersion: '0.1.0',
    apiBaseUrl: apiServer.baseUrl,
    allowLoopbackHttp: true,
    getAutoCheck: () => true,
  });
  await svc.init();

  await assert.rejects(svc.checkForUpdate({ manual: true }), /拦截非官方或不安全的更新地址/);
  assert.equal(evilHitCount, 0, '在跟随重定向发包前即被拦截，绝不触达非白名单目标');
  assert.equal(svc.getSnapshot().phase, 'error');

  // 伪造 fetchFn 直接返回带恶意 res.url 的响应也必须拦截
  const svcFakeResUrl = new UpdateService({
    dataDir,
    layout: makeFakeLayout(installDir),
    currentVersion: '0.1.0',
    getAutoCheck: () => true,
    fetchFn: async () => {
      const r = new Response(JSON.stringify({ tag_name: 'v0.2.0' }), { status: 200 });
      Object.defineProperty(r, 'url', { value: 'http://github.com/downgraded' });
      return r;
    },
  });
  await assert.rejects(svcFakeResUrl.checkForUpdate({ manual: true }), /拦截非官方或不安全的更新地址/);
});

test('24h 节流不重刷、跳过 draft/prerelease、自动静默检查不报错 vs 手动检查抛错', async (t) => {
  const dataDir = await makeDataDir(t);
  const installDir = await makeTempDir(t, 'inst-');
  await fs.writeFile(path.join(installDir, '.lmss-installed-files.txt'), 'lmss.exe\n', 'utf8');

  let apiHits = 0;
  let mode: 'prerelease' | 'fail' | 'stable' = 'prerelease';

  const apiServer = await startLocalHttpServer(t, (_req, res) => {
    apiHits++;
    if (mode === 'fail') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Service Unavailable' }));
      return;
    }
    if (mode === 'prerelease') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v0.3.0-beta.1',
          prerelease: true,
          draft: false,
          body: 'beta',
          html_url: `${apiServer.baseUrl}/release`,
          assets: [],
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        tag_name: 'v0.2.0',
        prerelease: false,
        draft: false,
        body: '### 新特性\n- 支持热升级',
        published_at: '2026-12-12T08:00:00Z',
        html_url: `${apiServer.baseUrl}/releases/tag/v0.2.0`,
        assets: [],
      }),
    );
  });

  const logs: string[] = [];
  let autoCheck = true;
  const svc = new UpdateService({
    dataDir,
    layout: makeFakeLayout(installDir),
    currentVersion: '0.1.0',
    apiBaseUrl: apiServer.baseUrl,
    allowLoopbackHttp: true,
    getAutoCheck: () => autoCheck,
    log: (m) => logs.push(m),
  });
  await svc.init();

  // 1) prerelease 被自动跳过，available 为 null，但记录了 lastCheckedAt
  const snapPre = await svc.checkForUpdate({ manual: true });
  assert.equal(snapPre.available, null);
  assert.ok(snapPre.last_checked_at);
  assert.equal(apiHits, 1);

  // 2) 距 lastCheckedAt 刚过去不到 1 秒（未满 24h）：启动高频 scheduler 也绝不重复打 API
  mode = 'stable';
  svc.startScheduler({ initialDelayMs: 15, checkIntervalMs: 20 });
  await new Promise((r) => setTimeout(r, 80));
  svc.stopScheduler();
  assert.equal(apiHits, 1, '24 小时内自动检查必须节流跳过');

  // 3) 若把 lastCheckedAt 拨回 25 小时前，但 autoCheck=false，依然不自动请求
  await writeUpdateState(dataDir, {
    lastCheckedAt: new Date(Date.now() - 25 * 3_600_000).toISOString(),
  });
  await svc.init();
  autoCheck = false;
  svc.startScheduler({ initialDelayMs: 15, checkIntervalMs: 50 });
  await new Promise((r) => setTimeout(r, 50));
  svc.stopScheduler();
  assert.equal(apiHits, 1, 'autoCheck=false 时不自动检查');

  // 4) 自动检查遇到 503：只写 log，phase 保持 idle、error 保持 null
  autoCheck = true;
  mode = 'fail';
  const silentSnap = await svc.checkForUpdate({ manual: false });
  assert.equal(silentSnap.phase, 'idle');
  assert.equal(silentSnap.error, null);
  assert.ok(logs.some((l) => l.includes('503')));

  // 5) 手动检查遇到 503：置 phase='error' 并抛可读中文错误
  await assert.rejects(svc.checkForUpdate({ manual: true }), /HTTP 503/);
  assert.equal(svc.getSnapshot().phase, 'error');
  assert.match(svc.getSnapshot().error ?? '', /503/);
});

test('startUpdate 安全防线：缺 SHA-256 拒更、SHA-256 篡改删 .part、非 MZ 可执行头拦截、.git 目录拒更', async (t) => {
  const dataDir = await makeDataDir(t);
  const { buf: validMz, sha256: validSha } = makeFakeMzPayload('tamper-test');
  const wrongSha = 'f'.repeat(64);

  let releaseCase: 'no_sha' | 'bad_sha' | 'not_mz' = 'no_sha';

  const srv = await startLocalHttpServer(t, (req, res) => {
    if (req.url?.endsWith('/releases/latest')) {
      const assetUrl = `${srv.baseUrl}/download/lmss-setup-0.2.0-win-x64.exe`;
      const digest = releaseCase === 'no_sha' ? null : `sha256:${releaseCase === 'bad_sha' ? wrongSha : createHash('sha256').update('<html>error</html>').digest('hex')}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v0.2.0',
          body: 'notes',
          html_url: `${srv.baseUrl}/tag/v0.2.0`,
          assets: [
            {
              name: 'lmss-setup-0.2.0-win-x64.exe',
              browser_download_url: assetUrl,
              size: 1024,
              digest,
            },
          ],
        }),
      );
      return;
    }
    if (req.url?.endsWith('.exe')) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      if (releaseCase === 'not_mz') {
        res.end('<html>error</html>');
      } else {
        res.end(validMz);
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // A. .git 源码目录直接拒更
  const gitDir = await makeTempDir(t, 'git-');
  await fs.mkdir(path.join(gitDir, '.git'), { recursive: true });
  await fs.writeFile(path.join(gitDir, '.lmss-installed-files.txt'), 'lmss.exe\n', 'utf8');
  const gitSvc = new UpdateService({
    dataDir,
    layout: makeFakeLayout(gitDir),
    currentVersion: '0.1.0',
    apiBaseUrl: srv.baseUrl,
    allowLoopbackHttp: true,
    getAutoCheck: () => true,
  });
  await gitSvc.init();
  await assert.rejects(gitSvc.startUpdate(), /Git 源码开发目录/);

  // B. 标准安装目录：无 SHA-256 拒绝下载
  const installDir = await makeTempDir(t, 'inst-');
  await fs.writeFile(path.join(installDir, '.lmss-installed-files.txt'), 'lmss.exe\n', 'utf8');
  const svc = new UpdateService({
    dataDir,
    layout: makeFakeLayout(installDir),
    currentVersion: '0.1.0',
    apiBaseUrl: srv.baseUrl,
    allowLoopbackHttp: true,
    getAutoCheck: () => true,
    launchInstaller: async () => {
      throw new Error('不应到达启动安装器');
    },
  });
  await svc.init();

  releaseCase = 'no_sha';
  await svc.checkForUpdate({ manual: true });
  await assert.rejects(svc.startUpdate(), /缺少 SHA-256 校验信息/);
  assert.equal(svc.getSnapshot().phase, 'error');

  // C. SHA-256 不匹配：中止并删除 .part
  releaseCase = 'bad_sha';
  await svc.checkForUpdate({ manual: true });
  await assert.rejects(svc.startUpdate(), /安装包 SHA-256 校验未通过，已中止更新/);
  assert.equal(svc.getSnapshot().phase, 'error');
  const updatesDir = resolveDataFiles(dataDir).updatesDir;
  const afterBadSha = await fs.readdir(updatesDir).catch(() => [] as string[]);
  assert.deepEqual(afterBadSha, [], '篡改包与 .part 必须立即彻底删除');

  // D. 非 MZ 头（即使 SHA-256 匹配该 HTML 文本也必须拦截！）
  releaseCase = 'not_mz';
  await svc.checkForUpdate({ manual: true });
  await assert.rejects(svc.startUpdate(), /缺少 MZ 头/);
  const afterNotMz = await fs.readdir(updatesDir).catch(() => [] as string[]);
  assert.deepEqual(afterNotMz, [], '非 MZ 文件 .part 必须立即删除');
  assert.ok(validSha.length === 64);
});

test('完整热升级闭环：旁路 .sha256 兜底、活跃任务确认与 force 放行、脱离参数断言、新版 init whats_new 与 dismiss 清理', async (t) => {
  const dataDir = await makeDataDir(t);
  const installDir = await makeTempDir(t, 'inst-full-');
  await fs.writeFile(path.join(installDir, '.lmss-installed-files.txt'), 'lmss.exe\n', 'utf8');

  const { buf: installerBuf, sha256 } = makeFakeMzPayload('v0.2.0-release-binary');
  const assetFileName = 'lmss-setup-0.2.0-win-x64.exe';

  const srv = await startLocalHttpServer(t, (req, res) => {
    if (req.url?.endsWith('/releases/latest')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v0.2.0',
          body: '## 更新亮点\r\n- 新增每日检查更新与一键热升级',
          published_at: '2026-12-12T14:00:00Z',
          html_url: `${srv.baseUrl}/releases/tag/v0.2.0`,
          assets: [
            {
              name: assetFileName,
              browser_download_url: `${srv.baseUrl}/download/${assetFileName}`,
              size: installerBuf.byteLength,
              digest: null, // 测试无 digest 时自动走 .sha256 旁路文件兜底
            },
            {
              name: `${assetFileName}.sha256`,
              browser_download_url: `${srv.baseUrl}/download/${assetFileName}.sha256`,
              size: 98,
            },
          ],
        }),
      );
      return;
    }
    if (req.url === `/download/${assetFileName}.sha256`) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`${sha256}  ${assetFileName}\n`);
      return;
    }
    if (req.url === `/download/${assetFileName}`) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(installerBuf.byteLength),
      });
      // 分两块流式写出，覆盖 chunk 累计进度与流式 hash
      const mid = Math.floor(installerBuf.byteLength / 2);
      res.write(installerBuf.subarray(0, mid));
      setTimeout(() => {
        res.end(installerBuf.subarray(mid));
      }, 15);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let activeTasks = 2;
  const launchedCalls: Array<{ exe: string; dir: string }> = [];

  const oldSvc = new UpdateService({
    dataDir,
    layout: makeFakeLayout(installDir),
    currentVersion: '0.1.0',
    apiBaseUrl: srv.baseUrl,
    allowLoopbackHttp: true,
    getAutoCheck: () => true,
    countActiveTasks: () => activeTasks,
    launchInstaller: async (exe, dir) => {
      launchedCalls.push({ exe, dir });
    },
  });
  await oldSvc.init();

  // 1) 有运行中任务且未传 force：返回 confirm_active_tasks，不启动下载
  const confirmRes = await oldSvc.startUpdate();
  assert.deepEqual(confirmRes, { status: 'confirm_active_tasks', active_tasks: 2 });
  assert.equal(launchedCalls.length, 0);
  assert.equal(oldSvc.getSnapshot().available?.version, '0.2.0');

  // 2) 用户确认传 force: true：流式下载、校验 .sha256、落盘并脱离拉起安装器
  const restartRes = await oldSvc.startUpdate({ force: true });
  assert.deepEqual(restartRes, { status: 'restarting', target_version: '0.2.0' });
  assert.equal(oldSvc.getSnapshot().phase, 'restarting');
  assert.equal(launchedCalls.length, 1);

  const expectedExePath = path.join(resolveDataFiles(dataDir).updatesDir, assetFileName);
  assert.deepEqual(launchedCalls[0], { exe: expectedExePath, dir: installDir });
  assert.equal(fsSync.existsSync(expectedExePath), true);
  // 旧版尚未退出时 whats_new 不得提前在旧版弹出
  assert.equal(oldSvc.getSnapshot().whats_new, null);

  // 已在 restarting 阶段时再次点击更新触发单飞互斥
  await assert.rejects(oldSvc.startUpdate({ force: true }), /正在下载或安装更新/);

  // 3) 模拟新版 v0.2.0 Daemon 启动：init() 自动暴露 whats_new 且 available 归 null
  activeTasks = 0;
  const newSvc = new UpdateService({
    dataDir,
    layout: makeFakeLayout(installDir),
    currentVersion: '0.2.0',
    apiBaseUrl: srv.baseUrl,
    allowLoopbackHttp: true,
    getAutoCheck: () => true,
  });
  await newSvc.init();

  const newSnap = newSvc.getSnapshot();
  assert.equal(newSnap.current_version, '0.2.0');
  assert.equal(newSnap.available, null);
  assert.deepEqual(newSnap.whats_new, {
    from_version: '0.1.0',
    to_version: '0.2.0',
    notes: '## 更新亮点\n- 新增每日检查更新与一键热升级',
    published_at: '2026-12-12T14:00:00Z',
  });

  // 4) 用户点击「知道了」调用 dismissWhatsNew()：清空 whats_new 并彻底清理 updates/ 安装包缓存
  const afterDismiss = await newSvc.dismissWhatsNew();
  assert.equal(afterDismiss.whats_new, null);
  const persisted = await readUpdateState(dataDir);
  assert.equal(persisted.pendingWhatsNew, null);
  const remainingFiles = await fs.readdir(resolveDataFiles(dataDir).updatesDir).catch(() => [] as string[]);
  assert.deepEqual(remainingFiles, []);
});

test('过期失败的 pendingWhatsNew：超过 10 分钟仍未升上目标版本时 init() 自动清除', async (t) => {
  const dataDir = await makeDataDir(t);
  const installDir = await makeTempDir(t, 'inst-stale-');
  await fs.writeFile(path.join(installDir, '.lmss-installed-files.txt'), 'lmss.exe\n', 'utf8');

  await writeUpdateState(dataDir, {
    pendingWhatsNew: {
      fromVersion: '0.1.0',
      toVersion: '0.2.0',
      notes: 'failed upgrade',
      publishedAt: null,
      preparedAt: new Date(Date.now() - 15 * 60_000).toISOString(),
    },
  });

  const svc = new UpdateService({
    dataDir,
    layout: makeFakeLayout(installDir),
    currentVersion: '0.1.0',
    getAutoCheck: () => true,
  });
  await svc.init();

  assert.equal(svc.getSnapshot().whats_new, null);
  assert.equal((await readUpdateState(dataDir)).pendingWhatsNew, null);
});

test('响应体流半途卡死超时中止与清理 .part，以及解析 .sha256 期间的状态互斥守卫', async (t) => {
  const dataDir = await makeDataDir(t);
  const installDir = await makeTempDir(t, 'inst-timeout-');
  await fs.writeFile(path.join(installDir, '.lmss-installed-files.txt'), 'lmss.exe\n', 'utf8');

  const { buf: installerBuf, sha256 } = makeFakeMzPayload('stall-body-test');
  const assetFileName = 'lmss-setup-0.2.0-win-x64.exe';
  let stallBody = true;
  let releaseShaResolve: (() => void) | null = null;
  let shaEnteredResolve: (() => void) | null = null;
  const shaEntered = new Promise<void>((r) => {
    shaEnteredResolve = r;
  });
  const openResSet = new Set<http.ServerResponse>();
  t.after(() => {
    for (const r of openResSet) {
      r.destroy();
    }
  });

  const srv = await startLocalHttpServer(t, (req, res) => {
    if (req.url?.endsWith('/releases/latest')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v0.2.0',
          body: 'notes',
          html_url: `${srv.baseUrl}/releases/tag/v0.2.0`,
          assets: [
            {
              name: assetFileName,
              browser_download_url: `${srv.baseUrl}/download/${assetFileName}`,
              size: installerBuf.byteLength,
              digest: null,
            },
            {
              name: `${assetFileName}.sha256`,
              browser_download_url: `${srv.baseUrl}/download/${assetFileName}.sha256`,
              size: 98,
            },
          ],
        }),
      );
      return;
    }
    if (req.url === `/download/${assetFileName}.sha256`) {
      shaEnteredResolve?.();
      const finishSha = () => {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`${sha256}  ${assetFileName}\n`);
      };
      if (releaseShaResolve === null) {
        // 首次进入挂起一会儿以验证并发 checkForUpdate 守卫与 phase='downloading'
        releaseShaResolve = finishSha;
      } else {
        finishSha();
      }
      return;
    }
    if (req.url === `/download/${assetFileName}`) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(installerBuf.byteLength),
      });
      res.write(installerBuf.subarray(0, 64));
      if (stallBody) {
        // 发完响应头与前 64 字节（含 MZ 头）后故意不 end，模拟响应体流半途卡死
        openResSet.add(res);
        return;
      }
      res.end(installerBuf.subarray(64));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const launched: string[] = [];
  const svc = new UpdateService({
    dataDir,
    layout: makeFakeLayout(installDir),
    currentVersion: '0.1.0',
    apiBaseUrl: srv.baseUrl,
    allowLoopbackHttp: true,
    requestTimeoutMs: 500,
    downloadTimeoutMs: 120,
    getAutoCheck: () => true,
    launchInstaller: async (exe) => {
      launched.push(exe);
    },
  });
  await svc.init();
  await svc.checkForUpdate({ manual: true });

  // 启动更新：进入 .sha256 拉取阶段时 phase 已是 'downloading' 且 progress_percent 为 null
  const updatePromise = svc.startUpdate();
  await shaEntered;
  assert.equal(svc.getSnapshot().phase, 'downloading');
  assert.equal(svc.getSnapshot().progress_percent, null);
  await assert.rejects(svc.checkForUpdate({ manual: true }), /正在下载或安装更新/);
  const silentWhileBusy = await svc.checkForUpdate({ manual: false });
  assert.equal(silentWhileBusy.phase, 'downloading');

  // 放行 .sha256，进入安装包流下载并在 120ms 后触发响应体读取超时
  releaseShaResolve!();
  await assert.rejects(updatePromise, /超时/);
  assert.equal(svc.getSnapshot().phase, 'error');

  // 等待底层文件句柄关闭与 .part 清理完成，确认无残留且单飞锁已释放可正常重试
  const updatesDir = resolveDataFiles(dataDir).updatesDir;
  const leftover = await fs.readdir(updatesDir).catch(() => [] as string[]);
  assert.deepEqual(leftover, [], '响应体超时中止后 .part 必须彻底清理');

  stallBody = false;
  const retryRes = await svc.startUpdate();
  assert.deepEqual(retryRes, { status: 'restarting', target_version: '0.2.0' });
  assert.equal(launched.length, 1);
});

test('spawnDetachedViaGuard：真实 job-guard.exe --detach-launch 透传热升级多参数数组', async (t) => {
  const realGuard = resolveInstallLayout(path.join(REPO_ROOT, 'dist', 'cli', 'index.js')).jobGuardExe;
  if (!fsSync.existsSync(realGuard)) {
    t.skip('bin/job-guard.exe 尚未编译，跳过原生脱离拉起参数集成校验');
    return;
  }

  const tmpDir = await makeTempDir(t, 'detach-args-');
  const markerFile = path.join(tmpDir, 'argv.json');
  const scriptPath = path.join(tmpDir, 'dump-args.mjs');
  await fs.writeFile(
    scriptPath,
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify(process.argv.slice(2)));\n`,
    'utf8',
  );

  const expectedUpgradeArgs = ['--silent', '--dir', tmpDir, '--no-shortcuts', '--upgrade-restart'];
  const launched = await spawnDetachedViaGuard(realGuard, process.execPath, [
    scriptPath,
    ...expectedUpgradeArgs,
  ]);
  assert.ok(launched.pid > 0);

  for (let i = 0; i < 40 && !fsSync.existsSync(markerFile); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(fsSync.existsSync(markerFile), true, '脱离进程应成功写出接收到的命令行参数');
  const actualArgs = JSON.parse(await fs.readFile(markerFile, 'utf8')) as string[];
  assert.deepEqual(actualArgs, expectedUpgradeArgs);
});

test('升级没成功：重启回来仍是旧版本时 init() 报错提示；安装器中途失败、旧进程还活着时超时退出“重启中”', async (t) => {
  const installDir = await makeTempDir(t, 'inst-failed-');
  await fs.writeFile(path.join(installDir, '.lmss-installed-files.txt'), 'lmss.exe\n', 'utf8');
  const base = { layout: makeFakeLayout(installDir), currentVersion: '0.1.0', getAutoCheck: () => true };

  const dirA = await makeDataDir(t);
  await writeUpdateState(dirA, {
    pendingWhatsNew: { fromVersion: '0.1.0', toVersion: '0.2.0', notes: 'n', publishedAt: null, preparedAt: new Date().toISOString() },
  });
  const back = new UpdateService({ ...base, dataDir: dirA });
  await back.init();
  assert.equal(back.getSnapshot().phase, 'error');
  assert.match(back.getSnapshot().error ?? '', /没有完成/);
  assert.equal((await readUpdateState(dirA)).pendingWhatsNew, null);

  const dirB = await makeDataDir(t);
  const { buf, sha256 } = makeFakeMzPayload();
  const name = 'lmss-setup-0.2.0-win-x64.exe';
  const srv = await startLocalHttpServer(t, (req, res) => {
    if (req.url?.endsWith('/releases/latest')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v0.2.0',
          body: 'n',
          published_at: '2026-12-12T14:00:00Z',
          html_url: `${srv.baseUrl}/releases/tag/v0.2.0`,
          assets: [{ name, browser_download_url: `${srv.baseUrl}/d/${name}`, size: buf.byteLength, digest: `sha256:${sha256}` }],
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Length': String(buf.byteLength) });
    res.end(buf);
  });
  const alive = new UpdateService({
    ...base,
    dataDir: dirB,
    apiBaseUrl: srv.baseUrl,
    allowLoopbackHttp: true,
    launchInstaller: async () => undefined,
    restartTimeoutMs: 50,
  });
  await alive.init();
  assert.equal((await alive.startUpdate()).status, 'restarting');
  assert.equal(alive.getSnapshot().phase, 'restarting');
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(alive.getSnapshot().phase, 'error');
  assert.equal(alive.getSnapshot().available?.version, '0.2.0', '仍可重试');
  assert.equal((await readUpdateState(dirB)).pendingWhatsNew, null);
});
