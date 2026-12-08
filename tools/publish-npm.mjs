#!/usr/bin/env node
/**
 * 用 npm token 发布当前包。
 *
 * 安全约定：
 * - token 只从环境变量 NPM_TOKEN 读取；
 * - 写进临时目录里的 .npmrc，用 --userconfig 指过去，不碰项目目录和 ~/.npmrc；
 * - 结束后无论成功失败都删除临时目录；
 * - 输出里不回显 token，出错只报 npm 的错误码与消息。
 *
 * 用法：NPM_TOKEN=npm_xxx node tools/publish-npm.mjs [--dry-run]
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DRY = process.argv.includes('--dry-run')
const TOKEN = process.env.NPM_TOKEN || ''
const REGISTRY = 'https://registry.npmjs.org/'

if (!TOKEN && !DRY) {
  console.error('缺少 NPM_TOKEN 环境变量。')
  process.exit(2)
}

const mask = (text) => (TOKEN ? String(text).split(TOKEN).join('***') : String(text))
let dir = ''
try {
  dir = mkdtempSync(path.join(os.tmpdir(), 'npmrc-'))
  const npmrc = path.join(dir, '.npmrc')
  writeFileSync(
    npmrc,
    `registry=${REGISTRY}\n//registry.npmjs.org/:_authToken=${TOKEN}\n`,
    { mode: 0o600 },
  )

  const args = ['publish', '--userconfig', npmrc, '--registry', REGISTRY, '--access', 'public']
  if (DRY) args.push('--dry-run')

  const r = spawnSync('npm', args, { encoding: 'utf8', shell: process.platform === 'win32' })
  const out = mask(`${r.stdout || ''}\n${r.stderr || ''}`).trim()
  const tail = out.split('\n').filter(Boolean).slice(-8).join('\n')

  if (r.status !== 0) {
    console.error(tail || 'npm publish 失败')
    process.exit(1)
  }
  console.log(DRY ? '✓ dry-run 通过（未真正发布）' : '✓ 已发布')
  if (tail) console.log(tail)
} finally {
  if (dir) rmSync(dir, { recursive: true, force: true })
}