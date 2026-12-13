import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const temp = await mkdtemp(path.join(os.tmpdir(), 'baidu-target-v5-'))
const old = { cfg: process.env.WB_BAIDU_BACKUP_HOME, dsh: process.env.DSH_HOME, workspace: process.env.BAIDU_BACKUP_WORKSPACE, platform: Object.getOwnPropertyDescriptor(process, 'platform') }
try {
  process.env.WB_BAIDU_BACKUP_HOME = temp
  process.env.DSH_HOME = path.join(temp, '.dsh')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  const url = new URL('../host/engine/connector/store.mjs', import.meta.url)
  url.searchParams.set('v', String(Date.now()))
  const store = await import(url.href)
  assert.deepEqual(store.defaultTargets()[0], {
    key: 'dsh', kind: 'dsh', label: 'DSH 用户数据', local: path.join(temp, '.dsh'),
    remote: '/DSH备份/.dsh', includes: true, excludes: ['baidu-backup/resume.json'],
  })

  const config = {
    defaultsVersion: 4,
    appKey: 'keep-key', appSecret: 'keep-secret', concurrency: 6, maxFileSizeMb: 3900,
    targets: [
      { key: 'dsh', kind: 'dsh', label: 'DSH 用户数据', local: path.join(temp, '.dsh'), remote: '/DSH备份/.dsh', excludes: ['old-secret-exclude'] },
      { key: 'workbuddy', label: 'WorkBuddy 配置 / 技能 / 会话', local: path.join(os.homedir(), '.workbuddy'), remote: '/WB备份/.workbuddy', excludes: [] },
      { key: 'workspace', label: '工作区 space（全量）', local: 'H:/wb/space', remote: '/WB备份/space', excludes: [] },
      { key: 'workspace-1', kind: 'workspace', label: 'DSH 工作区（space）', local: 'H:/DSH/space', remote: '/DSH备份/space' },
      { key: 'workspace-custom', kind: 'workspace', label: '额外资料', local: 'E:/docs', remote: '/自选/资料' },
    ],
  }
  const cfgPath = path.join(temp, 'config.json')
  await writeFile(cfgPath, JSON.stringify(config))
  const migrated = await store.loadConfig()
  assert.equal(migrated.defaultsVersion, 10)
  assert.deepEqual(migrated.targets[0], store.defaultTargets()[0])
  assert.deepEqual(migrated.targets.map(t => [t.key,t.label,t.local,t.remote]), [
    ['dsh','DSH 用户数据',path.join(temp,'.dsh'),'/DSH备份/.dsh'],
    ['workspace-1','旧版 WorkBuddy 目录','','/DSH备份/旧版 WorkBuddy 目录'],
    ['workspace-2','我的工作区','',''],
    ['workspace-3','我的工作区','',''],
    ['workspace-4','额外资料','E:/docs','/自选/资料'],
  ])
  assert.equal(migrated.appKey, 'keep-key')
  assert.equal(migrated.appSecret, 'keep-secret')

  // 工作区只填本地目录时，按文件夹名自动补网盘目录；自定义网盘目录不覆盖
  const autoRemote = store.normalizeWorkspaceTargets([
    { key: 'w1', label: '甲', local: 'H:/data/项目甲', remote: '' },
    { key: 'w2', label: '乙', local: 'C:/data/docs/', remote: '' },
    { key: 'w3', label: '丙', local: 'E:/x', remote: '/自定义/丙' },
  ])
  assert.deepEqual(autoRemote.map((t) => t.remote), ['/DSH备份/项目甲', '/DSH备份/docs', '/自定义/丙'])

  const active = store.activeTargets(migrated)
  const fixed = active.find(target => target.kind === 'dsh')
  assert.ok(fixed)
  assert.equal(fixed.includes, true)
  assert.equal(fixed.remote, '/DSH备份/.dsh')
  assert.deepEqual(fixed.excludes, ['baidu-backup/resume.json'])
  assert.ok(active.every(target => target.kind === 'dsh' || target.local))
  assert.ok(active.filter(target => target.kind === 'workspace').every(t => t.includes === false && !Object.hasOwn(t, 'excludes')))
  const saved = JSON.parse(await readFile(cfgPath, 'utf8'))
  assert.equal(saved.defaultsVersion, 10)
  console.log('v9 目标模型通过：固定全量 .dsh、旧默认路径留空待选、多 workspace 保留。')
} finally {
  for (const [key,value] of [['WB_BAIDU_BACKUP_HOME',old.cfg],['DSH_HOME',old.dsh],['BAIDU_BACKUP_WORKSPACE',old.workspace]]) value===undefined?delete process.env[key]:process.env[key]=value
  if(old.platform)Object.defineProperty(process,'platform',old.platform);else delete process.platform
  await rm(temp,{recursive:true,force:true})
}
