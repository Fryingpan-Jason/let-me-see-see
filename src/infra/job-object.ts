// Layer 1：经 job-guard.exe 把每个后台子代理关进独立 Job Object（进程笼子）。
// 允许导入：node:child_process、node:path、node:fs、node:url。
//
// 子代理崩溃、被强杀或 Daemon 自身退出时，Job 关闭，整棵子孙进程树随之销毁。
// prompt 永不进命令行参数：一律经 stdin / JSON 协议发送。
// 每个笼子带唯一名字；ProcessGroupGuard 经 job-guard --conn-guard 判定一条入站回环连接是否来自某个活动笼子。

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** job-guard 自身出错（参数非法、目标不是 .exe、父进程自检失败等）时的退出码。 */
export const JOB_GUARD_ERROR_EXIT_CODE = 125;

/** forceKillTree 等待 job-guard 退出的上限。 */
const FORCE_KILL_WAIT_MS = 5_000;
/** conn-guard 单条命令的回复上限；超时视为辅助进程失灵，杀掉重启。 */
const CONN_GUARD_REPLY_MS = 3_000;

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

/** 笼子生灭的订阅者（Daemon 里是 ProcessGroupGuard）。 */
export interface JobObserver {
  registerJob(jobName: string): void;
  unregisterJob(jobName: string): void;
}

const liveJobs = new Set<string>();
const observers = new Set<JobObserver>();
let jobSeq = 0;

/** 订阅全部笼子的生灭（先补发当前活着的）；返回退订函数。适配器无需感知。 */
export function observeJobs(observer: JobObserver): () => void {
  observers.add(observer);
  for (const name of liveJobs) observer.registerJob(name);
  return () => void observers.delete(observer);
}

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

  // 同步登记：此后任何连接检查都排在登记之后
  liveJobs.add(jobName);
  for (const o of observers) o.registerJob(jobName);

  const exited = new Promise<void>((resolve) => {
    const done = (): void => {
      if (liveJobs.delete(jobName)) for (const o of observers) o.unregisterJob(jobName);
      resolve();
    };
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

// ───────────────────────────── 入站连接进程组守卫 ─────────────────────────────

export interface ProcessGroupGuardOpts {
  port: number; // Daemon 的监听端口
  jobGuardExe?: string; // 仅测试覆写
  /** 仅测试注入：返回 true 表示该客户端端口属于子代理。注入后不启动任何辅助进程。 */
  checker?: (remotePort: number, activeJobs: ReadonlySet<string>) => Promise<boolean>;
  log?: (message: string) => void;
}

interface Helper {
  child: ChildProcess;
  waiting: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }>;
}

/**
 * 判定“发起这条回环连接的进程是否在某个活动子代理笼子里”。没有活动笼子时零开销返回 false；
 * 辅助进程按需启动、常驻复用，挂了就重启并重放登记表。查不清一律抛错或按拦截处理（失败即关门）。
 * 已知死角：经 WMI / 计划任务等代为启动的进程不在笼子里；处心积虑的同用户进程也能改笼子限制逃脱。
 */
export class ProcessGroupGuard implements JobObserver {
  private readonly jobs = new Set<string>();
  private helper: Helper | null = null;
  private closed = false;

  constructor(private readonly opts: ProcessGroupGuardOpts) {}

  public get activeJobCount(): number {
    return this.jobs.size;
  }

  /** 测试与诊断用：当前辅助进程 PID。 */
  public get helperPid(): number | undefined {
    return this.helper?.child.pid;
  }

  public registerJob(jobName: string): void {
    if (this.closed) return;
    this.jobs.add(jobName);
    if (this.opts.checker) return;
    // 辅助进程刚启动时会重放整张登记表（含本条），不必重复发
    if (this.helper) this.notify(`ADD ${jobName}`);
    else this.tryStart();
  }

  public unregisterJob(jobName: string): void {
    if (!this.jobs.delete(jobName) || !this.helper) return;
    this.notify(`DEL ${jobName}`);
  }

  public async isChildConnection(remotePort: number | undefined): Promise<boolean> {
    if (this.jobs.size === 0) return false;
    if (remotePort === undefined) return true; // 连接已断、无从核实
    if (this.opts.checker) return this.opts.checker(remotePort, this.jobs);
    let reply: string;
    try {
      reply = await this.send(`CHECK ${remotePort}`);
    } catch (err) {
      this.opts.log?.(`连接守卫出错，重启后重试一次：${(err as Error).message}`);
      reply = await this.send(`CHECK ${remotePort}`);
    }
    const m = /^(ALLOW|BLOCK) (\d+)$/.exec(reply);
    if (!m) throw new Error(`连接守卫无法核实来源：${reply}`);
    // ALLOW 0 = TCP 表里查不到这条连接（发完就关等）：有活动子代理时一律不放行
    return m[1] === 'BLOCK' || m[2] === '0';
  }

  public close(): void {
    this.closed = true;
    this.jobs.clear();
    const helper = this.helper;
    this.helper = null;
    helper?.child.stdin!.end(); // EOF 即退出
  }

  private tryStart(): void {
    try {
      this.start();
    } catch (err) {
      this.opts.log?.(`连接守卫启动失败：${(err as Error).message}`);
    }
  }

  private notify(command: string): void {
    this.send(command).then(
      (reply) => {
        if (reply !== 'OK') this.opts.log?.(`连接守卫 ${command} 失败：${reply}`);
      },
      (err: Error) => this.opts.log?.(`连接守卫 ${command} 失败：${err.message}`),
    );
  }

  private start(): Helper {
    if (this.closed) throw new Error('连接守卫已关闭');
    const exe = this.opts.jobGuardExe ?? defaultJobGuardPath();
    assertRealExe(exe, 'job-guard.exe（请先运行 scripts/build-job-guard.ps1）');
    const child = spawn(exe, ['--conn-guard', String(this.opts.port)], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      shell: false,
    });
    const helper: Helper = { child, waiting: [] };
    this.helper = helper;
    const fail = (why: string): void => {
      if (this.helper === helper) this.helper = null;
      for (const w of helper.waiting.splice(0)) w.reject(new Error(why));
    };
    let buffer = '';
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk;
      for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        helper.waiting.shift()?.resolve(line);
      }
    });
    child.stdin!.on('error', () => undefined);
    child.once('error', (err) => fail(`启动失败：${err.message}`));
    child.once('close', (code) => fail(`辅助进程已退出（退出码 ${code ?? '无'}）`));
    for (const name of this.jobs) this.notify(`ADD ${name}`);
    return helper;
  }

  /** 行协议一问一答，回复严格按发送顺序到达。 */
  private send(command: string): Promise<string> {
    let helper: Helper;
    try {
      helper = this.helper ?? this.start();
    } catch (err) {
      return Promise.reject(err as Error);
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.helper === helper) this.helper = null;
        helper.child.kill(); // 回复顺序已不可信，整个换掉
        reject(new Error('连接守卫回复超时'));
      }, CONN_GUARD_REPLY_MS);
      helper.waiting.push({
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      helper.child.stdin!.write(`${command}\n`);
    });
  }
}
