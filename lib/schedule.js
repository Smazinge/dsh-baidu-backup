// 定时自动备份：插件内自带的调度器。
//
// 为什么不用 Windows 计划任务：备份要读 DSH 凭据库里的 token，而凭据库是
// Host 进程内的服务；独立进程只能读退回文件。放在 Host 里跑最稳，
// 而且 DSH 本来就是常驻的（托盘/主窗口）。
//
// 可靠性设计：定时器只是「触发器」。真正的闸门在 shouldRun()：
// 上次成功时刻持久化在 state 文件里，所以即使 DSH 中途重启、或机器休眠
// 错过触发点，下一次唤醒/启动时会发现「已经超过间隔」而补跑。
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

import { stateFileFor } from './paths.js'

async function readState(provider) {
  try {
    const raw = await readFile(stateFileFor(provider), 'utf8')
    const parsed = JSON.parse(raw)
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

export function describeSchedule(config) {
  if (!config?.enabled) return '未开启定时备份'
  const parts = []
  if (config.everyHours) parts.push(`每 ${config.everyHours} 小时`)
  if (config.dailyAt) parts.push(`每天 ${config.dailyAt}`)
  return parts.length ? parts.join(' / ') : '未配置触发时间'
}

/** 判断这次触发是否真的该跑：距上次成功够久了吗？ */
export function shouldRun(state, config, now = Date.now()) {
  if (!config?.enabled) return { run: false, reason: '定时备份未开启' }
  const last = Number(state?.lastSuccessAt || 0)
  if (!last) return { run: true, reason: '从未成功备份过' }

  // 每天定点模式：判断「上次成功是否早于最近一次触发点」，
  // 而不是简单看「隔了多久」——否则在非整点补跑一次后，
  // 下一次定点会因不足 24 小时而被永久跳过，变成隔天跑。
  if (config.dailyAt) {
    const offset = parseDailyAt(config.dailyAt)
    if (offset === null) return { run: false, reason: `dailyAt 格式不对（要 HH:MM）` }
    const d = new Date(now)
    const todayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
    let latest = todayStart + offset
    if (latest > now) latest -= 86_400_000 // 今天的点还没到，最近一次是昨天
    if (last < latest) {
      return { run: true, reason: `已过 ${new Date(latest).toLocaleString('zh-CN')} 的触发点` }
    }
    return { run: false, reason: `${new Date(latest).toLocaleString('zh-CN')} 那次已备份过` }
  }

  const elapsedH = (now - last) / 3_600_000
  const interval = Math.max(1, Number(config.everyHours || 6))
  // 留 10% 或 5 分钟的容差，避免刚好卡在边界上永远不触发
  const tolerance = Math.min(5 / 60, interval * 0.1)
  if (elapsedH + tolerance >= interval) {
    return { run: true, reason: `距上次 ${elapsedH.toFixed(1)} 小时，已到 ${interval} 小时` }
  }
  return { run: false, reason: `距上次仅 ${elapsedH.toFixed(1)} 小时` }
}

/** 解析 "HH:MM" 成当天的毫秒偏移；非法返回 null。 */
export function parseDailyAt(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return h * 3_600_000 + min * 60_000
}

/** 距下一个每天定点还有多少毫秒。 */
export function msUntilDailyAt(dailyAt, now = new Date()) {
  const offset = parseDailyAt(dailyAt)
  if (offset === null) return null
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  let next = todayStart + offset
  if (next <= now.getTime()) next += 86_400_000
  return next - now.getTime()
}

/**
 * 安装调度器。返回 { stop, tickNow }。
 * tickNow 供工具手动触发一次「补跑检查」，不用等定时器。
 */
export function installScheduler({ config, getToken, runOnce, onEvent = () => {}, logger }) {
  let timer = null
  let running = false
  let stopped = false

  async function tick(trigger) {
    if (stopped || running) return { skipped: true, reason: running ? '上一轮还在跑' : '已停止' }
    const state = await readState(config.provider)
    const verdict = shouldRun(state, config)
    if (verdict.run && trigger === 'timer' && config?.onlyWhenIdle !== false) {
      // 定时器触发时若距上次成功太近也拦掉；由 shouldRun 负责
    }
    if (stopped || running) return { skipped: true, reason: '已有任务或已停止' }
    if (!verdict.run) {
      onEvent({ type: 'tick-skip', trigger, reason: verdict.reason })
      return { skipped: true, reason: verdict.reason }
    }
    running = true
    onEvent({ type: 'tick-start', trigger, reason: verdict.reason })
    const startedAt = Date.now()
    try {
      const token = await getToken()
      if (stopped) return { skipped: true, reason: '已停止' }
      if (!token) throw new Error('未授权当前网盘，跳过定时备份')
      const summary = await runOnce(token, (e) => onEvent(e))
      const failedCount = summary.failed?.length || 0
      const next = {
        ...state,
        lastRunAt: startedAt,
        lastDurationMs: Date.now() - startedAt,
        lastUploaded: summary.uploaded,
        lastUploadedBytes: summary.uploadedBytes,
        lastFailed: failedCount,
        lastTrigger: trigger,
      }
      // 只有完全没失败才推进「上次成功」指针，否则下次还会重试
      if (failedCount === 0) next.lastSuccessAt = Date.now()
      await writeState(next, config.provider)
      onEvent({ type: 'tick-done', uploaded: summary.uploaded, failed: failedCount })
      return { skipped: false, summary }
    } catch (err) {
      const msg = err?.message || String(err)
      await writeState({ ...state, lastErrorAt: Date.now(), lastError: msg }, config.provider)
      onEvent({ type: 'tick-fail', message: msg })
      logger?.warn?.(`[dsh-baidu-backup] 定时备份失败：${msg}`)
      return { skipped: false, error: msg }
    } finally {
      running = false
    }
  }

  function scheduleNext() {
    if (stopped || !config?.enabled) return
    let delayMs
    if (config.dailyAt) {
      const d = msUntilDailyAt(config.dailyAt)
      if (d === null) {
        logger?.warn?.(`[dsh-baidu-backup] dailyAt 格式不对（要 HH:MM），定时备份未启动`)
        return
      }
      delayMs = d
      // 定点模式也给一个每小时的兜底轮询，防止休眠/改系统时间导致长定时器失效
      delayMs = Math.min(delayMs, 3_600_000)
    } else {
      const hours = Math.max(1, Number(config.everyHours || 6))
      delayMs = Math.min(hours * 3_600_000, 3_600_000)
    }
    timer = setTimeout(async () => {
      await tick('timer')
      scheduleNext()
    }, Math.max(60_000, delayMs))
    // 让 Node 不必为这个定时器保持进程存活
    timer.unref?.()
  }

  scheduleNext()

  return {
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
    tickNow: () => tick('manual'),
    isRunning: () => running,
  }
}