import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const temp = await mkdtemp(path.join(os.tmpdir(), 'baidu-status-invalidate-'))
const old = process.env.WB_BAIDU_BACKUP_HOME
try {
  process.env.WB_BAIDU_BACKUP_HOME = temp
  // 初始无 token → status 缓存 unauthorized
  await writeFile(path.join(temp, 'config.json'), JSON.stringify({ appKey: 'fake-key', appSecret: 'fake-secret' }))
  await writeFile(path.join(temp, 'token.json'), '{}')
  const run = await import('../host/run.mjs')
  const first = await run.status()
  assert.equal(first.authorized, false)

  // 模拟授权完成：写入 token（不打印 token）
  await writeFile(path.join(temp, 'token.json'), JSON.stringify({
    accessToken: 'test-token', refreshToken: 'test-refresh',
    expiresAt: Date.now() + 7 * 86_400_000, scope: 'basic netdisk',
  }))

  // 缓存未清时仍是旧值；清了以后立刻变 authorized
  assert.equal((await run.status()).authorized, false, '缓存期内应仍为旧值')
  run.invalidateStatusCache()
  const fresh = await run.status({ fresh: true })
  assert.equal(fresh.authorized, true, '清缓存后应读到新授权态')

  console.log('状态缓存失效测试通过：授权后清缓存立即生效。')
} finally {
  if (old === undefined) delete process.env.WB_BAIDU_BACKUP_HOME
  else process.env.WB_BAIDU_BACKUP_HOME = old
  await rm(temp, { recursive: true, force: true })
}
