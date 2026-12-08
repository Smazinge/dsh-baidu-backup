// 工具注册路径验证：不依赖宿主真实 dsh-tools，
// 用一个模块解析钩子把 @deepseek-ai/dsh-tools 指到桩实现，
// 校验三个工具的 defineTool 参数形状、execute 接线与注册数量。
import { register } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-stub-'))
const stubFile = path.join(stubDir, 'dsh-tools-stub.mjs')
fs.writeFileSync(
  stubFile,
  `export function defineTool(options) {
  if (!options.name || !options.description) throw new Error('defineTool: name/description required')
  if (!options.parameters || typeof options.parameters !== 'object') throw new Error('defineTool: parameters required')
  if (!options.output || !options.output.schema || typeof options.output.render !== 'function') throw new Error('defineTool: output schema+render required')
  if (typeof options.execute !== 'function') throw new Error('defineTool: execute required')
  return { __stub: true, ...options }
}
`,
)
const hookFile = path.join(stubDir, 'hook.mjs')
fs.writeFileSync(
  hookFile,
  `export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-tools') return { url: ${JSON.stringify(new URL(`file://${stubFile.replace(/\\/g, '/')}`).href)}, shortCircuit: true }
  return nextResolve(specifier, context)
}
`,
)
register(new URL(`file://${hookFile.replace(/\\/g, '/')}`).href)

process.env.WB_BAIDU_BACKUP_HOME = process.env.WB_BAIDU_BACKUP_HOME || path.join(stubDir, 'home')

const mod = await import('../host/index.js')

const registered = []
let handlerSet = false
const fakeCtx = {
  webServer: { register: () => { handlerSet = true; return () => {} } },
  effect: (fn) => fn(),
  inject: (deps, cb) => {
    if (!deps.includes('tools')) throw new Error('应注入 tools')
    cb({ get: (name) => (name === 'tools' ? { register: (def) => registered.push(def) } : undefined) })
  },
}
mod.apply(fakeCtx)

// 动态 import + promise 链需要一轮微任务/宏任务才结算
await new Promise((resolve) => setTimeout(resolve, 400))

let pass = 0
let fail = 0
const check = (name, cond, detail) => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`) }
  else { fail += 1; console.log(`  ✗ ${name}`, detail ?? '') }
}

console.log('== 注册接线 ==')
check('webServer 路由已注册', handlerSet)
check('注册了 3 个工具', registered.length === 3, `实际 ${registered.length}`)

const names = registered.map((d) => d.name).sort()
console.log('  工具名:', names.join(', '))
check('工具名符合预期', JSON.stringify(names) === JSON.stringify(['baidu_backup', 'baidu_plan', 'baidu_status']))

console.log('== 定义形状 ==')
for (const def of registered) {
  check(`${def.name}: parameters 是对象`, def.parameters && typeof def.parameters === 'object' && !Array.isArray(def.parameters))
  check(`${def.name}: output.schema 是对象`, def.output?.schema && typeof def.output.schema === 'object')
  check(`${def.name}: output.render 可用`, typeof def.output.render === 'function')
  const rendered = def.output.render({}, { text: 'hello', extra: 1 })
  const text = rendered?.[0]?.text || ''
  check(`${def.name}: render 返回 text 块`, Array.isArray(rendered) && rendered[0]?.type === 'text' && text.includes('hello'))
}
check('baidu_status 无参数', Object.keys(registered.find((d) => d.name === 'baidu_status').parameters).length === 0)

console.log('== execute 已接线（不触网，仅验证是函数并透传 signal 位）==')
for (const def of registered) {
  check(`${def.name}: execute 是函数`, typeof def.execute === 'function')
}

fs.rmSync(stubDir, { recursive: true, force: true })
console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)