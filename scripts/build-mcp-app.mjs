// 把 tsc 编出的页面脚本 + 样式拼成两个自包含 HTML（零打包器、零外链）：
// - dist/mcp-app/card.html：极轻零依赖内联卡（< 20 KB，自带 SEP-1865 JSON-RPC 客户端，不内联 ext-apps 大包）；
// - dist/mcp-app/panel.html：双列侧边面板（内联 ext-apps 浏览器单文件包，构建时摘掉动态执行探测）。

import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const MAX_PANEL_BYTES = 1024 * 1024;
const MAX_CARD_BYTES = 20_000;
const PANEL_CSS_MARKER = '/* ───────────── 双列面板 ───────────── */';
const require = createRequire(import.meta.url);
const root = new URL('../', import.meta.url);
const read = (p) => readFile(new URL(p, root), 'utf8');

function replaceOnce(source, pattern, replacement, what) {
  pattern.lastIndex = 0;
  if (!pattern.test(source)) throw new Error(`ext-apps 包结构变了，找不到${what}；请核对 build-mcp-app.mjs`);
  return source.replace(pattern, replacement);
}

/** 末尾的 export{a as B,...} 改成返回对象，整包关进 IIFE，免得压缩后的短名与页面代码撞车。 */
function wrapBundle(source) {
  // zod 会用 new Function("") 探测能否即时编译；沙箱 CSP 本就不允许，直接固定为不能
  let out = replaceOnce(source, /return new Function\(""\),!0/, 'return!1', ' eval 探测');
  // zod 的两处即时编译入口（拿 Function 现拼代码）一并摘掉；界面不会走到它们
  out = replaceOnce(out, /([\w$]+)=Function,/g, '$1=void 0,', '即时编译入口');
  if (/ new Function |=Function | eval\(/.test(out)) throw new Error('ext-apps 包里出现了新的动态执行代码，请核对 build-mcp-app.mjs');
  out = replaceOnce(out, /export\{([^}]*)\};?\s*$/, (_all, list) => {
    const entries = list.split(',').map((item) => {
      const [local, name = local] = item.split(' as ');
      return `${name}:${local}`;
    });
    return `return{${entries.join(',')}};`;
  }, '导出语句');
  return `const{App,applyDocumentTheme,applyHostStyleVariables}=(()=>{${out}})();`;
}

const stripModuleSyntax = (js) => js.replace(/^import [^;]*;\r?$/gm, '').replace(/^export (?=(async )?(function|const|let|class)\b)/gm, '');

const bundle = wrapBundle(await readFile(require.resolve('@modelcontextprotocol/ext-apps/app-with-deps'), 'utf8'));
const common = stripModuleSyntax(await read('dist/mcp-app/js/common.js'));
const fullCss = await read('mcp-app/styles.css');
const markerIdx = fullCss.indexOf(PANEL_CSS_MARKER);
if (markerIdx < 0) throw new Error('styles.css 缺少双列面板分隔注释，无法拆分 card 精简样式');
const compactLines = (text) => text.replace(/^[ \t]+/gm, '').replace(/\n{2,}/g, '\n').trim() + '\n';
const compactCss = (css) =>
  css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s*([{}:;,])\s*/g, '$1')
    .replace(/;}/g, '}')
    .replace(/\s+/g, ' ')
    .trim() + '\n';
const cardCss = compactCss(fullCss.slice(0, markerIdx));

for (const page of ['card', 'panel']) {
  const isPanel = page === 'panel';
  const rawScript = (isPanel
    ? [bundle, common, stripModuleSyntax(await read('dist/mcp-app/js/panel.js'))]
    : [common, stripModuleSyntax(await read('dist/mcp-app/js/card.js'))]
  ).join('\n').replaceAll('</script', '<\\/script');
  const script = isPanel ? rawScript : compactLines(rawScript);
  const css = isPanel ? fullCss : cardCss;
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
