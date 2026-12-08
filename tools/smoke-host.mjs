// 端到端冒烟：把 host/index.js 的 rpcHandler 挂到真实 http 服务上，
// 用真实 HTTP 请求验证方法分发、鉴权头、参数传递与错误语义。
// 测试数据目录走临时目录，绝不碰真实 token。
import http from 'node:http'

process.env.WB_BAIDU_BACKUP_HOME = process.env.WB_BAIDU_BACKUP_HOME || '/tmp/bb-smoke'

const mod = await import('../host/index.js')

let handler
const fakeCtx = {
  webServer: {
    register(opts) {
      handler = opts.handler
      return () => {}
    },
  },
  effect(fn) {
    return fn()
  },
  inject(_deps, cb) {
    // 不提供 tools：验证工具缺席时面板路由仍可用
  },
}
mod.apply(fakeCtx)
if (typeof handler !== 'function') throw new Error('rpcHandler 未注册')

const server = http.createServer((req, res) => {
  handler(req, res).catch((err) => {
    res.writeHead(500).end(String(err))
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

async function call(method, body = {}, { header = true, host = `127.0.0.1:${port}` } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/dsh-baidu-backup/rpc/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(header ? { 'x-dsh-baidu-backup': '1' } : {}),
      host,
    },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

let pass = 0
let fail = 0
function check(name, cond, detail) {
  if (cond) {
    pass += 1
    console.log(`  ✓ ${name}`)
  } else {
    fail += 1
    console.log(`  ✗ ${name}`, detail ?? '')
  }
}

console.log('== settings.read ==')
const read = await call('settings.read')
check('200 + ok', read.status === 200 && read.json?.ok === true, JSON.stringify(read.json).slice(0, 200))
check('返回 config 与 token', Boolean(read.json?.value?.config) && Boolean(read.json?.value?.token))
check('secret 不外泄', !JSON.stringify(read.json).includes('appSecret":'), '')

console.log('== 鉴权头 ==')
const noHeader = await call('settings.read', {}, { header: false })
check('缺自定义头 → 403', noHeader.status === 403, JSON.stringify(noHeader.json))

console.log('== 方法白名单 ==')
const unknown = await call('no.such.method')
check('未知方法 → 404', unknown.status === 404, JSON.stringify(unknown.json))

console.log('== 写配置 ==')
const setApp = await call('settings.setApp', { appKey: 'test-key', appSecret: 'test-secret' })
check('setApp ok', setApp.json?.ok === true, JSON.stringify(setApp.json))
check('回显 appKey', setApp.json?.value?.config?.appKey === 'test-key')
check('只回 appSecretSet 不回明文', setApp.json?.value?.config?.appSecretSet === true && !JSON.stringify(setApp.json).includes('test-secret'))

console.log('== 目标写入 ==')
const setTargets = await call('settings.setTargets', {
  targets: [{ key: 'demo', label: '演示', local: '/tmp/bb-demo', remote: '/WB备份/demo', excludes: ['node_modules'] }],
})
check('setTargets ok', setTargets.json?.ok === true, JSON.stringify(setTargets.json))
check('目标已保存', setTargets.json?.value?.config?.targets?.some((target) => target.key === 'demo'))

console.log('== 参数写入 ==')
const setOpts = await call('settings.setOptions', { concurrency: 3, maxFileSizeMb: 100 })
check('setOptions ok', setOpts.json?.value?.config?.concurrency === 3)

console.log('== 无授权时的错误语义 ==')
const st = await call('backup.status')
check('status 不抛 500', st.status === 200)
check('未授权标记', st.json?.value?.authorized === false, JSON.stringify(st.json))
const planRes = await call('backup.plan')
check('plan 失败但 200 且 ok:false', planRes.status === 200 && planRes.json?.ok === false, JSON.stringify(planRes.json))
check('plan 给出可读错误', /授权|凭证/.test(planRes.json?.error || ''), planRes.json?.error)

console.log('== 控制指令校验 ==')
const badCtl = await call('backup.control', { action: 'nope' })
check('非法 action 被拒', badCtl.json?.ok === false, JSON.stringify(badCtl.json))

console.log('== job 快照 ==')
const job = await call('backup.job')
check('job ok', job.json?.ok === true)

server.close()
console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
if (fail > 0) process.exitCode = 1
