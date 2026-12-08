// 蓝图 #9 · Layer 1：轻量跑一次 git status，补抓工具事件没报出来的改动（如 Codex 用 PowerShell 直接写文件）。
// 允许导入：node:child_process、node:fs/promises、../shared/paths.js。
//
// 3 秒超时；非 git 仓库、没装 git、超时一律安静返回 []（这只是“可能冲突”的辅助信号，绝不影响主流程）。

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { normalizeWinPath } from '../shared/paths.js';

const GIT_TIMEOUT_MS = 3000;

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) =>
      resolve(err ? null : stdout),
    );
  });
}

/** 返回 cwd 所在 git 仓库里所有“已改动 / 新增 / 删除 / 未跟踪”文件的规范化绝对路径。 */
export async function snapshotModifiedFiles(cwd: string): Promise<string[]> {
  const top = (await git(cwd, ['rev-parse', '--show-toplevel']))?.trim();
  if (!top) return [];
  const out = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (out === null) return [];
  return parsePorcelainZ(out).map((rel) => normalizeWinPath(`${top}/${rel}`));
}

/** 文件指纹（修改时间 + 大小）：识别“本来就脏的文件又被改了”。读不到返回空串。 */
export async function fileStamp(file: string): Promise<string> {
  try {
    const s = await fs.stat(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}

/**
 * 解析 `git status --porcelain=v1 -z`：每条为 "XY<空格>路径\0"；重命名 / 复制（X 或 Y 为 R / C）后面还跟一个
 * "原路径\0"，需要跳过。只返回改动后的路径。
 */
export function parsePorcelainZ(out: string): string[] {
  const tokens = out.split('\0');
  const files: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.length < 4) continue;
    const xy = t.slice(0, 2);
    files.push(t.slice(3));
    if (xy.includes('R') || xy.includes('C')) i += 1;
  }
  return files;
}
