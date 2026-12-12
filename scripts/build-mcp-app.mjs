// 把 tsc 编出的页面脚本 + 样式 + 品牌图标拼成两个零依赖自包含 HTML（零打包器、零外链、不内联 ext-apps 大包）：
// - dist/mcp-app/card.html：聊天内联卡（复用 common.ts 的零依赖 SEP-1865 桥）；
// - dist/mcp-app/panel.html：唯一面板（复用同一零依赖 SEP-1865 桥）。
// 拼接 = 去掉 import / export 前缀后按固定顺序首尾相接，所有模块共用一个脚本作用域：
// 因此各文件顶层名字不得重名（下面会检查）；顶层求值时要用到的值必须来自排在前面的模块，
// 函数声明会提升，模块间的互相调用（api <-> list <-> render）与顺序无关。

import { copyFile, readFile, writeFile } from 'node:fs/promises';

// 品牌键与宿主元数据由编译后的 src/shared/harnesses.ts 提供
const { BRAND_FILES, HARNESSES, HOST_IDS, HOSTS } = await import('../dist/shared/harnesses.js');
const CARD_CSS_MARKER = '/* ───────────── 内联聊天卡 ───────────── */';
const PANEL_CSS_MARKER = '/* ───────────── 双列面板 ───────────── */';
// 面板脚本拼接顺序（tsc 编到 dist/mcp-app/js/ 下的相对路径，common 永远在最前）：
//   panel/state    类型 / 常量 / 唯一可变状态 S / 选择器，不依赖其他面板模块
//   panel/dom      面板图标、骨架节点、paint、toast、剪贴板、通用按钮（顶层只创建节点）
//   panel/api      传输层、串行 call、快照与轮询、act
//   panel/list     右列清单、对话树、三点菜单与删除确认
//   panel/header   标题区、模型浮层、提示条
//   panel/timeline 对话流与极简 Markdown
//   panel/update   自动更新横条、热升级过渡遮罩与更新日志弹窗
//   panel/composer 输入框、同步给主控
//   panel/settings     设置对话框
//   panel/setup-wizard 图形化接入与子代理向导
//   panel/guide        主页新人上手引导与帮助例句弹窗
//   panel/render       总渲染入口
//   panel              入口：装配骨架、全局事件、宿主桥回调与启动（必须最后，顶层会立即 render() 并启动）
const PANEL_MODULES = ['panel/state', 'panel/dom', 'panel/api', 'panel/list', 'panel/header', 'panel/timeline', 'panel/update', 'panel/composer', 'panel/settings', 'panel/setup-wizard', 'panel/guide', 'panel/render', 'panel'];
const root = new URL('../', import.meta.url);
const read = (p) => readFile(new URL(p, root), 'utf8');

const stripModuleSyntax = (js) => js.replace(/^import [^;]*;\r?$/gm, '').replace(/^export (?=(async )?(function|const|let|class)\b)/gm, '');
/** 拼接后残留 import / export 会让内联脚本整体失效，顶层重名同理（tsc 对各自独立的模块不会报）：构建时早失败。 */
function assertConcatSafe(page, scripts) {
  const seen = new Map();
  for (const [file, js] of scripts) {
    if (/^(import|export) /m.test(js)) throw new Error(`${page}：${file} 拼接后仍残留 import / export 语句`);
    for (const m of js.matchAll(/^(?:async )?(?:function\*? |const |let |var |class )([A-Za-z_$][\w$]*)/gm)) {
      const prev = seen.get(m[1]);
      if (prev) throw new Error(`${page}：顶层名字 ${m[1]} 在 ${prev} 与 ${file} 中重复`);
      seen.set(m[1], file);
    }
  }
}
const compactLines = (text) => text.replace(/\r\n/g, '\n').replace(/^[ \t]+/gm, '').replace(/\n{2,}/g, '\n').trim() + '\n';
const compactCss = (css) =>
  css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s*([{}:;,])\s*/g, '$1')
    .replace(/;}/g, '}')
    .replace(/\s+/g, ' ')
    .trim() + '\n';

const brands = {};
for (const [key, file] of Object.entries(BRAND_FILES)) {
  const svg = await read(`assets/brand-icons/svg/${file}.svg`);
  if (!svg.trim()) throw new Error(`品牌图标为空：assets/brand-icons/svg/${file}.svg`);
  brands[key] = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}
const harnessDisplayNames = {
  ...Object.fromEntries(Object.values(HARNESSES).map((h) => [h.id, h.displayName])),
  antigravity: HOSTS.antigravity.displayName,
};
const harnessBrands = {
  ...Object.fromEntries(Object.values(HARNESSES).map((h) => [h.id, h.brand])),
  antigravity: HOSTS.antigravity.brand,
};
const masterHosts = HOST_IDS.map((id) => ({
  key: id,
  host: HOSTS[id].displayName,
  label: HOSTS[id].shortLabel,
  brand: HOSTS[id].brand,
}));
const appIconPng = await readFile(new URL('assets/icon-64.png', root));
const appIconUri = `data:image/png;base64,${appIconPng.toString('base64')}`;
await copyFile(new URL('assets/icon.ico', root), new URL('dist/mcp-app/favicon.ico', root));
await copyFile(new URL('assets/icon-64.png', root), new URL('dist/mcp-app/icon-64.png', root));
const common = [
  `const BRAND_SVG = ${JSON.stringify(brands)};`,
  `const HARNESS_DISPLAY_NAMES = ${JSON.stringify(harnessDisplayNames)};`,
  `const HARNESS_BRANDS = ${JSON.stringify(harnessBrands)};`,
  `const MASTER_HOSTS = ${JSON.stringify(masterHosts)};`,
  `const APP_ICON_URI = ${JSON.stringify(appIconUri)};`,
  stripModuleSyntax(await read('dist/mcp-app/js/common.js')),
].join('\n');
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
  const scripts = [['common', common]];
  for (const name of isPanel ? PANEL_MODULES : [page]) scripts.push([name, stripModuleSyntax(await read(`dist/mcp-app/js/${name}.js`))]);
  assertConcatSafe(page, scripts);
  const rawScript = scripts
    .map(([, js]) => js)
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
<title>让我看看</title>
<link rel="icon" type="image/png" href="${appIconUri}">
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
  await writeFile(new URL(`dist/mcp-app/${page}.html`, root), html, 'utf8');
}
