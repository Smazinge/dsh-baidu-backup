# 让 DSH 自动备份到百度网盘

有两种自动备份方式，按你的使用习惯选一种（也可以两种都开，它们共用同一份「上次成功时刻」，不会重复跑）。

## 方式一：插件内定时器（推荐，配置最简单）

定时器跑在 DSH 宿主进程里。只要 DSH 开着（主窗口或托盘常驻），到点就会自动备份。

在对话里说一句就行：

```
每 6 小时自动备份一次
```

或者指定钟点：

```
每天凌晨 3 点半自动备份
```

背后是 `baidu_backup_schedule` 工具：

| 操作 | 参数 | 说明 |
|---|---|---|
| 查看当前设置 | `action=status` | 显示开关、触发时间、上次成功时刻、下次判定 |
| 每 N 小时 | `action=set, everyHours=6` | 1~168 小时 |
| 每天定点 | `action=set, dailyAt="03:30"` | 本机时区，24 小时制 |
| 立即检查一轮 | `action=run-now` | 走一遍闸门判断，该跑就跑，不必等到点 |
| 关闭 | `action=off` | |

还可以附带 `profile=light`（跳过可再生的大文件）、`targets=["space"]`（只备工作区）、`concurrency=8`（并行数）。

### 它怎么保证「不漏跑」

定时器只是触发器，真正的判断在闸门 `shouldRun()`：

- 上次**成功**的时刻持久化在 `~/.dsh-baidu-backup/schedule-state.json`
- 每次触发都读这个文件，算「距上次成功够不够久」
- 所以 DSH 重启、电脑休眠、关机错过触发点，**下次启动时会立刻补跑**
- 只有整轮零失败才推进「上次成功」指针；有失败下次照样重试

定点模式还有一处容易踩的坑，已经处理：判断依据是「上次成功是否早于最近一次触发点」，而不是「隔了多久」。否则在非整点补跑一次后，第二天的定点会因不足 24 小时被永久跳过，变成隔天跑。

## 方式二：Windows 任务计划程序（DSH 关着也能跑）

插件另外带了一个独立 CLI，不依赖 DSH 进程：

```bat
H:\node\node.exe H:\DSH\dsh-baidu-backup\scripts\backup-cli.mjs
```

它读同一份 `schedule.json` 和 `schedule-state.json`，走同样的闸门判断。**当前本机已注册好**：

| 项 | 值 |
|---|---|
| 任务名 | `DSH 百度网盘备份` |
| 频率 | 每 6 小时（与插件定时器同频） |
| 执行 | `H:\node\node.exe H:\DSH\dsh-baidu-backup\scripts\backup-cli.mjs` |

改频率/删除用自带脚本（本机执行策略禁止 .ps1，必须带 `-ExecutionPolicy Bypass`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File H:\DSH\dsh-baidu-backup\scripts\install-task.ps1 -Hourly 6
powershell -NoProfile -ExecutionPolicy Bypass -File H:\DSH\dsh-baidu-backup\scripts\install-task.ps1 -DailyAt "03:30"
powershell -NoProfile -ExecutionPolicy Bypass -File H:\DSH\dsh-baidu-backup\scripts\install-task.ps1 -Uninstall
```

**两种方式共用同一份状态文件，所以不会重复跑** —— 谁先跑，另一个到点就会读到新的 `lastSuccessAt` 并被闸门挡掉。因此建议两边设成同一个频率，语义最直观。

CLI 的补充参数：

| 参数 | 作用 |
|---|---|
| `--force` | 忽略「刚跑过」的闸门，强制跑一轮 |
| `--dry-run` | 只预演，不传文件 |
| `--profile light` | 临时用轻量档 |
| `--concurrency 8` | 临时改并行数 |

退出码：`0` 正常（含「无需上传」）；`1` 有文件失败；`2` 未授权或配置问题 —— 计划任务可以直接看退出码报警。

## 增量是怎么判断的

只按 **远端路径 + 文件大小** 比对，不下载远端算哈希（26GB 规模下这是唯一现实做法）。所以：

- 新增文件 → 传
- 大小变了 → 传
- 大小没变 → 跳过（即使内容改了但大小恰好相同，也会漏掉；这是已知取舍）
- 本地删了 → 远端**不删**（备份是只增不减，防止误删连带丢备份）

## 目录位置

| 内容 | 路径 |
|---|---|
| 授权凭据 | `~/.dsh-baidu-backup/token.json`（也写进 DSH 凭据库） |
| 定时配置 | `~/.dsh-baidu-backup/schedule.json` |
| 运行状态 | `~/.dsh-baidu-backup/schedule-state.json` |
| CLI 日志 | `~/.dsh-baidu-backup/full-run.log` |

设置环境变量 `DSH_BAIDU_BACKUP_HOME` 可以把这四个文件挪到别处（测试时用它隔离，避免碰到真实凭据）。

## 已知限制

- DSH 必须处于运行状态（方式一）。DSH 完全退出期间不会触发，但下次启动会补跑。
- 单文件上限 4GB（百度分片上传最多 1024 片 × 4MB）。超出的文件会被跳过并在日志里记一条。
- 百度拒绝 emoji 文件名（U+10000 以上的字符），插件会把它们替换成 `_` 或 `_emoji_<hash8>`，保证远端路径稳定、不会每轮重传。
- **扫描后文件消失不算失败**：运行中的程序会改自己的文件（典型是 `.dsh\electron\resources\default_app.asar`），这类 `ENOENT/EBUSY/EPERM` 记作「已变动而跳过」，不影响「上次成功」指针。否则定时器会永远认为备份失败、每轮重复全量扫描。

## 在设置页里改（不用对话）

DSH 设置 → 左侧「百度网盘备份」，可以直接改开关、触发方式、备份范围、档位、并行数、单文件上限，点「保存并生效」立即重排定时器；「立即备份 / 预演」在后台跑，页面会轮询进度；跑着的时候可以「停止」。账号卡片显示当前账号与网盘容量。