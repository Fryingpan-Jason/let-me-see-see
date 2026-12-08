// 把 ext-apps 自带的浏览器单文件包 + tsc 编出的页面脚本 + 样式拼成两个自包含 HTML（零打包器、零外链）。
// 产物：dist/mcp-app/card.html、dist/mcp-app/panel.html。

import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const MAX_BYTES = 1024 * 1024;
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
  if (/new Function|=Function|eval\(/.test(out)) throw new Error('ext-apps 包里出现了新的动态执行代码，请核对 build-mcp-app.mjs');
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
const css = await read('mcp-app/styles.css');

for (const page of ['card', 'panel']) {
  const script = [bundle, common, stripModuleSyntax(await read(`dist/mcp-app/js/${page}.js`))].join('\n').replaceAll('</script', '<\\/script');
  const cls = page === 'panel' ? ' class="panel"' : '';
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
  if (size >= MAX_BYTES) throw new Error(`${page}.html 超过 1 MiB（${size} 字节）`);
  await writeFile(new URL(`dist/mcp-app/${page}.html`, root), html, 'utf8');
}
