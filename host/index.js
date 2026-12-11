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
// 安全边界：
// - 先过宿主自己的准入校验（connection.admit / requestRejection），
//   让宿主的 Host/Origin 围栏与浏览器登录态生效。
// - 宿主没有该服务（老版本）时退回：只接受 loopback Host + 自定义头
//   x-dsh-baidu-backup:1（跨站表单无法设置该头，挡住 CSRF）。
// - 方法白名单 + 参数在 settings/run 层再做具体校验。

import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { jobSnapshot, plan, status, invalidateStatusCache, backup, runScheduledBackup, jobIsLive, recoverInterruptedJob } from './run.mjs'
import { clearControl } from './engine/connector/store.mjs'
import * as settings from './settings.mjs'

const PREFIX = '/dsh-baidu-backup'
const CLIENT_HEADER = 'x-dsh-baidu-backup'

function admissionFacts(req) {
  const host = req.headers?.host || '127.0.0.1'
  return { method: req.method, headers: req.headers, socket: req.socket, url: `http://${host}${req.url || '/'}` }
}

/**
 * 走宿主准入校验。返回 HTTP 状态码表示拒绝；undefined 表示宿主放行或没有该服务。
 * 0.2.3 起是 connection.admit(request)，更早的版本是 connection.requestRejection(request)。
 */
function hostRejection(ctx, req) {
  let connection
  try {
    connection = ctx.get?.('connection')
  } catch {
    return undefined
  }
  if (connection === undefined || connection === null) return undefined
  try {
    if (typeof connection.requestRejection === 'function') {
      const code = connection.requestRejection(req)
      return typeof code === 'number' ? code : undefined
    }
    if (typeof connection.admit === 'function') {
      const answer = connection.admit(admissionFacts(req))
      if (typeof answer?.rejection === 'number') return answer.rejection
      // admit 无返回视为通过；其余异常形状按拒绝处理
      return answer === undefined ? 403 : undefined
    }
  } catch {
    return 403
  }
  return undefined
}

/** 工具/面板都需要的服务；tools 缺席不该让整个插件挂掉，故只强依赖 webServer。 */
export const inject = ['webServer']

const OPS = {
  'settings.read': () => settings.readSettings(),
  'settings.setApp': (p) => settings.setApp(p),
  'settings.setTargets': (p) => settings.setTargets(p),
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
  // 故意不 await：让 HTTP 立即返回，任务在后台跑到 quiescence。
  void backup({ ...args, trigger: 'panel' })
    .catch((err) => {
      // backup() 内部已把失败写进 job.json；这里只兜底 panic 级异常。
      console.error('[baidu-backup] 后台备份异常:', err?.stack || err)
    })
    .finally(() => {
      running = false
    })
  return { started: true }
}

function isLoopback(req) {
  const host = req.headers?.host
  if (typeof host !== 'string' || host === '') return false
  const bare = host.replace(/^\[|\]$/g, '').split(':')[0] ?? ''
  return /^(127(?:\.\d+){3}|localhost|::1)$/iu.test(bare.split('%')[0] ?? '')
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
async function rpcHandler(ctx, req, res) {
  try {
    const rejection = hostRejection(ctx, req)
    if (typeof rejection === 'number') {
      return writeJson(res, rejection, { ok: false, error: 'rejected by host admission' })
    }
    if (!isLoopback(req)) return writeJson(res, 403, { ok: false, error: 'forbidden host' })
    if (req.headers?.[CLIENT_HEADER] !== '1') return writeJson(res, 403, { ok: false, error: 'missing client header' })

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
  // 启动标记：文件出现即证明宿主半身已加载
  try {
    writeFileSync(join(homedir(), '.dsh', 'baidu-backup-startup.json'), JSON.stringify({ at: Date.now(), pid: process.pid }))
  } catch { /* 标记失败不影响加载 */ }
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler: (req, res) => rpcHandler(ctx, req, res) }),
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
