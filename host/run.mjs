// 备份任务编排层：参数解析 + 目标解析 + 进度汇报 + 预演/备份/校验 三个动作。
//
// 这一层是「插件界面、MCP 工具、CLI」共用的同一份实现——三条入口不该各写一遍
// 编排逻辑，否则暂停/续传/基线判定会出现三套行为。调用方只负责把 onEvent
// 接到自己的传输层（HTTP RPC / SSE / stdout）。
//
// 本文件不依赖 DSH 宿主，纯 Node ESM，可直接被独立脚本复用。

import { createJobReporter } from './engine/connector/progress.mjs'
import { activeTargets, clearControl, ensureToken, loadConfig, resolveCreds, describeToken, readJob, normalizeWorkspaceTargets, defaultTargets, saveConfig, writeJob } from './engine/connector/store.mjs'
import { planBackup, runBackupMtime } from './engine/connector/runner.mjs'
import { userInfo, quota } from './engine/lib/baidu.js'

const fmtBytes = (n) => {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`
}

const fmtDuration = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  const rem = s % 60
  if (m < 60) return `${m} 分 ${rem} 秒`
  const h = Math.floor(m / 60)
  return `${h} 小时 ${m % 60} 分`
}

/** 取可用 access token；没授权就给出下一步指令，不抛裸错误。 */
export async function accessToken() {
  const cfg = await loadConfig()
  const creds = resolveCreds(cfg)
  if (!creds) throw new Error('还没配置应用凭证。先调用 baidu_setup（action=set-app）写 AppKey / SecretKey。')
  const token = await ensureToken(creds)
  if (!token) throw new Error('还没授权百度网盘。先调用 baidu_auth（action=start）走一遍设备码授权。')
  return token
}

/**
 * 解析要备份的目标：优先用临时指定路径（不写配置），
 * 否则按 keys 从配置挑；没给 keys 就用全部「已设本地目录」的目标。
 */
export function resolveTargets(cfg, args = {}) {
  const fixed = { ...defaultTargets()[0], includes: true }
  const configured = normalizeWorkspaceTargets((Array.isArray(cfg?.targets) ? cfg.targets : [])
    .filter((target) => target?.kind !== 'dsh' && target?.key !== 'dsh'))
  const selectedIds = Array.isArray(args?.targets) && args.targets.length ? new Set(args.targets) : null
  const selectedConfigured = selectedIds ? configured.filter((target) => selectedIds.has(target.key)) : configured
  const temporary = Array.isArray(args?.paths) ? normalizeWorkspaceTargets(args.paths.map((item, index) => ({
    ...item,
    key: item.key || `adhoc-${Date.now()}-${index + 1}`,
    label: item.label || item.local || `临时工作区 ${index + 1}`,
  }))) : []
  const fullMode = cfg?.backupMode === 'full'
  const workspaces = [...selectedConfigured, ...temporary]
    .filter((target) => target.local && target.remote)
    .map((target) => ({ ...target, includes: fullMode }))
  const includeDsh = args?.includeDsh !== false
  const list = [...(includeDsh ? [fixed] : []), ...workspaces]
  if (!list.length) throw new Error('没有可备份目标：选择 DSH 目标或至少一个有效工作区。')
  return list
}

/** 预演：只扫描与比对，不上传。返回结构化结果给面板渲染。 */
export async function plan(args = {}, { onProgress = () => {} } = {}) {
  const cfg = await loadConfig()
  const token = await accessToken()
  const list = resolveTargets(cfg, args)
  const rows = []
  let totalFiles = 0
  let totalBytes = 0
  for (const t of list) {
    const r = await planBackup({
      accessToken: token,
      localRoot: t.local,
      remoteRoot: t.remote,
      excludes: t.excludes || [],
      includeAll: t.includes === true,
      maxFileSize: t.includes === true ? 0 : Math.round((args.maxFileSizeMb ?? cfg.maxFileSizeMb ?? 3900) * 1024 * 1024),
      onProgress: (progress) => onProgress({ target: t.label || t.key, ...progress }),
    })
    totalFiles += r.toUploadFiles
    totalBytes += r.toUploadBytes
    rows.push({
      key: t.key,
      scanMs: r.scanMs,
      listMs: r.listMs,
      listCacheHit: r.listCacheHit,
      label: t.label,
      local: t.local,
      remote: t.remote,
      scannedFiles: r.scannedFiles,
      scannedBytes: r.scannedBytes,
      toUploadFiles: r.toUploadFiles,
      toUploadBytes: r.toUploadBytes,
      unchanged: r.unchanged.length,
      extraRemote: r.extraRemote.length,
      reuploadByMtime: r.reuploadByMtime || 0,
      unknownMtime: r.unknownMtime || 0,
      remoteError: r.remoteError || null,
    })
  }
  return { rows, totalFiles, totalBytes }
}

/**
 * 备份：多目标串行，进度写 job.json 供任何界面读。
 * @param args - targets / paths / concurrency / maxFileSizeMb / trigger
 * @param opts - { onEvent?: 实时回调, signal?: 取消 }
 */
export async function backup(args = {}, opts = {}) {
  let cfg
  let token
  let list
  try {
    cfg = await loadConfig()
    token = await accessToken()
    list = resolveTargets(cfg, args)
  } catch (err) {
    // reporter 还没建起来就失败（没凭证 / 没授权 / 没目标）：自己收尾，
    // 否则 job.json 会一直停在「运行中」，面板看着像卡死。
    await writeJob({
      running: false,
      pid: process.pid,
      trigger: args.trigger || 'manual',
      targetLabel: '',
      targetKeys: [],
      startedAt: Date.now(),
      finishedAt: Date.now(),
      phase: '失败',
      current: '',
      totalFiles: 0,
      doneFiles: 0,
      skipped: 0,
      planBytes: 0,
      uploadedBytes: 0,
      failed: 0,
      vanished: 0,
      rate: 0,
      etaSeconds: null,
      paused: false,
      stopping: false,
      pausedAt: 0,
      resumedCount: 0,
      result: null,
      error: String(err?.message || err),
    }).catch(() => {})
    throw err
  }
  const concurrency = Math.max(1, Math.min(16, Math.round(args.concurrency ?? cfg.concurrency ?? 6)))
  const maxFileSize = Math.round((args.maxFileSizeMb ?? cfg.maxFileSizeMb ?? 3900) * 1024 * 1024)
  const reporter = createJobReporter({
    trigger: args.trigger || 'manual',
    targets: list,
    onChange: (snap) => {
      try {
        opts.onEvent?.({ type: 'job', job: snap })
      } catch {
        // 前端回调出错不该拖垮上传
      }
    },
  })
  const controller = new AbortController()
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort()
    else opts.signal.addEventListener('abort', () => controller.abort(), { once: true })
  }

  const reports = []
  let uploaded = 0
  let uploadedBytes = 0
  const failures = []
  try {
    for (const t of list) {
      const startedAt = Date.now()
      reporter.beginTarget(t)
      const r = await runBackupMtime({
        accessToken: token,
        localRoot: t.local,
        remoteRoot: t.remote,
        excludes: t.excludes || [],
        includeAll: t.includes === true,
        maxFileSize: t.includes === true ? 0 : maxFileSize,
        concurrency,
        signal: controller.signal,
        checkControl: reporter.checkControl,
        waitWhilePaused: reporter.waitWhilePaused,
        onEvent: (e) => {
          reporter.onEvent(e)
          try {
            opts.onEvent?.({ type: 'event', target: t.key, ...e })
          } catch {
            // 同上
          }
        },
      })
      uploaded += r.uploaded
      uploadedBytes += r.uploadedBytes
      for (const f of r.failed) failures.push({ target: t.key, ...f })
      reports.push({
        key: t.key,
        label: t.label,
        uploaded: r.uploaded,
        uploadedBytes: r.uploadedBytes,
        skipped: r.skipped,
        failed: r.failed.length,
        vanished: r.vanished.length,
        reuploadByMtime: r.reuploadByMtime || 0,
        ms: Date.now() - startedAt,
      })
    }
    const summary = {
      ok: failures.length === 0,
      uploaded,
      uploadedBytes,
      failures,
      reports,
      text: [
        failures.length === 0 ? '备份完成 ✅' : `备份完成，但有 ${failures.length} 个文件失败 ⚠️`,
        ...reports.map(
          (r) =>
            `${r.label}：上传 ${r.uploaded} 个 / ${fmtBytes(r.uploadedBytes)}，跳过 ${r.skipped} 个，` +
            `失败 ${r.failed} 个${r.vanished ? `，变动跳过 ${r.vanished} 个` : ''}（${fmtDuration(r.ms)}）`,
        ),
        `本次合计上传 ${uploaded} 个文件 / ${fmtBytes(uploadedBytes)}`,
      ].join('\n'),
    }
    reporter.finish({ result: summary, phase: failures.length ? '完成（有失败）' : '完成' })
    return summary
  } catch (err) {
    // 面板「停止」走的是控制文件，不会 abort 这个 controller，
    // 只按 signal 判断会把「用户主动停止」错记成失败。
    const raw = err?.message || String(err)
    const aborted = controller.signal.aborted || /备份已取消|已停止|ABORTED|中止/.test(raw)
    const message = aborted ? '已停止（中断，未传完的文件下次续传）' : raw
    reporter.finish({ error: message, phase: aborted ? '已停止' : '失败' })
    if (aborted) return { aborted: true, text: message, uploaded, uploadedBytes, failures, reports }
    throw err
  }
}

let statusCache = null
const STATUS_TTL_MS = 60_000
export function invalidateStatusCache() { statusCache = null }

/** 账号与容量：面板「账号」卡片用。60 秒内复用，避免每次刷新都打限额接口。 */
export async function status({ fresh = false } = {}) {
  if (!fresh && statusCache && Date.now() - statusCache.at < STATUS_TTL_MS) return statusCache.value
  const value = await statusUncached()
  statusCache = { at: Date.now(), value }
  return value
}

async function statusUncached() {
  const tok = await describeToken().catch(() => ({ present: false, daysLeft: null }))
  if (!tok.present) return { authorized: false, daysLeft: null }
  const token = await accessToken()
  const [info, q] = await Promise.all([
    userInfo(token).catch((err) => ({ error: err.message })),
    quota(token).catch((err) => ({ error: err.message })),
  ])
  return {
    authorized: true,
    name: info?.name || '未知',
    uk: info?.uk ?? null,
    quotaError: q?.error || null,
    used: q?.used ?? null,
    total: q?.total ?? null,
    available: q?.available ?? null,
    free: q?.free ?? null,
    daysLeft: tok.daysLeft,
    hasRefreshToken: Boolean(tok.hasRefreshToken),
  }
}

/**
 * 定时备份：到点就跑一次，成功与否都把下次时间顺延。
 * 返回 { ran: boolean, reason?: string }；任何异常只记录，不抛给调度器。
 */
export async function runScheduledBackup({ onEvent } = {}) {
  const cfg = await loadConfig()
  const schedule = cfg.schedule || {}
  if (!schedule.enabled) return { ran: false, reason: 'disabled' }
  if (!schedule.nextAt || Date.now() < schedule.nextAt) return { ran: false, reason: 'not-due' }

  const hours = Number(schedule.intervalHours) > 0 ? Number(schedule.intervalHours) : 72
  const nextAt = Date.now() + hours * 3600_000

  // 先做凭据前置检查：定时在后台跑，失败不能静默，要把可操作的原因写回配置给面板看。
  let preflight = ''
  if (!resolveCreds(cfg)) {
    preflight = '缺少应用凭证：请到「应用凭证」填写你自己的 AppKey 与 SecretKey 并保存。'
  } else {
    const tok = await describeToken().catch(() => null)
    if (!tok?.present) preflight = '网盘未授权：请到「授权网盘」重新走一遍设备码授权。'
  }

  const lastRun = { at: Date.now(), ok: false, reason: preflight }
  // 先顺延，避免任务失败后每次都立刻重试形成风暴
  await saveConfig({ schedule: { ...schedule, nextAt, lastRun } })
  if (preflight) return { ran: false, reason: preflight, nextAt, lastRun }

  try {
    await backup({ trigger: 'schedule' }, { onEvent })
    const done = { ...lastRun, ok: true, reason: '' }
    await saveConfig({ schedule: { ...schedule, nextAt, lastRun: done } })
    return { ran: true, nextAt, lastRun: done }
  } catch (err) {
    const failed = { ...lastRun, reason: err?.message || String(err) }
    await saveConfig({ schedule: { ...schedule, nextAt, lastRun: failed } }).catch(() => {})
    return { ran: false, reason: failed.reason, nextAt, lastRun: failed }
  }
}

/** 判断任务是否真的在跑：重启后残留的 running 标记不算。 */
export function jobIsLive(snapshot) {
  if (!snapshot || !snapshot.running) return false
  const pid = Number(snapshot.pid) || 0
  if (!pid) return true
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM 表示进程存在但无权操作，仍算活着
    return err?.code === 'EPERM'
  }
}

/** 把重启/崩溃遗留的「正在运行」改成已中断，避免挡住下一次备份。 */
export async function recoverInterruptedJob() {
  const snapshot = await readJob()
  if (!snapshot?.running || jobIsLive(snapshot)) return { recovered: false }
  const next = {
    ...snapshot,
    running: false,
    stopping: false,
    paused: false,
    pid: 0,
    finishedAt: snapshot.finishedAt || Date.now(),
    phase: `已中断（${snapshot.doneFiles || 0}/${snapshot.totalFiles || 0}）`,
    error: '上次备份在 DSH 重启时中断，点「开始备份」可继续；已传完的文件不会重传。',
  }
  await writeJob(next).catch(() => {})
  await clearControl().catch(() => {})
  return { recovered: true, snapshot: next }
}

/** 只读任务快照：面板轮询用，不触发任何网络请求。 */
export async function jobSnapshot() {
  return (await readJob()) || null
}

export { fmtBytes, fmtDuration }
