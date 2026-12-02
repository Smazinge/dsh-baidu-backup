// 设置页（浏览器半）用的宿主 HTTP 接口。
//
// 路由挂在本插件自己的前缀 /dsh-baidu-backup 下，与 dsh-skill-picker 同一套
// 轻量写法：webServer.register({kind:'prefix', path, handler})，handler 自己写 JSON。
//
// 这里同时维护一份「当前任务」状态（job），让设置页能轮询进度：
// 备份是长任务（首轮几十分钟），页面不能一直挂着等响应。
import { readFile, writeFile, mkdir, appendFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { quota as apiQuota, userInfo as apiUserInfo } from './baidu.js'
import { clearAppCreds, describeAppCreds, saveAppCreds } from './appCreds.js'
import { pickTargets, runAllTargets } from './runner.js'
import { readSchedule, writeSchedule, CONFIG_FILE } from './scheduleConfig.js'
import { describeSchedule, shouldRun } from './schedule.js'
import { stateFileFor, LOG_FILE } from './paths.js'
import { createQuarkContext, quarkAccount } from './quark-cli.js'
import { pickWorkspaceFolder, supportsWorkspacePicker } from './workspacePicker.js'

/** 设置页触发的备份也要落日志，否则失败没法追溯。 */
async function logLine(line) {
  const s = `[${new Date().toISOString()}] ${line}`
  try {
    await mkdir(dirname(LOG_FILE), { recursive: true })
    await appendFile(LOG_FILE, s + '\n')
  } catch {
    // 日志写不进不影响备份
  }
}

export const ROUTE_PREFIX = '/dsh-baidu-backup'

function fmtBytes(n) {
  if (!n) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`
}

function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) return {}
  const parsed = JSON.parse(text)
  return parsed && typeof parsed === 'object' ? parsed : {}
}

/** 只接受同源请求：带 Origin 时必须与 Host 相符（防跨站表单直接打本地端口）。 */
function isSameOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return true
  const host = req.headers.host
  if (!host) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

// Selecting a new upload source is only available from a local browser.
function isLocalWorkspaceRequest(req) {
  const peer = req.socket.remoteAddress
  const host = req.headers.host
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)
    || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host ?? '')
    || req.headers['x-dsh-backup-settings'] !== 'workspace') return false

  const origin = req.headers.origin
  const site = req.headers['sec-fetch-site']
  if (origin || site) return Boolean(origin) && site === 'same-origin' && isSameOrigin(req)

  // Desktop's dsh-app:// bridge forwards the private header to numeric loopback,
  // but does not forward browser Origin or fetch metadata. Cross-site browsers
  // need a CORS preflight to send this header, and this route does not allow one.
  return /^127\.0\.0\.1:\d+$/.test(host) && !req.headers.forwarded && !req.headers['x-forwarded-for']
}

async function readState(provider) {
  try {
    const parsed = JSON.parse((await readFile(stateFileFor(provider), 'utf8')).replace(/^\uFEFF/, ''))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

async function writeState(state, provider) {
  try {
    await mkdir(dirname(stateFileFor(provider)), { recursive: true })
    await writeFile(stateFileFor(provider), JSON.stringify(state, null, 2), 'utf8')
  } catch {
    // 状态写不进去不影响本次备份，只是下次会按「没跑过」处理
  }
}

/**
 * 建一个设置页后端。
 * @param {object} opts
 * @param {() => Promise<string|null>} opts.resolveToken
 * @param {() => Promise<void>} [opts.onConfigChanged]  设置改动后重排定时器
 * @param {(msg: string) => void} [opts.logWarn]
 */
export function createHostApi({
  resolveToken,
  describeToken = async () => null,
  onConfigChanged = async () => {},
  logWarn = () => {},
  appCredentials,
  appCreds: appCredsAlias,
  getUserInfo = apiUserInfo,
  getQuota = apiQuota,
  getQuarkAccount = quarkAccount,
  workspacePicker = supportsWorkspacePicker ? pickWorkspaceFolder : null,
  accountCacheMs = 60_000,
}) {
  const appCreds =
    appCredentials ||
    appCredsAlias || {
      describe: () => describeAppCreds(undefined),
      save: (input) => saveAppCreds(undefined, input),
      clear: () => clearAppCreds(undefined),
    }
  let pickingWorkspace = false
  /** 当前任务（同一时刻只允许一个）。 */
  let job = null

  // 账号名缓存：/status 会被设置页高频轮询，没必要每次都打一次 userInfo。
  const accountCache = new Map()

  async function cachedAccountName(token, { force = false } = {}) {
    const key = String(token).slice(-12)
    const hit = accountCache.get(key)
    if (!force && hit && Date.now() - hit.at < accountCacheMs) return hit.value
    let value
    try {
      const info = await getUserInfo(token)
      value = { account: info?.name ?? null, error: null }
    } catch (err) {
      value = { account: null, error: err?.message || String(err) }
    }
    accountCache.set(key, { at: Date.now(), value })
    return value
  }

  /** 清掉缓存，设置页手动刷新账号时用。 */
  function forgetAccount(token) {
    if (token) accountCache.delete(String(token).slice(-12))
    else accountCache.clear()
  }

  /**
   * 凭证健康告警：app 凭证缺失 + 现有 token 即将到期，是「到期后备份会静默停摆」的组合。
   * 只返回结构化的提醒，文本由设置页/i18n 决定。
   */
  function credentialWarnings(provider, app, tokenInfo) {
    const warnings = []
    if (provider !== 'baidu') return warnings
    if (app && app.configured === false) {
      warnings.push({ code: 'app-missing', severity: 'error' })
    }
    const expiresAt = Number(tokenInfo?.expiresAt) || null
    if (expiresAt) {
      const daysLeft = Math.floor((expiresAt - Date.now()) / 86_400_000)
      if (daysLeft < 0) warnings.push({ code: 'token-expired', severity: 'error', daysLeft })
      else if (daysLeft <= 7) warnings.push({ code: 'token-expiring', severity: 'warn', daysLeft })
    }
    return warnings
  }

  function jobView() {
    if (!job) return null
    return {
      kind: job.kind,
      running: job.running,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt ?? null,
      phase: job.phase,
      done: job.done,
      total: job.total,
      failed: job.failed,
      vanished: job.vanished ?? 0,
      error: job.error ?? null,
      result: job.result ?? null,
      failList: job.failList ?? [],
    }
  }

  async function runJob(kind, opts = {}) {
    if (job && job.running) {
      const err = new Error('已有任务在跑，等它结束或先停止')
      err.status = 409
      throw err
    }
    const cfg = await readSchedule()
    let token
    if (cfg.provider === 'quark') {
      await getQuarkAccount()
      token = createQuarkContext()
    } else {
      token = await resolveToken()
    }
    if (!token) {
      const err = new Error('尚未授权百度网盘：先让助手执行 baidu_backup_auth')
      err.status = 412
      throw err
    }
    const latest = await readSchedule()
    if (job?.running || latest.provider !== cfg.provider || latest.workspacePath !== cfg.workspacePath) {
      const err = new Error('已有任务或网盘设置已变更，请重试')
      err.status = 409
      throw err
    }
    const targets = pickTargets(
      Array.isArray(opts.targets) && opts.targets.length ? opts.targets : cfg.targets ?? null,
      cfg.workspacePath,
    )
    const profile = opts.profile === 'light' ? 'light' : opts.profile === 'full' ? 'full' : cfg.profile
    const concurrency = Math.max(1, Math.min(16, Math.round(Number(opts.concurrency) || cfg.concurrency || 6)))
    const maxFileSizeMb = Math.max(1, Math.round(Number(opts.maxFileSizeMb) || cfg.maxFileSizeMb || 3900))

    const controller = new AbortController()
    job = {
      kind,
      running: true,
      startedAt: Date.now(),
      controller,
      phase: kind === 'plan' ? '准备预演' : '准备备份',
      done: 0,
      total: 0,
      failed: 0,
      vanished: 0,
      failList: [],
    }
    const current = job

    // 不 await：立刻把 job 交给页面轮询
    runAllTargets({
      accessToken: token,
      provider: cfg.provider,
      targets,
      profile,
      maxFileSize: Math.round(maxFileSizeMb * 1024 * 1024),
      concurrency,
      dryRun: kind === 'plan',
      signal: controller.signal,
      onEvent: (e) => {
        if (current !== job) return
        if (e.type === 'phase') current.phase = e.message || e.phase
        else if (e.type === 'file-start') {
          current.total = e.total || current.total
          current.phase = `${e.target ? e.target + '：' : ''}${e.rel}`
        } else if (e.type === 'file-done') {
          current.done = e.done || current.done + 1
          if (e.total) current.total = e.total
        } else if (e.type === 'file-vanished') {
          // 文件在扫描后消失了（运行中的程序在改自己的文件）：跳过，不算失败
          current.done = e.done || current.done + 1
          if (e.total) current.total = e.total
          current.vanished = (current.vanished || 0) + 1
        } else if (e.type === 'file-fail') {
          current.failed += 1
          current.done += 1
          if (!current.failList) current.failList = []
          if (current.failList.length < 50) {
            current.failList.push({ target: e.target ?? null, rel: e.rel ?? null, error: e.error ?? null })
          }
          logLine(`[settings] 失败 [${e.target ?? '-'}] ${e.rel ?? '-'}: ${e.error ?? '-'}`)
        } else if (e.type === 'target-fail') {
          current.failed += 1
          if (!current.failList) current.failList = []
          if (current.failList.length < 50) {
            current.failList.push({ target: e.target ?? null, rel: '(整个目标中断)', error: e.message ?? null })
          }
          logLine(`[settings] 目标中断 [${e.target ?? '-'}]：${e.message ?? '-'}`)
        }
      },
    })
      .then(async (summary) => {
        current.result = {
          uploaded: summary.uploaded,
          uploadedBytes: summary.uploadedBytes,
          skipped: summary.skipped,
          failed: summary.failed.length,
          vanished: summary.vanished?.length ?? 0,
          toUploadFiles: summary.toUploadFiles,
          toUploadBytes: summary.toUploadBytes,
          // 失败明细要能看到，否则设置页只说「失败 1 个」没法排查
          failedDetails: (current.failList ?? summary.failed.slice(0, 50)).map((f) => ({
            target: f.target ?? null,
            rel: f.rel ?? null,
            error: f.error ?? null,
          })),
          perTarget: summary.perTarget.map((p) => ({
            key: p.key,
            label: p.label,
            uploaded: p.uploaded,
            uploadedBytes: p.uploadedBytes,
            skipped: p.skipped,
            toUploadFiles: p.toUploadFiles,
            toUploadBytes: p.toUploadBytes,
            failed: p.failed,
            aborted: Boolean(p.aborted),
            error: p.error ?? null,
          })),
        }
        current.failed = summary.failed.length

        // 落状态：设置页手动跑的这轮也要记进「上次成功」，
        // 否则定时器的闸门永远认为「从未备份过」而反复重跑。
        // 预演（plan）不上传，不该影响闸门。
        if (kind !== 'plan' && !controller.signal.aborted) {
          const prev = await readState(cfg.provider)
          const failedCount = summary.failed.length
          const next = {
            ...prev,
            lastRunAt: current.startedAt,
            lastDurationMs: Date.now() - current.startedAt,
            lastUploaded: summary.uploaded,
            lastUploadedBytes: summary.uploadedBytes,
            lastFailed: failedCount,
            lastTrigger: 'settings-run',
          }
          if (failedCount === 0) {
            next.lastSuccessAt = Date.now()
            next.lastError = undefined
            next.lastErrorAt = undefined
          } else {
            next.lastError = `${failedCount} 个文件失败`
            next.lastErrorAt = Date.now()
          }
          await writeState(next, cfg.provider)
        }
      })
      .catch((err) => {
        current.error = err?.message || String(err)
      })
      .finally(() => {
        current.running = false
        current.finishedAt = Date.now()
        current.phase = current.error ? '已中断' : '已完成'
      })

    return jobView()
  }

  async function status() {
    const cfg = await readSchedule()
    const state = await readState(cfg.provider)
    const appCredentials = await appCreds.describe().catch(() => null)
    const tokenInfo = await describeToken().catch(() => null)
    let authorization
    if (cfg.provider === 'quark') {
      // The account endpoint performs the live CLI check. Avoid launching it on every progress poll.
      authorization = { authorized: null, account: null }
    } else {
      let token = null
      let tokenError = null
      try {
        token = await resolveToken()
      } catch (err) {
        tokenError = err?.message || String(err)
      }
      authorization = { authorized: Boolean(token), account: null }
      if (tokenError) {
        authorization.error = tokenError
      } else if (token) {
        const name = await cachedAccountName(token)
        authorization.account = name.account
        if (name.error) authorization.accountError = name.error
      }
    }
    return {
      ok: true,
      config: cfg,
      describe: describeSchedule(cfg),
      verdict: shouldRun(state, cfg),
      state: {
        lastSuccessAt: state.lastSuccessAt ?? null,
        lastDurationMs: state.lastDurationMs ?? null,
        lastUploaded: state.lastUploaded ?? null,
        lastFailed: state.lastFailed ?? null,
        lastError: state.lastError ?? null,
        lastRunAt: state.lastRunAt ?? null,
      },
      authorization,
      appCredentials,
      credentialWarnings: credentialWarnings(cfg.provider, appCredentials, tokenInfo),
      token: tokenInfo,
      job: jobView(),
      targets: pickTargets(null, cfg.workspacePath),
      paths: { configFile: CONFIG_FILE },
    }
  }

  async function account({ force = false } = {}) {
    const { provider } = await readSchedule()
    if (provider === 'quark') {
      const info = await getQuarkAccount()
      return { ok: true, provider, account: info.account?.nickname || null, quota: info.quota }
    }
    const token = await resolveToken()
    if (!token) {
      const err = new Error('尚未授权百度网盘')
      err.status = 412
      throw err
    }
    forgetAccount(force ? null : token)
    const [info, q] = await Promise.all([
      getUserInfo(token).catch((err) => ({ error: err?.message || String(err) })),
      getQuota(token),
    ])
    return {
      ok: true,
      provider,
      account: info?.error ? null : info?.name ?? null,
      accountError: info?.error ?? null,
      quota: { used: q.used, total: q.total, free: q.free, available: q.available, expire: q.expire },
      capacity: `${fmtBytes(q.used)} / ${fmtBytes(q.total)}，可用 ${fmtBytes(q.available)}`,
    }
  }

  async function saveConfig(patch) {
    const current = await readSchedule()
    const changesSource = Object.hasOwn(patch, 'workspacePath') && patch.workspacePath !== current.workspacePath
    if (job?.running && (changesSource || (patch.provider && patch.provider !== current.provider))) {
      const err = new Error('请在当前任务结束后更改网盘或工作区路径')
      err.status = 409
      throw err
    }
    const next = await writeSchedule(patch)
    // 设置改了要立刻重排定时器，否则新配置要等下次重启才生效
    try {
      await onConfigChanged()
    } catch (err) {
      logWarn(`[dsh-baidu-backup] 重排定时器失败：${err?.message || err}`)
    }
    return {
      ok: true,
      config: next,
      describe: describeSchedule(next),
      verdict: shouldRun(await readState(next.provider), next),
      targets: pickTargets(null, next.workspacePath),
    }
  }

  function cancel() {
    if (!job || !job.running) return { ok: true, canceled: false, message: '当前没有在跑的任务' }
    job.controller.abort()
    job.phase = '正在停止…'
    return { ok: true, canceled: true, message: '已请求停止' }
  }

  /** 路由分发表。 */
  async function handler(req, res) {
    const url = new URL(req.url ?? '/', 'http://dsh')
    const route = url.pathname.startsWith(ROUTE_PREFIX) ? url.pathname.slice(ROUTE_PREFIX.length) || '/' : null
    if (route === null) return json(res, 404, { ok: false, error: 'not found' })

    const method = (req.method || 'GET').toUpperCase()
    const isWrite = method !== 'GET' && method !== 'HEAD'
    if (isWrite && !isSameOrigin(req)) return json(res, 403, { ok: false, error: 'cross-origin request rejected' })

    try {
      if (route === '/' || route === '/status') {
        if (method !== 'GET' && method !== 'HEAD') return json(res, 405, { ok: false, error: 'method not allowed' })
        return json(res, 200, await status())
      }
      if (route === '/account') {
        if (method !== 'GET' && method !== 'HEAD') return json(res, 405, { ok: false, error: 'method not allowed' })
        return json(res, 200, await account({ force: url.searchParams.get('refresh') === '1' }))
      }
      if (route === '/app-creds') {
        if (method === 'GET' || method === 'HEAD') {
          return json(res, 200, { ok: true, app: await appCreds.describe() })
        }
        if (method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
        const body = await readBody(req)
        try {
          const app = await appCreds.save({ clientId: body.clientId, clientSecret: body.clientSecret })
          return json(res, 200, { ok: true, app })
        } catch (err) {
          if (err?.code === 'APP_NOT_CONFIGURED') {
            return json(res, 400, { ok: false, error: err.message, code: err.code })
          }
          throw err
        }
      }
      if (route === '/app-creds/clear') {
        if (method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
        return json(res, 200, { ok: true, app: await appCreds.clear() })
      }
      if (route === '/workspace-picker') {
        if (method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
        if (!isLocalWorkspaceRequest(req)) {
          return json(res, 403, { ok: false, error: '请在本机的 DSH 设置页浏览工作区目录。' })
        }
        if (!workspacePicker) return json(res, 501, { ok: false, error: '当前宿主不支持文件夹选择窗口。' })
        if (pickingWorkspace) return json(res, 409, { ok: false, error: '文件夹选择窗口已经打开。' })
        pickingWorkspace = true
        try {
          const body = await readBody(req)
          const cfg = await readSchedule()
          const initialPath = pickTargets(['space'], cfg.workspacePath)[0]?.local
          const path = await workspacePicker({ initialPath, language: body.language })
          return json(res, 200, { ok: true, path })
        } finally {
          pickingWorkspace = false
        }
      }
      if (route === '/config') {
        if (method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
        const body = await readBody(req)
        if (Object.hasOwn(body, 'workspacePath') && !isLocalWorkspaceRequest(req)) {
          return json(res, 403, { ok: false, error: '请在本机的 DSH 设置页更改工作区路径。' })
        }
        return json(res, 200, await saveConfig(body))
      }
      if (route === '/run' || route === '/plan') {
        if (method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
        const body = await readBody(req)
        return json(res, 200, { ok: true, job: await runJob(route === '/plan' ? 'plan' : 'backup', body) })
      }
      if (route === '/cancel') {
        if (method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
        return json(res, 200, cancel())
      }
      return json(res, 404, { ok: false, error: `unknown route ${route}` })
    } catch (err) {
      const status0 = err?.code === 'APP_NOT_CONFIGURED' ? 412 : Number(err?.status) || 502
      logWarn(`[dsh-baidu-backup] ${route} 失败：${err?.message || err}`)
      return json(res, status0, { ok: false, error: err?.message || String(err), code: err?.code || null, errno: err?.errno ?? null })
    }
  }

  return { handler, status, account, saveConfig, runJob, cancel, jobView }
}