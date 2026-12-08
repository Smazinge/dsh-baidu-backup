#!/usr/bin/env node
/**
 * 用 GitHub Token 自动建仓并推送当前仓库。
 *
 * 安全约定：
 * - token 只从环境变量 GH_TOKEN 读取，不写入 .git/config、不写进 remote URL；
 * - 推送时用 http.extraheader 临时带上认证，命令走 spawn 参数数组，不过 shell；
 * - 任何输出都不打印 token，出错只报状态码与 GitHub 返回的消息。
 *
 * 用法：GH_TOKEN=xxx node tools/publish-github.mjs [--repo dsh-baidu-backup] [--private]
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const REPO = argOf('--repo', 'dsh-baidu-backup')
const PRIVATE = args.includes('--private')
const TOKEN = process.env.GH_TOKEN || ''
const API = 'https://api.github.com'

if (!TOKEN) {
  console.error('缺少 GH_TOKEN 环境变量。')
  process.exit(2)
}

const git = (argv) => {
  const r = spawnSync('git', argv, { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${argv[0]} 失败：${(r.stderr || r.stdout || '').trim().split('\n')[0]}`)
  return (r.stdout || '').trim()
}

async function api(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  return { status: res.status, json, text }
}

function fail(step, r) {
  const msg = r?.json?.message || r?.text || '未知错误'
  console.error(`[${step}] 失败：HTTP ${r?.status} ${msg}`)
  process.exit(1)
}

const main = async () => {
  // 0) 本地检查
  git(['rev-parse', '--is-inside-work-tree'])
  const branch = (() => {
    try { return git(['rev-parse', '--abbrev-ref', 'HEAD']) } catch { return 'main' }
  })()

  // 1) 校验 token
  const me = await api('GET', '/user')
  if (me.status !== 200) fail('校验 token', me)
  const login = me.json.login
  console.log(`✓ token 有效，账号：${login}`)

  // 2) 建仓（已存在则跳过）
  const created = await api('POST', '/user/repos', {
    name: REPO,
    private: PRIVATE,
    description: 'Baidu Netdisk backup plugin for DeepSeek Harness: settings panel plus baidu_status / baidu_plan / baidu_backup tools.',
    has_issues: true,
    has_wiki: false,
    auto_init: false,
  })
  if (created.status === 201) console.log(`✓ 已创建仓库 ${login}/${REPO}`)
  else if (created.status === 422 && /already exists/i.test(created.json?.message || '')) console.log(`· 仓库已存在，直接推送 ${login}/${REPO}`)
  else fail('创建仓库', created)

  const repoUrl = `https://github.com/${login}/${REPO}.git`
  const htmlUrl = `https://github.com/${login}/${REPO}`

  // 3) 把 package.json 的占位地址换成真实地址
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const want = {
    repository: { type: 'git', url: `git+${repoUrl}` },
    homepage: `${htmlUrl}#readme`,
    bugs: { url: `${htmlUrl}/issues` },
  }
  if (JSON.stringify({ repository: pkg.repository, homepage: pkg.homepage, bugs: pkg.bugs }) !== JSON.stringify(want)) {
    Object.assign(pkg, want)
    writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n')
    git(['add', 'package.json'])
    git(['-c', 'user.name=dsh-baidu-backup', '-c', 'user.email=dsh-baidu-backup@users.noreply.github.com',
      'commit', '-m', 'chore: point repository metadata at the published repo'])
    console.log('✓ package.json 仓库地址已更新并提交')
  }

  // 4) 远端（URL 不带 token）
  const remotes = git(['remote']).split('\n').filter(Boolean)
  if (remotes.includes('origin')) git(['remote', 'set-url', 'origin', repoUrl])
  else git(['remote', 'add', 'origin', repoUrl])
  console.log('✓ 已配置 origin')

  // 5) 推送：认证只放在本次命令的 HTTP 头里，不落盘
  const auth = Buffer.from(`x-access-token:${TOKEN}`).toString('base64')
  const push = spawnSync('git', ['-c', `http.extraheader=Authorization: Basic ${auth}`, 'push', '-u', 'origin', branch], {
    encoding: 'utf8',
  })
  if (push.status !== 0) {
    const err = (push.stderr || push.stdout || '').trim().split('\n').slice(-3).join(' ')
    console.error(`[推送] 失败：${err.replace(TOKEN, '***')}`)
    process.exit(1)
  }
  console.log(`✓ 已推送到 ${branch}`)

  // 6) topic（市场收录要求）
  const topics = await api('PUT', `/repos/${login}/${REPO}/topics`, { names: ['dsh-plugin', 'dsh', 'backup', 'baidu'] })
  if (topics.status === 200) console.log('✓ 已设置 topic：dsh-plugin')
  else console.warn(`! topic 设置未生效：HTTP ${topics.status}`)

  console.log('')
  console.log(`仓库地址：${htmlUrl}`)
  console.log('下一步：npm login && npm publish，然后向 awesome-dsh-plugin 提索引 PR（见 docs/PUBLISH.md）。')
}

main().catch((err) => {
  console.error(String(err?.message || err).replace(TOKEN, '***'))
  process.exit(1)
})