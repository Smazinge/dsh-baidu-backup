// dsh-baidu-backup —— 把 DSH 与工作区增量备份到百度网盘。
// Host 半：注册 5 个模型工具（授权 / 预演 / 执行 / 查看远端 / 定时设置），
// 并在 Host 进程内装载一个定时器做自动备份。

import { readFile } from 'node:fs/promises'

import { defineTool } from '@deepseek-ai/dsh-tools'

import {
  quota as apiQuota,
  userInfo as apiUserInfo,
  requestDeviceCode,
  pollDeviceToken,
  refreshToken,

} from './baidu.js'
import { DEFAULT_TARGETS, LIGHT_EXCLUDES, pickTargets, runAllTargets } from './runner.js'
import { createTokenStore, ensureAccessToken } from './tokenStore.js'
import {
  AppCredsError,
  clearAppCreds,
  describeAppCreds,
  resolveAppCreds,
  saveAppCreds,
} from './appCreds.js'
import { readSchedule, writeSchedule, CONFIG_FILE } from './scheduleConfig.js'
import { installScheduler, describeSchedule, shouldRun } from './schedule.js'
import { stateFileFor } from './paths.js'
import { getBackend } from './backends.js'
import { createHostApi, ROUTE_PREFIX } from './hostApi.js'
import { createQuarkContext, quarkAccount } from './quark-cli.js'

// 保持旧导出名可用（README / 脚本可能引用）
export { DEFAULT_TARGETS, LIGHT_EXCLUDES }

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
  if (!ms) return '0 秒'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60)
  return `${h} 小时 ${m % 60} 分钟`
}

const jsonOutput = (description) => ({
  schema: { type: 'json', description },
  render: (_args, value) => [{ type: 'text', text: value?.message ?? JSON.stringify(value, null, 2) }],
})

export function apply(ctx) {
  const toolsSvc = ctx.get('tools')
  if (toolsSvc === null || toolsSvc === undefined || typeof toolsSvc !== 'object') {
    ctx.logger?.warn?.('[dsh-baidu-backup] 当前部署未组合 tools 服务，工具未注册')
    return
  }

  const credentialsSvc = ctx.get('credentials')
  const store = createTokenStore(credentialsSvc)

  // 每次刷新 token 都现读应用凭证：使用者可能在设置页换了 AppKey，
  // 换了之后要重新授权，旧 token 也不再被拿去刷新。
  const resolveToken = async () => {
    const creds = await resolveAppCreds(credentialsSvc)
    return ensureAccessToken(store, { refresh: (rt) => refreshToken(rt, creds) })
  }
  const tokenHint = () => `尚未授权百度网盘。先调用 baidu_backup_auth（action=start）拿到验证码完成授权。`
  const appHint = () =>
    '还没配置百度开放平台的应用凭证。请先打开「设置 → 百度网盘备份 → 应用凭证」，填入你自己的 AppKey 与 SecretKey（在百度网盘开放平台创建应用后获得），保存后再授权。'

  // ---------- 定时调度器 ----------

  let scheduler = null
  let schedConfig = null

  async function loadAndArm(reason) {
    schedConfig = await readSchedule()
    scheduler?.stop()
    scheduler = null
    if (!schedConfig.enabled) {
      ctx.logger?.info?.(`[dsh-baidu-backup] 定时备份未开启（${reason}）`)
      return
    }
    const config = schedConfig
    scheduler = installScheduler({
      config,
      logger: ctx.logger,
      getToken: config.provider === 'quark' ? async () => {
        await quarkAccount()
        return createQuarkContext()
      } : resolveToken,
      runOnce: async (token, onEvent) =>
        runAllTargets({
          accessToken: token,
          provider: config.provider,
          targets: config.targets,
          workspacePath: config.workspacePath,
          profile: config.profile,
          maxFileSize: Math.round(config.maxFileSizeMb * 1024 * 1024),
          concurrency: config.concurrency,
          onEvent,
        }),
      onEvent: (e) => {
        if (e.type === 'tick-start') {
          ctx.logger?.info?.(`[dsh-baidu-backup] 定时备份开始（触发：${e.trigger}，${e.reason}）`)
        } else if (e.type === 'tick-done') {
          ctx.logger?.info?.(`[dsh-baidu-backup] 定时备份完成：上传 ${e.uploaded} 个，失败 ${e.failed} 个`)
        } else if (e.type === 'tick-fail') {
          ctx.logger?.warn?.(`[dsh-baidu-backup] 定时备份失败：${e.message}`)
        }
      },
    })
    ctx.logger?.info?.(`[dsh-baidu-backup] 定时备份已装载：${describeSchedule(schedConfig)}`)
    // 启动时补跑检查：如果上次成功距今已超过间隔（比如关机错过了触发点），立刻补一轮
    scheduler.tickNow().catch(() => {})
  }

  // 启动即装载（异步，不阻塞 apply）
  loadAndArm('startup').catch((err) => {
    ctx.logger?.warn?.(`[dsh-baidu-backup] 装载定时备份失败：${err?.message || err}`)
  })

  ctx.effect(() => () => {
    scheduler?.stop()
    scheduler = null
  })

  // ---------- 设置页后端（HTTP 路由） ----------
  // 服务可能晚于本插件就绪，所以用 ctx.inject 声明式注入；同一 (kind,path) 重复注册
  // 会抛错，而这里 path 唯一，不需要 try/catch 兜底。

  const hostApi = createHostApi({
    resolveToken,
    describeToken: () => store.describe(),
    onConfigChanged: () => loadAndArm('settings'),
    logWarn: (msg) => ctx.logger?.warn?.(msg),
    appCreds: {
      describe: () => describeAppCreds(credentialsSvc),
      save: (input) => saveAppCreds(credentialsSvc, input),
      clear: () => clearAppCreds(credentialsSvc),
    },
  })

  ctx.inject(['webServer'], (child) => {
    child.effect(
      () =>
        child.webServer.register({
          kind: 'prefix',
          path: ROUTE_PREFIX,
          handler: hostApi.handler,
        }),
      'dsh-baidu-backup: settings api',
    )
  })

  const disposers = []
  const register = (def) => {
    disposers.push(toolsSvc.register(def))
  }

  // ---------- 1. 授权 ----------

  register(
    defineTool({
      name: 'baidu_backup_auth',
      description:
        '授权 DSH 访问百度网盘（设备码流程）。action=start 返回 8 位验证码与验证网址；用户在任意浏览器打开该网址输入验证码并确认后，用 action=poll 配合 deviceCode 完成授权。授权凭据长期保存，后续备份无需重复授权。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['start', 'poll', 'status', 'logout'],
          description:
            'start 申请验证码；poll 检查用户是否已确认授权；status 查看当前授权与网盘容量；logout 清除本地授权。',
        },
        deviceCode: {
          type: 'string',
          description: 'action=poll 时必填，填 action=start 返回的 deviceCode。',
        },
      },
      output: jsonOutput('授权状态、验证码、验证网址或网盘容量信息。'),
      async execute(args) {
        if (args.action === 'start') {
          const creds = await resolveAppCreds(credentialsSvc)
          if (!creds) return { ok: false, stage: 'setup-required', message: appHint() }
          const code = await requestDeviceCode(creds)
          return {
            ok: true,
            stage: 'waiting',
            userCode: code.userCode,
            verificationUrl: code.verificationUrl,
            qrcodeUrl: code.qrcodeUrl,
            deviceCode: code.deviceCode,
            expiresIn: code.expiresIn,
            message:
              `请打开 ${code.verificationUrl} ，输入验证码 ${code.userCode} 并确认授权。\n` +
              `验证码 ${Math.round(code.expiresIn / 60)} 分钟内有效。确认后告诉我，我再复查一次。`,
          }
        }

        if (args.action === 'poll') {
          if (!args.deviceCode) throw new Error('action=poll 需要 deviceCode')
          const creds = await resolveAppCreds(credentialsSvc)
          if (!creds) return { ok: false, stage: 'setup-required', message: appHint() }
          const r = await pollDeviceToken(args.deviceCode, creds)
          if (r.pending) {
            return {
              ok: false,
              stage: 'pending',
              message: '还没检测到授权确认。请在浏览器输入验证码并点确认，然后我再检查一次。',
            }
          }
          const where = await store.write(r.token)
          let who = ''
          try {
            const info = await apiUserInfo(r.token.accessToken)
            if (info.name) who = `（账号 ${info.name}）`
          } catch {
            // 账号信息拿不到不影响授权结果
          }
          return {
            ok: true,
            stage: 'authorized',
            savedTo: where,
            message: `授权成功${who}，凭据已保存（${where}）。现在可以调用 baidu_backup_run 开始备份。`,
          }
        }

        if (args.action === 'logout') {
          await store.clear()
          return { ok: true, message: `已清除本地授权（${store.location()}）。` }
        }

        const appInfo = await describeAppCreds(credentialsSvc)
        let token = null
        let tokenError = null
        try {
          token = await resolveToken()
        } catch (err) {
          tokenError = err?.message || String(err)
        }
        if (!token) {
          return {
            ok: false,
            authorized: false,
            app: appInfo,
            message: tokenError || (appInfo.configured ? tokenHint() : appHint()),
          }
        }
        const [info, q] = await Promise.all([
          apiUserInfo(token).catch((err) => ({ error: err?.message || String(err) })),
          apiQuota(token).catch((err) => ({ error: err?.message || String(err) })),
        ])
        const parts = [`已授权${info?.name ? `（账号 ${info.name}）` : ''}`]
        if (info?.error) parts.push(`账号信息查询失败：${info.error}`)
        if (q?.error) parts.push(`容量查询失败：${q.error}`)
        else parts.push(`网盘容量 ${fmtBytes(q.used)} / ${fmtBytes(q.total)}，可用 ${fmtBytes(q.available)}（免费容量 ${fmtBytes(q.free)}）`)
        parts.push(`应用凭证：${appInfo.configured ? `已配置（${appInfo.source === 'env' ? '环境变量' : appInfo.source === 'credentials' ? 'DSH 凭据库' : '本地文件'}）` : '未配置'}`)
        parts.push(`凭据位置：${store.location()}`)
        return { ok: true, authorized: true, account: info?.name, app: appInfo, quota: q?.error ? null : q, errors: { account: info?.error || null, quota: q?.error || null }, message: parts.join('\n') }
      },
    }),
  )

  // ---------- 2. 预演 ----------

  register(
    defineTool({
      name: 'baidu_backup_plan',
      description:
        '预演一次备份且不上传：扫描本地并比对百度网盘远端，报告要传多少文件与字节、多少已同步可跳过。跑大备份前先用它看工作量。',
      parameters: {
        targets: {
          type: 'array',
          items: { type: 'string', enum: ['dsh', 'space'] },
          description: '要备份的目标，省略为全部（dsh + space）。',
        },
        profile: {
          type: 'string',
          enum: ['full', 'light'],
          description: 'full 全量；light 跳过月报中间产物、模板备份与模型等可再生物。默认 full。',
        },
      },
      isConcurrencySafe: () => true,
      output: jsonOutput('各备份目标的待传文件数、字节数与已同步数量。'),
      async execute(args) {
        const { provider, workspacePath } = await readSchedule()
        const token = provider === 'quark' ? createQuarkContext(await quarkAccount()) : await resolveToken()
        if (!token) throw new Error(tokenHint())
        const targets = pickTargets(args.targets, workspacePath)
        const lines = [`【预演，未上传】${args.profile === 'light' ? '轻量档' : '全量档'}`]
        for (const t of targets) {
          const r = await runAllTargets({
            accessToken: token,
            provider,
            targets: [t],
            profile: args.profile || 'full',
            dryRun: true,
          })
          const p = r.perTarget[0] || {}
          if (p.aborted) throw new Error(p.error)
          lines.push(
            `${t.label}\n  本地 ${p.scannedFiles} 个文件 / ${fmtBytes(p.scannedBytes)}` +
              `\n  待传 ${p.toUploadFiles} 个 / ${fmtBytes(p.toUploadBytes)}（已同步跳过 ${p.skipped} 个）`,
          )
        }
        // 再算一遍合计（不走重复扫描：直接用上面各目标之和）
        const joined = lines.join('\n\n')
        const m = /待传 (\d+) 个 \/ ([\d.]+ \w+)/g
        let files = 0
        let text = ''
        for (const hit of joined.matchAll(m)) {
          files += Number(hit[1])
          text = hit[2]
        }
        lines.push(`合计待传 ${files} 个文件${files ? `（约 ${text} 量级）` : ''}`)
        return { ok: true, message: lines.join('\n\n') }
      },
    }),
  )

  // ---------- 3. 执行备份 ----------

  register(
    defineTool({
      name: 'baidu_backup_run',
      description:
        '向设置中选定的网盘增量备份 DSH 与工作区。远端同名同尺寸的文件会跳过。',
      parameters: {
        targets: {
          type: 'array',
          items: { type: 'string', enum: ['dsh', 'space'] },
          description: '备份目标，省略为全部。',
        },
        profile: {
          type: 'string',
          enum: ['full', 'light'],
          description: 'full 全量；light 跳过可再生物。默认 full。',
        },
        maxFileSizeMb: {
          type: 'number',
          description: '单文件大小上限（MB），超过则跳过。默认 3900，受百度 4GB 分片上限约束。',
        },
        concurrency: {
          type: 'number',
          description: '并行上传的文件数，默认 8。网络差时调小，带宽充裕可调大到 12。',
        },
      },
      output: jsonOutput('本次上传文件数、字节数、跳过与失败明细。'),
      async execute(args, exec) {
        const { provider, workspacePath } = await readSchedule()
        const token = provider === 'quark' ? createQuarkContext(await quarkAccount()) : await resolveToken()
        if (!token) throw new Error(tokenHint())
        const targets = pickTargets(args.targets, workspacePath)

        const summary = await runAllTargets({
          accessToken: token,
          provider,
          targets,
          profile: args.profile || 'full',
          maxFileSize: Math.round((args.maxFileSizeMb ?? 3900) * 1024 * 1024),
          concurrency: Math.max(1, Math.min(16, Math.round(args.concurrency ?? 8))),
          signal: exec?.signal,
          onEvent: (e) => {
            if (e.type === 'phase') ctx.logger?.info?.(`[dsh-baidu-backup] ${e.target}: ${e.message}`)
            if (e.type === 'file-fail') ctx.logger?.warn?.(`[dsh-baidu-backup] 失败 ${e.rel}: ${e.error}`)
          },
        })

        const report = summary.perTarget.map((p) =>
          p.aborted
            ? `${p.label}：中断 —— ${p.error}`
            : `${p.label}：上传 ${p.uploaded} 个 / ${fmtBytes(p.uploadedBytes)}，跳过 ${p.skipped} 个，失败 ${p.failed} 个（${fmtDuration(p.elapsedMs)}）`,
        )
        const failures = summary.failed
        const lines = [
          failures.length === 0 ? '备份完成 ✅' : `备份完成，但有 ${failures.length} 个文件失败 ⚠️`,
          ...report,
        ]
        if (failures.length) {
          lines.push('', '失败明细（最多列 20 条）：')
          for (const f of failures.slice(0, 20)) lines.push(`- [${f.target}] ${f.rel}：${f.error}`)
          if (failures.length > 20) lines.push(`… 另有 ${failures.length - 20} 个未列出`)
        }
        lines.push('', `本次合计上传 ${summary.uploaded} 个文件 / ${fmtBytes(summary.uploadedBytes)}`)
        if (summary.uploaded === 0 && failures.length === 0) lines.push('远端已是最新，无需上传。')

        return {
          ok: failures.length === 0,
          uploaded: summary.uploaded,
          uploadedBytes: summary.uploadedBytes,
          failed: failures.length,
          failures: failures.slice(0, 100),
          message: lines.join('\n'),
        }
      },
    }),
  )

  // ---------- 4. 查看远端 ----------

  register(
    defineTool({
      name: 'baidu_backup_remote',
      description: '查看当前所选网盘里已备份的内容：列出某个备份目录下的文件数量与总大小，用于确认备份是否完整。',
      parameters: {
        remotePath: {
          type: 'string',
          description: '远端目录，如 /DSH备份/space。省略则分别汇总各备份目标。',
        },
        limit: { type: 'number', description: '最多列多少个文件条目，默认 50。' },
      },
      isConcurrencySafe: () => true,
      output: jsonOutput('远端目录的文件数量、总大小与文件清单。'),
      async execute(args) {
        const { provider } = await readSchedule()
        const token = provider === 'quark' ? createQuarkContext(await quarkAccount()) : await resolveToken()
        if (!token) throw new Error(tokenHint())
        const limit = args.limit ?? 50
        const dirs = args.remotePath ? [{ label: args.remotePath, remote: args.remotePath }] : DEFAULT_TARGETS
        const lines = []
        for (const d of dirs) {
          const map = await getBackend(provider).listRemoteRecursive(token, d.remote)
          const files = [...map.entries()].filter(([, m]) => !m.isdir)
          const bytes = files.reduce((s, [, m]) => s + m.size, 0)
          lines.push(`${d.remote}：${files.length} 个文件 / ${fmtBytes(bytes)}`)
          for (const [p, m] of files.slice(0, limit)) lines.push(`  ${p}  ${fmtBytes(m.size)}`)
          if (files.length > limit) lines.push(`  … 另有 ${files.length - limit} 个文件未列出`)
        }
        return { ok: true, message: lines.join('\n') }
      },
    }),
  )

  // ---------- 5. 定时备份设置 ----------

  register(
    defineTool({
      name: 'baidu_backup_schedule',
      description:
        '设置自动备份。支持两种模式：每 N 小时一次（everyHours），或每天固定时刻一次（dailyAt，如 "03:30"）。定时器跑在 DSH 宿主进程里，DSH 运行时自动生效；DSH 关闭期间不跑，下次启动会补跑错过的轮次。也可用 action=status 查看、action=run-now 立即补跑一轮检查、action=off 关闭。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['status', 'set', 'off', 'run-now'],
          description: 'status 查看当前设置与上次运行结果；set 保存设置并立即生效；off 关闭自动备份；run-now 立刻按定时逻辑检查并跑一轮（不必等到点）。',
        },
        everyHours: {
          type: 'number',
          description: '每多少小时备份一次，1~168。与 dailyAt 二选一，同时给时以 dailyAt 为准。',
        },
        dailyAt: {
          type: 'string',
          description: '每天几点备份，24 小时制 HH:MM，例如 "03:30"（本机时区）。与 everyHours 二选一。',
        },
        targets: {
          type: 'array',
          items: { type: 'string', enum: ['dsh', 'space'] },
          description: '自动备份的目标，省略为全部（dsh + space）。',
        },
        profile: {
          type: 'string',
          enum: ['full', 'light'],
          description: 'full 全量；light 跳过可再生物（省时间和流量）。默认 full。',
        },
        concurrency: { type: 'number', description: '并行上传文件数，默认 6。' },
      },
      output: jsonOutput('当前定时备份配置、下次触发时间与上次运行结果。'),
      async execute(args) {
        if (args.action === 'set') {
          if (!args.everyHours && !args.dailyAt) {
            throw new Error('action=set 需要给 everyHours 或 dailyAt 之一')
          }
          await writeSchedule({
            enabled: true,
            everyHours: args.dailyAt ? null : args.everyHours ?? null,
            dailyAt: args.dailyAt ?? null,
            targets: args.targets,
            profile: args.profile,
            concurrency: args.concurrency,
          })
          await loadAndArm('config-changed')
        } else if (args.action === 'off') {
          await writeSchedule({ enabled: false })
          await loadAndArm('config-changed')
        } else if (args.action === 'run-now') {
          if (!scheduler) await loadAndArm('run-now')
          const r = await scheduler.tickNow()
          return {
            ok: !r.error,
            skipped: Boolean(r.skipped),
            message: r.skipped
              ? `本轮跳过：${r.reason}`
              : r.error
                ? `本轮失败：${r.error}`
                : `本轮完成：上传 ${r.summary?.uploaded ?? 0} 个，失败 ${r.summary?.failed?.length ?? 0} 个`,
          }
        }

        const cfg = await readSchedule()
        let state = {}
        try {
          state = JSON.parse(await readFile(stateFileFor(cfg.provider), 'utf8'))
        } catch {
          state = {}
        }
        const lines = [`定时备份：${cfg.enabled ? '已开启' : '未开启'}`]
        lines.push(`触发：${describeSchedule(cfg)}（本机时区）`)
        lines.push(`范围：${cfg.targets ? cfg.targets.join(' + ') : '全部（dsh + space）'}，${cfg.profile === 'light' ? '轻量档' : '全量档'}`)
        lines.push(`并行：${cfg.concurrency} 个文件`)
        lines.push(`配置文件：${CONFIG_FILE}`)
        if (state.lastSuccessAt) {
          lines.push(`上次成功：${new Date(state.lastSuccessAt).toLocaleString('zh-CN')}（${fmtDuration(state.lastDurationMs)}，上传 ${state.lastUploaded ?? 0} 个）`)
        } else {
          lines.push('上次成功：无记录')
        }
        if (state.lastError) lines.push(`上次错误：${state.lastError}`)
        const verdict = shouldRun(state, cfg)
        lines.push(`当前判定：${verdict.run ? '该跑了' : '还不用跑'}（${verdict.reason}）`)
        return {
          ok: true,
          enabled: cfg.enabled,
          config: cfg,
          state,
          message: lines.join('\n'),
        }
      },
    }),
  )

  ctx.effect(() => () => {
    for (const d of disposers) {
      try {
        d?.()
      } catch {
        // 已释放
      }
    }
  })
}
