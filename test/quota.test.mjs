import assert from 'node:assert/strict'
import { quota } from '../lib/baidu.js'

const originalFetch = globalThis.fetch
const calls = []
try {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({
      errno: 0,
      total: '19812684136448',
      used: '8394815492527',
      free: '2220498092032',
      expire: false,
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const result = await quota('test-token')
  assert.deepEqual(result, {
    total: 19812684136448,
    used: 8394815492527,
    free: 2220498092032,
    available: 11417868643921,
    expire: false,
  })
  assert.match(calls[0].url, /^https:\/\/pan\.baidu\.com\/api\/quota\?/)
  assert.match(calls[0].url, /checkfree=1/)
  assert.match(calls[0].url, /checkexpire=1/)
  assert.equal(calls[0].init.headers['User-Agent'], 'pan.baidu.com')

  globalThis.fetch = async () => new Response(JSON.stringify({ errno: 31045, error_msg: 'user not exists' }), { status: 403 })
  await assert.rejects(() => quota('bad-token'), /查询容量失败（errno=31045）/)

  globalThis.fetch = async () => new Response(JSON.stringify({ errno: 0, total: 10, used: 20, free: 5 }), { status: 200 })
  assert.equal((await quota('test-token')).available, 0, 'available 不应为负数')
  console.log('百度配额测试通过（3 项）')
} finally {
  globalThis.fetch = originalFetch
}
