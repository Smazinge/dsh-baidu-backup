// 回归：点一次「开始备份」，面板就必须看到「运行中」。
//
// 旧实现的时序问题：宿主应答 backup.run 时，后台任务还没把 running 写进 job.json，
// 面板紧接着读到的仍是上一次任务的快照 → 显示「空闲」→ 用户以为没点上，再点一次。
// 修法：应答前先把「运行中」写进 job.json，应答里也带上任务快照。
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const temp = await mkdtemp(path.join(os.tmpdir(), 'baidu-start-click-'))
const old = process.env.WB_BAIDU_BACKUP_HOME
let server = null
try {
  process.env.WB_BAIDU_BACKUP_HOME = temp

  // 上一次任务的快照：面板若读到它，就会显示「空闲」，用户才会再点一次
  const oldStartedAt = Date.now() - 3_600_000
  await writeFile(path.join(temp, 'job.json'), JSON.stringify({
    running: false, pid: 999999, startedAt: oldStartedAt, finishedAt: oldStartedAt, phase: '完成',
  }))

  // 配置里塞一大段填充：让 loadConfig 慢几十毫秒。
  // 旧实现要等后台任务建好 reporter 才写 job.json，慢一点就能稳定复现「读到旧快照」。
  await writeFile(path.join(temp, 'config.json'), JSON.stringify({
    appKey: 'fake-key',
    appSecret: 'fake-secret',
    defaultsVersion: 10,
    targets: [{
      kind: 'workspace', key: 'w', label: 'w',
      local: path.join(temp, 'not-exist'), remote: '/DSH备份/w',
    }],
    padding: 'x'.repeat(4 * 1024 * 1024),
  }))
  await writeFile(path.join(temp, 'token.json'), JSON.stringify({
    accessToken: 'fake-token', expiresAt: Date.now() + 86_400_000,
  }))

  const mod = await import('../host/index.js')
  let handler = null
  mod.apply({
    webServer: { register: (opts) => { handler = opts.handler; return () => {} } },
    effect: (fn) => fn(),
    inject: () => {},
  })
  assert.equal(typeof handler, 'function', 'rpc 路由未注册')

  server = http.createServer((req, res) => {
    handler(req, res).catch((err) => { res.writeHead(500).end(String(err)) })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const call = async (method, body = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/dsh-baidu-backup/rpc/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return res.json()
  }

  const started = await call('backup.run', { includeDsh: false })
  assert.equal(started.ok, true, `backup.run 应受理：${JSON.stringify(started)}`)
  assert.equal(started.value.started, true)
  assert.equal(started.value.job?.running, true, '应答应带上「运行中」的任务快照')
  assert.equal(started.value.job?.phase, '准备中')

  // 面板收到应答后立刻读 job.json —— 必须已经是这次任务，不能是上一次的旧快照
  const snap = JSON.parse(await readFile(path.join(temp, 'job.json'), 'utf8'))
  assert.equal(snap.pid, process.pid, 'job.json 应已被本次任务接管')
  assert.ok(snap.startedAt > oldStartedAt, 'job.json 不应是上一次任务的旧快照')
  assert.equal(snap.running, true, '面板紧接着读到的应是「运行中」')

  // 第二次点击要明确被拒绝并给出原因（面板会把它显示出来，而不是静默无反应）
  const second = await call('backup.run', { includeDsh: false })
  assert.equal(second.ok, true)
  assert.equal(second.value.started, false, '任务已在跑时应拒绝第二次启动')
  assert.equal(typeof second.value.reason, 'string')
  assert.ok(second.value.reason.length > 0, '拒绝原因不能为空')

  console.log('开始备份单次点击回归通过：应答即带运行态，job.json 已是本次任务，重复点击被明确拒绝。')
} finally {
  if (server) server.close()
  if (old === undefined) delete process.env.WB_BAIDU_BACKUP_HOME
  else process.env.WB_BAIDU_BACKUP_HOME = old
  // 后台任务还会往临时目录写 job.json，等它落定再删
  await new Promise((resolve) => setTimeout(resolve, 500))
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
