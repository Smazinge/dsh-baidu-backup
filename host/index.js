// 百度网盘备份 · DeepSeekRuntime 宿主半身。
//
// 两件事：
// 1) 注册面板的 JSON-RPC 路由 POST /dsh-baidu-backup/rpc/<method>，
//    供 Web 设置页里的「百度备份」分区读写配置、授权、预演、备份、看进度。
// 2) 注册三个 agent 工具（baidu_status / baidu_plan / baidu_backup），
//    让模型在对话里也能做同样的事。工具注册用动态 import + try/catch，
//    即便某个宿主线没有 dsh-tools，面板与路由照常工作。
//
// 编排逻辑全部复用 ./run.mjs 与 ./settings.mjs（与 CLI / MCP 同一份），
// 这里只做「协议适配 + 安全边界 + 任务生命周期」，不重写业务逻辑。
//
// 安全边界：HTTP 认证、Host/Origin 围栏由 WebServer 在路由分发前统一处理；
// 插件只实施方法白名单与业务参数校验。

import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { jobSnapshot, plan, status, invalidateStatusCache, backup, runScheduledBackup, jobIsLive, recoverInterruptedJob } from './run.mjs'
import { clearControl, setWorkspaceLister, writeJob } from './engine/connector/store.mjs'
import * as settings from './settings.mjs'

const PREFIX = '/dsh-baidu-backup'

/** 惰性读取宿主工作区注册表：硬注入拿不到时仍能兜底，缺服务时列表为空、功能自动降级。 */
let registryRef = undefined
function registryRows() {
  const reg = registryRef
  if (!reg || typeof reg.list !== 'function') return []
  try {
    return (reg.list() || []).map((w) => ({
      workspaceId: String(w.id || w.workspaceId || ''),
      title: String(w.title || w.name || ''),
      local: String(w.local || w.path || ''),
    }))
  } catch { return [] }
}

/** 面板路由依赖 WebServer；workspaceRegistry 是 DSH 核心服务，用于「勾选工作区」。 */
export const inject = ['webServer', 'workspaceRegistry']

const OPS = {
  'settings.read': () => settings.readSettings(),
  'settings.setApp': (p) => settings.setApp(p),
  'settings.setTargets': (p) => settings.setTargets(p),
  'settings.addWorkspace': (p) => settings.addWorkspaceTarget(p),
  'workspaces.list': () => settings.workspacesList(),
  'settings.setOptions': (p) => settings.setOptions(p),
  'auth.start': () => settings.authStart(),
  'auth.poll': async (p) => {
    const r = await settings.authPoll(p)
    // 授权刚落盘时立刻作废状态缓存，面板下一次读取即为最新授权态
    if (r && r.pending === false) invalidateStatusCache()
    return r
  },
  'auth.clear': async () => { const r = await settings.authClear(); invalidateStatusCache(); return r },
  'backup.status': (p) => status({ fresh: Boolean(p?.fresh) }),
  'backup.plan': (p) => plan(p),
  'backup.plan.start': (p) => startPlan(p),
  'backup.plan.result': () => planState,
  'backup.job': () => jobSnapshot(),
  'backup.control': (p) => settings.control(p?.action),
  'schedule.save': (p) => settings.setSchedule(p),
  'fs.listDirs': (p) => settings.listDirectories(p),
  'backup.run': (p) => startBackup(p),
}

// 面板触发的备份是长任务：立即返回 started，前端轮询 backup.job 看进度。
let running = false
// 预演可能耗时数分钟（远端列举），放到后台跑，面板立即拿到响应
let planState = { running: false, startedAt: 0, phase: '', result: null, error: null, progress: null }

function startPlan(args = {}) {
  if (planState.running) return { started: false, reason: '预演进行中' }
  const startedAt = Date.now()
  planState = { running: true, startedAt, phase: '扫描本地目录…', result: null, error: null, progress: null }
  const timer = setInterval(() => {
    const elapsed = Math.round((Date.now() - startedAt) / 1000)
    if (!planState.progress) planState.phase = `扫描本地目录…${elapsed}s`
    else planState.phase = `列举远端：${planState.progress.files || 0} 个文件 / ${planState.progress.dirs || 0} 个目录 · ${elapsed}s`
  }, 1000)
  void plan(args, { onProgress: (progress) => {
    planState.progress = progress
    const retry = progress.retryReason ? `；重试 ${progress.retries || 1} 次：${progress.retryReason}` : ''
    planState.phase = `列举远端：${progress.files || 0} 个文件 / ${progress.dirs || 0} 个目录${retry}`
  } })
    .then((result) => { planState.result = result; planState.phase = '完成'; planState.progress = null })
    .catch((err) => { planState.error = err?.message || String(err); planState.phase = '失败' })
    .finally(() => { clearInterval(timer); planState.running = false })
  return { started: true }
}

async function startBackup(args = {}) {
  if (running) return { started: false, reason: '已有备份任务在运行' }
  // 重启后 job.json 可能残留 running:true（旧进程已不在），不能因此拒绝启动
  await recoverInterruptedJob()
  const snapshot = await jobSnapshot()
  if (jobIsLive(snapshot)) return { started: false, reason: '检测到已有备份任务在运行' }
  // 清掉上一次残留的暂停/停止指令，否则新任务一开始就会被判为取消
  await clearControl().catch(() => {})
  running = true
  // 先把「运行中」写进 job.json 再应答。
  // 面板收到应答后立刻读 job.json：若此时文件还是上一次任务的快照，面板会显示
  // 「空闲」，用户看着像没点上，再点一次才看到运行——这就是「开始备份要点两次」。
  const marker = {
    running: true,
    pid: process.pid,
    trigger: args.trigger || 'panel',
    targetLabel: '',
    targetKeys: [],
    startedAt: Date.now(),
    finishedAt: 0,
    phase: '准备中',
    current: '',
    totalFiles: 0,
    doneFiles: 0,
    skipped: 0,
    planBytes: 0,
    uploadedBytes: 0,
    failed: 0,
    vanished: 0,
    rate: 0,
    etaSeconds: null,
    paused: false,
    stopping: false,
    pausedAt: 0,
    resumedCount: 0,
    result: null,
    error: null,
  }
  await writeJob(marker).catch(() => {})
  // 故意不 await：让 HTTP 立即返回，任务在后台跑到 quiescence。
  void backup({ ...args, trigger: 'panel' })
    .catch(async (err) => {
      // backup() 内部已把失败写进 job.json；这里只兜底 panic 级异常。
      console.error('[baidu-backup] 后台备份异常:', err?.stack || err)
      await finishUnstarted(err)
    })
    .finally(() => {
      running = false
    })
  return { started: true, job: marker }
}

/**
 * 任务崩在 reporter 建立之前、没留下终态时补一条终态，
 * 否则面板会永远停在「运行中」，下一次启动还会被判成「已有任务在运行」。
 */
async function finishUnstarted(err) {
  const cur = await jobSnapshot().catch(() => null)
  if (!cur?.running) return
  await writeJob({
    ...cur,
    running: false,
    stopping: false,
    paused: false,
    finishedAt: Date.now(),
    phase: '失败',
    error: String(err?.message || err),
  }).catch(() => {})
}

function writeJson(res, code, body) {
  const text = JSON.stringify(body)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 256 * 1024) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return parsed && typeof parsed === 'object' ? parsed : {}
}

/** 统一的 RPC handler：POST /dsh-baidu-backup/rpc/<method>。 */
async function rpcHandler(req, res) {
  try {
    const url = new URL(req.url || '/', 'http://dsh')
    const marker = '/rpc/'
    const at = url.pathname.indexOf(marker)
    const method = at < 0 ? '' : url.pathname.slice(at + marker.length)
    if (!Object.hasOwn(OPS, method)) return writeJson(res, 404, { ok: false, error: `unknown method: ${method}` })
    if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'POST only' })

    const params = await readBody(req)
    const value = await OPS[method](params)
    return writeJson(res, 200, { ok: true, value })
  } catch (err) {
    return writeJson(res, 200, { ok: false, error: err?.message || String(err) })
  }
}

/**
 * 注册三个 agent 工具。dsh-tools 是**可选**依赖：解析失败或 tools 服务缺席都只跳过工具，
 * 面板永远可用——所以这里用动态 import，绝不让它拖垮模块加载。
 */
function registerTools(ctx) {
  ctx.inject(['tools'], (scope) => {
    const tools = scope.get('tools')
    if (tools === undefined || typeof tools.register !== 'function') return
    import('@deepseek-ai/dsh-tools')
      .then(({ defineTool }) => {
        try {
          registerDefinitions(tools, defineTool)
        } catch (err) {
          console.warn('[baidu-backup] agent 工具注册失败（面板不受影响）:', err?.message || err)
        }
      })
      .catch(() => {
        console.warn('[baidu-backup] dsh-tools 不可解析，跳过 agent 工具注册（面板仍可用）')
      })
  })
}

function registerDefinitions(tools, defineTool) {
  const asText = (value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

  tools.register(defineTool({
    name: 'baidu_status',
    description: '查看百度网盘账号、容量与授权剩余天数，用于确认备份插件的当前配置状态。',
    parameters: {},
    output: { schema: { type: 'object' }, render: (_a, v) => asText(v) },
    async execute() {
      return status()
    },
  }))

  tools.register(defineTool({
    name: 'baidu_plan',
    description: '预演一次备份且不上传：扫描本地并比对百度网盘远端，报告要传多少文件与字节、多少已同步可跳过。跑大备份前先看工作量。',
    parameters: {
      targets: { type: 'array', items: { type: 'string' }, description: '要预演的目标 key，省略为全部。' },
    },
    output: { schema: { type: 'object' }, render: (_a, v) => asText(v) },
    async execute(args) {
      return plan(args || {})
    },
  }))

  tools.register(defineTool({
    name: 'baidu_backup',
    description: '把本地目录增量备份到百度网盘（同名同尺寸跳过）。首次跑大目录耗时较长。执行前先用 baidu_plan 看工作量。',
    parameters: {
      targets: { type: 'array', items: { type: 'string' }, description: '要备份的目标 key，省略为全部。' },
      concurrency: { type: 'integer', description: '并行上传文件数，默认取配置（6）。网络差调小到 2~3。' },
      maxFileSizeMb: { type: 'integer', description: '单文件上限 MB，默认 3900（百度 4GB 分片硬约束）。' },
    },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: v?.text || JSON.stringify(v, null, 2) }],
    },
    async execute(args, exec) {
      return backup({ ...(args || {}), trigger: 'agent', signal: exec?.signal })
    },
  }))
}

export function apply(ctx) {
  // 工作区注册表：优先用硬注入，其次 ctx.get 兜底（服务延后激活时也能拿到）。
  registryRef = (ctx.workspaceRegistry && typeof ctx.workspaceRegistry.list === 'function')
    ? ctx.workspaceRegistry
    : (ctx.get ? ctx.get('workspaceRegistry') : undefined)
  setWorkspaceLister(registryRows)

  // 启动标记：文件出现即证明宿主半身已加载
  try {
    writeFileSync(join(homedir(), '.dsh', 'baidu-backup-startup.json'), JSON.stringify({ at: Date.now(), pid: process.pid }))
  } catch { /* 标记失败不影响加载 */ }
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler: (req, res) => rpcHandler(req, res) }),
    'baidu-backup: rpc routes',
  )
  // 插件加载时把上次异常退出遗留的「运行中」状态改成已中断，面板才不会卡住
  void recoverInterruptedJob().catch((err) => console.warn('[baidu-backup] 恢复中断状态失败:', err?.message || err))
  ctx.effect(() => {
    const tick = () => {
      runScheduledBackup().catch((err) => console.warn('[baidu-backup] 定时备份异常:', err?.message || err))
    }
    const timer = setInterval(tick, 60_000)
    if (typeof timer.unref === 'function') timer.unref()
    tick()
    return () => clearInterval(timer)
  }, 'baidu-backup: scheduler')
  try {
    registerTools(ctx)
  } catch (err) {
    console.warn('[baidu-backup] agent 工具注册失败（面板不受影响）:', err?.message || err)
  }
}
