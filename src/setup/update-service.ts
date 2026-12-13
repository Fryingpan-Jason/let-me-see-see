// Layer 5：每日检查更新、SHA-256 流式下载校验与脱离式无感热升级核心引擎。
// 允许导入：node:crypto、node:fs、node:fs/promises、node:path、../shared/paths.js、
//           ../infra/update-state-file.js、../infra/win-process.js。

import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ValidationError, resolveDataFiles } from '../shared/paths.js';
import {
  readUpdateState,
  writeUpdateState,
  type CachedReleaseInfo,
  type PendingWhatsNew,
  type UpdateStateData,
} from '../infra/update-state-file.js';
import { spawnDetachedViaGuard, type InstallLayout } from '../infra/win-process.js';

const DEFAULT_REPO = 'Fryingpan-Jason/let-me-see-see';
const DEFAULT_API_BASE_URL = 'https://api.github.com';
const DEFAULT_INITIAL_DELAY_MS = 15_000;
const DEFAULT_CHECK_INTERVAL_MS = 3_600_000;
const AUTO_CHECK_THROTTLE_MS = 24 * 3_600_000;
const STALE_PENDING_WHATS_NEW_MS = 10 * 60_000;
const CHECK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
/** 安装器接手后本进程最多再活这么久；超时仍在即视为升级没成功。 */
const RESTART_TIMEOUT_MS = 3 * 60_000;
const UPGRADE_FAILED_MESSAGE = '上次自动更新没有完成，仍是旧版本。可以重试，或到 GitHub 发布页下载安装包手动安装。';
const MAX_REDIRECT_HOPS = 5;
const MAX_RELEASE_NOTES_CHARS = 16_000;
const MAX_INSTALLER_BYTES = 150 * 1024 * 1024; // 150 MB
const MAX_METADATA_BYTES = 2 * 1024 * 1024; // 2 MB

const ALLOWED_HTTPS_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export type UpdatePhase = 'idle' | 'checking' | 'downloading' | 'restarting' | 'error';

export interface UpdateSnapshot {
  current_version: string;
  auto_check: boolean;
  last_checked_at: string | null;
  install_supported: boolean;
  install_disabled_reason: string | null;
  phase: UpdatePhase;
  progress_percent: number | null;
  error: string | null;
  available: {
    version: string;
    tag_name: string;
    notes: string;
    published_at: string | null;
    html_url: string;
    asset_size: number | null;
  } | null;
  whats_new: {
    from_version: string;
    to_version: string;
    notes: string;
    published_at: string | null;
  } | null;
}

export type StartUpdateResult =
  | { status: 'confirm_active_tasks'; active_tasks: number }
  | { status: 'restarting'; target_version: string };

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  version: string;
}

export interface SelfUpdateSupport {
  supported: boolean;
  reason: string | null;
}

export interface UpdateServiceOptions {
  dataDir: string;
  layout: InstallLayout;
  currentVersion?: string;
  repo?: string;
  apiBaseUrl?: string;
  allowLoopbackHttp?: boolean;
  requestTimeoutMs?: number;
  downloadTimeoutMs?: number;
  restartTimeoutMs?: number;
  getAutoCheck: () => boolean;
  countActiveTasks?: () => number;
  fetchFn?: typeof fetch;
  launchInstaller?: (installerExe: string, installDir: string) => Promise<void>;
  log?: (msg: string) => void;
}

/**
 * 解析带可选 v/V 前缀的 SemVer（major.minor.patch[-prerelease][+build]）。
 * 不合法返回 null。
 */
export function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const body = trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed.slice(1) : trimmed;
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(body);
  if (!m) return null;

  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }

  let prerelease: string[] = [];
  if (m[4] !== undefined) {
    const parts = m[4].split('.');
    if (parts.some((p) => p === '' || !/^[0-9A-Za-z-]+$/.test(p) || (/^\d+$/.test(p) && p.length > 1 && p.startsWith('0')))) {
      return null;
    }
    prerelease = parts;
  }

  if (m[5] !== undefined) {
    const buildParts = m[5].split('.');
    if (buildParts.some((p) => p === '' || !/^[0-9A-Za-z-]+$/.test(p))) {
      return null;
    }
  }

  const version =
    prerelease.length > 0 ? `${major}.${minor}.${patch}-${prerelease.join('.')}` : `${major}.${minor}.${patch}`;

  return { major, minor, patch, prerelease, version };
}

/**
 * 比较两个 SemVer 字符串：a < b 返回 -1，a === b 返回 0，a > b 返回 1。
 * 正式版 > 同号预发布版；非法版本号抛 ValidationError。
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  if (!pa) throw new ValidationError(`非法版本号：${JSON.stringify(a)}`);
  const pb = parseSemver(b);
  if (!pb) throw new ValidationError(`非法版本号：${JSON.stringify(b)}`);

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;

    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) {
      const ba = BigInt(ia);
      const bb = BigInt(ib);
      if (ba !== bb) return ba < bb ? -1 : 1;
      continue;
    }
    if (na !== nb) return na ? -1 : 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

function safeCompareSemver(a: string, b: string): -1 | 0 | 1 | null {
  if (!parseSemver(a) || !parseSemver(b)) return null;
  return compareSemver(a, b);
}

/**
 * 安装目录覆盖式自更新资格判定：
 * - 含 .git（目录或 worktree 文件）拒绝更新，保护开发者本地源码；
 * - 缺 .lmss-installed-files.txt 拒绝自动覆盖，提示手动运行安装器；
 * - 由单文件安装器部署的标准目录放行。
 */
export function detectSelfUpdateSupport(rootDir: string): SelfUpdateSupport {
  const gitEntry = fsSync.lstatSync(path.join(rootDir, '.git'), { throwIfNoEntry: false });
  if (gitEntry !== undefined) {
    return {
      supported: false,
      reason: '当前运行在 Git 源码开发目录，已禁用覆盖式自更新以保护本地代码',
    };
  }
  const manifestStat = fsSync.statSync(path.join(rootDir, '.lmss-installed-files.txt'), {
    throwIfNoEntry: false,
  });
  if (!manifestStat?.isFile()) {
    return {
      supported: false,
      reason: '当前不是由安装器部署的目录，请下载新版安装器覆盖安装',
    };
  }
  return { supported: true, reason: null };
}

/**
 * 校验更新请求 / 下载 / 重定向地址是否严格落在官方 HTTPS 域名白名单内
 * （仅单测显式开启 allowLoopbackHttp 时放行 http://127.0.0.1:<port>/...）。
 */
export function assertAllowedUpdateUrl(rawUrl: string, allowLoopbackHttp = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`更新地址格式不合法：${rawUrl}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`拒绝包含凭据的更新地址：${rawUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol === 'https:' &&
    ALLOWED_HTTPS_HOSTS.has(host) &&
    (parsed.port === '' || parsed.port === '443')
  ) {
    return parsed;
  }
  if (
    allowLoopbackHttp &&
    parsed.protocol === 'http:' &&
    host === '127.0.0.1' &&
    /^\d{1,5}$/.test(parsed.port)
  ) {
    return parsed;
  }
  throw new Error(`出于安全保护，已拦截非官方或不安全的更新地址：${parsed.protocol}//${parsed.host}`);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function extractRepoFromUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(raw.trim());
  return m ? m[1]! : null;
}

function readRootPackageMeta(rootDir: string): { version: string; repo: string } {
  try {
    const raw = JSON.parse(fsSync.readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as unknown;
    if (!isPlainObject(raw)) return { version: '0.1.0', repo: DEFAULT_REPO };
    const rawVer = typeof raw.version === 'string' ? raw.version.trim() : '';
    const version = parseSemver(rawVer)?.version ?? (rawVer || '0.1.0');

    let repo: string | null = null;
    if (typeof raw.repository === 'string') {
      repo = extractRepoFromUrl(raw.repository);
    } else if (isPlainObject(raw.repository)) {
      repo = extractRepoFromUrl(raw.repository.url);
    }
    return { version, repo: repo ?? DEFAULT_REPO };
  } catch {
    return { version: '0.1.0', repo: DEFAULT_REPO };
  }
}

function isSafeInstallerFileName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 128 &&
    path.win32.basename(name) === name &&
    path.posix.basename(name) === name &&
    !name.includes('..') &&
    !/[<>:"/\\|?*\x00-\x1f]/.test(name) &&
    /\.exe$/i.test(name)
  );
}

function extractDigestSha256(digest: unknown): string | null {
  if (typeof digest !== 'string') return null;
  const m = /^sha256:([0-9a-f]{64})$/i.exec(digest.trim());
  return m ? m[1]!.toLowerCase() : null;
}

function extractTextSha256(text: string): string | null {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const m = /^\s*([0-9a-f]{64})(?:[\s*]|$)/i.exec(clean);
  return m ? m[1]!.toLowerCase() : null;
}

async function renameReplaceWithRetry(from: string, to: string): Promise<void> {
  const retryCodes = new Set(['EPERM', 'EACCES', 'EBUSY']);
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rm(to, { force: true }).catch(() => undefined);
      await fs.rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 5 || !code || !retryCodes.has(code)) throw err;
      await new Promise((r) => setTimeout(r, 15 * 2 ** attempt));
    }
  }
}

export class UpdateService {
  private readonly dataDir: string;
  private readonly layout: InstallLayout;
  private readonly currentVersion: string;
  private readonly repo: string;
  private readonly apiBaseUrl: string;
  private readonly allowLoopbackHttp: boolean;
  private readonly requestTimeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly restartTimeoutMs: number;
  private readonly getAutoCheck: () => boolean;
  private readonly countActiveTasks?: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly launchInstallerFn: (installerExe: string, installDir: string) => Promise<void>;
  private readonly log?: (msg: string) => void;

  private state: UpdateStateData = {
    schema: 1,
    lastCheckedAt: null,
    latestRelease: null,
    pendingWhatsNew: null,
  };
  private selfUpdateSupport: SelfUpdateSupport;
  private phase: UpdatePhase = 'idle';
  private progressPercent: number | null = null;
  private error: string | null = null;

  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private inFlightCheck: Promise<void> | null = null;
  private startUpdateInFlight = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: UpdateServiceOptions) {
    this.dataDir = opts.dataDir;
    this.layout = opts.layout;

    const pkgMeta = readRootPackageMeta(opts.layout.root);
    if (opts.currentVersion !== undefined) {
      const parsed = parseSemver(opts.currentVersion);
      if (!parsed) throw new ValidationError(`currentVersion 不是合法的 SemVer：${opts.currentVersion}`);
      this.currentVersion = parsed.version;
    } else {
      const parsed = parseSemver(pkgMeta.version);
      this.currentVersion = parsed ? parsed.version : '0.1.0';
    }

    const repo = opts.repo?.trim() || pkgMeta.repo;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      throw new ValidationError(`非法 GitHub 仓库标识：${repo}`);
    }
    this.repo = repo;
    this.apiBaseUrl = (opts.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '');
    this.allowLoopbackHttp = Boolean(opts.allowLoopbackHttp);
    this.requestTimeoutMs = opts.requestTimeoutMs ?? CHECK_TIMEOUT_MS;
    this.downloadTimeoutMs = opts.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS;
    this.restartTimeoutMs = opts.restartTimeoutMs ?? RESTART_TIMEOUT_MS;
    this.getAutoCheck = opts.getAutoCheck;
    this.countActiveTasks = opts.countActiveTasks;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.launchInstallerFn =
      opts.launchInstaller ??
      (async (installerExe: string, installDir: string) => {
        await spawnDetachedViaGuard(this.layout.jobGuardExe, installerExe, [
          '--silent',
          '--dir',
          installDir,
          '--no-shortcuts',
          '--upgrade-restart',
        ]);
      });
    this.log = opts.log;
    this.selfUpdateSupport = detectSelfUpdateSupport(this.layout.root);
  }

  /**
   * 加载 update-state.json 至内存，确保 getSnapshot() 全程 0ms 纯内存读取；
   * 同时核查升级后的 pendingWhatsNew 状态与残留安装包清理。
   */
  public async init(): Promise<void> {
    this.selfUpdateSupport = detectSelfUpdateSupport(this.layout.root);
    this.state = await readUpdateState(this.dataDir);

    const pw = this.state.pendingWhatsNew;
    if (!pw) return;

    const cmpFrom = safeCompareSemver(this.currentVersion, pw.fromVersion);
    if (cmpFrom !== null && cmpFrom > 0) {
      // 已成功升级到新版本：保留 pendingWhatsNew 供前端展示「更新了什么」，后台异步释放安装包磁盘空间
      void this.cleanupUpdatesDir();
      return;
    }

    if (cmpFrom === 0) {
      // 安装器跑过、起来的还是旧版本：这次升级没成功（过期太久的就不再提示）
      const preparedAt = Date.parse(pw.preparedAt);
      if (Number.isFinite(preparedAt) && Date.now() - preparedAt <= STALE_PENDING_WHATS_NEW_MS) this.markUpgradeFailed();
      this.state = await writeUpdateState(this.dataDir, { pendingWhatsNew: null });
      return;
    }

    const cmpTo = safeCompareSemver(this.currentVersion, pw.toVersion);
    const preparedMs = Date.parse(pw.preparedAt);
    const expired = !Number.isFinite(preparedMs) || Date.now() - preparedMs > STALE_PENDING_WHATS_NEW_MS;
    if ((cmpTo === null || cmpTo < 0) && expired) {
      this.state = await writeUpdateState(this.dataDir, { pendingWhatsNew: null });
    }
  }

  /** 0ms 纯内存读取当前更新状态快照（供面板轮询内联返回，绝不读盘）。 */
  public getSnapshot(): UpdateSnapshot {
    const lr = this.state.latestRelease;
    const cmpLatest = lr ? safeCompareSemver(lr.version, this.currentVersion) : null;
    const hasAvailable = lr !== null && cmpLatest !== null && cmpLatest > 0;

    const pw = this.state.pendingWhatsNew;
    const cmpWhatsNew = pw ? safeCompareSemver(this.currentVersion, pw.fromVersion) : null;
    const hasWhatsNew = pw !== null && cmpWhatsNew !== null && cmpWhatsNew > 0;

    return {
      current_version: this.currentVersion,
      auto_check: Boolean(this.getAutoCheck()),
      last_checked_at: this.state.lastCheckedAt,
      install_supported: this.selfUpdateSupport.supported,
      install_disabled_reason: this.selfUpdateSupport.reason,
      phase: this.phase,
      progress_percent: this.phase === 'downloading' ? this.progressPercent : null,
      error: this.error,
      available:
        hasAvailable && lr
          ? {
              version: lr.version,
              tag_name: lr.tagName,
              notes: lr.notes,
              published_at: lr.publishedAt,
              html_url: lr.htmlUrl,
              asset_size: lr.assetSize,
            }
          : null,
      whats_new:
        hasWhatsNew && pw
          ? {
              from_version: pw.fromVersion,
              to_version: pw.toVersion,
              notes: pw.notes,
              published_at: pw.publishedAt,
            }
          : null,
    };
  }

  /**
   * 启动后台每日静默检查定时器：
   * 启动后延迟 initialDelayMs 检查一次，之后每 checkIntervalMs 唤醒核查距 lastCheckedAt 是否已满 24h。
   */
  public startScheduler(opts?: { initialDelayMs?: number; checkIntervalMs?: number }): void {
    this.stopScheduler();
    const initialDelayMs = opts?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    const checkIntervalMs = opts?.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;

    const maybeAutoCheck = () => {
      if (!this.getAutoCheck()) return;
      if (
        this.startUpdateInFlight ||
        this.phase === 'checking' ||
        this.phase === 'downloading' ||
        this.phase === 'restarting'
      ) {
        return;
      }
      if (this.state.lastCheckedAt) {
        const lastMs = Date.parse(this.state.lastCheckedAt);
        if (Number.isFinite(lastMs) && Date.now() - lastMs < AUTO_CHECK_THROTTLE_MS) {
          return;
        }
      }
      void this.checkForUpdate({ manual: false }).catch(() => undefined);
    };

    const t1 = setTimeout(maybeAutoCheck, initialDelayMs);
    t1.unref();
    this.initialTimer = t1;

    const t2 = setInterval(maybeAutoCheck, checkIntervalMs);
    t2.unref();
    this.intervalTimer = t2;
  }

  public stopScheduler(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  /**
   * 检查 GitHub Releases 最新稳定版本。
   * - manual=false（定时静默检查）：失败只记日志，不置 phase='error'、不抛错；
   * - manual=true（默认，用户在面板手动点击检查）：失败记入 error 并抛可读中文错误。
   */
  public async checkForUpdate(opts?: { manual?: boolean }): Promise<UpdateSnapshot> {
    const manual = opts?.manual ?? true;

    if (this.startUpdateInFlight || this.phase === 'downloading' || this.phase === 'restarting') {
      if (!manual) return this.getSnapshot();
      throw new Error('正在下载或安装更新，请稍候');
    }

    return this.runCheckForUpdate(manual);
  }

  private async runCheckForUpdate(manual: boolean): Promise<UpdateSnapshot> {
    if (!this.inFlightCheck) {
      this.phase = 'checking';
      if (manual) this.error = null;
      const task = this.performReleaseCheck().finally(() => {
        if (this.inFlightCheck === task) this.inFlightCheck = null;
      });
      this.inFlightCheck = task;
    }

    try {
      await this.inFlightCheck;
      if (this.phase === 'checking' || (manual && this.phase === 'error')) {
        this.phase = 'idle';
      }
      this.error = null;
      return this.getSnapshot();
    } catch (err) {
      const msg = formatUpdateError(err);
      this.log?.(`[update] 检查更新失败：${msg}`);
      if (manual) {
        this.phase = 'error';
        this.error = msg;
        throw new Error(msg, { cause: err });
      }
      if (this.phase === 'checking') {
        this.phase = 'idle';
      }
      return this.getSnapshot();
    }
  }

  /**
   * 触发一键更新：
   * 1. 单飞互斥 & 安装目录资格检查；
   * 2. 确保有新版且有 Windows 安装包；
   * 3. 活跃任务保护（未传 force 时返回 confirm_active_tasks）；
   * 4. 强制要求并核验 SHA-256 + MZ 可执行头，流式下载至 .part 后原子重命名；
   * 5. 写入 pendingWhatsNew 并经 job-guard --detach-launch 脱离拉起安装器热升级。
   */
  public async startUpdate(opts?: { force?: boolean }): Promise<StartUpdateResult> {
    if (this.startUpdateInFlight || this.phase === 'downloading' || this.phase === 'restarting') {
      throw new Error('正在下载或安装更新，请稍候');
    }

    this.startUpdateInFlight = true;
    try {
      this.selfUpdateSupport = detectSelfUpdateSupport(this.layout.root);
      if (!this.selfUpdateSupport.supported) {
        throw new Error(this.selfUpdateSupport.reason ?? '当前目录不支持自动更新');
      }

      if (!this.getSnapshot().available) {
        await this.runCheckForUpdate(true);
      }

      const release = this.state.latestRelease;
      const cmp = release ? safeCompareSemver(release.version, this.currentVersion) : null;
      if (!release || cmp === null || cmp <= 0) {
        throw new Error('当前已是最新版本');
      }
      if (!release.assetUrl || !release.assetName) {
        throw new Error('该版本暂未提供 Windows 安装包');
      }
      if (!isSafeInstallerFileName(release.assetName)) {
        throw new Error(`安装包文件名不合法：${release.assetName}`);
      }

      const activeTasks = this.countActiveTasks?.() ?? 0;
      if (activeTasks > 0 && !opts?.force) {
        return { status: 'confirm_active_tasks', active_tasks: activeTasks };
      }

      this.phase = 'downloading';
      this.progressPercent = null;
      this.error = null;

      let expectedSha256: string | null;
      try {
        expectedSha256 = await this.resolveExpectedSha256(release);
      } catch (err) {
        const msg = formatUpdateError(err);
        this.phase = 'error';
        this.progressPercent = null;
        this.error = msg;
        throw new Error(msg, { cause: err });
      }

      if (!expectedSha256) {
        const msg = '该版本缺少 SHA-256 校验信息，出于安全保护已拒绝自动更新';
        this.phase = 'error';
        this.progressPercent = null;
        this.error = msg;
        throw new Error(msg);
      }

      let verifiedExePath: string;
      try {
        verifiedExePath = await this.downloadAndVerifyInstaller(release, expectedSha256);
      } catch (err) {
        const msg = formatUpdateError(err);
        this.phase = 'error';
        this.progressPercent = null;
        this.error = msg;
        this.log?.(`[update] 下载或校验更新失败：${msg}`);
        throw new Error(msg, { cause: err });
      }

      const pendingWhatsNew: PendingWhatsNew = {
        fromVersion: this.currentVersion,
        toVersion: release.version,
        notes: release.notes,
        publishedAt: release.publishedAt,
        preparedAt: new Date().toISOString(),
      };
      this.state = await writeUpdateState(this.dataDir, { pendingWhatsNew });
      this.phase = 'restarting';
      this.progressPercent = null;
      this.error = null;

      try {
        await this.launchInstallerFn(verifiedExePath, this.layout.root);
      } catch (err) {
        const msg = `启动更新安装程序失败：${formatUpdateError(err)}`;
        this.state = await writeUpdateState(this.dataDir, { pendingWhatsNew: null }).catch(() => this.state);
        this.phase = 'error';
        this.error = msg;
        this.log?.(`[update] ${msg}`);
        throw new Error(msg, { cause: err });
      }

      this.armRestartTimeout();
      return { status: 'restarting', target_version: release.version };
    } finally {
      this.startUpdateInFlight = false;
    }
  }

  /** 安装器正常会很快停掉本进程；过了时限还活着，说明它中途失败了：退出“重启中”，让用户能重试。 */
  private armRestartTimeout(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.phase !== 'restarting') return;
      this.markUpgradeFailed();
      void writeUpdateState(this.dataDir, { pendingWhatsNew: null }).then(
        (s) => (this.state = s),
        () => undefined,
      );
    }, this.restartTimeoutMs);
    this.restartTimer.unref();
  }

  private markUpgradeFailed(): void {
    this.phase = 'error';
    this.progressPercent = null;
    this.error = UPGRADE_FAILED_MESSAGE;
    this.log?.(`[update] ${UPGRADE_FAILED_MESSAGE}`);
  }

  /** 用户在「已更新到 vX.Y.Z」弹窗点「知道了」后清除待展示标记并清理安装包缓存。 */
  public async dismissWhatsNew(): Promise<UpdateSnapshot> {
    this.state = await writeUpdateState(this.dataDir, { pendingWhatsNew: null });
    await this.cleanupUpdatesDir();
    return this.getSnapshot();
  }

  private async performReleaseCheck(): Promise<void> {
    const url = `${this.apiBaseUrl}/repos/${this.repo}/releases/latest`;
    const text = await this.withSafeFetch(
      url,
      {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `let-me-see-see/${this.currentVersion}`,
        },
      },
      this.requestTimeoutMs,
      async (res, signal) => {
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          if (res.status === 403 || res.status === 429) {
            throw new Error(`GitHub 接口请求频率受限，请稍后再试（HTTP ${res.status}）`);
          }
          if (res.status === 404) {
            throw new Error('未找到已发布的正式版本（HTTP 404）');
          }
          throw new Error(`检查更新失败（HTTP ${res.status}）`);
        }
        return readResponseTextBounded(res, MAX_METADATA_BYTES, signal);
      },
    );
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch (err) {
      throw new Error('GitHub Release 响应不是合法的 JSON', { cause: err });
    }
    if (!isPlainObject(raw)) {
      throw new Error('GitHub Release 响应结构不合法');
    }

    const nowIso = new Date().toISOString();
    if (raw.draft === true || raw.prerelease === true) {
      this.state = await writeUpdateState(this.dataDir, {
        lastCheckedAt: nowIso,
        latestRelease: null,
      });
      return;
    }

    const tagName = typeof raw.tag_name === 'string' ? raw.tag_name.trim() : '';
    const parsedTag = parseSemver(tagName);
    if (!tagName || !parsedTag) {
      throw new Error(`GitHub Release 版本标签不合法：${JSON.stringify(raw.tag_name)}`);
    }

    const notes =
      typeof raw.body === 'string' ? raw.body.replace(/\r\n?/g, '\n').slice(0, MAX_RELEASE_NOTES_CHARS) : '';
    const publishedAt =
      typeof raw.published_at === 'string' && raw.published_at.trim() !== '' ? raw.published_at.trim() : null;
    const rawHtmlUrl = typeof raw.html_url === 'string' ? raw.html_url.trim() : '';
    const htmlUrl = this.sanitizeHtmlUrl(
      rawHtmlUrl || `https://github.com/${this.repo}/releases/tag/${encodeURIComponent(tagName)}`,
    );

    const assets = Array.isArray(raw.assets) ? raw.assets.filter(isPlainObject) : [];
    const primaryAsset = assets.find(
      (a) =>
        typeof a.name === 'string' &&
        typeof a.browser_download_url === 'string' &&
        /^lmss-setup-.*-win-x64\.exe$/i.test(a.name),
    );
    const fallbackAsset = assets.find(
      (a) =>
        typeof a.name === 'string' &&
        typeof a.browser_download_url === 'string' &&
        /^lmss-setup.*\.exe$/i.test(a.name),
    );
    const picked = primaryAsset ?? fallbackAsset ?? null;

    let assetName: string | null = null;
    let assetUrl: string | null = null;
    let assetSize: number | null = null;
    let assetSha256: string | null = null;
    let sha256AssetUrl: string | null = null;

    if (picked && typeof picked.name === 'string' && typeof picked.browser_download_url === 'string') {
      assetName = picked.name.trim();
      assetUrl = picked.browser_download_url.trim();
      assetSize =
        typeof picked.size === 'number' && Number.isFinite(picked.size) && picked.size >= 0
          ? Math.trunc(picked.size)
          : null;
      assetSha256 = extractDigestSha256(picked.digest);

      const expectedShaFileName = `${assetName.toLowerCase()}.sha256`;
      const shaAsset = assets.find(
        (a) =>
          typeof a.name === 'string' &&
          a.name.trim().toLowerCase() === expectedShaFileName &&
          typeof a.browser_download_url === 'string' &&
          a.browser_download_url.trim() !== '',
      );
      if (shaAsset && typeof shaAsset.browser_download_url === 'string') {
        sha256AssetUrl = shaAsset.browser_download_url.trim();
      }
    }

    const latestRelease: CachedReleaseInfo = {
      version: parsedTag.version,
      tagName,
      notes,
      publishedAt,
      htmlUrl,
      assetName,
      assetUrl,
      assetSize,
      assetSha256,
      sha256AssetUrl,
    };

    this.state = await writeUpdateState(this.dataDir, {
      lastCheckedAt: nowIso,
      latestRelease,
    });
  }

  private sanitizeHtmlUrl(candidate: string): string {
    try {
      const u = assertAllowedUpdateUrl(candidate, this.allowLoopbackHttp);
      return u.toString();
    } catch {
      return `https://github.com/${this.repo}/releases`;
    }
  }

  private async resolveExpectedSha256(release: CachedReleaseInfo): Promise<string | null> {
    if (release.assetSha256 && /^[0-9a-f]{64}$/i.test(release.assetSha256)) {
      return release.assetSha256.toLowerCase();
    }
    if (!release.sha256AssetUrl) {
      return null;
    }

    return this.withSafeFetch(
      release.sha256AssetUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'application/octet-stream, text/plain, */*',
          'User-Agent': `let-me-see-see/${this.currentVersion}`,
        },
      },
      this.requestTimeoutMs,
      async (res, signal) => {
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          return null;
        }
        const text = await readResponseTextBounded(res, 64 * 1024, signal);
        return extractTextSha256(text);
      },
    );
  }

  private async downloadAndVerifyInstaller(release: CachedReleaseInfo, expectedSha256: string): Promise<string> {
    if (!release.assetUrl || !release.assetName) {
      throw new Error('该版本暂未提供 Windows 安装包');
    }

    this.phase = 'downloading';
    this.progressPercent = 0;
    this.error = null;

    const updatesDir = resolveDataFiles(this.dataDir).updatesDir;
    await fs.mkdir(updatesDir, { recursive: true });
    const finalExePath = path.join(updatesDir, release.assetName);
    const partPath = `${finalExePath}.part`;
    await fs.rm(partPath, { force: true }).catch(() => undefined);

    try {
      await this.withSafeFetch(
        release.assetUrl,
        {
          method: 'GET',
          headers: {
            Accept: 'application/octet-stream',
            'User-Agent': `let-me-see-see/${this.currentVersion}`,
          },
        },
        this.downloadTimeoutMs,
        async (res, signal) => {
          if (!res.ok) {
            await res.body?.cancel().catch(() => undefined);
            throw new Error(`下载安装包失败（HTTP ${res.status}）`);
          }

          const clHeader = res.headers.get('content-length');
          const parsedCl = clHeader && /^\d+$/.test(clHeader.trim()) ? Number(clHeader.trim()) : null;
          if (parsedCl !== null && parsedCl > MAX_INSTALLER_BYTES) {
            await res.body?.cancel().catch(() => undefined);
            throw new Error('安装包体积超出 150 MB 安全上限，已中止更新');
          }

          const totalBytes =
            parsedCl !== null && parsedCl > 0
              ? parsedCl
              : release.assetSize !== null && release.assetSize > 0
                ? release.assetSize
                : null;

          const hash = createHash('sha256');
          let receivedBytes = 0;
          const magicBytes: number[] = [];
          let magicVerified = false;

          const fh = await fs.open(partPath, 'w');
          let fhClosed = false;
          try {
            const consumeChunk = async (chunk: Uint8Array) => {
              if (chunk.byteLength === 0) return;
              receivedBytes += chunk.byteLength;
              if (receivedBytes > MAX_INSTALLER_BYTES) {
                throw new Error('安装包体积超出 150 MB 安全上限，已中止更新');
              }
              if (!magicVerified) {
                for (let i = 0; i < chunk.byteLength && magicBytes.length < 2; i++) {
                  magicBytes.push(chunk[i]!);
                }
                if (magicBytes.length >= 2) {
                  if (magicBytes[0] !== 0x4d || magicBytes[1] !== 0x5a) {
                    throw new Error('下载的文件不是有效的 Windows 安装程序（缺少 MZ 头），已中止更新');
                  }
                  magicVerified = true;
                }
              }
              await fh.write(chunk);
              hash.update(chunk);
              if (totalBytes !== null && totalBytes > 0) {
                this.progressPercent = Math.min(99, Math.floor((receivedBytes * 100) / totalBytes));
              }
            };

            if (res.body) {
              const reader = res.body.getReader();
              let streamCompleted = false;
              try {
                for (;;) {
                  const { done, value } = await readChunkWithSignal(reader, signal);
                  if (done) {
                    streamCompleted = true;
                    break;
                  }
                  if (value) await consumeChunk(value);
                }
              } finally {
                if (!streamCompleted) {
                  await reader.cancel().catch(() => undefined);
                }
                reader.releaseLock();
              }
            } else {
              const buf = new Uint8Array(await raceSignal(signal, () => res.arrayBuffer()));
              await consumeChunk(buf);
            }

            if (!magicVerified) {
              throw new Error('下载的文件不是有效的 Windows 安装程序（缺少 MZ 头），已中止更新');
            }

            await fh.sync();
            await fh.close();
            fhClosed = true;
          } finally {
            if (!fhClosed) {
              await fh.close().catch(() => undefined);
            }
          }

          const actualSha256 = hash.digest('hex').toLowerCase();
          if (actualSha256 !== expectedSha256.toLowerCase()) {
            throw new Error('安装包 SHA-256 校验未通过，已中止更新');
          }
        },
      );
    } catch (err) {
      await fs.rm(partPath, { force: true }).catch(() => undefined);
      throw err;
    }

    await renameReplaceWithRetry(partPath, finalExePath);
    this.progressPercent = 100;
    return finalExePath;
  }

  /**
   * 带全周期超时（覆盖连接、重定向与响应体流读取全过程）、逐跳重定向白名单校验与最终 res.url 复核的安全请求封装。
   * 超时通过 signal 传播给 fetch 与流读取器，确保内层文件句柄与 reader 完整释放后再退出外层清理。
   */
  private async withSafeFetch<T>(
    initialUrl: string,
    init: RequestInit,
    timeoutMs: number,
    consume: (res: Response, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    assertAllowedUpdateUrl(initialUrl, this.allowLoopbackHttp);

    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, timeoutMs);
    timer.unref();

    try {
      let currentUrl = initialUrl;
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        assertAllowedUpdateUrl(currentUrl, this.allowLoopbackHttp);
        const res = await raceSignal(ac.signal, () =>
          this.fetchFn(currentUrl, {
            ...init,
            redirect: 'manual',
            signal: ac.signal,
          }),
        );

        if (res.url) {
          assertAllowedUpdateUrl(res.url, this.allowLoopbackHttp);
        }

        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          await res.body?.cancel().catch(() => undefined);
          if (!location) {
            throw new Error(`更新请求重定向缺少目标地址（HTTP ${res.status}）`);
          }
          if (hop === MAX_REDIRECT_HOPS) {
            throw new Error('更新请求重定向次数过多');
          }
          const nextUrl = new URL(location, currentUrl).toString();
          assertAllowedUpdateUrl(nextUrl, this.allowLoopbackHttp);
          currentUrl = nextUrl;
          continue;
        }

        return await consume(res, ac.signal);
      }
      throw new Error('更新请求重定向次数过多');
    } catch (err) {
      if (timedOut || ac.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new Error('连接 GitHub 更新服务超时，请检查网络后重试', { cause: err });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async cleanupUpdatesDir(): Promise<void> {
    if (this.phase === 'downloading' || this.phase === 'restarting') return;
    const updatesDir = resolveDataFiles(this.dataDir).updatesDir;
    try {
      const entries = await fs.readdir(updatesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        await fs.rm(path.join(updatesDir, entry.name), { force: true }).catch(() => undefined);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    }
  }
}

function raceSignal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error('连接 GitHub 更新服务超时，请检查网络后重试'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error('连接 GitHub 更新服务超时，请检查网络后重试'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    fn().then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function readChunkWithSignal<T>(
  reader: { read(): Promise<T> },
  signal: AbortSignal,
): Promise<T> {
  return raceSignal(signal, () => reader.read());
}

async function readResponseTextBounded(res: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (!res.body) {
    const text = signal ? await raceSignal(signal, () => res.text()) : await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('响应内容超出安全体积上限');
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let streamCompleted = false;
  try {
    for (;;) {
      const { done, value } = signal ? await readChunkWithSignal(reader, signal) : await reader.read();
      if (done) {
        streamCompleted = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error('响应内容超出安全体积上限');
      }
      chunks.push(value);
    }
  } finally {
    if (!streamCompleted) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function formatUpdateError(err: unknown): string {
  if (err instanceof Error && err.message.trim() !== '') {
    return err.message;
  }
  return String(err);
}
