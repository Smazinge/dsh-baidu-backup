// 准入校验测试：宿主提供 connection 时，路由必须服从它的判断。
import assert from 'node:assert/strict'
import http from 'node:http'

process.env.WB_BAIDU_BACKUP_HOME = process.env.WB_BAIDU_BACKUP_HOME || '/tmp/bb-admission'

const mod = await import('../host/index.js')

function boot({ connection }) {
  let handler
  const ctx = {
    webServer: { register(opts) { handler = opts.handler; return () => {} } },
    effect(fn) { return fn() },
    inject(deps, cb) {
      // 模拟宿主声明了 connection / connection.authentication
      if (connection !== undefined) cb({ get: (name) => (name === 'connection' ? connection : undefined) })
    },
    get(name) { return name === 'connection' ? connection : undefined },
  }
  mod.apply(ctx)
  assert.equal(typeof handler, 'function')
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => handler(req, res).catch((e) => res.writeHead(500).end(String(e))))
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

async function call(port, method = 'settings.read') {
  const res = await fetch(`http://127.0.0.1:${port}/dsh-baidu-backup/rpc/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-baidu-backup': '1' },
    body: '{}',
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

// 宿主完全没有 connection 服务 → 退回 loopback + 自定义头，仍可用
{
  const { server, port } = await boot({ connection: undefined })
  try {
    const r = await call(port)
    assert.equal(r.status, 200, '没有 connection 时应退回本地校验并放行')
    console.log('  ✓ 宿主无 connection 服务时退回本地校验')
  } finally {
    await new Promise((r) => server.close(r))
  }
}

const cases = [
  { name: 'admit 返回 rejection:403 → 请求被拒', connection: { admit: () => ({ rejection: 403 }) }, expect: 403 },
  { name: 'admit 返回拒绝码 401 → 透传', connection: { admit: () => ({ rejection: 401 }) }, expect: 401 },
  { name: 'admit 放行（返回 peer）→ 进入本插件校验', connection: { admit: () => ({ peer: { id: 'x' } }) }, expect: 200 },
  { name: '老宿主 requestRejection 返回 403 → 请求被拒', connection: { requestRejection: () => 403 }, expect: 403 },
  { name: '老宿主 requestRejection 放行 → 200', connection: { requestRejection: () => undefined }, expect: 200 },
  { name: 'admit 抛错 → 失败关闭 403', connection: { admit: () => { throw new Error('boom') } }, expect: 403 },
]

for (const c of cases) {
  const { server, port } = await boot({ connection: c.connection })
  try {
    const r = await call(port)
    assert.equal(r.status, c.expect, `${c.name}：期望 ${c.expect}，实际 ${r.status}`)
    console.log(`  ✓ ${c.name}`)
  } finally {
    await new Promise((r) => server.close(r))
  }
}

console.log('准入校验测试通过：admit / requestRejection / 无服务回退。')