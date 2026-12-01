#!/usr/bin/env node
// 独立跑批：不依赖 DSH 进程，适合配 Windows 任务计划程序，
// 这样即使 DSH 关着也能按点备份。
//
// 用法：
//   node scripts/backup-cli.mjs                    # 按 schedule.json 的设置跑一轮
//   node scripts/backup-cli.mjs --force            # 忽略「刚跑过」的闸门，强制跑
//   node scripts/backup-cli.mjs --profile light    # 临时指定档位
//   node scripts/backup-cli.mjs --dry-run          # 只预演不上传
//
// 退出码：0 正常（含"无需上传"）；1 有文件失败；2 未授权/配置问题。
import { readFile, appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { refreshToken, userInfo } from '../lib/baidu.js'
import { resolveAppCreds } from '../lib/appCreds.js'
import { runAllTargets } from '../lib/runner.js'
import { readSchedule } from '../lib/scheduleConfig.js'
import { shouldRun, describeSchedule } from '../lib/schedule.js'
import { TOKEN_FILE, stateFileFor, LOG_FILE } from '../lib/paths.js'
import { createQuarkContext, quarkAccount } from '../lib/quark-cli.js'

const argv = process.argv.slice(2)
const has = (n) => argv.includes(n)
const argOf = (n) => {
  const i = argv.indexOf(n)
  return i >= 0 ? argv[i + 1] : undefined
}

function stamp() {
  return new Date().toISOString()
}

async function log(line) {
  const s = `[${stamp()}] ${line}`
  console.log(s)
  try {
    await mkdir(dirname(LOG_FILE), { recursive: true })
    await appendFile(LOG_FILE, s + '\n')
  } catch {
    // 日志写不进不影响备份
  }
}

async function readJson(p, fallback) {
  try {
    return JSON.parse(await readFile(p, 'utf8'))
  } catch {
    return fallback
  }
}

async function writeJson(p, value) {
  try {
    await mkdir(dirname(p), { recursive: true })
    const { writeFile } = await import('node:fs/promises')
    await writeFile(p, JSON.stringify(value, null, 2), 'utf8')
  } catch {
    // 状态写不进只会导致下次按「没跑过」处理
  }
}

// ---------- 1. 读配置与闸门 ----------

const cfg = await readSchedule()
const profile = argOf('--profile') || cfg.profile
const force = has('--force')
const dryRun = has('--dry-run')

if (!cfg.enabled && !force) {
  await log('定时备份未开启，且未加 --force，退出。（在 DSH 里用 baidu_backup_schedule 开启）')
  process.exit(0)
}

const stateFile = stateFileFor(cfg.provider)
const state = await readJson(stateFile, {})

if (!force) {
  const verdict = shouldRun(state, cfg)
  if (!verdict.run) {
    await log(`本轮跳过：${verdict.reason}`)
    process.exit(0)
  }
  await log(`开始备份：${verdict.reason}（${describeSchedule(cfg)}）`)
} else {
  await log(`强制跑一轮（忽略闸门）。${describeSchedule(cfg)}`)
}

// ---------- 2. 取 token ----------

let connection
if (cfg.provider === 'quark') {
  try {
    const details = await quarkAccount()
    connection = createQuarkContext()
    await log(`夸克账号：${details.account?.nickname || '(未知)'}`)
  } catch (err) {
    await log(`夸克账号检查失败：${err?.message || err}`)
    process.exit(2)
  }
} else {
  // 应用凭证（AppKey/SecretKey）由使用者自己提供：环境变量优先，其次本机 app.json。
  let appCreds = null
  try {
    appCreds = await resolveAppCreds(undefined)
  } catch (err) {
    await log(`读取应用凭证失败：${err?.message || err}`)
    process.exit(2)
  }
  if (!appCreds) {
    await log('还没配置百度开放平台的应用凭证。先在 DSH 设置页「应用凭证」里填写 AppKey 与 SecretKey。')
    process.exit(2)
  }

  let token = await readJson(TOKEN_FILE, null)
  if (!token?.accessToken) {
    await log('没有可用凭据：先在本机 DSH 里用 baidu_backup_auth 完成一次授权。')
    process.exit(2)
  }

  const expiresSoon = !token.expiresAt || token.expiresAt - 60_000 < Date.now()
  if (expiresSoon) {
    if (!token.refreshToken) {
      await log('access_token 已过期且没有 refresh_token，需要重新授权。')
      process.exit(2)
    }
    try {
      token = await refreshToken(token.refreshToken, appCreds)
      await writeJson(TOKEN_FILE, token)
      await log('access_token 已刷新')
    } catch (err) {
      // 百度 refresh_token 是一次性的：用过一次就换新，旧值失效。
      // 这里刷新失败通常意味着需要重新授权。
      await log(`刷新 token 失败：${err?.message || err}。可能需要重新授权。`)
      process.exit(2)
    }
  }

  // 顺手确认 token 真的可用，避免跑一半才发现
  try {
    const info = await userInfo(token.accessToken)
    await log(`账号：${info.name || '(未知)'}`)
  } catch (err) {
    await log(`校验账号失败：${err?.message || err}。可能需要重新授权。`)
    process.exit(2)
  }
  connection = token.accessToken
}

// ---------- 3. 跑 ----------

const startedAt = Date.now()
let lastLog = 0
const doneByTarget = {}

const summary = await runAllTargets({
  accessToken: connection,
  provider: cfg.provider,
  targets: cfg.targets,
  workspacePath: cfg.workspacePath,
  profile,
  maxFileSize: Math.round((cfg.maxFileSizeMb || 3900) * 1024 * 1024),
  concurrency: Math.max(1, Math.min(16, Number(argOf('--concurrency') || cfg.concurrency || 6))),
  dryRun,
  onEvent: (e) => {
    if (e.type === 'phase') log(`[${e.target}] ${e.message}`)
    else if (e.type === 'file-fail') log(`[${e.target}] 失败 ${e.rel}: ${e.error}`)
    else if (e.type === 'file-done') {
      doneByTarget[e.target] = e.done
      const now = Date.now()
      if (now - lastLog > 20_000) {
        lastLog = now
        const el = (now - startedAt) / 60_000
        log(`[${e.target}] 进度 ${e.done}/${e.total}，已用 ${el.toFixed(0)} 分钟`)
      }
    }
  },
})

const failed = summary.failed?.length || 0
if (dryRun) {
  await log(`预演结束：待传 ${summary.toUploadFiles} 个 / ${summary.toUploadBytes} 字节`)
  process.exit(failed === 0 ? 0 : 1)
}

await log(
  `结束：上传 ${summary.uploaded} 个，跳过 ${summary.skipped} 个，失败 ${failed} 个，` +
    `耗时 ${((Date.now() - startedAt) / 60_000).toFixed(1)} 分钟`,
)
for (const f of (summary.failed || []).slice(0, 30)) log(`  失败 [${f.target}] ${f.rel}: ${f.error}`)

const nowState = {
  ...state,
  lastRunAt: startedAt,
  lastDurationMs: Date.now() - startedAt,
  lastUploaded: summary.uploaded,
  lastUploadedBytes: summary.uploadedBytes,
  lastFailed: failed,
  lastTrigger: force ? 'cli-force' : 'cli-scheduled',
  lastErrorAt: failed ? Date.now() : state.lastErrorAt,
  lastError: failed ? `${failed} 个文件失败` : state.lastError,
}
// 只有完全没失败才推进「上次成功」指针
if (failed === 0) {
  nowState.lastSuccessAt = Date.now()
  nowState.lastError = undefined
  nowState.lastErrorAt = undefined
}
await writeJson(stateFile, nowState)

process.exit(failed === 0 ? 0 : 1)
