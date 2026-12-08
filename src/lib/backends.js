import * as baidu from './baidu.js'
import { quarkBackend } from './quark-cli.js'

export const BACKENDS = Object.freeze({
  baidu: { id: 'baidu', label: '百度网盘', ...baidu },
  quark: { id: 'quark', label: '夸克网盘', ...quarkBackend },
})

export function getBackend(id = 'baidu') {
  const backend = BACKENDS[id]
  if (!backend) throw new Error(`未知网盘后端：${id}`)
  return backend
}
