// 离线冒烟测试：不联网，只验证扫描、哈希、差异计算、路径映射。
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { scanLocal, diffPlan, remotePathFor } from '../lib/engine.js'
import { hashFile, BLOCK_SIZE } from '../lib/baidu.js'

let pass = 0
let fail = 0
function check(name, cond, extra = '') {
  if (cond) {
    pass += 1
    console.log(`  ✓ ${name}`)
  } else {
    fail += 1
    console.log(`  ✗ ${name} ${extra}`)
  }
}

const root = await mkdtemp(join(tmpdir(), 'dbb-test-'))
try {
  await mkdir(join(root, 'a', 'b'), { recursive: true })
  await mkdir(join(root, 'node_modules', 'x'), { recursive: true })
  await mkdir(join(root, '月报', '05_中间产物'), { recursive: true })
  await writeFile(join(root, 'a', 'b', 'one.txt'), 'hello')
  await writeFile(join(root, 'a', 'two.txt'), 'world!!')
  await writeFile(join(root, 'node_modules', 'x', 'skip.js'), 'nope')
  await writeFile(join(root, '月报', '05_中间产物', 'big.ai'), 'x'.repeat(100))
  await writeFile(join(root, '~$temp.docx'), 'lock')

  console.log('scanLocal')
  const { files, skipped } = await scanLocal(root)
  const rels = files.map((f) => f.rel).sort()
  check('全量档收集 3 个文件', files.length === 3, `实际 ${files.length}: ${rels.join(',')}`)
  check('node_modules 被排除', !rels.some((r) => r.startsWith('node_modules')))
  check('~$ 临时文件被排除', !rels.some((r) => r.startsWith('~$')))
  check('保留中文目录名（全量档不排除月报中间产物）', rels.includes('月报/05_中间产物/big.ai'))
  check('跳过项有记录', skipped.length >= 2)

  console.log('scanLocal + light excludes')
  const light = await scanLocal(root, { excludes: ['月报/05_中间产物'] })
  check('轻量档排除月报中间产物', !light.files.some((f) => f.rel.includes('05_中间产物')))

  console.log('maxFileSize')
  const capped = await scanLocal(root, { maxFileSize: 10 })
  check('超限文件被跳过', !capped.files.some((f) => f.size > 10))

  console.log('hashFile')
  const h = await hashFile(join(root, 'a', 'two.txt'), BLOCK_SIZE)
  check('size 正确', h.size === 7)
  check('单块 MD5 列表长度为 1', h.blockList.length === 1)
  check('整文件 md5 为 32 位 hex', /^[0-9a-f]{32}$/.test(h.md5), h.md5)

  console.log('hashFile 多分片')
  const big = join(root, 'big.bin')
  await writeFile(big, Buffer.alloc(BLOCK_SIZE * 2 + 123, 7))
  const hb = await hashFile(big, BLOCK_SIZE)
  check('3 个分片', hb.blockList.length === 3, String(hb.blockList.length))
  check('分片 MD5 是 base64', hb.blockList.every((b) => /^[A-Za-z0-9+/=]+$/.test(b)))
  await rm(big)

  console.log('remotePathFor / diffPlan')
  check('路径拼接', remotePathFor('/DSH备份/space', 'a/b/one.txt') === '/DSH备份/space/a/b/one.txt')
  const remoteMap = new Map([
    ['/DSH备份/space/a/b/one.txt', { size: 5, isdir: false }],
    ['/DSH备份/space/a/two.txt', { size: 999, isdir: false }],
    ['/DSH备份/space/gone.txt', { size: 1, isdir: false }],
    ['/DSH备份/space/sub', { size: 0, isdir: true }],
  ])
  const plan = diffPlan(files, remoteMap, '/DSH备份/space')
  check('同尺寸跳过 1 个', plan.unchanged.length === 1, JSON.stringify(plan.unchanged.map((f) => f.rel)))
  check('尺寸不同 / 远端缺失需上传 2 个', plan.toUpload.length === 2, JSON.stringify(plan.toUpload.map((f) => f.rel)))
  check('远端多出 1 个文件', plan.extraRemote.length === 1, JSON.stringify(plan.extraRemote))
  check('额外远端不含目录', !plan.extraRemote.includes('/DSH备份/space/sub'))
} finally {
  await rm(root, { recursive: true, force: true })
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail === 0 ? 0 : 1)
