// 插件数据目录（token / 定时配置 / 状态 / 日志）。
// 默认 ~/.dsh-baidu-backup；DSH_BAIDU_BACKUP_HOME 可覆盖，
// 主要给测试用——否则跑测试会读到真实 token 并触发真实备份。
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DATA_DIR = process.env.DSH_BAIDU_BACKUP_HOME || join(homedir(), '.dsh-baidu-backup')

export const TOKEN_FILE = join(DATA_DIR, 'token.json')
export const SCHEDULE_FILE = join(DATA_DIR, 'schedule.json')
export const STATE_FILE = join(DATA_DIR, 'schedule-state.json')
export const stateFileFor = (provider) => provider === 'quark' ? join(DATA_DIR, 'schedule-state-quark.json') : STATE_FILE
export const LOG_FILE = join(DATA_DIR, 'full-run.log')