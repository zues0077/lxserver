#!/usr/bin/env node

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import moduleAlias from 'module-alias'
import { Worker } from 'node:worker_threads'
// @ts-ignore
moduleAlias.addAliases({
  '@renderer': path.join(__dirname, 'modules'),
  '@': __dirname
})

if (typeof (global as any).navigator === 'undefined') {
  (global as any).navigator = { userAgent: 'node.js' }
}

// 必须排在所有 import 之前：桥接 console.* 与登记长定时器，先于其它模块的副作用
import { configureStdoutBridge } from '@/utils/stdoutBridge'

import { initLogger } from '@/utils/log4js'
import { startEventLoopMonitor } from '@/utils/eventLoopMonitor'
import { report as reportBug } from '@/server/utils/bugWatch'
import defaultConfig from './defaultConfig'
import { ENV_PARAMS, File } from './constants'
import { checkAndCreateDirSync } from './utils'

// Declare Env Params Type
type ENV_PARAMS_Type = typeof ENV_PARAMS
type ENV_PARAMS_Value_Type = ENV_PARAMS_Type[number]


process.on('uncaughtException', (err) => {
  console.error('[异常捕获] 未捕获的同步异常:', err)
  reportBug('S1', `[异常捕获] 未捕获的同步异常: ${err?.message || err}`, { stack: (err as any)?.stack })
})
process.on('unhandledRejection', (reason: any) => {
  if (global.lx?.config?.['debug.enabled']) {
    console.error('[异常捕获] 未处理的异步Promise拒绝:', reason)
  } else {
    // 非 DEBUG 模式下精简输出一行，避免第三方音源后台请求失败时刷屏
    const msg = reason?.message || reason || '未知错误'
    // 只给 message 的话无法定位来源——同一个报错既可能出自主进程请求，也可能出自音源脚本，
    // 带一帧调用点能直接区分（2026-10-30 排查 unescaped characters 时就卡在这一步）。
    const frame = typeof reason?.stack === 'string'
      ? String(reason.stack.split('\n').slice(1).find((l: string) => l.trim()) || '').trim().slice(0, 180)
      : ''
    console.warn(`[异步警告] 脚本/网络未捕获异常: ${msg}${frame ? ` @ ${frame}` : ''}`)
    // bugWatch 会按调用栈自动分流：音源脚本帧归 NOISE 不提示，宿主帧才上报
    reportBug('S2', `[异步警告] 脚本/网络未捕获异常: ${msg}`, { stack: reason?.stack })
  }
})

// 独立于主事件循环的看门狗：若自定义源或同步任务卡死主线程，
// worker 仍可发现心跳超时并退出进程，使 Docker restart: always 生效。
const watchdogTimeoutMs = Number(process.env.EVENT_LOOP_WATCHDOG_TIMEOUT_MS ?? 120_000)
if (Number.isFinite(watchdogTimeoutMs) && watchdogTimeoutMs > 0) {
  const heartbeat = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const watchdogWorker = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads')
    const heartbeat = new Int32Array(workerData.buffer)
    const timeoutMs = workerData.timeoutMs
    let lastValue = Atomics.load(heartbeat, 0)
    let lastBeatAt = Date.now()
    while (true) {
      Atomics.wait(heartbeat, 0, lastValue, Math.min(10000, timeoutMs))
      const currentValue = Atomics.load(heartbeat, 0)
      if (currentValue !== lastValue) {
        lastValue = currentValue
        lastBeatAt = Date.now()
        continue
      }
      if (Date.now() - lastBeatAt >= timeoutMs) {
        console.error('[看门狗] 主事件循环心跳超时（' + timeoutMs + 'ms），正在退出进程以触发容器重启')
        // 主线程侧记录 P0（worker 内无法直接 import bugWatch），先通知再退出
        try { parentPort?.postMessage({ type: 'watchdog-timeout', timeoutMs }) } catch (e) {}
        try { process.kill(process.pid, 'SIGTERM') } catch (e) {}
        setTimeout(() => { try { process.kill(process.pid, 'SIGKILL') } catch (e) {} }, 5000)
        break
      }
    }
  `, { eval: true, workerData: { buffer: heartbeat.buffer, timeoutMs: watchdogTimeoutMs } })
  watchdogWorker.on('message', (msg: any) => {
    if (msg?.type === 'watchdog-timeout') {
      reportBug('S4', `[看门狗] 主事件循环心跳超时（${msg.timeoutMs}ms），进程即将退出`, { forceLevel: 'P0' })
    }
  })
  watchdogWorker.on('error', (err: Error) => {
    console.error('[看门狗] Worker 异常:', err.message)
    reportBug('S4', `[看门狗] Worker 异常: ${err.message}`, { forceLevel: 'P0' })
  })
  watchdogWorker.unref()
  const watchdogHeartbeat = setInterval(() => {
    Atomics.add(heartbeat, 0, 1)
    Atomics.notify(heartbeat, 0)
  }, 5000)
  if (typeof watchdogHeartbeat.unref === 'function') watchdogHeartbeat.unref()
  process.on('exit', () => {
    clearInterval(watchdogHeartbeat)
    void watchdogWorker.terminate()
  })
}

let envParams: Partial<Record<Exclude<ENV_PARAMS_Value_Type, 'LX_USER_'>, string>> = {}
let envUsers: LX.User[] = []
const envParamKeys = Object.values(ENV_PARAMS).filter(v => v != 'LX_USER_')
const parseBool = (val?: string): boolean | undefined => {
  if (val === undefined || val === null || val === '') return undefined
  const str = String(val).trim().toLowerCase()
  if (['true', '1', 'yes', 'y', 'on'].includes(str)) return true
  if (['false', '0', 'no', 'n', 'off'].includes(str)) return false
  return undefined
}
const setBoolConfig = <K extends keyof LX.Config>(key: K, val?: string) => {
  const parsed = parseBool(val)
  if (parsed !== undefined) {
    // @ts-expect-error
    global.lx.config[key] = parsed
  }
}

{
  const envLog = [
    ...(envParamKeys.map(e => [e, process.env[e]]) as Array<[Exclude<ENV_PARAMS_Value_Type, 'LX_USER_'>, string]>).filter(([k, v]) => {
      if (!v) return false
      envParams[k] = v
      return true
    }),
    ...Object.entries(process.env)
      .filter(([k, v]) => {
        if (k.startsWith('LX_USER_') && !!v) {
          const name = k.replace('LX_USER_', '')
          if (name) {
            envUsers.push({
              name,
              password: v,
            })
            return true
          }
        }
        return false
      }),
  ].map(([e, v]) => `${e}: ${v as string}`)
  if (envLog.length) console.log(`Load env: \n  ${envLog.join('\n  ')}`)
}

let lastConfigHash = ''
const getConfigHash = (filePath: string) => {
  try {
    if (!fs.existsSync(filePath)) return ''
    const content = fs.readFileSync(filePath)
    return crypto.createHash('md5').update(content).digest('hex')
  } catch {
    return ''
  }
}

const dataPath = envParams.DATA_PATH ?? path.join(__dirname, '../data')
const resolvedConfigPath = process.env.CONFIG_PATH || path.join(dataPath, 'config.js')

// [本地配置备份] 每天一份 config-YYYY-MM-DD.js，保留可配置天数（见 configBackup.*）
let lastBackupDate = ''

const getConfigBackupDir = (): string => {
  const dir = global.lx?.config['configBackup.dir']
  if (dir && typeof dir === 'string' && dir.trim()) {
    const p = dir.trim()
    return path.isAbsolute(p) ? p : path.join(dataPath, p)
  }
  return path.join(dataPath, 'backups')
}

const getConfigBackupRetention = (): number => {
  const days = global.lx?.config['configBackup.retentionDays']
  return typeof days === 'number' && days > 0 ? days : 7
}

const pad2 = (n: number) => String(n).padStart(2, '0')
const getTodayStr = () => {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

const getTimestampStr = () => {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
}

// 清理超过保留期的本地配置备份（按文件 mtime 判断）
const cleanOldConfigBackups = () => {
  const backupDir = getConfigBackupDir()
  try {
    if (!fs.existsSync(backupDir)) return
    const cutoff = Date.now() - getConfigBackupRetention() * 24 * 60 * 60 * 1000
    for (const name of fs.readdirSync(backupDir)) {
      if (!/^config-.*\.js$/.test(name)) continue
      const fp = path.join(backupDir, name)
      try {
        if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp)
      } catch { /* ignore */ }
    }
  } catch (err) {
    console.error('[Config] Failed to clean old config backups:', err)
  }
}

// 迁移旧备份：当配置了自定义备份目录时，自动将默认路径（data/backups）下的历史备份搬迁过来
const migrateConfigBackups = (targetBackupDir: string) => {
  const legacyDir = path.join(dataPath, 'backups')
  if (path.resolve(targetBackupDir) === path.resolve(legacyDir) || !fs.existsSync(legacyDir)) return
  try {
    fs.mkdirSync(targetBackupDir, { recursive: true })
    for (const name of fs.readdirSync(legacyDir)) {
      if (!/^config-.*\.js$/.test(name)) continue
      const src = path.join(legacyDir, name)
      const dst = path.join(targetBackupDir, name)
      if (!fs.existsSync(dst)) {
        try {
          fs.renameSync(src, dst)
          console.log(`[Config] Migrated backup ${name} -> ${targetBackupDir}`)
        } catch (e) {
          console.warn(`[Config] Failed to migrate backup ${name}:`, e)
        }
      }
    }
    if (fs.readdirSync(legacyDir).length === 0) {
      try { fs.rmdirSync(legacyDir) } catch { }
    }
  } catch (err) {
    console.warn('[Config] Error during config backup migration:', err)
  }
}

// 每天自动备份一次（同日覆盖），备份后顺带清理过期文件
const backupConfig = () => {
  if (global.lx?.config['configBackup.enable'] === false) return
  const backupDir = getConfigBackupDir()
  migrateConfigBackups(backupDir)
  const dateStr = getTodayStr()
  if (dateStr === lastBackupDate) return
  try {
    if (!global.lx?.configPath || !fs.existsSync(global.lx.configPath)) return
    fs.mkdirSync(backupDir, { recursive: true })
    fs.copyFileSync(global.lx.configPath, path.join(backupDir, `config-${dateStr}.js`))
    lastBackupDate = dateStr
    console.log(`[Config] Local backup saved to ${backupDir}/config-${dateStr}.js`)
  } catch (err) {
    console.error('[Config] Failed to backup config:', err)
  }
  cleanOldConfigBackups()
}

// 手动立即备份一次（精确到秒时间戳，不覆盖当天的自动备份）
const backupConfigNow = (): { success: boolean, filename?: string, error?: string } => {
  const backupDir = getConfigBackupDir()
  try {
    if (!global.lx?.configPath || !fs.existsSync(global.lx.configPath)) {
      return { success: false, error: 'Config file not found' }
    }
    fs.mkdirSync(backupDir, { recursive: true })
    const filename = `config-manual-${getTimestampStr()}.js`
    fs.copyFileSync(global.lx.configPath, path.join(backupDir, filename))
    console.log(`[Config] Manual backup saved to ${backupDir}/${filename}`)
    return { success: true, filename }
  } catch (err: any) {
    console.error('[Config] Failed to perform manual backup:', err)
    return { success: false, error: err.message || String(err) }
  }
}

const saveConfigToFile = () => {
  const content = `module.exports = ${JSON.stringify(global.lx.config, null, 2)}`
  try {
    const targetDir = path.dirname(global.lx.configPath)
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true })
    }
    fs.writeFileSync(global.lx.configPath, content)
    lastConfigHash = crypto.createHash('md5').update(content).digest('hex')
    // console.log('Current memory config saved to ' + global.lx.configPath)
    backupConfig()
  } catch (err) {
    console.error('Failed to save config file:', err)
  }
}

global.lx = {
  logPath: envParams.LOG_PATH ?? path.join(__dirname, '../logs'),
  dataPath,
  userPath: path.join(dataPath, File.userDir),
  config: defaultConfig,
  staticPath: process.env.STATIC_PATH ?? path.join(process.cwd(), 'public'),
  configPath: resolvedConfigPath,
  saveConfig: saveConfigToFile,
  backupConfigNow,
  getConfigBackupDir,
}

// stdout.log 与 app.log / errors.log 统一到同一个日志目录：
// stdoutBridge 是第一个 import，模块加载时 global.lx 尚未赋值，只能先按 env 初始化，
// 这里在 global.lx 落地后补一次重定位（消除两套 LOG_PATH 口径，见 P-1430 / P-1108）。
configureStdoutBridge(global.lx.logPath)

const mergeConfigFileEnv = (config: Partial<Record<ENV_PARAMS_Value_Type, string>>) => {
  const envLog = []
  for (const [k, v] of Object.entries(config).filter(([k]) => k.startsWith('env.'))) {
    const envKey = k.replace('env.', '') as keyof typeof envParams
    let value = String(v)
    if (envParamKeys.includes(envKey)) {
      if (envParams[envKey] == null) {
        envLog.push(`${envKey}: ${value}`)
        envParams[envKey] = value
      }
    } else if (envKey.startsWith('LX_USER_') && value) {
      const name = k.replace('LX_USER_', '')
      if (name) {
        envUsers.push({
          name,
          password: value,
        })
        envLog.push(`${envKey}: ${value}`)
      }
    }
  }
  if (envLog.length) console.log(`Load config file env:\n  ${envLog.join('\n  ')}`)
}

const margeConfig = (p: string) => {
  let config
  try {
    config = path.extname(p) == '.js'
      ? require(p)
      : JSON.parse(fs.readFileSync(p).toString()) as LX.Config
  } catch (err: any) {
    console.warn('Read config error: ' + (err.message as string))
    return false
  }
  const newConfig = { ...global.lx.config }
  for (const key of Object.keys(defaultConfig) as Array<keyof LX.Config>) {
    // @ts-expect-error
    if (config[key] !== undefined) newConfig[key] = config[key]
  }

  // 配置文件里存在、但 defaultConfig 没声明的键也要保留。
  // 这类键只可能来自后台面板（典型：qishui.signerUrl 汽水签名器地址，它有意不放进 Config 类型），
  // 以前只按 defaultConfig 的键白名单复制 → 重启后这些值被静默丢弃，
  // 再发生一次 saveConfig（改任何设置/退出登录都会触发）就永久写没了，
  // 表现为「重启后汽水只剩 30 秒试听、签名器显示未配置」。
  for (const key of Object.keys(config)) {
    if (key in defaultConfig) continue
    // @ts-expect-error 面板专用键不在 Config 类型里
    if (config[key] !== undefined) newConfig[key] = config[key]
  }

  console.log('[配置] 加载配置文件: ' + p)
  if (newConfig.users.length) {
    const users: LX.UserConfig[] = []
    for (const user of newConfig.users) {
      users.push({
        ...user,
        dataPath: '',
      })
    }
    newConfig.users = users
  }
  global.lx.config = newConfig

  mergeConfigFileEnv(config)
  return true
}

// 配置文件加载与平滑迁移
const activeConfigPath = global.lx.configPath
const rootLegacyConfigPath = path.join(process.cwd(), 'config.js')
const bundledConfigPath = path.join(__dirname, '../config.js')

if (fs.existsSync(activeConfigPath)) {
  margeConfig(activeConfigPath)
} else {
  // 如果当前目标配置文件尚不存在（例如首次启动或从旧版升级）
  // 优先尝试从根目录的旧 config.js 迁移过来
  const candidateLegacy = fs.existsSync(rootLegacyConfigPath)
    ? rootLegacyConfigPath
    : (fs.existsSync(bundledConfigPath) ? bundledConfigPath : null)

  if (candidateLegacy && path.resolve(candidateLegacy) !== path.resolve(activeConfigPath)) {
    try {
      const targetDir = path.dirname(activeConfigPath)
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true })
      }
      fs.copyFileSync(candidateLegacy, activeConfigPath)
      console.log(`[Config] Initialized config in data dir: copied ${candidateLegacy} -> ${activeConfigPath}`)
      margeConfig(activeConfigPath)
    } catch (e: any) {
      console.warn(`[Config] Failed to copy legacy config to ${activeConfigPath}:`, e.message)
      margeConfig(candidateLegacy)
    }
  }
}

// 显式指定的 CONFIG_PATH 具有最高配置文件优先级
if (envParams.CONFIG_PATH && fs.existsSync(envParams.CONFIG_PATH) && path.resolve(envParams.CONFIG_PATH) !== path.resolve(activeConfigPath)) {
  margeConfig(envParams.CONFIG_PATH)
}
if (envParams.PROXY_HEADER) {
  global.lx.config['proxy.enabled'] = true
  global.lx.config['proxy.header'] = envParams.PROXY_HEADER
}
if (envParams.MAX_SNAPSHOT_NUM) {
  const num = parseInt(envParams.MAX_SNAPSHOT_NUM)
  if (!isNaN(num)) global.lx.config.maxSnapshotNum = num
}
if (envParams.LIST_ADD_MUSIC_LOCATION_TYPE) {
  switch (envParams.LIST_ADD_MUSIC_LOCATION_TYPE) {
    case 'top':
    case 'bottom':
      global.lx.config['list.addMusicLocationType'] = envParams.LIST_ADD_MUSIC_LOCATION_TYPE
      break
  }
}
if (envParams.ADMIN_PASSWORD) {
  global.lx.config['admin.password'] = envParams.ADMIN_PASSWORD
}
if (envParams.WEBDAV_ENABLE !== undefined) {
  setBoolConfig('webdav.enable', envParams.WEBDAV_ENABLE)
}
if (envParams.WEBDAV_URL) {
  global.lx.config['webdav.url'] = envParams.WEBDAV_URL
}
if (envParams.WEBDAV_USERNAME) {
  global.lx.config['webdav.username'] = envParams.WEBDAV_USERNAME
}
if (envParams.WEBDAV_PASSWORD) {
  global.lx.config['webdav.password'] = envParams.WEBDAV_PASSWORD
}
if (envParams.WEBDAV_SYNC_PATH) {
  global.lx.config['webdav.syncPath'] = envParams.WEBDAV_SYNC_PATH
}
if (envParams.WEBDAV_BACKUP_PATH) {
  global.lx.config['webdav.backupPath'] = envParams.WEBDAV_BACKUP_PATH
}
if (envParams.SYNC_INTERVAL) {
  const interval = parseInt(envParams.SYNC_INTERVAL)
  if (!isNaN(interval)) global.lx.config['sync.interval'] = interval
}
if (envParams.BACKUP_INTERVAL) {
  const backupInterval = parseInt(envParams.BACKUP_INTERVAL)
  if (!isNaN(backupInterval)) global.lx.config['sync.backupInterval'] = backupInterval
}
if (envParams.WEBDAV_EXCLUDE_CACHE !== undefined) {
  setBoolConfig('webdav.excludeCache', envParams.WEBDAV_EXCLUDE_CACHE)
}
if (envParams.WEBDAV_EXCLUDE_MUSIC !== undefined) {
  setBoolConfig('webdav.excludeMusic', envParams.WEBDAV_EXCLUDE_MUSIC)
}

if (envParams.USER_ENABLE_PATH !== undefined) {
  setBoolConfig('user.enablePath', envParams.USER_ENABLE_PATH)
}
if (envParams.USER_ENABLE_ROOT !== undefined) {
  setBoolConfig('user.enableRoot', envParams.USER_ENABLE_ROOT)
}
if (envParams.ENABLE_DEBUG !== undefined) {
  setBoolConfig('debug.enabled', envParams.ENABLE_DEBUG)
}
if (envParams.PORT) {
  const port = parseInt(envParams.PORT, 10)
  if (!isNaN(port) && port > 0) global.lx.config.port = port
}
if (envParams.PLAYER_NAME) {
  global.lx.config['player.name'] = envParams.PLAYER_NAME
}
if (envParams.ENABLE_WEBPLAYER_AUTH !== undefined) {
  setBoolConfig('player.enableAuth', envParams.ENABLE_WEBPLAYER_AUTH)
}
if (envParams.WEBPLAYER_PASSWORD) {
  global.lx.config['player.password'] = envParams.WEBPLAYER_PASSWORD
}
if (envParams.DISABLE_TELEMETRY !== undefined) {
  setBoolConfig('disableTelemetry', envParams.DISABLE_TELEMETRY)
}
if (envParams.ENABLE_PUBLIC_USER_RESTRICTION !== undefined) {
  setBoolConfig('user.enablePublicRestriction', envParams.ENABLE_PUBLIC_USER_RESTRICTION)
}
if (envParams.ENABLE_PUBLIC_NON_ADMIN_LOCAL_MUSIC !== undefined) {
  setBoolConfig('user.enablePublicNonAdminLocalMusic', envParams.ENABLE_PUBLIC_NON_ADMIN_LOCAL_MUSIC)
}
if (envParams.ENABLE_PUBLIC_NON_ADMIN_BROWSER_DOWNLOAD !== undefined) {
  setBoolConfig('user.enablePublicNonAdminBrowserDownload', envParams.ENABLE_PUBLIC_NON_ADMIN_BROWSER_DOWNLOAD)
}
if (envParams.ENABLE_PUBLIC_NON_ADMIN_SERVER_CACHE !== undefined) {
  setBoolConfig('user.enablePublicNonAdminServerCache', envParams.ENABLE_PUBLIC_NON_ADMIN_SERVER_CACHE)
}
if (envParams.ENABLE_PUBLIC_FAVORITES !== undefined) {
  setBoolConfig('user.enablePublicFavorites', envParams.ENABLE_PUBLIC_FAVORITES)
}
if (envParams.ENABLE_PUBLIC_NON_ADMIN_ACCESS !== undefined) {
  setBoolConfig('user.enablePublicNonAdminAccess', envParams.ENABLE_PUBLIC_NON_ADMIN_ACCESS)
}
if (envParams.ENABLE_CUSTOM_MUSIC_DIR !== undefined) {
  setBoolConfig('user.enableCustomMusicDir', envParams.ENABLE_CUSTOM_MUSIC_DIR)
}
if (envParams.ENABLE_LOGIN_USER_CACHE_RESTRICTION !== undefined) {
  setBoolConfig('user.enableLoginCacheRestriction', envParams.ENABLE_LOGIN_USER_CACHE_RESTRICTION)
}
if (envParams.ENABLE_CACHE_SIZE_LIMIT !== undefined) {
  setBoolConfig('user.enableCacheSizeLimit', envParams.ENABLE_CACHE_SIZE_LIMIT)
}
if (envParams.CACHE_SIZE_LIMIT) {
  global.lx.config['user.cacheSizeLimit'] = parseInt(envParams.CACHE_SIZE_LIMIT) || 2000
}
if (envParams.PROXY_ALL_ENABLED !== undefined) {
  setBoolConfig('proxy.all.enabled', envParams.PROXY_ALL_ENABLED)
}
if (envParams.PROXY_ALL_ADDRESS) {
  global.lx.config['proxy.all.address'] = envParams.PROXY_ALL_ADDRESS
}
if (envParams.ADMIN_PATH !== undefined) {
  global.lx.config['admin.path'] = envParams.ADMIN_PATH
}
if (envParams.PLAYER_PATH !== undefined) {
  global.lx.config['player.path'] = envParams.PLAYER_PATH
}
if (envParams.SUBSONIC_ENABLE !== undefined) {
  setBoolConfig('subsonic.enable', envParams.SUBSONIC_ENABLE)
}
if (envParams.SUBSONIC_PATH !== undefined) {
  global.lx.config['subsonic.path'] = envParams.SUBSONIC_PATH
}
if (envParams.SUBSONIC_PORT !== undefined) {
  const port = parseInt(envParams.SUBSONIC_PORT, 10)
  if (!isNaN(port) && port >= 0) global.lx.config['subsonic.port'] = port
}
if (envParams.SUBSONIC_ENABLE_DEBUG !== undefined) {
  setBoolConfig('subsonic.enableDebug', envParams.SUBSONIC_ENABLE_DEBUG)
}
if (envParams.SUBSONIC_ONLINE_SEARCH !== undefined) {
  setBoolConfig('subsonic.onlineSearch', envParams.SUBSONIC_ONLINE_SEARCH)
}
if (envParams.SUBSONIC_ONLINE_SEARCH_MODE) {
  const mode = envParams.SUBSONIC_ONLINE_SEARCH_MODE as any
  if (['fallback', 'merge', 'local_only'].includes(mode)) {
    global.lx.config['subsonic.onlineSearchMode'] = mode
  }
}
if (envParams.SUBSONIC_ONLINE_SEARCH_SOURCES) {
  global.lx.config['subsonic.onlineSearchSources'] = envParams.SUBSONIC_ONLINE_SEARCH_SOURCES
}
if (envParams.SUBSONIC_PUBLIC_LEADERBOARDS !== undefined) {
  setBoolConfig('subsonic.publicLeaderboards', envParams.SUBSONIC_PUBLIC_LEADERBOARDS)
}
if (envParams.SUBSONIC_LEADERBOARD_SOURCE) {
  const src = envParams.SUBSONIC_LEADERBOARD_SOURCE.trim().toLowerCase()
  if (['tx', 'wy', 'kg', 'kw', 'mg'].includes(src)) {
    global.lx.config['subsonic.leaderboardSource'] = src
  }
}
if (envParams.SUBSONIC_LYRIC_TRANSLATION !== undefined) {
  setBoolConfig('subsonic.lyricTranslation', envParams.SUBSONIC_LYRIC_TRANSLATION)
}
if (envParams.SUBSONIC_CACHE_ON_PLAY !== undefined) {
  setBoolConfig('subsonic.cacheOnPlay', envParams.SUBSONIC_CACHE_ON_PLAY)
}
if (envParams.SUBSONIC_PLAY_CACHE_FIRST !== undefined) {
  setBoolConfig('subsonic.playCacheFirst', envParams.SUBSONIC_PLAY_CACHE_FIRST)
}
if (envParams.SUBSONIC_PLAY_CACHE_ANY_QUALITY !== undefined) {
  setBoolConfig('subsonic.playCacheAnyQuality', envParams.SUBSONIC_PLAY_CACHE_ANY_QUALITY)
}
if (envParams.SUBSONIC_QUALITY_ENABLED !== undefined) {
  setBoolConfig('subsonic.quality.enabled', envParams.SUBSONIC_QUALITY_ENABLED)
}
if (envParams.SUBSONIC_QUALITY_PRIORITY) {
  global.lx.config['subsonic.quality.priority'] = envParams.SUBSONIC_QUALITY_PRIORITY.split(',').map((s: string) => s.trim()).filter(Boolean).join(',')
}
if (envParams.SUBSONIC_QUALITY_CLIENT_CAP_MODE) {
  const mode = envParams.SUBSONIC_QUALITY_CLIENT_CAP_MODE as any
  if (mode === 'hard' || mode === 'soft') global.lx.config['subsonic.quality.clientCapMode'] = mode
}
if (envParams.SUBSONIC_SOURCE_PRIORITY) {
  global.lx.config['subsonic.source.priority'] = envParams.SUBSONIC_SOURCE_PRIORITY.split(',').map((s: string) => s.trim()).filter(Boolean).join(',')
}
if (envParams.SUBSONIC_SOURCE_CROSS_PLATFORM !== undefined) {
  setBoolConfig('subsonic.source.crossPlatform', envParams.SUBSONIC_SOURCE_CROSS_PLATFORM)
}
if (envParams.SUBSONIC_SOURCE_AUTOSWITCH_CUSTOM !== undefined) {
  setBoolConfig('subsonic.source.autoSwitchCustom', envParams.SUBSONIC_SOURCE_AUTOSWITCH_CUSTOM)
}
if (envParams.ARTIST_MAX_FETCH_PAGES) {
  const pages = parseInt(envParams.ARTIST_MAX_FETCH_PAGES, 10)
  if (!isNaN(pages) && pages > 0) global.lx.config['artist.maxFetchPages'] = pages
}
if (envParams.CACHE_NAMING_PATTERN) {
  global.lx.config['cache.namingPattern'] = envParams.CACHE_NAMING_PATTERN
}
if (envParams.SYSTEM_ALLOW_UNSAFE_VM !== undefined) {
  setBoolConfig('system.allowUnsafeVM', envParams.SYSTEM_ALLOW_UNSAFE_VM)
}
if (envParams.SINGER_SOURCE_PRIORITY !== undefined) {
  const priority = envParams.SINGER_SOURCE_PRIORITY.split(',').filter(s => s === 'tx' || s === 'wy') as Array<'tx' | 'wy'>
  if (priority.length > 0) global.lx.config['singer.sourcePriority'] = priority
}
if (envParams.CONFIG_BACKUP_ENABLE !== undefined) {
  setBoolConfig('configBackup.enable', envParams.CONFIG_BACKUP_ENABLE)
}
if (envParams.CONFIG_BACKUP_RETENTION_DAYS) {
  const days = parseInt(envParams.CONFIG_BACKUP_RETENTION_DAYS, 10)
  if (!isNaN(days) && days > 0) global.lx.config['configBackup.retentionDays'] = days
}
if (envParams.CONFIG_BACKUP_DIR !== undefined) {
  const dir = String(envParams.CONFIG_BACKUP_DIR).trim()
  if (/[<>"|?*]/.test(dir)) {
    console.warn(`[Config] 环境变量 CONFIG_BACKUP_DIR 包含非法字符 ("${dir}")，已忽略并回退到默认目录`)
    global.lx.config['configBackup.dir'] = ''
  } else {
    global.lx.config['configBackup.dir'] = dir
  }
}
if (envParams.SNAPSHOT_BACKUP_PATH !== undefined) {
  const snapPath = String(envParams.SNAPSHOT_BACKUP_PATH).trim()
  if (/[<>"|?*]/.test(snapPath)) {
    console.warn(`[Config] 环境变量 SNAPSHOT_BACKUP_PATH 包含非法字符 ("${snapPath}")，已忽略并回退到默认目录`)
    global.lx.config['snapshot.backupPath'] = ''
  } else {
    global.lx.config['snapshot.backupPath'] = snapPath
  }
}
if (envParams.SERVER_NAME) {
  global.lx.config.serverName = envParams.SERVER_NAME
}
// 自定义源平台可用性巡检
if (envParams.SOURCE_PROBE_ENABLED !== undefined) {
  setBoolConfig('customSource.probe.enabled', envParams.SOURCE_PROBE_ENABLED)
}
if (envParams.SOURCE_PROBE_INTERVAL_MINUTES) {
  const minutes = parseInt(envParams.SOURCE_PROBE_INTERVAL_MINUTES, 10)
  if (!isNaN(minutes) && minutes > 0) global.lx.config['customSource.probe.intervalMinutes'] = minutes
}
if (envParams.SOURCE_PROBE_FAIL_THRESHOLD) {
  const threshold = parseInt(envParams.SOURCE_PROBE_FAIL_THRESHOLD, 10)
  if (!isNaN(threshold) && threshold > 0) global.lx.config['customSource.probe.failThreshold'] = threshold
}
if (envParams.SOURCE_PROBE_AUTO_DISABLE !== undefined) {
  setBoolConfig('customSource.probe.autoDisablePlatform', envParams.SOURCE_PROBE_AUTO_DISABLE)
}
if (envParams.SOURCE_PROBE_AUTO_REMOVE !== undefined) {
  setBoolConfig('customSource.probe.autoRemoveSource', envParams.SOURCE_PROBE_AUTO_REMOVE)
}

// 代理地址合法性校验与清洗（支持 http:, https:, socks:, socks4:, socks5:）
const sanitizeProxyAddress = (address: any, fieldName: string): string => {
  if (!address || typeof address !== 'string') return ''
  const trimmed = address.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (['http:', 'https:', 'socks:', 'socks4:', 'socks5:'].includes(parsed.protocol)) {
      return trimmed
    }
    console.warn(`[Config] ${fieldName} 协议不受支持 ("${parsed.protocol}")，仅支持 http/https/socks5，已清空为默认直连`)
    return ''
  } catch {
    console.warn(`[Config] ${fieldName} 填入非法代理地址 ("${trimmed}")，已清空为默认直连`)
    return ''
  }
}

// 启动阶段清洗各代理地址
global.lx.config['proxy.all.address'] = sanitizeProxyAddress(global.lx.config['proxy.all.address'], 'proxy.all.address')
;(['music', 'customSource', 'app'] as const).forEach(cat => {
  const kAddress = `proxy.${cat}.address` as keyof LX.Config
  const val = global.lx.config[kAddress]
  if (val) {
    (global.lx.config as any)[kAddress] = sanitizeProxyAddress(val, kAddress)
  }
})

// Subsonic 路径冗余校正（确保以 / 开头，去除尾部多余斜杠）
if (typeof global.lx.config['subsonic.path'] === 'string') {
  let subPath = global.lx.config['subsonic.path'].trim()
  if (!subPath.startsWith('/')) subPath = '/' + subPath
  subPath = subPath.replace(/\/+$/, '') || '/rest'
  global.lx.config['subsonic.path'] = subPath
}

// 缓存大小边界防护（避免 <= 0 的非法值）
if (typeof global.lx.config['user.cacheSizeLimit'] === 'number') {
  if (isNaN(global.lx.config['user.cacheSizeLimit']) || global.lx.config['user.cacheSizeLimit'] <= 0) {
    global.lx.config['user.cacheSizeLimit'] = 2000
  }
}

if (envUsers.length) {
  const users: LX.Config['users'] = []
  let u
  for (let user of envUsers) {
    let isLikeJSON = true
    try {
      u = JSON.parse(user.password) as Omit<LX.User, 'name'>
    } catch {
      isLikeJSON = false
    }
    if (isLikeJSON && typeof u == 'object') {
      users.push({
        name: user.name,
        ...u,
        dataPath: '',
      })
    } else {
      users.push({
        name: user.name,
        password: user.password,
        dataPath: '',
      })
    }
  }
  global.lx.config.users = users
}

const exit = (message: string): never => {
  console.error(message)
  process.exit(0)
}

const checkAndCreateDir = (path: string) => {
  try {
    checkAndCreateDirSync(path)
  } catch (e: any) {
    if (e.code !== 'EEXIST') {
      exit(`Could not set up log directory, error was: ${e.message as string}`)
    }
  }
}

const checkUserConfig = (users: LX.Config['users']) => {
  const userNames: string[] = []
  const passwords: string[] = []
  // 允许重复密码的条件：开启了路径模式 且 关闭了根路径模式
  const allowDuplicatePasswords = global.lx.config['user.enablePath'] && !global.lx.config['user.enableRoot']

  for (const user of users) {
    if (userNames.includes(user.name)) exit('User name duplicate: ' + user.name)
    if (!allowDuplicatePasswords && passwords.includes(user.password)) exit('User password duplicate: ' + user.password)
    userNames.push(user.name)
    passwords.push(user.password)
  }
}

checkAndCreateDir(global.lx.logPath)
checkAndCreateDir(global.lx.dataPath)
checkAndCreateDir(global.lx.userPath)
checkAndCreateDir(global.lx.userPath)

// Load users from users.json if exists
const usersJsonPath = path.join(global.lx.dataPath, 'users.json')
if (fs.existsSync(usersJsonPath)) {
  try {
    const users = JSON.parse(fs.readFileSync(usersJsonPath, 'utf-8'))
    if (Array.isArray(users)) {
      console.log('[用户] 从 users.json 加载用户列表')
      global.lx.config.users = users.map(u => ({ ...u, dataPath: '' }))
    }
  } catch (err) {
    console.error('[用户] 加载 users.json 失败:', err)
  }
} else {
  // Save initial users to users.json
  try {
    fs.writeFileSync(usersJsonPath, JSON.stringify(global.lx.config.users.map(u => ({
      name: u.name,
      password: u.password,
      maxSnapshotNum: u.maxSnapshotNum,
      'list.addMusicLocationType': u['list.addMusicLocationType'],
      enableCustomMusicDir: u.enableCustomMusicDir,
      customMusicDir: u.customMusicDir,
      allowOperateCustomMusicDir: u.allowOperateCustomMusicDir,
      allowWriteCustomMusicDir: u.allowWriteCustomMusicDir,
    })), null, 2))
  } catch (err) {
    console.error('[用户] 保存 users.json 失败:', err)
  }
}

checkUserConfig(global.lx.config.users)

// 安全：启动日志绝不能打印密码明文 —— stdout 会同时落进 app.log，
// 用户一旦分享日志（提 issue / 贴群）即等于公开面板密码。
// 这里只保留首字符 + 长度，既能确认配置读取正常，又不泄露实际口令。
const maskPasswordForLog = (pw: any): string => {
  const s = typeof pw === 'string' ? pw : (pw === undefined || pw === null ? '' : String(pw))
  if (!s) return '(未设置)'
  const head = s.length > 2 ? s.slice(0, 1) : ''
  return `${head}${'*'.repeat(Math.max(3, s.length - head.length))} (长度 ${s.length})`
}

console.log(`[用户] 已注册用户:
${global.lx.config.users.map(user => `  ${user.name}: ${maskPasswordForLog(user.password)}`).join('\n') || '  (暂无用户)'}
`)
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getUserDirname } = require('@/user')
let hasUserCustomDirModified = false
for (const user of global.lx.config.users) {
  const dataPath = path.join(global.lx.userPath, getUserDirname(user.name))
  checkAndCreateDir(dataPath)
  user.dataPath = dataPath

  if (user.enableCustomMusicDir) {
    let isValid = false
    if (user.customMusicDir && typeof user.customMusicDir === 'string' && user.customMusicDir.trim()) {
      const resolvedDir = path.resolve(user.customMusicDir.trim())
      try {
        if (fs.existsSync(resolvedDir) && fs.statSync(resolvedDir).isDirectory()) {
          isValid = true
        }
      } catch {
        isValid = false
      }
    }
    if (!isValid) {
      console.warn(`[StartupCheck] 用户 ${user.name} 的自定义歌曲目录 [${user.customMusicDir || ''}] 无效，已自动关闭自定义目录功能并清除路径`)
      user.enableCustomMusicDir = false
      user.customMusicDir = ''
      hasUserCustomDirModified = true
    }
  }
}

if (hasUserCustomDirModified) {
  saveConfigToFile()
  try {
    fs.writeFileSync(usersJsonPath, JSON.stringify(global.lx.config.users.map(u => ({
      name: u.name,
      password: u.password,
      maxSnapshotNum: u.maxSnapshotNum,
      'list.addMusicLocationType': u['list.addMusicLocationType'],
      enableCustomMusicDir: u.enableCustomMusicDir,
      customMusicDir: u.customMusicDir,
      allowOperateCustomMusicDir: u.allowOperateCustomMusicDir,
      allowWriteCustomMusicDir: u.allowWriteCustomMusicDir,
    })), null, 2))
  } catch (err) {
    console.error('Failed to update users.json after custom dir cleanup', err)
  }
}

initLogger()

// 事件循环卡顿自检 + GC/堆内存归因。
// 定时器被推迟多久，就说明主线程被占了多久；报卡顿的同时带上堆内存、
// V8 堆统计与 GC 暂停明细，否则只能看到「卡了 Xms」而不知道是谁占的。
startEventLoopMonitor()


/**
 * Normalize a port into a number, string, or false.
 */

function normalizePort(val: string) {
  const port = parseInt(val, 10)

  if (isNaN(port) || port < 1) {
    // named pipe
    exit(`port illegal: ${val}`)
  }
  return port
}

/**
 * Get port from environment and store in Express.
 */

// const port = normalizePort(envParams.PORT ?? '9527')
// const bindIP = envParams.BIND_IP ?? '127.0.0.1'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createModuleEvent } = require('@/event')
createModuleEvent()

// eslint-disable-next-line @typescript-eslint/no-var-requires
require('@/utils/migrate').default(global.lx.dataPath, global.lx.userPath)

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { startServer } = require('@/server')

// 初始化 WebDAV 同步
// eslint-disable-next-line @typescript-eslint/no-var-requires
const WebDAVSync = require('@/utils/webdavSync').default
const webdavSync = new WebDAVSync({
  enable: global.lx.config['webdav.enable'],
  url: global.lx.config['webdav.url'],
  username: global.lx.config['webdav.username'],
  password: global.lx.config['webdav.password'],
  syncPath: global.lx.config['webdav.syncPath'],
  backupPath: global.lx.config['webdav.backupPath'],
  interval: global.lx.config['sync.interval'],
  backupInterval: global.lx.config['sync.backupInterval'],
  excludeCache: global.lx.config['webdav.excludeCache'],
  excludeMusic: global.lx.config['webdav.excludeMusic'],
}, global.lx.dataPath)


// 导出 webdavSync 实例供全局使用
global.lx.webdavSync = webdavSync

// 如果配置了 WebDAV，在启动时尝试从远程恢复
if (webdavSync.isConfigured()) {
  console.log('[WebDAV] 已配置 WebDAV，正在尝试从远端恢复数据...')
  void webdavSync.restoreFromRemote().then(async (success: boolean) => {
    if (success) {
      console.log('[WebDAV] 数据已成功从 WebDAV 恢复')

      // 1. 重新从磁盘加载最新的 config.js 到内存 (解决实时生效问题)
      const configPath = global.lx.configPath
      if (fs.existsSync(configPath)) {
        console.log('[WebDAV] 恢复完成后重新加载配置文件: ' + configPath)
        // 清除 node require 缓存以强制重载
        try {
          delete require.cache[require.resolve(configPath)]
          margeConfig(configPath)
        } catch (e) {
          console.error('[WebDAV] 热重载配置文件失败:', e)
        }
      }

      // 2. 重新加载 users.json
      const usersJsonPath = path.join(global.lx.dataPath, 'users.json')
      if (fs.existsSync(usersJsonPath)) {
        try {
          const users = JSON.parse(fs.readFileSync(usersJsonPath, 'utf-8'))
          if (Array.isArray(users)) {
            console.log('[WebDAV] 从恢复的 users.json 重新加载用户列表')
            global.lx.config.users = users.map(u => ({ ...u, dataPath: '' }))

            // 重新初始化用户目录
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { getUserDirname } = require('@/user')
            for (const user of global.lx.config.users) {
              const dataPath = path.join(global.lx.userPath, getUserDirname(user.name))
              checkAndCreateDir(dataPath)
              user.dataPath = dataPath
            }
          }
        } catch (err) {
          console.error('[WebDAV] 恢复后重新加载 users.json 失败:', err)
        }
      }

      // 3. 重新加载所有自定义源 (解决前端显示加载中/旧源问题)
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { initUserApis } = require('@/server/userApi')
      console.log('[WebDAV] 正在重新初始化自定义源...')
      await initUserApis()
    }
    // 启动自动同步
    webdavSync.startAutoSync()
  })
} else {
  console.log('[WebDAV] 未配置 WebDAV，跳过远端恢复')
}

// [新增] 确保数据目录下的 _open 及 _open/library 目录存在 (用于公共受限资源 & 公开收藏)
const openDir = path.join(global.lx.userPath, '_open')
const openLibDir = path.join(openDir, 'library')
if (!fs.existsSync(openDir)) {
  fs.mkdirSync(openDir, { recursive: true })
}
if (!fs.existsSync(openLibDir)) {
  fs.mkdirSync(openLibDir, { recursive: true })
}

// 启动前最后保存一次合并后的配置，确保环境变量被固化到 config.js 中
saveConfigToFile()

// 每日清理过期本地配置备份（保留最近 7 天）
cleanOldConfigBackups()
const configBackupTimer = setInterval(cleanOldConfigBackups, 24 * 60 * 60 * 1000)
if (typeof configBackupTimer.unref === 'function') configBackupTimer.unref()

// [自检护栏] 启动自定义源脚本自检。
// 静态特征扫描在每次音源加载时生效；这里的运行期采样负责发现「加载成功但持续空转」的脚本，
// 空闲 CPU 持续超标时逐个卸载候选音源做归因（若确认则保持卸载，未确认立即恢复）。
// 另有关联入口（两条归因通道，命中其一即归因）：
//   1. 事件循环监控察觉到 >阈值的卡顿 → attributeStall(估算的卡顿时长)
//   2. 音源定时器回调自身耗时超阈值 → attributeStall(回调墙钟耗时，精确值)
// 通道 2 的存在理由：延迟监控估出来的卡顿时长在低端设备上明显偏小（NAS 实测
// 4000ms 阻塞只估出 2892ms），仅靠通道 1 会漏掉真凶。（详见 userApi 的注释）
// 依赖注入而非直接 import，既避免循环依赖，也保证模块加载顺序不变。
{
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { startSourceGuard, attributeStall } = require('@/server/sourceGuard')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { getLoadedApiRefs, unloadSource, reloadSingleSource, getRecentSlowTimerCallbacks, getTrackedTimerDetails, getRecentSourceActivity, setSlowCallbackAttributeHook } = require('@/server/userApi')
  // 通道 2：慢回调直报。回调耗时是精确测量，不依赖会低估的事件循环估值。
  setSlowCallbackAttributeHook(attributeStall)
  startSourceGuard({
    listLoaded: getLoadedApiRefs,
    unload: unloadSource,
    reload: reloadSingleSource,
    // 卡顿联动归因的数据面：慢定时器回调（硬证据）+ 定时器登记明细（佐证）
    getRecentSlowTimers: getRecentSlowTimerCallbacks,
    getTrackedTimers: getTrackedTimerDetails,
    // 行为级证据：卡顿窗口内谁在加载、谁的响应刚回来（覆盖「一批响应同时回来」型卡顿）
    getRecentActivity: getRecentSourceActivity,
    // 正在往音箱下发音频时，护栏必须让路：
    // 复检要卸载/重载自定义源脚本，重载会在主线程同步 eval 整个（混淆过的）脚本，
    // 实测 2~3 秒——事件循环一卡，正在下发的音频就断流，音箱缓冲被抽干，
    // 听感就是「每隔几十秒断断续续 / 突然静音一两秒」。
    // 延迟 require，避免启动阶段提前加载小爱模块。
    isBusy: () => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { hasActiveStream } = require('@/server/xiaoai/stream')
        return hasActiveStream()
      } catch {
        return false
      }
    },
  })
}

// [回收站] 过期清理：默认保留 30 天（0 = 不清理）。
// 回收站只增不减，巡检每轮都可能往里丢脚本；不清的话 NAS 的盘迟早被吃满。
// 每次执行都重读配置，改完设置不用重启。
{
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { startTrashJanitor } = require('@/server/sourceTrash')
  startTrashJanitor(() => {
    const raw = Number(global.lx.config['customSource.trash.retentionDays'])
    return Number.isFinite(raw) ? raw : 30
  })
}

// [音源巡检] 自定义源「平台可用性巡检」。
// 定时探测每个音源声明的各个平台是否还能解析出可用链接：
// 不可用平台自动关闭其解析（写 states.json，与面板的平台开关同源），
// 音源全部平台失效时自动移除（默认移入 .trash 可恢复）。
// 具体执行由后台任务调度器（scheduler）按配置间隔驱动，这里只做依赖注入与初始化。
{
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { startSourceProbe } = require('@/server/sourceProbe')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { getProbeTargets, unloadSource } = require('@/server/userApi')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { indexManager } = require('@/server/fileCache')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const musicSdk = require('@/modules/utils/musicSdk').default
  const probeUsers: string[] = (global.lx.config.users || []).map((u: any) => u.name).filter(Boolean)

  startSourceProbe({
    listTargets: getProbeTargets,
    unload: unloadSource,
    // 测试曲目来源之一：用户实际播放成功过的歌（零配置，且最贴近真实场景）
    getCachedSongs: () => {
      const pool: any[] = []
      for (const space of ['_open', ...probeUsers]) {
        for (const folder of ['cache', 'music'] as const) {
          try {
            for (const item of indexManager.getAll(space, folder)) {
              if (!item || !item.source || !item.songmid) continue
              pool.push({
                source: String(item.source),
                songmid: String(item.songmid),
                name: item.name,
                singer: item.singer,
                hash: item.hash,
                albumId: item.albumId,
                interval: item.interval,
              })
            }
          } catch { /* 索引缺失时忽略 */ }
        }
      }
      return pool
    },
    // 测试曲目来源之二：内置 SDK 搜索兜底（缓存里没有该平台的歌时使用）
    searchTestSong: async (platform: string) => {
      try {
        // 额外音源（汽水/B站）自发现探针曲：它们不在 musicSdk 里，走 extraSources 分发。
        // 平台 key 按脚本生态写法（qs/qishui/bilibili…）传入，extraSources 内部归一。
        {
          const extraSources = require('@/server/extraSources')
          const extraId = extraSources.normalizeExtraSourceId ? extraSources.normalizeExtraSourceId(platform) : null
          if (extraId) {
            const res = await extraSources.searchSongs(extraId, '周杰伦', 1, 10)
            const list = Array.isArray(res?.list) ? res.list : []
            const picks = list
              .filter((it: any) => it && (it.id || it.songmid))
              .slice(0, 3)
              .map((it: any) => ({
                source: platform,
                songmid: String(it.id ?? it.songmid),
                name: it.name,
                singer: Array.isArray(it.singer) ? it.singer.map((s: any) => s.name ?? s).join('/') : (it.singer || ''),
                hash: it.hash,
                albumId: it.albumId,
                interval: it.interval,
              }))
            return picks.length ? picks : null
          }
        }
        const api = musicSdk?.[platform]
        const search = api?.musicSearch?.search
        if (typeof search !== 'function') return null
        const res = await search.call(api.musicSearch, '周杰伦', 1, 10)
        const list = Array.isArray(res?.list) ? res.list : []
        // 取多首而非一首：单曲恰好无版权/需会员会让该平台全部音源集体失败，
        // 被误判成「平台侧异常」而赦免真凶。多候选让「第一首失败换下一首」真正生效。
        const picks = list
          .filter((it: any) => it && it.songmid)
          .slice(0, 3)
          .map((it: any) => ({
            source: platform,
            songmid: String(it.songmid),
            name: it.name,
            singer: it.singer,
            hash: it.hash,
            albumId: it.albumId,
            interval: it.interval,
          }))
        return picks.length ? picks : null
      } catch {
        return null
      }
    },
  })
}

startServer(global.lx.config.port, '0.0.0.0')

// 监控配置文件变动以实现热重载 (由于 nodemon 已忽略该文件)
const activeWatcherConfigPath = global.lx.configPath
if (fs.existsSync(activeWatcherConfigPath)) {
  lastConfigHash = getConfigHash(activeWatcherConfigPath)
  let debounceTimer: NodeJS.Timeout | null = null
  fs.watch(activeWatcherConfigPath, (event) => {
    if (event === 'change') {
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        const currentHash = getConfigHash(activeWatcherConfigPath)
        // 如果内容未发生实质改变（如内部写配置触发的 fs.watch 事件），跳过热重载
        if (currentHash && currentHash === lastConfigHash) return
        lastConfigHash = currentHash

        console.log(`Detected external config file change (${activeWatcherConfigPath}), hot-reloading...`)
        try {
          delete require.cache[require.resolve(activeWatcherConfigPath)]
          margeConfig(activeWatcherConfigPath)
          // 重新初始化各模块以使用新配置（如果需要）
          if (global.lx.webdavSync) {
            global.lx.webdavSync.updateConfig({
              url: global.lx.config['webdav.url'],
              username: global.lx.config['webdav.username'],
              password: global.lx.config['webdav.password'],
              syncPath: global.lx.config['webdav.syncPath'],
              backupPath: global.lx.config['webdav.backupPath'],
              interval: global.lx.config['sync.interval'],
              backupInterval: global.lx.config['sync.backupInterval'],
            })
          }
          // 「音源巡检」的间隔与开关改动后立即生效，无需重启进程
          try {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { updateTaskConfig } = require('@/server/scheduler')
            const probeEnabled = global.lx.config['customSource.probe.enabled'] !== false
            const probeMinutes = Number(global.lx.config['customSource.probe.intervalMinutes']) || 360
            updateTaskConfig('custom_source_health_probe', {
              enabled: probeEnabled,
              intervalMs: probeMinutes * 60 * 1000,
            })
          } catch { /* 调度器尚未启动时忽略 */ }
        } catch (e) {
          console.error('Hot-reload config file failed:', e)
        }
      }, 500)
    }
  })
}

