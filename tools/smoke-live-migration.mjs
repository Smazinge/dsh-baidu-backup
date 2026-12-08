import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

const temp = await mkdtemp(path.join(os.tmpdir(), 'baidu-backup-live-migration-'))
const stub = path.join(temp, 'hook.mjs')
await writeFile(stub, `export async function resolve(specifier, context, nextResolve) {\n  if (specifier === '@deepseek-ai/dsh-tools') return { url: 'data:text/javascript,export%20function%20defineTool(x)%7Breturn%20x%7D', shortCircuit: true };\n  return nextResolve(specifier, context);\n}\n`)
register(pathToFileURL(stub))

const configPath = path.join(temp, 'config.json')
const oldEnv = {
  home: process.env.WB_BAIDU_BACKUP_HOME,
  dshHome: process.env.DSH_HOME,
  workspace: process.env.BAIDU_BACKUP_WORKSPACE,
  pluginDir: process.env.BAIDU_BACKUP_PLUGIN_DIR,
}
const oldPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
let server
try {
  process.env.WB_BAIDU_BACKUP_HOME = temp
  process.env.DSH_HOME = path.join(temp, 'dsh')
  process.env.BAIDU_BACKUP_WORKSPACE = path.join(temp, 'space')
  process.env.BAIDU_BACKUP_PLUGIN_DIR = path.join(temp, 'space', '百度备份插件')
  Object.defineProperty(process, 'platform', { value: 'win32' })

  await writeFile(configPath, JSON.stringify({
    appKey: 'keep-key', appSecret: 'keep-secret', concurrency: 5, maxFileSizeMb: 1200, defaultsVersion: 2,
    targets: [
      { key: 'workbuddy', label: 'WorkBuddy 配置 / 技能 / 会话', local: path.join(os.homedir(), '.workbuddy'), remote: '/WB备份/.workbuddy', excludes: ['my-exclude'] },
      { key: 'workspace', label: '工作区 space（全量）', local: 'H:/wb/space', remote: '/WB备份/space', excludes: [] },
    ],
  }))

  const plugin = await import('../host/index.js')
  let route
  const registeredTools = []
  plugin.apply({
    effect(fn) { fn() },
    webServer: { register({ handler }) { route = handler; return () => {} } },
    inject(deps, cb) { if (deps.includes('tools')) cb({ get: () => ({ register: (d) => registeredTools.push(d) }) }) },
  })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(typeof route, 'function')
  assert.equal(registeredTools.length, 3)

  server = http.createServer((req, res) => route(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const response = await fetch(`http://127.0.0.1:${port}/dsh-baidu-backup/rpc/settings.read`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-baidu-backup': '1' },
    body: '{}',
  })
  const result = await response.json()
  assert.equal(response.status, 200)
  assert.equal(result.ok, true)
  assert.equal(result.value.config.targets[0].key, 'dsh')
  assert.equal(result.value.config.targets[0].remote, '/DSH备份/.dsh')
  assert.equal(result.value.config.targets.length, 3)
  assert.equal(Object.hasOwn(result.value.config.targets[0], 'excludes'), false)
  assert.ok(result.value.config.targets.slice(1).every(target => target.kind === 'workspace'))
  const persistedTargets = JSON.parse(await readFile(configPath, 'utf8')).targets
  assert.equal(persistedTargets[0].key, 'dsh')
  assert.equal(persistedTargets[0].remote, '/DSH备份/.dsh')
  assert.equal(Object.hasOwn(persistedTargets[0], 'excludes'), false)

  const persisted = JSON.parse(await readFile(configPath, 'utf8'))
  assert.equal(persisted.appKey, 'keep-key')
  assert.equal(persisted.appSecret, 'keep-secret')
  assert.equal(persisted.concurrency, 5)
  assert.equal(persisted.maxFileSizeMb, 1200)
  console.log('临时 RPC 迁移通过：目标更新、敏感排除生效、凭据与参数保留。')
} finally {
  if (server) await new Promise((r) => server.close(r))
  for (const [name, value] of Object.entries({
    WB_BAIDU_BACKUP_HOME: oldEnv.home,
    DSH_HOME: oldEnv.dshHome,
    BAIDU_BACKUP_WORKSPACE: oldEnv.workspace,
    BAIDU_BACKUP_PLUGIN_DIR: oldEnv.pluginDir,
  })) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  if (oldPlatform) Object.defineProperty(process, 'platform', oldPlatform)
  else delete process.platform
  await rm(temp, { recursive: true, force: true })
}
