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
 * 目录不存在时返回空 Map。
 *
 * 血泪教训（2026-11-28 实测）：
 * 1. `xpan/file?method=list&recursion=1` **不递归**，只给直接子项。
 * 2. `xpan/multimedia?method=listall&recursion=1` 虽然递归，但**会漏报文件**
 *    （同一目录 file?list 给 14 条、listall 只给 429 条但缺文件；space 实测 listall 只报
 *     3706 个文件，逐目录实走是 4626 个，漏 900+），用它做增量比对会疯狂重传。
 * 3. 所以只能老老实实 BFS 逐目录 `file?method=list&recursion=0` 翻页。
 *    实测这个接口准确：space 得到 4626 文件 / 19.67GB，与本地完全一致。
 */
export async function listRemoteRecursive(accessToken, dir, { concurrency = 6, onProgress } = {}) {
  const out = new Map()
  const limit = 1000

  async function listOnePage(d, start) {
    const url = `${XPAN}/file?` +
      qs({ method: 'list', access_token: accessToken, dir: d, recursion: 0, limit, start })
    for (let attempt = 0; ; attempt += 1) {
      try {
        const res = await bfetch(url)
        const data = await readJson(res)
        if (data.errno === -9 || data.errno === 31066) return { missing: true, list: [] }
        if (data.errno === 31034) {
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
        if (attempt >= 6) throw err
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
      }
    }
  }

  async function listDir(d) {
    const items = []
    let start = 0
    for (;;) {
      const { missing, list } = await listOnePage(d, start)
      if (missing) return []
      items.push(...list)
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
      if (typeof onProgress === 'function') onProgress({ dirs: out.size })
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

async function uploadSlice(accessToken, remotePath, uploadid, partseq, buf, { timeoutMs = 180_000 } = {}) {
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
  try {
    const res = await bfetch(url, { method: 'POST', body: form, signal: ctrl.signal })
    const data = await readJson(res)
    if (data.error_code && Number(data.error_code) !== 0) {
      throw new BaiduError(`分片上传失败（error_code=${data.error_code}）：第 ${partseq} 片`, { code: data.error_code, body: data })
    }
    if (data.md5 && typeof data.md5 === 'string') return data.md5
    return null
  } finally {
    clearTimeout(timer)
  }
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
export async function uploadFile(accessToken, localPath, remotePath, hashed, { onProgress, signal, sliceTimeoutMs } = {}) {
  const { size, blockList } = hashed
  const blocks = Math.max(1, Math.ceil(size / BLOCK_SIZE))
  if (blocks > 1024) {
    throw new BaiduError(`文件超过 4GB 上限，当前分片方案无法上传：${localPath}（${size} 字节）`, { code: 'FILE_TOO_LARGE' })
  }

  const { uploadid, pendingBlocks } = await precreate(accessToken, remotePath, size, blockList)

  const fh = await open(localPath, 'r')
  let uploadedBlocks = 0
  let uploadedBytes = 0
  try {
    const buf = Buffer.allocUnsafe(BLOCK_SIZE)
    for (let i = 0; i < blocks; i += 1) {
      if (signal?.aborted) throw new BaiduError('上传已取消', { code: 'ABORTED' })
      const want = Math.min(BLOCK_SIZE, size - i * BLOCK_SIZE)
      const { bytesRead } = await fh.read(buf, 0, want, i * BLOCK_SIZE)
      if (bytesRead <= 0) break
      if (pendingBlocks.has(i)) {
        await uploadSlice(accessToken, remotePath, uploadid, i, Buffer.from(buf.subarray(0, bytesRead)), {
          timeoutMs: sliceTimeoutMs,
        })
      }
      uploadedBlocks += 1
      uploadedBytes += bytesRead
      onProgress?.({ blocks: blocks, uploadedBlocks, uploadedBytes, totalBytes: size })
    }
  } finally {
    await fh.close()
  }

  await createFile(accessToken, remotePath, size, uploadid, blockList)
  return { size, md5: hashed.md5, blocks }
}
