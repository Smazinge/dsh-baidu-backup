#!/usr/bin/env node
/**
 * 百度网盘备份 · 官方凭据声明的本地承载入口（MCP over stdio，零第三方依赖）
 *
 * 职责边界：
 * 1. 仅供 WorkBuddy 以插件形态加载本包时，按 `.mcp.json` 的 dependencies 拉起，
 *    用于承载平台侧的凭据声明门面（仅在插件形态下存在）。
 * 2. 只暴露「状态 / 预演 / 备份 / 远端查询」四个工具。
 *    应用凭证配置与网盘授权一律由平台表单承载，
 *    本入口不提供任何配置或授权工具，也不在工具描述里引导鉴权动作。
 * 3. 不写用户全局 mcp.json，不改变本包以 CLI 为主体的形态。
 *
 * 复用 lib/（xpan 客户端 + 扫描引擎）与 connector/ 下的配置、增量 runner、进度聚合，
 * 原插件文件一行不改。
 */

import { createInterface } from 'node:readline'

import { listRemoteRecursive, quota as apiQuota, userInfo as apiUserInfo } from '../lib/baidu.js'
import { planBackup, runBackupMtime } from './runner.mjs'
import { createJobReporter } from './progress.mjs'
import { CONFIG_FILE, TOKEN_FILE, describeToken, ensureToken, loadConfig, resolveCreds } from './store.mjs'

const SERVER_INFO = { name: 'baidu-netdisk-backup', version: '1.2.0' }
const DEFAULT_PROTOCOL = '2024-11-05'

// ---------------------------------------------------------------- 小工具

function fmtBytes(n) {
  if (!n) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`
}

function fmtDuration(ms) {
  const s = Math.round((ms || 0) / 1000)
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分钟`
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`
}

const log = (msg) => process.stderr.write(`[baidu-backup] ${msg}\n`)

class SetupError extends Error {}

/** 解析本次要备份的目标：显式 paths > 配置里的 targets（可按 key 过滤）。 */
function resolveTargets(cfg, args) {
  let chosen
  if (Array.isArray(args.paths) && args.paths.length > 0) {
    chosen = args.paths.map((p, i) => ({
      key: p.key || `custom${i + 1}`,
      label: p.label || p.local,
      local: p.local,
      remote: p.remote,
      excludes: Array.isArray(p.excludes) ? p.excludes : [],
    }))
  } else {
    const configured = [...cfg.targets]
    if (cfg.workspace && !configured.some((t) => t.key === 'workspace')) {
      configured.push({
        key: 'workspace',
        label: '工作区',
        local: cfg.workspace,
        remote: '/WB备份/workspace',
        excludes: [],
      })
    }
    const keys = Array.isArray(args.targets) && args.targets.length > 0 ? args.targets : null
    chosen = keys ? configured.filter((t) => keys.includes(t.key)) : configured
  }
  // 空白本地目录的目标（默认的工作区目录）不参与备份，避免空路径被当成根目录扫描
  const active = chosen.filter((t) => t && String(t.local || '').trim() && String(t.remote || '').trim())
  if (active.length === 0) {
    throw new Error('还没有设置本地目录；先在「备份目标」里给「工作区目录」选一个路径')
  }
  return active
}

/** 取一个可用 token；缺失时只报告状态，不引导任何鉴权动作。 */
async function accessToken() {
  const cfg = await loadConfig()
  const creds = resolveCreds(cfg)
  if (!creds) {
    throw new SetupError(
      '应用凭证未就绪：请在「百度网盘备份」插件设置里填写 AppKey 与 SecretKey。\n' +
        `  配置文件：${CONFIG_FILE}`,
    )
  }
  const token = await ensureToken(creds)
  if (!token) {
    throw new SetupError('网盘授权未就绪：请在插件内重新授权。\n' + `  授权文件：${TOKEN_FILE}`)
  }
  return token
}

let backupRunning = false

// ---------------------------------------------------------------- 工具实现

const tools = {
  baidu_status: {
    description: '查看百度网盘账号、容量与授权剩余天数，用于确认当前配置状态。',
    inputSchema: { type: 'object', properties: {} },
    async run() {
      const token = await accessToken()
      const [info, q] = await Promise.all([
        apiUserInfo(token).catch((err) => ({ error: err.message })),
        apiQuota(token).catch((err) => ({ error: err.message })),
      ])
      const tok = await describeToken()
      const lines = [`账号：${info?.name || '未知'}${info?.uk ? `（uk=${info.uk}）` : ''}`]
      if (q?.error) lines.push(`容量：查询失败 —— ${q.error}`)
      else
        lines.push(
          `容量：已用 ${fmtBytes(q.used)} / 总 ${fmtBytes(q.total)}，可用 ${fmtBytes(q.available)}（免费额度 ${fmtBytes(q.free)}）`,
        )
      lines.push(`授权剩余：约 ${tok.daysLeft} 天${tok.hasRefreshToken ? '（可自动续期）' : '（无 refresh_token）'}`)
      return lines.join('\n')
    },
  },

  baidu_plan: {
    description:
      '预演一次备份且不上传：扫描本地并比对百度网盘远端，报告要传多少文件与字节、多少已同步可跳过。跑大备份前先看工作量。',
    inputSchema: {
      type: 'object',
      properties: {
        targets: {
          type: 'array',
          items: { type: 'string' },
          description: '要预演的目标 key，省略为全部；可用 key 见插件设置里的备份目标。',
        },
        paths: {
          type: 'array',
          description: '临时指定目标（不写配置），元素为 {local, remote, key?, label?, excludes?}。',
          items: { type: 'object' },
        },
      },
    },
    async run(args) {
      const cfg = await loadConfig()
      const token = await accessToken()
      const list = resolveTargets(cfg, args)
      const lines = ['【预演，不会上传】']
      let totalFiles = 0
      let totalBytes = 0
      for (const t of list) {
        const r = await planBackup({
          accessToken: token,
          localRoot: t.local,
          remoteRoot: t.remote,
          excludes: t.excludes || [],
        })
        totalFiles += r.toUploadFiles
        totalBytes += r.toUploadBytes
        const extra = []
        if (r.reuploadByMtime) extra.push(`${r.reuploadByMtime} 个内容有更新`)
        if (r.unknownMtime) extra.push(`${r.unknownMtime} 个远端缺时间戳`)
        lines.push(
          `${t.label}（${t.local}）\n` +
            `  本地 ${r.scannedFiles} 个文件 / ${fmtBytes(r.scannedBytes)}\n` +
            `  待传 ${r.toUploadFiles} 个 / ${fmtBytes(r.toUploadBytes)}（已同步跳过 ${r.unchanged.length} 个，远端多出 ${r.extraRemote.length} 个）` +
            (extra.length ? `\n  其中：${extra.join('，')}` : '') +
            (r.remoteError ? `\n  注意：远端列举不可用（${r.remoteError}）` : ''),
        )
      }
      lines.push(`合计待传 ${totalFiles} 个文件 / ${fmtBytes(totalBytes)}`)
      return lines.join('\n\n')
    },
  },

  baidu_backup: {
    description:
      '把本地目录增量备份到百度网盘。远端同名同尺寸的文件会跳过。首次跑大目录耗时较长（需逐目录列举远端）。',
    inputSchema: {
      type: 'object',
      properties: {
        targets: { type: 'array', items: { type: 'string' }, description: '要备份的目标 key，省略为全部。' },
        paths: {
          type: 'array',
          description: '临时指定目标（不写配置），元素为 {local, remote, key?, label?, excludes?}。',
          items: { type: 'object' },
        },
        concurrency: { type: 'number', description: '并行上传的文件数，默认取配置（6）。网络差调小到 2~3。' },
        maxFileSizeMb: { type: 'number', description: '单文件上限（MB），默认 3900（受百度 4GB 分片上限约束）。' },
      },
    },
    async run(args) {
      if (backupRunning) throw new Error('已有备份任务在跑，等它结束再试')
      backupRunning = true
      const cfg = await loadConfig()
      const token = await accessToken()
      const list = resolveTargets(cfg, args)
      const concurrency = Math.max(1, Math.min(16, Math.round(args.concurrency ?? cfg.concurrency ?? 6)))
      const maxFileSize = Math.round((args.maxFileSizeMb ?? cfg.maxFileSizeMb ?? 3900) * 1024 * 1024)
      const reporter = createJobReporter({ trigger: 'expert', targets: list })

      try {
        const reports = []
        let uploaded = 0
        let uploadedBytes = 0
        const failures = []

        for (const t of list) {
          const startedAt = Date.now()
          log(`开始备份 ${t.key}: ${t.local} → ${t.remote}`)
          reporter.beginTarget(t)
          const r = await runBackupMtime({
            accessToken: token,
            localRoot: t.local,
            remoteRoot: t.remote,
            excludes: t.excludes || [],
            maxFileSize,
            concurrency,
            onEvent: (e) => {
              reporter.onEvent(e)
              if (e.type === 'phase') log(`${t.key}: ${e.message}`)
              if (e.type === 'file-fail') log(`${t.key} 失败 ${e.rel}: ${e.error}`)
            },
          })
          uploaded += r.uploaded
          uploadedBytes += r.uploadedBytes
          for (const f of r.failed) failures.push({ target: t.key, ...f })
          reports.push(
            `${t.label}：上传 ${r.uploaded} 个 / ${fmtBytes(r.uploadedBytes)}，跳过 ${r.skipped} 个，` +
              `失败 ${r.failed.length} 个${r.vanished.length ? `，变动跳过 ${r.vanished.length} 个` : ''}` +
              `${r.reuploadByMtime ? `（含 ${r.reuploadByMtime} 个内容更新触发）` : ''}（${fmtDuration(Date.now() - startedAt)}）`,
          )
        }

        const lines = [failures.length === 0 ? '备份完成 ✅' : `备份完成，但有 ${failures.length} 个文件失败 ⚠️`, ...reports, '']
        lines.push(`本次合计上传 ${uploaded} 个文件 / ${fmtBytes(uploadedBytes)}`)
        if (uploaded === 0 && failures.length === 0) lines.push('远端已是最新，无需上传。')
        if (failures.length > 0) {
          lines.push('', '失败明细（最多 20 条）：')
          for (const f of failures.slice(0, 20)) lines.push(`- [${f.target}] ${f.rel}：${f.error}`)
          if (failures.length > 20) lines.push(`… 另有 ${failures.length - 20} 个未列出`)
        }
        reporter.finish({
          result: { uploaded, uploadedBytes, failures: failures.length, reports, text: lines.join('\n') },
          error: failures.length > 0 ? `${failures.length} 个文件失败` : null,
        })
        if (failures.length > 0) throw new Error(lines.join('\n'))
        return lines.join('\n')
      } catch (err) {
        reporter.finish({ error: err?.message || String(err) })
        throw err
      } finally {
        backupRunning = false
      }
    },
  },

  baidu_remote: {
    description: '查看百度网盘上已备份的内容：列出某个目录下的文件数量、总大小与文件清单，用于确认备份是否完整。',
    inputSchema: {
      type: 'object',
      properties: {
        remotePath: { type: 'string', description: '远端目录，如 /WB备份/.workbuddy。省略则汇总各配置目标。' },
        limit: { type: 'number', description: '每个目录最多列多少条，默认 30。' },
      },
    },
    async run(args) {
      const cfg = await loadConfig()
      const token = await accessToken()
      const limit = args.limit ?? 30
      const dirs = args.remotePath
        ? [{ label: args.remotePath, remote: args.remotePath }]
        : cfg.targets.map((t) => ({ label: t.label, remote: t.remote }))

      const lines = []
      for (const d of dirs) {
        const map = await listRemoteRecursive(token, d.remote)
        const files = [...map.entries()].filter(([, m]) => !m.isdir)
        const bytes = files.reduce((s, [, m]) => s + m.size, 0)
        lines.push(`${d.remote}：${files.length} 个文件 / ${fmtBytes(bytes)}`)
        for (const [p, m] of files.slice(0, limit)) lines.push(`  ${p}  ${fmtBytes(m.size)}`)
        if (files.length > limit) lines.push(`  … 另有 ${files.length - limit} 个未列出`)
        lines.push('')
      }
      return lines.join('\n').trim()
    },
  },
}

// ---------------------------------------------------------------- MCP 协议

const LIST = Object.entries(tools).map(([name, t]) => ({
  name,
  description: t.description,
  inputSchema: t.inputSchema,
}))

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

async function handle(msg) {
  const { id, method, params } = msg
  const isNotification = id === undefined || id === null

  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    })
  }
  if (method === 'ping') return reply(id, {})
  if (method === 'tools/list') return reply(id, { tools: LIST })
  if (method === 'tools/call') {
    const name = params?.name
    const tool = tools[name]
    if (!tool) return replyError(id, -32602, `未知工具：${name}`)
    try {
      const text = await tool.run(params?.arguments || {})
      return reply(id, { content: [{ type: 'text', text }] })
    } catch (err) {
      if (err instanceof SetupError) {
        return reply(id, { content: [{ type: 'text', text: err.message }], isError: true })
      }
      log(`工具 ${name} 失败：${err?.stack || err}`)
      return reply(id, { content: [{ type: 'text', text: `失败：${err?.message || err}` }], isError: true })
    }
  }

  if (isNotification) return
  return replyError(id, -32601, `不支持的方法：${method}`)
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return
  let msg
  try {
    msg = JSON.parse(text)
  } catch {
    return replyError(null, -32700, 'JSON 解析失败')
  }
  handle(msg).catch((err) => {
    log(`处理消息出错：${err?.stack || err}`)
    if (msg?.id !== undefined && msg?.id !== null) replyError(msg.id, -32603, String(err?.message || err))
  })
})

log(`声明承载入口已启动（stdio），工具 ${LIST.length} 个`)
