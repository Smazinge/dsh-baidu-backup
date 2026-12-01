// Official Quark Drive Skill CLI only. No HTTP endpoints, tokens, or private CLI configuration.
// https://github.com/quark-clouddrive/quarkclouddrive_offical/tree/main/skills/quarkclouddrive
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as wait } from 'node:timers/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'

function failure(code, message) {
  return Object.assign(new Error(message), { code })
}
const cancelled = () => failure('ABORTED', '夸克备份已取消')
const invalid = () => failure('QUARK_CLI_RESPONSE', '夸克官方 CLI 返回的数据不完整或格式不受支持；请检查 CLI 版本。')
const missing = () => failure('QUARK_CLI_MISSING', '找不到夸克官方 Skill CLI。请先安装，或者将 DSH_QUARK_CLI 指向官方 scripts/quark-drive.cjs 的绝对路径。')
const bytes = (v) => Number.isSafeInteger(v) && v >= 0
const validFid = (v) => typeof v === 'string' && v.length > 0 && !/[\u0000-\u001f]/u.test(v) && !v.startsWith('-')
const validSegment = (v) => typeof v === 'string' && v !== '' && v !== '.' && v !== '..' && !/[/\\\u0000]/u.test(v)
const checkAbort = (signal) => { if (signal?.aborted) throw cancelled() }
const remoteParts = (path) => {
  if (path === '/') return []
  const parts = typeof path === 'string' && path.startsWith('/') ? path.slice(1).split('/') : []
  if (!parts.length || !parts.every(validSegment)) throw failure('QUARK_REMOTE_PATH', '夸克远端路径必须是有效的绝对路径。')
  return parts
}

async function cliEntrypoint(env) {
  const home = homedir()
  const locations = [env.DSH_PROFILE_DIR, env.DSH_HOME, join(home, '.agents'), join(home, '.claude'), join(home, '.openclaw')]
  const paths = env.DSH_QUARK_CLI ? [env.DSH_QUARK_CLI] : [
    ...locations.filter(Boolean).map((root) => join(root, 'skills', 'quarkclouddrive', 'scripts', 'quark-drive.cjs')),
    join(home, '.quarkclouddrive', 'scripts', 'quark-drive.cjs'),
  ]
  for (const path of paths) {
    if (!isAbsolute(path) || basename(path).toLowerCase() !== 'quark-drive.cjs') continue
    try { await access(path); return [path] } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        throw failure('QUARK_CLI_START', '无法读取夸克官方 Skill CLI；请检查安装目录权限。')
      }
    }
  }
  if (env.DSH_QUARK_CLI || process.platform === 'win32') throw missing()
  return [] // POSIX official installer registers a PATH command; never invoke a shell.
}

function cliFailure(row) {
  // Do not surface raw stdout/stderr or authorization material in a provider error.
  const code = row.code
  if (code === -1408 || code === -103 || row.action === 'not_authenticated' ||
      (code < 0 && /未授权|未完成授权|认证|token/i.test(row.msg ?? ''))) {
    return failure('QUARK_UNAUTHORIZED', '夸克网盘未授权或授权已过期。请在当前环境通过夸克官方 Skill 登录后重试。')
  }
  const friendly = ({ 31003: '远端文件冲突', 32003: '夸克网盘剩余空间不足', 32004: '超出夸克网盘单文件大小限制' })[code]
  return failure('QUARK_CLI_ERROR', `夸克官方 CLI 操作失败（${friendly ?? '请检查当前授权范围与 CLI 兼容性'}，代码 ${code}）。`)
}

async function runOfficialCli(command, args, { signal, sessionId, sessionInput, onRecord }) {
  checkAbort(signal)
  const env = { ...process.env }
  const entry = await cliEntrypoint(env)
  checkAbort(signal)
  const exe = entry.length ? process.execPath : 'quarkclouddrive'
  // DSH may be hosted by Electron. Preserve actual host identity/environment;
  // Electron's own Node mode only changes the executable's run mode.
  if (entry.length && process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  // Windows DSH sandbox can block named pipes. Use a private temporary fd
  // and consume incremental NDJSON while the child is still running.
  const scratch = await mkdtemp(join(tmpdir(), 'dsh-quark-cli-'))
  let output, input, child, finished
  try {
    const log = join(scratch, 'stdout.ndjson')
    output = await open(log, 'wx', 0o600)
    input = await open(log, 'r')
    checkAbort(signal)
    child = spawn(exe, [...entry, command, ...args, '--session-id', sessionId,
      ...(sessionInput ? ['--session-input', sessionInput] : [])], {
      signal, env, windowsHide: true, stdio: ['ignore', output.fd, 'ignore'],
    })
    let result, completed, processError, exitCode
    child.on('error', (error) => { processError = error })
    finished = new Promise((done) => child.once('close', (code) => {
      completed = true
      exitCode = code
      done()
    }))
    const decoder = new StringDecoder('utf8')
    const chunk = Buffer.alloc(32 * 1024)
    let offset = 0, pending = ''
    const ingest = (line) => {
      if (!line.trim()) return
      let row
      try { row = JSON.parse(line) } catch { throw invalid() }
      if (!row || typeof row !== 'object') throw invalid()
      if (row.type === 'result') result = row
      else if ((row.type === 'progress' || row.type === 'list') && row.action === command) onRecord?.(row)
    }
    for (;;) {
      checkAbort(signal)
      const alreadyCompleted = completed
      const { bytesRead } = await input.read(chunk, 0, chunk.length, offset)
      if (!bytesRead) {
        if (alreadyCompleted) break
        await wait(100)
        continue
      }
      offset += bytesRead
      pending += decoder.write(chunk.subarray(0, bytesRead))
      if (pending.length > 4 * 1024 * 1024) throw invalid()
      let newline
      while ((newline = pending.indexOf('\n')) >= 0) {
        ingest(pending.slice(0, newline))
        pending = pending.slice(newline + 1)
      }
    }
    checkAbort(signal)
    if (processError?.code === 'ENOENT') throw missing()
    if (processError) throw failure('QUARK_CLI_START', '无法启动夸克官方 Skill CLI。')
    ingest(pending + decoder.end())
    return { result, exitCode }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill()
    await finished
    await input?.close()
    await output?.close()
    await rm(scratch, { recursive: true, force: true })
  }
}

const sessionId = () => `${Math.floor(Date.now() / 1000)}-${randomBytes(3).toString('hex')}`
const newState = (options) => ({ ...options, sessionId: options?.sessionId ?? sessionId(), dirLists: new Map() })

// Factory supplies a narrow command seam for tests; production always executes the official CLI.
export function createQuarkAdapter({ execute = runOfficialCli } = {}) {
  const contexts = new WeakMap()
  function createQuarkContext(options = {}) {
    const context = Object.freeze({})
    contexts.set(context, newState(options))
    return context
  }
  const stateFor = (context, options) => contexts.get(context) ?? newState(options)

  async function call(state, command, args, options = {}, onRecord) {
    const { signal = state.signal, onNotice = state.onNotice } = options
    checkAbort(signal)
    const { result, exitCode } = await execute(command, args, { signal, sessionId: state.sessionId, sessionInput: state.sessionInput, onRecord })
    checkAbort(signal)
    if (typeof result?.notice?.text === 'string' && result.notice.text.trim()) onNotice?.(result.notice.text)
    if (!Number.isInteger(result?.code)) throw invalid()
    if (result.code !== 0) {
      const error = cliFailure(result)
      if (command === 'upload' && result.action === command && exitCode > 0 && result.data && typeof result.data === 'object') {
        // Internal aggregate only; never attach raw CLI output to public errors.
        const { successCount, failedCount, fids } = result.data
        Object.defineProperty(error, 'uploadSummary', { value: { successCount, failedCount, fids } })
      }
      throw error
    }
    if (result.action !== command || exitCode !== 0 || !result.data || typeof result.data !== 'object') throw invalid()
    return { data: result.data }
  }

  async function quarkAccount(options = {}) {
    const { data } = await call(newState(options), 'get-user-info', [], options)
    const { userInfo, vipInfo } = data
    if (!userInfo && !vipInfo) throw invalid()
    const account = {
      nickname: typeof userInfo?.nickname === 'string' ? userInfo.nickname : '',
      vipType: typeof vipInfo?.vipType === 'string' ? vipInfo.vipType : '',
    }
    const used = vipInfo?.used
    const total = vipInfo?.capacity
    const quota = bytes(used) && bytes(total) ? { used, total, available: Math.max(0, total - used) } : null
    return { account, quota }
  }

  async function browse(state, fid, options) {
    const signal = options.signal ?? state.signal
    checkAbort(signal)
    const task = await mkdtemp(join(tmpdir(), 'dsh-quark-'))
    try {
      const { data } = await call(state, 'browse', ['--parent-fid', fid, '--all', '--task-dir', task], options)
      if (typeof data.file_path !== 'string' || data.hasMore !== false || !bytes(data.count)) throw invalid()
      const taskReal = await realpath(task)
      const artifactPath = await realpath(resolve(task, data.file_path))
      const within = relative(taskReal, artifactPath)
      if (!within || isAbsolute(within) || within === '..' || within.startsWith(`..${sep}`) ||
          !(await lstat(artifactPath)).isFile()) throw invalid()
      const byName = new Map()
      const input = createReadStream(artifactPath, { signal })
      const lines = createInterface({ input, crlfDelay: Infinity })
      try {
        for await (const line of lines) {
          checkAbort(signal)
          if (!line.trim()) continue
          const item = JSON.parse(line)
          if (!item || !validSegment(item.filename) || !validFid(item.fid) || item.fid === '0' ||
              (item.file_type !== '0' && item.file_type !== '1') || byName.has(item.filename)) throw invalid()
          const isdir = item.file_type === '0'
          if (!isdir && !bytes(item.size)) throw invalid()
          byName.set(item.filename, { fid: item.fid, isdir, size: isdir ? 0 : item.size })
        }
      } finally {
        lines.close()
        input.destroy()
      }
      if (byName.size !== data.count) throw invalid()
      return byName
    } catch (error) {
      checkAbort(signal)
      if (error instanceof SyntaxError || error.code === 'ENOENT') throw invalid()
      throw error
    } finally {
      await rm(task, { recursive: true, force: true })
    }
  }

  function children(state, fid, options) {
    checkAbort(options.signal ?? state.signal)
    if (!state.dirLists.has(fid)) {
      state.dirLists.set(fid, browse(state, fid, options).catch((error) => {
        state.dirLists.delete(fid)
        throw error
      }))
    }
    return state.dirLists.get(fid)
  }

  async function folder(state, parts, options, create = false) {
    let fid = '0'
    let created = false
    for (const name of parts) {
      const entries = await children(state, fid, options)
      let item = entries.get(name)
      if (!item) {
        if (!create) return null
        // Keep creation requests in the same directory from racing each other.
        state.creating ??= new Map()
        const key = `${fid}\0${name}`
        if (!state.creating.has(key)) {
          const request = call(state, 'create-folder', [`--dir-path=${name}`, '--parent-fid', fid], options)
            .then(({ data }) => {
              if (!validFid(data.fid) || data.fid === '0') throw invalid()
              const dir = { fid: data.fid, isdir: true, size: 0 }
              entries.set(name, dir)
              return dir
            }).finally(() => state.creating.delete(key))
          state.creating.set(key, request)
          created = true
        }
        item = await state.creating.get(key)
      }
      if (!item.isdir) throw failure('QUARK_PATH_CONFLICT', '夸克网盘中目标目录的位置已有同名文件。')
      fid = item.fid
    }
    return { fid, created }
  }

  async function listRemoteRecursive(context, remoteRoot, options = {}) {
    const state = stateFor(context, options)
    const root = await folder(state, remoteParts(remoteRoot), options)
    const result = new Map()
    if (!root) return result
    const seen = new Set([root.fid])
    const queue = [{ fid: root.fid, path: remoteRoot }]
    while (queue.length) {
      const dir = queue.pop()
      for (const [name, item] of await children(state, dir.fid, options)) {
        const path = posix.join(dir.path, name)
        result.set(path, item)
        if (item.isdir) {
          if (seen.has(item.fid)) throw invalid()
          seen.add(item.fid)
          queue.push({ fid: item.fid, path })
        }
      }
    }
    return result
  }

  async function makeDir(context, remotePath, options = {}) {
    return (await folder(stateFor(context, options), remoteParts(remotePath), options, true)).created
  }

  async function hashFile(localPath) {
    // The official uploader computes its own digests; only size is needed here.
    const info = await lstat(localPath)
    if (!info.isFile()) throw failure('QUARK_LOCAL_FILE', '夸克备份仅上传普通文件。')
    return { size: info.size }
  }

  async function uploadFile(context, localPath, remotePath, hashed, options = {}) {
    const state = stateFor(context, options)
    const parts = remoteParts(remotePath)
    const name = parts.pop()
    const filePath = resolve(localPath)
    if (name !== basename(filePath)) throw failure('QUARK_UPLOAD_NAME', '夸克官方 CLI 不能在上传时更改文件名。')
    checkAbort(options.signal ?? state.signal)
    const { size } = await hashFile(filePath)
    if (hashed && size !== hashed.size) throw failure('QUARK_LOCAL_CHANGED', '本地文件大小已变化，请重试备份。')
    const { fid } = await folder(state, parts, options, true)
    const entries = await children(state, fid, options)
    state.uploading ??= new Set()
    const key = `${fid}\0${name}`
    if (entries.has(name) || state.uploading.has(key)) {
      // The documented upload contract has no overwrite flag. Do not delete/rename user files.
      throw failure('QUARK_UPLOAD_CONFLICT', '夸克网盘目标位置已有同名文件或目录，或正在上传同名文件；未发起覆盖上传。')
    }
    state.uploading.add(key)
    try {
      const { data } = await call(state, 'upload', ['--file-path', filePath, '--parent-fid', fid], options, ({ data: p }) => {
        if (bytes(p?.current) && bytes(p?.total) && p.current <= p.total) {
          options.onProgress?.({ uploadedBytes: p.current, totalBytes: p.total })
        }
      })
      if (data.successCount !== 1 || data.fileCount !== 1 || !Array.isArray(data.fids) ||
          data.fids.length !== 1 || !validFid(data.fids[0]) || data.fids[0] === '0' ||
          (data.failedCount != null && data.failedCount !== 0)) throw invalid()
      entries.set(name, { fid: data.fids[0], isdir: false, size })
      return { fid: data.fids[0], size }
    } catch (error) {
      // If the command outcome is uncertain, don't trust this directory's prior snapshot on retry.
      state.dirLists.delete(fid)
      throw error
    } finally {
      state.uploading.delete(key)
    }
  }

  async function uploadBatch(context, files, options = {}) {
    if (!files.length) return []
    const state = stateFor(context, options)
    const signal = options.signal ?? state.signal
    checkAbort(signal)
    const output = files.map(() => ({ error: null }))
    const parent = posix.dirname(files[0].remotePath)
    if (files.some(f => posix.dirname(f.remotePath) !== parent)) throw invalid()
    const { fid } = await folder(state, remoteParts(parent), options, true)
    const entries = await children(state, fid, options)
    state.uploading ??= new Set()
    const candidates = []
    try {
      for (const [i, f] of files.entries()) {
        checkAbort(signal)
        try {
          const path = resolve(f.abs)
          const name = remoteParts(f.remotePath).at(-1)
          if (name !== basename(path)) throw failure('QUARK_UPLOAD_NAME', '夸克官方 CLI 不能在上传时更改文件名。')
          const { size } = await hashFile(path)
          if (size !== f.size) throw failure('QUARK_LOCAL_CHANGED', '本地文件大小已变化，请重试备份。')
          const key = `${fid}\0${name}`
          if (entries.has(name) || state.uploading.has(key)) throw failure('QUARK_UPLOAD_CONFLICT', '夸克网盘目标位置已有同名文件或目录；未发起覆盖上传。')
          state.uploading.add(key)
          candidates.push({ i, path, name, size, key })
        } catch (error) { output[i] = { error } }
      }
      if (!candidates.length) return output
      const expected = new Map(candidates.map(f => [f.name, f]))
      const receipts = new Map()
      const receiptIds = new Set()
      let malformed = false
      let terminalError
      try {
        const { data } = await call(state, 'upload', [...candidates.map(f => f.path), '--parent-fid', fid], options, row => {
          if (row.type === 'progress') {
            const p = row.data
            if (bytes(p?.current) && bytes(p?.total) && p.current <= p.total) {
              options.onProgress?.({ uploadedBytes: p.current, totalBytes: p.total })
            }
          } else if (row.type === 'list' && row.code === 0) {
            const { fileName, fileSize, fileId } = row.data ?? {}
            if (!expected.has(fileName) || expected.get(fileName).size !== fileSize ||
                !validFid(fileId) || fileId === '0' || receipts.has(fileName) || receiptIds.has(fileId)) {
              malformed = true
              return
            }
            receipts.set(fileName, fileId)
            receiptIds.add(fileId)
          }
        })
        if (data.successCount !== candidates.length || data.fileCount !== candidates.length ||
            (data.failedCount != null && data.failedCount !== 0) || !Array.isArray(data.fids) ||
            data.fids.length !== candidates.length || new Set(data.fids).size !== candidates.length ||
            data.fids.some(id => !receiptIds.has(id)) ||
            receipts.size !== candidates.length) malformed = true
      } catch (error) {
        state.dirLists.delete(fid)
        checkAbort(signal)
        if (error.code === 'ABORTED') throw error
        terminalError = error
        // Only a valid business failure can establish a partially successful batch.
        const summary = error.uploadSummary
        if (!summary || summary.successCount !== receipts.size ||
            summary.failedCount !== candidates.length - receipts.size || summary.failedCount < 1 ||
            !Array.isArray(summary.fids) || summary.fids.length !== receipts.size ||
            new Set(summary.fids).size !== receipts.size || summary.fids.some(id => !receiptIds.has(id))) malformed = true
      }
      if (malformed) state.dirLists.delete(fid)
      for (const f of candidates) {
        if (!malformed && receipts.has(f.name)) {
          entries.set(f.name, { fid: receipts.get(f.name), isdir: false, size: f.size })
        } else {
          output[f.i] = { error: terminalError ?? invalid() }
        }
      }
      return output
    } finally {
      for (const f of candidates) state.uploading.delete(f.key)
    }
  }

  return { quarkAccount, createQuarkContext, quarkBackend: Object.freeze({ hashFile, listRemoteRecursive, makeDir, uploadFile, uploadBatch }) }
}

export const { quarkAccount, createQuarkContext, quarkBackend } = createQuarkAdapter()
