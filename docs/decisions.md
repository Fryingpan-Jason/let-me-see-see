# 决策记录

一条一行：`日期 | 已定/暂定 | 内容 | 谁定`。推翻就直接改这一行，历史靠 Git。

2026-12-05 | 已定 | 项目名 AgentHub，独立仓库 D:\Develop\Projects\AgentHub，与 Truant 无关 | Aaron
2026-12-05 | 已定 | 每家模型用自家官方 Harness，只经官方本地接口驱动，不碰凭证 | Aaron
2026-12-05 | 已定 | 先自用、不堵死开源：只保证本机 Windows，中文文档，接口按公开标准设计 | Aaron
2026-12-05 | 已定 | 协作方式：每阶段先讨论再出稿，Aaron 审过才进下一阶段 | Aaron
2026-12-05 | 已定 | 第一版首批接入 Claude Code、Antigravity（agy）、Codex | Aaron
2026-12-06 | 已定 | 产品形态采用混合路线：本机常驻 Daemon + 底层官方结构化 JSON 协议通信；主界面见 2026-12-08 条目（原“本地状态网页 + 接手弹原生 CLI”分别退为兼容备用与逃生口） | Aaron
2026-12-06 | 已定 | 主控唤醒入口以 MCP 为主（固定服务名 agenthub，7 个 MCP 工具 + attach/watch 命令行）并配可选精简路由 Skill；支持后台命令自动唤醒的主控可叠加 agenthub watch 增强 | Aaron
2026-12-07 | 已定 | 原生终端接手（[点开亲自聊]）是逃生口，主路径是面板单聊（见 2026-12-08）：优雅打断后弹原生 CLI，不设“彻底接管”按钮；终端关闭即“已暂停”、绝不自动读回、主控锁定，用户点 [交给主控继续]（可附一句备注）才读回结论交给主控；状态机与 API 里的 detach / detached 保留兼容旧数据；attach 与 Daemon 靠长连接感知退出 | Aaron
2026-12-06 | 已定 | 底层以各家官方 session_id 为唯一会话本体，AgentHub 持久化托管短编号/短名称与 owner_token，重启不丢，支持凭短编号直接返工重激活 | Aaron
2026-12-06 | 已定 | AgentHub 不猜测子代理回复语义，统一回传回合结束给主控判断；主控等待统一兜底用游标模式 wait(after_seq)（全局单调递增 seq、不取走即删、按保留策略裁剪且过期返回 cursor_expired 提示用 status 同步；支持按需传超时与只 spawn 不 wait） | Aaron
2026-12-06 | 暂定 | wait 默认超时先取 45s（兼顾 60s 硬上限客户端），第 4 阶段按三家桌面端实测上限最终定值 | Aaron
2026-12-06 | 已定 | 接手后读取最新结论全走官方接口（Codex thread/read、agy session/load、Claude 官方 Agent SDK getSessionMessages；Claude 部分已于 2026-12-06 实测），不做私有会话文件例外解析 | Aaron
2026-12-06 | 已定 | 子代理采用各家全自动模式，但首轮注入配置化、网页可见可改的限定授权包装语（仅授权当前工作目录读写与常规本地命令，提交/推送/安装/发布/付费/外部不可逆操作须停下回报主控） | Aaron
2026-12-06 | 已定 | 不托管 git worktree，隔离策略全交主控决定；AgentHub 结合结构化事件路径规范化与轻量工作区差量发出同目录“可能冲突”提醒 | Aaron
2026-12-06 | 已定 | 子代理全面禁调 AgentHub 且保留各家内置子代理：AGENTHUB_CHILD=1 时 MCP 返空工具列表、CLI 拒绝除 --version/--help 外所有子命令（含只读），attach 拉起原生 CLI 时同样注入；配置层剔除 agenthub（Codex 配 env_vars 白名单） | Aaron
2026-12-06 | 已定 | 护栏与进程托管：无人值守往返软上限、无活动看门狗超时、额度用尽独立状态、wait 返回截断；Windows Job Object 仅绑定后台结构化子代理进程，排除 attach 弹出的接手终端 | Aaron
2026-12-07 | 已定 | 本地服务安全：只监听 127.0.0.1；状态页免登录（无 Cookie、无登录码）；所有 HTTP 与 WebSocket 校验 Host 白名单，浏览器侧非 GET/HEAD 与 WS /ws/ui 强制同源 Origin；MCP / CLI / attach 走每次启动随机生成的 Bearer 主令牌；任务与事件视图不含 owner_token。已知代价：Origin 只能挡浏览器跨站，本机其他进程可伪造它调用网页接口；子代理进程组另有连接守卫拦截（见 2026-12-08） | Aaron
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
2026-12-06 | 已定 | 任务无终点，任何状态可凭短编号继续使用；归档只是面板分组折叠用的标记（2026-12-08 起），不删除、不结束任务，再次使用自动取消；cancel/[停下] 等于打断当前回合（会话保留）；列表按最近活动时间排序并分页加载 | Aaron
2026-12-06 | 已定 | 空闲自动回收：无回合运行且无人接手的任务（idle、paused_round_limit、quota_exhausted）满 10 分钟（可配置）自动关闭后台进程、保留状态，下次 reply 或接手时按 session_id 自动重新挂载 | Aaron
2026-12-06 | 已定 | agenthub stop 关闭流程：按协议逐个优雅关闭后台进程（Codex 先 thread/unsubscribe）→ 等退出 → 超时用 Job Object 强杀 → 逐个核对零残留 → 报告正常关闭 X 个与强制结束 Y 个；接手中的原生终端不受影响 | Aaron
2026-12-06 | 已定 | 异常状态处理：无活动看门狗超时（暂定默认 5 分钟）只告警不强杀；无人值守往返达软上限（暂定默认 6 轮）结束当轮并暂停待确认；额度用尽进入独立标红状态，须由用户点重试或亲自聊 | Aaron
2026-12-06 | 已定 | 交还交互：点“交给主控继续”带回结构化交还包（见 2026-12-08），并提供可选备注框附一句人类说明给主控 | Aaron
2026-12-06 | 已定 | 本地状态页 web/ 维持 5 块（任务列表、折叠事件流、改动与可能冲突条、顶部操作栏、极简设置抽屉），退为兼容备用，不加网页内聊天、逐行 Diff 审阅器与多账号切换 UI | Aaron
2026-12-07 | 已定 | spawn 支持可选透传 model、effort（推理强度：Claude --effort、Codex turn/start effort、agy thought_level）与可读短名 name，并把三家常用参数速查与 wait ≤50s 纪律直接写入 MCP 工具描述，避免主控翻源码查参数或撞桌面端硬超时 | Aaron
2026-12-08 | 已定 | 主界面转向各家桌面 App 原生扩展：本分支先落地 Antigravity Desktop 的 MCP Apps 双列侧边栏（aux_pane + global）与极简内联状态卡；协议层三家统一，无 UI 客户端（Codex / Claude Code CLI / agy CLI）按 initialize 能力自动降级为标准 7 工具纯文本、不暴露 app_* 隐藏工具；原 web/ 状态页退为兼容备用。依赖 @modelcontextprotocol/ext-apps 精确锁 2.0.4 | Aaron
2026-12-08 | 已定 | 人类直连子代理采用严格单写者方案 A：working 时禁插话，须显式点「停下来让我聊」打断并锁主控；idle 或面板接管态时用户在侧边栏直接发消息，Daemon 经同一 adapter.sendTurn() 转发并标记 actor=human（不计入无人值守轮数，过程不推给主控 wait）；交还时按事件流精准切出分层带预算的交还包（human_turns 原话优先 + workspace_diff + interrupted_mid_turn + completeness + transcript_ref + handback_id）；原生 attach 退为逃生口，动用过它的交还如实标 best_effort / possibly_incomplete | Aaron
2026-12-08 | 已定 | 安全模型如实记载：磁盘 runtime.json 里的主令牌防不住同用户的恶意子代理（三家子代理实测都能打开该文件）。进程笼子防线：Windows 命名 Job Object + 入站连接守卫（GetExtendedTcpTable + IsProcessInJob，约 0.5ms），来自活动子代理进程组的 HTTP / WebSocket 连接一律拒绝。已知死角：经 WMI / 计划任务代为启动的进程不在 Job 内；处心积虑的同用户进程还可改写 Job 限制或直接动 Daemon——这道防线挡误递归和直白越权，不是沙箱 | Aaron
2026-12-08 | 已定 | 接手类控制接口（handoff / handback / resume-limit / retry / abort）鉴权放开为“主令牌 Bearer 或浏览器同源 Origin”任一即可，供 MCP Apps 的 app_* 工具经 Daemon 转发；子代理进程组连接守卫在鉴权之前拦截，持主令牌同样 403 | Aaron
2026-12-08 | 已定 | 面板按主控对话归组且无全局只读死胡同：spawn / open_panel 传宿主原生 conversation_id 时确定性推导稳定 owner_token（own_conv_<sha256前24位>）；MCP Server 仅暴露不透明 scope_id 与不可逆 owner_group（grp_...），追踪最近活跃对话；手动通过 + / Plugins 打开（不带 scope_id）默认进入最近活跃对话并提供顶部对话切换下拉（含全部子代理），所有操作工具保持可交互，仅在宿主不支持 message 能力时隐藏「同步给主控」按钮；已失效的旧 scope_... 仍返回 expired | Aaron
2026-12-08 | 已定 | 面板首屏与内联卡轻量化：app_snapshot 单次往返合并返回 tasks / scopes / selected_detail / pending_select_task_id，面板首屏等待降至 80ms；card.html 去除 ext-apps 大包改用零依赖 SEP-1865 postMessage 客户端（< 20 KB），点击调 app_select_task 通知右侧面板定位；右列以三家品牌图标（Claude / OpenAI / Gemini）取代圆点，移除「等你同步」分组与黄色未读数字，仅保留对话流内的橙色波浪未同步分割线 | Aaron
2026-12-08 | 已定 | spawn 增加 fast（默认 false）。Codex 默认在 thread/start、thread/resume、turn/start 显式传 serviceTier:"default" 压掉用户配置里的 priority（2026-12-08 真机探针确认），原生终端接手加 -c service_tier="default"；绝不改 ~/.codex/config.toml。界面只显示 CLI 上报的真实模型名与档位（resolved_*） | Aaron
2026-12-08 | 已定 | 面板私聊改为“同步给主控”：一条 sync_message 带齐用户消息、子代理最终回复与改动文件，主控无需再 wait（仍写 handback_completed 兼容旧调用方）；忘记同步时，主控对纯面板聊完且未在运行的任务 reply 会自动解锁，并在响应里带 unsynced_human_chat。只叫停、没发过消息的任务仍锁着 | Aaron
2026-12-08 | 已定 | 归档 / 删除与三家原生对等：Codex 同步调用 codex archive / unarchive / delete --force；agy 删除调用 conversations clean --yes <会话号>；Claude 与 agy 归档只在 AgentHub 折叠，Claude 无原生单会话删除、只从 AgentHub 移除并如实说明；绝不手删官方内部文件；原生会话号必须是 UUID | Aaron
2026-12-09 | 已定 | 主界面改为路线 B：“自家网页面板为唯一本体，宿主只负责打开”。同一份 mcp-app/panel.ts 跑两种容器：MCP Apps iframe（保留，Antigravity 现用，行为不变）与 Daemon 托管的独立网页 GET /panel（首屏快照内嵌进页面、零请求首绘；按钮同源 POST /api/panel/call 直连 Daemon，不经宿主）。Claude 宿主因官方 bug 不转发 callServerTool，降级为只读卡片 + 打开独立面板；agy 后续用 sidecar 把同一网页嵌进侧栏。独立网页无宿主发消息能力时，“同步给主控”照常落账并把 sync_message 复制到剪贴板。面板以加载时间为主约束，体积闸门为次 | Aaron
2026-12-09 | 已定 | POST /api/panel/call 鉴权为“主令牌 Bearer 或浏览器同源 Origin”任一（POST 强检 Origin），由此接手 / 插话 / 归档 / 删除等面板动作对同源网页开放；理由：同用户本机进程本就能读 runtime.json 拿主令牌，子代理进程组仍由连接守卫在鉴权前 403。GET /panel 的 CSP 只按哈希放行页面自带模块脚本，connect-src 'self'，frame-ancestors 'none'（嵌入策略留给 sidecar 步骤再定） | Aaron
2026-12-09 | 已定 | 入口统一到新面板：Daemon 首页 / 直接给新面板（托盘双击、agenthub ui、spawn 自动弹页、status_url 都落到它），/panel 同义；旧 web/ 状态页挪到 /legacy 暂留，只为它的设置抽屉，待设置按侧边栏 UI 并入新面板后删除。新面板轮询不连 WS，最近 20 秒内有 /api/panel/call 即视为开着，spawn 不再重复弹页 | Aaron
2026-12-09 | 已定 | 面板成为唯一界面：旧 web/ 状态页（含 /legacy、build:web、tests/web）删除，设置抽屉的 6 项（授权范围、无动静提醒、自动轮数上限、空闲回收、派任务自动弹页、开机自启）并入面板右列顶部齿轮，网页与 MCP Apps 两种容器共用（app_config / app_set_config，均经 Daemon /api/panel/call，其余配置不经面板暴露）。面板体积闸门由 80KB 放宽到 96KB（主约束为加载时间）。/ws/ui 与 /api/config 等后端接口暂留，供日后面板改推送 | Aaron
2026-12-09 | 已定 | Antigravity 侧栏采用插件 sidecar（学 cospan）：agenthub install-agy 往 ~/.gemini/config/plugins/agenthub/ 写 plugin.json + sidecars/agenthub_panel/sidecar.json（侧栏与辅助栏两个入口）；sidecar（dist/sidecar/agy-sidecar.js）只做薄转发：页面取 Daemon 的 /?host=antigravity 并去掉禁止嵌入头，按钮的 /api/panel/call 校验 Antigravity 下发的 X-Sidecar-Token 后以主令牌转给 Daemon；Daemon 未运行时给自动刷新的等待页。面板只有一份；MCP Apps 的 open_panel 暂留作备用，sidecar 实测稳定后再定去留 | Aaron
2026-12-09 | 已定 | Antigravity 装了侧栏 sidecar 后只留一个面板：MCP 服务检测到 ~/.gemini/config/plugins/agenthub/sidecars/agenthub_panel/sidecar.json 时不再声明旧的 aux_pane/global 入口、open_panel 不带面板 UI，只提示去侧栏并经 Daemon 让侧栏选中任务（聊天卡片点击同理）；侧栏面板按 Antigravity 给的 conversationId（URL 或 workspace-change 推送）自动展开并选中本对话的子代理，取代旧面板的“本对话”绑定。未装插件时行为不变 | Aaron
2026-12-09 | 已定 | 除装了侧栏插件的 Antigravity 外，面板统一开独立小窗：按用户自己设的默认浏览器开（读 UserChoiceLatest 再 UserChoice），Chromium 系（Chrome / Edge / Brave / Vivaldi）用 --app 应用窗口，Firefox 等退回普通打开，不定死 Edge。Claude 等宿主的 open_panel 不再带面板 UI，改由 Daemon 开小窗；聊天卡片只看，带「打开面板」按钮（ui/open-link 打开 /open-panel，宿主拒绝时复制地址）；托盘双击、agenthub ui、派任务自动弹页同样开小窗。同宿主面板 20 秒内刷新过就只让它选中任务不再开新窗，手动开窗 3 秒节流，/open-panel 只接受顶层导航 | Aaron
2026-12-09 | 已定 | Claude 桌面 Code 里面板开在右侧内置浏览器：实测 Claude 只放行 https 的 ui/open-link（会弹确认、开默认浏览器），拒绝本机 http；卡片直连 Daemon 被沙箱 CSP 拦（声明 connectDomains 也无效）。所以 MCP 服务说明（进每个主控系统提示词）写明：有内置浏览器就在 spawn 后、用户要看面板时、卡片点击后，把 panel_page_url 开在内置浏览器（复用已开的 AgentHub 标签），不弹外部窗口；spawn 结果与 open_panel(window:false) 给出 panel_page_url。卡片按钮先试 open-link 弹小窗，宿主拒绝时经 ui/update-model-context 悄悄告诉主控，不在对话里留消息 | Aaron
2026-12-09 | 已定 | Codex 适配先走“插件扩展”侧栏入口，不用打插件包（config.toml 里直接配的服务器即可）：客户端是 codex 时 open_panel 带 openai/ui entrypoints（thread、global），无界面能力的连接也列出它和页面资源（ChatGPT 桌面端靠这种连接发现入口；Codex CLI 调它弹独立小窗）；桌面端内嵌现有 MCP Apps 面板，按调用里的 _meta.threadId 自动归组并绑定本对话。内置浏览器方式暂缓。用户实测能派发、能显示；主控调 open_panel 默认开成右侧标签页，聊天卡片取消 ChatGPT 默认的 200px 最小高度，卡片点击只切换已打开的面板（自己开标签页需打插件包）；ChatGPT 重启后旧面板的 scope_id 按 _meta.threadId 认回本对话（其他宿主仍返回 expired） | Aaron
2026-12-09 | 已定 | 性能与解耦重构（分支 refactor/perf-decouple，Aaron 授权按 A→B→C 一次做完）：A 存储层——事件原地追加并按 seq 二分查询、registry 连续保存合并写盘、核心层全量取任务一次排序；B 拆大文件、对外 API 与行为不变——task-manager.ts 拆为门面 + 8 个协作模块（20a–20h），http-server.ts 拆为组合根 + 10 个模块（21a–21j），mcp/server.ts 拆为组合根 + 7 个模块（23a–23g），mcp-app/panel.ts 拆为入口 + panel/ 9 个模块（构建按固定顺序拼接并检查顶层重名）；C 面板增量更新（见下一条） | Aaron
2026-12-09 | 已定 | 面板增量更新（C）：panel-detail / app_snapshot / app_task_detail 接受面板已持有的不变回合前缀（known_timeline + known_turns + known_turn_id，最后两个回合永远重发，对不上就整份），回 turns_from 与 timeline_key；面板合并尾部并按回合对象复用节点。独立网页面板订阅同源 /ws/ui 做“提前刷新”信号（去抖 250ms，数据仍走 app_snapshot），流式输出不再最多晚 2 秒；MCP Apps iframe 与 Antigravity sidecar 照旧纯轮询。用户可感知的变化仅此一项：独立网页里子代理输出出现得更快 | Aaron
