#!/usr/bin/env node
/**
 * 向 awesome-dsh-plugin 提交索引 PR。
 *
 * 流程：fork 上游 → 在 fork 上建分支加一个 YAML → 向上游开 PR。
 * token 只从 GH_TOKEN 读，通过请求头传递，不落盘、不回显。
 *
 * 用法：GH_TOKEN=xxx node tools/submit-market-pr.mjs
 */
const TOKEN = process.env.GH_TOKEN || ''
const UPSTREAM = 'awesome-dsh-plugin/awesome-dsh-plugin'
const OWNER = 'Smazinge'
const REPO = 'dsh-baidu-backup'
const BRANCH = 'add-dsh-baidu-backup'
const FILE = `data/plugins/${OWNER}__${REPO}.yml`

if (!TOKEN) {
  console.error('缺少 GH_TOKEN 环境变量。')
  process.exit(2)
}

const HEADERS = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
}

async function api(method, path, body) {
  const res = await fetch('https://api.github.com' + path, {
    method,
    headers: { ...HEADERS, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  return { status: res.status, json }
}

const ENTRY = `url: https://github.com/${OWNER}/${REPO}
name: ${OWNER}/${REPO}
category: tools
description:
  en: Backs up the DSH data directory and any chosen folders to Baidu Netdisk, with a settings panel, three agent tools, full/light scan modes and scheduled runs.
  zh: 把 DSH 数据目录与自选文件夹备份到百度网盘，带设置面板、三个 agent 工具、全量/轻量模式与定时备份。
icon: https://raw.githubusercontent.com/${OWNER}/${REPO}/main/assets/icon-180.png
`

const BODY = `Submitting \`${OWNER}/${REPO}\` — a Baidu Netdisk backup plugin for DSH.

- [x] Added one file: \`${FILE}\`
- [x] \`package.json\` declares \`dsh.bundle\` (repo root, plugin package is the repo root)
- [ ] Repo is at least 1 day old — created today, so the age gate will go red and then clear by itself as documented
- [x] \`category: tools\` is in the allowed list
- [x] Published on npm as \`${REPO}@1.1.2\` (\`dsh plugin add ${REPO}\` installs it)

What it does: backs up the DSH data directory (\`.dsh\`) in full to \`/DSH备份/.dsh\`, plus any number of user-chosen workspace folders, each with its own Netdisk path. Settings panel with credentials, device-code authorization, target management with a folder browser, full/light scan modes, live progress and scheduled runs; three agent tools (\`baidu_status\`, \`baidu_plan\`, \`baidu_backup\`).
`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const me = await api('GET', '/user')
  if (me.status !== 200) {
    console.error(`token 无效：HTTP ${me.status}`)
    process.exit(1)
  }
  console.log(`✓ token 有效：${me.json.login}`)

  const fork = await api('POST', `/repos/${UPSTREAM}/forks`, { default_branch_only: true })
  if (fork.status === 202 || fork.status === 200) console.log('· 已请求 fork')
  else if (!/already exists/i.test(fork.json?.message || '')) {
    console.error(`fork 失败：HTTP ${fork.status} ${fork.json?.message || ''}`)
    process.exit(1)
  }

  for (let i = 0; i < 20; i += 1) {
    const f = await api('GET', `/repos/${me.json.login}/awesome-dsh-plugin`)
    if (f.status === 200) { console.log('✓ fork 就绪'); break }
    await sleep(3000)
  }

  // 先建分支：内容 API 不能凭空新建分支，要从 main 的提交拉起一个 ref
  const mainRef = await api('GET', `/repos/${me.json.login}/awesome-dsh-plugin/git/ref/heads/main`)
  if (mainRef.status !== 200) {
    console.error(`读 fork 的 main 失败：HTTP ${mainRef.status}`)
    process.exit(1)
  }
  const branchRef = await api('POST', `/repos/${me.json.login}/awesome-dsh-plugin/git/refs`, {
    ref: `refs/heads/${BRANCH}`,
    sha: mainRef.json.object.sha,
  })
  if (branchRef.status === 201) console.log(`✓ 已建分支 ${BRANCH}`)
  else if (branchRef.status === 422) console.log(`· 分支 ${BRANCH} 已存在，复用`)
  else {
    console.error(`建分支失败：HTTP ${branchRef.status} ${branchRef.json?.message || ''}`)
    process.exit(1)
  }

  const existing = await api('GET', `/repos/${me.json.login}/awesome-dsh-plugin/contents/${FILE}`)
  const put = await api('PUT', `/repos/${me.json.login}/awesome-dsh-plugin/contents/${FILE}`, {
    message: `Add ${OWNER}/${REPO}`,
    content: Buffer.from(ENTRY, 'utf8').toString('base64'),
    branch: BRANCH,
    ...(existing.status === 200 ? { sha: existing.json.sha } : {}),
  })
  if (put.status !== 201 && put.status !== 200) {
    console.error(`写文件失败：HTTP ${put.status} ${put.json?.message || ''}`)
    process.exit(1)
  }
  console.log(`✓ 已写入 ${FILE}（分支 ${BRANCH}）`)

  const pr = await api('POST', `/repos/${UPSTREAM}/pulls`, {
    title: `Add ${OWNER}/${REPO}`,
    head: `${me.json.login}:${BRANCH}`,
    base: 'main',
    body: BODY,
    maintainer_can_modify: true,
  })
  if (pr.status === 201) {
    console.log(`✓ PR 已创建：${pr.json.html_url}`)
  } else if (pr.status === 422 && /already exists/i.test(pr.json?.message || '')) {
    console.log('· PR 已存在，无需重复提交')
  } else {
    console.error(`开 PR 失败：HTTP ${pr.status} ${pr.json?.message || ''}`)
    process.exit(1)
  }
}

main().catch((err) => {
  console.error(String(err?.message || err).split(TOKEN).join('***'))
  process.exit(1)
})