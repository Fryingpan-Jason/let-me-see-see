// 测试夹具：扮演 Daemon。用 job-guard 以自己为父进程拉起 tree-sleeper，
// 把 tree-sleeper 的那行 pid 信息补上自己与 job-guard 的 pid 后转发到 stdout，然后常驻等被杀。
// 用法：node guard-parent.mjs <job-guard.exe> <tree-sleeper.mjs>
import { spawn } from 'node:child_process';

const [jobGuard, sleeper] = process.argv.slice(2);
const guard = spawn(jobGuard, ['--parent-pid', String(process.pid), '--', process.execPath, sleeper], {
  stdio: ['ignore', 'pipe', 'inherit'],
  windowsHide: true,
});
let buf = '';
guard.stdout.on('data', (chunk) => {
  buf += chunk;
  const nl = buf.indexOf('\n');
  if (nl === -1) return;
  const info = JSON.parse(buf.slice(0, nl));
  process.stdout.write(JSON.stringify({ ...info, parentPid: process.pid, guardPid: guard.pid }) + '\n');
});
setTimeout(() => process.exit(0), 60_000);
