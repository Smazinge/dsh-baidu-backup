// lib/client.js 的离线校验：模拟浏览器引导协议，确认模块面暴露 apply/inject，
// 并且 apply 会注册 locale 字典与 settings.section 槽位。
//
// 检查模块注册、API 地址和设置交互逻辑，不覆盖浏览器布局。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const SRC = new URL('../lib/client.js', import.meta.url)

/** 直接调用槽位组件，记录 JSX 元素与交互状态，仅用于离线逻辑测试。 */
function makeReact() {
  let cursor = 0
  const hooks = []
  let effects = []
  function sameDeps(a, b) {
    return a && b && a.length === b.length && a.every((item, i) => Object.is(item, b[i]))
  }
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(init) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = typeof init === 'function' ? init() : init
      return [hooks[index], (value) => {
        hooks[index] = typeof value === 'function' ? value(hooks[index]) : value
      }]
    },
    useEffect(fn, deps) {
      const index = cursor++
      const previous = hooks[index]
      if (sameDeps(previous?.deps, deps)) return
      effects.push(() => {
        previous?.cleanup?.()
        hooks[index] = { deps, cleanup: fn() }
      })
    },
    useCallback(fn, deps) {
      const index = cursor++
      if (!sameDeps(hooks[index]?.deps, deps)) hooks[index] = { deps, fn }
      return hooks[index].fn
    },
    useRef(v) {
      const index = cursor++
      return hooks[index] ??= { current: v }
    },
  }
  function render(component, props) {
    cursor = 0
    effects = []
    const tree = component(props)
    effects.forEach((effect) => effect())
    return tree
  }
  return { React, render }
}

/** 把 client.js 放进假的 window / document 环境里跑，返回 load() 的注册对象。 */
async function loadClient({ baseURI = 'http://127.0.0.1:3180/' } = {}) {
  const source = await readFile(SRC, 'utf8')
  const registrations = []
  const { React, render } = makeReact()

  const sandbox = {
    window: {
      __ModuleLoader__: {
        mode: 'boot',
        load(reg) {
          registrations.push(reg)
        },
        create() {},
      },
    },
    document: { baseURI },
    fetch: () => Promise.reject(new Error('offline')),
    URL,
    JSON,
    Math,
    Date,
    Number,
    String,
    Object,
    Array,
    Boolean,
    Error,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })

  assert.equal(registrations.length, 1, '应当只注册一个 client 模块')
  const reg = registrations[0]
  assert.equal(reg.id, 'dsh-baidu-backup', 'id 必须等于包名')
  assert.equal(typeof reg.factory, 'function', 'factory 必须是函数')

  const face = reg.factory((spec) => {
    if (spec === 'react') return React
    throw new Error(`unexpected require: ${spec}`)
  })
  return { face, sandbox, render }
}

const results = []
// 同步用例立即跑（后面的步骤依赖此时的共享桩状态）；
// 异步用例返回 promise，调用点必须 await，否则后面的点击会插到它未完成的 await 之前。
function check(name, fn) {
  const done = (err) => {
    results.push(err ? { name, ok: false, error: err } : { name, ok: true })
  }
  let out
  try {
    out = fn()
  } catch (err) {
    done(err)
    return undefined
  }
  if (out && typeof out.then === 'function') return out.then(() => done(null), done)
  done(null)
  return undefined
}

console.log('client.js —— 模块面')

const { face } = await loadClient()

check('暴露 apply 与 inject', () => {
  assert.equal(typeof face.apply, 'function')
  assert.ok(Array.isArray(face.inject))
  assert.equal(face.inject.slice().sort().join(','), 'locale,slots')
})

// ---- 造一个能记录注册的假 ctx，跑 apply ----

function makeCtx() {
  const log = { locale: [], slots: [], effects: [] }
  const ctx = {
    locale: {
      register(ns, dicts) {
        log.locale.push({ ns, dicts })
        return () => {}
      },
      bind(ns) {
        const dicts = log.locale.filter((d) => d.ns === ns).at(-1)?.dicts ?? { zh: {}, en: {} }
        const zh = dicts.zh ?? {}
        const en = dicts.en ?? {}
        return (key, vars) => {
          let text = zh[key] ?? en[key] ?? key
          if (vars) {
            for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{${k}}`, String(v))
          }
          return text
        }
      },
      getLocale: () => ({ active: 'zh' }),
    },
    slots: {
      inject(name, cb) {
        log.slots.push({ name, phase: 'inject' })
        return cb()
      },
      register(def, component) {
        log.slots.push({ name: def.name, phase: 'register', def, component })
        return () => {}
      },
    },
    effect(fn, label) {
      log.effects.push(label)
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
  }
  return { ctx, log }
}

console.log('client.js —— apply')

const { ctx, log } = makeCtx()
face.apply(ctx)

check('注册了 locale 字典（zh + en）', () => {
  assert.equal(log.locale.length, 1)
  assert.equal(log.locale[0].ns, 'dsh-baidu-backup')
  assert.ok(Object.keys(log.locale[0].dicts.zh).length > 20)
  assert.ok(Object.keys(log.locale[0].dicts.en).length > 20)
})

check('zh 与 en 的键集合完全一致', () => {
  const zhKeys = Object.keys(log.locale[0].dicts.zh).sort()
  const enKeys = Object.keys(log.locale[0].dicts.en).sort()
  assert.deepEqual(zhKeys, enKeys)
  assert.equal(log.locale[0].dicts.zh['account.available'], '可用剩余')
  assert.equal(log.locale[0].dicts.zh['account.free'], '免费容量')
  assert.equal(log.locale[0].dicts.en['account.available'], 'Available')
  assert.equal(log.locale[0].dicts.en['account.free'], 'Free quota')
})

check('注册到 settings.section，id=baidu-backup', () => {
  const reg = log.slots.find((s) => s.phase === 'register' && s.name === 'settings.section')
  assert.ok(reg, '必须注册 settings.section')
  assert.equal(reg.def.id, 'baidu-backup')
  assert.equal(reg.def.order, 70)
  assert.equal(reg.def.locale, 'dsh-baidu-backup')
  assert.equal(typeof reg.def.label, 'function')
  assert.equal(typeof reg.component, 'function')
})

check('label 走 locale（中文/英文都给得出）', () => {
  const reg = log.slots.find((s) => s.phase === 'register')
  assert.equal(reg.def.label(), '百度网盘备份')
  const { zh, en } = log.locale[0].dicts
  assert.equal(zh.title, '百度网盘备份')
  assert.equal(en['section.label'], 'Baidu Netdisk backup')
  assert.equal(en.title, 'Baidu Netdisk backup')
})

check('inject 返回 { api }，且 api 方法齐全', () => {
  const reg = log.slots.find((s) => s.phase === 'register')
  const injected = reg.def.inject()
  assert.ok(injected && injected.api)
  for (const fn of ['status', 'account', 'appCreds', 'saveAppCreds', 'clearAppCreds', 'saveConfig', 'startBackup', 'startPlan', 'cancel']) {
    assert.equal(typeof injected.api[fn], 'function', `api.${fn} 应为函数`)
  }
})

check('effect 都带名字（便于排障）', () => {
  assert.ok(log.effects.length >= 2)
  for (const label of log.effects) assert.equal(typeof label, 'string')
})

// ---- 反代子路径下的 API 前缀 ----

console.log('client.js —— API 前缀')

const { face: sub, sandbox: subBox } = await loadClient({ baseURI: 'http://127.0.0.1:3180/app/dsh/' })
const { ctx: ctx2, log: log2 } = makeCtx()
sub.apply(ctx2)
const reg2 = log2.slots.find((s) => s.phase === 'register')

// 通过替换沙箱里的 fetch 观察请求 URL（client.js 在 vm 上下文里跑，闭包看到的是沙箱全局）
const seen = []
subBox.fetch = (url) => {
  seen.push(url)
  return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{"ok":true}') })
}
const api2 = reg2.def.inject().api
await api2.status()
await api2.saveConfig({ enabled: true })

check('子路径部署时前缀跟随 document.baseURI', () => {
  assert.equal(seen.join(' | '), '/app/dsh/dsh-baidu-backup/status | /app/dsh/dsh-baidu-backup/config')
})

// ---- 按 API 契约验证设置交互 ----

function* elements(node) {
  if (!node || typeof node !== 'object') return
  yield node
  for (const child of node.children) yield* elements(child)
}

function content(node) {
  if (typeof node === 'string') return node
  return node?.children?.map(content).join('') ?? ''
}

const requests = []
let config = { enabled: true } // 旧安装不会返回 provider
const ui = await loadClient()
const mounted = makeCtx()
ui.face.apply(mounted.ctx)
const slot = mounted.log.slots.find((s) => s.phase === 'register')
const props = { ...slot.def.inject(), t: mounted.ctx.locale.bind(slot.def.locale) }
ui.sandbox.fetch = async (url, options) => {
  const route = url.split('/').at(-1)
  const body = options?.body ? JSON.parse(options.body) : null
  requests.push({ route, body, headers: options?.headers })
  let data
  if (route === 'config') {
    config = { ...config, ...body }
    data = { config }
  } else if (route === 'status') {
    data = {
      config,
      authorization: { authorized: true },
      appCredentials: { configured: true, clientId: 'my-app-key', secretSet: true, source: 'credentials' },
      targets: [{ key: 'space', local: 'H:\\DSH\\space' }],
    }
  } else if (route === 'account') {
    data = { provider: 'baidu', account: 'Baidu Account', quota: { used: 1, total: 8, available: 7, free: 2 }, accountError: 'Baidu account info warning' }
  } else {
    data = { ok: true }
  }
  return { ok: true, status: 200, text: async () => JSON.stringify(data) }
}

let tree
function draw() {
  tree = ui.render(slot.component, props)
}
function button(label) {
  return [...elements(tree)].find((node) => node.type.name === 'Button' && content(node) === label)
}
function switchControl() {
  return [...elements(tree)].find((node) => node.type.name === 'Switch')
}
async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
    draw()
  }
}

draw()
await settle()
check('百度专用：显示容量、工作区路径和部分失败', () => {
  assert.equal(switchControl().props.checked, true)
  assert.equal(button('立即备份').props.disabled, false)
  assert.match(content(tree), /当前网盘：百度网盘.*Baidu Account.*免费容量2 B.*Baidu account info warning/)
  assert.match(content(tree), /H:\\DSH\\space/)
  assert.ok([...elements(tree)].some((node) => node.props['aria-label'] === '百度网盘单文件上限（MB）'))
  assert.ok(![...elements(tree)].some((node) => node.type === 'select' && node.props['aria-label'] === '备份网盘'))
})

button('预演（不上传）').props.onClick()
await settle()
button('立即备份').props.onClick()
await settle()
await props.api.startBackup({ provider: 'baidu', localWorkspace: '../elsewhere', profile: 'light' })
check('运行与预演固定百度，接口过滤任何临时网盘和工作区覆盖', () => {
  const jobs = requests.filter(({ route }) => route === 'run' || route === 'plan')
  assert.deepEqual(jobs.map(({ route }) => route), ['plan', 'run', 'run'])
  // 前两次由设置页发起：可带百度专属参数，但绝不带 provider/localWorkspace
  for (const { body } of jobs.slice(0, 2)) {
    assert.equal('provider' in body, false)
    assert.equal('localWorkspace' in body, false)
  }
  // 直接调用底层 API：全部过滤，只剩显式 profile
  assert.deepEqual(jobs[2].body, { profile: 'light' })
})

const workspaceInput = () => [...elements(tree)].find((node) => node.props['aria-label'] === '工作区备份目录')
const baseFetch = ui.sandbox.fetch
let chosenPath = null
ui.sandbox.fetch = async (url, options) => url.endsWith('/workspace-picker')
  ? { ok: true, status: 200, text: async () => JSON.stringify({ path: chosenPath }) }
  : baseFetch(url, options)
const originalPath = workspaceInput().props.value
await button('浏览…').props.onClick()
await settle()
check('取消浏览保留原路径', () => assert.equal(workspaceInput().props.value, originalPath))
chosenPath = 'H:\\New Workspace'
const browsing = button('浏览…').props.onClick()
draw()
check('选择窗口打开时禁用重复浏览', () => assert.equal(button('浏览…').props.disabled, true))
await browsing
await settle()
check('选中的工作区路径回填为草稿', () => {
  assert.equal(workspaceInput().props.value, chosenPath)
  assert.notEqual(config.workspacePath, chosenPath)
})
check('工作区路径未保存时暂停备份与预演', () => {
  assert.equal(button('立即备份').props.disabled, true)
  assert.equal(button('预演（不上传）').props.disabled, true)
  assert.match(content(tree), /请先保存工作区路径/)
})
button('保存并生效').props.onClick()
await settle()
check('保存工作区路径后恢复操作', () => {
  const saved = requests.filter(({ route }) => route === 'config').at(-1)
  assert.equal(saved.body.workspacePath, 'H:\\New Workspace')
  assert.equal(saved.headers['x-dsh-backup-settings'], 'workspace')
  assert.equal(button('立即备份').props.disabled, false)
})

// ---- 应用凭证：未配置时阻塞运行、保存后解锁 ----

const appUi = await loadClient()
const appMounted = makeCtx()
appUi.face.apply(appMounted.ctx)
const appSlot = appMounted.log.slots.find((s) => s.phase === 'register')
const appProps = { ...appSlot.def.inject(), t: appMounted.ctx.locale.bind(appSlot.def.locale) }
let appCfg = { enabled: true }
let appState = { configured: false, clientId: null, secretSet: false, source: null }
const appRequests = []
appUi.sandbox.fetch = async (url, options) => {
  const route = url.split('/').at(-1)
  const body = options?.body ? JSON.parse(options.body) : null
  appRequests.push({ route, body })
  let data
  if (route === 'status') {
    data = { config: appCfg, authorization: { authorized: true }, appCredentials: appState, targets: [{ key: 'space', local: 'H:\\DSH\\space' }] }
  } else if (route === 'account') {
    data = { provider: 'baidu', account: 'Baidu Account', quota: { used: 1, total: 8, available: 7, free: 2 } }
  } else if (route === 'app-creds') {
    if (body) {
      if (!body.clientId || !body.clientSecret) {
        return { ok: false, status: 400, text: async () => JSON.stringify({ ok: false, error: '应用凭证不完整' }) }
      }
      appState = { configured: true, clientId: body.clientId, secretSet: true, source: 'file' }
      data = { ok: true, app: appState }
    } else {
      data = { ok: true, app: appState }
    }
  } else if (route === 'clear') {
    appState = { configured: false, clientId: null, secretSet: false, source: null }
    data = { ok: true, app: appState }
  } else {
    data = { ok: true }
  }
  return { ok: true, status: 200, text: async () => JSON.stringify(data) }
}

let appTree
function appDraw() {
  appTree = appUi.render(appSlot.component, appProps)
}
function appButton(label) {
  return [...elements(appTree)].find((node) => node.type.name === 'Button' && content(node) === label)
}
function appInput(aria) {
  return [...elements(appTree)].find((node) => node.props && node.props['aria-label'] === aria)
}
async function appSettle() {
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
    appDraw()
  }
}

appDraw()
await appSettle()

check('未配置应用凭证时显示凭证卡片并禁用备份', () => {
  assert.match(content(appTree), /应用凭证（AppKey）/)
  assert.match(content(appTree), /未配置/)
  assert.match(content(appTree), /先填写应用凭证/)
  assert.equal(appButton('立即备份').props.disabled, true)
  assert.equal(appInput('AppKey（API Key）').props.value, '')
})

check('两项都填才允许保存，且 SecretKey 输入是 password', () => {
  appInput('AppKey（API Key）').props.onChange({ target: { value: 'only-key' } })
  appDraw()
  appButton('保存凭证').props.onClick()
  appDraw()
  assert.match(content(appTree), /AppKey 与 SecretKey 都要填/)
  assert.equal(appInput('SecretKey（应用密钥）').props.type, 'password')
  assert.equal(appRequests.filter((r) => r.route === 'app-creds' && r.body).length, 0)
})

await check('保存凭证后回到已配置并解锁备份', async () => {
  appInput('AppKey（API Key）').props.onChange({ target: { value: 'client-key' } })
  appDraw()
  appInput('SecretKey（应用密钥）').props.onChange({ target: { value: 'client-secret' } })
  appDraw()
  appButton('保存凭证').props.onClick()
  await appSettle()
  const saved = appRequests.filter((r) => r.route === 'app-creds' && r.body).at(-1)
  assert.deepEqual(saved.body, { clientId: 'client-key', clientSecret: 'client-secret' })
  assert.equal(appState.configured, true)
  assert.match(content(appTree), /已配置/)
  assert.equal(appButton('立即备份').props.disabled, false)
})

await check('清除凭证又回到阻塞状态', async () => {
  appButton('清除凭证').props.onClick()
  await appSettle()
  assert.equal(appState.configured, false)
  assert.match(content(appTree), /未配置/)
  assert.equal(appButton('立即备份').props.disabled, true)
})

// ---- 凭证告警：应用凭证丢失 + 授权将到期 ----

const warnUi = await loadClient()
const warnMounted = makeCtx()
warnUi.face.apply(warnMounted.ctx)
const warnSlot = warnMounted.log.slots.find((s) => s.phase === 'register')
const warnProps = { ...warnSlot.def.inject(), t: warnMounted.ctx.locale.bind(warnSlot.def.locale) }
let warnWarnings = [
  { code: 'app-missing', severity: 'error' },
  { code: 'token-expiring', severity: 'warn', daysLeft: 5 },
]
warnUi.sandbox.fetch = async (url) => {
  const route = url.split('/').at(-1)
  let data
  if (route === 'status') {
    data = {
      config: { enabled: true },
      authorization: { authorized: true, account: 'Baidu Account' },
      appCredentials: { configured: false, clientId: null, secretSet: false, source: null },
      credentialWarnings: warnWarnings,
      token: { present: true, expiresAt: Date.UTC(2026, 11, 28, 1, 27, 56), hasRefreshToken: true, daysLeft: 5 },
      targets: [{ key: 'space', local: 'H:\\DSH\\space' }],
    }
  } else if (route === 'account') {
    data = { provider: 'baidu', account: 'Baidu Account', quota: { used: 1, total: 8, available: 7, free: 2 } }
  } else {
    data = { ok: true }
  }
  return { ok: true, status: 200, text: async () => JSON.stringify(data) }
}
let warnTree
function warnDraw() {
  warnTree = warnUi.render(warnSlot.component, warnProps)
}
async function warnSettle() {
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
    warnDraw()
  }
}

warnDraw()
await warnSettle()

check('应用凭证丢失但授权仍在时给出红字告警', () => {
  assert.match(content(warnTree), /应用凭证已在本机丢失/)
})

check('显示授权到期日与剩余天数', () => {
  // 到期时间以 fmtWhen 呈现（本地日期），这里只校验「授权到期」这行确实渲染出来
  assert.match(content(warnTree), /授权到期/)
})

check('临近到期时给出续期提醒', () => {
  assert.match(content(warnTree), /天后到期/)
})

await await check('授权过期时转为过期文案', async () => {
  warnWarnings = [{ code: 'token-expired', severity: 'error' }]
  // 改桩之后必须真的再拉一次 /status，光重渲染拿不到新告警。
  const refreshBtn = [...elements(warnTree)].find((node) => node.type.name === 'Button' && content(node) === '刷新')
  refreshBtn.props.onClick()
  await warnSettle()
  assert.match(content(warnTree), /授权已过期/)
  assert.doesNotMatch(content(warnTree), /天后到期/)
})

// ---- 内置教程：应用凭证获取引导 ----

const guideUi = await loadClient()
const guideMounted = makeCtx()
guideUi.face.apply(guideMounted.ctx)
const guideSlot = guideMounted.log.slots.find((s) => s.phase === 'register')
const guideProps = { ...guideSlot.def.inject(), t: guideMounted.ctx.locale.bind(guideSlot.def.locale) }
guideUi.sandbox.fetch = async (url) => {
  const route = url.split('/').at(-1)
  let data
  if (route === 'status') {
    data = {
      config: { enabled: true },
      authorization: { authorized: false },
      appCredentials: { configured: false, clientId: null, secretSet: false, source: null },
      targets: [{ key: 'space', local: 'H:\\DSH\\space' }],
    }
  } else {
    data = { ok: true }
  }
  return { ok: true, status: 200, text: async () => JSON.stringify(data) }
}
let guideTree
function guideDraw() {
  guideTree = guideUi.render(guideSlot.component, guideProps)
}
function guideButton(label) {
  return [...elements(guideTree)].find((node) => node.type.name === 'Button' && content(node) === label)
}
async function guideSettle() {
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
    guideDraw()
  }
}

guideDraw()
await guideSettle()

check('教程默认折叠，只露标题与摘要', () => {
  assert.match(content(guideTree), /怎么拿到 AppKey 与 SecretKey/)
  assert.match(content(guideTree), /约 3～5 分钟/)
  assert.equal(guideButton('查看图文教程').props['aria-expanded'], false)
  // 折叠态不能出现任何步骤正文（step2Body 与文档指引都是展开后才有的）
  assert.doesNotMatch(content(guideTree), /首次进入控制台会要求认证/)
  assert.doesNotMatch(content(guideTree), /docs\/APP-SETUP\.md/)
})

check('点开后按顺序列出六步、三个入口和文档指引', () => {
  guideButton('查看图文教程').props.onClick()
  guideDraw()
  const text = content(guideTree)
  const markers = [
    '用要备份的账号登录开放平台',
    '进入控制台并完成开发者认证',
    '点「创建应用」',
    '选对「应用用途」，这步决定要不要审核',
    '在应用详情页复制两个值',
    '回调地址留空，权限不用额外申请',
  ]
  let cursor = -1
  for (const marker of markers) {
    const at = text.indexOf(marker)
    assert.ok(at > cursor, `步骤顺序错乱：${marker}`)
    cursor = at
  }
  assert.match(text, /个人使用/)
  assert.match(text, /最多授权 10 个用户/)
  assert.match(text, /basic,netdisk/)
  assert.match(text, /docs\/APP-SETUP\.md/)
  assert.equal(guideButton('收起教程').props['aria-expanded'], true)
  const urls = [...elements(guideTree)].filter((node) => node.type === 'a').map((node) => node.props.href)
  assert.deepEqual(urls, [
    'https://pan.baidu.com/union',
    'https://pan.baidu.com/union/console/applist',
    'https://pan.baidu.com/union/doc',
  ])
  // 外链必须带 rel，避免在桌面壳里拿到 opener
  const rels = [...elements(guideTree)].filter((node) => node.type === 'a').map((node) => node.props.rel)
  assert.deepEqual(rels, ['noreferrer noopener', 'noreferrer noopener', 'noreferrer noopener'])
})

check('再点一次收起，正文全部移除', () => {
  guideButton('收起教程').props.onClick()
  guideDraw()
  assert.equal(guideButton('查看图文教程').props['aria-expanded'], false)
  assert.doesNotMatch(content(guideTree), /首次进入控制台会要求认证/)
  assert.doesNotMatch(content(guideTree), /docs\/APP-SETUP\.md/)
})

// ---- 汇总 ----

let failed = 0
for (const r of results) {
  if (r.ok) console.log(`  ✓ ${r.name}`)
  else {
    failed += 1
    console.log(`  ✗ ${r.name}`)
    console.log(`      ${r.error?.message ?? r.error}`)
  }
}
console.log(`\n${results.length - failed} 项通过，${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)