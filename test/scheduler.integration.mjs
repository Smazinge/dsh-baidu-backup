// 调度器集成测试：用假的 runOnce 验证「定时器触发 → 闸门判断 → 状态落盘」整条链路。
// 不联网、不上传。用法：node test/scheduler.integration.mjs
import assert from 'node:assert/strict'
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { installScheduler } from '../lib/schedule.js'
import { STATE_FILE } from '../lib/paths.js'

// 必须用 paths.js 里的 STATE_FILE：它会跟随 DSH_BAIDU_BACKUP_HOME 隔离，
// 否则测试会写真实数据目录、又读不到那边写的状态（两边路径不一致）。
const STATE_DIR = dirname(STATE_FILE)

// 隔离闸门：不设 DSH_BAIDU_BACKUP_HOME 时 STATE_FILE 就是真实数据目录里的
// schedule-state.json，测试会覆盖甚至删掉它 —— 必须拒绝运行。
if (!process.env.DSH_BAIDU_BACKUP_HOME) {
  console.error('拒绝运行：请设置 DSH_BAIDU_BACKUP_HOME 指向空目录（避免覆盖真实 schedule-state.json）')
  process.exit(2)
}
if ((await import('node:fs')).existsSync(join(process.env.DSH_BAIDU_BACKUP_HOME, 'token.json'))) {
  console.error('拒绝运行：目标目录里有 token.json，疑似真实数据目录')
  process.exit(2)
}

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

async function resetState() {
  await mkdir(STATE_DIR, { recursive: true })
  await writeFile(STATE_FILE, '{}', 'utf8')
}

async function readState() {
  return JSON.parse(await readFile(STATE_FILE, 'utf8'))
}

console.log('installScheduler —— 闸门与状态')

await t('未开启时不跑，并给出原因', async () => {
  await resetState()
  const s = installScheduler({
    config: { enabled: false },
    getToken: async () => 'fake-token',
    runOnce: async () => {
      throw new Error('不该跑到这里')
    },
  })
  const r = await s.tickNow()
  s.stop()
  assert.equal(r.skipped, true)
  assert.match(r.reason, /未开启/)
})

await t('开启且无历史 → 真的跑一次，并写入 lastSuccessAt', async () => {
  await resetState()
  let called = 0
  const s = installScheduler({
    config: { enabled: true, everyHours: 6 },
    getToken: async () => 'fake-token',
    runOnce: async () => {
      called += 1
      return { uploaded: 7, uploadedBytes: 1234, failed: [] }
    },
  })
  const r = await s.tickNow()
  s.stop()
  assert.equal(called, 1)
  assert.equal(r.skipped, false)
  assert.equal(r.summary.uploaded, 7)
  const st = await readState()
  assert.ok(st.lastSuccessAt > 0, 'lastSuccessAt 应已写入')
  assert.equal(st.lastUploaded, 7)
})

await t('刚跑完再触发 → 被闸门挡掉，不再上传', async () => {
  await resetState()
  let called = 0
  const s = installScheduler({
    config: { enabled: true, everyHours: 6 },
    getToken: async () => 'fake-token',
    runOnce: async () => {
      called += 1
      return { uploaded: 1, failed: [] }
    },
  })
  await s.tickNow()
  const r2 = await s.tickNow()
  s.stop()
  assert.equal(called, 1, '第二次不该再跑')
  assert.equal(r2.skipped, true)
})

await t('失败时不推进 lastSuccessAt（下次仍会重试）', async () => {
  await resetState()
  const s = installScheduler({
    config: { enabled: true, everyHours: 6 },
    getToken: async () => 'fake-token',
    runOnce: async () => ({ uploaded: 0, uploadedBytes: 0, failed: [{ rel: 'x', error: 'boom' }] }),
  })
  await s.tickNow()
  s.stop()
  const st = await readState()
  assert.equal(st.lastSuccessAt, undefined, '有失败就不该推进成功指针')
  assert.equal(st.lastFailed, 1)
})

await t('拿不到 token → 记录错误、不推进成功指针', async () => {
  await resetState()
  const s = installScheduler({
    config: { enabled: true, everyHours: 6 },
    getToken: async () => null,
    runOnce: async () => {
      throw new Error('不该跑到这里')
    },
  })
  const r = await s.tickNow()
  s.stop()
  assert.match(String(r.error), /未授权/)
  const st = await readState()
  assert.ok(st.lastError, 'lastError 应已写入')
  assert.equal(st.lastSuccessAt, undefined)
})

await t('stop() 之后不再响应', async () => {
  await resetState()
  const s = installScheduler({
    config: { enabled: false },
    getToken: async () => 'fake-token',
    runOnce: async () => ({ uploaded: 0, failed: [] }),
  })
  s.stop()
  const r = await s.tickNow()
  assert.equal(r.skipped, true)
  assert.match(r.reason, /已停止/)
})

// 清理
await resetState()
await rm(STATE_FILE, { force: true }).catch(() => {})

console.log(`\n${pass} 项通过，${fail} 项失败`)
if (fail) process.exitCode = 1
