// WebServer authenticates before dispatch; the plugin handler consumes that admission.
import assert from 'node:assert/strict'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

process.env.WB_BAIDU_BACKUP_HOME = process.env.WB_BAIDU_BACKUP_HOME || fileURLToPath(new URL('../.tmp-tests/bb-admission', import.meta.url))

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
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

// The route handler does not re-run Connection.admit after WebServer dispatch.
{
  let admitted = false
  const { server, port } = await boot({ connection: { admit: async () => { admitted = true; return { peer: { id: 'authenticated-peer' } } } } })
  try {
    const r = await call(port)
    assert.equal(admitted, false, 'HTTP adapter must not invoke Connection.admit itself')
    assert.equal(r.status, 200, 'admitted WebServer request should reach the plugin route')
    console.log('  ✓ 插件 handler 不重复调用宿主认证')
  } finally {
    await new Promise((r) => server.close(r))
  }
}

{
  const { server, port } = await boot({ connection: { admit: async () => ({ rejection: 401 }) } })
  try {
    const r = await call(port, 'not.allowed')
    assert.equal(r.status, 404, 'plugin routing should only validate method/path after WebServer admission')
    console.log('  ✓ 插件路由在已准入请求中执行方法白名单')
  } finally {
    await new Promise((r) => server.close(r))
  }
}

console.log('准入适配回归测试通过。')
