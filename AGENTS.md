# AgentHub · Agent 入口

通用底座：让任意 Harness 当主控，调度任意 Harness 当子代理，过程实时可见、随时可接手。
当前阶段：4 最小原型（前置见 `docs/charter.md`、`docs/phase1-research.md`、`docs/requirements.md`、`docs/design.md`、`docs/blueprint.md`）。

## 规则

- 用户 参与每个阶段：先列出问题和选项，用户 拍板后才写文档或代码；阶段闸门没过，不进入下一阶段。
- 没定的事不写死；决策只认 `docs/decisions.md`。
- 只通过各家官方本地接口驱动官方进程；不读写、不转发凭证、不反代。
- 机器规则见 `D:\Develop\AGENTS.md`；涉及安装、运行时、路径时先读 `D:\Develop\environment-map.md` §0。
- 临时文件和实测日志只放 `.local/`（不进 Git）。
- 未经 用户 批准，不提交、不推送、不发布、不装软件。
