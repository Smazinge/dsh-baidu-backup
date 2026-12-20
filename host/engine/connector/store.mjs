// 连接器自己的配置与 token 保管。
// 原插件的 tokenStore 依赖 DSH 凭据服务，这里换成纯文件：
//   ~/.workbuddy/baidu-netdisk-backup/config.json  应用凭证 + 备份目标
//   ~/.workbuddy/baidu-netdisk-backup/token.json   授权凭据（0600）
// 目录可用 WB_BAIDU_BACKUP_HOME 覆盖，主要给测试用，避免碰到真实 token。

import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import { refreshToken } from '../lib/baidu.js'

// 临时文件名序号：同一进程内并发写同一文件时也不会撞名
let writeSeq = 0

export const HOME = process.env.WB_BAIDU_BACKUP_HOME || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'baidu-backup')
export const CONFIG_FILE = join(HOME, 'config.json')
export const TOKEN_FILE = join(HOME, 'token.json')
export const STATE_FILE = join(HOME, 'state.json')
// 共享任务进度：备份可能由插件界面、定时任务或 MCP 工具触发，写入同一个文件，
// 前端无论哪个进程在跑都能读到实时进度，重启后也保留最近一次结果。
export const JOB_FILE = join(HOME, 'job.json')
// 暂停/停止指令：前端写，正在跑的进程（插件 / CLI / MCP）读。
// 用文件而不是内存变量，是因为任务可能不是前端进程自己发起的——
// 靠内存信号就管不到别的进程里跑的那次备份。
export const CONTROL_FILE = join(HOME, 'control.json')
// 断点续传记录：每个未传完的文件记住 uploadid 与已传分片下标。
export const RESUME_FILE = join(HOME, 'resume.json')

// DSH 运行时数据目录；所有其他工作区均由用户在面板中添加。
const WB_HOME = join(homedir(), '.workbuddy')
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const DEFAULTS_VERSION = 10

async function readJson(file) {
  try {
    const raw = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    return parsed && Object.keys(parsed).length > 0 ? parsed : null
  } catch {
    return null
  }
}

async function writeJson(file, value) {
  await mkdir(HOME, { recursive: true })
  const text = JSON.stringify(value, null, 2)
  // 原子落盘：先写同目录临时文件再改名。
  // 直接 writeFile 时，并发读会读到半截 JSON——config.json 一旦被读成残缺，
  // 面板就会误判成「没配凭证」，备份任务当场失败且只留在控制台里。
  const tmp = `${file}.${process.pid}.${writeSeq++}.tmp`
  try {
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, file)
  } catch {
    await rm(tmp, { force: true }).catch(() => {})
    await writeFile(file, text, 'utf8')
  }
  try {
    await chmod(file, 0o600)
  } catch {
    // Windows 无权限位语义，忽略
  }
}

/**
 * 规范化定时配置，兼容旧版 { enabled, mode, hours, at, lastRunAt } 结构。
 * 关键约束：enabled 为真却没有下次时间时，按「现在 + 间隔」补一个，
 * 避免插件刚启动就把 nextAt=0 当成已到期而立刻跑一次备份。
 */
function normalizeSchedule(raw) {
  const base = BASE_CONFIG.schedule
  const src = raw && typeof raw === 'object' ? raw : {}
  const hours = Number(src.intervalHours ?? src.hours)
  const intervalHours = Number.isFinite(hours) && hours > 0 ? Math.min(24 * 365, hours) : base.intervalHours
  const enabled = src.enabled === true
  let nextAt = Number(src.nextAt)
  if (!Number.isFinite(nextAt) || nextAt < 0) nextAt = 0
  if (enabled && !nextAt) nextAt = Date.now() + intervalHours * 3600_000
  if (!enabled) nextAt = 0
  return { enabled, intervalHours, nextAt }
}

/** 固定、只读的 DSH 全量目标；其他目录都作为用户工作区。 */
export function defaultTargets() {
  return [{
    key: 'dsh',
    kind: 'dsh',
    label: 'DSH 用户数据',
    local: DSH_HOME,
    remote: '/DSH备份/.dsh',
    includes: true,
    // Mutable chunk-upload state changes during a DSH-wide backup.
    excludes: ['baidu-backup/resume.json'],
  }]
}

export function normalizeWorkspaceTargets(targets) {
  return (Array.isArray(targets) ? targets : [])
    .filter((target) => target && target.kind !== 'dsh' && target.key !== 'dsh')
    .map((target, index) => {
      const label = String(target.label || `工作区 ${index + 1}`).trim()
      const local = String(target.local || '').trim()
      let remote = String(target.remote || '').trim()
      // 选了本地目录但没填网盘目录时，按文件夹名自动补 /DSH备份/<名称>
      if (!remote && local) {
        let name = basename(local.replace(/[\\/]+$/, ''))
        if (!name || name === '.' || name.includes(':')) name = 'workspace'
        remote = `/DSH备份/${name}`
      }
      const normalized = {
        kind: 'workspace',
        key: String(target.key || `workspace-${index + 1}`),
        label,
        local,
        remote,
      }
      // 勾选工作区按稳定 ID 关联；保留它，路径随 DSH 注册表变化时能重解析。
      if (target.workspaceId) normalized.workspaceId = String(target.workspaceId)
      return normalized
    })
}

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 固定 DSH 目标不接受用户覆盖；旧用户目录迁成可编辑 workspace。 */
function migrateTargets(targets) {
  const workspaces = []
  for (const target of targets || []) {
    if (!target || typeof target !== 'object') continue
    const key = String(target.key || '')
    let local = String(target.local || '').trim()
    const norm = normalizePath(local)
    if (key === 'dsh' && norm === normalizePath(DSH_HOME)) continue

    let label = String(target.label || '').trim()
    let remote = String(target.remote || '').trim()
    if (key === 'workbuddy') {
      label = label && label !== 'WorkBuddy 配置 / 技能 / 会话' ? label : '旧版 WorkBuddy 目录'
      if (!remote || remote === '/WB备份/.workbuddy') remote = `/DSH备份/${label}`
      local = ''
    } else if ((key === 'workspace' || key.startsWith('workspace-') || target.kind === 'workspace') && (
      ['H:/wb/space', 'H:/DSH/space'].map(normalizePath).includes(norm)
      || ['工作区目录', '工作区 space（全量）', 'DSH 工作区（space）'].includes(label)
    )) {
      label = label && !['工作区目录', '工作区 space（全量）', 'DSH 工作区（space）'].includes(label) ? label : '我的工作区'
      if (!remote || ['/WB备份/工作区', '/WB备份/space', '/DSH备份/space'].includes(remote)) remote = ''
      local = ''
    } else if (key === 'dsh') {
      label = label && label !== 'DSH 用户数据' ? label : '旧版 DSH 目录'
      if (!remote || remote === '/DSH备份/.dsh') remote = `/DSH备份/${label}`
    } else {
      label = label || `工作区 ${workspaces.length + 1}`
      if (!remote) remote = `/DSH备份/${label}`
    }
    workspaces.push({ kind: 'workspace', key: `workspace-${workspaces.length + 1}`, label, local, remote })
  }
  return [defaultTargets()[0], ...normalizeWorkspaceTargets(workspaces)]
}

export function activeTargets(cfg, keys) {
  const dsh = defaultTargets()[0]
  const workspaces = normalizeWorkspaceTargets((cfg?.targets || []).filter(target => target?.kind !== 'dsh' && target?.key !== 'dsh'))
  const all = [{ ...dsh, includes: true }, ...workspaces.map(target => ({ ...target, includes: false }))]
  const selected = keys?.length ? all.filter(target => keys.includes(target.key)) : all
  return selected.filter(target => target.local && target.remote).map(target => ({ ...target, includes: target.kind === 'dsh' }))
}

export const BASE_CONFIG = {
  appKey: '',
  appSecret: '',
  workspace: '',
  concurrency: 6,
  maxFileSizeMb: 3900,
  /** light：跳过 node_modules/.git/锁文件等可重建内容；full：工作区也全量扫描。 */
  backupMode: 'light',
  /** 定时备份：enabled 开关、intervalHours 间隔、nextAt 下次时间戳。 */
  schedule: { enabled: false, intervalHours: 72, nextAt: 0 },
}

/** 迁移旧目标，并确保固定 DSH 目标始终存在且地址不可覆盖。 */
export async function loadConfig() {
  const saved = (await readJson(CONFIG_FILE)) || {}
  const cfg = { ...BASE_CONFIG, ...saved }
  cfg.schedule = normalizeSchedule(saved.schedule)
  const oldTargets = Array.isArray(saved.targets) ? saved.targets : []
  const targets = (!saved.defaultsVersion || saved.defaultsVersion < DEFAULTS_VERSION)
    ? migrateTargets(oldTargets)
    : [defaultTargets()[0], ...normalizeWorkspaceTargets(oldTargets.filter(target => target?.kind !== 'dsh' && target?.key !== 'dsh'))]
  const changed = JSON.stringify(targets) !== JSON.stringify(oldTargets) || saved.defaultsVersion !== DEFAULTS_VERSION
  cfg.targets = targets
  cfg.defaultsVersion = DEFAULTS_VERSION
  if (changed) await writeJson(CONFIG_FILE, cfg)
  return cfg
}

export async function saveConfig(patch) {
  const cfg = await loadConfig()
  const next = { ...cfg, ...patch }
  await writeJson(CONFIG_FILE, next)
  return next
}

/* ---------------------------------------------------------------- DSH 工作区注册表 */
// 由宿主注入的 list 函数提供：[{ workspaceId, title, path }]。
// 只保留内存快照，不写进 config；按 workspaceId 关联，路径随注册表变化重解析。
let workspaceLister = () => []
export function setWorkspaceLister(fn) { workspaceLister = typeof fn === 'function' ? fn : () => [] }

export function listWorkspaces() {
  let rows = []
  try { rows = workspaceLister() || [] } catch { rows = [] }
  return rows
    .map((w) => ({
      workspaceId: String(w.workspaceId || w.id || ''),
      title: String(w.title || w.name || ''),
      local: String(w.local || w.path || ''),
    }))
    .filter((w) => w.workspaceId && w.local)
}

/** 已关联的工作区按注册表刷新本地路径与标题；路径变化不删云端文件。 */
export async function refreshWorkspaces() {
  const cfg = await loadConfig()
  const current = new Map(listWorkspaces().map((w) => [w.workspaceId, w]))
  let changed = false
  for (const target of cfg.targets) {
    if (!target.workspaceId) continue
    const hit = current.get(target.workspaceId)
    if (!hit) continue
    if (hit.local && hit.local !== target.local) { target.local = hit.local; changed = true }
    if (hit.title && hit.title !== target.label) { target.label = hit.title; changed = true }
  }
  if (changed) await writeJson(CONFIG_FILE, cfg)
  return cfg
}

/** 从注册表勾选一个工作区：按 workspaceId 去重，网盘目录按标题自动命名。 */
export async function addWorkspace({ workspaceId } = {}) {
  const hit = listWorkspaces().find((w) => w.workspaceId === String(workspaceId || ''))
  if (!hit) throw new Error('工作区不在当前注册表里，请刷新后重试')
  const cfg = await loadConfig()
  if (cfg.targets.some((t) => t.workspaceId === hit.workspaceId)) return cfg
  const name = (hit.title || basename(hit.local.replace(/[\\/]+$/, '')) || 'workspace')
    .replace(/[\\/:*?"<>|]/g, '_')
  let remote = `/DSH备份/${name}`
  const used = new Set(cfg.targets.map((t) => String(t.remote || '').toLowerCase()))
  if (used.has(remote.toLowerCase())) {
    let i = 2
    while (used.has(`${remote}-${i}`.toLowerCase())) i += 1
    remote = `${remote}-${i}`
  }
  cfg.targets.push({
    kind: 'workspace',
    key: `workspace-${Date.now().toString(36)}`,
    label: hit.title || basename(hit.local),
    local: hit.local,
    remote,
    workspaceId: hit.workspaceId,
  })
  await writeJson(CONFIG_FILE, cfg)
  return cfg
}

/**
 * 应用凭证来源优先级：环境变量 > config.json。
 * 环境变量走 mcp.json 的 env，适合不想把 secret 落盘的人。
 */
export function resolveCreds(cfg) {
  const appKey = process.env.BAIDU_APP_KEY || cfg.appKey || ''
  const appSecret = process.env.BAIDU_APP_SECRET || cfg.appSecret || ''
  if (!appKey || !appSecret) return null
  return { clientId: appKey, clientSecret: appSecret, source: process.env.BAIDU_APP_KEY ? 'env' : 'config' }
}

export const readToken = () => readJson(TOKEN_FILE)
export const writeToken = (token) => writeJson(TOKEN_FILE, token)

export async function clearToken() {
  await writeJson(TOKEN_FILE, {})
}

/** 只回元信息，不回 token 本身。 */
export async function describeToken() {
  const saved = await readToken()
  if (!saved?.accessToken) return { present: false, daysLeft: null }
  const expiresAt = Number(saved.expiresAt) || null
  return {
    present: true,
    expiresAt,
    hasRefreshToken: Boolean(saved.refreshToken),
    daysLeft: expiresAt ? Math.floor((expiresAt - Date.now()) / 86_400_000) : null,
  }
}

/**
 * 取一个可用 access token：快过期就刷新。
 * refresh_token 是一次性的，刷新后必须立刻落盘，否则下次拿着已作废的换不出来。
 */
export async function ensureToken(creds) {
  const saved = await readToken()
  if (!saved?.accessToken) return null
  if (saved.expiresAt && saved.expiresAt - 60_000 > Date.now()) return saved.accessToken
  if (!saved.refreshToken) return null
  const fresh = await refreshToken(saved.refreshToken, creds)
  await writeToken(fresh)
  return fresh.accessToken
}

/**
 * 上传基线：记录"上次成功上传时"每个文件的 size 与 mtimeMs。
 *
 * 为什么不用百度返回的 server_mtime 判断改动：
 * 1. 那是服务器时间，还只有秒级精度，跟本机 mtime 没有可比性；
 * 2. 本机时钟与百度差几分钟时，会整体误判——要么全漏，要么每轮全量重传。
 * 拿本机自己记的基线比本机 mtime，是唯一精确且不受时钟影响的做法。
 *
 * 结构：{ "<远端根>": { "<远端路径>": { size, mtimeMs } } }
 */
export async function readState() {
  const raw = await readJson(STATE_FILE)
  return raw && typeof raw === 'object' ? raw : {}
}

export async function writeState(state) {
  await writeJson(STATE_FILE, state)
}

/**
 * 任务进度用「临时文件 + rename」原子落盘。
 * 写入很频繁（每个文件一次），直接 writeFile 会让读取方读到半截 JSON。
 */
export async function writeJob(snapshot) {
  await mkdir(HOME, { recursive: true })
  const tmp = `${JOB_FILE}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(snapshot), 'utf8')
  await rename(tmp, JOB_FILE)
}

export const readJob = () => readJson(JOB_FILE)

// ------------------------------------------------------------------ 控制指令

const EMPTY_CONTROL = { action: 'none', at: 0 }

/**
 * 读暂停/停止指令。任何异常都当成「没有指令」——
 * 控制文件损坏绝不能把正在进行的备份搞崩。
 */
export async function readControl() {
  const raw = await readJson(CONTROL_FILE)
  if (!raw || typeof raw !== 'object') return { ...EMPTY_CONTROL }
  const action = ['pause', 'resume', 'stop'].includes(raw.action) ? raw.action : 'none'
  return { action, at: Number(raw.at) || 0 }
}

export async function writeControl(action) {
  const value = { action, at: Date.now() }
  await writeJson(CONTROL_FILE, value)
  return value
}

export async function clearControl() {
  await writeControl('none')
}

// ------------------------------------------------------------------ 断点续传

/**
 * 结构：{ "<uploadid>": { path, size, mtimeMs, done: [分片下标] } }
 *
 * 为什么记 uploadid：百度分片上传的 uploadid 在会话内有效，接着用它上传
 * 只补缺失分片，已经传上去的分片不用重传。文件传完（create 成功）就删掉这条。
 */
export async function readResume() {
  const raw = await readJson(RESUME_FILE)
  return raw && typeof raw === 'object' ? raw : {}
}

export async function writeResume(map) {
  await writeJson(RESUME_FILE, map)
}
