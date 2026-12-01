// 跑批编排：把「哪些目录 → 哪些远端」和「一次跑完所有目标」抽出来，
// 让模型工具、插件定时器、命令行脚本三处共用同一份逻辑。
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { runBackup } from './engine.js'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const siblingSpace = fileURLToPath(new URL('../../space', import.meta.url))
const workspace = process.env.DSH_BACKUP_WORKSPACE ||
  (existsSync(siblingSpace) ? siblingSpace : null)

/** 默认备份目标。其他安装可通过宿主环境变量 DSH_BACKUP_WORKSPACE 指定工作区。 */
export const DEFAULT_TARGETS = [
  { key: 'dsh', label: '.dsh（配置 / 技能 / 会话 / 凭据）', local: DSH_HOME, remote: '/DSH备份/.dsh' },
  { key: 'space', label: 'space（工作区）', local: workspace && isAbsolute(workspace) ? workspace : null, remote: '/DSH备份/space' },
]

/** 轻量档跳过的可再生物（相对各备份根目录）。 */
export const LIGHT_EXCLUDES = [
  '月报/05_中间产物',
  '月报/04_模板备份',
  'models',
  'attachments',
  'dsh-runtimes',
  'dsh-windows-mcp',
]

export function pickTargets(keys, workspacePath) {
  const available = workspacePath
    ? DEFAULT_TARGETS.map((target) => target.key === 'space' ? { ...target, local: workspacePath } : target)
    : DEFAULT_TARGETS
  if (!keys || keys.length === 0) return available
  // 内部调用可以传入已经解析好的目标。
  if (typeof keys[0] === 'object' && keys[0] !== null) return keys
  const wanted = new Set(keys)
  const chosen = available.filter((t) => wanted.has(t.key))
  if (chosen.length === 0) {
    throw new Error(`未知的备份目标：${keys.join(', ')}。可选：${DEFAULT_TARGETS.map((t) => t.key).join(', ')}`)
  }
  return chosen
}

/**
 * 依次备份多个目标，返回汇总。
 * 单个目标失败不阻断后续目标（记录进 failed）。
 */
export async function runAllTargets({
  accessToken,
  provider = 'baidu',
  targets,
  workspacePath,
  profile = 'full',
  maxFileSize = 3900 * 1024 * 1024,
  concurrency = 8,
  dryRun = false,
  signal,
  onEvent = () => {},
}) {
  const list = pickTargets(typeof targets === 'string' ? [targets] : targets, workspacePath)
  const excludes = profile === 'light' ? LIGHT_EXCLUDES : []

  const summary = {
    dryRun,
    profile,
    uploaded: 0,
    uploadedBytes: 0,
    skipped: 0,
    failed: [],
    vanished: [],
    toUploadFiles: 0,
    toUploadBytes: 0,
    perTarget: [],
  }

  for (const t of list) {
    const startedAt = Date.now()
    try {
      if (!t.local) throw new Error('未设置工作区路径，请打开「设置 → 网盘备份」填写工作区路径')
      if (signal?.aborted) throw new Error('备份已取消')
      const r = await runBackup({
        accessToken,
        backend: provider,
        localRoot: t.local,
        remoteRoot: t.remote,
        excludes,
        maxFileSize: provider === 'quark' ? 0 : maxFileSize,
        // The official CLI keeps local upload-resume records. Serialize its invocations.
        concurrency: provider === 'quark' ? 1 : concurrency,
        dryRun,
        signal,
        onEvent: (e) => onEvent({ ...e, target: t.key }),
      })
      summary.uploaded += r.uploaded
      summary.uploadedBytes += r.uploadedBytes
      summary.skipped += r.skipped
      summary.toUploadFiles += r.toUploadFiles
      summary.toUploadBytes += r.toUploadBytes
      summary.failed.push(...r.failed.map((f) => ({ ...f, target: t.key })))
      summary.vanished.push(...(r.vanished || []).map((f) => ({ ...f, target: t.key })))
      summary.perTarget.push({
        key: t.key,
        label: t.label,
        local: t.local,
        remote: t.remote,
        scannedFiles: r.scannedFiles,
        scannedBytes: r.scannedBytes,
        uploaded: r.uploaded,
        uploadedBytes: r.uploadedBytes,
        skipped: r.skipped,
        toUploadFiles: r.toUploadFiles,
        toUploadBytes: r.toUploadBytes,
        failed: r.failed.length,
        vanished: (r.vanished || []).length,
        extraRemote: r.extraRemote,
        elapsedMs: Date.now() - startedAt,
      })
    } catch (err) {
      const msg = err?.message || String(err)
      summary.failed.push({ target: t.key, rel: '(整个目标中断)', error: msg })
      summary.perTarget.push({
        key: t.key,
        label: t.label,
        local: t.local,
        remote: t.remote,
        aborted: true,
        error: msg,
        elapsedMs: Date.now() - startedAt,
      })
      onEvent({ type: 'target-fail', target: t.key, message: msg })
    }
  }

  return summary
}
