# 版本管理约定

本项目的所有更新与维护都在 `H:\DSH\space\项目\百度网盘自动备份插件` 里进行。
**每更新一次，就新建一个版本号**，并留下一份不可变快照。

## 目录结构

```
百度网盘自动备份插件\
├─ lib\ docs\ locale\ scripts\ test\      ← 工作副本（DSH 直接链接的就是这里）
├─ package.json  CHANGELOG.md  README.md  ← 工作副本的版本号与说明
├─ versions\
│   ├─ v0.5.0-20261202\                   ← 每次更新留下的完整快照
│   └─ v0.5.1-20261205\
└─ *.tgz                                  ← 可选的发布包（不进快照）
```

为什么工作副本放在根目录而不放进版本文件夹：DSH 的 profile 用
`"dsh-baidu-backup": "link:H:/DSH/space/项目/百度网盘自动备份插件"` 指向这个目录，
路径一旦改动就要重新安装插件。所以**根目录永远是当前可用版本**，历史版本只作为快照留档。

## 怎么发一个新版本

```powershell
# 打完补丁（0.5.0 → 0.5.1），并写一句改动说明
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\new-version.ps1 -Note "fix: 修正 xxx"

# 功能更新
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\new-version.ps1 -Bump minor -Note "feat: 新增 xxx"

# 只留快照、不动版本号（比如只改了注释）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\new-version.ps1 -NoBump -Note "chore: 注释"
```

脚本会：

1. 按 `-Bump`（`patch` / `minor` / `major`）或显式 `-Version` 计算新版本号，写回 `package.json`；
2. 把当前源码完整复制到 `versions\v<版本>-<yyyyMMdd>\`（不含 `versions`、`node_modules`、`.git`、`*.tgz`、`*.log`）；
3. 在 `CHANGELOG.md` 顶部插入一条记录；
4. 打印快照路径、文件数与字节数。

## 规则

- **快照只增不改**：已经存在的 `versions\v*` 不要编辑；要改就发新版本。
- **版本号语义**：`major` = 不兼容变更（配置格式、凭据键位）；`minor` = 新功能；`patch` = 修复。
- 同一天可以打多个补丁版本，目录名相同则脚本会拒绝覆盖，必须加 `-Force` 或换版本号。
- 发布到 GitHub Release 的 `.tgz` 用 `npm pack`，文件名带版本号；`*.tgz` 不进快照，避免快照套娃。
- 凭据与运行数据（`token.json`、`app.json`、`schedule*.json`、`quark-*.json`）永不进仓库，也不进快照。
