// token 保管：优先写进 DSH 凭据库（records），拿不到凭据服务时退回私有文件。
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises'
import { join } from 'node:path'

import { DATA_DIR, TOKEN_FILE } from './paths.js'

const OWNER = 'dsh-baidu-backup'
const FALLBACK_DIR = DATA_DIR

// Credentials are isolated by provider; legacy token.json remains the Baidu fallback.
export function tokenFileFor(backend) {
  return backend === 'baidu' ? TOKEN_FILE : join(FALLBACK_DIR, `${backend}-token.json`)
}

export function createTokenStore(credentials, backend = 'baidu') {
  const RECORD_KEY = backend === 'baidu' ? `${OWNER}/token` : `${OWNER}/token/${backend}`
  const FALLBACK_FILE = tokenFileFor(backend)
  const LEGACY_QUARK_FILE = backend === 'quark' ? join(FALLBACK_DIR, 'quark-auth.json') : null

  async function readFromCredentials() {
    if (!credentials) return null
    try {
      const rec = await credentials.readRecord(RECORD_KEY)
      if (!rec) return null
      const value = rec.payload
      if (typeof value === 'object' && value !== null) return value
      if (typeof value === 'string') return JSON.parse(value)
      return null
    } catch {
      return null
    }
  }

  async function readJsonFile(file) {
    try {
      const raw = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw)
      return parsed && Object.keys(parsed).length > 0 ? parsed : null
    } catch {
      return null
    }
  }

  async function readFromFile() {
    const current = await readJsonFile(FALLBACK_FILE)
    if (current || !LEGACY_QUARK_FILE) return current
    // One-way compatibility with the earlier local OAuth probe; never overwrite it.
    return readJsonFile(LEGACY_QUARK_FILE)
  }

  async function writeToCredentials(token) {
    if (!credentials) return false
    try {
      await credentials.modifyRecord(RECORD_KEY, () => ({ kind: 'grant', payload: token }))
      return true
    } catch {
      return false
    }
  }

  async function writeToFile(token) {
    await mkdir(FALLBACK_DIR, { recursive: true })
    await writeFile(FALLBACK_FILE, JSON.stringify(token, null, 2), 'utf8')
    try {
      await chmod(FALLBACK_FILE, 0o600)
    } catch {
      // Windows 上无权限位语义，忽略
    }
    return true
  }

  // 凭据库和文件可能被不同链路（插件 / 独立 CLI）各自刷新过，
  // 取 expiresAt 更新的那一份，避免用到已作废的 refresh_token。
  async function readMerged() {
    const [fromCred, fromFile] = await Promise.all([readFromCredentials(), readFromFile()])
    if (!fromCred) return fromFile
    if (!fromFile) return fromCred
    const a = Number(fromCred.expiresAt) || 0
    const b = Number(fromFile.expiresAt) || 0
    return b > a ? fromFile : fromCred
  }

  return {
    read: readMerged,
    async write(token) {
      const ok = await writeToCredentials(token)
      // 总是同时落一份文件：refresh_token 是一次性的，
      // 刷新后若只写进凭据库，独立 CLI（读文件）就会拿着已失效的旧 refresh_token。
      // 两边必须看到同一份凭据。
      await writeToFile(token)
      return ok ? 'credentials' : 'file'
    },
    async clear() {
      if (credentials) {
        try {
          await credentials.deleteRecord(RECORD_KEY)
        } catch {
          // 记录不存在时忽略
        }
      }
      try {
        await writeFile(FALLBACK_FILE, '{}', 'utf8')
      } catch {
        // 文件不存在时忽略
      }
    },
    location() {
      return credentials ? `凭据库 records/${RECORD_KEY}` : FALLBACK_FILE
    },
    /**
     * 只回元信息，绝不回 token 本身：设置页要用它提示「还有几天到期」。
     * 不触发 refresh。
     */
    async describe() {
      const saved = await readMerged()
      if (!saved?.accessToken) {
        return { present: false, expiresAt: null, hasRefreshToken: false, daysLeft: null }
      }
      const expiresAt = Number(saved.expiresAt) || null
      return {
        present: true,
        expiresAt,
        hasRefreshToken: Boolean(saved.refreshToken),
        daysLeft: expiresAt ? Math.floor((expiresAt - Date.now()) / 86_400_000) : null,
      }
    },
  }
}

/** 取一个可用 access token：快过期就用 refresh_token 换新的。 */
export async function ensureAccessToken(store, { refresh, skewMs = 60_000 }) {
  const saved = await store.read()
  if (!saved?.accessToken) return null
  if (saved.expiresAt && saved.expiresAt - skewMs > Date.now()) return saved.accessToken
  if (!saved.refreshToken) return saved.expiresAt ? null : saved.accessToken
  const fresh = await refresh(saved.refreshToken)
  // refresh_token 一次性：新 token 必须同时落到凭据库和文件，
  // 否则另一条链路（CLI vs 插件）会拿着已作废的 refresh_token 反复失败。
  await store.write(fresh)
  return fresh.accessToken
}