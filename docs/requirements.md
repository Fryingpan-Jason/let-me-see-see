# AgentHub 需求与范围（第一版）

状态：已审定（阶段 2 闸门已于 2026-12-06 通过）· 修订 2026-12-06  
前置输入：[charter.md](./charter.md)、[decisions.md](./decisions.md)、[phase1-research.md](./phase1-research.md)

---

## 1. 目标与第一版边界

第一版的核心目标是打通**日常多代理交互闭环**：用户在任意一家主控 Harness（Claude Desktop / Antigravity App / Codex App 或各家 CLI）中工作时，主控可通过 MCP 无缝唤起另外任意一家的官方 CLI 当子代理；用户通过极简本地状态网页实时看到每个子代理在做什么；发现跑偏时可一键弹出原生 CLI 接手纠偏，完成后交还主控或彻底接管；任务**没有终点（不设归档）**，任何历史或中止的任务均可随时凭短编号继续返工重激活，无需重复喂上下文。

- 首批支持三家官方 CLI 子代理：**Claude Code**、**Antigravity（`agy`）**、**Codex**。
- 运行平台：**本机 Windows**（普通用户态独立进程常驻）。
- 与业务项目解耦：不绑定新 Truant 或任何具体仓库，保留本地接口供未来流水线接入。

---

## 2. 参与角色与职责边界

| 角色 | 职责 | 明确不负责 |
| --- | --- | --- |
| **主控 Harness** | 理解用户目标、决定何时派谁（及是否用 git worktree / 指定模型）、判断子代理回复是“已完成”还是“在提问”、按游标接收事件并推进主任务；无后台程序时有 shell 可执行 `agenthub start`，无 shell 则转告用户执行 | 不直接管理底层子进程与长 `session_id` |
| **AgentHub Daemon** | 作为唯一独立后台进程托管子代理生命周期与官方结构化连接、空闲自动回收、持久化 `短编号 ↔ session_id / owner_token` 与递增事件流、执行全部护栏与本地安全校验、调度原生 CLI 接手 | 不实现代理循环、不直接调模型 API、不碰凭证、不猜回复语义、不托管 git worktree、不自动由 MCP 暗中拉起 |
| **子代理官方 CLI** | 在各自官方 Harness 内完成任务，**自由保留使用其自家内置子代理与并行能力** | 全面禁止调用 AgentHub（MCP 与所有 CLI 子命令含只读均拒绝），禁止子代理之间绕过主控互相读取状态或历史 |
| **人类用户（Aaron）** | 启动 Daemon（或放行主控执行 `agenthub start`）、在主控发号施令、在状态页围观进度与异常；按需点 `[接手]` 在原生 CLI 中纠偏，再点 `[交还给主控]` 或 `[彻底接管]` | 无需记忆长 `session_id`，无需手工切目录或手工敲 `--resume` |

---

## 3. 核心用户故事

### US-1：独立启动 Daemon、并行派发双子代理与实时围观
- **流程**：
  1. 若 Daemon 尚未运行，主控调用任何 `agenthub` MCP 工具都会立刻收到明确提示：`"AgentHub 未运行，请执行 agenthub start"`（有 shell 的主控可自行执行 `agenthub start`，无 shell 的如 Claude Desktop Chat 标签则转告用户在终端运行）；
  2. `agenthub start` 以**独立进程**拉起本机单实例 Daemon（脱离调用者的进程树、Job Object 与终端），重复执行幂等（已在运行则提示“已在运行”）；
  3. 主控连续调用两次 `spawn`（例如分别派发 Codex 与 Antigravity，各自传入 `cwd`、任务说明、可选 `model` 与可读 `name`），两次调用均**立即返回**短编号（如 `#1 codex-review`、`#2 agy-research`）、`owner_token` 及纯净的状态页 URL（**不带任何令牌或登录码**）；
  4. 用户首次通过 `agenthub ui` 为浏览器种下本次 Daemon 生命周期内有效的 `HttpOnly` Cookie，之后直接点击 `status_url` 即可免登进入（未登录访问时网页直接提示“请运行 `agenthub ui`”）；在按最近活动时间排序的列表中实时（**2 秒内**）看到两个 `working` 子代理的折叠进度流、耗时与底部改动文件汇总。

### US-2：游标回传、空闲自动回收与短编号返工重激活
- **流程**：
  1. 子代理说完一轮，Daemon 通过官方结构化协议收到回合结束事件与回复正文，写入带**全局单调递增序号 `seq`** 的事件流，状态由 `working` 转为 `idle`；
  2. 主控使用游标调用 `wait(after_seq=...)`（有事件 **1 秒内**返回），拿到截断后的最新回复与事件类型（AgentHub 不区分“完成”还是“提问”，完整内容可调 `transcript` 分页读）；事件**不在取走时删除**，按保留策略滚动裁剪（见 §5.1），客户端超时取消或重调绝不丢事件；
  3. 任务停留在 `idle`（或 `paused_round_limit`、`quota_exhausted`）且无人接手满 **10 分钟（可配置）**后，Daemon 自动按协议关闭其后台结构化进程释放资源，**任务状态与会话记录保持不变**；
  4. 主控后续随时（包括进程已被空闲回收、或被 `cancel` 中止、或 Daemon 重启后）调用 `reply(#1, 新指令)`，Daemon 自动按持久化的 `(harness, profile, cwd, session_id)` 无感重新挂载原会话，上下文完整保留。

### US-3：半路发现跑偏 → 一键 `[接手]` 弹原生 CLI → `[交还给主控]`
- **流程**：
  1. 用户在状态页看到 `#1` 跑偏，点击 `[接手]`；
  2. 状态进入 `handing_off`，Daemon 立刻向主控事件队列写入 `user_takeover`（避免主控在 `wait` 里干等）并拒绝主控新的 `reply`；
  3. Daemon 向后台结构化进程发送官方优雅打断（`session/cancel` / `control_request: interrupt` / `turn/interrupt`），等待回合收尾后关闭后台进程（若打断超时，例如默认 10 秒未停，则通过 Job Object 强杀后继续）；**`handing_off` 期间恰好自然结束的回合结果不发给主控**，由后续交还覆盖；
  4. Daemon 拉起可见本地终端（优先 `wt.exe`，兜底 `cmd /c start`）执行 `agenthub attach #1`（**接手终端排除在 Daemon 的 Job Object 之外**）：`attach` 设置 `cwd`、`profile` 并注入 `AGENTHUB_CHILD=1`，启动官方原生 CLI `--resume <session_id>`，同时与 Daemon 保持一条带令牌长连接；连上后状态转为 `takeover`；
  5. 若终端未能拉起或 `attach` 在等待上限（默认 30 秒）内未连上，会话仍完好，任务不进入 `failed`，而是落回 `takeover_done`（锁住主控 `reply`）并附明确错误提示，允许用户直接重试 `[接手]` 或点 `[交还给主控]`；
  6. 用户在 100% 原生 CLI 界面中对话纠偏，结束后 `/exit` 或直接点窗口 ✕ 关闭终端；**`attach` 长连接一断即视为 CLI 已退出**，状态转为 `takeover_done`（终端关闭不自动交还）；
  7. 用户回状态页点 `[交还给主控]`，弹出极简确认条（带**可选一句给主控的备注**，留空即一键交还）；Daemon 通过官方接口读回最新有效文本回复（Codex `thread/read`、Antigravity `session/load`、Claude 官方 Agent SDK `getSessionMessages` 倒序取最后一条非空 `text` 块）：
     - 读回成功 → 状态转 `idle`，自动往返轮数清零，打包最新回复 + 可选备注写入 `handback_completed` 事件通知主控（若接手期间一轮都没聊，仍照常交还并注明“接手期间没有新回合”）；
     - 读回失败 → 停留在 `takeover_done` 并展示明确错误提示，允许重试交还或再次接手。

### US-4：彻底接管（统一弹原生 CLI，仅 `takeover_done` 直接标结；事后仍可反悔交还）
- **流程**：
  - 在 `working` / `idle` / `paused_round_limit` / `quota_exhausted` 态点 `[彻底接管]`：**当场写入唯一一次** `user_detached` 事件释放主控等待，统一进入 `handing_off`（标记 `detach=true`）→ 若有活跃后台进程则先优雅打断并关闭 → 弹出原生 CLI 接手 → 退出终端（或拉起失败/超时）后落入 `detached`（落入时不再重复发 `user_detached`）；
  - 在 `takeover_done` 态点 `[彻底接管]`（用户刚刚关掉接手终端，决定不再交还）：直接切入 `detached` 并**当场写入唯一一次** `user_detached` 事件，不再重复弹出终端；
  - 在 `handing_off` / `takeover` 态（`detach=false`）点 `[彻底接管]`：**当场写入唯一一次** `user_detached` 事件，并升级标记 `detach=true`（终端退出后直接落入 `detached`，不再重复发送）；
  - 在 `detached` 态：用户可随时点 `[再次接手]` 弹原生 CLI 继续聊（退出后回到 `detached`）；**也允许随时反悔点 `[交还给主控]`**（带可选备注，官方接口读回最新回复成功后回到 `idle`、轮数清零并发 `handback_completed` 事件）。

### US-5：多主控窗口严格归属与随时认领
- **流程**：
  1. 同一桌面 App 内两段主控对话 A、B 各自首次 `spawn` 获得独立 `owner_token`（`own_aaa`、`own_bbb`）；
  2. `reply` 与 `cancel` **必须携带匹配的 `owner_token`**，否则一律拒绝并提示 `"归属不匹配，请先调用 claim 认领任务"`；
  3. 任意新主控对话可在任意时刻调用 `claim(#1)`（“孤儿”由用户说了算，AgentHub 不猜测原对话是否已关闭），认领成功后归属转移给新 `owner_token`，并向原归属方事件队列写入 `claimed` 通知事件。

### US-6：异常护栏、防递归全面封锁与优雅停机
- **无活动看门狗超时**：`working` 态连续超过阈值（暂定默认 5 分钟，可配置）无任何协议事件时，**不强杀进程**，在状态页标黄告警（`stalled_warning`）并写入 `watchdog_timeout` 事件通知主控。
- **无人值守往返软上限**：第 N 轮（暂定默认 6 轮，可配置）自动往返结束时，**这一轮回复正文照常发给主控**，同时状态直接转为 `paused_round_limit`（不经 `idle`）；用户在网页点 `[继续放行]`（计数清零、转 `idle` 并发 `resumed_by_user` 事件）或完成一次接手交还后计数清零。
- **额度用尽独立状态**：识别到限流/额度用尽/过载时进入 `quota_exhausted`（标红）并通知主控，主控在此时不可直接 `reply`；待用户处理完额度问题后，在网页点 `[重试]`——Daemon 优先原样重发导致失败的那条最后指令（若该指令已落盘且仅中途中断，则补发“额度已恢复，请继续完成上一轮未完任务”）并转回 `working`；用户也可点 `[接手]` 亲自处理。
- **同目录可能冲突提醒**：结合结构化工具事件（路径规范化）与轻量工作区差量，同目录下多代理改动同一文件时，状态页标红提示“可能冲突”并在主控事件中附冲突路径。
- **子代理全面禁调 AgentHub（保留自家内置子代理）**：`AGENTHUB_CHILD=1` 时，MCP 返空工具列表，CLI 拒绝除 `--version` / `--help` 外的**全部子命令（含只读 `status`、`watch`）**；`attach` 拉起原生 CLI 时同样注入 `AGENTHUB_CHILD=1`。理由：① 每轮结果已自动交给主控；② 防止子代理绕过主控暗中协作破坏“过程可见”；③ 防止提示词注入通过对话记录在子代理间扩散。同时明确保留各家子代理自由使用自家内置子代理与并行能力。
- **限定范围授权包装语**：首轮自动注入限定授权语（仅授权当前工作目录读写与常规本地命令；提交、推送、安装、发布、付费与外部不可逆操作须停下回报主控），配置化且在网页可见可改。
- **`agenthub stop` 优雅停机**：按协议逐个正常关闭后台结构化进程（Codex 先发 `thread/unsubscribe`）→ 等待退出 → 超时者通过 Job Object 强杀 → 逐个核对零后台残留进程 → 输出报告“正常关闭 X 个 / 强制结束 Y 个”。正在进行的接手原生终端**不受影响**。

---

## 4. 子代理会话状态机（无终点、无归档）

> 说明：`handing_off` 内部携带一个布尔标记 `detach_mode`（`false` = 普通接手，退出回 `takeover_done`；`true` = 彻底接管，退出回 `detached`）。无活动看门狗超时是 `working` 态上的告警标记 `stalled_warning`，不改变状态。

```mermaid
stateDiagram-v2
    [*] --> starting: spawn
    starting --> working: 进程就绪并发出首轮
    starting --> idle: Daemon重启恢复(已获session_id，发interrupted_by_restart)
    starting --> failed: 启动失败或cancel/[中止](尚未拿到session_id)

    working --> idle: 回合正常结束(未达上限) / cancel / [中止] / 进程崩溃(发turn_failed) / Daemon重启恢复
    working --> paused_round_limit: 第N轮自动往返结束(附本轮回复)
    working --> quota_exhausted: 检测到额度用尽或过载
    working --> handing_off: 用户点 [接手](detach=false) 或 [彻底接管](detach=true)

    idle --> working: 主控 reply 返工/续聊(空闲已回收则自动resume)
    idle --> handing_off: 用户点 [接手](detach=false) 或 [彻底接管](detach=true)

    paused_round_limit --> idle: 用户点 [继续放行](轮数清零)
    paused_round_limit --> handing_off: 用户点 [接手](detach=false) 或 [彻底接管](detach=true)

    quota_exhausted --> working: 用户点 [重试](重发最后指令)
    quota_exhausted --> handing_off: 用户点 [接手](detach=false) 或 [彻底接管](detach=true)

    handing_off --> takeover: 打断完成(或超时强杀)且 attach 长连接建立
    handing_off --> takeover_done: 终端未拉起/30s超时/Daemon重启(detach=false，保留会话可重试)
    handing_off --> detached: 终端未拉起/30s超时/Daemon重启(detach=true)

    takeover --> takeover_done: attach长连接断开(含点✕关窗)或重启重连超时(detach=false)
    takeover --> detached: attach长连接断开或重启重连超时(detach=true)

    takeover_done --> idle: 用户点 [交还给主控] 且官方读回成功(轮数清零)
    takeover_done --> handing_off: 用户点 [再次接手](detach=false)
    takeover_done --> detached: 用户点 [彻底接管]

    detached --> handing_off: 用户点 [再次接手](detach=true)
    detached --> idle: 用户点 [交还给主控] 且官方读回成功(轮数清零)
```

### 状态 × 操作许可矩阵（与上图 1:1 严格对齐）

> 语义约定：① `failed` 严格仅表示“尚未拿到 `session_id` 的启动失败（无会话）”；已有 `session_id` 后的子代理进程崩溃统一转回 `idle` 并发 `turn_failed` 事件，允许主控 `reply` 重做（符合“任务没有终点”）。② 每次用户触发 `[彻底接管]` 动作时**当场只发一次 `user_detached` 事件**，后续从 `handing_off`/`takeover` 落入 `detached` 时不再重复发送。

| 状态 | 空闲 10 分钟回收 | 主控 `reply` | 主控 `cancel` | 触发 `wait` 新事件 | 网页可用主操作 |
| --- | --- | --- | --- | --- | --- |
| `starting` | 否 | 拒绝（启动中） | **允许**（终止启动 → `failed`） | 启动失败发 `failed`；重启恢复已获会话发 `interrupted_by_restart` | `[中止]`（禁用接手/彻底接管） |
| `working` | 否（启用看门狗告警，不强杀） | 拒绝（运行中） | **允许**（优雅打断 → `idle`） | `turn_completed` / `turn_failed` / `round_limit_reached` / `quota_exhausted` / `watchdog_timeout` / `user_takeover` / `user_detached` / `interrupted_by_restart` / `interrupted_by_stop` | `[接手]` `[彻底接管]` `[中止]` |
| `idle` | **是**（关后台进程、状态不变） | **允许**（需匹配 `owner_token`，进程已回收则自动 `resume`） | 幂等返回已在 `idle` | 回合结束/失败/交还/放行事件已入队；点彻底接管发唯一一次 `user_detached` | `[接手]` `[彻底接管]` |
| `paused_round_limit` | **是** | 拒绝（待用户放行） | 幂等返回无运行中回合 | 进入时发 `round_limit_reached`（附当轮回复）；放行发 `resumed_by_user`；点彻底接管发唯一一次 `user_detached` | `[继续放行]` `[接手]` `[彻底接管]` |
| `quota_exhausted` | **是** | 拒绝（额度耗尽，须用户点重试或接手） | 幂等返回无运行中回合 | 进入时发 `quota_exhausted`；点彻底接管发唯一一次 `user_detached` | `[重试]` `[接手]` `[彻底接管]` |
| `handing_off` | 否 | 拒绝（“用户接手中”） | 拒绝（“用户接手中”） | 进入时发 `user_takeover`（若由彻底接管进入则发唯一一次 `user_detached`）；**期间自然结束的回合结果不发给主控** | `[彻底接管]`（仅 `detach=false` 时可升级为 `detach=true` 并发唯一一次 `user_detached`） |
| `takeover` | 否（终端独立运行，排除在 Job Object 外） | 拒绝（“用户接手中”） | 拒绝（“用户接手中”） | 仅在 `detach=false` 升级为彻底接管时发唯一一次 `user_detached`；其余不发回合事件 | `[彻底接管]`（仅 `detach=false` 时可升级，退出后直接进 `detached`） |
| `takeover_done` | 否（无后台进程） | 拒绝（“等待用户交还”） | 拒绝（“等待用户交还”） | 点交还成功发 `handback_completed`；点彻底接管发唯一一次 `user_detached` | `[交还给主控]`（带可选备注） `[再次接手]` `[彻底接管]` |
| `detached` | 否 | 拒绝（“用户已彻底接管”） | 拒绝（“用户已彻底接管”） | 点交还成功发 `handback_completed`（进入本态时不重复发 `user_detached`） | `[交还给主控]`（带可选备注） `[再次接手]`（`detach=true`） |
| `failed` | 否 | 拒绝（尚未建立会话） | 幂等返回无运行中回合 | 进入时发 `failed` | 仅查看错误信息（无会话，不提供接手/彻底接管） |

### Daemon 重启后的状态恢复规则（全状态覆盖）
- **`working`**：后台结构化进程已随 `KILL_ON_JOB_CLOSE` 结束 → 转为 `idle`，并向主控写入 `interrupted_by_restart` 事件（说明最后一轮未完成）。
- **`starting`**：若磁盘已记录 `session_id` → 转 `idle` 并写 `interrupted_by_restart`；若尚未拿到 `session_id` → 转 `failed`。
- **`handing_off`**：若已建立 `session_id` → 按 `detach_mode` 转 `takeover_done`（`false`）或 `detached`（`true`），并附提示允许重试接手；若无 `session_id` → 转 `failed`。
- **`takeover`**：原生接手终端仍在独立运行，`attach` 自动向重启后的 Daemon 重连；超过重连等待上限（默认 30 秒）仍未连上，则按 `detach_mode` 转 `takeover_done` 或 `detached`。
- **`idle` / `paused_round_limit` / `quota_exhausted` / `takeover_done` / `detached` / `failed`**：保持原状态不变，待后续 `reply` / `[重试]` / `[接手]` 按需重挂。

---

## 5. 对外接口需求规格

### 5.1 7 个 MCP 工具（服务名固定为 `agenthub`）

> 通用前提：① 若 Daemon 未运行，所有工具直接返回明确提示：`"AgentHub 未运行，请执行 agenthub start"`；② 若检测到 `AGENTHUB_CHILD=1`，MCP Server 返回空工具列表并拒绝所有调用。

| 工具 | 核心输入 | 核心输出 | 关键行为与校验约束 |
| --- | --- | --- | --- |
| `spawn` | `harness`、`cwd`、`prompt`；可选 `name`、`model`、`profile`、`owner_token`、`owner_label` | `task_id`、`owner_token`、`status_url`（纯净无登录码）、`state`、`latest_seq` | **立即返回不阻塞**；首轮自动拼入限定授权包装语；默认全自动模式 |
| `wait` | `owner_token` 或显式 `task_ids`；`after_seq`（全局单调递增游标，默认 0）；可选 `timeout_seconds` | 事件数组（每条含全局递增 `seq`、事件类型、截断后回复正文与 `truncated` 标记）+ `last_seq` | **游标模式，不在取走时删除事件**；事件按**全局保留策略**裁剪（暂定全局保留最近 5000 条或 7 天，可配置），若 `after_seq` 早于保留范围则返回 `cursor_expired` 提示“游标过期，请用 `status` 同步”；有新事件 **1 秒内**返回，超时返回 `still_running`；默认超时暂定 45s；事件类型含 `turn_completed`、`turn_failed`、`handback_completed`、`user_takeover`、`user_detached`、`claimed`、`watchdog_timeout`、`round_limit_reached`、`quota_exhausted`、`interrupted_by_restart`、`interrupted_by_stop`、`resumed_by_user`、`failed` |
| `reply` | `task_id`、`message`、`owner_token`（必填） | `task_id`、`state` | **强制归属校验**（不匹配则拒绝并提示“请先调用 `claim`”）；仅 `idle` 态放行；后台进程已回收或重启过则自动按 `session_id` 无感重挂；计入无人值守往返轮数 |
| `status` | 可选 `owner_token`、`task_id`、`limit`、`before`（分页游标） | 按最近活动时间倒序的任务列表（短编号、状态、看门狗标记、最近动作摘要、改动文件数、可能冲突标记、`latest_seq`、`status_url`） | 瞬间非阻塞返回；不消耗事件 |
| `cancel` | `task_id`、`owner_token`（必填） | 终止结果与最终状态（`idle` 或 `failed`） | **强制归属校验**；打断当前回合并回到 `idle`（会话保留，不删除/不归档）；`starting` 态终止则回 `failed`；超时按 Job Object 强杀后台进程 |
| `transcript` | `task_id`；可选 `offset`、`limit` | 分页后的消息列表与总数 | 查阅 `wait` 截断后的完整历史；Claude 在 `/compact` 后按“摘要 + 后续对话”语义返回 |
| `claim` | `task_id`；可选 `owner_token`、`owner_label` | 新的归属 `owner_token` 与当前任务状态 | **随时允许**（AgentHub 不猜测原对话是否关闭）；认领成功后向原 `owner_token` 写入 `claimed` 事件 |

### 5.2 命令行工具（CLI）
> 通用拦截：`AGENTHUB_CHILD=1` 时，CLI 拒绝除 `--version` 与 `--help` 外的**全部子命令**（包括只读的 `status`、`watch`）。

- `agenthub start`：**唯一后台启动入口**；以独立进程启动单实例 Daemon（脱离调用者进程树、Job Object 与终端），重复执行幂等提示“已在运行”。
- `agenthub stop`：按协议逐个优雅关闭后台结构化进程（Codex 先发 `thread/unsubscribe`）→ 等待退出 → 超时用 Job Object 强杀 → 逐个核对无后台残留进程 → 输出“正常关闭 X 个 / 强制结束 Y 个”。**接手中的原生终端不受影响**。
- `agenthub ui`：**主要网页登录入口**；通过本地带令牌通道向默认浏览器种下 `HttpOnly`、`SameSite=Strict` 会话 Cookie（有效期持续到 Daemon 下次重启）并打开状态页。
- `agenthub attach <task_id>`：供 `[接手]` / `[彻底接管]` 弹出终端运行的包装命令——设好 `cwd`、`profile` 并**注入 `AGENTHUB_CHILD=1`**，拉起官方原生 CLI `--resume <session_id>`，并与 Daemon 维持带令牌长连接（连上上报 `takeover`，断连即视为 CLI 退出；Daemon 重启时自动重连）。
- `agenthub watch <task_id | --owner <token>> [--after-seq <n>]`（增强能力）：基于同一游标机制的极轻阻塞监听命令，收到新事件后打印并退出，供支持后台命令自动唤醒的主控实现零消耗休眠与自动叫醒。

### 5.3 本地状态网页（第一版严格限定 5 块）
参照 Antigravity 右侧子代理面板的紧凑分栏风格：
1. **最近活动任务列表（无“已归档”分组）**：按最近活动时间倒序排列（可按运行中 / 异常待处理 / 接手中与待交还 / 空闲与已接管分组置顶），默认显示上限 N 条、底部滚动加载更多；展示短编号与名称、Harness 标识、主控标签、运行时长、告警红/黄点。
2. **折叠式实时事件流**：主区按阶段折叠显示（如 `Worked for 20s >` + 一句动作摘要），事件 **2 秒内**上屏，点击展开工具调用与输出细节。
3. **底部文件改动汇总条**：显示改动文件数与规范化路径列表；同目录多代理改同一文件时标红提示「可能冲突」。
4. **顶部操作栏**：严格按 §4 许可矩阵动态显示按钮（`[接手]`、`[交还给主控]`（带可选备注框）、`[彻底接管]`、`[继续放行]`、`[重试]`、`[中止]`，**无归档按钮**）。
5. **极简设置抽屉**：查看与修改「限定授权包装语」、看门狗超时分钟数、无人值守往返软上限、空闲自动回收分钟数。

---

## 6. 非功能要求、异常容错与安全约束

- **本机安全与防云端令牌泄露**：
  - HTTP 与 WebSocket 服务仅监听 `127.0.0.1`；Daemon 每次启动生成随机高熵主令牌；
  - 所有 HTTP 与 WebSocket 请求强制校验 `Host` 白名单（仅 `127.0.0.1` / `localhost`）与 `Origin`（防跨站请求与 DNS 重绑定）；
  - **`status_url` 彻底不带任何令牌或登录码**（绝不进入 Claude / ChatGPT 云端对话记录与浏览器历史）：`agenthub ui` 作为主要登录途径，通过本地带令牌通道为浏览器种下 `HttpOnly`、`SameSite=Strict` Cookie，**Cookie 有效期持续到 Daemon 下次重启**；未登录时直接打开 `status_url` 则提示“请运行 `agenthub ui` 登录”；
  - `attach`、`watch`、MCP 与 Daemon 之间的本地通信（含长连接）一律携带本地令牌认证。
- **零凭证原则**：绝不读取、存储、复制或转发三家任何 OAuth/API 凭证文件；不轮询官方 usage 接口；启动纯订阅子代理前显式清空子进程环境中的残留 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY`。
- **进程隔离与 Job Object 边界**：
  - Daemon 以普通用户态独立进程常驻（非 Windows 服务）；
  - **Windows Job Object（`KILL_ON_JOB_CLOSE`）只绑定后台运行的结构化子代理进程，严禁绑定 `attach` 弹出的原生 CLI 接手终端**，确保 Daemon 退出或崩溃时清光后台子代理且不误杀用户正在用的原生终端。
- **原子持久化与崩溃已知损失**：
  - 登记表（`session_id`、`owner_token`、父子关系、状态）与事件队列（含 `seq`）均采用**先写临时文件、再原子改名替换**的方式落盘（落点见 [decisions.md](./decisions.md)：遵循专业开源标准用户数据目录，Windows 默认 `%LOCALAPPDATA%\AgentHub\`，支持 `AGENTHUB_DATA_DIR` 覆写，绝不落 `.local`），保证断电或崩溃不会写坏数据文件；
  - **已知损失如实告知**：Daemon 异常崩溃时，正在运行的那一轮会丢失，工作目录中可能残留改了一半的文件，需由用户借助 `git` 自行判断，最坏情况重做该轮；
  - **外部并发提示（第一版仅文档提示）**：请勿在 AgentHub 之外手工 `--resume` 同一活跃会话，否则可能与主控 `reply` 同时写同一会话（Claude 无会话文件锁）。
- **性能与实时性指标**：协议事件 **2 秒内**呈现在状态页；队列有新事件到达时 `wait` **1 秒内**返回。
- **协议容错**：直连本机官方二进制（不走 `npx`）；防损坏 NDJSON 行击穿流解析；主动打断 Claude 返回退出码 `1` 视为正常中断；Codex 关闭前显式 `thread/unsubscribe`；Antigravity 固定走 `agy acp` 入口。

---

## 7. 第一版明确不做（Out of Scope）

1. 任务归档与物理删除历史会话。
2. MCP 首次调用自动暗中拉起 Daemon、Windows 开机自启、系统托盘壳。
3. 网页内直接给子代理发消息聊天、网页内置逐行 Diff 审阅器。
4. 可视化多账号切换面板、跨账号接续会话、自动轮换配额。
5. 权限审批转发给主控代批；自动创建/合并/清理 git worktree。
6. 写入各家官方桌面 App 聊天列表或替代各家 App 界面；云端/多机部署；MCP Apps 原生侧边面板。

---

## 8. 第一版验收清单（AC-1 ～ AC-9，全部勾选即通过阶段 5）

- [ ] **AC-1（覆盖矩阵与实时观测）**：三大主控各自至少当一次主控——**Claude Desktop（明确分别测 Code 标签与 Chat 标签）**、**Codex App**、**Antigravity App**；三家子代理（Claude Code / Codex / `agy`）每家至少被派活一次（含可选 `model` / `name` 透传）；协议事件 **2 秒内**上屏，有事件时 `wait` **1 秒内**返回。
- [ ] **AC-2（三家完整交互式接手与带备注交还）**：**Claude Code、Codex、`agy` 三家子代理各自完整跑通一次**：运行中途点 `[接手]` → 优雅打断并一键弹原生 CLI `--resume` → 用户亲手聊几轮后关闭终端 → 状态变 `takeover_done`（不自动交还）→ 点 `[交还给主控]` 并填备注 → 事件入队后，正在 `wait` 的主控 **1 秒内**返回最新有效文本回复与备注并继续收尾。
- [ ] **AC-3（彻底接管、反悔交还与返工重激活）**：对运行中任务点 `[彻底接管]` 验证先优雅打断再弹原生 CLI 并落入 `detached`、主控仅收到**唯一一次** `user_detached` 且后续 `reply` 被拒；在 `detached` 态点 `[交还给主控]` 可读回最新回复并回到 `idle`；对 `idle` / `cancel` 中止 / `turn_failed` 后的任务，主控凭短编号 `reply` 可无感按原 `session_id` 续聊，上下文不丢。
- [ ] **AC-4（多对话严格归属与随时认领）**：同 App 两段主控对话各自 `spawn` / `wait` 不串台；未带匹配 `owner_token` 的 `reply` / `cancel` 被拒并提示先 `claim`；新对话随时 `claim` 成功且原归属方收到 `claimed` 事件。
- [ ] **AC-5（全部护栏实测生效）**：
  - ① 三家子代理均能正常调用自家内置子代理（具体验证：Claude 触发内置 `Agent` 子代理并在事件流观察到子代理调用；Codex 与 `agy` 按实际内置子代理能力验证，**若某家官方 CLI 实际不具备内置子代理能力则标为“不适用”，不强行硬测**；注：`agy` 防递归最终策略依赖第 3/4 阶段先拍板）；
  - ② 看门狗超时标黄告警且不强杀进程；
  - ③ 无人值守第 N 轮结束发回当轮正文并转 `paused_round_limit`，点 `[继续放行]` 清零计数转 `idle`；
  - ④ 额度用尽进入 `quota_exhausted` 标红并阻断主控 `reply`；
  - ⑤ 同目录改同一文件提示“可能冲突”；
  - ⑥ 授权包装语在网页可查看修改并生效；
  - ⑦ `agenthub stop` 或 Daemon 退出后零后台残留子进程（明确排除正在使用的接手终端）。
- [ ] **AC-6（本地安全与零云端令牌泄露）**：仅监听 `127.0.0.1`；无令牌/Cookie、伪造 `Host`（DNS 重绑定模拟）或跨站 `Origin` 的 HTTP/WebSocket 请求全被拒（401/403）；核查 `status_url` 与三家主控云端对话记录中**均不出现任何访问令牌或登录码**；`agenthub ui` 种下的 Cookie 在 Daemon 运行期间持续免登，重启 Daemon 后失效。
- [ ] **AC-7（代码可读性流程闸门）**：Aaron 已逐文件通读并确认全部模块符合第 3 阶段伪代码蓝图、无循环依赖、关键逻辑可读可维护。
- [ ] **AC-8（异常恢复）**：
  - ① 终端未拉起（或 `attach` 30 秒超时）时，会话完好并回到 `takeover_done`（或 `detached`）可重试，不进 `failed`；
  - ② 用户直接点终端窗口 ✕ 关闭接手终端，靠 `attach` 长连接断开即时识别退出并转 `takeover_done`；
  - ③ Daemon 在 `working` 和 `takeover` 状态下被强杀并重启，按 §4 恢复规则恢复（`working` 转 `idle` 发 `interrupted_by_restart`，`takeover` 终端存活并自动重连），且零后台孤儿进程；
  - ④ 主控 `wait` 被客户端取消或停掉后，用同一 `after_seq` 游标重调不丢事件；
  - ⑤ 额度用尽后点 `[重试]` 按定义重发最后一条指令；
  - ⑥ 空闲满 10 分钟后台进程被自动回收后，`reply` 按 `session_id` 无感重新挂载、上下文不丢；
  - ⑦ `agenthub stop` 报告“正常关闭 X 个 / 强制结束 Y 个”并逐个核对零后台残留进程；
  - ⑧ （第 4 阶段前置实测）三家子代理被 Job Object 强杀后可正常 `resume`（同步核查 `agy` `presence/<id>.lock` 是否残留并验证清理规则）。
- [ ] **AC-9（启动方式与子代理全面拦截）**：
  - ① Daemon 未运行时，任意 MCP 工具返回“AgentHub 未运行，请执行 `agenthub start`”；
  - ② 由主控 shell 执行 `agenthub start` 后关闭该主控 App，验证 Daemon 仍存活（若不存活则按已定决策收紧为仅用户在自己终端启动并记录在案）；
  - ③ 子代理（含 `attach` 弹出的原生终端）执行任意 `agenthub` 子命令（含只读 `status`/`watch`）与任意 MCP 工具均被拒绝（仅 `--version`/`--help` 放行）。
