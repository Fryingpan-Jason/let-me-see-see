# 让我看看（let-me-see-see / lmss）· Agent 入口

让任意 Harness 当主控，调度任意 Harness 当子代理，过程实时可见、随时可接手。

改代码前读 `docs/architecture.md`；设计取舍见 `docs/decisions.md`，要推翻其中某条先问使用者。版本升级与发版流程见 `docs/releasing.md`。

## 规则

- 只通过各家官方本地接口驱动官方进程；不读写、不转发凭证、不反代。
- 改完跑 `npm test`。
- 临时文件和实测日志只放 `.local/`（不进 Git）。
- 日常开发直接基于 `main` 分支，不再使用本地或远端 `dev` 分支；公开仓库从无历史的干净初始提交开始。
- 未经使用者批准，不提交、不推送、不发布、不装软件。
