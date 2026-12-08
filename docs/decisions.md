# 决策记录

一条一行：`日期 | 已定/暂定 | 内容 | 谁定`。推翻就直接改这一行，历史靠 Git。

2026-12-05 | 已定 | 项目名 AgentHub，独立仓库 D:\Develop\Projects\AgentHub，与 Truant 无关 | Aaron
2026-12-05 | 已定 | 每家模型用自家官方 Harness，只经官方本地接口驱动，不碰凭证 | Aaron
2026-12-05 | 已定 | 先自用、不堵死开源：只保证本机 Windows，中文文档，接口按公开标准设计 | Aaron
2026-12-05 | 已定 | 协作方式：每阶段先讨论再出稿，Aaron 审过才进下一阶段 | Aaron
2026-12-05 | 已定 | 第一版首批接入 Claude Code、Antigravity（agy）、Codex | Aaron
2026-12-06 | 已定 | 产品形态采用混合路线：本机常驻 Daemon + 极简本地状态网页（参考 Antigravity 右侧子代理面板）+ 底层官方结构化 JSON 协议通信 + 接手时按 session_id 一键弹原生 CLI | Aaron
2026-12-06 | 已定 | 主控唤醒入口以 MCP 为主（固定服务名 agenthub，7 个 MCP 工具 + attach/watch 命令行）并配可选精简路由 Skill；支持后台命令自动唤醒的主控可叠加 agenthub watch 增强 | Aaron
2026-12-07 | 已定 | 接手界面只保留一种：[点开亲自聊]（优雅打断后弹原生 CLI），取消“彻底接管”按钮；终端关闭即“已暂停”、绝不自动读回、主控锁定，用户点 [交给主控继续]（可附一句备注）才读回结论交给主控，不点就一直归用户自己管；状态机与 API 里的 detach / detached 保留兼容旧数据；attach 与 Daemon 靠长连接感知退出 | Aaron
2026-12-06 | 已定 | 底层以各家官方 session_id 为唯一会话本体，AgentHub 持久化托管短编号/短名称与 owner_token，重启不丢，支持凭短编号直接返工重激活 | Aaron
2026-12-06 | 已定 | AgentHub 不猜测子代理回复语义，统一回传回合结束给主控判断；主控等待统一兜底用游标模式 wait(after_seq)（全局单调递增 seq、不取走即删、按保留策略裁剪且过期返回 cursor_expired 提示用 status 同步；支持按需传超时与只 spawn 不 wait） | Aaron
2026-12-06 | 暂定 | wait 默认超时先取 45s（兼顾 60s 硬上限客户端），第 4 阶段按三家桌面端实测上限最终定值 | Aaron
2026-12-06 | 已定 | 接手后读取最新结论全走官方接口（Codex thread/read、agy session/load、Claude 官方 Agent SDK getSessionMessages；Claude 部分已于 2026-12-06 实测），不做私有会话文件例外解析 | Aaron
2026-12-06 | 已定 | 子代理采用各家全自动模式，但首轮注入配置化、网页可见可改的限定授权包装语（仅授权当前工作目录读写与常规本地命令，提交/推送/安装/发布/付费/外部不可逆操作须停下回报主控） | Aaron
2026-12-06 | 已定 | 不托管 git worktree，隔离策略全交主控决定；AgentHub 结合结构化事件路径规范化与轻量工作区差量发出同目录“可能冲突”提醒 | Aaron
2026-12-06 | 已定 | 子代理全面禁调 AgentHub 且保留各家内置子代理：AGENTHUB_CHILD=1 时 MCP 返空工具列表、CLI 拒绝除 --version/--help 外所有子命令（含只读），attach 拉起原生 CLI 时同样注入；配置层剔除 agenthub（Codex 配 env_vars 白名单） | Aaron
2026-12-06 | 已定 | 护栏与进程托管：无人值守往返软上限、无活动看门狗超时、额度用尽独立状态、wait 返回截断；Windows Job Object 仅绑定后台结构化子代理进程，排除 attach 弹出的接手终端 | Aaron
2026-12-07 | 已定 | 本地服务安全：只监听 127.0.0.1；状态页免登录（无 Cookie、无登录码）；所有 HTTP 与 WebSocket 校验 Host 白名单，浏览器侧非 GET/HEAD 与 WS /ws/ui 强制同源 Origin；MCP / CLI / attach 走每次启动随机生成的 Bearer 主令牌；任务与事件视图不含 owner_token。已知代价：Origin 只能挡浏览器跨站，本机其他进程（含有 shell 的子代理）可伪造它调用网页接口（改设置、开机自启、点按钮） | Aaron
2026-12-06 | 已定 | 多账号与 App 边界：不打通各家官方桌面 App 聊天列表，不改官方目录结构，放弃跨账号接续会话；数据模型保留 profile 字段兜底，v1 每家默认单账号（agy 标记为单登录态） | Aaron
2026-12-06 | 已定 | 第一版成功标准为日常双代理交互闭环（覆盖三大主控与三家子代理、半路接手交还、短编号返工重激活）；新 Truant 未来作为普通使用方接入，非 v1 阻塞项 | Aaron
2026-12-06 | 已定 | 推进节奏与自举：Aaron 按阶段闸门异步参与；阶段 4 最小原型单主力代理跑通，阶段 5 起用 AgentHub 自举调度多家代理协作开发 | Aaron
2026-12-06 | 已定 | 可读性与防屎山闸门：Aaron 需过一遍全部代码；正式编码前必须先出完整架构蓝图与伪代码骨架（文件名、方法名、单向调用关系、TODO 清单），交叉评审无循环调用并经 Aaron 确认后才写代码 | Aaron
2026-12-06 | 已定 | 执笔分工：同一轮文档/代码只由一方执笔、另一方评审，绝不双写；阶段 0–2 文档由 Antigravity 执笔、Claude 评审 | Aaron
2026-12-06 | 已定 | 技术栈定型为 TypeScript（Scoop Node 26，严格 ESM + 项目级 package-lock.json + --omit=optional --ignore-scripts）；编译统一用 tsc（含前端浏览器原生 ESM），单元测试用 Node 内置 node:test（不引入 esbuild/vitest），配合单文件 C/MSVC Win32 辅助程序 job-guard.exe（支持每任务 Job Object 与 --detach-launch） | Aaron
2026-12-06 | 已定 | 持久数据按专业开源软件标准落盘：默认遵循各操作系统标准用户数据目录（Windows 默认 %LOCALAPPDATA%\AgentHub\，macOS ~/Library/Application Support/AgentHub，Linux $XDG_DATA_HOME/agenthub），支持 AGENTHUB_DATA_DIR 环境变量覆写；天然隔离在代码仓库外（防阶段 5 自举泄露主令牌），本机直接采用默认 C 盘路径并按规则豁免登记 | Aaron
2026-12-06 | 已定 | 持久化采用纯文本原子写（config.json、registry.json、events.jsonl、events-meta.json、runtime.json；按文件串行队列 + 临时文件→fsync→原子改名替换）；事件保留按全局规则裁剪（总条数或天数）并持久化 globalSeq 高水位防崩溃重号 | Aaron
2026-12-06 | 已定 | 本地状态页采用零重型框架的极薄原生 TypeScript / HTML / CSS（由 tsc 编译为原生浏览器 ES Module，Daemon 直接托管静态资源），保证可读性 | Aaron
2026-12-06 | 已定 | 编码安全硬约束：全仓禁止修改 process.env；任务内部 ID 与 URL 一律用纯数字（#1 仅作展示，MCP/CLI 兼容 "#1" 与 "1"）；严禁通过命令行参数传递用户 prompt，严禁直接启动 .cmd/.bat 目标（须解析真实 .exe 防命令注入） | Aaron
2026-12-06 | 已定 | 阶段 3 产出拆分为 docs/design.md（架构与契约）与 docs/blueprint.md（逐文件伪代码骨架、单向依赖白名单与 TODO 清单），由 Antigravity 执笔、Claude 评审 | Aaron
2026-12-06 | 暂定 | agy 防递归取舍待定（--include-default-customizations=false 会连带去掉用户其他全局自定义；先补测 agy 是否把环境变量透传给 MCP 进程，再由 Aaron 拍板） | Aaron
2026-12-06 | 已定 | 阶段 1 须先由 Grok 调研社区高赞、高认可、高使用度的同类开源项目（如 acpx、Vibe Kanban 等）并完成竞品拆解，再进入第 2 阶段 | Aaron
2026-12-07 | 已定 | agenthub start 后台静默启动（不弹浏览器，只进右下角托盘）；原生托盘 agenthub-tray.exe：双击打开状态页，右键仅“打开状态页 / 退出 AgentHub”，退出前原生确认框写清影响，托盘不接触主令牌；两个网页开关默认都关：autoOpenUiOnSpawn（派任务且没开状态页时弹出）、launchAtLogin（写 HKCU Run 的 AgentHub 项经 job-guard 静默启动）；主控沙箱里启动的 Daemon 可能随命令结束被杀（2026-12-07 实测 Antigravity run_command），仍应由用户自己启动 | Aaron
2026-12-06 | 已定 | 取消归档功能：任务无终点，任何状态可凭短编号继续使用；cancel/[停下] 等于打断当前回合并回 idle（会话保留）；网页列表与 status 按最近活动时间排序并分页加载 | Aaron
2026-12-06 | 已定 | 空闲自动回收：无回合运行且无人接手的任务（idle、paused_round_limit、quota_exhausted）满 10 分钟（可配置）自动关闭后台进程、保留状态，下次 reply 或接手时按 session_id 自动重新挂载 | Aaron
2026-12-06 | 已定 | agenthub stop 关闭流程：按协议逐个优雅关闭后台进程（Codex 先 thread/unsubscribe）→ 等退出 → 超时用 Job Object 强杀 → 逐个核对零残留 → 报告正常关闭 X 个与强制结束 Y 个；接手中的原生终端不受影响 | Aaron
2026-12-06 | 已定 | 异常状态处理：无活动看门狗超时（暂定默认 5 分钟）只告警不强杀；无人值守往返达软上限（暂定默认 6 轮）结束当轮并暂停待确认；额度用尽进入独立标红状态，须由用户点重试或亲自聊 | Aaron
2026-12-06 | 已定 | 交还交互：点“交给主控继续”默认带回最新有效文本回复，并提供可选备注框附一句人类说明给主控 | Aaron
2026-12-06 | 已定 | 第一版状态页严格限定 5 块（按最近活动排序分页的进程列表、折叠事件流、底部改动与可能冲突条、顶部操作栏、极简设置抽屉）；不做网页内聊天、逐行 Diff 审阅器与多账号切换 UI | Aaron
2026-12-07 | 已定 | spawn 支持可选透传 model、effort（推理强度：Claude --effort、Codex turn/start effort、agy thought_level）与可读短名 name，并把三家常用参数速查与 wait ≤50s 纪律直接写入 MCP 工具描述，避免主控翻源码查参数或撞桌面端硬超时 | Aaron
