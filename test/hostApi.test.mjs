// hostApi 的离线集成测试：真起一个 http 服务器挂上路由，逐个打接口。
//
// 隔离：DSH_BAIDU_BACKUP_HOME 必须指向临时空目录（否则会写真实 schedule.json）。
// token 与网络都打桩，不碰百度。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (!process.env.DSH_BAIDU_BACKUP_HOME) {
  console.error('拒绝运行：请设置 DSH_BAIDU_BACKUP_HOME 指向空目录（避免覆盖真实配置）')
  process.exit(2)
}
if ((await import('node:fs')).existsSync(join(process.env.DSH_BAIDU_BACKUP_HOME, 'token.json'))) {
  console.error('拒绝运行：目标目录里有 token.json，疑似真实数据目录')
  process.exit(2)
}

const { createHostApi, ROUTE_PREFIX } = await import('../lib/hostApi.js')

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (err) {
    results.push({ name, ok: false, error: err })
  }
}

// ---- 起服务 ----

const noopLog = () => {}
let configChangedCalls = 0

const api = createHostApi({
  resolveToken: async () => 'fake-token',
  describeToken: async () => ({ present: true, expiresAt: Date.now() + 20 * 86_400_000, hasRefreshToken: true, daysLeft: 20 }),
  getUserInfo: async () => ({ name: 'TestUser' }),
  getQuota: async () => ({ used: 40, total: 100, free: 20, available: 60, expire: false }),
  onConfigChanged: async () => {
    configChangedCalls += 1
  },
  logWarn: noopLog,
  workspacePicker: async ({ initialPath, language }) => {
    assert.equal(initialPath, pickerInitialPath)
    assert.equal(language, 'zh')
    return pickerResult
  },
})

const server = createServer((req, res) => {
  Promise.resolve(api.handler(req, res)).catch((err) => {
    res.writeHead(500).end(String(err))
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const base = `http://127.0.0.1:${port}${ROUTE_PREFIX}`

async function get(path, headers = {}) {
  const res = await fetch(base + path, { headers })
  return { status: res.status, body: await res.json().catch(() => null) }
}

async function post(path, body, headers = {}) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

// ---- 用例 ----

let pickerInitialPath
let pickerResult = null
await check('文件夹选择只允许本机页面，支持取消和回填且不写配置', async () => {
  const before = (await get('/status')).body
  pickerInitialPath = before.targets.find(({ key }) => key === 'space').local
  const headers = {
    origin: `http://127.0.0.1:${port}`,
    'sec-fetch-site': 'same-origin',
    'x-dsh-backup-settings': 'workspace',
  }
  assert.equal((await get('/workspace-picker')).status, 405)
  assert.equal((await post('/workspace-picker', { language: 'zh' })).status, 403)
  assert.deepEqual((await post('/workspace-picker', { language: 'zh' }, headers)).body, { ok: true, path: null })
  pickerResult = tmpdir()
  const desktopHeaders = { 'x-dsh-backup-settings': 'workspace' }
  assert.equal((await post('/workspace-picker', { language: 'zh' }, { ...desktopHeaders, 'x-forwarded-for': '192.0.2.1' })).status, 403)
  assert.deepEqual((await post('/workspace-picker', { language: 'zh' }, desktopHeaders)).body, { ok: true, path: pickerResult })
  assert.equal((await get('/status')).body.config.workspacePath, before.config.workspacePath)
})

await check('GET /status 返回配置、判定与路径', async () => {
  const r = await get('/status')
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(typeof r.body.config, 'object')
  assert.equal(r.body.config.enabled, false, '默认未开启')
  assert.equal(r.body.config.concurrent, undefined)
  assert.equal(r.body.config.concurrency, 6)
  assert.ok(r.body.describe.length > 0)
  assert.equal(typeof r.body.verdict.run, 'boolean')
  assert.equal(r.body.authorization.authorized, true)
  assert.ok(Array.isArray(r.body.targets))
  assert.equal(r.body.targets.length, 2)
  assert.ok(r.body.paths.configFile.endsWith('schedule.json'))
})

await check('GET / 与 /status 等价', async () => {
  const a = await get('/')
  const b = await get('/status')
  assert.equal(a.status, 200)
  assert.equal(a.body.config.concurrency, b.body.config.concurrency)
})

await check('POST /config 落盘 + 触发 onConfigChanged', async () => {
  const before = configChangedCalls
  const r = await post('/config', { enabled: true, everyHours: 8, concurrency: 4, profile: 'light' })
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.config.enabled, true)
  assert.equal(r.body.config.everyHours, 8)
  assert.equal(r.body.config.concurrency, 4)
  assert.equal(r.body.config.profile, 'light')
  assert.equal(configChangedCalls, before + 1, '保存后必须重排定时器')

  const raw = await readFile(join(process.env.DSH_BAIDU_BACKUP_HOME, 'schedule.json'), 'utf8')
  assert.ok(!raw.startsWith('\uFEFF'), '写出的 JSON 不能带 BOM')
  const parsed = JSON.parse(raw)
  assert.equal(parsed.enabled, true)
  assert.equal(parsed.everyHours, 8)
})

await check('工作区只能从本机设置页保存，校验目录并支持恢复默认', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dbb-workspace-'))
  const localHeaders = {
    origin: `http://127.0.0.1:${port}`,
    'sec-fetch-site': 'same-origin',
    'x-dsh-backup-settings': 'workspace',
  }
  const initial = (await get('/status')).body
  try {
    assert.equal((await post('/config', { workspacePath: workspace })).status, 403)
    assert.equal((await post('/config', { workspacePath: '../relative' }, localHeaders)).status, 400)
    assert.equal((await post('/config', { workspacePath: join(workspace, 'missing') }, localHeaders)).status, 400)
    const saved = await post('/config', { workspacePath: workspace }, localHeaders)
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    const expected = await realpath(workspace)
    assert.equal(saved.body.config.workspacePath, expected)
    assert.equal(saved.body.targets.find((target) => target.key === 'space').local, expected)
    const status = (await get('/status')).body
    assert.equal(status.targets.find((target) => target.key === 'space').local, expected)
    assert.deepEqual(status.targets.find((target) => target.key === 'dsh'), initial.targets.find((target) => target.key === 'dsh'))
  } finally {
    const cleared = await post('/config', { workspacePath: null }, localHeaders)
    await rm(workspace, { recursive: true, force: true })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.config.workspacePath, null)
    assert.deepEqual(cleared.body.targets, initial.targets)
  }
})

await check('POST /config 非法值被 normalize 夹住', async () => {
  const r = await post('/config', { everyHours: 999, concurrency: 999 })
  assert.equal(r.status, 200)
  assert.equal(r.body.config.everyHours, 168, '超过 168 夹到上限')
  assert.equal(r.body.config.concurrency, 16, '超过 16 夹到上限')
})

await check('POST /config targets 只保留合法值', async () => {
  const r = await post('/config', { targets: ['dsh', 'bogus'] })
  assert.equal(r.status, 200)
  assert.equal(r.body.config.targets.join(','), 'dsh')
})

await check('POST /config 定点模式优先于间隔', async () => {
  const r = await post('/config', { dailyAt: '03:30', everyHours: 6 })
  assert.equal(r.status, 200)
  assert.equal(r.body.config.dailyAt, '03:30')
  assert.equal(r.body.config.everyHours, null)
})

await check('未知路由 → 404', async () => {
  const r = await get('/nope')
  assert.equal(r.status, 404)
  assert.equal(r.body.ok, false)
})

await check('GET 打 POST-only 路由 → 405', async () => {
  const r = await get('/config')
  assert.equal(r.status, 405)
})

await check('POST 打 GET-only 路由 → 405', async () => {
  const r = await post('/status', {})
  assert.equal(r.status, 405)
})

await check('跨站 Origin 的写请求被拒（403）', async () => {
  const r = await post('/config', { enabled: true }, { origin: 'https://evil.example' })
  assert.equal(r.status, 403)
  assert.equal(r.body.ok, false)
})

await check('同源 Origin 的写请求放行', async () => {
  const r = await post('/config', { enabled: true }, { origin: `http://127.0.0.1:${port}` })
  assert.equal(r.status, 200)
})

await check('POST /cancel 无任务时是幂等的', async () => {
  const r = await post('/cancel', {})
  assert.equal(r.status, 200)
  assert.equal(r.body.canceled, false)
})

await check('GET /account 返回正确可用与免费容量字段', async () => {
  const r = await get('/account')
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.quota, { used: 40, total: 100, free: 20, available: 60, expire: false })
  assert.equal(r.body.capacity, '40 B / 100 B，可用 60 B')
  assert.equal(r.body.account, 'TestUser')
})

await check('GET /account 保留 quota 接口错误而不是伪装空容量', async () => {
  const failingApi = createHostApi({
    resolveToken: async () => 'fake-token',
    getUserInfo: async () => ({ name: 'TestUser' }),
    getQuota: async () => { throw Object.assign(new Error('查询容量失败（errno=31045）'), { errno: 31045, code: 'BAIDU_QUOTA' }) },
    logWarn: noopLog,
  })
  const failingServer = createServer((req, res) => {
    Promise.resolve(failingApi.handler(req, res)).catch((err) => res.writeHead(500).end(String(err)))
  })
  await new Promise((resolve) => failingServer.listen(0, '127.0.0.1', resolve))
  try {
    const res = await fetch(`http://127.0.0.1:${failingServer.address().port}${ROUTE_PREFIX}/account`)
    const body = await res.json()
    assert.equal(res.status, 502)
    assert.equal(body.ok, false)
    assert.match(body.error, /查询容量失败/)
    assert.equal(body.errno, 31045)
    assert.equal(body.code, 'BAIDU_QUOTA')
  } finally {
    await new Promise((resolve) => failingServer.close(resolve))
  }
})

await check('切换夸克会暂停自动备份，账号查询只调用夸克', async () => {
  const quark = createHostApi({
    resolveToken: async () => { throw new Error('selected Quark must not read Baidu token') },
    getQuarkAccount: async () => ({ account: { nickname: 'Quark user' }, quota: { used: 20, total: 80, available: 60 } }),
  })
  try {
    const switched = await quark.saveConfig({ provider: 'quark', enabled: true })
    assert.equal(switched.config.provider, 'quark')
    assert.equal(switched.config.enabled, false)
    const details = await quark.account()
    assert.equal(details.provider, 'quark')
    assert.equal(details.account, 'Quark user')
    assert.equal(details.quota.available, 60)
    assert.equal((await quark.status()).authorization.authorized, null)
  } finally {
    await quark.saveConfig({ provider: 'baidu' })
  }
})

// ---- 应用凭证接口 ----

await check('GET /app-creds 初始未配置', async () => {
  const r = await get('/app-creds')
  assert.equal(r.status, 200)
  assert.equal(r.body.app.configured, false)
  assert.equal(r.body.app.clientId, null)
  assert.equal(r.body.app.secretSet, false)
})

await check('POST /app-creds 保存后不回传 SecretKey', async () => {
  const r = await post('/app-creds', { clientId: 'host-api-key', clientSecret: 'host-api-secret' })
  assert.equal(r.status, 200)
  assert.equal(r.body.app.configured, true)
  assert.equal(r.body.app.clientId, 'host-api-key')
  assert.equal(r.body.app.secretSet, true)
  assert.equal(JSON.stringify(r.body).includes('host-api-secret'), false)
})

await check('POST /app-creds 不完整时 400 且带 code', async () => {
  const r = await post('/app-creds', { clientId: 'only-key' })
  assert.equal(r.status, 400)
  assert.equal(r.body.ok, false)
  assert.equal(r.body.code, 'APP_NOT_CONFIGURED')
})

await check('status 带 appCredentials 且不含 secret', async () => {
  const r = await get('/status')
  assert.equal(r.body.appCredentials.configured, true)
  assert.equal(r.body.appCredentials.clientId, 'host-api-key')
  assert.equal(JSON.stringify(r.body).includes('host-api-secret'), false)
})

await check('POST /app-creds/clear 之后回到未配置', async () => {
  const r = await post('/app-creds/clear', {})
  assert.equal(r.status, 200)
  assert.equal(r.body.app.configured, false)
  assert.equal((await get('/app-creds')).body.app.clientId, null)
})

await check('缺应用凭证时 /run 返回 412 并提示先填凭证', async () => {
  const apiNoCreds = createHostApi({
    resolveToken: async () => {
      const err = new Error('还没配置百度开放平台的应用凭证。')
      err.code = 'APP_NOT_CONFIGURED'
      throw err
    },
    logWarn: noopLog,
  })
  const srv = createServer((req, res) => {
    Promise.resolve(apiNoCreds.handler(req, res)).catch((err) => res.writeHead(500).end(String(err)))
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}${ROUTE_PREFIX}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(res.status, 412)
    const body = await res.json()
    assert.equal(body.code, 'APP_NOT_CONFIGURED')
  } finally {
    await new Promise((r) => srv.close(r))
  }
})

// ---- 未授权时的行为 ----

const api2 = createHostApi({ resolveToken: async () => null, logWarn: noopLog })
const server2 = createServer((req, res) => {
  Promise.resolve(api2.handler(req, res)).catch((err) => res.writeHead(500).end(String(err)))
})
await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve))
const base2 = `http://127.0.0.1:${server2.address().port}${ROUTE_PREFIX}`

await check('未授权时 status.authorization.authorized=false', async () => {
  const res = await fetch(base2 + '/status')
  const body = await res.json()
  assert.equal(body.authorization.authorized, false)
})

await check('未授权时 /run 返回 412 并说明要先授权', async () => {
  const res = await fetch(base2 + '/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(res.status, 412)
  const body = await res.json()
  assert.equal(body.ok, false)
  assert.ok(body.error.includes('授权'))
})

// ---- 收尾 ----

// /status 要能直接给出账号名，不能靠 /account 才拿得到
await check('GET /status 带出百度账号名与授权到期信息', async () => {
  const r = await get('/status')
  assert.equal(r.body.authorization.account, 'TestUser')
  assert.equal(r.body.token.present, true)
  assert.equal(typeof r.body.token.daysLeft, 'number')
  assert.equal(Array.isArray(r.body.credentialWarnings), true)
})

// 账号名缓存：多次轮询不该反复打 userInfo
await check('/status 缓存账号名，?refresh=1 才强制再查', async () => {
  let calls = 0
  const counted = createHostApi({
    resolveToken: async () => 'cache-token',
    describeToken: async () => ({ present: true, expiresAt: Date.now() + 20 * 86_400_000, hasRefreshToken: true, daysLeft: 20 }),
    getUserInfo: async () => {
      calls += 1
      return { name: 'CachedUser' }
    },
    getQuota: async () => ({ used: 1, total: 2, free: 0, available: 1, expire: false }),
  })
  try {
    await counted.status()
    await counted.status()
    assert.equal(calls, 1)
    await counted.account({ force: true })
    assert.equal(calls, 2)
  } finally {
    // 无副作用
  }
})

// 应用凭证丢了但 token 还在：必须报 app-missing，而不是装作一切正常
await check('凭证缺失 + 授权仍在时给出 app-missing 告警', async () => {
  const warnApi = createHostApi({
    resolveToken: async () => 'still-valid-token',
    describeToken: async () => ({ present: true, expiresAt: Date.now() + 5 * 86_400_000, hasRefreshToken: true, daysLeft: 5 }),
    getUserInfo: async () => ({ name: 'WarnUser' }),
    getQuota: async () => ({ used: 1, total: 2, free: 0, available: 1, expire: false }),
    appCreds: {
      describe: async () => ({ configured: false, clientId: null, secretSet: false, source: null, location: 'x' }),
      save: async () => { throw new Error('unused') },
      clear: async () => { throw new Error('unused') },
    },
  })
  const srv = warnApi.handler
  const body = await warnApi.status()
  assert.equal(Boolean(srv), true)
  const codes = body.credentialWarnings.map((w) => w.code)
  assert.ok(codes.includes('app-missing'), `expected app-missing, got ${codes.join(',')}`)
  assert.ok(codes.includes('token-expiring'), `expected token-expiring, got ${codes.join(',')}`)
})

// 过期的 token 单独标记
await check('授权已过期时给出 token-expired', async () => {
  const expiredApi = createHostApi({
    resolveToken: async () => 'dead-token',
    describeToken: async () => ({ present: true, expiresAt: Date.now() - 1000, hasRefreshToken: false, daysLeft: -1 }),
    getUserInfo: async () => ({ name: 'X' }),
    getQuota: async () => ({ used: 1, total: 2, free: 0, available: 1, expire: false }),
  })
  const body = await expiredApi.status()
  const codes = body.credentialWarnings.map((w) => w.code)
  assert.ok(codes.includes('token-expired'), `expected token-expired, got ${codes.join(',')}`)
})

for (const s of [server, server2]) await new Promise((r) => s.close(r))

let failed = 0
for (const r of results) {
  if (r.ok) console.log(`  ✓ ${r.name}`)
  else {
    failed += 1
    console.log(`  ✗ ${r.name}`)
    console.log(`      ${r.error?.message ?? r.error}`)
  }
}
console.log(`\n${results.length - failed} 项通过，${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)