// 客户端：点一次「开始备份」必须马上有反馈。
//
// 旧实现把 backup.run 的返回丢掉了：宿主说「已在运行」时面板一声不吭，
// 用户只能再点一次；而且快照没更新时面板还停在「空闲」，看着像没点上。
// 这里断言：宿主给的原因必须显示出来。
import fs from 'node:fs'
import vm from 'node:vm'
import assert from 'node:assert/strict'

// BB_CLIENT_PATH 可指向旧版 client.js，用来验证这个回归确实抓得住旧行为
const clientPath = process.env.BB_CLIENT_PATH || new URL('../client.js', import.meta.url)
const code = fs.readFileSync(clientPath, 'utf8')

const hooks = []
const writes = []
let cursor = 0

// 最小 React 桩：按 hook 位置保留状态，能连续渲染两次
const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (init) => {
    const index = cursor++
    if (index < hooks.length) {
      const value = hooks[index]
      return [value, (next) => {
        const v = typeof next === 'function' ? next(hooks[index]) : next
        hooks[index] = v
        writes.push(v)
      }]
    }
    const value = typeof init === 'function' ? init() : init
    hooks.push(value)
    return [value, (next) => {
      const v = typeof next === 'function' ? next(hooks[index]) : next
      hooks[index] = v
      writes.push(v)
    }]
  },
  useEffect: (fn) => { fn() },
  useCallback: (fn) => fn,
  useRef: (v) => ({ current: v }),
}

const calls = []
const replies = {
  'settings.read': {
    config: { appKey: '', appSecret: '', targets: [], backupMode: 'light', schedule: { enabled: false, intervalHours: 72, nextAt: 0 } },
    token: { present: false, daysLeft: null },
  },
  'backup.status': { authorized: true, name: 'tester', used: 0, total: 0 },
  'backup.job': null,
  'backup.run': { started: false, reason: '已有备份任务在运行' },
}

const sandbox = {
  window: { __ModuleLoader__: { load: (spec) => { sandbox.__loaded = spec } } },
  document: { documentElement: { lang: 'zh-CN' } },
  localStorage: { getItem: () => null, setItem: () => {} },
  fetch: async (url) => {
    const method = String(url).split('/rpc/')[1]
    calls.push(method)
    return { ok: true, status: 200, json: async () => ({ ok: true, value: replies[method] ?? {} }) }
  },
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: () => 0,
  clearTimeout: () => {},
  open: () => null,
  console,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(code, sandbox, { filename: 'client.js' })

const exportsObj = sandbox.__loaded.factory((name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require: ${name}`)
})
let panel = null
exportsObj.apply({
  slots: {
    inject(key, cb) { return cb() },
    register(options, component) { panel = component; return () => {} },
  },
})
assert.equal(typeof panel, 'function', '面板组件未注册')

const render = () => { cursor = 0; return panel() }
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

await tick()
render()          // 首帧：副作用里发起 settings.read 等读取
await tick()      // 等读取落定
const tree = render()

// 在树里找「开始备份」按钮（面板里的 Btn/Section 是函数组件，要展开）
const found = []
const flat = (list) => [].concat(list || []).flatMap((c) => (Array.isArray(c) ? flat(c) : [c]))
const walk = (node, depth = 0) => {
  if (!node || typeof node !== 'object' || depth > 16) return
  if (typeof node.type === 'function') {
    walk(node.type({ ...node.props, children: flat(node.children) }), depth + 1)
    return
  }
  if (node.type === 'button') {
    const text = flat(node.children).filter((c) => typeof c === 'string').join('')
    if (text.includes('开始备份')) found.push(node)
  }
  for (const child of flat(node.children)) walk(child, depth + 1)
}
walk(tree)
assert.equal(found.length, 1, `应找到 1 个「开始备份」按钮，实际 ${found.length}`)
const button = found[0]

await button.props.onClick()
await tick()

assert.ok(calls.includes('backup.run'), '点击应发出 backup.run')
const reasonShown = writes.some((v) => v && typeof v === 'object' && v.kind === 'err' && String(v.text).includes('已有备份任务在运行'))
assert.ok(reasonShown, '宿主给的原因必须显示出来，不能静默无反应')

console.log('客户端开始备份反馈回归通过：宿主原因已显示，backup.run 已发出。')
