// 测试夹具：拉起一个 detached 孙进程，向 stdout 打印 {"pid":自己,"grand":孙子} 一行后常驻。
// 两者都带 60 秒自毁兜底，测试失败也不会留下永久孤儿进程。
import { spawn } from 'node:child_process';

const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
grand.unref();
process.stdout.write(JSON.stringify({ pid: process.pid, grand: grand.pid }) + '\n');
setTimeout(() => process.exit(0), 60_000);
