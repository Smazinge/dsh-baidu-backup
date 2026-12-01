// 定时备份的用户配置：存成插件自己的 JSON，由 baidu_backup_schedule 工具读写。
// 不放进 cordis.patch.yml 的 config，是因为这份配置要能在运行中随时改
// （改完立刻重排定时器），而 patch 层改一行会重启插件。
import { readFile, writeFile, mkdir, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, normalize as normalizePath, parse } from 'node:path'

function workspaceValue(value) {
  if (typeof value !== 'string') return null
  const path = value.trim()
  if (!isAbsolute(path) || /[\u0000-\u001f]/.test(path)) return null
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path)) return null
  const normalized = normalizePath(path)
  return normalized === parse(normalized).root ? null : normalized
}

async function validateWorkspace(value) {
  if (value === null || (typeof value === 'string' && !value.trim())) return null
  const path = workspaceValue(value)
  if (!path) throw Object.assign(new Error('请输入本机工作区文件夹的完整路径，需具体到文件夹。'), { status: 400 })
  const resolved = await realpath(path).catch(() => null)
  if (!workspaceValue(resolved) || !(await stat(resolved).catch(() => null))?.isDirectory()) {
    throw Object.assign(new Error('工作区文件夹不存在或无法访问。'), { status: 400 })
  }
  return resolved
}

import { SCHEDULE_FILE } from './paths.js'

export const CONFIG_FILE = SCHEDULE_FILE

export const DEFAULT_SCHEDULE = {
  enabled: false,
  everyHours: null, // 与 dailyAt 二选一；都为 null 时默认 everyHours=6
  dailyAt: null, // "HH:MM"，本地时间
  targets: null, // null = 全部；可用 dsh、space
  profile: 'full',
  concurrency: 6,
  maxFileSizeMb: 3900,
  provider: 'baidu',
  workspacePath: null,
}

function normalize(raw) {
  const cfg = { ...DEFAULT_SCHEDULE, ...(raw && typeof raw === 'object' ? raw : {}) }
  cfg.enabled = Boolean(cfg.enabled)
  if (cfg.everyHours !== null && cfg.everyHours !== undefined) {
    const n = Number(cfg.everyHours)
    cfg.everyHours = Number.isFinite(n) && n >= 1 ? Math.min(168, n) : null
  }
  if (cfg.dailyAt !== null && cfg.dailyAt !== undefined) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(cfg.dailyAt).trim())
    const h = m ? Number(m[1]) : -1
    const min = m ? Number(m[2]) : -1
    cfg.dailyAt = h >= 0 && h <= 23 && min >= 0 && min <= 59 ? `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}` : null
  }
  if (!cfg.everyHours && !cfg.dailyAt) cfg.everyHours = 6
  if (cfg.everyHours && cfg.dailyAt) cfg.everyHours = null // 定点优先
  cfg.profile = cfg.profile === 'light' ? 'light' : 'full'
  cfg.concurrency = Math.max(1, Math.min(16, Math.round(Number(cfg.concurrency) || 6)))
  cfg.maxFileSizeMb = Math.max(1, Math.round(Number(cfg.maxFileSizeMb) || 3900))
  if (Array.isArray(cfg.targets)) {
    const kept = cfg.targets.filter((k) => ['dsh', 'space'].includes(k))
    cfg.targets = kept.length ? [...new Set(kept)] : null
  } else {
    cfg.targets = null
  }
  cfg.provider = cfg.provider === 'quark' ? 'quark' : 'baidu'
  delete cfg.backends
  delete cfg.localWorkspace
  cfg.workspacePath = workspaceValue(cfg.workspacePath)
  delete cfg.remoteRoots
  return cfg
}

export async function readSchedule() {
  try {
    // 剥掉 UTF-8 BOM：Windows PowerShell 的 Set-Content -Encoding UTF8 会写 BOM，
    // 直接 JSON.parse 会抛错，而这里是 catch → 默认值，
    // 结果是整份配置被静默当成「未开启」——排查过一次，别再踩。
    const raw = (await readFile(CONFIG_FILE, 'utf8')).replace(/^\uFEFF/, '')
    return normalize(JSON.parse(raw))
  } catch {
    return normalize({})
  }
}

export async function writeSchedule(patch) {
  const current = await readSchedule()
  const next = normalize({ ...current, ...patch })
  if (Object.hasOwn(patch, 'workspacePath')) next.workspacePath = await validateWorkspace(patch.workspacePath)
  if (next.provider !== current.provider) next.enabled = false
  await mkdir(dirname(CONFIG_FILE), { recursive: true })
  await writeFile(CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8')
  return next
}
