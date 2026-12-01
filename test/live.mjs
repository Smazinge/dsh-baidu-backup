// 真实接口联调：设备码授权 → 查容量 → 建目录 → 上传一个小文件 → 回读校验。
// 用法：node test/live.mjs [--code <deviceCode>] [--skip-upload]
import { writeFile, readFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

import {
  requestDeviceCode,
  pollDeviceToken,
  refreshToken,
  quota,
  userInfo,
  listRemoteRecursive,
  makeDir,
  hashFile,
  uploadFile,
  BLOCK_SIZE,
} from '../lib/baidu.js'
import { resolveAppCreds } from '../lib/appCreds.js'

const appCreds = await resolveAppCreds(undefined)
if (!appCreds) {
  console.error('还没配置应用凭证：先在 DSH 设置页「应用凭证」里填 AppKey/SecretKey，或用 BAIDU_API_KEY/BAIDU_API_SECRET 环境变量。')
  process.exit(2)
}

const TOKEN_FILE = join(homedir(), '.dsh-baidu-backup', 'token.json')

async function loadToken() {
  try {
    return JSON.parse(await readFile(TOKEN_FILE, 'utf8'))
  } catch {
    return null
  }
}

async function saveToken(t) {
  await mkdir(join(homedir(), '.dsh-baidu-backup'), { recursive: true })
  await writeFile(TOKEN_FILE, JSON.stringify(t, null, 2), 'utf8')
}

const argv = process.argv.slice(2)
const argOf = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

let token = await loadToken()

// 1) 授权
if (!token?.accessToken) {
  let deviceCode = argOf('--code')
  if (!deviceCode) {
    const dc = await requestDeviceCode(appCreds)
    console.log('【请授权】')
    console.log('  网址：' + dc.verificationUrl)
    console.log('  验证码：' + dc.userCode)
    console.log('  deviceCode：' + dc.deviceCode)
    console.log(`  有效期 ${dc.expiresIn} 秒`)
    console.log('')
    console.log(`授权后运行：node test/live.mjs --code ${dc.deviceCode}`)
    process.exit(0)
  }
  console.log('等待授权…（最多 5 分钟）')
  const deadline = Date.now() + 300_000
  let got = null
  while (Date.now() < deadline) {
    const r = await pollDeviceToken(deviceCode, appCreds)
    if (!r.pending) {
      got = r.token
      break
    }
    await new Promise((r2) => setTimeout(r2, 5000))
    process.stdout.write('.')
  }
  console.log('')
  if (!got) {
    console.error('超时未完成授权')
    process.exit(1)
  }
  token = got
  await saveToken(token)
  console.log('授权成功，token 已保存到 ' + TOKEN_FILE)
}

// 2) token 有效性
async function withRefresh(fn) {
  try {
    return await fn(token.accessToken)
  } catch (err) {
    if (!token.refreshToken) throw err
    console.log('access_token 可能过期，尝试刷新…')
    token = await refreshToken(token.refreshToken, appCreds)
    await saveToken(token)
    return await fn(token.accessToken)
  }
}

const who = await withRefresh(userInfo)
console.log('账号：' + who.name + '  uk=' + who.uk)

const q = await withRefresh(quota)
const GB = 1024 ** 3
console.log(`容量：已用 ${(q.used / GB).toFixed(2)} GB / 总 ${(q.total / GB).toFixed(2)} GB，剩余 ${(q.free / GB).toFixed(2)} GB`)

// 3) 建目录 + 上传
const remoteRoot = '/DSH备份'

async function ensureUp(token) {
  for (const d of ['/DSH备份', '/DSH备份/_selftest']) {
    try {
      const isNew = await makeDir(token, d)
      console.log(`  目录 ${d} ${isNew ? '已创建' : '已存在'}`)
    } catch (e) {
      console.log(`  目录 ${d} → ${e.message}`)
    }
  }
}
await withRefresh(ensureUp)

if (!argv.includes('--skip-upload')) {
  const local = join(homedir(), '.dsh-baidu-backup', 'selftest.bin')
  const payload = Buffer.from('dsh-baidu-backup selftest ' + new Date().toISOString() + '\n' + 'x'.repeat(1000))
  await writeFile(local, payload)
  const hashed = await hashFile(local, BLOCK_SIZE)
  console.log(`上传自测文件：${hashed.size} 字节，${hashed.blockList.length} 分片`)
  const remote = '/DSH备份/_selftest/selftest.bin'
  const r = await withRefresh((t) => uploadFile(t, local, remote, hashed, {
    onProgress: (p) => console.log(`  进度 ${p.uploadedBlocks}/${p.blocks}`),
  }))
  console.log(`上传完成：${r.size} 字节 / md5 ${r.md5}`)

  const map = await withRefresh((t) => listRemoteRecursive(t, '/DSH备份/_selftest'))
  const hit = map.get(remote)
  if (!hit) {
    console.error('回读失败：远端没有这个文件')
    process.exit(1)
  }
  console.log(`回读成功：远端 size=${hit.size} md5=${hit.md5}`)
  if (hit.size !== hashed.size) {
    console.error('大小不一致')
    process.exit(1)
  }
  console.log('✅ 端到端联调通过')
} else {
  console.log('已跳过上传测试')
}