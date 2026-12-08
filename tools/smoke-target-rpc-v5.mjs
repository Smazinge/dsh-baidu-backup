import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

const temp = await mkdtemp(path.join(os.tmpdir(), 'baidu-target-rpc-v5-'))
const stub = path.join(temp, 'hook.mjs')
await (await import('node:fs/promises')).writeFile(stub, `export async function resolve(s,c,n){if(s==='@deepseek-ai/dsh-tools')return{url:'data:text/javascript,export%20function%20defineTool(x)%7Breturn%20x%7D',shortCircuit:true};return n(s,c)}\n`)
register(pathToFileURL(stub))
const old={cfg:process.env.WB_BAIDU_BACKUP_HOME,dsh:process.env.DSH_HOME,workspace:process.env.BAIDU_BACKUP_WORKSPACE,plugin:process.env.BAIDU_BACKUP_PLUGIN_DIR}
let server
try {
  process.env.WB_BAIDU_BACKUP_HOME=temp
  process.env.DSH_HOME=path.join(temp,'.dsh')
  process.env.BAIDU_BACKUP_WORKSPACE=path.join(temp,'unused-workspace-default')
  process.env.BAIDU_BACKUP_PLUGIN_DIR=path.join(temp,'plugin')
  const { apply }=await import('../host/index.js')
  let handler
  apply({effect:f=>f(),webServer:{register:o=>(handler=o.handler,()=>{})},inject:()=>{}})
  server=http.createServer((req,res)=>handler(req,res))
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  const url=`http://127.0.0.1:${server.address().port}/dsh-baidu-backup/rpc/settings.setTargets`
  const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json','x-dsh-baidu-backup':'1'},body:JSON.stringify({targets:[
    {key:'dsh',kind:'dsh',local:'E:/forged',remote:'/forged',excludes:['skip.me']},
    {kind:'workspace',key:'w1',label:'项目甲',local:'H:/work/a',remote:'/DSH备份/项目甲'},
    {kind:'workspace',key:'empty',label:'未选路径',local:'',remote:'/DSH备份/未选路径'},
    {kind:'workspace',key:'w2',label:'项目乙',local:'H:/work/b',remote:'/指定/乙'},
  ]})})
  const body=await response.json()
  assert.equal(body.ok,true)
  const targets=body.value.config.targets
  assert.equal(targets.length,4)
  assert.equal(targets[0].local,path.join(temp,'.dsh'))
  assert.equal(targets[0].remote,'/DSH备份/.dsh')
  assert.equal(targets[0].includes,true)
  assert.equal(Object.hasOwn(targets[0],'excludes'),false)
  assert.equal(targets[1].remote,'/DSH备份/项目甲')
  assert.equal(targets[2].local,'')
  assert.equal(targets[2].remote,'/DSH备份/未选路径')
  assert.equal(targets[3].remote,'/指定/乙')
  const cfg=JSON.parse(await readFile(path.join(temp,'config.json'),'utf8'))
  assert.equal(cfg.targets.length,4)
  assert.equal(cfg.targets[0].local,path.join(temp,'.dsh'))
  assert.equal(Object.hasOwn(cfg.targets[0],'excludes'),false)

  const collision = await fetch(url,{method:'POST',headers:{'content-type':'application/json','x-dsh-baidu-backup':'1'},body:JSON.stringify({targets:[
    {key:'same',label:'甲',local:'A:/a',remote:'/same'},
    {key:'same',label:'乙',local:'B:/b',remote:'/other'},
  ]})})
  const collisionBody=await collision.json()
  assert.equal(collisionBody.ok,false)
  assert.match(collisionBody.error,/标识重复/)

  const duplicateRemote = await fetch(url,{method:'POST',headers:{'content-type':'application/json','x-dsh-baidu-backup':'1'},body:JSON.stringify({targets:[
    {key:'a',label:'甲',local:'A:/a',remote:'/same'},
    {key:'b',label:'乙',local:'B:/b',remote:'/same'},
  ]})})
  const duplicateRemoteBody=await duplicateRemote.json()
  assert.equal(duplicateRemoteBody.ok,false)
  assert.match(duplicateRemoteBody.error,/网盘目录重复/)
  console.log('目标 RPC v5 测试通过：固定 DSH、防冲突、多 workspace 保存、remote 自动命名。')
} finally {
  if(server)await new Promise(r=>server.close(r))
  for(const [k,v] of [['WB_BAIDU_BACKUP_HOME',old.cfg],['DSH_HOME',old.dsh],['BAIDU_BACKUP_WORKSPACE',old.workspace],['BAIDU_BACKUP_PLUGIN_DIR',old.plugin]])v===undefined?delete process.env[k]:process.env[k]=v
  await rm(temp,{recursive:true,force:true})
}
