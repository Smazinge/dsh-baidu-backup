import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const temp = await mkdtemp(path.join(os.tmpdir(), 'baidu-progress-'))
const old = process.env.WB_BAIDU_BACKUP_HOME
try {
  process.env.WB_BAIDU_BACKUP_HOME = temp
  const { createJobReporter } = await import('../host/engine/connector/progress.mjs')
  let last
  const reporter = createJobReporter({ targets: [{ key: 'w', label: 'test' }], onChange: (j) => { last = j } })
  reporter.beginTarget({ key: 'w', label: 'test' })

  reporter.onEvent({ type: 'file-start', rel: 'a', size: 100, total: 2 })
  reporter.onEvent({ type: 'file-progress', rel: 'a', size: 100, uploadedBytes: 60 })
  assert.equal(reporter.snapshot().uploadedBytes, 60)

  reporter.onEvent({ type: 'file-done', rel: 'a', size: 100 })
  assert.equal(reporter.snapshot().uploadedBytes, 100, '文件完成后不能重复累计 in-flight 字节')
  assert.equal(reporter.snapshot().doneFiles, 1)

  reporter.onEvent({ type: 'file-start', rel: 'b', size: 200, total: 2 })
  reporter.onEvent({ type: 'file-progress', rel: 'b', size: 200, uploadedBytes: 80 })
  reporter.onEvent({ type: 'file-fail', rel: 'b', error: 'test' })
  assert.equal(reporter.snapshot().uploadedBytes, 100, '失败文件的临时字节应从进度中扣掉')
  assert.equal(reporter.snapshot().failed, 1)

  reporter.finish({ phase: '完成' })
  console.log('进度计数测试通过：分片增量、完成去重、失败回退。')
} finally {
  if (old === undefined) delete process.env.WB_BAIDU_BACKUP_HOME
  else process.env.WB_BAIDU_BACKUP_HOME = old
  await rm(temp, { recursive: true, force: true })
}
