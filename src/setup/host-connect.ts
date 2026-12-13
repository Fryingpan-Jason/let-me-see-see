// Layer 5：三家主控 MCP 接入状态探测、备份轮转（最多 10 份）、符号链接保护、SHA256 乐观并发写盘与官方 CLI 优先执行器。
// 允许导入：node:crypto、node:fs/promises、node:path、../shared/harnesses.js、../shared/paths.js、
//           ../infra/atomic-fs.js、../infra/win-host.js、../infra/win-process.js、../infra/agy-plugin.js、./mcp-config-edit.js。

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HOST_IDS, HOSTS, type HarnessId, type HostId } from '../shared/harnesses.js';
import { resolveDataFiles } from '../shared/paths.js';
import { enqueueFileOp, fileQueueKey, writeFileAtomicUnqueued } from '../infra/atomic-fs.js';
import { runOfficialCli, type OfficialCliRunner } from '../infra/win-host.js';
import { detectHarnessExe, type InstallLayout } from '../infra/win-process.js';
import { agyGeminiDir, isAgyHostDetected } from '../infra/agy-plugin.js';
import {
  buildAgyConnectSnippet,
  buildCodexConnectSnippet,
  classifyCodexTomlConfig,
  classifyJsonMcpConfig,
  removeCodexMcpLmss,
  removeJsonMcpLmss,
  stripCodexManagedBlock,
  upsertCodexMcpLmss,
  upsertJsonMcpLmss,
  type HostConnectStatus,
  type McpExpectedTarget,
} from './mcp-config-edit.js';

export type { HostConnectStatus } from './mcp-config-edit.js';

export type HostConnectOp = 'connect' | 'update' | 'remove';

export interface HostConnectContext {
  dataDir: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  layout: InstallLayout;
  cliRunner?: OfficialCliRunner;
}

export interface InspectedHostDetail {
  id: HostId;
  name: string;
  setupLabel: string;
  detected: boolean;
  cliAvailable: boolean;
  canAutoConnect: boolean;
  mcpConfigured: boolean;
  status: HostConnectStatus;
  statusDetail?: string;
  method: string;
  configPath: string;
  configExists: boolean;
  configSha256: string | null;
  connectHint: { kind: 'command' | 'snippet'; text: string };
}

export interface HostApplyResult {
  host: HostId;
  label: string;
  op: HostConnectOp;
  ok: boolean;
  via?: 'cli' | 'file';
  configPath: string;
  backupPath?: string;
  error?: string;
}

const MAX_BACKUPS_PER_HOST = 10;
let lastBackupEpochMs = 0;

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readFileBytesOrNull(filePath: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function nextBackupTimestamp(): string {
  let now = Date.now();
  if (now <= lastBackupEpochMs) {
    now = lastBackupEpochMs + 1;
  }
  lastBackupEpochMs = now;
  return new Date(now).toISOString().replace(/[-:.]/g, '');
}

/**
 * 将已存在的主控原配置文件字节备份至 <hostBackupsDir>/<host>/<YYYYMMDDTHHmmssSSS>Z-<basename>，
 * 并自动清理超出最近 10 份的更早备份。
 */
export async function backupHostConfigBytes(
  hostBackupsDir: string,
  host: HostId,
  configPath: string,
  originalBytes: Buffer,
): Promise<string> {
  const dir = path.join(hostBackupsDir, host);
  await fs.mkdir(dir, { recursive: true });
  const base = path.basename(configPath);
  const fileName = `${nextBackupTimestamp()}-${base}`;
  const fullPath = path.join(dir, fileName);
  await fs.writeFile(fullPath, originalBytes);

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const files = entries
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
    if (files.length > MAX_BACKUPS_PER_HOST) {
      const toDelete = files.slice(0, files.length - MAX_BACKUPS_PER_HOST);
      await Promise.all(
        toDelete.map((name) => fs.rm(path.join(dir, name), { force: true }).catch(() => undefined)),
      );
    }
  } catch {
    /* 清理旧备份失败不影响本次备份落盘 */
  }
  return fullPath;
}

/** 解析真实目标文件路径以保护用户的 dotfiles 符号链接。文件不存在时解析父目录真身。 */
async function resolveWritableTargetPath(configPath: string): Promise<string> {
  try {
    return await fs.realpath(configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const parentDir = path.dirname(configPath);
  await fs.mkdir(parentDir, { recursive: true });
  const realParent = await fs.realpath(parentDir);
  return path.join(realParent, path.basename(configPath));
}

function expectedFromLayout(layout: InstallLayout): McpExpectedTarget {
  return { nodeExe: layout.nodeExe, mcpEntryJs: layout.mcpEntryJs };
}

type HostInspectorFn = (
  ctx: HostConnectContext,
  detectedByHarness: ReadonlyMap<HarnessId, { found: true; exe: string } | { found: false; error: string }>,
) => Promise<InspectedHostDetail>;

const HOST_INSPECTORS: Readonly<Record<HostId, HostInspectorFn>> = {
  claude: async (ctx, detectedByHarness) => {
    const configPath = path.join(ctx.homeDir, '.claude.json');
    const cliAvailable = detectedByHarness.get('claude')?.found ?? false;
    const buf = await readFileBytesOrNull(configPath);
    const configExists = buf !== null;
    const detected = cliAvailable || configExists;
    const expected = expectedFromLayout(ctx.layout);
    const cls = classifyJsonMcpConfig(buf ? buf.toString('utf8') : null, expected);
    const status: HostConnectStatus = detected ? cls.status : 'not_detected';
    const canAutoConnect =
      detected && cliAvailable && status !== 'unreadable' && status !== 'conflict_manual';

    let statusDetail = cls.reason;
    if (!detected) {
      statusDetail = '本机未检测到 Claude Code';
    } else if (!cliAvailable) {
      statusDetail = '未检测到 claude.exe，无法自动写入，请使用手动命令接入';
    }

    return {
      id: 'claude',
      name: HOSTS.claude.displayName,
      setupLabel: HOSTS.claude.setupLabel,
      detected,
      cliAvailable,
      canAutoConnect,
      mcpConfigured: cls.mcpConfigured,
      status,
      ...(statusDetail ? { statusDetail } : {}),
      method: 'claude-cli',
      configPath,
      configExists,
      configSha256: buf ? sha256Hex(buf) : null,
      connectHint: {
        kind: 'command',
        text: `claude mcp add -s user lmss -- "${ctx.layout.nodeExe}" "${ctx.layout.mcpEntryJs}"`,
      },
    };
  },

  codex: async (ctx, detectedByHarness) => {
    const codexDir = path.join(ctx.homeDir, '.codex');
    const configPath = path.join(codexDir, 'config.toml');
    const cliAvailable = detectedByHarness.get('codex')?.found ?? false;
    const [dirExists, buf] = await Promise.all([
      pathExists(codexDir),
      readFileBytesOrNull(configPath),
    ]);
    const configExists = buf !== null;
    const detected = cliAvailable || dirExists;
    const expected = expectedFromLayout(ctx.layout);
    const cls = classifyCodexTomlConfig(buf ? buf.toString('utf8') : null, expected);
    const status: HostConnectStatus = detected ? cls.status : 'not_detected';
    const canAutoConnect =
      detected &&
      status !== 'unreadable' &&
      status !== 'connected_manual' &&
      status !== 'conflict_manual';

    let statusDetail = cls.reason;
    if (!detected) {
      statusDetail = '本机未检测到 Codex';
    } else if (status === 'connected_manual') {
      statusDetail = '已检测到手写的 [mcp_servers.lmss] 配置，保留原样不作修改';
    }

    return {
      id: 'codex',
      name: HOSTS.codex.displayName,
      setupLabel: HOSTS.codex.setupLabel,
      detected,
      cliAvailable,
      canAutoConnect,
      mcpConfigured: cls.mcpConfigured,
      status,
      ...(statusDetail ? { statusDetail } : {}),
      method: 'codex-toml',
      configPath,
      configExists,
      configSha256: buf ? sha256Hex(buf) : null,
      connectHint: {
        kind: 'snippet',
        text: buildCodexConnectSnippet(ctx.layout.nodeExe, ctx.layout.mcpEntryJs),
      },
    };
  },

  antigravity: async (ctx, detectedByHarness) => {
    const geminiDir = agyGeminiDir(ctx.env, ctx.homeDir);
    const configPath = path.join(geminiDir, 'config', 'mcp_config.json');
    const cliAvailable = detectedByHarness.get('agy')?.found ?? false;
    const detected = isAgyHostDetected(ctx.env, ctx.homeDir);
    const buf = detected ? await readFileBytesOrNull(configPath) : null;
    const configExists = buf !== null;
    const expected = expectedFromLayout(ctx.layout);
    const cls = classifyJsonMcpConfig(buf ? buf.toString('utf8') : null, expected);
    const status: HostConnectStatus = detected ? cls.status : 'not_detected';
    const canAutoConnect =
      detected && status !== 'unreadable' && status !== 'conflict_manual';

    let statusDetail = cls.reason;
    if (!detected) {
      statusDetail = '本机未检测到 Antigravity（缺少 ~/.gemini 目录）';
    }

    return {
      id: 'antigravity',
      name: HOSTS.antigravity.displayName,
      setupLabel: HOSTS.antigravity.setupLabel,
      detected,
      cliAvailable,
      canAutoConnect,
      mcpConfigured: cls.mcpConfigured,
      status,
      ...(statusDetail ? { statusDetail } : {}),
      method: cliAvailable ? 'agy-cli' : 'agy-json',
      configPath,
      configExists,
      configSha256: buf ? sha256Hex(buf) : null,
      connectHint: {
        kind: 'snippet',
        text: buildAgyConnectSnippet(ctx.layout.nodeExe, ctx.layout.mcpEntryJs),
      },
    };
  },
};

/** 纯只读探测全部三家主控的接入状态与文件指纹摘要。 */
export async function inspectAllHosts(
  ctx: HostConnectContext,
  detectedByHarness?: ReadonlyMap<HarnessId, { found: true; exe: string } | { found: false; error: string }>,
): Promise<InspectedHostDetail[]> {
  const harnessMap =
    detectedByHarness ??
    new Map<HarnessId, { found: true; exe: string } | { found: false; error: string }>([
      ['claude', detectHarnessExe('claude', ctx.env)],
      ['codex', detectHarnessExe('codex', ctx.env)],
      ['agy', detectHarnessExe('agy', ctx.env)],
    ]);

  return Promise.all(HOST_IDS.map((hostId) => HOST_INSPECTORS[hostId](ctx, harnessMap)));
}

/** 计算 SetupReport 的确定性状态指纹（用于 applySetup 乐观并发校验）。 */
export function computeSetupFingerprint(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

type HostExecutorFn = (op: HostConnectOp, ctx: HostConnectContext) => Promise<HostApplyResult>;

const HOST_EXECUTORS: Readonly<Record<HostId, HostExecutorFn>> = {
  claude: async (op, ctx) => {
    const label = HOSTS.claude.setupLabel;
    const configPath = path.join(ctx.homeDir, '.claude.json');
    const expected = expectedFromLayout(ctx.layout);
    const cliRunner = ctx.cliRunner ?? runOfficialCli;

    const claudeDetected = detectHarnessExe('claude', ctx.env);
    if (!claudeDetected.found) {
      return {
        host: 'claude',
        label,
        op,
        ok: false,
        configPath,
        error: '本机未检测到 claude.exe，无法自动配置 Claude Code',
      };
    }

    const preBuf = await readFileBytesOrNull(configPath);
    const preCls = classifyJsonMcpConfig(preBuf ? preBuf.toString('utf8') : null, expected);
    if (preCls.status === 'unreadable' || preCls.status === 'conflict_manual') {
      return {
        host: 'claude',
        label,
        op,
        ok: false,
        configPath,
        error: preCls.reason ?? `~/.claude.json 处于 ${preCls.status} 状态，已拒绝修改`,
      };
    }

    if (op === 'remove') {
      if (preCls.status === 'not_connected') {
        return { host: 'claude', label, op, ok: true, via: 'cli', configPath };
      }
      const remRes = await cliRunner(
        claudeDetected.exe,
        ['mcp', 'remove', '-s', 'user', 'lmss'],
        { env: ctx.env },
      );
      const afterBuf = await readFileBytesOrNull(configPath);
      const afterCls = classifyJsonMcpConfig(afterBuf ? afterBuf.toString('utf8') : null, expected);
      if (afterCls.status !== 'not_connected') {
        return {
          host: 'claude',
          label,
          op,
          ok: false,
          via: 'cli',
          configPath,
          error:
            remRes.stderr.trim() ||
            remRes.stdout.trim() ||
            `claude mcp remove 后复核状态仍为 ${afterCls.status}`,
        };
      }
      return { host: 'claude', label, op, ok: true, via: 'cli', configPath };
    }

    // connect / update：先尝试 remove（忽略失败），再 add，绝不直接写或备份 ~/.claude.json
    await cliRunner(claudeDetected.exe, ['mcp', 'remove', '-s', 'user', 'lmss'], {
      env: ctx.env,
    }).catch(() => undefined);

    const addRes = await cliRunner(
      claudeDetected.exe,
      ['mcp', 'add', '-s', 'user', 'lmss', '--', ctx.layout.nodeExe, ctx.layout.mcpEntryJs],
      { env: ctx.env },
    );
    if (addRes.code !== 0) {
      return {
        host: 'claude',
        label,
        op,
        ok: false,
        via: 'cli',
        configPath,
        error:
          addRes.stderr.trim() ||
          addRes.stdout.trim() ||
          `claude mcp add 失败（退出码 ${addRes.code}）`,
      };
    }

    const afterBuf = await readFileBytesOrNull(configPath);
    const afterCls = classifyJsonMcpConfig(afterBuf ? afterBuf.toString('utf8') : null, expected);
    if (afterCls.status !== 'connected') {
      return {
        host: 'claude',
        label,
        op,
        ok: false,
        via: 'cli',
        configPath,
        error: `claude mcp add 执行后复核 ~/.claude.json 状态未就绪（${afterCls.status}）`,
      };
    }
    return { host: 'claude', label, op, ok: true, via: 'cli', configPath };
  },

  codex: async (op, ctx) => {
    const label = HOSTS.codex.setupLabel;
    const codexDir = path.join(ctx.homeDir, '.codex');
    const configPath = path.join(codexDir, 'config.toml');
    const expected = expectedFromLayout(ctx.layout);
    const backupsDir = resolveDataFiles(ctx.dataDir).hostBackupsDir;

    const codexDetected = detectHarnessExe('codex', ctx.env).found || (await pathExists(codexDir));
    if (!codexDetected) {
      return {
        host: 'codex',
        label,
        op,
        ok: false,
        configPath,
        error: '本机未检测到 Codex（无 codex.exe 且无 ~/.codex 目录）',
      };
    }

    return enqueueFileOp(fileQueueKey(configPath), async () => {
      try {
        const existsBefore = await pathExists(configPath);
        if (!existsBefore && op === 'remove') {
          return { host: 'codex', label, op, ok: true, via: 'file', configPath };
        }

        const targetPath = await resolveWritableTargetPath(configPath);
        const origBuf = await readFileBytesOrNull(targetPath);
        const origHash = origBuf ? sha256Hex(origBuf) : null;
        const origText = origBuf ? origBuf.toString('utf8') : null;

        const preCls = classifyCodexTomlConfig(origText, expected);
        if (
          preCls.status === 'unreadable' ||
          preCls.status === 'connected_manual' ||
          preCls.status === 'conflict_manual'
        ) {
          return {
            host: 'codex',
            label,
            op,
            ok: false,
            configPath,
            error: preCls.reason ?? `config.toml 处于 ${preCls.status} 状态，已拒绝修改`,
          };
        }

        if (op === 'remove' && preCls.status === 'not_connected') {
          return { host: 'codex', label, op, ok: true, via: 'file', configPath };
        }

        const nextText =
          op === 'remove'
            ? removeCodexMcpLmss(origText, expected)
            : upsertCodexMcpLmss(origText, expected);
        if (nextText === null || nextText === origText) {
          return { host: 'codex', label, op, ok: true, via: 'file', configPath };
        }

        // 写前内存自检：剥离标记段后必须逐字节相等
        const baselineStripped = Buffer.from(stripCodexManagedBlock(origText ?? ''), 'utf8');
        const nextStripped = Buffer.from(stripCodexManagedBlock(nextText), 'utf8');
        if (Buffer.compare(baselineStripped, nextStripped) !== 0) {
          throw new Error('内部安全断言失败：Codex TOML 剥离标记段前后字节不一致，已中止写盘');
        }

        let backupPath: string | undefined;
        if (origBuf !== null) {
          backupPath = await backupHostConfigBytes(backupsDir, 'codex', configPath, origBuf);
        }

        // 写回前乐观并发 SHA256 重校验
        const checkBuf = await readFileBytesOrNull(targetPath);
        const checkHash = checkBuf ? sha256Hex(checkBuf) : null;
        if (checkHash !== origHash) {
          throw new Error('写入前检测到 config.toml 已被外部进程并发修改，已中止覆盖');
        }

        await writeFileAtomicUnqueued(targetPath, nextText);

        // 写后回读强制断言：剥离标记段后的剩余字节与原文件剥离标记段后的字节逐字节相等，且目标状态生效
        const afterBuf = await fs.readFile(targetPath);
        const afterText = afterBuf.toString('utf8');
        const afterStripped = Buffer.from(stripCodexManagedBlock(afterText), 'utf8');
        if (Buffer.compare(baselineStripped, afterStripped) !== 0) {
          throw new Error('写后回读校验失败：Codex TOML 非受管区域字节不一致');
        }
        const expectedStatus: HostConnectStatus = op === 'remove' ? 'not_connected' : 'connected';
        const afterCls = classifyCodexTomlConfig(afterText, expected);
        if (afterCls.status !== expectedStatus) {
          throw new Error(`写后回读状态异常：期望 ${expectedStatus}，实际 ${afterCls.status}`);
        }

        return {
          host: 'codex',
          label,
          op,
          ok: true,
          via: 'file',
          configPath,
          ...(backupPath ? { backupPath } : {}),
        };
      } catch (err) {
        return {
          host: 'codex',
          label,
          op,
          ok: false,
          via: 'file',
          configPath,
          error: (err as Error).message,
        };
      }
    });
  },

  antigravity: async (op, ctx) => {
    const label = HOSTS.antigravity.setupLabel;
    const geminiDir = agyGeminiDir(ctx.env, ctx.homeDir);
    const configPath = path.join(geminiDir, 'config', 'mcp_config.json');
    const expected = expectedFromLayout(ctx.layout);
    const backupsDir = resolveDataFiles(ctx.dataDir).hostBackupsDir;
    const cliRunner = ctx.cliRunner ?? runOfficialCli;

    if (!isAgyHostDetected(ctx.env, ctx.homeDir)) {
      return {
        host: 'antigravity',
        label,
        op,
        ok: false,
        configPath,
        error: '本机未检测到 Antigravity（缺少 ~/.gemini 目录），已拒绝创建配置',
      };
    }

    return enqueueFileOp(fileQueueKey(configPath), async () => {
      try {
        const existsBefore = await pathExists(configPath);
        if (!existsBefore && op === 'remove') {
          return { host: 'antigravity', label, op, ok: true, via: 'file', configPath };
        }

        const origBuf = existsBefore ? await readFileBytesOrNull(configPath) : null;
        const origText = origBuf ? origBuf.toString('utf8') : null;
        const preCls = classifyJsonMcpConfig(origText, expected);
        if (preCls.status === 'unreadable' || preCls.status === 'conflict_manual') {
          return {
            host: 'antigravity',
            label,
            op,
            ok: false,
            configPath,
            error: preCls.reason ?? `mcp_config.json 处于 ${preCls.status} 状态，已拒绝修改`,
          };
        }

        if (op === 'remove' && preCls.status === 'not_connected') {
          return { host: 'antigravity', label, op, ok: true, via: 'file', configPath };
        }

        let backupPath: string | undefined;
        if (origBuf !== null) {
          backupPath = await backupHostConfigBytes(backupsDir, 'antigravity', configPath, origBuf);
        }

        const expectedStatus: HostConnectStatus = op === 'remove' ? 'not_connected' : 'connected';
        const agyDetected = detectHarnessExe('agy', ctx.env);

        // 1. 若探测到 agy.exe，优先调官方 CLI 并回读核对
        if (agyDetected.found) {
          if (op === 'update') {
            await cliRunner(agyDetected.exe, ['mcp', 'remove', 'lmss'], { env: ctx.env }).catch(
              () => undefined,
            );
          }
          const cliArgs =
            op === 'remove'
              ? ['mcp', 'remove', 'lmss']
              : ['mcp', 'add', 'lmss', '--', ctx.layout.nodeExe, ctx.layout.mcpEntryJs];
          const cliRes = await cliRunner(agyDetected.exe, cliArgs, { env: ctx.env });
          if (cliRes.code === 0) {
            const afterCliBuf = await readFileBytesOrNull(configPath);
            const afterCliCls = classifyJsonMcpConfig(
              afterCliBuf ? afterCliBuf.toString('utf8') : null,
              expected,
            );
            if (afterCliCls.status === expectedStatus) {
              return {
                host: 'antigravity',
                label,
                op,
                ok: true,
                via: 'cli',
                configPath,
                ...(backupPath ? { backupPath } : {}),
              };
            }
          }
        }

        // 2. 未装 agy.exe 或 CLI 未能达成期望状态：只要当前 JSON 仍可安全解析且无冲突，走保格式 JSON 原子写回退
        const targetPath = await resolveWritableTargetPath(configPath);
        const curBuf = await readFileBytesOrNull(targetPath);
        const curHash = curBuf ? sha256Hex(curBuf) : null;
        const curText = curBuf ? curBuf.toString('utf8') : null;
        const curCls = classifyJsonMcpConfig(curText, expected);
        if (curCls.status === 'unreadable' || curCls.status === 'conflict_manual') {
          throw new Error(curCls.reason ?? `mcp_config.json 处于 ${curCls.status} 状态，已拒绝回退覆盖`);
        }

        const nextText =
          op === 'remove'
            ? removeJsonMcpLmss(curText, expected)
            : upsertJsonMcpLmss(curText, expected, { slashPaths: true });

        if (nextText !== null && nextText !== curText) {
          const checkBuf = await readFileBytesOrNull(targetPath);
          const checkHash = checkBuf ? sha256Hex(checkBuf) : null;
          if (checkHash !== curHash) {
            throw new Error('写入前检测到 mcp_config.json 已被外部进程并发修改，已中止覆盖');
          }
          await writeFileAtomicUnqueued(targetPath, nextText);
        }

        const finalBuf = await readFileBytesOrNull(targetPath);
        const finalCls = classifyJsonMcpConfig(finalBuf ? finalBuf.toString('utf8') : null, expected);
        if (finalCls.status !== expectedStatus) {
          throw new Error(`写后回读状态异常：期望 ${expectedStatus}，实际 ${finalCls.status}`);
        }

        return {
          host: 'antigravity',
          label,
          op,
          ok: true,
          via: 'file',
          configPath,
          ...(backupPath ? { backupPath } : {}),
        };
      } catch (err) {
        return {
          host: 'antigravity',
          label,
          op,
          ok: false,
          via: 'file',
          configPath,
          error: (err as Error).message,
        };
      }
    });
  },
};

/** 对单家主控执行 connect / update / remove（内部捕获错误为 ok:false，不抛未捕获异常）。 */
export async function applyHostConnect(
  host: HostId,
  op: HostConnectOp,
  ctx: HostConnectContext,
): Promise<HostApplyResult> {
  return HOST_EXECUTORS[host](op, ctx);
}
