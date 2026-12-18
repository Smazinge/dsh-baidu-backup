// 勾选 DSH 工作区：注册表单列、按稳定 ID 关联、路径随注册表变化重解析、无服务降级。
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'

const temp = await mkdtemp(path.join(os.tmpdir(), 'baidu-workspace-'))
process.env.WB_BAIDU_BACKUP_HOME = temp

const REGISTRY = [
  { id: 'ws-a', title: '录音', path: path.join(temp, 'space-a') },
  { id: 'ws-b', title: '资料库', path: path.join(temp, 'space-b') },
]
let registry = REGISTRY

const mod = await import('../host/index.js')
let handler
const ctx = {
  webServer: { register(opts) { handler = opts.handler; return () => {} } },
  workspaceRegistry: { list: () => registry },
  effect(fn) { return fn() },
  inject(deps, cb) { cb({ get: (name) => (name === 'workspaceRegistry' ? ctx.workspaceRegistry : undefined) }) },
  get(name) { return name === 'workspaceRegistry' ? ctx.workspaceRegistry : undefined },
}
mod.apply(ctx)
assert.equal(typeof handler, 'function')

const server = http.createServer((req, res) => handler(req, res).catch((e) => res.writeHead(500).end(String(e))))
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
async function call(method, body = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/dsh-baidu-backup/rpc/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

try {
  // 注册表为空目录时仍列出（addWorkspace 不校验目录真实存在，兼容跨机配置）
  let r = await call('workspaces.list')
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.deepEqual(r.json.value.workspaces.map((w) => w.workspaceId), ['ws-a', 'ws-b'])
  assert.equal(r.json.value.workspaces[0].local, path.join(temp, 'space-a'))
  console.log('  ✓ 列出注册表工作区')

  r = await call('settings.addWorkspace', { workspaceId: 'ws-a' })
  assert.equal(r.json.ok, true)
  let targets = r.json.value.config.targets
  const added = targets.find((t) => t.workspaceId === 'ws-a')
  assert.ok(added)
  assert.equal(added.local, path.join(temp, 'space-a'))
  assert.equal(added.remote, '/DSH备份/录音')
  console.log('  ✓ 按 ID 添加工作区并自动命名网盘目录')

  // 重复添加幂等
  r = await call('settings.addWorkspace', { workspaceId: 'ws-a' })
  assert.equal(r.json.value.config.targets.filter((t) => t.workspaceId === 'ws-a').length, 1)
  console.log('  ✓ 重复添加按 ID 去重')

  // 路径变化：刷新列表时重解析，不新增目标
  registry = [
    { id: 'ws-a', title: '录音新', path: path.join(temp, 'space-a2') },
    { id: 'ws-b', title: '资料库', path: path.join(temp, 'space-b') },
  ]
  r = await call('workspaces.list')
  targets = (await call('settings.read')).json.value.config.targets
  const refreshed = targets.find((t) => t.workspaceId === 'ws-a')
  assert.equal(refreshed.local, path.join(temp, 'space-a2'))
  assert.equal(refreshed.label, '录音新')
  assert.equal(targets.length, 2) // dsh + ws-a
  console.log('  ✓ 路径与标题随注册表变化重解析')

  // 未知 ID 报错
  r = await call('settings.addWorkspace', { workspaceId: 'missing' })
  assert.equal(r.json.ok, false)
  assert.match(r.json.error, /不在当前注册表/)
  console.log('  ✓ 未知工作区 ID 明确报错')

  console.log('勾选 DSH 工作区测试通过。')
} finally {
  await new Promise((r) => server.close(r))
  await rm(temp, { recursive: true, force: true })
}
