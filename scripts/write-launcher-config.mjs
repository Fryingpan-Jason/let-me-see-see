import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, '..');
const iniPath = path.join(rootDir, 'lmss.ini');
const content = `\uFEFF[lmss]\r\nnode=${process.execPath}\r\n`;

await writeFile(iniPath, content, { encoding: 'utf16le' });
