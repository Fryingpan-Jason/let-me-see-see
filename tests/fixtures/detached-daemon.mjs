// 测试夹具：扮演被 --detach-launch 拉起的 Daemon。把自己的 pid 写进 argv[2] 指定的文件后常驻（60 秒自毁兜底）。
import fs from 'node:fs';

fs.writeFileSync(process.argv[2], String(process.pid));
setTimeout(() => process.exit(0), 60_000);
