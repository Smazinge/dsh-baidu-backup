// 客户端模块加载模拟：还原 window.__ModuleLoader__.load 契约，
// 验证 factory 返回 inject/apply、apply 注册 settings.section 且 label 可求值。
// 不渲染 React（真实宿主才渲染），只验证注册契约与槽位参数。
import fs from 'node:fs'
import vm from 'node:vm'

const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const registered = []
const injected = []
let loaded = null

// 最小 React 桩：只需 createElement 与 hooks 存在，不真正渲染。
const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (v) => ({ current: v }),
}

const sandbox = {
  window: {
    __ModuleLoader__: {
      load({ id, factory }) {
        loaded = { id, factory }
      },
    },
  },
  document: { documentElement: { lang: 'zh-CN' } },
  localStorage: { getItem: () => null, setItem: () => {} },
  fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }),
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: (fn) => 0,
  clearTimeout: () => {},
  console,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(code, sandbox, { filename: 'client.js' })

let pass = 0
let fail = 0
const check = (name, cond, detail) => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`) }
  else { fail += 1; console.log(`  ✗ ${name}`, detail ?? '') }
}

console.log('== 模块契约 ==')
check('调用了 __ModuleLoader__.load', loaded !== null)
check('模块 id 正确', loaded?.id === 'dsh-baidu-backup', loaded?.id)

console.log('== factory 导出 ==')
const requireStub = (name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require: ${name}`)
}
const exportsObj = loaded.factory(requireStub)
check('factory 返回对象', exportsObj && typeof exportsObj === 'object')
check('inject 含 slots', Array.isArray(exportsObj.inject) && exportsObj.inject.includes('slots'), JSON.stringify(exportsObj.inject))
check('apply 是函数', typeof exportsObj.apply === 'function')

console.log('== 槽位注册 ==')
const ctx = {
  slots: {
    inject(key, cb) { injected.push(key); return cb() },
    register(options, component) {
      registered.push({ options, component })
      return () => {}
    },
  },
}
exportsObj.apply(ctx)
check('inject 了 settings.section', injected.includes('settings.section'), JSON.stringify(injected))
check('注册了 1 个槽位', registered.length === 1, `实际 ${registered.length}`)

const reg = registered[0]
check('槽位名 settings.section', reg?.options?.name === 'settings.section')
check('槽位 id dsh-baidu-backup', reg?.options?.id === 'dsh-baidu-backup')
check('order 是数字', typeof reg?.options?.order === 'number')
check('label 是 thunk', typeof reg?.options?.label === 'function')
check('label 求值为「百度备份」', reg?.options?.label() === '百度备份', reg?.options?.label())
check('组件是函数', typeof reg?.component === 'function')

console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
if (fail > 0) process.exitCode = 1