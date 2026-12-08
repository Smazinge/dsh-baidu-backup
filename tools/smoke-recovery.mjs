import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const temp = await mkdtemp(path.join(os.tmpdir(), 'baidu-recovery-'))
const old = process.env.WB_BAIDU_BACKUP_HOME
try {
  process.env.WB_BAIDU_BACKUP_HOME = temp
  const run = await import('../host/run.mjs')

  // 1) 自身 pid 的运行中任务算活着
  assert.equal(run.jobIsLive({ running: true, pid: process.pid }), true)
  assert.equal(run.jobIsLive({ running: false, pid: process.pid }), false)
  assert.equal(run.jobIsLive(null), false)

  // 2) 不存在的 pid 不算活着
  assert.equal(run.jobIsLive({ running: true, pid: 2147483646 }), false)

  // 3) 重启遗留的 running:true 会被改成已中断，并清掉残留的停止指令
  await writeFile(path.join(temp, 'job.json'), JSON.stringify({
    running: true, pid: 2147483646, phase: '已传 12600/21025 个',
    doneFiles: 12600, totalFiles: 21025, uploadedBytes: 1957, planBytes: 2366,
  }))
  await writeFile(path.join(temp, 'control.json'), JSON.stringify({ action: 'stop', at: Date.now() }))

  const recovered = await run.recoverInterruptedJob()
  assert.equal(recovered.recovered, true)
  const job = JSON.parse(await readFile(path.join(temp, 'job.json'), 'utf8'))
  assert.equal(job.running, false)
  assert.match(job.error, /重启时中断/)
  assert.ok(job.doneFiles === 12600, '进度数字要保留，供下次续传参考')

  const control = JSON.parse(await readFile(path.join(temp, 'control.json'), 'utf8'))
  assert.equal(control.action, 'none')

  // 4) 真的在跑的任务不会被误改
  await writeFile(path.join(temp, 'job.json'), JSON.stringify({ running: true, pid: process.pid, doneFiles: 1 }))
  const again = await run.recoverInterruptedJob()
  assert.equal(again.recovered, false)
  const still = JSON.parse(await readFile(path.join(temp, 'job.json'), 'utf8'))
  assert.equal(still.running, true)

  console.log('中断恢复测试通过：残留 running 被判为中断、进度保留、控制指令清理、活任务不误伤。')
} finally {
  if (old === undefined) delete process.env.WB_BAIDU_BACKUP_HOME
  else process.env.WB_BAIDU_BACKUP_HOME = old
  await rm(temp, { recursive: true, force: true })
}