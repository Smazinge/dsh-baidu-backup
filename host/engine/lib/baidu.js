// 百度网盘开放接口客户端（设备码授权 + xpan 分片上传）
// 全部基于全局 fetch，无第三方依赖。

import { createHash } from 'node:crypto'
import { open, stat } from 'node:fs/promises'

// 应用凭证由使用者自己提供（设置页填写 / 环境变量 / 本地 app.json），
// 不内置任何人的 AppKey。见 lib/appCreds.js。
import { AppCredsError } from './appCreds.js'

/** 所有需要应用身份（client_id / client_secret）的调用都先过这里。 */
function needCreds(creds) {
  if (!creds || !creds.clientId || !creds.clientSecret) {
    throw new AppCredsError(
      '还没配置百度开放平台的应用凭证。请先在「设置 → 百度网盘备份 → 应用凭证」里填写你自己的 AppKey 与 SecretKey。',
    )
  }
  return creds
}

const OAUTH = 'https://openapi.baidu.com/oauth/2.0'
const XPAN = 'https://pan.baidu.com/rest/2.0/xpan'
const SUPERFILE2 = 'https://d.pcs.baidu.com/rest/2.0/pcs/superfile2'
const QUOTA = 'https://pan.baidu.com/api/quota'

export const BLOCK_SIZE = 4 * 1024 * 1024 // xpan 固定 4MB 分片，单片上限 1024 片 → 单文件上限 4GB

// 百度 xpan 接口要求带浏览器 UA，否则部分接口返回 errno=2（参数错误）
const UA = 'pan.baidu.com'
const baseHeaders = { 'User-Agent': UA }

export class BaiduError extends Error {
  constructor(message, { errno, code, body } = {}) {
    super(message)
    this.name = 'BaiduError'
    this.errno = errno
    this.code = code
    this.body = body
  }
}

function qs(params) {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) sp.append(k, String(v))
  }
  return sp.toString()
}

async function readJson(res) {
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new BaiduError(`百度接口返回了非 JSON 内容（HTTP ${res.status}）`, { body: text.slice(0, 500) })
  }
}

/** 统一带上 UA 的 fetch（百度接口对 UA 敏感）。 */
function bfetch(url, init = {}) {
  const headers = { ...baseHeaders, ...(init.headers || {}) }
  return fetch(url, { ...init, headers })
}

// ---------- 授权 ----------

/** 申请设备码。用户在任意设备打开 verification_url 输入 user_code 即可授权。 */
export async function requestDeviceCode(creds) {
  const app = needCreds(creds)
  const url = `${OAUTH}/device/code?` + qs({
    client_id: app.clientId,
    response_type: 'device_code',
    scope: 'basic,netdisk',
  })
  const res = await bfetch(url)
  const data = await readJson(res)
  if (!data.device_code) {
    throw new BaiduError(`申请设备码失败：${data.error_description || data.error || JSON.stringify(data)}`, { body: data })
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUrl: data.verification_url,
    qrcodeUrl: data.qrcode_url,
    expiresIn: data.expires_in,
    interval: data.interval || 5,
  }
}

/**
 * 用设备码换 token。未授权时百度返回 error=authorization_pending，返回 { pending: true }。
 * 授权成功后返回完整 token 对象。
 */
export async function pollDeviceToken(deviceCode, creds) {
  const app = needCreds(creds)
  const url = `${OAUTH}/token?` + qs({
    grant_type: 'device_token',
    code: deviceCode,
    client_id: app.clientId,
    client_secret: app.clientSecret,
  })
  const res = await bfetch(url)
  const data = await readJson(res)
  if (data.access_token) {
    return {
      pending: false,
      token: {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: Date.now() + (data.expires_in || 2592000) * 1000 - 60_000,
        scope: data.scope,
      },
    }
  }
  const err = data.error || ''
  if (err === 'authorization_pending') {
    return { pending: true, reason: 'authorization_pending' }
  }
  if (err === 'expired_token') {
    throw new BaiduError('设备码已过期，请重新发起授权', { code: 'expired_token', body: data })
  }
  if (err === 'authorization_declined') {
    throw new BaiduError('授权已被拒绝', { code: 'authorization_declined', body: data })
  }
  throw new BaiduError(`换 token 失败：${data.error_description || err || JSON.stringify(data)}`, { body: data })
}

/** 用 refresh_token 换新的 access_token。 */
export async function refreshToken(refresh, creds) {
  const app = needCreds(creds)
  const url = `${OAUTH}/token?` + qs({
    grant_type: 'refresh_token',
    refresh_token: refresh,
    client_id: app.clientId,
    client_secret: app.clientSecret,
  })
  const res = await bfetch(url)
  const data = await readJson(res)
  if (!data.access_token) {
    throw new BaiduError(`刷新 token 失败：${data.error_description || data.error || JSON.stringify(data)}`, { body: data })
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refresh,
    expiresAt: Date.now() + (data.expires_in || 2592000) * 1000 - 60_000,
    scope: data.scope,
  }
}

// ---------- 账号与配额 ----------

export async function quota(accessToken) {
  const res = await bfetch(`${QUOTA}?` + qs({ access_token: accessToken, checkfree: 1, checkexpire: 1 }))
  const data = await readJson(res)
  if (data.errno && data.errno !== 0) {
    throw new BaiduError(`查询容量失败（errno=${data.errno}）`, { errno: data.errno, body: data })
  }
  const total = Number(data.total || 0)
  const used = Number(data.used || 0)
  // 百度 API 的 free 是「免费容量」，不是剩余可用容量。
  // 剩余应由总容量减去已用计算，避免把免费额度误显示成可用空间。
  return {
    total,
    used,
    free: Number(data.free || 0),
    available: Math.max(0, total - used),
    expire: Boolean(data.expire),
  }
}

export async function userInfo(accessToken) {
  const res = await bfetch(`${XPAN}/nas?` + qs({ method: 'uinfo', access_token: accessToken }))
  const data = await readJson(res)
  if (data.errno && data.errno !== 0) {
    throw new BaiduError(`查询账号失败（errno=${data.errno}）`, { errno: data.errno, body: data })
  }
  return { name: data.baidu_name || data.netdisk_name, uk: data.uk, vip: data.vip_type }
}

// ---------- 目录列举 ----------

/**
 * 递归列出远端目录下所有条目，返回 Map(远端路径 -> {size, md5, isdir, mtime})。
 *
 * 关键：目录不存在时返回空 Map，但**必须**通过 meta.rootMissing 区分出「确认不存在」
 * 和「查询失败/空目录」——三者对调用方的含义完全不同：
 *   - 确认不存在（errno=-9/31066）⇒ 用户删了/改名了，可以安全当首次备份；
 *   - 空目录 ⇒ 目录还在但没有内容；
 *   - 抛错 ⇒ 网络/频控，绝不能当成"远端是空的"去重传。
 * 不区分就会出现「云端整棵树被删，却提示网络故障」这种看不懂的报错。
 * 传 meta 对象进来即可在返回后读到 rootMissing。
 *
 * 血泪教训（2026-11-28 实测）：
 * 1. `xpan/file?method=list&recursion=1` **不递归**，只给直接子项。
 * 2. `xpan/multimedia?method=listall&recursion=1` 虽然递归，但**会漏报文件**
 *    （同一目录 file?list 给 14 条、listall 只给 429 条但缺文件；space 实测 listall 只报
 *     3706 个文件，逐目录实走是 4626 个，漏 900+），用它做增量比对会疯狂重传。
 * 3. 所以只能老老实实 BFS 逐目录 `file?method=list&recursion=0` 翻页。
 *    实测这个接口准确：space 得到 4626 文件 / 19.67GB，与本地完全一致。
 */
export async function listRemoteRecursive(accessToken, dir, { concurrency = 6, onProgress, meta } = {}) {
  const out = new Map()
  const limit = 1000
  let listedDirs = 0
  let listedFiles = 0
  let pages = 0
  let retries = 0
  const emitProgress = (extra = {}) => {
    if (typeof onProgress === 'function') onProgress({ dirs: listedDirs, files: listedFiles, pages, retries, ...extra })
  }
  // 记录"根目录是否确认不存在"，供调用方区分「被删了」和「查不到」
  const info = meta && typeof meta === 'object' ? meta : {}
  info.rootMissing = false
  // 规范化根路径（去尾斜杠），否则带尾斜杠时与 BFS 队列里的路径比对不上
  const rootKey = String(dir).replace(/\/+$/, '') || '/'

  async function listOnePage(d, start) {
    const url = `${XPAN}/file?` +
      qs({ method: 'list', access_token: accessToken, dir: d, recursion: 0, limit, start })
    for (let attempt = 0; ; attempt += 1) {
      try {
        const res = await bfetch(url)
        const data = await readJson(res)
        if (data.errno === -9 || data.errno === 31066) return { missing: true, list: [] }
        if (data.errno === 31034) {
          retries += 1
          emitProgress({ retryReason: `百度限流 ${d}` })
          // 频率限制：退避重试
          if (attempt >= 8) throw new BaiduError(`列举触发频率限制（errno=31034）：${d}`, { errno: 31034, body: data })
          await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)))
          continue
        }
        if (data.errno && data.errno !== 0) {
          throw new BaiduError(`列举远端目录失败（errno=${data.errno}）：${d}`, { errno: data.errno, body: data })
        }
        return { missing: false, list: data.list || [] }
      } catch (err) {
        if (err instanceof BaiduError) throw err
        // fetch failed / terminated 等网络抖动同样退避
        retries += 1
        emitProgress({ retryReason: err?.message || String(err) })
        if (attempt >= 6) throw err
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
      }
    }
  }

  async function listDir(d) {
    listedDirs += 1
    emitProgress()
    const items = []
    let start = 0
    for (;;) {
      const { missing, list } = await listOnePage(d, start)
      if (missing) {
        // 根目录确认不存在 ⇒ 标记出来，别让调用方误判成"空目录"或"网络故障"
        if (String(d).replace(/\/+$/, '') === rootKey) info.rootMissing = true
        return []
      }
      items.push(...list)
      listedFiles += list.filter((item) => item.isdir !== 1).length
      pages += 1
      emitProgress()
      if (list.length < limit) break
      start += limit
    }
    return items
  }

  let queue = [dir]
  while (queue.length > 0) {
    const batch = queue
    queue = []
    // 每批并发抓取，控制请求速率避免撞频控
    for (let i = 0; i < batch.length; i += concurrency) {
      const slice = batch.slice(i, i + concurrency)
      const results = await Promise.all(slice.map((d) => listDir(d)))
      results.forEach((items, k) => {
        for (const item of items) {
          const p = item.path.replace(/\/+$/, '')
          const isdir = item.isdir === 1
          out.set(p, {
            size: Number(item.size || 0),
            md5: item.md5,
            isdir,
            mtime: Number(item.server_mtime || 0),
          })
          if (isdir) queue.push(p)
        }
      })
      emitProgress({ entries: out.size })
    }
  }
  return out
}

/** 创建远端目录（已存在返回 false）。 */
export async function makeDir(accessToken, dir) {
  // 注意：建目录走的是 /xpan/file?method=create，不是 /xpan/create（后者 403 页面不存在）
  const res = await bfetch(`${XPAN}/file?` + qs({ method: 'create', access_token: accessToken }), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: qs({ path: dir, isdir: 1, rtype: 0 }),
  })
  const data = await readJson(res)
  if (data.errno === 0 || data.errno === -8) return data.errno === 0 // -8 = 已存在
  throw new BaiduError(`创建远端目录失败（errno=${data.errno}）：${dir}`, { errno: data.errno, body: data })
}

// ---------- 分片上传 ----------

/** 逐块计算 MD5（4MB/块）。返回 base64 形式的块 MD5 数组与文件 MD5。 */
export async function hashFile(filePath, blockSize = BLOCK_SIZE) {
  const st = await stat(filePath)
  const fh = await open(filePath, 'r')
  try {
    const blockList = []
    const whole = createHash('md5')
    const buf = Buffer.allocUnsafe(blockSize)
    let pos = 0
    while (pos < st.size) {
      const want = Math.min(blockSize, st.size - pos)
      const { bytesRead } = await fh.read(buf, 0, want, pos)
      if (bytesRead <= 0) break
      const chunk = buf.subarray(0, bytesRead)
      whole.update(chunk)
      blockList.push(createHash('md5').update(chunk).digest('hex'))
      pos += bytesRead
    }
    // 空文件也必须给小写 hex MD5（base64 会让 precreate 报 errno=2）
    if (st.size === 0) blockList.push(createHash('md5').update(Buffer.alloc(0)).digest('hex'))
    return { size: st.size, mtimeMs: st.mtimeMs, blockList, md5: whole.digest('hex') }
  } finally {
    await fh.close()
  }
}

async function precreate(accessToken, remotePath, size, blockList) {
  const res = await bfetch(`${XPAN}/file?` + qs({ method: 'precreate', access_token: accessToken }), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: qs({
      path: remotePath,
      size,
      isdir: 0,
      autoinit: 1,
      rtype: 3,
      block_list: JSON.stringify(blockList),
    }),
  })
  const data = await readJson(res)
  if (data.errno && data.errno !== 0) {
    throw new BaiduError(`预上传失败（errno=${data.errno}）：${remotePath}`, { errno: data.errno, body: data })
  }
  // autoinit=1 时返回的 block_list 是「需要上传的分片下标数组」，不是已存在的 md5。
  const pending = new Set((data.block_list || []).map((n) => Number(n)))
  return { uploadid: data.uploadid, pendingBlocks: pending }
}

function uploadSlice(accessToken, remotePath, uploadid, partseq, buf, { timeoutMs = 180_000, signal } = {}) {
  const url = SUPERFILE2 + '?' + qs({
    method: 'upload',
    access_token: accessToken,
    type: 'tmpfile',
    path: remotePath,
    uploadid,
    partseq,
  })
  const form = new FormData()
  form.append('file', new Blob([buf]), 'slice')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  // 外部「停止传输」也要能中断正在传的分片，否则要等单片传完（最长 3 分钟）
  const onAbort = () => ctrl.abort()
  if (signal) {
    if (signal.aborted) ctrl.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  return bfetch(url, { method: 'POST', body: form, signal: ctrl.signal })
    .then(readJson)
    .then((data) => {
      if (data.error_code && Number(data.error_code) !== 0) {
        throw new BaiduError(`分片上传失败（error_code=${data.error_code}）：第 ${partseq} 片`, { code: data.error_code, body: data })
      }
      return data.md5 && typeof data.md5 === 'string' ? data.md5 : null
    })
    .finally(() => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    })
}

async function createFile(accessToken, remotePath, size, uploadid, blockList) {
  const res = await bfetch(`${XPAN}/file?` + qs({ method: 'create', access_token: accessToken }), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: qs({
      path: remotePath,
      size,
      isdir: 0,
      rtype: 3,
      uploadid,
      block_list: JSON.stringify(blockList),
    }),
  })
  const data = await readJson(res)
  if (data.errno && data.errno !== 0) {
    throw new BaiduError(`创建文件失败（errno=${data.errno}）：${remotePath}`, { errno: data.errno, body: data })
  }
  return data
}

export async function deleteRemote(accessToken, paths) {
  const res = await bfetch(`${XPAN}/file?` + qs({ method: 'filemanager', opera: 'delete', access_token: accessToken }), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `async=0&filelist=${encodeURIComponent(JSON.stringify(paths))}`,
  })
  return readJson(res)
}

/**
 * 上传单个文件（xpan 标准流程：precreate → 逐块 upload → create）。
 * onProgress 每传完一块回调一次。
 */
export async function uploadFile(
  accessToken,
  localPath,
  remotePath,
  hashed,
  { onProgress, signal, sliceTimeoutMs, resume, beforeSlice } = {},
) {
  const { size, blockList } = hashed
  const blocks = Math.max(1, Math.ceil(size / BLOCK_SIZE))
  if (blocks > 1024) {
    throw new BaiduError(`文件超过 4GB 上限，当前分片方案无法上传：${localPath}（${size} 字节）`, { code: 'FILE_TOO_LARGE' })
  }

  // 断点续传：有可复用的 uploadid 时直接接着传，不再走 precreate 拿新的会话。
  // 百度对同一 uploadid 允许重复上传同一分片（幂等覆盖），所以「记成已完成」
  // 但实际没传成功的极端情况最多重传一片，不会坏文件。
  let uploadid = resume?.uploadid || null
  let pendingBlocks = null
  // 上次已确认传完的分片：即便拿到新的 pendingBlocks 也要跳过，避免白传
  const doneSet = new Set((resume?.done || []).map((n) => Number(n)))

  if (uploadid) {
    // 复用旧会话时用「本地算出的全部分片」作为待传集合，再剔除已完成分片
    pendingBlocks = new Set()
    for (let i = 0; i < blocks; i += 1) if (!doneSet.has(i)) pendingBlocks.add(i)
  } else {
    const pre = await precreate(accessToken, remotePath, size, blockList)
    uploadid = pre.uploadid
    pendingBlocks = pre.pendingBlocks
    // 新会话时服务器说了算：它说已有的分片本来就不用传
    for (let i = 0; i < blocks; i += 1) if (!pendingBlocks.has(i)) doneSet.add(i)
  }

  const fh = await open(localPath, 'r')
  let uploadedBlocks = 0
  // 初始进度必须把「之前已经传过的分片」算进去，否则暂停续传后进度条会回退到 0
  let uploadedBytes = Math.min(size, doneSet.size * BLOCK_SIZE)
  try {
    const buf = Buffer.allocUnsafe(BLOCK_SIZE)
    for (let i = 0; i < blocks; i += 1) {
      if (signal?.aborted) throw new BaiduError('上传已取消', { code: 'ABORTED' })
      const want = Math.min(BLOCK_SIZE, size - i * BLOCK_SIZE)
      const { bytesRead } = await fh.read(buf, 0, want, i * BLOCK_SIZE)
      if (bytesRead <= 0) break
      if (!doneSet.has(i)) {
        // 分片之间是暂停的安全点：这里 await 不会打断正在写的数据
        if (beforeSlice) await beforeSlice()
        if (signal?.aborted) throw new BaiduError('上传已取消', { code: 'ABORTED' })
        await uploadSlice(accessToken, remotePath, uploadid, i, Buffer.from(buf.subarray(0, bytesRead)), {
          timeoutMs: sliceTimeoutMs,
          signal,
        })
        doneSet.add(i)
        // 每传完一片立刻回报，调用方据此把进度持久化，进程被强杀也能续上
        onProgress?.({ blocks, uploadedBlocks: doneSet.size, uploadedBytes: Math.min(size, doneSet.size * BLOCK_SIZE), totalBytes: size, uploadid, lastBlock: i })
      }
      uploadedBlocks += 1
      uploadedBytes = Math.min(size, doneSet.size * BLOCK_SIZE)
    }
  } finally {
    await fh.close()
  }

  await createFile(accessToken, remotePath, size, uploadid, blockList)
  return { size, md5: hashed.md5, blocks, uploadid }
}
