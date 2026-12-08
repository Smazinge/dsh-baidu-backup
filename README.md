# dsh-baidu-backup

Baidu Netdisk (百度网盘) backup plugin for **DeepSeek Harness**: a Settings panel plus three agent tools.

[中文说明](./README.zh.md)

## What it does

- Backs up the DSH user-data directory (`.dsh`) **in full** to `/DSH备份/.dsh`. The target is auto-detected per machine, read-only in the UI, and has no exclusion list.
- Backs up any number of **workspace** folders you add, each with its own local path and Netdisk path. Picking a local folder fills the Netdisk path automatically (`/DSH备份/<folder name>`), and you can override it.
- Two scan modes: **light** skips rebuildable content (`node_modules`, `.git`, lock files); **full** uploads everything. The DSH data target is always full.
- Runs incrementally: files with the same name and size are skipped, unless the local copy changed.
- Optional **scheduled backup** with an interval in hours; it keeps running in the background while DSH is open.
- Live progress (uploaded bytes, speed, ETA), plus pause / resume / stop.

## Panel

**Settings → Baidu Backup**, six sections:

1. **App credentials** — AppKey / SecretKey from the [Baidu Netdisk open platform](https://pan.baidu.com/union). The secret is write-only and stored locally.
2. **Authorization** — device-code flow; the confirmation happens on Baidu's own page. The plugin never sees your password.
3. **Backup targets** — the fixed `.dsh` row plus any workspaces you add, with a built-in folder browser.
4. **Backup mode** — full or light.
5. **Progress** — plan (`预演`), start, pause/resume/stop, and the failed-file list.
6. **Scheduled backup** — enable, interval, next run time.

## Agent tools

| Tool | Purpose |
| --- | --- |
| `baidu_status` | Authorization state, quota, last job |
| `baidu_plan` | Dry run: files and bytes to upload, skipped count |
| `baidu_backup` | Run the backup |

## Install

```bash
dsh plugin --profile <profile> add dsh-baidu-backup
```

Or install from a local checkout:

```bash
dsh plugin --profile <profile> add /path/to/dsh-baidu-backup
```

Restart DSH after a host-side change; the panel then appears in Settings.

## Requirements

- Node.js ≥ 22
- A Baidu Netdisk open-platform app (AppKey + SecretKey)

## Data and safety

Runtime data lives in `~/.workbuddy/baidu-netdisk-backup/` (`config.json`, `token.json`, `state.json`, `job.json`, `resume.json`). Override the directory with `WB_BAIDU_BACKUP_HOME`.

- The `.dsh` target follows symlinks only when they resolve inside the `.dsh` directory; links that escape it are skipped, and cycles are cut.
- The remote explorer is bound to loopback and requires a custom request header; there is no cross-site write path.
- Remote listing failures abort the run when a local baseline exists, instead of silently re-uploading everything.
- Single-file limit for workspaces is 4 GB (Baidu's 4 MB × 1024 chunk constraint).

## Development

```
host/            host half: RPC routes, agent tools, backup orchestration
client.js        browser half: Settings section UI
locale/          display metadata (zh / en)
docs/            detail documents
tools/           self-check scripts
src/             reference implementation of the Baidu API and scan engine
```

Self-checks (no network, no real credentials):

```bash
node tools/smoke-client.mjs        # client slot contract
node tools/smoke-tools.mjs         # tool definitions
node tools/smoke-host.mjs          # RPC over real HTTP
node tools/smoke-target-v5.mjs     # target model + migration
node tools/smoke-target-rpc-v5.mjs # target validation over RPC
node tools/smoke-schedule.mjs      # scheduled backup
node tools/smoke-dsh-symlinks.mjs  # full-scan symlink handling
node tools/smoke-recovery.mjs      # interrupted-job recovery after restart
```

## License

MIT