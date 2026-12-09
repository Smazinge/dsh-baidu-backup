// 共享任务进度聚合器。
//
// 备份可能由两个入口触发：插件按钮/定时器、MCP 工具（baidu_backup）。
// 两者都把进度快照写到 ~/.workbuddy/baidu-netdisk-backup/job.json，
// 前端就能看到「谁在跑、传了多少、多快、还要多久」，不依赖触发方是不是同一个进程。
//
// 速率单位统一为 MB/s（前端与 ETA 都按这个算），避免 bytes/s 被当成 MB/s 显示。
// 单个大文件要传几分钟，所以进度同时累加「已完成文件」和「在传文件的分片字节」，
// 不能只等 file-done，否则进度条会长时间卡住、速度归零。

import { clearControl, readControl, writeJob } from './store.mjs'

const THROTTLE_MS = 400
const WINDOW_MS = 60_000 // 速率采样窗口；大文件期间靠分片事件持续喂样本
const MB = 1024 * 1024
// 暂停期间每隔多久看一眼是否已点「继续」。任务本身不占 CPU，200ms 足够跟手。
const PAUSE_POLL_MS = 200

export function createJobReporter({ trigger = 'manual', targets = [], onChange = () => {} } = {}) {
  const pid = process.pid
  let j = {
    running: true,
    pid,
    trigger,
    targetLabel: targets.map((t) => t.label || t.key).join(' + '),
    targetKeys: targets.map((t) => t.key),
    startedAt: Date.now(),
    finishedAt: 0,
    phase: '准备中',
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
    // 暂停/停止状态：前端据此切换按钮，也是恢复后进度不丢的依据
    paused: false,
    stopping: false,
    pausedAt: 0,
    resumedCount: 0,
    result: null,
    error: null,
  }

  let samples = []
  let completedBytes = 0 // 已完整传完的文件字节和
  const inFlight = new Map() // rel → 当前文件已传的分片字节
  let inFlightBytes = 0
  let lastWrite = 0
  let flushTimer = null
  // 控制状态：stopRequested 一旦为真就不再恢复，用于「停止传输」
  let stopRequested = false
  let pauseWaiters = []

  function recount() {
    // 热路径只维护增量，不每个分片都遍历所有并发文件。
    j.uploadedBytes = completedBytes + inFlightBytes
  }

  function sample() {
    samples.push({ t: Date.now(), bytes: j.uploadedBytes })
    const cut = Date.now() - WINDOW_MS
    while (samples.length > 2 && samples[0].t < cut) samples.shift()
  }

  function calcRate() {
    if (samples.length >= 2) {
      const first = samples[0]
      const last = samples[samples.length - 1]
      const dt = (last.t - first.t) / 1000
      // 窗口内没有新增字节时不把速率抹成 0，保留上一次的有效读数
      if (dt > 0 && last.bytes > first.bytes) return Math.max(0, (last.bytes - first.bytes) / dt / MB)
    }
    // 兜底：整轮平均速率，保证单个大文件传输期间也有读数
    const elapsed = (Date.now() - j.startedAt) / 1000
    if (elapsed > 2 && j.uploadedBytes > 0) return j.uploadedBytes / elapsed / MB
    return j.rate
  }

  function snapshot() {
    return { ...j }
  }

  function publish(force = false) {
    const now = Date.now()
    if (!force && now - lastWrite < THROTTLE_MS) {
      if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = null
          publish(true)
        }, THROTTLE_MS)
      }
      return
    }
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    lastWrite = now
    j.rate = calcRate()
    const remain = Math.max(0, j.planBytes - j.uploadedBytes)
    // 暂停时不再显示剩余时间：速度归零，给个倒计时反而误导
    j.etaSeconds = j.running && !j.paused && j.rate > 0 ? remain / (j.rate * MB) : null
    const snap = snapshot()
    // 写盘失败不能影响备份本身
    writeJob(snap).catch(() => {})
    try {
      onChange(snap)
    } catch {
      // 回调是给 SSE 用的，出错不该拖垮上传
    }
  }

  /** 多目标串行时，每个目标单独计进度。 */
  function beginTarget(t) {
    j.targetLabel = t.label || t.key
    j.targetKeys = [t.key]
    j.phase = `扫描 ${j.targetLabel}`
    j.current = ''
    j.totalFiles = 0
    j.doneFiles = 0
    j.planBytes = 0
    j.uploadedBytes = 0
    j.failed = 0
    j.vanished = 0
    completedBytes = 0
    inFlight.clear()
    inFlightBytes = 0
    samples = []
    j.rate = 0
    publish(true)
  }

  /** 接 runBackupMtime 的 onEvent。 */
  function onEvent(e) {
    if (e.type === 'timing') {
      // 让面板能分开看「扫描/列举」与「上传」，慢的时候知道卡在哪一段
      j.timing = { scanMs: e.scanMs || 0, listMs: e.listMs || 0 }
      publish(true)
    } else if (e.type === 'phase') {
      j.phase = e.message || j.phase
      // plan 阶段才确定总量：「待传 N 个（M 字节）」，以及「远端 N 个已同步」
      const skipped = /远端 (\d+) 个已同步/.exec(e.message || '')
      if (skipped) j.skipped = Number(skipped[1])
      const m = /待传 (\d+) 个（(\d+) 字节）/.exec(e.message || '')
      if (m) {
        j.totalFiles = Number(m[1])
        j.planBytes = Number(m[2])
      }
      // 每 50 个文件的进度播报更准，用它校正计数（事件可能合并/丢失）
      const p = /已传 (\d+)\/(\d+) 个（(\d+) 字节）/.exec(e.message || '')
      if (p) {
        j.doneFiles = Number(p[1])
        j.totalFiles = Number(p[2])
        completedBytes = Number(p[3])
        recount()
        sample()
      }
      publish()
    } else if (e.type === 'file-start') {
      j.current = e.rel
      if (e.total) j.totalFiles = e.total
      if (inFlight.has(e.rel)) inFlightBytes -= inFlight.get(e.rel)
      inFlight.set(e.rel, 0)
      recount()
      publish()
    } else if (e.type === 'file-progress') {
      // 并发上传时多个文件同时在传，按 rel 分别累计
      const nextBytes = Math.max(0, Math.min(e.uploadedBytes || 0, e.size || 0))
      inFlightBytes += nextBytes - (inFlight.get(e.rel) || 0)
      inFlight.set(e.rel, nextBytes)
      recount()
      sample()
      publish()
    } else if (e.type === 'file-done') {
      completedBytes += e.size || 0
      inFlightBytes -= inFlight.get(e.rel) || 0
      inFlight.delete(e.rel)
      recount()
      j.doneFiles += 1
      sample()
      publish()
    } else if (e.type === 'file-fail') {
      inFlightBytes -= inFlight.get(e.rel) || 0
      inFlight.delete(e.rel)
      recount()
      j.failed += 1
      publish()
    } else if (e.type === 'file-vanished') {
      inFlightBytes -= inFlight.get(e.rel) || 0
      inFlight.delete(e.rel)
      recount()
      j.vanished += 1
      j.doneFiles += 1
      publish()
    }
  }

  // -------------------------------------------------------------- 暂停/停止
  // 每个文件传完、每片传完都会调 checkControl()。指令是一次性的，
  // 消费后立刻写回 none，避免「点一次暂停，之后每次都以为还要暂停」。

  function wakeWaiters() {
    const waiters = pauseWaiters
    pauseWaiters = []
    for (const fn of waiters) {
      try {
        fn()
      } catch {
        /* 单个等待者出错不影响其他 */
      }
    }
  }

  function doPause() {
    if (j.paused) return
    j.paused = true
    j.pausedAt = Date.now()
    j.phase = '已暂停'
    j.rate = 0
    j.etaSeconds = null
    publish(true)
  }

  function doResume() {
    if (!j.paused) return
    j.paused = false
    j.pausedAt = 0
    j.resumedCount += 1
    // 暂停期间不算传输时间，把起点后移，恢复后速率才不会被拉低
    j.startedAt += Date.now() - (j.pausedAt || Date.now())
    j.phase = '继续传输'
    samples = [] // 丢弃暂停前的速度样本
    publish(true)
    wakeWaiters()
  }

  async function checkControl() {
    let ctrl
    try {
      ctrl = await readControl()
    } catch {
      return stopRequested
    }
    if (ctrl.action === 'pause') {
      doPause()
      await clearControl().catch(() => {})
    } else if (ctrl.action === 'resume') {
      await clearControl().catch(() => {})
      doResume()
    } else if (ctrl.action === 'stop') {
      await clearControl().catch(() => {})
      stopRequested = true
      j.stopping = true
      j.phase = '正在停止'
      publish(true)
      wakeWaiters()
    }
    return stopRequested
  }

  /**
   * 暂停时在分片/文件边界等待。停止指令会立即唤醒并放行，
   * 由调用方抛出 ABORTED 结束任务；恢复则从下一片继续。
   */
  async function waitWhilePaused() {
    while (j.paused && !stopRequested) {
      await checkControl()
      if (!j.paused || stopRequested) break
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          const i = pauseWaiters.indexOf(resolve)
          if (i >= 0) pauseWaiters.splice(i, 1)
          resolve()
        }, PAUSE_POLL_MS)
        pauseWaiters.push(() => {
          clearTimeout(t)
          resolve()
        })
      })
    }
    return stopRequested
  }

  function finish({ result = null, error = null, phase = null } = {}) {
    // 用户主动停止不是失败：清掉错误，否则面板会把停止显示成「失败」
    if (phase === '已停止') error = null
    if (!j.running) return // 幂等：失败路径可能先 finish 再抛错
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    j.running = false
    j.finishedAt = Date.now()
    j.current = ''
    j.phase = phase || (error ? '失败' : '完成')
    j.error = error
    j.result = result
    j.rate = 0
    j.etaSeconds = null
    j.paused = false
    inFlight.clear()
    publish(true)
    wakeWaiters()
  }

  publish(true)
  return {
    snapshot,
    onEvent,
    beginTarget,
    finish,
    checkControl,
    waitWhilePaused,
    get stopRequested() {
      return stopRequested
    },
    pid,
  }
}
