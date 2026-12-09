// 带 mtime 复核的备份 runner。
//
// 为什么不直接用 engine.runBackup：
// 它只按「远端路径 + 大小」比对，内容改了但字节数没变会被判成已同步而跳过。
// 这里在 diffPlan 之后加一道复核：本地 mtime 比远端上传时间（server_mtime）新，
// 就当作改动过，重新上传。
//
// 复用的是 engine 已导出的 scanLocal / diffPlan / remotePathFor，不修改原插件。

import { createHash } from 'node:crypto'

import { hashFile, listRemoteRecursive, uploadFile } from '../lib/baidu.js'
import { diffPlan, ensureRemoteDirs, scanLocal } from '../lib/engine.js'
import { STATE_FILE, readResume, readState, writeResume, writeState } from './store.mjs'

const BLOCK_SIZE = 4 * 1024 * 1024

// 时间戳容差：文件系统秒级粒度 + 服务器与本机时钟差，太小会造成反复重传
const MTIME_SKEW_MS = 2_000

// 远端列举结果缓存：同一目录短时间重复预演不必重新爬整棵树
const LISTING_CACHE = new Map()
const LISTING_TTL_MS = 180_000
function listingCacheKey(accessToken, remoteRoot) {
  const accountKey = createHash('sha256').update(String(accessToken)).digest('hex').slice(0, 16)
  return `${accountKey}:${remoteRoot}`
}
export function getCachedRemoteListing(accessToken, remoteRoot, now = Date.now()) {
  const key = listingCacheKey(accessToken, remoteRoot)
  const cached = LISTING_CACHE.get(key)
  if (!cached) return null
  if (now - cached.at >= LISTING_TTL_MS) {
    LISTING_CACHE.delete(key)
    return null
  }
  return { map: cached.map, rootMissing: cached.rootMissing, ageMs: now - cached.at }
}
export function cacheRemoteListing(accessToken, remoteRoot, map, rootMissing = false, now = Date.now()) {
  LISTING_CACHE.set(listingCacheKey(accessToken, remoteRoot), { at: now, map, rootMissing })
  while (LISTING_CACHE.size > 8) LISTING_CACHE.delete(LISTING_CACHE.keys().next().value)
}
export function invalidateListingCache(remoteRoot) {
  if (remoteRoot) {
    for (const key of LISTING_CACHE.keys()) if (key.endsWith(`:${remoteRoot}`)) LISTING_CACHE.delete(key)
  } else LISTING_CACHE.clear()
}

/**
 * 扫描 + 比对，不传任何东西。
 * 返回待传清单，并把"同尺寸但本地更新过"单独计数，便于向用户解释。
 */
export async function planBackup({ accessToken, localRoot, remoteRoot, excludes = [], includeAll = false, maxFileSize = 0, onProgress }) {
  const scanStartedAt = Date.now()
  const { files, skipped: scanSkipped } = await scanLocal(localRoot, { excludes, includeAll, maxFileSize })
  const scanMs = Date.now() - scanStartedAt
  const scannedBytes = files.reduce((s, f) => s + f.size, 0)

  let remoteMap = new Map()
  let remoteError = null
  // 区分「根目录被删/改名」和「列举失败」——对用户的指引完全不同
  const remoteMeta = {}
  let rootMissing = false
  const listStartedAt = Date.now()
  let listCacheHit = false
  try {
    const cached = getCachedRemoteListing(accessToken, remoteRoot)
    if (cached) {
      // 缓存 Map 只在本模块内部只读使用，直接引用，避免复制数万条记录。
      remoteMap = cached.map
      listCacheHit = true
      rootMissing = Boolean(cached.rootMissing)
      onProgress?.({ cacheHit: true, files: remoteMap.size, dirs: 0, pages: 0, retries: 0 })
    } else {
      remoteMap = await listRemoteRecursive(accessToken, remoteRoot, {
        meta: remoteMeta,
        concurrency: 10,
        onProgress,
      })
      rootMissing = Boolean(remoteMeta.rootMissing)
      cacheRemoteListing(accessToken, remoteRoot, remoteMap, rootMissing)
    }
  } catch (err) {
    // 列举失败：按全量估算，别让预演直接失败；真实备份会走安全闸门中止
    remoteError = err?.message || String(err)
  }

  const listMs = Date.now() - listStartedAt
  const { toUpload, unchanged, extraRemote } = diffPlan(files, remoteMap, remoteRoot, { backend: 'baidu' })

  // ---- 内容变动复核：本地基线优先，缺失时退回远端时间粗判 ----
  const allState = await readState()
  const state = { ...(allState[remoteRoot] || {}) }
  let reuploadByMtime = 0
  let unknownMtime = 0
  const stillUnchanged = []
  for (const f of unchanged) {
    const rec = state[f.remotePath]
    if (rec && Number(rec.size) === f.size) {
      // 有精确基线：mtime 一致才算没动过
      if (Math.abs(Number(rec.mtimeMs) - f.mtimeMs) < 1) {
        stillUnchanged.push(f)
      } else {
        toUpload.push({ ...f, reason: 'changed' })
        reuploadByMtime += 1
      }
      continue
    }
    // 没有基线（首次跑 / 换机器 / 旧版本传的）：退回远端时间粗判。
    // 这里不补写基线——万一远端那份内容其实不同，补写会把错误永久固化。
    const remoteMs = Number(remoteMap.get(f.remotePath)?.mtime || 0) * 1000
    if (remoteMs && f.mtimeMs > remoteMs + MTIME_SKEW_MS) {
      toUpload.push({ ...f, reason: 'mtime' })
      reuploadByMtime += 1
    } else {
      if (!remoteMs) {
        unknownMtime += 1
      } else if (f.mtimeMs <= remoteMs) {
        // 本地 mtime 早于远端上传时间 ⇒ 传上去之后这个文件没再动过，
        // 可以安全地把当前状态固化成基线，下一轮起就是精确比对。
        state[f.remotePath] = { size: f.size, mtimeMs: f.mtimeMs }
      }
      stillUnchanged.push(f)
    }
  }
  toUpload.sort((a, b) => a.rel.localeCompare(b.rel))

  return {
    localRoot,
    remoteRoot,
    scannedFiles: files.length,
    scannedBytes,
    scanMs,
    listMs,
    listCacheHit,
    toUpload,
    unchanged: stillUnchanged,
    extraRemote,
    scanSkipped,
    reuploadByMtime,
    unknownMtime,
    remoteError,
    rootMissing,
    toUploadFiles: toUpload.length,
    toUploadBytes: toUpload.reduce((s, f) => s + f.size, 0),
    // 远端列举结果是否可信：真实备份靠它判断"是不是该全量重传"
    remoteEntries: remoteMap.size,
    // 供 runBackupMtime 在上传成功后更新基线
    state,
    allState,
  }
}

/**
 * 把"安全阀中止"翻译成用户能照着做的话。
 *
 * 原来这里只抛一句 `远端列举不可用（返回 0 个条目），但本地已有 N 条上传基线`，
 * 对用户来说等于天书：不知道是网断了、账号掉了，还是自己把网盘目录删了，
 * 更不知道下一步该点哪里。这里按两种真实原因分别给出原因 + 三步操作。
 */
function explainRemoteStopped(plan, baselineCount) {
  const root = plan.remoteRoot
  if (plan.rootMissing) {
    // 根因：云端那个备份文件夹已经不在了（用户删了、改名了，或换了账号）
    return (
      `已停止本次备份：网盘里找不到备份文件夹「${root}」。\n\n` +
      `这个文件夹可能被删除了、改名了，或者当前登录的不是原来那个网盘账号。\n` +
      `本机还留着上次备份的记录（${baselineCount} 个文件），所以系统没有直接重新全量上传——` +
      `那样做会浪费大量流量和时间，也可能把文件重复堆一份上去。\n\n` +
      `请选一种方式继续：\n` +
      `1）如果想重新完整备份：删掉本机的增量基线（${STATE_FILE}）和断点记录，再重新备份一次，会完整上传。\n` +
      `2）如果是改过名：把目标里的「网盘目录」改回原来的路径（${root}），再备份即可继续增量。\n` +
      `3）如果换了网盘账号：先重新授权，再删掉增量基线和断点记录，然后备份。`
    )
  }
  // 根因：网络/接口暂时不可用，文件夹本身可能还在
  return (
    `已停止本次备份：暂时读不到网盘上的备份文件夹「${root}」。\n\n` +
    `这不是你的文件出了问题，多半是网络不稳或网盘接口临时限流。` +
    `因为本机还留着上次备份的记录（${baselineCount} 个文件），系统不敢把它当成「第一次备份」，` +
    `否则会把所有文件重新传一遍。\n\n` +
    `请这样处理：\n` +
    `1）等几分钟，再重新备份一次，通常就好了。\n` +
    `2）仍然不行的话，用远端查询工具（baidu_remote）看能否正常读到网盘目录。\n` +
    `3）如果确认网盘里的文件夹已经删了，删掉本机的增量基线（${STATE_FILE}）和断点记录，再备份。`
  )
}

/**
 * 执行备份：先 plan，再按并发上传差异部分。
 * 事件类型与 engine.runBackup 保持一致（phase / file-start / file-progress / file-done / file-fail / file-vanished）。
 */
export async function runBackupMtime({
  accessToken,
  localRoot,
  remoteRoot,
  excludes = [],
  includeAll = false,
  maxFileSize = 0,
  concurrency = 6,
  dryRun = false,
  signal,
  onEvent = () => {},
  // 暂停/停止钩子：由 reporter 提供。每片/每个文件边界调用一次。
  checkControl = async () => false,
  waitWhilePaused = async () => false,
}) {
  onEvent({ type: 'phase', phase: 'scan', message: `扫描 ${localRoot}` })
  const plan = await planBackup({
    accessToken, localRoot, remoteRoot, excludes, includeAll, maxFileSize,
    onProgress: (progress) => onEvent({ type: 'remote-list-progress', ...progress }),
  })
  onEvent({ type: 'timing', scanMs: plan.scanMs, listMs: plan.listMs })
  onEvent({
    type: 'phase',
    phase: 'plan',
    message:
      `本地 ${plan.scannedFiles} 个（${plan.scannedBytes} 字节），远端 ${plan.unchanged.length} 个已同步；` +
      `待传 ${plan.toUploadFiles} 个（${plan.toUploadBytes} 字节），其中 ${plan.reuploadByMtime} 个是内容更新`,
  })
  if (plan.remoteError) onEvent({ type: 'log', message: `远端列举失败（按全量处理）：${plan.remoteError}` })

  // 安全阀：远端列举失败（或返回空）时 planBackup 会退化成"全量估算"，
  // 这对预演无害，但真实备份一旦撞上网络抖动/频控，就会把 28GB 重新传一遍。
  // 本地已有基线 ⇒ 说明之前备份过，这次根本不该是全量，直接中止等人来重试。
  //
  // 例外：网盘明确回了「目录不存在」(rootMissing)。这是服务器的确定性答复，不是抖动，
  // 说明文件夹真被删了/改名了 —— 此时全量上传正是用户想要的，拦下来只会让人一头雾水。
  const baselineCount = Object.keys(plan.state).length
  const remoteLooksEmpty = plan.remoteEntries === 0 && plan.unchanged.length === 0
  if (baselineCount > 0 && (plan.remoteError || remoteLooksEmpty)) {
    if (plan.rootMissing && !plan.remoteError) {
      onEvent({
        type: 'log',
        message:
          `网盘里已没有「${plan.remoteRoot}」，将按首次备份完整上传 ${plan.toUploadFiles} 个文件。` +
          `（本机旧记录不再适用，本次会重建）`,
      })
    } else {
      throw new Error(explainRemoteStopped(plan, baselineCount))
    }
  }

  const result = {
    localRoot,
    remoteRoot,
    scannedFiles: plan.scannedFiles,
    scannedBytes: plan.scannedBytes,
    uploaded: 0,
    uploadedBytes: 0,
    skipped: plan.unchanged.length,
    reuploadByMtime: plan.reuploadByMtime,
    failed: [],
    vanished: [],
    extraRemote: plan.extraRemote.length,
    toUploadFiles: plan.toUploadFiles,
    toUploadBytes: plan.toUploadBytes,
    dryRun,
  }

  if (dryRun) {
    result.filesToUpload = plan.toUpload.slice(0, 200).map((f) => ({ rel: f.rel, size: f.size, reason: f.reason }))
    return result
  }
  if (plan.toUpload.length === 0) {
    onEvent({ type: 'phase', phase: 'done', message: '远端已是最新，无需上传' })
    return result
  }

  // precreate/create 会自动补建父目录，只需保证远端根目录存在
  await ensureRemoteDirs(accessToken, [remoteRoot], {
    backend: 'baidu',
    log: (m) => onEvent({ type: 'log', message: m }),
  })

  const { toUpload } = plan
  // 断点记录：进程启动时读一次，上传过程中每次分片进度都会增量落盘
  const resumeAll = await readResume()
  const resumeMap = { ...resumeAll }
  let resumeDirty = false
  let resumeFlushAt = 0
  const flushResume = async (force = false) => {
    const now = Date.now()
    if (!resumeDirty || (!force && now - resumeFlushAt < 400)) return
    resumeDirty = false
    resumeFlushAt = now
    await writeResume(resumeMap)
  }

  let doneCount = 0
  let nextIndex = 0
  let lastReport = 0

  async function worker() {
    for (;;) {
      const i = nextIndex
      nextIndex += 1
      if (i >= toUpload.length) return
      if (signal?.aborted || (await checkControl())) throw new Error('备份已取消')
      // 暂停：在取文件之前等待，恢复后从当前文件继续
      if (await waitWhilePaused()) throw new Error('备份已取消')
      const f = toUpload[i]
      onEvent({ type: 'file-start', index: i + 1, total: toUpload.length, rel: f.rel, size: f.size })
      try {
        const hashed = await hashFile(f.abs, BLOCK_SIZE)
        // 只复用「本地文件没变过」的断点：内容或大小变了，旧 uploadid 就作废
        const old = resumeMap[f.remotePath]
        const reusable =
          old && old.uploadid && old.size === f.size && Math.abs(Number(old.mtimeMs) - f.mtimeMs) < 1 ? old : null
        let attempt = 0
        for (;;) {
          try {
            const r = await uploadFile(accessToken, f.abs, f.remotePath, hashed, {
              signal,
              resume: reusable,
              // 每片开始前先看指令：停止立即中断，暂停则等到「继续」。
              // 这样暂停不会留下半片数据，恢复后从下一片接着传。
              beforeSlice: async () => {
                if (await checkControl()) throw Object.assign(new Error('备份已取消'), { code: 'ABORTED' })
                if (await waitWhilePaused()) throw Object.assign(new Error('备份已取消'), { code: 'ABORTED' })
              },
              // 分片级进度：大文件要传几分钟，光靠 file-done 会让进度条长时间不动
              onProgress: (p) => {
                // 记住 uploadid 和已传分片；下一次可从这里接着传。
                // 只累加本次刚传完的那一片，不用每次把整张清单写一遍。
                const prev = resumeMap[f.remotePath]
                const done = Array.isArray(prev?.done) ? prev.done.slice() : []
                if (Number.isInteger(p.lastBlock) && !done.includes(p.lastBlock)) done.push(p.lastBlock)
                resumeMap[f.remotePath] = {
                  uploadid: p.uploadid || reusable?.uploadid,
                  size: f.size,
                  mtimeMs: f.mtimeMs,
                  done,
                }
                resumeDirty = true
                void flushResume()
                onEvent({
                  type: 'file-progress',
                  rel: f.rel,
                  size: f.size,
                  uploadedBytes: p.uploadedBytes,
                  totalBytes: p.totalBytes,
                })
              },
            })
            // 文件完整落盘，断点记录就没用了
            delete resumeMap[f.remotePath]
            resumeDirty = true
            void flushResume(true)
            break
          } catch (err) {
            if (err?.code === 'ABORTED') throw err
            // 每个文件传完后也检查一次控制指令，让暂停/停止尽快生效
            if (await checkControl()) throw new Error('备份已取消')
            const transient =
              /fetch failed|terminated|ECONNRESET|ECONNREFUSED|ETIMEDOUT|Connect Timeout|socket hang up/i.test(
                String(err?.message || err),
              ) ||
              err?.errno === -11015 ||
              err?.code === -11015 ||
              err?.errno === 1
            attempt += 1
            if (!transient || attempt >= 3) throw err
            onEvent({ type: 'log', message: `重试 ${attempt}/3：${f.rel}（${err.message}）` })
            await new Promise((r) => setTimeout(r, 1500 * attempt))
          }
        }
        invalidateListingCache(remoteRoot)
        result.uploaded += 1
        result.uploadedBytes += f.size
        doneCount += 1
        // 记下这次上传的本地状态，下次据此判断"内容是否动过"
        plan.state[f.remotePath] = { size: f.size, mtimeMs: f.mtimeMs }
        pendingState += 1
        flushStateThrottled()
        // size 必须带上：网页端靠它累加字节数来算速度和剩余时间
        onEvent({ type: 'file-done', index: i + 1, total: toUpload.length, rel: f.rel, size: f.size, done: doneCount })
        // 每 50 个报一次进度，避免长时间无输出
        if (doneCount - lastReport >= 50) {
          lastReport = doneCount
          onEvent({
            type: 'phase',
            phase: 'progress',
            message: `已传 ${doneCount}/${toUpload.length} 个（${result.uploadedBytes} 字节）`,
          })
        }
      } catch (err) {
        const msg = err?.message || String(err)
        if (err?.code === 'ABORTED' || msg === '备份已取消') throw err
        const vanished =
          /ENOENT|EBUSY|EPERM|EACCES/i.test(String(err?.code || '')) ||
          /ENOENT|另一[个個]程序正在使用|being used by another process/i.test(msg)
        if (vanished) {
          result.vanished.push({ rel: f.rel, size: f.size, error: msg })
          doneCount += 1
          onEvent({ type: 'file-vanished', index: i + 1, rel: f.rel, error: msg })
          continue
        }
        result.failed.push({ rel: f.rel, size: f.size, error: msg })
        onEvent({ type: 'file-fail', index: i + 1, rel: f.rel, error: msg })
      }
    }
  }

  // 边传边落基线：进程被强杀（如重启 DSH）时 catch 分支来不及执行，
  // 没有基线下一轮就只能按远端时间粗判，会多传一批。这里每 5 秒或每 100 个落一次。
  let stateWrites = Promise.resolve()
  let lastStateWrite = Date.now()
  let pendingState = 0
  const flushStateThrottled = (force = false) => {
    if (!force && pendingState < 100 && Date.now() - lastStateWrite < 5000) return
    pendingState = 0
    lastStateWrite = Date.now()
    const snapshot = { ...plan.allState, [remoteRoot]: { ...plan.state } }
    stateWrites = stateWrites.then(() => writeState(snapshot)).catch(() => {})
  }

  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, toUpload.length)) }, () => worker())
  try {
    await Promise.all(workers)
  } catch (err) {
    // 一个 worker 因停止/取消退出时，其余 worker 也不能继续跑：
    // 等它们各自在下一个分片边界发现停止指令，再一起收尾。
    await Promise.allSettled(workers)
    // 断点与已传基线必须落盘，否则刚才传完的文件下次会被重传
    flushStateThrottled(true)
    await stateWrites
    await writeState({ ...plan.allState, [remoteRoot]: plan.state }).catch(() => {})
    await flushResume(true).catch(() => {})
    throw err
  }

  invalidateListingCache(remoteRoot)
  // 基线落盘：上传成功过才写，失败的不记录，下轮还会重试
  flushStateThrottled(true)
  await stateWrites
  await writeState({ ...plan.allState, [remoteRoot]: plan.state })
  await flushResume(true)

  onEvent({
    type: 'phase',
    phase: 'done',
    message: `完成：上传 ${result.uploaded} 个，失败 ${result.failed.length} 个，变动跳过 ${result.vanished.length} 个`,
  })
  return result
}
