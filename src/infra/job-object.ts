// Layer 1：经 job-guard.exe 把每个后台子代理关进独立 Job Object（进程笼子）。
// 允许导入：node:child_process、node:path、node:fs、node:url。
//
// 子代理崩溃、被强杀或 Daemon 自身退出时，Job 关闭，整棵子孙进程树随之销毁。
// prompt 永不进命令行参数：一律经 stdin / JSON 协议发送。

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** job-guard 自身出错（参数非法、目标不是 .exe、父进程自检失败等）时的退出码。 */
export const JOB_GUARD_ERROR_EXIT_CODE = 125;

/** forceKillTree 等待 job-guard 退出的上限。 */
const FORCE_KILL_WAIT_MS = 5_000;

export interface SpawnInJobOpts {
  exe: string; // 必须是真实 .exe 绝对路径
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv; // 调用方用 buildCleanChildEnv 构造的副本
  jobGuardExe?: string; // 仅测试覆写；生产省略，取 defaultJobGuardPath()
}

export interface GuardedProcess {
  readonly guardPid: number | undefined; // job-guard.exe 自身 PID（非目标 CLI PID）
  readonly child: ChildProcess; // job-guard.exe 进程对象，透明透传目标 CLI 的 stdio 与退出码
  readonly jobName: string; // 命名 Job Object 的名字（Local\\LmssJob_…）
  forceKillTree(): Promise<void>; // 终止 job-guard.exe -> OS 关闭 Job -> 销毁整棵目标进程树
}

/** 生产布局：dist/infra/job-object.js -> <仓库>/bin/job-guard.exe。 */
export function defaultJobGuardPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'job-guard.exe');
}

/** 只接受存在的 .exe 绝对路径（拒绝 .cmd/.bat/.ps1 与相对路径，防命令注入）。 */
export function assertRealExe(exe: string, what = '目标程序'): void {
  if (!path.win32.isAbsolute(exe) || !/^([a-zA-Z]:[\\/]|\\\\)/.test(exe)) {
    throw new Error(`${what}必须是绝对路径：${exe}`);
  }
  if (path.extname(exe).toLowerCase() !== '.exe') {
    throw new Error(`${what}必须是真实 .exe（拒绝 .cmd/.bat 等）：${exe}`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(exe);
  } catch {
    throw new Error(`${what}不存在：${exe}`);
  }
  if (!stat.isFile()) throw new Error(`${what}不是文件：${exe}`);
}

let jobSeq = 0;

/** 在笼子里跑一条短命令并收集输出（只留末尾 maxOutputChars 字，默认够看报错）；超时整树强杀。绝不抛错。 */
export async function runInJob(opts: SpawnInJobOpts, timeoutMs: number, maxOutputChars = 2000): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  let guarded: GuardedProcess;
  try {
    guarded = spawnInJob(opts);
  } catch (err) {
    return { code: null, output: (err as Error).message, timedOut: false };
  }
  const { child } = guarded;
  let output = '';
  const collect = (d: Buffer): void => {
    output = (output + d.toString('utf8')).slice(-maxOutputChars);
  };
  child.stdout!.on('data', collect);
  child.stderr!.on('data', collect);
  child.stdin!.on('error', () => undefined);
  child.stdin!.end();
  let timer: NodeJS.Timeout | undefined;
  const code = await Promise.race([
    new Promise<number | null>((resolve) => {
      child.once('close', (c) => resolve(c));
      child.once('error', () => resolve(null));
    }),
    new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), timeoutMs))),
  ]);
  clearTimeout(timer);
  if (code === 'timeout') {
    await guarded.forceKillTree();
    return { code: null, output: output.trim(), timedOut: true };
  }
  return { code, output: output.trim(), timedOut: false };
}

export function spawnInJob(opts: SpawnInJobOpts): GuardedProcess {
  assertRealExe(opts.exe);
  const guardExe = opts.jobGuardExe ?? defaultJobGuardPath();
  assertRealExe(guardExe, 'job-guard.exe（请先运行 scripts/build-job-guard.ps1）');

  const jobName = `Local\\LmssJob_${process.pid}_${++jobSeq}_${crypto.randomUUID().slice(0, 8)}`;
  const child = spawn(guardExe, ['--parent-pid', String(process.pid), '--job-name', jobName, '--', opts.exe, ...opts.args], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });

  const exited = new Promise<void>((resolve) => {
    const done = (): void => resolve();
    child.once('exit', done);
    child.once('error', done); // 启动失败时不会有 exit 事件
  });

  return {
    get guardPid() {
      return child.pid;
    },
    child,
    jobName,
    async forceKillTree(): Promise<void> {
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        child.kill(); // Windows 上即 TerminateProcess(job-guard)；Job 句柄随之关闭
      }
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([exited, new Promise<void>((r) => (timer = setTimeout(r, FORCE_KILL_WAIT_MS)))]);
      clearTimeout(timer);
    },
  };
}
