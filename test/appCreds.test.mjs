// 应用凭证（AppKey/SecretKey）解析与保存 —— 离线测试。
// 必须把数据目录指到临时目录，否则会动到真实 app.json。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (!process.env.DSH_BAIDU_BACKUP_HOME) {
  console.error('拒绝运行：请先把 DSH_BAIDU_BACKUP_HOME 指向一个空的临时目录。')
  process.exit(2)
}

const home = process.env.DSH_BAIDU_BACKUP_HOME
const appFile = join(home, 'app.json')

// 环境变量会覆盖一切，测试期间先清掉
delete process.env.BAIDU_API_KEY
delete process.env.BAIDU_API_SECRET

const { APP_FILE, AppCredsError, describeAppCreds, resolveAppCreds, saveAppCreds, clearAppCreds, validateAppCreds } =
  await import('../lib/appCreds.js')

let passed = 0
function ok(name, cond) {
  assert.ok(cond, name)
  passed += 1
}

try {
  await rm(appFile, { force: true })
  ok('APP_FILE 落在临时目录', APP_FILE === appFile)

  // 1) 全空 → 未配置
  ok('初始未配置', (await resolveAppCreds(undefined)) === null)
  let d = await describeAppCreds(undefined)
  ok('describe 报未配置', d.configured === false && d.clientId === null && d.secretSet === false)

  // 2) 校验
  for (const bad of [{}, { clientId: 'a' }, { clientId: 'abcd', clientSecret: 'has space' }, null]) {
    let threw = null
    try {
      validateAppCreds(bad)
    } catch (err) {
      threw = err
    }
    ok(`非法输入被拒：${JSON.stringify(bad)}`, threw instanceof AppCredsError && threw.code === 'APP_NOT_CONFIGURED')
  }
  ok('合法输入被 trim', JSON.stringify(validateAppCreds({ clientId: '  key1  ', clientSecret: ' sec1 ' })) === JSON.stringify({ clientId: 'key1', clientSecret: 'sec1' }))

  // 3) 保存 → 文件回落
  d = await saveAppCreds(undefined, { clientId: 'my-key', clientSecret: 'my-secret' })
  ok('保存后 configured', d.configured === true && d.clientId === 'my-key' && d.secretSet === true)
  ok('保存来源是 file', d.source === 'file')
  ok('describe 不回传 secret', !JSON.stringify(d).includes('my-secret'))
  ok('app.json 不含 BOM', !(await readFile(appFile, 'utf8')).startsWith('\uFEFF'))
  const fromFile = await resolveAppCreds(undefined)
  ok('文件回落读到凭证', fromFile.clientId === 'my-key' && fromFile.clientSecret === 'my-secret')

  // 4) 凭据库优先于文件
  let storeRecord = { kind: 'grant', payload: { clientId: 'store-key', clientSecret: 'store-secret' } }
  const fakeStore = {
    async readRecord(key) {
      if (key !== 'dsh-baidu-backup/app') return null
      return storeRecord
    },
    async modifyRecord(key, fn) {
      storeRecord = fn()
    },
    async deleteRecord() {
      storeRecord = null
    },
  }
  const fromStore = await resolveAppCreds(fakeStore)
  ok('凭据库优先于文件', fromStore.clientId === 'store-key' && fromStore.source === 'credentials')

  // 5) 环境变量优先于一切
  process.env.BAIDU_API_KEY = 'env-key'
  process.env.BAIDU_API_SECRET = 'env-secret'
  const fromEnv = await resolveAppCreds(fakeStore)
  ok('环境变量优先', fromEnv.clientId === 'env-key' && fromEnv.source === 'env')
  delete process.env.BAIDU_API_KEY
  delete process.env.BAIDU_API_SECRET

  // 6) 清除
  d = await clearAppCreds(fakeStore)
  ok('清除后未配置', d.configured === false)
  ok('清除后文件没了', (await resolveAppCreds(undefined)) === null)

  console.log(`应用凭证测试通过（${passed} 项）`)
} finally {
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
