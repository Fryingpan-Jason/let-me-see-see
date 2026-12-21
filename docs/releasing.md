# 版本升级与发版操作手册

给负责升版或发版的代理直接照着逐条执行。架构与设计取舍见 [architecture.md](./architecture.md)、[decisions.md](./decisions.md)。

## 1. 版本号同步清单（单一基准：`package.json` 的 `"version"`）

所有版本号以 `package.json` 的 `"version"`（格式 `X.Y.Z`）为唯一基准。`tests/architecture.test.ts` 已内置全仓版本号一致性守卫，漏改或写错任一处，`npm test` 会直接报错拦截。

升版本（例如 `0.1.0` → `0.2.0`）时，必须同步更新以下全部位置：

| 文件 | 必须更新的写法 |
| --- | --- |
| `package.json` | `"version": "X.Y.Z"` |
| `src/cli/index.ts` | `export const CLI_VERSION = 'X.Y.Z';` |
| `src/mcp/server.ts` | `export const SERVER_VERSION = 'X.Y.Z';` |
| `src/adapters/codex.ts` | `initialize` 请求中的 `clientInfo: { name: 'lmss', version: 'X.Y.Z' }` |
| `mcp-app/panel/api.ts` | `createMcpAppBridge({ ..., version: 'X.Y.Z' })` |
| `mcp-app/card.ts` | `createMcpAppBridge({ ..., version: 'X.Y.Z' })` |
| `native/lmss-setup.c` | `#define APP_VERSION_STR L"X.Y.Z"` |
| `native/lmss.rc` | `FILEVERSION X,Y,Z,0`、`PRODUCTVERSION X,Y,Z,0`，以及 `"FileVersion", "X.Y.Z.0"`、`"ProductVersion", "X.Y.Z.0"` |
| `native/lmss-setup.rc` | `FILEVERSION X,Y,Z,0`、`PRODUCTVERSION X,Y,Z,0`，以及 `"FileVersion", "X.Y.Z.0"`、`"ProductVersion", "X.Y.Z.0"` |
| `native/lmss-uninstall.rc` | `FILEVERSION X,Y,Z,0`、`PRODUCTVERSION X,Y,Z,0`，以及 `"FileVersion", "X.Y.Z.0"`、`"ProductVersion", "X.Y.Z.0"` |
| `README.md` | 顶部 `当前版本 X.Y.Z` |

## 2. 构建、验证与打包固定步骤

按顺序执行以下两步，缺一不可：

1. **全量构建与测试验证**：
   ```powershell
   npm test
   ```
   串联完成：编译全部 `native/` 原生程序 → 构建 `dist/` 与 `mcp-app`（`panel.html` / `card.html` / `lmss.ini`）→ 编译并运行全量 `node:test`（含版本号一致性守卫）。**必须 0 失败**方可继续。
2. **打包单文件安装器与校验文件**：
   ```powershell
   npm run pack:installer
   ```
   等价于 `pwsh -NoProfile -File scripts/pack-installer.ps1`。会在 `.local/release/` 下生成两个发布产物：
   - `lmss-setup-<X.Y.Z>-win-x64.exe`：基于 Windows `Cabinet.dll` LZMS 的免 UAC（`asInvoker`）单文件图形安装器；自动按 `package-lock.json` 仅打包纯净运行时生产依赖，剔除 optional/dev 包与本机 `lmss.ini`，正常体积应在 ~10–15 MB 量级。
   - `lmss-setup-<X.Y.Z>-win-x64.exe.sha256`：UTF-8 无 BOM，内容格式为 `<64位小写sha256>  lmss-setup-<X.Y.Z>-win-x64.exe`。

## 3. 老用户一键无感自更新的硬性协议契约（严禁违背）

已安装老版本的 Daemon 内置 `UpdateService`（`src/setup/update-service.ts`），默认每 24 小时查询：
`https://api.github.com/repos/Fryingpan-Jason/let-me-see-see/releases/latest`

以下硬约定违背任一条，都会导致老用户收不到更新或无法完成自动安装：

- **Tag 与发布状态**：
  - Git Tag 必须是 `v<X.Y.Z>`（例如 `v0.2.0`）。
  - 必须发布为**正式最新 Release（Latest）**，**严禁**勾选 `Draft` 或 `Pre-release`（后端会自动忽略草稿与预发布版）。
- **Release Assets 必传双文件**：
  - 必须同时上传 `lmss-setup-<X.Y.Z>-win-x64.exe`（文件名必须匹配 `/^lmss-setup-.*-win-x64\.exe$/i`）和同名 `lmss-setup-<X.Y.Z>-win-x64.exe.sha256`。
  - 服务端流式下载后强制核对 GitHub `asset.digest` 或 `.sha256` 文件的 SHA-256 摘要，并校验可执行文件头（PE `MZ`）；缺少摘要校验信息会直接拒绝自动安装。
- **Release Notes（正文）直接面向终端用户弹窗**：
  - **重点提醒**：GitHub Release 的正文（Body）会在用户点击「一键更新」自动热升级重启回来后，**原封不动弹在面板正中间的「已更新到 vX.Y.Z」说明卡片（`whats_new`）里**。
  - **编写规范**：
    - 用面向**非命令行普通用户**的直白中文写清「这次新增/修好了什么体感变化」（禁止堆砌内部文件名、代码重构术语或 commit hash 流水账）。
    - 只用面板纯 DOM 富文本渲染器（`richText`）支持的极简 Markdown：小标题（`### `）、无序列表（`- `）、加粗（`**...**`）、行内代码（`` `...` ``）与代码块。
    - **严禁**写任何 HTML 标签、外链图片（面板 CSP `img-src 'self' data:` 会拦截一切外链图片）或要求用户去终端敲命令的操作步骤。
- **兼容升级不变量**：
  - 安装器执行 `--upgrade-restart` 时会停止旧服务、按 `.lmss-installed-files.txt` 覆盖程序文件，并以 `lmss.exe --background` 静默重启新版进系统托盘。
  - 新版必须向后兼容 `%LOCALAPPDATA%\let-me-see-see\` 下的既有 `config.json`、`registry.json`、`events.jsonl`、`setup-state.json`、`update-state.json`；任何新增配置字段都必须在 `DEFAULT_CONFIG` 与 `ConfigStore` 给出安全默认值，绝不能让老用户升级重启后因配置校验失败而起不来。

## 4. 分支与人工批准红线

- 日常开发直接基于 `main` 分支（不再维护 `dev` 分支）；公开仓库从无历史的干净初始提交开始，严禁将 `.local/`、本机绝对路径或临时日志带入 Git 历史。
- **未经使用者明确批准，Agent 严禁自行执行 `git commit`、`git tag`、`git push` 或 `gh release create`。**
