// 全量备份跑批：后台执行，进度写日志文件，可随时中断（进度已上传的不丢）。
// 用法：node test/run-full.mjs [--concurrency 8] [--profile full|light]
import { readFile, appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

import { refreshToken } from '../lib/baidu.js'
import { resolveAppCreds } from '../lib/appCreds.js'
import { runBackup } from '../lib/engine.js'
import { pickTargets } from '../lib/runner.js'

const TOKEN_FILE = join(homedir(), '.dsh-baidu-backup', 'token.json')
const LOG_FILE = join(homedir(), '.dsh-baidu-backup', 'full-run.log')

const LIGHT_EXCLUDES = [
  '月报/05_中间产物',
  '月报/04_模板备份',
  'models',
  'attachments',
  'dsh-runtimes',
  'dsh-windows-mcp',
]

// 用与插件同源的默认目标解析，避免这个脚本写死某台机器的工作区路径。
const TARGETS = pickTargets(undefined, process.env.DSH_BACKUP_WORKSPACE)

const argv = process.argv.slice(2)
const argOf = (n) => {
  const i = argv.indexOf(n)
  return i >= 0 ? argv[i + 1] : undefined
}
const concurrency = Math.max(1, Math.min(16, Number(argOf('--concurrency') || 8)))
const profile = argOf('--profile') || 'full'
const excludes = profile === 'light' ? LIGHT_EXCLUDES : []

function log(line) {
  const s = `[${new Date().toISOString()}] ${line}`
  console.log(s)
  appendFile(LOG_FILE, s + '\n').catch(() => {})
}

const appCreds = await resolveAppCreds(undefined)
if (!appCreds) {
  log('还没配置应用凭证：先在 DSH 设置页「应用凭证」里填 AppKey/SecretKey，或用 BAIDU_API_KEY/BAIDU_API_SECRET 环境变量。')
  process.exit(2)
}

let token = JSON.parse(await readFile(TOKEN_FILE, 'utf8'))

// access_token 有效期约 30 天，但先在启动时刷一次，避免中途过期。
try {
  token = await refreshToken(token.refreshToken, appCreds)
} catch (e) {
  log(`刷新 token 失败（继续用现有 token）：${e.message}`)
}

const grand = { uploaded: 0, uploadedBytes: 0, skipped: 0, failed: [] }

for (const t of TARGETS) {
  if (!t.local) {
    log(`===== 跳过 ${t.key}：没有解析到本地目录（用 DSH_BACKUP_WORKSPACE 或在设置页选工作区） =====`)
    continue
  }
  log(`===== 开始 ${t.key}：${t.local} → ${t.remote} =====`)
  const startedAt = Date.now()
  let lastLog = 0
  let done = 0
  try {
    const r = await runBackup({
      accessToken: token.accessToken,
      localRoot: t.local,
      remoteRoot: t.remote,
      excludes,
      maxFileSize: 3900 * 1024 * 1024,
      concurrency,
      onEvent: (e) => {
        if (e.type === 'phase') log(`[${t.key}] ${e.message}`)
        else if (e.type === 'log') log(`[${t.key}] ${e.message}`)
        else if (e.type === 'file-fail') log(`[${t.key}] 失败 ${e.rel}: ${e.error}`)
        else if (e.type === 'file-done') {
          done = e.done
          const now = Date.now()
          if (now - lastLog > 20000) {
            lastLog = now
            const el = (now - startedAt) / 1000
            const rate = done / Math.max(1, el)
            const eta = rate > 0 ? ((e.total - done) / rate / 60).toFixed(0) : '?'
            log(`[${t.key}] 进度 ${done}/${e.total} 文件，已用 ${(el / 60).toFixed(0)} 分钟，预计剩余 ${eta} 分钟`)
          }
        }
      },
    })
    grand.uploaded += r.uploaded
    grand.uploadedBytes += r.uploadedBytes
    grand.skipped += r.skipped
    grand.failed.push(...r.failed.map((f) => ({ ...f, target: t.key })))
    log(
      `===== ${t.key} 完成：上传 ${r.uploaded} 个 / ${(r.uploadedBytes / 1024 ** 3).toFixed(2)} GB，` +
        `跳过 ${r.skipped} 个，失败 ${r.failed.length} 个，耗时 ${((Date.now() - startedAt) / 60000).toFixed(1)} 分钟 =====`,
    )
  } catch (e) {
    log(`===== ${t.key} 中断：${e.message} =====`)
  }
}

log(
  `全部结束：上传 ${grand.uploaded} 个 / ${(grand.uploadedBytes / 1024 ** 3).toFixed(2)} GB，` +
    `跳过 ${grand.skipped} 个，失败 ${grand.failed.length} 个`,
)
if (grand.failed.length) {
  for (const f of grand.failed.slice(0, 50)) log(`  失败 [${f.target}] ${f.rel}: ${f.error}`)
}
