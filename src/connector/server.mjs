#!/usr/bin/env node
// dsh-baidu-backup → WorkBuddy 连接器（MCP over stdio，零第三方依赖）
//
// 设计要点：
// 1. 复用 ../lib/baidu.js（设备码授权 / 4MB 分片上传 / BFS 递归列举）与
//    ../lib/engine.js（扫描 → 比对 → 增量上传），原插件文件一行不改。
// 2. 不实现设置页——MCP 连接器没有 UI，配置走 baidu_setup 工具或 mcp.json 的 env。
// 3. 不实现进程内定时器——MCP server 进程会被回收，定时交给 WorkBuddy 自动化。

import { createInterface } from 'node:readline'

import {
  listRemoteRecursive,
  pollDeviceToken,
  quota as apiQuota,
  requestDeviceCode,
  userInfo as apiUserInfo,
} from '../lib/baidu.js'
import { planBackup, runBackupMtime } from './runner.mjs'
import { createJobReporter } from './progress.mjs'
import {
  CONFIG_FILE,
  TOKEN_FILE,
  clearToken,
  defaultTargets,
  describeToken,
  ensureToken,
  loadConfig,
  resolveCreds,
  saveConfig,
  writeToken,
} from './store.mjs'

const SERVER_INFO = { name: 'baidu-netdisk-backup', version: '0.1.0' }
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
    // 配了 workspace 就自动补一个工作区目标，省得每次手写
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

/** 拿一个可用 token；没有就抛带指引的错。 */
async function accessToken() {
  const cfg = await loadConfig()
  const creds = resolveCreds(cfg)
  if (!creds) {
    throw new SetupError(
      '还没配置百度开放平台的应用凭证（AppKey / SecretKey）。\n' +
        '两种填法：\n' +
        '  a) 在 mcp.json 的 env 里加 BAIDU_APP_KEY / BAIDU_APP_SECRET（推荐，不落盘）\n' +
        `  b) 调用 baidu_setup（action=set-app）写进 ${CONFIG_FILE}\n` +
        'AppKey 在 https://pan.baidu.com/union/console/applist 创建应用后获得。',
    )
  }
  const token = await ensureToken(creds)
  if (!token) throw new SetupError('还没授权百度网盘。先调用 baidu_auth（action=start）走一遍设备码授权。')
  return token
}

let backupRunning = false

// ---------------------------------------------------------------- 工具实现

const tools = {
  baidu_setup: {
    description:
      '查看或修改连接器配置（应用凭证 / 工作区 / 备份目标）。应用凭证也可以放在 mcp.json 的 env（BAIDU_APP_KEY、BAIDU_APP_SECRET），env 优先。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['show', 'set-app', 'set-workspace', 'add-target', 'remove-target', 'reset-targets'],
          description:
            'show 查看当前配置；set-app 保存 AppKey/SecretKey；set-workspace 设置工作区目录；add-target 追加自定义目标；remove-target 按 key 删除目标；reset-targets 恢复默认目标。',
        },
        appKey: { type: 'string', description: 'action=set-app 时必填，百度开放平台的 API Key（client_id）。' },
        appSecret: { type: 'string', description: 'action=set-app 时必填，Secret Key（client_secret）。' },
        workspace: { type: 'string', description: 'action=set-workspace 时必填，要备份的工作区绝对路径。' },
        key: { type: 'string', description: 'action=add-target / remove-target 时的目标标识，如 note、photos。' },
        local: { type: 'string', description: 'action=add-target 时必填，本地绝对路径。' },
        remote: { type: 'string', description: 'action=add-target 时必填，远端目录，如 /WB备份/note。' },
        excludes: {
          type: 'array',
          items: { type: 'string' },
          description: 'action=add-target 时可选的排除规则（相对路径或 *.ext 形式）。',
        },
      },
      required: ['action'],
    },
    async run(args) {
      if (args.action === 'set-app') {
        if (!args.appKey || !args.appSecret) throw new Error('action=set-app 需要同时给 appKey 和 appSecret')
        await saveConfig({ appKey: args.appKey, appSecret: args.appSecret })
        return `应用凭证已保存到 ${CONFIG_FILE}。\n下一步：调用 baidu_auth（action=start）完成授权。`
      }
      if (args.action === 'set-workspace') {
        if (!args.workspace) throw new Error('action=set-workspace 需要 workspace 参数')
        await saveConfig({ workspace: args.workspace })
        return `工作区已设为 ${args.workspace}，备份目标 /WB备份/workspace。`
      }
      if (args.action === 'add-target') {
        if (!args.key || !args.local || !args.remote) throw new Error('action=add-target 需要 key、local、remote')
        const cfg = await loadConfig()
        const rest = cfg.targets.filter((t) => t.key !== args.key)
        await saveConfig({
          targets: [
            ...rest,
            { key: args.key, label: args.label || args.local, local: args.local, remote: args.remote, excludes: args.excludes || [] },
          ],
        })
        return `已添加目标 ${args.key}：${args.local} → ${args.remote}`
      }
      if (args.action === 'remove-target') {
        if (!args.key) throw new Error('action=remove-target 需要 key')
        const cfg = await loadConfig()
        const next = cfg.targets.filter((t) => t.key !== args.key)
        if (next.length === cfg.targets.length) throw new Error(`没有叫 ${args.key} 的目标`)
        await saveConfig({ targets: next })
        return `已删除目标 ${args.key}，剩余：${next.map((t) => t.key).join(', ') || '（空）'}`
      }
      if (args.action === 'reset-targets') {
        await saveConfig({ targets: defaultTargets() })
        return `已恢复默认目标：${defaultTargets().map((t) => `${t.key} → ${t.remote}`).join('，')}`
      }

      const cfg = await loadConfig()
      const creds = resolveCreds(cfg)
      const tok = await describeToken()
      const lines = [
        '【应用凭证】',
        creds
          ? `  已配置（来源：${creds.source === 'env' ? 'mcp.json 环境变量' : 'config.json'}）`
          : '  未配置 —— 需在 mcp.json 的 env 或 baidu_setup 里填 AppKey / SecretKey',
        '【授权】',
        tok.present
          ? `  已授权，${tok.hasRefreshToken ? '带 refresh_token 可自动续期' : '无 refresh_token'}，剩余约 ${tok.daysLeft} 天`
          : '  未授权 —— 调用 baidu_auth（action=start）',
        '【工作区】',
        cfg.workspace ? `  ${cfg.workspace}` : '  未设置（只会备份 WorkBuddy 目录）',
        '【备份目标】',
        ...cfg.targets.map((t) => `  ${t.key.padEnd(12)} ${t.local} → ${t.remote}`),
        '【配置文件】',
        `  ${CONFIG_FILE}`,
        `  token: ${TOKEN_FILE}`,
      ]
      return lines.join('\n')
    },
  },

  baidu_auth: {
    description:
      '授权连接器访问百度网盘（设备码流程）。action=start 返回 8 位验证码与验证网址；用户在任意浏览器打开网址、输入验证码并确认后，用 action=poll 配合 deviceCode 完成授权。凭据长期保存，后续无需重复授权。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'poll', 'status', 'logout'],
          description: 'start 申请验证码；poll 检查是否已确认；status 查看授权与容量；logout 清除本地授权。',
        },
        deviceCode: { type: 'string', description: 'action=poll 时必填，填 action=start 返回的 deviceCode。' },
      },
      required: ['action'],
    },
    async run(args) {
      const cfg = await loadConfig()
      const creds = resolveCreds(cfg)

      if (args.action === 'start') {
        if (!creds) throw new SetupError('还没配置应用凭证，先调用 baidu_setup（action=set-app）或设置 mcp.json 的 env。')
        const code = await requestDeviceCode(creds)
        return (
          `请打开 ${code.verificationUrl} ，输入验证码 ${code.userCode} 并确认授权。\n` +
          `验证码 ${Math.round(code.expiresIn / 60)} 分钟内有效。\n` +
          `确认后告诉我，我用 deviceCode=${code.deviceCode} 复查一次。`
        )
      }

      if (args.action === 'poll') {
        if (!args.deviceCode) throw new Error('action=poll 需要 deviceCode')
        if (!creds) throw new SetupError('应用凭证丢失，先重新配置。')
        const r = await pollDeviceToken(args.deviceCode, creds)
        if (r.pending) return '还没检测到授权确认。请在浏览器输入验证码并点确认，然后再让我查一次。'
        await writeToken(r.token)
        let who = ''
        try {
          const info = await apiUserInfo(r.token.accessToken)
          if (info.name) who = `（账号 ${info.name}）`
        } catch {
          // 拿不到账号名不影响授权结果
        }
        return `授权成功${who}，凭据已保存到 ${TOKEN_FILE}。现在可以调用 baidu_plan 预演或 baidu_backup 开始备份。`
      }

      if (args.action === 'logout') {
        await clearToken()
        return '已清除本地授权。'
      }

      // status
      const tok = await describeToken()
      if (!tok.present) return '还没授权。调用 baidu_auth（action=start）开始。'
      let token = null
      try {
        token = await accessToken()
      } catch (err) {
        return `授权记录存在但取不到可用 token：${err.message}`
      }
      const [info, q] = await Promise.all([
        apiUserInfo(token).catch((err) => ({ error: err.message })),
        apiQuota(token).catch((err) => ({ error: err.message })),
      ])
      const parts = [`已授权${info?.name ? `（账号 ${info.name}）` : ''}`]
      if (q?.error) parts.push(`容量查询失败：${q.error}`)
      else
        parts.push(
          `网盘容量 ${fmtBytes(q.used)} / ${fmtBytes(q.total)}，可用 ${fmtBytes(q.available)}（免费额度 ${fmtBytes(q.free)}）`,
        )
      parts.push(`凭据过期时间：${tok.expiresAt ? new Date(tok.expiresAt).toLocaleString('zh-CN') : '未知'}（约 ${tok.daysLeft} 天）`)
      return parts.join('\n')
    },
  },

  baidu_status: {
    description: '查看百度网盘账号、容量与授权剩余天数。',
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
      lines.push(`授权剩余：约 ${tok.daysLeft} 天${tok.hasRefreshToken ? '（可自动续期）' : '（无 refresh_token，过期需重新授权）'}`)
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
          description: '要预演的目标 key，省略为全部。可用 key 见 baidu_setup（action=show）。',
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
            (r.remoteError ? `\n  注意：远端列举失败，按全量估算（${r.remoteError}）` : ''),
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
        targets: {
          type: 'array',
          items: { type: 'string' },
          description: '要备份的目标 key，省略为全部。',
        },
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
      const reporter = createJobReporter({ trigger: 'mcp', targets: list })
      const controller = new AbortController()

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
            signal: controller.signal,
            checkControl: reporter.checkControl,
            waitWhilePaused: reporter.waitWhilePaused,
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
        const stopped = reporter.stopRequested || controller.signal.aborted
        reporter.finish({
          error: stopped ? '传输已停止' : err?.message || String(err),
          phase: stopped ? '已停止' : null,
        })
        if (stopped) return '传输已停止。未传完的文件保留了断点，下次备份会从断点接着传。'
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
  // 通知没有 id，处理完不回复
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
    // 按 JSON-RPC 规范回解析错误，id 为 null（此时无法得知原始 id）
    return replyError(null, -32700, 'JSON 解析失败')
  }
  handle(msg).catch((err) => {
    log(`处理消息出错：${err?.stack || err}`)
    if (msg?.id !== undefined && msg?.id !== null) replyError(msg.id, -32603, String(err?.message || err))
  })
})

log(`连接器已启动（stdio），工具 ${LIST.length} 个`)
