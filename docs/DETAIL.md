# 百度网盘备份（dsh-baidu-backup）

将 DeepSeek Harness 自身（`$DSH_HOME`）与工作区增量备份到**你自己的**百度网盘。插件不内置任何应用凭证、也不绑定任何账号：每位使用者在「设置 → 百度网盘备份」里填入自己在百度开放平台创建的应用 AppKey / SecretKey，再授权自己的账号。

## 首次使用（三步）

1. **申请应用**：用要备份的百度账号登录 <https://pan.baidu.com/union>，完成（免费的）开发者认证后创建应用，用途选「个人使用」（免审核、≤10 人）或「公开发布使用」（需上线审核、不限人数）；回调地址留空——本插件走设备码，不需要回调。记下 AppKey 与 SecretKey。**设置页「应用凭证」卡片里有内置的六步教程（默认折叠，点「查看图文教程」展开）**，含开放平台入口链接与每一步要点；**完整图文步骤、配额与错误码、提审用的接口清单见 [APP-SETUP.md](APP-SETUP.md)。**
2. **填凭证**：设置页「应用凭证」里粘贴 AppKey / SecretKey，点「保存凭证」。SecretKey 只写不回显；「清除凭证」会同时清掉凭据库与本地文件。
3. **授权账号**：按下文用 `baidu_backup_auth` 走设备码（8 位验证码，5 分钟内有效），完成后刷新账号卡片，确认账号与容量，先预演再正式备份。

凭证读取顺序：环境变量 `BAIDU_API_KEY`+`BAIDU_API_SECRET` → DSH 凭据库 `dsh-baidu-backup/app` → 本机 `~/.dsh-baidu-backup/app.json`（最后一份供 DSH 未运行时的 CLI 使用）。

## 功能

- **设备码授权**：无需回调服务器，也不需要改系统区域设置。调用一次工具拿到 8 位验证码，在任意设备浏览器打开百度验证页输入即可。
- **增量上传**：先列举远端目录，按「同路径 + 同字节数」判断已同步，只传新增或改动过的文件。重复执行不会重传。
- **分片断点**：按百度 xpan 规范 4 MB 分片上传，单片失败只重传该片；预上传阶段命中已有分片会跳过。
- **两档范围**：`full` 备份全部；`light` 跳过月报中间产物、模板备份与模型等可再生物。
- **定时自动备份**：可设「每 N 小时」或「每天定点」，跑在 DSH 宿主进程里；DSH 关闭期间错过的轮次会在下次启动时补跑。
- **设置页**：在「设置 → 百度网盘备份」里可视化调整全部参数、看容量与进度、手动触发备份或预演。
- **远端核对**：可随时列出网盘里已备份的文件数与总大小。

## 用法

先授权：

```
baidu_backup_auth(action="start")            → 返回 user_code 与 verification_url
（在浏览器打开验证网址，输入验证码并确认）
baidu_backup_auth(action="poll", deviceCode="…")
```

授权成功后备份：

```
baidu_backup_plan()                          → 预演，看要传多少
baidu_backup_run()                           → 真正上传
baidu_backup_run(targets=["space"], profile="light")
baidu_backup_remote()                        → 核对远端已备份内容
```

定时备份用工具或设置页都可以：

```
baidu_backup_schedule(action="status")
baidu_backup_schedule(action="set", everyHours=6)
baidu_backup_schedule(action="set", dailyAt="03:30", targets=["space"])
baidu_backup_schedule(action="run-now")      → 立刻按定时逻辑跑一轮
baidu_backup_schedule(action="off")
```

或者打开 **设置 → 百度网盘备份**，勾选「开启定时自动备份」、选触发方式与范围，点「保存并生效」。设置页还提供账号容量、上次成功时间、当前判定、以及「立即备份 / 预演 / 停止」按钮。

## 备份范围

| 目标 key | 本地路径 | 远端路径 |
|---|---|---|
| `dsh` | `$DSH_HOME`（默认 `C:\Users\<用户>\.dsh`） | `/DSH备份/.dsh` |
| `space` | 「设置 → 百度网盘备份」保存的工作区目录，其次是 `DSH_BACKUP_WORKSPACE` 或本地插件同级的 `space` | `/DSH备份/space` |

在本机设置页输入已有文件夹的完整路径，点「保存并生效」。留空保存会恢复默认。手动备份、预演和定时备份使用同一个已保存的目录。

## 已知限制

- **单文件上限 4 GB**：百度 xpan 分片固定 4 MB、最多 1024 片。超过上限的文件会被跳过并在结果里列出，需先拆分或压缩。
- **靠大小判断改动**：不下载远端算 MD5（20 GB 规模不现实），因此「同路径同尺寸但内容不同」的改动不会被发现。需要强制重传时改远端文件名或先删除远端文件。
- **不删除远端多余文件**：本地删掉的文件在网盘上仍保留，只作为额外提示报告。
- **同步执行**：工具调用里的备份是本轮跑完才返回，首次全量按上行带宽可能需要数小时。设置页的「立即备份」不同——它在后台跑，页面轮询进度，可以关掉设置页。建议先跑 `profile="light"` 或「预演」验证链路，再跑全量。
- **改名的文件会重新上传**：识别只依赖路径与大小。
- **定时器依附 DSH 进程**：DSH 关闭时不会跑，下次启动补跑错过的轮次。若需要 DSH 完全退出也能备份，用 `scripts/install-task.ps1` 注册 Windows 计划任务。

## 凭据存放

- **应用凭证（AppKey/SecretKey）**：DSH 凭据记录 `dsh-baidu-backup/app`，并另存一份 `~/.dsh-baidu-backup/app.json`（系统支持时 0600）。任何接口都不会回传 SecretKey。设置页「清除凭证」或 `POST /dsh-baidu-backup/app-creds/clear` 会同时清掉两处。
- **账号令牌**：DSH 凭据服务 `records/dsh-baidu-backup/token`（grant 类型）；不可用时退回 `~/.dsh-baidu-backup/token.json`（Windows 上无 600 权限位语义）。`baidu_backup_auth(action="logout")` 只清令牌，不动应用凭证。

## 分发与安装

- 本地目录安装：`plugin_manager(action="install_bundle", target="<本目录绝对路径>")`，返回 `restart-required` 后重启 DSH。
- Git 安装：DSH「添加插件」支持包名 / Git 地址 / 压缩包 URL / 本地绝对路径。Git 安装得到的是 `node_modules` 副本，改代码不会热生效，也没有「更新」按钮，升级需卸载重装。
- `private: true` 只影响 npm 发布，不阻碍 Git 安装；本包没有 build 脚本，安装时不会触发构建审批。
- 平台差异：「浏览…」目录选择器与 `scripts/install-task.ps1` 仅 Windows 可用；其他平台手填路径、不用计划任务脚本，Node CLI 仍可正常工作。
