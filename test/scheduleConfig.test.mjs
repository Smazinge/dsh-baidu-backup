// 定时配置读写测试：重点覆盖「Windows PowerShell 写出来的 BOM 不会让配置失效」。
// 用法：node test/scheduleConfig.test.mjs
import assert from 'node:assert/strict'
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import * as paths from '../lib/paths.js'
import { readSchedule, writeSchedule, DEFAULT_SCHEDULE } from '../lib/scheduleConfig.js'

let pass = 0
let fail = 0
async function t(name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`  ✓ ${name}`)
  } catch (e) {
    fail += 1
    console.log(`  ✗ ${name}\n      ${e.message}`)
  }
}

if (!process.env.DSH_BAIDU_BACKUP_HOME) {
  console.error('拒绝运行：请设置 DSH_BAIDU_BACKUP_HOME 指向空目录（避免覆盖真实配置）')
  process.exit(2)
}
const FILE = paths.SCHEDULE_FILE
await mkdir(dirname(FILE), { recursive: true })

async function put(text) {
  await writeFile(FILE, text, 'utf8')
}

console.log('readSchedule —— 容错')

await t('文件不存在 → 返回默认值', async () => {
  await rm(FILE, { force: true })
  const cfg = await readSchedule()
  assert.equal(cfg.enabled, false)
  assert.equal(cfg.everyHours, 6)
})

await t('带 UTF-8 BOM 的 JSON 仍能正确解析（关键回归）', async () => {
  // PowerShell 的 Set-Content -Encoding UTF8 会写 BOM，
  // 修 bug 前这里会整体退化成「未开启」
  const body = JSON.stringify({ enabled: true, dailyAt: '03:30', targets: ['space'] }, null, 2)
  await put('\uFEFF' + body)
  const cfg = await readSchedule()
  assert.equal(cfg.enabled, true, 'BOM 不该让 enabled 变 false')
  assert.equal(cfg.dailyAt, '03:30')
  assert.deepEqual(cfg.targets, ['space'])
})

await t('损坏的 JSON → 退回默认值而不是抛错', async () => {
  await put('{ this is not json')
  const cfg = await readSchedule()
  assert.equal(cfg.enabled, false)
})

console.log('normalize —— 取值校验')

await t('everyHours 超范围被夹到 1~168', async () => {
  await put(JSON.stringify({ enabled: true, everyHours: 999 }))
  assert.equal((await readSchedule()).everyHours, 168)
  await put(JSON.stringify({ enabled: true, everyHours: 0 }))
  const c = await readSchedule()
  assert.equal(c.everyHours, 6, '非法值应回落默认 6')
})

await t('dailyAt 归一化成 HH:MM', async () => {
  await put(JSON.stringify({ enabled: true, dailyAt: '3:05' }))
  assert.equal((await readSchedule()).dailyAt, '03:05')
})

await t('dailyAt 非法时忽略，不报错', async () => {
  await put(JSON.stringify({ enabled: true, dailyAt: '25:00' }))
  const c = await readSchedule()
  assert.equal(c.dailyAt, null)
})

await t('dailyAt 与 everyHours 同时给 → 定点优先，everyHours 清零', async () => {
  await put(JSON.stringify({ enabled: true, everyHours: 12, dailyAt: '02:00' }))
  const c = await readSchedule()
  assert.equal(c.dailyAt, '02:00')
  assert.equal(c.everyHours, null)
})

await t('targets 只保留合法值，非法集合退回 null', async () => {
  await put(JSON.stringify({ enabled: true, targets: ['space', 'bogus'] }))
  assert.deepEqual((await readSchedule()).targets, ['space'])
  await put(JSON.stringify({ enabled: true, targets: ['bogus'] }))
  assert.equal((await readSchedule()).targets, null)
})

await t('concurrency 夹到 1~16', async () => {
  await put(JSON.stringify({ enabled: true, concurrency: 99 }))
  assert.equal((await readSchedule()).concurrency, 16)
})

console.log('writeSchedule')

await t('部分 patch 不会丢掉其它字段', async () => {
  await rm(FILE, { force: true })
  await writeSchedule({ enabled: true, everyHours: 4, profile: 'light', targets: ['dsh'] })
  const after = await writeSchedule({ concurrency: 10 })
  assert.equal(after.enabled, true)
  assert.equal(after.everyHours, 4)
  assert.equal(after.profile, 'light')
  assert.deepEqual(after.targets, ['dsh'])
  assert.equal(after.concurrency, 10)
})

await t('写出的文件能被重新读回（往返一致）', async () => {
  await rm(FILE, { force: true })
  const written = await writeSchedule({ enabled: true, dailyAt: '04:15', profile: 'light' })
  const reread = await readSchedule()
  assert.deepEqual(reread, written)
})

await t('写出的 JSON 不带 BOM', async () => {
  const raw = await readFile(FILE, 'utf8')
  assert.notEqual(raw.charCodeAt(0), 0xfeff)
})

// 清理
await rm(FILE, { force: true })

console.log(`\n${pass} 项通过，${fail} 项失败`)
if (fail) process.exitCode = 1
