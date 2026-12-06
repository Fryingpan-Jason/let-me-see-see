// 蓝图 #7 · Layer 1：经 job-guard.exe 把每个后台子代理关进独立 Job Object（进程笼子）。
// 允许导入：node:child_process、node:path、node:fs、node:url（node:url 为 S2 新增，评审包已注明）。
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

export function spawnInJob(opts: SpawnInJobOpts): GuardedProcess {
  assertRealExe(opts.exe);
  const guardExe = opts.jobGuardExe ?? defaultJobGuardPath();
  assertRealExe(guardExe, 'job-guard.exe（请先运行 scripts/build-job-guard.ps1）');

  const child = spawn(guardExe, ['--parent-pid', String(process.pid), '--', opts.exe, ...opts.args], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });

  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve()); // 启动失败时不会有 exit 事件
  });

  return {
    get guardPid() {
      return child.pid;
    },
    child,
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
