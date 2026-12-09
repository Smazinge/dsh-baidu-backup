import assert from 'node:assert/strict'
import {
  cacheRemoteListing,
  getCachedRemoteListing,
  invalidateListingCache,
} from '../host/engine/connector/runner.mjs'

const remote = '/test/preview-cache'
const map = new Map([['/test/preview-cache/a.txt', { size: 12, isdir: false }]])

invalidateListingCache()
assert.equal(getCachedRemoteListing('token-a', remote, 1000), null)
cacheRemoteListing('token-a', remote, map, false, 1000)

const hit = getCachedRemoteListing('token-a', remote, 2000)
assert.ok(hit)
assert.equal(hit.map, map, '缓存应直接复用 Map，不拷贝数万条记录')
assert.equal(hit.ageMs, 1000)
assert.equal(getCachedRemoteListing('token-b', remote, 2000), null, '缓存按账号 token 隔离')
assert.equal(getCachedRemoteListing('token-a', remote, 181001), null, 'TTL 到期后必须重列')

cacheRemoteListing('token-a', remote, map, false, 3000)
invalidateListingCache(remote)
assert.equal(getCachedRemoteListing('token-a', remote, 3001), null, '目标更新后必须可失效')

for (let i = 0; i < 10; i += 1) cacheRemoteListing('token-a', `/root-${i}`, new Map(), false, 4000 + i)
assert.ok(getCachedRemoteListing('token-a', '/root-9', 4001))
assert.equal(getCachedRemoteListing('token-a', '/root-0', 4001), null, '缓存最多保留最近 8 项')

invalidateListingCache()
console.log('列表缓存测试通过：命中、账号隔离、TTL 过期、目标失效、容量上限。')