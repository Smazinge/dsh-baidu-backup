import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { scanLocal } from '../host/engine/lib/engine.js'

const parent = await mkdtemp(path.join(os.tmpdir(), 'dsh-fullscan-links-'))
const root = path.join(parent, 'dsh')
const outside = path.join(parent, 'outside')
try {
  await mkdir(path.join(root, 'node_modules', 'linked'), { recursive: true })
  await mkdir(path.join(outside), { recursive: true })
  await writeFile(path.join(root, 'normal.lock'), 'lock')
  await writeFile(path.join(root, '.gitfile'), 'git')
  await mkdir(path.join(root, 'baidu-backup'), { recursive: true })
  await writeFile(path.join(root, 'baidu-backup', 'resume.json'), '{"inFlight":true}')
  await writeFile(path.join(root, 'baidu-backup', 'config.json'), '{"keep":true}')
  await writeFile(path.join(root, 'node_modules', 'linked', 'package.json'), '{}')
  await writeFile(path.join(outside, 'secret.txt'), 'outside')
  await symlink(path.join(root, 'node_modules'), path.join(root, 'node_modules-link'), 'junction')
  await symlink(outside, path.join(root, 'outside-link'), 'junction')
  await symlink(root, path.join(root, 'node_modules', 'linked', 'loop'), 'junction')

  const full = await scanLocal(root, { includeAll: true, excludes: ['baidu-backup/resume.json'] })
  const paths = new Set(full.files.map(file => file.rel.replace(/\\/g, '/')))
  assert.ok(paths.has('normal.lock'))
  assert.ok(paths.has('.gitfile'))
  assert.ok(!paths.has('baidu-backup/resume.json'), 'mutable resume state must not enter the DSH backup')
  assert.ok(paths.has('baidu-backup/config.json'), 'stable plugin configuration remains backed up')
  assert.ok(full.skipped.some(item => item.path === 'baidu-backup/resume.json' && item.reason === 'excluded'))
  assert.ok(paths.has('node_modules/linked/package.json'))
  assert.ok(paths.has('node_modules-link/linked/package.json'))
  assert.ok(![...paths].some(file => file.includes('outside-link')))
  assert.ok(full.skipped.some(item => item.reason === 'symlink-outside-root'))
  assert.ok(full.skipped.some(item => item.reason === 'symlink-cycle'))

  const normal = await scanLocal(root)
  assert.ok(!normal.files.some(file => file.rel.startsWith('node_modules/')))
  assert.ok(!normal.files.some(file => file.rel.endsWith('.lock')))
  console.log('DSH 全量扫描链接测试通过：内部链接跟随、外部链接阻断、循环防护；普通模式默认排除保持。')
} finally {
  await rm(parent, { recursive: true, force: true })
}
