// 定时调度逻辑的离线测试（不联网、不建文件）。
// 用法：node test/schedule.test.mjs
import assert from 'node:assert/strict'

import { shouldRun, msUntilDailyAt, parseDailyAt, describeSchedule } from '../lib/schedule.js'

let pass = 0
let fail = 0
function t(name, fn) {
  try {
    fn()
    pass += 1
    console.log(`  ✓ ${name}`)
  } catch (e) {
    fail += 1
    console.log(`  ✗ ${name}\n      ${e.message}`)
  }
}

const H = 3_600_000
const now = Date.now()

console.log('shouldRun —— 每 N 小时模式')
t('未开启时永不运行', () => {
  const r = shouldRun({ lastSuccessAt: 0 }, { enabled: false, everyHours: 6 }, now)
  assert.equal(r.run, false)
})
t('从未成功过 → 立刻跑', () => {
  const r = shouldRun({}, { enabled: true, everyHours: 6 }, now)
  assert.equal(r.run, true)
})
t('距上次 3 小时、间隔 6 小时 → 不跑', () => {
  const r = shouldRun({ lastSuccessAt: now - 3 * H }, { enabled: true, everyHours: 6 }, now)
  assert.equal(r.run, false)
})
t('距上次 6 小时、间隔 6 小时 → 跑', () => {
  const r = shouldRun({ lastSuccessAt: now - 6 * H }, { enabled: true, everyHours: 6 }, now)
  assert.equal(r.run, true)
})
t('刚好差 1 分钟也算跑（有容差）', () => {
  const r = shouldRun({ lastSuccessAt: now - (6 * H - 60_000) }, { enabled: true, everyHours: 6 }, now)
  assert.equal(r.run, true)
})
t('关机错过很久 → 补跑', () => {
  const r = shouldRun({ lastSuccessAt: now - 30 * H }, { enabled: true, everyHours: 6 }, now)
  assert.equal(r.run, true)
})

console.log('shouldRun —— 每天定点模式（固定日期，避免依赖当前钟点）')
// 2026-01-15 14:00 为「现在」，定点 03:00 → 最近一次触发点是当天 03:00
const base = new Date(2026, 0, 15, 14, 0, 0).getTime()
t('今天 03:00 之后备份过 → 不跑', () => {
  const last = new Date(2026, 0, 15, 3, 5, 0).getTime()
  const r = shouldRun({ lastSuccessAt: last }, { enabled: true, dailyAt: '03:00' }, base)
  assert.equal(r.run, false)
})
t('上次还是昨天 03:05 → 今天该跑', () => {
  const last = new Date(2026, 0, 14, 3, 5, 0).getTime()
  const r = shouldRun({ lastSuccessAt: last }, { enabled: true, dailyAt: '03:00' }, base)
  assert.equal(r.run, true)
})
t('昨天下午补跑过，但已过今天 03:00 → 仍该跑（不会隔天）', () => {
  // 关键回归：修 bug 前这个场景会因「不足 20 小时」被判为不跑
  const last = new Date(2026, 0, 14, 20, 0, 0).getTime()
  const r = shouldRun({ lastSuccessAt: last }, { enabled: true, dailyAt: '03:00' }, base)
  assert.equal(r.run, true)
})
t('今天的点还没到（现在 14:00，定点 20:00）→ 最近触发点是昨天 20:00', () => {
  const last = new Date(2026, 0, 14, 20, 10, 0).getTime()
  const r = shouldRun({ lastSuccessAt: last }, { enabled: true, dailyAt: '20:00' }, base)
  assert.equal(r.run, false)
})
t('dailyAt 格式非法 → 不跑并说明原因', () => {
  const r = shouldRun({ lastSuccessAt: base - 99_999_999 }, { enabled: true, dailyAt: '99:99' }, base)
  assert.equal(r.run, false)
  assert.match(r.reason, /格式不对/)
})

console.log('parseDailyAt / msUntilDailyAt')
t('解析 03:30', () => {
  assert.equal(parseDailyAt('03:30'), 3 * H + 30 * 60_000)
})
t('解析 3:5 归一化失败（要两位分钟）', () => {
  assert.equal(parseDailyAt('3:5'), null)
})
t('非法小时返回 null', () => {
  assert.equal(parseDailyAt('25:00'), null)
})
t('空值返回 null', () => {
  assert.equal(parseDailyAt(''), null)
})
t('未来时刻的间隔为正且小于 24 小时', () => {
  const base = new Date(2026, 0, 15, 10, 0, 0)
  const ms = msUntilDailyAt('12:00', base)
  assert.equal(ms, 2 * H)
})
t('已过时刻顺延到明天', () => {
  const base = new Date(2026, 0, 15, 14, 0, 0)
  const ms = msUntilDailyAt('12:00', base)
  assert.equal(ms, 22 * H)
})
t('正好等于当前时刻 → 顺延到明天', () => {
  const base = new Date(2026, 0, 15, 12, 0, 0)
  const ms = msUntilDailyAt('12:00', base)
  assert.equal(ms, 24 * H)
})

console.log('describeSchedule')
t('未开启', () => {
  assert.equal(describeSchedule({ enabled: false }), '未开启定时备份')
})
t('每 6 小时', () => {
  assert.match(describeSchedule({ enabled: true, everyHours: 6 }), /每 6 小时/)
})
t('每天 03:30', () => {
  assert.match(describeSchedule({ enabled: true, dailyAt: '03:30' }), /每天 03:30/)
})

console.log(`\n${pass} 项通过，${fail} 项失败`)
if (fail) process.exitCode = 1
