// 测试夹具：扮演被 attach 拉起的“原生 CLI”。把 cwd、参数、关键环境变量写进 argv[2] 指定的文件，等 argv[3] 毫秒后以退出码 7 退出。
import fs from 'node:fs';

const [out, waitMs = '300', ...rest] = process.argv.slice(2);
fs.writeFileSync(
  out,
  JSON.stringify({
    cwd: process.cwd(),
    args: rest,
    child: process.env.AGENTHUB_CHILD ?? null,
    apiKey: process.env.ANTHROPIC_API_KEY ?? null,
  }),
);
setTimeout(() => process.exit(7), Number(waitMs));
