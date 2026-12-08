// 备份引擎：扫描本地 → 与远端比对 → 增量上传。
import { realpath, readdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, sep, posix } from 'node:path'

import { getBackend } from './backends.js'

/** 默认排除规则：命中即整个子树跳过。 */
const BLOCK_SIZE = 4 * 1024 * 1024

export const DEFAULT_EXCLUDES = [
  'node_modules',
  'quarkclouddrive',
  '.quarkclouddrive',
  '.dsh-baidu-backup',
  '.git',
  'dsh-runtimes',
  '*.lock',
  '*.tmp',
  '~$*',
  '.DS_Store',
  'Thumbs.db',
]

function toPosix(p) {
  return p.split(sep).join('/')
}

/** 简易 glob：只支持 * 与 ?，够用于文件名匹配。 */
function matchGlob(name, pattern) {
  const re = new RegExp(
    '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$',
    'i',
  )
  return re.test(name)
}

function isExcluded(name, relPath, excludes) {
  for (const rule of excludes) {
    if (matchGlob(name, rule)) return true
    if (relPath === rule || relPath.startsWith(rule + '/')) return true
    if (relPath.includes('/' + rule + '/')) return true
  }
  return false
}

/** 深度优先扫描目录，产出 { abs, rel, size, mtimeMs }。 */
export async function scanLocal(root, { excludes = [], includeAll = false, maxFileSize = 0, signal, onScan } = {}) {
  const rules = includeAll ? [...excludes] : [...DEFAULT_EXCLUDES, ...excludes]
  const files = []
  const skipped = []
  const rootReal = includeAll ? await realpath(root) : null

  async function walk(dir, ancestors = new Set()) {
    if (signal?.aborted) throw new Error('扫描已取消')
    if (includeAll) {
      let realDir
      try {
        realDir = await realpath(dir)
      } catch (err) {
        skipped.push({ path: toPosix(relative(root, dir)) || '.', reason: err.code || err.message })
        return
      }
      const dirRel = relative(rootReal, realDir)
      if (dirRel === '..' || dirRel.startsWith('..' + sep) || isAbsolute(dirRel)) {
        skipped.push({ path: toPosix(relative(root, dir)) || '.', reason: 'symlink-outside-root' })
        return
      }
      if (ancestors.has(realDir)) {
        skipped.push({ path: toPosix(relative(root, dir)) || '.', reason: 'symlink-cycle' })
        return
      }
      ancestors = new Set(ancestors).add(realDir)
    }
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (err) {
      if (dir === root) throw new Error(`无法读取备份目录：${root}（${err.code || err.message}）`)
      skipped.push({ path: toPosix(relative(root, dir)) || '.', reason: err.code || err.message })
      return
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name)
      const rel = toPosix(relative(root, abs))
      if (isExcluded(entry.name, rel, rules)) {
        skipped.push({ path: rel, reason: 'excluded' })
        continue
      }
      if (entry.isSymbolicLink()) {
        if (!includeAll) {
          skipped.push({ path: rel, reason: 'symlink' })
          continue
        }
        let linkStat
        try {
          const linkReal = await realpath(abs)
          const linkRel = relative(rootReal, linkReal)
          if (linkRel === '..' || linkRel.startsWith('..' + sep) || isAbsolute(linkRel)) {
            skipped.push({ path: rel, reason: 'symlink-outside-root' })
            continue
          }
          linkStat = await stat(abs)
        } catch (err) {
          skipped.push({ path: rel, reason: err.code || err.message })
          continue
        }
        if (linkStat.isDirectory()) {
          await walk(abs, ancestors)
          continue
        }
        if (!linkStat.isFile()) continue
      } else if (entry.isDirectory()) {
        await walk(abs, ancestors)
        continue
      } else if (!entry.isFile()) {
        continue
      }
      let st
      try {
        st = await stat(abs)
      } catch (err) {
        skipped.push({ path: rel, reason: err.code || err.message })
        continue
      }
      if (maxFileSize > 0 && st.size > maxFileSize) {
        skipped.push({ path: rel, reason: `larger than ${maxFileSize} bytes` })
        continue
      }
      files.push({ abs, rel, size: st.size, mtimeMs: st.mtimeMs })
      onScan?.({ files: files.length, current: rel })
    }
  }

  await walk(root)
  files.sort((a, b) => a.rel.localeCompare(b.rel))
  return { files, skipped }
}

/**
 * 百度网盘不接受 emoji（U+10000 以上的补充平面字符）作为文件名的一部分，
 * 会返回 errno=-7 并在响应里给出 illegal_chars。实测 🔥🏆💫🥇📣🔍🎬🎯🚀🌈👉🦄💥📱👥🎊 全部非法，
 * 而 BMP 内的 ✨(U+2728)、✅(U+2705)、★、●、①、℃、｜、・ 都合法 —— 正好对应「非 BMP 即非法」。
 * 这里统一把这类字符替换成下划线，保证同一文件每次映射出的远端路径稳定，
 * 增量比对（按 path+size）才不会每次都重传。
 */
export function sanitizeSegment(name) {
  const cleaned = name.replace(/[\u{10000}-\u{10FFFF}]/gu, '_')
  if (!cleaned.replace(/[_\.\s]/g, '')) {
    const h = createHash('md5').update(name).digest('hex').slice(0, 8)
    return `_emoji_${h}`
  }
  return cleaned
}

/** Resolve provider-specific filename constraints. */
export function remotePathFor(remoteRoot, rel, { backend = 'baidu' } = {}) {
  const clean = backend === 'baidu' ? sanitizeSegment : (s) => s
  const segs = rel.split(/[\\/]+/).filter(Boolean).map(clean)
  return posix.join(remoteRoot, ...segs)
}

/**
 * 计算差集：哪些要传（新增/大小不同）、哪些跳过（远端已同大小）、哪些是对端多出来的。
 * 这里只按大小比对，不下载远端算 MD5——20GB 规模下这是唯一现实做法。
 */
export function diffPlan(files, remoteMap, remoteRoot, { backend = 'baidu' } = {}) {
  const toUpload = []
  const unchanged = []
  for (const f of files) {
    const rp = remotePathFor(remoteRoot, f.rel, { backend })
    const r = remoteMap.get(rp)
    if (r && !r.isdir && r.size === f.size) {
      unchanged.push({ ...f, remotePath: rp })
    } else {
      toUpload.push({ ...f, remotePath: rp, remoteSize: r?.size })
    }
  }
  const localSet = new Set(files.map((f) => remotePathFor(remoteRoot, f.rel, { backend })))
  const extraRemote = []
  for (const [p, meta] of remoteMap) {
    if (!meta.isdir && !localSet.has(p)) extraRemote.push(p)
  }
  return { toUpload, unchanged, extraRemote }
}

/** 确保远端各级目录存在。 */
export async function ensureRemoteDirs(accessToken, dirs, { log, backend = 'baidu', deviceId } = {}) {
  const api = getBackend(backend)
  const uniq = [...new Set(dirs)].sort()
  let created = 0
  for (const d of uniq) {
    if (!d || d === '/') continue
    try {
      const isNew = await api.makeDir(accessToken, d, { deviceId })
      if (isNew) {
        created += 1
        log?.(`创建目录 ${d}`)
      }
    } catch (err) {
      // 目录已存在等非致命错误继续
      log?.(`目录 ${d} 跳过：${err.message}`)
    }
  }
  return created
}

/**
 * 执行一次备份。
 * @param {object} opts
 * @param {string} opts.accessToken
 * @param {string} opts.localRoot      本地根目录
 * @param {string} opts.remoteRoot     远端根目录（如 /DSH备份/space）
 * @param {string[]} [opts.excludes]
 * @param {number} [opts.maxFileSize]
 * @param {boolean} [opts.dryRun]
 * @param {number} [opts.concurrency]  并行上传的文件数（默认 4）
 * @param {AbortSignal} [opts.signal]
 * @param {(e:object)=>void} [opts.onEvent]
 */
export async function runBackup(opts) {
  const {
    accessToken,
    backend = 'baidu',
    deviceId,
    localRoot,
    remoteRoot,
    excludes = [],
    maxFileSize = 0,
    dryRun = false,
    concurrency = 4,
    signal,
    onEvent = () => {},
  } = opts

  const api = getBackend(backend)
  onEvent({ type: 'phase', phase: 'scan', message: `扫描 ${localRoot}` })
  const { files, skipped } = await scanLocal(localRoot, {
    excludes,
    maxFileSize,
    signal,
    onScan: (p) => {
      if (p.files % 200 === 0) onEvent({ type: 'scan', ...p })
    },
  })
  const totalBytes = files.reduce((s, f) => s + f.size, 0)
  onEvent({ type: 'phase', phase: 'scan-done', message: `本地 ${files.length} 个文件，${totalBytes} 字节` })

  // 预演也必须列举远端，否则无法算出「已同步可跳过」的数量。
  let remoteMap = new Map()
  onEvent({ type: 'phase', phase: 'list', message: `列举远端 ${remoteRoot}` })
  try {
    remoteMap = await api.listRemoteRecursive(accessToken, remoteRoot, { deviceId, signal })
    onEvent({ type: 'phase', phase: 'list-done', message: `远端 ${remoteMap.size} 个条目` })
  } catch (err) {
    if (!dryRun || backend === 'quark' || signal?.aborted) throw err
    onEvent({ type: 'log', message: `列举远端失败（预演按全量估算）：${err?.message || err}` })
  }

  const { toUpload, unchanged, extraRemote } = diffPlan(files, remoteMap, remoteRoot, { backend })
  const uploadBytes = toUpload.reduce((s, f) => s + f.size, 0)
  onEvent({
    type: 'phase',
    phase: 'plan',
    message: `待传 ${toUpload.length} 个（${uploadBytes} 字节），跳过 ${unchanged.length} 个，远端多出 ${extraRemote.length} 个`,
  })

  const result = {
    localRoot,
    remoteRoot,
    scannedFiles: files.length,
    scannedBytes: totalBytes,
    uploaded: 0,
    uploadedBytes: 0,
    skipped: unchanged.length,
    failed: [],
    vanished: [],
    extraRemote: extraRemote.length,
    toUploadFiles: toUpload.length,
    toUploadBytes: uploadBytes,
    dryRun,
  }

  if (dryRun) {
    result.filesToUpload = toUpload.slice(0, 200).map((f) => ({ rel: f.rel, size: f.size }))
    return result
  }

  if (toUpload.length === 0) {
    onEvent({ type: 'phase', phase: 'done', message: '没有需要上传的文件' })
    return result
  }

  if (typeof api.uploadBatch === 'function') {
    // Keep each CLI invocation in one destination folder and bound argv length
    // conservatively for Windows, including quoting and the helper's own args.
    const groups = new Map()
    for (const [i, f] of toUpload.entries()) {
      const dir = posix.dirname(f.remotePath)
      if (!groups.has(dir)) groups.set(dir, [])
      groups.get(dir).push({ f, i })
    }
    let done = 0
    for (const group of groups.values()) {
      for (let start = 0; start < group.length;) {
        if (signal?.aborted) throw new Error('备份已取消')
        let end = start, argCost = 0
        while (end < group.length && end - start < 30) {
          const cost = group[end].f.abs.length * 2 + 4
          if (end > start && argCost + cost > 16_000) break
          argCost += cost
          end++
        }
        const batch = group.slice(start, end)
        start = end
        for (const { f, i } of batch) {
          onEvent({ type: 'file-start', index: i + 1, total: toUpload.length, rel: f.rel, size: f.size,
            label: `同目录批量上传（${batch.length} 个）` })
        }
        let outcomes
        try {
          outcomes = await api.uploadBatch(accessToken, batch.map(({ f }) => f), { deviceId, signal })
          if (!Array.isArray(outcomes) || outcomes.length !== batch.length ||
              outcomes.some(x => !x || (x.error !== null && !(x.error instanceof Error)))) {
            throw new Error('批量上传返回的逐文件结果不完整')
          }
        } catch (error) {
          if (signal?.aborted || error?.code === 'ABORTED') throw error
          outcomes = batch.map(() => ({ error }))
        }
        if (signal?.aborted) throw new Error('备份已取消')
        for (const [j, { f, i }] of batch.entries()) {
          const { error } = outcomes[j]
          const event = { index: i + 1, total: toUpload.length, rel: f.rel, size: f.size }
          if (!error) {
            result.uploaded++
            result.uploadedBytes += f.size
            onEvent({ type: 'file-done', ...event, done: ++done })
          } else {
            const msg = error.message
            if (error.code === 'ABORTED') throw error
            if (error.code === 'ENOENT' || error.code === 'QUARK_LOCAL_CHANGED') {
              result.vanished.push({ rel: f.rel, size: f.size, error: msg })
              onEvent({ type: 'file-vanished', ...event, error: msg, done: ++done })
            } else {
              result.failed.push({ rel: f.rel, size: f.size, error: msg })
              onEvent({ type: 'file-fail', ...event, error: msg, done: ++done })
            }
          }
        }
      }
    }
    onEvent({ type: 'phase', phase: 'done', message: `完成：上传 ${result.uploaded} 个，失败 ${result.failed.length} 个，变动跳过 ${result.vanished.length} 个` })
    return result
  }

  // 百度 precreate/create 会自动创建缺失的父目录（实测），所以不必逐目录建，
  // 只确保远端根目录本身存在即可（否则第一次列举是 -9）。
  await ensureRemoteDirs(accessToken, [remoteRoot], { backend, deviceId, log: (m) => onEvent({ type: 'log', message: m }) })

  // 并发上传（单文件内部的分片仍是串行的；并发的是文件）
  let doneCount = 0
  let nextIndex = 0
  async function worker() {
    for (;;) {
      const i = nextIndex
      nextIndex += 1
      if (i >= toUpload.length) return
      if (signal?.aborted) throw new Error('备份已取消')
      const f = toUpload[i]
      const label = `[${i + 1}/${toUpload.length}] ${f.rel}`
      onEvent({ type: 'file-start', index: i + 1, total: toUpload.length, rel: f.rel, size: f.size, label })
      try {
        const hashed = await api.hashFile(f.abs, BLOCK_SIZE)
        // 网络抖动重试（连接超时 / fetch failed），最多 3 次
        let attempt = 0
        for (;;) {
          try {
            await api.uploadFile(accessToken, f.abs, f.remotePath, hashed, {
              deviceId,
              signal,
              onProgress: (p) => {
                onEvent({
                  type: 'file-progress',
                  index: i + 1,
                  total: toUpload.length,
                  rel: f.rel,
                  percent: Math.round((p.uploadedBytes / Math.max(1, p.totalBytes)) * 100),
                  ...p,
                })
              },
            })
            break
          } catch (e2) {
            const transient =
              /fetch failed|terminated|ECONNRESET|ECONNREFUSED|ETIMEDOUT|Connect Timeout|socket hang up/i.test(
                String(e2?.message || e2),
              ) ||
              // -11015 = 请求过于频繁，属可重试的限流；errno=1 偶发内部错误也重试。
              e2?.errno === -11015 ||
              e2?.code === -11015 ||
              e2?.body?.error_code === -11015 ||
              e2?.errno === 1
            attempt += 1
            if (!transient || attempt >= 3) throw e2
            onEvent({ type: 'log', message: `重试 ${attempt}/3：${f.rel}（${e2.message}）` })
            await new Promise((r) => setTimeout(r, 1500 * attempt))
          }
        }
        result.uploaded += 1
        result.uploadedBytes += f.size
        doneCount += 1
        onEvent({ type: 'file-done', index: i + 1, total: toUpload.length, rel: f.rel, size: f.size, done: doneCount })
      } catch (err) {
        const msg = err?.message || String(err)
        // 扫描完到上传之间文件消失/被占用，不算「备份失败」——这是运行中的
        // 程序在改自己的文件（如 .dsh\electron\resources\default_app.asar）。
        // 计进 vanished 而不是 failed，否则定时器的「上次成功」永远推不动，
        // 每轮都会被闸门放行、反复全量扫一遍。
        const vanished = /ENOENT|EBUSY|EPERM|EACCES/i.test(String(err?.code || '')) ||
          /ENOENT|另一[个個]程序正在使用|being used by another process/i.test(msg)
        if (vanished) {
          result.vanished.push({ rel: f.rel, size: f.size, error: msg })
          doneCount += 1
          onEvent({ type: 'file-vanished', index: i + 1, total: toUpload.length, rel: f.rel, error: msg, done: doneCount })
          if (err?.code === 'ABORTED') throw err
          continue
        }
        result.failed.push({ rel: f.rel, size: f.size, error: msg })
        onEvent({ type: 'file-fail', index: i + 1, total: toUpload.length, rel: f.rel, error: msg })
        if (err?.code === 'ABORTED') throw err
      }
    }
  }
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, toUpload.length)) }, () => worker())
  await Promise.all(workers)

  onEvent({
    type: 'phase',
    phase: 'done',
    message: `完成：上传 ${result.uploaded} 个（${result.uploadedBytes} 字节），失败 ${result.failed.length} 个` +
      (result.vanished.length ? `，${result.vanished.length} 个文件已变动而跳过` : ''),
  })
  return result
}
