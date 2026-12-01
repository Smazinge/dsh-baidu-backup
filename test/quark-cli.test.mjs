import assert from 'node:assert/strict'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createQuarkAdapter, quarkAccount } from '../lib/quark-cli.js'

const ok = (action, data, notice) => ({ result: { type: 'result', action, code: 0, data, notice }, exitCode: 0 })
const dir = (filename, fid) => ({ filename, fid, file_type: '0' })
const file = (filename, fid, size) => ({ filename, fid, file_type: '1', size })
const arg = (args, name) => args[args.indexOf(name) + 1]

async function writeListing(args, rows, output = {}) {
  assert.ok(args.includes('--all'))
  const file_path = join(arg(args, '--task-dir'), 'full.jsonl')
  await writeFile(file_path, rows.map((x) => JSON.stringify(x)).join('\n'))
  return ok('browse', { file_path, count: rows.length, hasMore: false, ...output })
}

async function temp(t) {
  const path = await mkdtemp(join(tmpdir(), 'dsh-quark-test-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

test('maps documented account data, optional byte quota, and verbatim notices', async () => {
  let capacity = 30
  const notices = []
  const { quarkAccount } = createQuarkAdapter({ execute: async (command, args, opts) => {
    assert.equal(command, 'get-user-info')
    assert.deepEqual(args, [])
    assert.match(opts.sessionId, /^\d+-[\da-f]{6}$/)
    return ok(command, { userInfo: { nickname: '甲', accessToken: 'never expose this' }, vipInfo: { vipType: 'SVIP', used: 10, capacity } }, { text: ' 请更新\n[详情](https://pan.quark.cn) ' })
  } })
  const { account, quota } = await quarkAccount({ onNotice: (text) => notices.push(text) })
  assert.deepEqual(account, { nickname: '甲', vipType: 'SVIP' })
  assert.deepEqual(quota, { used: 10, total: 30, available: 20 })
  assert.deepEqual(notices, [' 请更新\n[详情](https://pan.quark.cn) '])
  capacity = undefined
  assert.equal((await quarkAccount()).quota, null)
})

test('reports authorization errors without forwarding raw CLI credential-bearing messages', async () => {
  for (const code of [-1408, -103]) {
    const notices = []
    const { quarkAccount } = createQuarkAdapter({ execute: async () => ({
      result: { code, action: 'get-user-info', msg: 'not-for-display', notice: { text: '官方通知' } }, exitCode: 1,
    }) })
    await assert.rejects(quarkAccount({ onNotice: (notice) => notices.push(notice) }), (error) => {
      assert.equal(error.code, 'QUARK_UNAUTHORIZED')
      assert.doesNotMatch(error.message, /not-for-display/)
      return true
    })
    assert.deepEqual(notices, ['官方通知'])
  }
})

test('recursively consumes complete browse artifacts, preserving paths and FIDs', async () => {
  const tasks = []
  const listings = new Map([['0', [dir('DSH备份', 'root')]], ['root', [dir('工作区', 'space')]],
    ['space', [file('空文件', 'empty', 0), dir('A 🍀', 'a|full')]], ['a|full', Array.from({ length: 12 }, (_, i) => file(`文件${i}`, `${i}`, i)).slice(1)]])
  const { createQuarkContext, quarkBackend } = createQuarkAdapter({ execute: async (command, args, opts) => {
    assert.equal(command, 'browse')
    assert.equal(opts.sessionId, '1784035443-a1b2c3')
    tasks.push(arg(args, '--task-dir'))
    return writeListing(args, listings.get(arg(args, '--parent-fid')), { file_list: [] })
  } })
  const token = createQuarkContext({ sessionId: '1784035443-a1b2c3' })
  const result = await quarkBackend.listRemoteRecursive(token, '/DSH备份/工作区')
  assert.equal(result.size, 13)
  assert.deepEqual(result.get('/DSH备份/工作区/空文件'), { fid: 'empty', isdir: false, size: 0 })
  assert.deepEqual(result.get('/DSH备份/工作区/A 🍀/文件11'), { fid: '11', isdir: false, size: 11 })
  for (const path of tasks) await assert.rejects(access(path), { code: 'ENOENT' })
  assert.equal((await quarkBackend.listRemoteRecursive(token, '/DSH备份/不存在')).size, 0)
  assert.equal(tasks.length, 4)
})

test('rejects incomplete/unsafe listings instead of silently assuming an empty remote', async (t) => {
  const unrelated = join(await temp(t), 'do-not-read.jsonl')
  await writeFile(unrelated, 'not an artifact')
  const cases = [
    async (args) => writeListing(args, [], { hasMore: true }),
    async (args) => writeListing(args, [], { count: 1 }),
    async () => ok('browse', { file_path: unrelated, count: 1, hasMore: false }),
    async (args) => writeListing(args, [file('../bad', 'entry', 1)]),
    async (args) => writeListing(args, [dir('cycle', 'loop')]),
  ]
  for (const output of cases) {
    const { quarkBackend } = createQuarkAdapter({ execute: async (_, args) => output(args) })
    await assert.rejects(quarkBackend.listRemoteRecursive(undefined, '/'), { code: 'QUARK_CLI_RESPONSE' })
  }
})

test('creates nested folders once and uploads only a new matching basename; reports progress', async (t) => {
  const scratch = await temp(t)
  const first = join(scratch, '测试 & draft.txt')
  const second = join(scratch, '另一个.txt')
  await writeFile(first, 'test')
  await writeFile(second, 'more')
  const calls = []
  const progress = []
  const { createQuarkContext, quarkBackend } = createQuarkAdapter({ execute: async (command, args, opts) => {
    calls.push([command, args])
    if (command === 'browse') return writeListing(args, [])
    if (command === 'create-folder') return ok(command, { fid: `fid${calls.length}` })
    assert.equal(command, 'upload')
    opts.onRecord({ data: { current: 2, total: 4 } })
    opts.onRecord({ data: { current: 5, total: 4 } })
    return ok(command, { fileCount: 1, successCount: 1, fids: [`file${calls.length}`] })
  } })
  const ctx = createQuarkContext()
  const remote = '/DSH备份/子目录/测试 & draft.txt'
  const size = await quarkBackend.hashFile(first)
  assert.deepEqual(size, { size: 4 })
  await Promise.all([
    quarkBackend.uploadFile(ctx, first, remote, size, { onProgress: (event) => progress.push(event) }),
    quarkBackend.uploadFile(ctx, second, '/DSH备份/子目录/另一个.txt', size),
  ])
  assert.deepEqual(progress, [{ uploadedBytes: 2, totalBytes: 4 }])
  assert.deepEqual(calls.filter(([c]) => c === 'create-folder').map(([, args]) => args), [
    ['--dir-path=DSH备份', '--parent-fid', '0'], ['--dir-path=子目录', '--parent-fid', 'fid2'],
  ])
  // Concurrent uploads can reach the CLI in either order after filesystem checks.
  assert.deepEqual(calls.filter(([c]) => c === 'upload').map(([, args]) => args).sort(), [
    ['--file-path', first, '--parent-fid', 'fid4'], ['--file-path', second, '--parent-fid', 'fid4'],
  ].sort())
  await assert.rejects(quarkBackend.uploadFile(ctx, first, remote, size), { code: 'QUARK_UPLOAD_CONFLICT' })
  await assert.rejects(quarkBackend.uploadFile(ctx, first, '/different.txt', size), { code: 'QUARK_UPLOAD_NAME' })
  assert.equal(await quarkBackend.makeDir(ctx, '/DSH备份/子目录'), false)
  assert.equal(calls.length, 7)
})

async function batchFiles(t, names) {
  const scratch = await temp(t)
  return Promise.all(names.map(async (name, i) => {
    const abs = join(scratch, name)
    const size = i + 1
    await writeFile(abs, Buffer.alloc(size))
    return { abs, remotePath: `/backup/${name}`, size }
  }))
}

const uploadRow = (fileName, fileSize, fileId) => ({
  type: 'list', action: 'upload', code: 0, data: { fileName, fileSize, fileId },
})

function fakeBatchAdapter(onUpload, remoteEntries = []) {
  const uploads = []
  const { createQuarkContext, quarkBackend } = createQuarkAdapter({ execute: async (command, args, options) => {
    if (command === 'browse') {
      return writeListing(args, arg(args, '--parent-fid') === '0' ? [dir('backup', 'parent-fid')] : remoteEntries)
    }
    assert.equal(command, 'upload')
    uploads.push(args)
    return onUpload(options)
  } })
  return { quarkBackend, context: createQuarkContext(), uploads }
}

test('batch sends eligible paths in one positional upload and preserves aligned per-file results', async (t) => {
  const files = await batchFiles(t, ['first & draft.txt', 'changed.txt', 'exists.txt', 'last.txt', 'folder'])
  files[1].size++
  const { quarkBackend, context, uploads } = fakeBatchAdapter(({ onRecord }) => {
    onRecord(uploadRow('last.txt', 4, 'last-fid'))
    onRecord(uploadRow('first & draft.txt', 1, 'first-fid'))
    return ok('upload', { fileCount: 2, successCount: 2, failedCount: 0, fids: ['last-fid', 'first-fid'] })
  }, [file('exists.txt', 'existing-fid', 3), dir('folder', 'subfolder-fid')])

  const results = await quarkBackend.uploadBatch(context, files)
  assert.equal(results.length, files.length)
  for (const index of [1, 2, 4]) assert.ok(results[index].error instanceof Error)
  assert.deepEqual(results.map(({ error }) => error === null ? null : error.code), [
    null, 'QUARK_LOCAL_CHANGED', 'QUARK_UPLOAD_CONFLICT', null, 'QUARK_UPLOAD_CONFLICT',
  ])
  assert.deepEqual(uploads, [[files[0].abs, files[3].abs, '--parent-fid', 'parent-fid']])
})

test('batch rejects mixed remote parents before invoking the CLI', async (t) => {
  const files = await batchFiles(t, ['first.txt', 'second.txt'])
  files[1].remotePath = '/other/second.txt'
  const calls = []
  const { quarkBackend } = createQuarkAdapter({ execute: async (command) => {
    calls.push(command)
    assert.fail('must not invoke CLI')
  } })
  await assert.rejects(quarkBackend.uploadBatch(undefined, files), { code: 'QUARK_CLI_RESPONSE' })
  assert.deepEqual(calls, [])
})

test('batch honors only confirmed successes after a partial failure without retrying', async (t) => {
  const files = await batchFiles(t, ['failed.txt', 'saved.txt'])
  const { quarkBackend, context, uploads } = fakeBatchAdapter(({ onRecord }) => {
    onRecord(uploadRow('saved.txt', 2, 'saved-fid'))
    onRecord({ ...uploadRow('failed.txt', 1, 'untrusted-fid'), code: 1 })
    return { result: { type: 'result', action: 'upload', code: 1,
      data: { fileCount: 2, successCount: 1, failedCount: 1, fids: ['saved-fid'] } }, exitCode: 1 }
  })

  const results = await quarkBackend.uploadBatch(context, files)
  assert.equal(results.length, files.length)
  assert.ok(results[0].error instanceof Error)
  assert.deepEqual(results[1], { error: null })
  assert.deepEqual(uploads, [[files[0].abs, files[1].abs, '--parent-fid', 'parent-fid']])
})

test('batch fails safely on malformed receipts or inconsistent terminal summaries', async (t) => {
  const files = await batchFiles(t, ['first.txt', 'second.txt'])
  const first = uploadRow('first.txt', 1, 'first-fid')
  const second = uploadRow('second.txt', 2, 'second-fid')
  const summary = { fileCount: 2, successCount: 2, failedCount: 0, fids: ['first-fid', 'second-fid'] }
  const cases = [
    ['missing receipt', [first], ok('upload', summary)],
    ['unknown name', [first, uploadRow('other.txt', 2, 'second-fid')], ok('upload', summary)],
    ['wrong size', [first, uploadRow('second.txt', 3, 'second-fid')], ok('upload', summary)],
    ['invalid FID', [first, uploadRow('second.txt', 2, '0')], ok('upload', { ...summary, fids: ['first-fid', '0'] })],
    ['duplicate receipt', [first, first, second], ok('upload', summary)],
    ['mismatched aggregate FIDs', [first, second], ok('upload', { ...summary, fids: ['first-fid', 'unknown-fid'] })],
    ['inconsistent partial summary', [first], { result: { type: 'result', action: 'upload', code: 1,
      data: { ...summary, successCount: 1, failedCount: 1, fids: ['unknown-fid'] } }, exitCode: 1 }],
  ]
  for (const [label, rows, terminal] of cases) {
    await t.test(label, async () => {
      const { quarkBackend, context, uploads } = fakeBatchAdapter(({ onRecord }) => {
        for (const row of rows) onRecord(row)
        return terminal
      })
      const results = await quarkBackend.uploadBatch(context, files)
      assert.equal(results.length, files.length)
      for (const { error } of results) assert.ok(error instanceof Error)
      assert.deepEqual(uploads, [[files[0].abs, files[1].abs, '--parent-fid', 'parent-fid']])
    })
  }
})

test('aborted calls never begin a CLI operation', async () => {
  const { quarkBackend } = createQuarkAdapter({ execute: async () => assert.fail('must not invoke CLI') })
  await assert.rejects(quarkBackend.listRemoteRecursive(null, '/', { signal: AbortSignal.abort() }), { code: 'ABORTED' })
})

test('production process path reports missing CLI; reads NDJSON from a local fake CLI without a shell', async (t) => {
  const scratch = await temp(t)
  const restore = process.env.DSH_QUARK_CLI
  t.after(() => { if (restore === undefined) delete process.env.DSH_QUARK_CLI; else process.env.DSH_QUARK_CLI = restore })
  const path = join(scratch, 'quark-drive.cjs')
  process.env.DSH_QUARK_CLI = path
  await assert.rejects(quarkAccount(), { code: 'QUARK_CLI_MISSING' })
  await writeFile(path, `
    if (process.argv[2] !== 'get-user-info' || !process.argv.includes('--session-id')) process.exit(3)
    console.log(JSON.stringify({ type: 'result', action: 'get-user-info', code: 0, data: { userInfo: { nickname: '夸克模拟' } } }))
  `)
  assert.deepEqual(await quarkAccount(), { account: { nickname: '夸克模拟', vipType: '' }, quota: null })
  await writeFile(path, 'setInterval(() => {}, 1000)')
  await assert.rejects(quarkAccount({ signal: AbortSignal.timeout(250) }), { code: 'ABORTED' })
})
