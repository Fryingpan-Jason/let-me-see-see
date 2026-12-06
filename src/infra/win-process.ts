// 蓝图 #8 · Layer 1：在 Windows 上找到三家真正的 .exe（绝不误启 .cmd/.bat/.ps1，也不经 Scoop 转发壳），
// 以及（S5/S6）安全弹出原生终端与打开浏览器。
// 允许导入：node:child_process、node:fs、node:path、../shared/types.js。
//
// S4 只实现 resolveRealExe 及其辅助；spawnDetachedDaemonViaGuard / launchAttachTerminal / openUrlInBrowser 留到 S5/S6。

import fs from 'node:fs';
import path from 'node:path';
import type { HarnessType } from '../shared/types.js';

/** 仅读取的环境变量（绝不修改 process.env）。参数化只为测试注入。 */
export interface ExeLookupEnv {
  PATH?: string | undefined;
  Path?: string | undefined;
  USERPROFILE?: string | undefined;
}

export class ExeNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExeNotFoundError';
  }
}

/** Codex 原生程序在 npm 全局包内的相对位置（@openai/codex@0.174.0 实测）。 */
const CODEX_NATIVE_SUBPATH = [
  '@openai',
  'codex-win32-x64',
  'vendor',
  'x86_64-pc-windows-msvc',
  'bin',
  'codex.exe',
];

export function resolveRealExe(harness: HarnessType, env: ExeLookupEnv = process.env): string {
  switch (harness) {
    case 'claude': {
      const onPath = findOnPath(['claude.exe'], env);
      const fallback = env.USERPROFILE ? path.join(env.USERPROFILE, '.local', 'bin', 'claude.exe') : null;
      const exe = onPath ?? (fallback && isFile(fallback) ? fallback : null);
      if (!exe) throw new ExeNotFoundError('找不到 claude.exe（PATH 与 %USERPROFILE%\\.local\\bin 都没有）');
      return unwrapScoopShim(exe);
    }
    case 'agy': {
      const exe = findOnPath(['agy.exe', 'antigravity-cli.exe'], env);
      if (!exe) throw new ExeNotFoundError('PATH 中找不到 agy.exe / antigravity-cli.exe');
      return unwrapScoopShim(exe);
    }
    case 'codex':
      return resolveCodexNativeExe(env);
  }
}

/**
 * Codex 的 PATH 入口是 npm 生成的 codex.cmd / codex.ps1（转调 node codex.js），绝不能直接启动。
 * 从入口所在目录的 node_modules 找原生 codex.exe：先找嵌套安装位置，再找扁平（hoisted）位置。
 */
function resolveCodexNativeExe(env: ExeLookupEnv): string {
  for (const dir of pathDirs(env)) {
    if (!['codex.cmd', 'codex.ps1', 'codex'].some((n) => isFile(path.join(dir, n)))) continue;
    const nm = path.join(dir, 'node_modules');
    const candidates = [
      path.join(nm, '@openai', 'codex', 'node_modules', ...CODEX_NATIVE_SUBPATH),
      path.join(nm, ...CODEX_NATIVE_SUBPATH),
    ];
    const hit = candidates.find(isFile);
    if (hit) return hit;
  }
  throw new ExeNotFoundError('找不到 Codex 原生 codex.exe（PATH 中的 codex 入口旁没有 @openai/codex-win32-x64）');
}

/**
 * Scoop 转发壳：<name>.exe 旁边有同名 <name>.shim，其中一行 `path = "<真实 exe>"`。
 * 是转发壳就返回真实程序路径（且必须是存在的 .exe）；不是就原样返回。
 */
export function unwrapScoopShim(exe: string): string {
  const shimFile = exe.replace(/\.exe$/i, '.shim');
  if (shimFile === exe || !isFile(shimFile)) return exe;
  const text = fs.readFileSync(shimFile, 'utf8');
  const m = /^\s*path\s*=\s*"?([^"\r\n]+?)"?\s*$/im.exec(text);
  const target = m?.[1]?.trim();
  if (!target || !/\.exe$/i.test(target) || !path.win32.isAbsolute(target) || !isFile(target)) {
    throw new ExeNotFoundError(`Scoop 转发壳指向的不是可用的 .exe：${shimFile} -> ${target ?? '(无 path 行)'}`);
  }
  return target;
}

function findOnPath(names: string[], env: ExeLookupEnv): string | null {
  for (const dir of pathDirs(env)) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (isFile(p)) return p;
    }
  }
  return null;
}

function pathDirs(env: ExeLookupEnv): string[] {
  const raw = env.PATH ?? env.Path ?? '';
  return raw
    .split(';')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d !== '' && path.win32.isAbsolute(d));
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
