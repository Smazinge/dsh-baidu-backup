# 更新日志

每个版本的完整源码快照在 `versions/` 下，规则见 `docs/VERSIONING.md`。

## v0.5.1 — 2026-12-02

- README 增加「项目位置与版本」说明块，指向 `docs/VERSIONING.md` 与 `CHANGELOG.md`
- `scripts/new-version.ps1` 增加 `-NoLog` 开关（只打快照、不写本文件，避免重复记录）
- 快照：`versions\v0.5.1-20261202`

## v0.5.0 — 2026-12-02

项目整体迁入工作区 `H:\DSH\space\项目\百度网盘自动备份插件`，并建立「每次更新一个新版本号 + 一份快照」的机制。

- 新增 `docs/VERSIONING.md`、`scripts/new-version.ps1`、`CHANGELOG.md`
- 工作副本留在目录根部（DSH profile 的 `link:` 指向该路径），历史版本快照放 `versions/`
- 版本号升至 0.5.0：0.4.0 发布后累积的改动一次归入（百度容量语义修正、凭证到期告警、`/status` 带账号名、内置 AppKey 获取教程、文档端口占位符）
- 快照：`versions\v0.5.0-20261202`（41 个文件 / 343225 字节）

## v0.4.0 — 2026-11-29

第一个公开发布版：`dsh-baidu-backup` 支持百度网盘备份，使用者自备开放平台应用凭证。

- 备份 `.dsh` 与工作区到自己的百度网盘 `/DSH备份/`
- 设置页（`settings.section`）：应用凭证、账号容量、自动备份、工作区目录、立即备份 / 预演
- 定时器 + Windows 计划任务双通道，共用同一份运行状态
- 可选夸克后端（官方 CLI 1.0.25），与百度二选一
