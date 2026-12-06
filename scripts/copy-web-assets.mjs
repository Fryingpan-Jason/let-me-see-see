// build:web 第二步：tsc 只编 .ts，把状态页的 index.html 与 styles.css 原样复制到 dist/web/（零打包器）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist', 'web');
fs.mkdirSync(out, { recursive: true });
for (const f of ['index.html', 'styles.css']) fs.copyFileSync(path.join(root, 'web', f), path.join(out, f));
