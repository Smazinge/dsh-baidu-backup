// 设置与授权操作：面板「凭证 / 授权 / 目标」三个区的后端实现。
// 这些操作会写 config.json / token.json，因此与 store.mjs 同目录语义，
// 所有路径都受 WB_BAIDU_BACKUP_HOME 影响（测试不会碰真实凭据）。

import { stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse } from 'node:path'
import { readdir } from 'node:fs/promises'

import { pollDeviceToken, requestDeviceCode } from './engine/lib/baidu.js'
import {
  CONFIG_FILE,
  HOME,
  clearToken,
  describeToken,
  loadConfig,
  resolveCreds,
  saveConfig,
  defaultTargets,
  normalizeWorkspaceTargets,
  listWorkspaces,
  addWorkspace,
  refreshWorkspaces,
  writeControl,
  writeToken,
} from './engine/connector/store.mjs'

/**
 * 列出一个目录下的子目录，供面板「浏览」选择本地文件夹。
 * 只返回目录，不返回文件内容；路径为空时在 Windows 上返回可用的盘符。
 */
export async function listDirectories({ path: rawPath } = {}) {
  const target = typeof rawPath === 'string' ? rawPath.trim() : ''

  if (!target) {
    if (process.platform === 'win32') {
      const drives = []
      for (let c = 67; c <= 90; c += 1) {
        const d = String.fromCharCode(c) + ':\\'
        try {
          const st = await stat(d)
          if (st.isDirectory()) drives.push({ name: d, path: d })
        } catch { /* 无此盘 */ }
      }
      return { path: '', parent: null, dirs: drives }
    }
    return { path: '/', parent: null, dirs: [{ name: '/', path: '/' }] }
  }

  if (!isAbsolute(target)) throw new Error('需要绝对路径')
  const entries = await readdir(target, { withFileTypes: true })
  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, path: join(target, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const parent = dirname(target)
  return { path: target, parent: parent === target ? null : parent, dirs }
}

/** 只回配置里「可公开」的部分；secret 一律星级遮蔽，绝不回明文。 */
export function publicConfig(cfg) {
  return {
    home: HOME,
    configFile: CONFIG_FILE,
    appKey: cfg.appKey || '',
    appSecretSet: Boolean(cfg.appSecret),
    concurrency: cfg.concurrency ?? 6,
    maxFileSizeMb: cfg.maxFileSizeMb ?? 3900,
    backupMode: cfg.backupMode === 'full' ? 'full' : 'light',
    schedule: {
      enabled: Boolean(cfg.schedule?.enabled),
      intervalHours: Number(cfg.schedule?.intervalHours) > 0 ? Number(cfg.schedule.intervalHours) : 72,
      nextAt: Number(cfg.schedule?.nextAt) || 0,
      lastRun: cfg.schedule?.lastRun && typeof cfg.schedule.lastRun === 'object'
        ? {
            at: Number(cfg.schedule.lastRun.at) || 0,
            ok: Boolean(cfg.schedule.lastRun.ok),
            reason: String(cfg.schedule.lastRun.reason || ''),
          }
        : null,
    },
    targets: [
      { ...defaultTargets()[0], readOnly: true },
      ...normalizeWorkspaceTargets((Array.isArray(cfg.targets) ? cfg.targets : []).filter(t => t?.kind !== 'dsh' && t?.key !== 'dsh')),
    ],
    credsSource: process.env.BAIDU_APP_KEY ? 'env' : cfg.appKey ? 'config' : 'none',
  }
}

/** 读完整设置：配置 + 授权状态，一次给面板。 */
export async function readSettings() {
  const cfg = await loadConfig()
  const tok = await describeToken()
  return { config: publicConfig(cfg), token: tok }
}

/**
 * 写应用凭证。空字符串表示「保持不变」，只有显式传值才覆盖，
 * 避免面板回填时把已存的 secret 抹成空。
 */
export async function setApp({ appKey, appSecret }) {
  const patch = {}
  if (typeof appKey === 'string' && appKey.trim()) patch.appKey = appKey.trim()
  if (typeof appSecret === 'string' && appSecret.trim()) patch.appSecret = appSecret.trim()
  if (Object.keys(patch).length === 0) throw new Error('没给要写入的 AppKey 或 SecretKey')
  const next = await saveConfig(patch)
  return { saved: Object.keys(patch), config: publicConfig(next) }
}

/** 批量替换备份目标；只校验结构，不校验路径是否真实存在（可在别的机器上配置）。 */
export async function setTargets({ targets }) {
  if (!Array.isArray(targets)) throw new Error('targets 必须是数组')
  const workspaces = normalizeWorkspaceTargets(targets)
  const keys = new Set()
  const remotes = new Set(['/DSH备份/.dsh'.toLowerCase()])
  for (const target of workspaces) {
    if (keys.has(target.key)) throw new Error(`工作区标识重复：${target.key}`)
    keys.add(target.key)
    if (!target.remote) continue
    const remote = target.remote.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    if (remotes.has(remote)) throw new Error(`网盘目录重复：${target.remote}`)
    remotes.add(remote)
  }
  const next = await saveConfig({ targets: [defaultTargets()[0], ...workspaces] })
  return { config: publicConfig(next) }
}

/** 宿主 DSH 工作区注册表：按稳定 ID 关联，路径可随注册表变化重解析。 */
export async function workspacesList() {
  await refreshWorkspaces()
  const workspaces = listWorkspaces()
  return { workspaces, available: workspaces.length > 0 }
}

/** 从注册表勾选一个工作区加入备份目标；立即落盘，返回最新公开配置。 */
export async function addWorkspaceTarget({ workspaceId } = {}) {
  const cfg = await addWorkspace({ workspaceId })
  return { config: publicConfig(cfg) }
}

/** 定时备份设置：启用则计算下次触发时间。 */
export async function setSchedule({ enabled, intervalHours }) {
  const hours = Number(intervalHours)
  const safeHours = Number.isFinite(hours) && hours > 0 ? Math.min(24 * 365, hours) : 72
  const nextAt = enabled ? Date.now() + safeHours * 3600_000 : 0
  const next = await saveConfig({ schedule: { enabled: Boolean(enabled), intervalHours: safeHours, nextAt } })
  return { config: publicConfig(next) }
}

/** 其他标量设置（并发、单文件上限）。 */
export async function setOptions({ concurrency, maxFileSizeMb, backupMode }) {
  const patch = {}
  if (backupMode === 'full' || backupMode === 'light') patch.backupMode = backupMode
  if (Number.isFinite(concurrency)) patch.concurrency = Math.max(1, Math.min(16, Math.round(concurrency)))
  if (Number.isFinite(maxFileSizeMb) && maxFileSizeMb > 0) patch.maxFileSizeMb = Math.round(maxFileSizeMb)
  if (Object.keys(patch).length === 0) throw new Error('没给要写入的设置项')
  const next = await saveConfig(patch)
  return { config: publicConfig(next) }
}

/** 设备码授权第一步：返回验证码与网址，交给面板显示。 */
export async function authStart() {
  const cfg = await loadConfig()
  const creds = resolveCreds(cfg)
  if (!creds) throw new Error('还没配置应用凭证，先在「凭证」区填 AppKey / SecretKey。')
  const code = await requestDeviceCode(creds)
  return {
    deviceCode: code.deviceCode,
    userCode: code.userCode,
    verificationUrl: code.verificationUrl,
    expiresIn: code.expiresIn,
    interval: code.interval,
  }
}

/** 设备码授权第二步：轮询换 token 并落盘。待授权时回 pending，由面板继续轮询。 */
export async function authPoll({ deviceCode }) {
  if (!deviceCode) throw new Error('缺少 deviceCode')
  const cfg = await loadConfig()
  const creds = resolveCreds(cfg)
  if (!creds) throw new Error('应用凭证已失效，请重新填写。')
  const r = await pollDeviceToken(deviceCode, creds)
  if (r.pending) return { pending: true }
  await writeToken(r.token)
  return { pending: false, token: await describeToken() }
}

/** 撤销授权：删掉 token.json。 */
export async function authClear() {
  await clearToken()
  return { token: await describeToken() }
}

/**
 * 面板上的暂停/停止/继续：写控制文件，由正在跑的进程消费。
 * 与 MCP 工具共用同一套 control.json 语义。
 */
export async function control(action) {
  if (!['pause', 'resume', 'stop'].includes(action)) throw new Error(`未知控制指令：${action}`)
  const v = await writeControl(action)
  return { control: v }
}

/** 供面板「配置目录」提示用：只回路径，不接受任意路径参数。 */
export function configDir() {
  return { home: HOME, configFile: CONFIG_FILE }
}
