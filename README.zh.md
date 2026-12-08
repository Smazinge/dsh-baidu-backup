# dsh-baidu-backup

DeepSeek Harness 的**百度网盘备份**插件：设置页面板 + 三个 agent 工具。

[English](./README.md)

## 做什么

- 把 DSH 用户数据目录（`.dsh`）**全量**备份到 `/DSH备份/.dsh`。目标按机器自动识别，界面只读，没有排除项。
- 备份你自行添加的**工作区**，可加多条，每条有自己的本地目录与网盘目录。选中本地文件夹后会自动填上网盘目录（`/DSH备份/<文件夹名>`），也可以改。
- 两种扫描模式：**轻量**跳过可重建内容（`node_modules`、`.git`、锁文件），**全量**都传。DSH 数据目标始终全量。
- 增量上传：同名同尺寸且未改动的文件跳过，改过的重传。
- 可选**定时备份**：按小时间隔在后台自动跑，DSH 开着就生效。
- 实时进度（已传容量、速度、剩余时间），可暂停 / 继续 / 停止。

## 面板

**设置 → 百度备份**，六个分区：

1. **应用凭证** —— 百度网盘开放平台的 AppKey / SecretKey；Secret 只写不读，只存本机。
2. **授权网盘** —— 设备码流程，确认在百度官方页面完成，插件不接触你的密码。
3. **备份目标** —— 固定 `.dsh` 行 + 你添加的工作区，内置文件夹浏览器。
4. **备份模式** —— 全量 / 轻量。
5. **备份进度** —— 预演、开始、暂停/继续/停止，以及失败文件清单。
6. **定时备份** —— 启用、间隔、下次时间。

## Agent 工具

| 工具 | 作用 |
| --- | --- |
| `baidu_status` | 授权状态、容量、上次任务 |
| `baidu_plan` | 只预演：待传文件数与字节、跳过数 |
| `baidu_backup` | 执行备份 |

## 安装

```bash
dsh plugin --profile <profile> add dsh-baidu-backup
```

或在本地目录安装：

```bash
dsh plugin --profile <profile> add <本仓库路径>
```

Host 侧改动后重启 DSH，设置页即可看到面板。

## 环境要求

- Node.js ≥ 22
- 一个百度网盘开放平台应用（AppKey + SecretKey）

## 数据与安全

运行数据在 `~/.workbuddy/baidu-netdisk-backup/`（`config.json`、`token.json`、`state.json`、`job.json`、`resume.json`），可用 `WB_BAIDU_BACKUP_HOME` 改目录。

- `.dsh` 全量模式只跟随指向 `.dsh` 目录**内部**的符号链接，逃逸的跳过，循环的截断。
- 目录浏览接口仅限本机并校验自定义请求头，没有跨站写入路径。
- 本地已有基线但远端列举失败时**中止**，不会静默全量重传。
- 工作区单文件上限 4 GB（百度 4MB × 1024 分片约束）。

## 开发

```
host/            宿主半身：RPC 路由、agent 工具、备份编排
client.js        浏览器半身：设置页分区界面
locale/          显示元数据（zh / en）
docs/            详情文档
tools/           自检脚本
src/             百度 API 与扫描引擎的参考实现
```

自检（不联网、不碰真实凭据）：

```bash
node tools/smoke-client.mjs        # 客户端槽位契约
node tools/smoke-tools.mjs         # 工具定义
node tools/smoke-host.mjs          # 真实 HTTP 上的 RPC
node tools/smoke-target-v5.mjs     # 目标模型与迁移
node tools/smoke-target-rpc-v5.mjs # 目标校验
node tools/smoke-schedule.mjs      # 定时备份
node tools/smoke-dsh-symlinks.mjs  # 全量扫描的符号链接处理
node tools/smoke-recovery.mjs      # 重启后中断任务的恢复
```

## 许可

MIT