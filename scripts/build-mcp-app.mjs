// 把 tsc 编出的页面脚本 + 样式拼成两个极轻零依赖自包含 HTML（零打包器、零外链、不内联 ext-apps 大包）：
// - dist/mcp-app/card.html：聊天内联卡（< 20 KB，复用 common.ts 的零依赖 SEP-1865 桥）；
// - dist/mcp-app/panel.html：唯一面板（< 96 KB，复用同一零依赖 SEP-1865 桥）。

import { readFile, writeFile } from 'node:fs/promises';

const MAX_PANEL_BYTES = 96_000; // 2026-12-09 设置并入面板后从 80KB 放宽；主约束是加载时间（见 docs/decisions.md）
const MAX_CARD_BYTES = 20_000;
const CARD_CSS_MARKER = '/* ───────────── 内联聊天卡 ───────────── */';
const PANEL_CSS_MARKER = '/* ───────────── 双列面板 ───────────── */';
const root = new URL('../', import.meta.url);
const read = (p) => readFile(new URL(p, root), 'utf8');

const stripModuleSyntax = (js) => js.replace(/^import [^;]*;\r?$/gm, '').replace(/^export (?=(async )?(function|const|let|class)\b)/gm, '');
const compactLines = (text) => text.replace(/\r\n/g, '\n').replace(/^[ \t]+/gm, '').replace(/\n{2,}/g, '\n').trim() + '\n';
const compactCss = (css) =>
  css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s*([{}:;,])\s*/g, '$1')
    .replace(/;}/g, '}')
    .replace(/\s+/g, ' ')
    .trim() + '\n';

const common = stripModuleSyntax(await read('dist/mcp-app/js/common.js'));
const fullCss = await read('mcp-app/styles.css');
const cardMarkerIdx = fullCss.indexOf(CARD_CSS_MARKER);
const panelMarkerIdx = fullCss.indexOf(PANEL_CSS_MARKER);
if (cardMarkerIdx < 0 || panelMarkerIdx < 0 || cardMarkerIdx >= panelMarkerIdx) {
  throw new Error('styles.css 缺少卡片/双列面板分隔注释，无法拆分精简样式');
}
const cardCss = compactCss(fullCss.slice(0, panelMarkerIdx));
const panelCss = compactCss(fullCss.slice(0, cardMarkerIdx) + '\n' + fullCss.slice(panelMarkerIdx));

for (const page of ['card', 'panel']) {
  const isPanel = page === 'panel';
  const rawScript = [common, stripModuleSyntax(await read(`dist/mcp-app/js/${page}.js`))]
    .join('\n')
    .replaceAll('</script', '<\\/script');
  const script = compactLines(rawScript);
  const css = isPanel ? panelCss : cardCss;
  const cls = isPanel ? ' class="panel"' : '';
  const html = `<!doctype html>
<html lang="zh-CN"${cls}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AgentHub</title>
<style>
${css}</style>
</head>
<body${cls}>
<div id="root"></div>
<script type="module">
${script}
</script>
</body>
</html>
`;
  const size = Buffer.byteLength(html);
  const limit = isPanel ? MAX_PANEL_BYTES : MAX_CARD_BYTES;
  if (size >= limit) throw new Error(`${page}.html 超过体积上限（${size} >= ${limit} 字节）`);
  await writeFile(new URL(`dist/mcp-app/${page}.html`, root), html, 'utf8');
}
