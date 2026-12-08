# Baidu Netdisk Backup — Usage

Incrementally back up the DSH user-data directory (`DSH_HOME`, normally `%USERPROFILE%\\.dsh`) to Baidu Netdisk. The `.dsh` target is read-only and backed up in full to `/DSH备份/.dsh`, with no exclusions. Files with the same name and size are skipped.

## Where the panel lives

**Settings → Baidu Backup.** Configure it top to bottom, once:

1. **Account** — authorization state, netdisk quota and usage, days left on the token.
2. **App credentials** — create an app on the [Baidu Netdisk open platform](https://pan.baidu.com/union), then enter its AppKey and SecretKey. The SecretKey is write-only; leave it blank to keep the saved value.
3. **Authorization** — click Start to get a 6-digit code, open the verification URL and confirm. The panel polls until it receives the token.
4. **Backup targets** — the `.dsh` target is fixed, read-only, and backed up in full to `/DSH备份/.dsh`. Add any number of workspace targets and set a local and remote folder for each. A blank remote folder defaults to `/DSH备份/<name>`. On upgrade, local paths on old prefilled workspace rows are cleared so you can choose them explicitly.

Below that, **Runtime options** sets concurrent uploads and the max file size. Then come Plan / Start backup / Pause / Stop plus a live progress bar.

## Agent tools

| Tool | Purpose |
| --- | --- |
| `baidu_status` | Authorization state, quota, last job progress |
| `baidu_plan` | Dry run only: files and bytes to upload, skipped count, extra remote count |
| `baidu_backup` | Run the backup; `dryRun: true` behaves like plan |

A plan writes nothing, so run it first to confirm scope.

## Hard rules baked into the code

- **Never back up its own data dir** `~/.workbuddy/baidu-netdisk-backup` — it holds the token and secret.
- **Abort when remote listing fails and a local baseline exists**; never fall back to a full re-upload.
- **4 GB per-file limit** (Baidu's 4 MB × 1024 chunk constraint).
- **Deleting locally never deletes remotely**; only the extra-remote count is reported.

## Where data lives

```
~/.workbuddy/baidu-netdisk-backup/
├─ config.json   config (AppKey / SecretKey / targets)
├─ token.json    OAuth token (0600)
├─ state.json    incremental baseline (size + mtimeMs)
├─ job.json      current/last job progress
├─ control.json  pause / resume / stop commands
└─ resume.json   resumable upload records
```

Set `WB_BAIDU_BACKUP_HOME` to relocate all of it. Credentials may also come from `BAIDU_APP_KEY` / `BAIDU_APP_SECRET`, which take precedence over the config file.