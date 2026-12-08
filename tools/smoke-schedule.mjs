import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

const temp = await mkdtemp(path.join(os.tmpdir(), 'baidu-schedule-'))
const stub = path.join(temp, 'hook.mjs')
await (await import('node:fs/promises')).writeFile(stub,
  `export async function resolve(s,c,n){if(s==='@deepseek-ai/dsh-tools')return{url:'data:text/javascript,export%20function%20defineTool(x)%7Breturn%20x%7D',shortCircuit:true};return n(s,c)}\n`)
register(pathToFileURL(stub))

const old = { home: process.env.WB_BAIDU_BACKUP_HOME, dsh: process.env.DSH_HOME, plugin: process.env.BAIDU_BACKUP_PLUGIN_DIR }
try {
  process.env.WB_BAIDU_BACKUP_HOME = temp
  process.env.DSH_HOME = path.join(temp, '.dsh')
  process.env.BAIDU_BACKUP_PLUGIN_DIR = path.join(temp, 'plugin')

  const store = await import('../host/engine/connector/store.mjs')
  const settings = await import('../host/settings.mjs')
  const run = await import('../host/run.mjs')

  // 默认关闭
  const initial = await settings.readSettings()
  assert.equal(initial.config.schedule.enabled, false)
  assert.equal(initial.config.schedule.nextAt, 0)

  // 打开 6 小时
  const before = Date.now()
  const saved = await settings.setSchedule({ enabled: true, intervalHours: 6 })
  const sched = saved.config.schedule
  assert.equal(sched.enabled, true)
  assert.equal(sched.intervalHours, 6)
  assert.ok(sched.nextAt > before + 5 * 3600_000 && sched.nextAt <= Date.now() + 6 * 3600_000, '下次时间应约 6 小时后')

  // 未到期不触发
  const notDue = await run.runScheduledBackup()
  assert.equal(notDue.ran, false)
  assert.equal(notDue.reason, 'not-due')

  // 强制到期后应尝试执行（无凭据会失败，但会把下次时间顺延）
  await store.saveConfig({ schedule: { ...sched, nextAt: Date.now() - 1000 } })
  const due = await run.runScheduledBackup()
  assert.equal(due.ran, false)
  assert.ok(String(due.reason || '').length > 0)
  const after = await settings.readSettings()
  assert.ok(after.config.schedule.nextAt > Date.now() + 5 * 3600_000, '失败也要顺延，避免重试风暴')

  // 关闭后不再触发
  const off = await settings.setSchedule({ enabled: false, intervalHours: 6 })
  assert.equal(off.config.schedule.enabled, false)
  assert.equal(off.config.schedule.nextAt, 0)
  const disabled = await run.runScheduledBackup()
  assert.equal(disabled.reason, 'disabled')

  console.log('定时备份测试通过：保存/下次时间/未到期跳过/到期顺延/关闭生效。')
} finally {
  for (const [k, v] of [['WB_BAIDU_BACKUP_HOME', old.home], ['DSH_HOME', old.dsh], ['BAIDU_BACKUP_PLUGIN_DIR', old.plugin]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
  await rm(temp, { recursive: true, force: true })
}
