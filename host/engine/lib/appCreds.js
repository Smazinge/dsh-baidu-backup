// 百度网盘开放平台「应用凭证」（AppKey / SecretKey）。
//
// 这个插件不内置任何人的应用凭证：每位使用者在自己的百度网盘开放平台账号下
// 创建一个应用，把拿到的 AppKey / SecretKey 填进设置页。凭证只存在本机：
//   - 优先存进 DSH 凭据库（<owner>/app）
//   - 同时写一份 ~/.dsh-baidu-backup/app.json（0600），供 DSH 未运行时的 CLI 读取
//   - 环境变量 BAIDU_API_KEY / BAIDU_API_SECRET 可覆盖（适合 CI 或临时排查）
//
// 读取顺序：环境变量 → 凭据库 → 本地文件。SecretKey 永远不回传给页面，只回「已配置」。

import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { DATA_DIR } from './paths.js'

export const OWNER = 'dsh-baidu-backup'
export const RECORD_ID = 'app'
export const RECORD_KEY = `${OWNER}/${RECORD_ID}`
export const APP_FILE = join(DATA_DIR, 'app.json')

/** 没填应用凭证时抛这个，工具层据此给出「去设置里填 AppKey」的提示。 */
export class AppCredsError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AppCredsError'
    this.code = 'APP_NOT_CONFIGURED'
  }
}

function clean(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 校验并规范化应用凭证；不合格时抛 AppCredsError（带可读原因）。 */
export function validateAppCreds(input) {
  const clientId = clean(input?.clientId)
  const clientSecret = clean(input?.clientSecret)
  if (!clientId || !clientSecret) {
    throw new AppCredsError('应用凭证不完整：AppKey 和 SecretKey 都要填。')
  }
  if (/\s/.test(clientId) || /\s/.test(clientSecret)) {
    throw new AppCredsError('应用凭证里不能有空格或换行，请重新复制粘贴。')
  }
  if (clientId.length < 4 || clientId.length > 256 || clientSecret.length < 4 || clientSecret.length > 256) {
    throw new AppCredsError('应用凭证长度不对，请确认复制的是 AppKey 与 SecretKey 本身。')
  }
  return { clientId, clientSecret }
}

export async function readAppFile() {
  try {
    const parsed = JSON.parse((await readFile(APP_FILE, 'utf8')).replace(/^\uFEFF/, ''))
    if (!parsed || typeof parsed !== 'object') return null
    const clientId = clean(parsed.clientId)
    const clientSecret = clean(parsed.clientSecret)
    if (!clientId || !clientSecret) return null
    return { clientId, clientSecret }
  } catch {
    return null
  }
}

async function writeAppFile(creds) {
  await mkdir(dirname(APP_FILE), { recursive: true })
  await writeFile(APP_FILE, JSON.stringify(creds, null, 2), { encoding: 'utf8', mode: 0o600 })
  try {
    await chmod(APP_FILE, 0o600)
  } catch {
    // Windows 上 chmod 基本无效，忽略
  }
}

async function readFromCredentials(credentials) {
  if (!credentials || typeof credentials.readRecord !== 'function') return null
  try {
    const rec = await credentials.readRecord(RECORD_KEY)
    const payload = rec?.payload
    if (!payload) return null
    const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload
    const clientId = clean(parsed?.clientId)
    const clientSecret = clean(parsed?.clientSecret)
    if (!clientId || !clientSecret) return null
    return { clientId, clientSecret }
  } catch {
    return null
  }
}

/**
 * 解析生效的应用凭证。
 * @returns {Promise<{clientId: string, clientSecret: string, source: 'env'|'credentials'|'file'}|null>}
 */
export async function resolveAppCreds(credentials) {
  const envId = clean(process.env.BAIDU_API_KEY)
  const envSecret = clean(process.env.BAIDU_API_SECRET)
  if (envId && envSecret) return { clientId: envId, clientSecret: envSecret, source: 'env' }

  const fromStore = await readFromCredentials(credentials)
  if (fromStore) return { ...fromStore, source: 'credentials' }

  const fromFile = await readAppFile()
  if (fromFile) return { ...fromFile, source: 'file' }

  return null
}

/** 解析凭证，没有就抛（上层转成「去设置里填 AppKey」的提示）。 */
export async function requireAppCreds(credentials) {
  const creds = await resolveAppCreds(credentials)
  if (!creds) {
    throw new AppCredsError(
      '还没配置百度开放平台的应用凭证。请先在「设置 → 百度网盘备份 → 应用凭证」里填写你自己的 AppKey 与 SecretKey。',
    )
  }
  return creds
}

/**
 * 给页面看的状态：只回 AppKey 与「SecretKey 是否已存」，绝不回 SecretKey。
 * @returns {Promise<{configured: boolean, clientId: string|null, secretSet: boolean, source: string|null, location: string}>}
 */
export async function describeAppCreds(credentials) {
  const creds = await resolveAppCreds(credentials)
  return {
    configured: Boolean(creds),
    clientId: creds?.clientId ?? null,
    secretSet: Boolean(creds?.clientSecret),
    source: creds?.source ?? null,
    location: APP_FILE,
  }
}

/** 保存应用凭证：写凭据库（可用时）+ 本地文件（供 CLI）。 */
export async function saveAppCreds(credentials, input) {
  const creds = validateAppCreds(input)
  await writeAppFile(creds)
  if (credentials && typeof credentials.modifyRecord === 'function') {
    try {
      await credentials.modifyRecord(RECORD_KEY, () => ({ kind: 'grant', payload: creds }))
    } catch {
      // 凭据库写不进不影响使用：本地文件已经存好
    }
  }
  return describeAppCreds(credentials)
}

/** 清除应用凭证（换号或换应用时用）。 */
export async function clearAppCreds(credentials) {
  await rm(APP_FILE, { force: true }).catch(() => {})
  if (credentials && typeof credentials.deleteRecord === 'function') {
    try {
      await credentials.deleteRecord(RECORD_KEY)
    } catch {
      // 记录不存在就算了
    }
  }
  return describeAppCreds(credentials)
}
