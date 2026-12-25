import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import * as fileCache from './fileCache'
import * as offlineIndex from './audiobook/offlineIndex'
import { cachePolicyOf } from './audiobook/offlinePolicy'
import * as offlineCache from './audiobook/offlineCache'

export type ServerDownloadStatus = 'waiting' | 'downloading' | 'tagging' | 'paused' | 'finished' | 'exists' | 'error'

export interface OfflineTaskMeta extends offlineIndex.OfflineChapterMeta {}

export interface ServerDownloadTask {
  id: string
  username: string
  songKey: string
  activeSongKey?: string
  songInfo: any
  quality: string
  requestedQuality: string
  status: ServerDownloadStatus
  progress: number
  total: number
  received: number
  speed: number
  errorMsg: string
  enableOnlyDownloadMode: boolean
  cacheLyric: boolean
  embedLyric: boolean
  createdAt: number
  updatedAt: number
  /** 有声书离线缓存扩展字段（可选，老任务完全兼容） */
  courseKind?: 'audiobook'
  source?: string
  groupKey?: string
  minGapMs?: number
  offlineMeta?: OfflineTaskMeta
  pausedByUser?: boolean
  attempts?: number
}

interface QueueInput {
  id?: string
  songInfo: any
  quality?: string
  enableOnlyDownloadMode?: boolean
  cacheLyric?: boolean
  embedLyric?: boolean
  courseKind?: 'audiobook'
  source?: string
  groupKey?: string
  minGapMs?: number
  offlineMeta?: OfflineTaskMeta
}

interface ResolveResult {
  url: string
  quality?: string
  songInfo?: any
  requestedSource?: string
  downloadSource?: string
  sourceName?: string
}

type DownloadResolver = (task: ServerDownloadTask) => Promise<ResolveResult>

const DEFAULT_CONCURRENT = 3
const MAX_CONCURRENT_PER_USER = 5
/** 单次 POST 入队上限与每用户总任务数上限，避免整本/多本刷爆队列与上游 */
const MAX_ENQUEUE_BATCH = 60
const MAX_TASKS_PER_USER = 600
const tasks = new Map<string, ServerDownloadTask>()
const controllers = new Map<string, AbortController>()
const concurrencyByUser = new Map<string, number>()
let resolver: DownloadResolver | null = null
let initialized = false
let processing = false
let saveTimer: ReturnType<typeof setTimeout> | null = null
/** 按 source 的全局取链节奏：记录上一次开始时间（非单用户），避免多用户击穿同源于风控 */
const lastSourceStartAt = new Map<string, number>()
const activeSourceKeys = new Set<string>()

const taskMapKey = (username: string, id: string) => `${username}:${id}`
const getRuntimeDir = () => {
  const dir = path.join(global.lx.dataPath, 'runtime')
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}

const getQueueFile = () => path.join(getRuntimeDir(), 'server-download-queue.json')
const validStatuses = new Set<ServerDownloadStatus>(['waiting', 'downloading', 'tagging', 'paused', 'finished', 'exists', 'error'])

const normalizeConcurrency = (value: unknown) => {
  const parsed = Number.parseInt(String(value), 10)
  if (!Number.isFinite(parsed)) return DEFAULT_CONCURRENT
  return Math.min(MAX_CONCURRENT_PER_USER, Math.max(1, parsed))
}

export const getConcurrency = (username: string) => concurrencyByUser.get(username) || DEFAULT_CONCURRENT

const sanitizeId = (value: unknown) => {
  const id = String(value || '')
  return /^[A-Za-z0-9_-]{1,160}$/.test(id) ? id : `server_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

const saveNow = () => {
  if (!initialized) return
  const file = getQueueFile()
  const tempFile = `${file}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tempFile, JSON.stringify({
      version: 2,
      concurrencyByUser: Object.fromEntries(concurrencyByUser),
      tasks: Array.from(tasks.values()),
    }, null, 2), 'utf8')
    fs.renameSync(tempFile, file)
  } catch (err) {
    console.warn('[下载队列] 保存任务失败:', err)
    try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile) } catch (e) { }
  }
}

const scheduleSave = () => {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    saveNow()
  }, 150)
}

const loadTasks = () => {
  const file = getQueueFile()
  if (!fs.existsSync(file)) return
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const savedTasks = Array.isArray(data) ? data : data?.tasks
    if (!Array.isArray(savedTasks)) return
    if (!Array.isArray(data) && data?.concurrencyByUser && typeof data.concurrencyByUser === 'object') {
      for (const [username, value] of Object.entries(data.concurrencyByUser)) {
        concurrencyByUser.set(username, normalizeConcurrency(value))
      }
    }
    const maxRestore = 30
    let restored = 0
    for (const raw of savedTasks) {
      if (!raw || !raw.username || !raw.songInfo) continue
      if (raw.pausedByUser === true || raw.status === 'paused') continue
      if (raw.status === 'error' && restored >= maxRestore) continue
      if (restored >= maxRestore) break
      restored++
      const id = sanitizeId(raw.id)
      const savedStatus = validStatuses.has(raw.status) ? raw.status as ServerDownloadStatus : 'waiting'
      const status: ServerDownloadStatus = savedStatus === 'downloading' || savedStatus === 'tagging' ? 'waiting' : savedStatus
      const quality = String(raw.quality || raw.requestedQuality || '320k')
      const requestedQuality = String(raw.requestedQuality || quality)
      const now = Date.now()
      const task: ServerDownloadTask = {
        id,
        username: String(raw.username),
        songKey: String(raw.songKey || `${fileCache.normalizeSongId(raw.songInfo)}_${requestedQuality}`),
        activeSongKey: status === 'waiting' ? undefined : raw.activeSongKey ? String(raw.activeSongKey) : undefined,
        songInfo: raw.songInfo,
        quality: status === 'waiting' ? requestedQuality : quality,
        requestedQuality,
        status,
        progress: status === 'waiting' ? 0 : Number(raw.progress || 0),
        total: status === 'waiting' ? 0 : Number(raw.total || 0),
        received: status === 'waiting' ? 0 : Number(raw.received || 0),
        speed: 0,
        errorMsg: status === 'waiting' ? '' : String(raw.errorMsg || ''),
        enableOnlyDownloadMode: !!raw.enableOnlyDownloadMode,
        cacheLyric: raw.cacheLyric !== false,
        embedLyric: raw.embedLyric !== false,
        createdAt: Number(raw.createdAt || now),
        updatedAt: now,
        courseKind: raw.courseKind === 'audiobook' ? 'audiobook' : undefined,
        source: raw.source ? String(raw.source) : undefined,
        groupKey: raw.groupKey ? String(raw.groupKey) : undefined,
        minGapMs: Number(raw.minGapMs) > 0 ? Number(raw.minGapMs) : undefined,
        offlineMeta: raw.offlineMeta && raw.offlineMeta.bookId && raw.offlineMeta.chapterId ? raw.offlineMeta : undefined,
        pausedByUser: !!raw.pausedByUser,
        attempts: Number(raw.attempts || 0),
      }
      // 替代 policyVersion：重启恢复时按当前策略重算 minGapMs，禁用源任务直接不恢复
      const restoredPolicy = task.courseKind === 'audiobook' ? cachePolicyOf(task.source || '') : null
      if (task.courseKind === 'audiobook' && (!restoredPolicy || !restoredPolicy.enabled)) continue
      tasks.set(taskMapKey(task.username, task.id), {
        ...task,
        minGapMs: task.courseKind === 'audiobook' ? (restoredPolicy?.minGapMs || 0) : task.minGapMs,
      })
    }
    console.log(`[下载队列] 已恢复 ${tasks.size} 个持久化下载任务`)
  } catch (err) {
    console.warn('[下载队列] 恢复队列任务失败:', err)
  }
}

const getPublicTask = (task: ServerDownloadTask) => {
  const live = task.status === 'downloading' && task.activeSongKey
    ? fileCache.cacheProgress.get(task.activeSongKey)
    : undefined
  const liveStatus = live?.status as ServerDownloadStatus | undefined
  return {
    id: task.id,
    songKey: task.activeSongKey || task.songKey,
    songInfo: task.songInfo,
    quality: task.quality,
    requestedQuality: task.requestedQuality,
    status: liveStatus || task.status,
    progress: Number(live?.progress ?? task.progress ?? 0),
    total: Number(live?.total ?? task.total ?? 0),
    received: Number(live?.received ?? task.received ?? 0),
    speed: Number(live?.speed ?? task.speed ?? 0),
    errorMsg: String(live?.errorMsg || task.errorMsg || ''),
    createdAt: task.createdAt,
    updatedAt: Number(live?.updatedAt || task.updatedAt),
    courseKind: task.courseKind,
    source: task.source,
    groupKey: task.groupKey,
    offlineMeta: task.offlineMeta,
    pausedByUser: task.pausedByUser,
    attempts: task.attempts,
  }
}

const runTask = async (task: ServerDownloadTask) => {
  if (!resolver || task.status !== 'waiting') return
  const key = taskMapKey(task.username, task.id)
  const controller = new AbortController()
  controllers.set(key, controller)
  task.status = 'downloading'
  task.progress = 0
  task.total = 0
  task.received = 0
  task.speed = 0
  task.errorMsg = ''
  task.updatedAt = Date.now()
  scheduleSave()

  try {
    const resolved = await resolver(task)
    if (controller.signal.aborted) return
    if (!resolved?.url) throw new Error('无法解析下载地址')
    task.songInfo = resolved.songInfo || task.songInfo
    task.quality = resolved.quality || task.requestedQuality
    task.attempts = (task.attempts || 0) + 1

    if (task.courseKind === 'audiobook' && task.offlineMeta) {
      // 有声书章节走独立离线目录，不碰 fileCache 三目录与歌曲防投毒守卫
      const saved = await offlineCache.saveChapter({
        username: task.username,
        meta: task.offlineMeta,
        url: resolved.url,
        signal: controller.signal,
        onProgress: ({ progress, total, received, speed }) => {
          task.progress = Math.round(progress * 100)
          task.total = total
          task.received = received
          task.speed = speed
          task.updatedAt = Date.now()
        },
      })
      if (controller.signal.aborted) return
      offlineIndex.recordSuccess(task.username, task.offlineMeta, saved.filename, saved.sizeBytes)
      task.status = 'finished'
      task.progress = 100
      task.speed = 0
      task.errorMsg = ''
    } else {
      task.activeSongKey = fileCache.normalizeSongId(task.songInfo) + '_' + task.quality
      task.updatedAt = Date.now()
      scheduleSave()

      await fileCache.downloadAndCache(task.songInfo, resolved.url, task.quality, task.username, controller.signal,
        task.enableOnlyDownloadMode, task.cacheLyric, task.embedLyric, {
        requestedSource: resolved.requestedSource,
        downloadSource: resolved.downloadSource,
        sourceName: resolved.sourceName,
        decryptKey: (resolved as any).key, // 汽水版权曲 CENC 流的解密密钥（仅汽水通道有）
      })

      if (controller.signal.aborted) return
      const progress = fileCache.cacheProgress.get(task.activeSongKey)
      task.status = progress?.status === 'exists' ? 'exists' : 'finished'
      task.progress = 100
      task.total = Number(progress?.total || progress?.received || task.total || 0)
      task.received = Number(progress?.received || task.total || 0)
      task.speed = 0
      task.errorMsg = ''
    }
  } catch (err: any) {
    if (controller.signal.aborted || err?.message === 'Aborted') {
      task.status = 'paused'
      task.errorMsg = '已暂停'
      task.pausedByUser = true
      task.updatedAt = Date.now()
    } else {
      task.status = 'error'
      task.errorMsg = err?.message || '下载失败'
    }
    task.speed = 0
  } finally {
    controllers.delete(key)
    if (task.source) activeSourceKeys.delete(task.source)
    task.updatedAt = Date.now()
    scheduleSave()
    void processQueue()
  }
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

const processQueue = async () => {
  if (processing || !resolver) return
  processing = true
  try {
    while (true) {
      const activeByUser = new Map<string, number>()
      for (const key of controllers.keys()) {
        const username = tasks.get(key)?.username
        if (!username) continue
        activeByUser.set(username, (activeByUser.get(username) || 0) + 1)
      }
      const next = Array.from(tasks.values()).find(task => (
        task.status === 'waiting' && (activeByUser.get(task.username) || 0) < getConcurrency(task.username)
      ))
      if (!next) break
      // 按源全局串行闸门（多用户也会共用同一 source 节奏，避免击穿风控）
      if (next.source && next.courseKind === 'audiobook') {
        if (activeSourceKeys.has(next.source)) {
          await sleep(300)
          continue
        }
        const gap = Number(next.minGapMs || 0)
        const last = lastSourceStartAt.get(next.source) || 0
        if (gap > 0 && Date.now() - last < gap) {
          await sleep(Math.min(gap - (Date.now() - last), 1000))
          continue
        }
        lastSourceStartAt.set(next.source, Date.now())
        activeSourceKeys.add(next.source)
      }
      void runTask(next)
    }
  } finally {
    processing = false
  }
}

export const setConcurrency = (username: string, value: unknown) => {
  const concurrency = normalizeConcurrency(value)
  concurrencyByUser.set(username, concurrency)
  saveNow()
  void processQueue()
  return concurrency
}

export const initialize = (downloadResolver: DownloadResolver) => {
  resolver = downloadResolver
  if (!initialized) {
    initialized = true
    loadTasks()
    saveNow()
  }
  void processQueue()
}

export const enqueue = (username: string, inputs: QueueInput[]) => {
  if (inputs.length > MAX_ENQUEUE_BATCH) {
    throw new Error(`单次入队最多 ${MAX_ENQUEUE_BATCH} 个任务，请分批缓存`)
  }
  const userCount = Array.from(tasks.values()).filter(t => t.username === username).length
  if (userCount + inputs.length > MAX_TASKS_PER_USER) {
    throw new Error(`当前用户下载队列已达上限（${MAX_TASKS_PER_USER}），请先清理已完成任务`)
  }
  const added: ServerDownloadTask[] = []
  for (const input of inputs) {
    if (!input?.songInfo) continue
    const quality = input.quality || '320k'
    const rawSongKey = fileCache.normalizeSongId(input.songInfo) + '_' + quality
    // 确定性 ID：避免含 ':' 的 id 触发 sanitizeId 随机兜底导致同一章重复入队
    const id = input.id || `dl_${createHash('sha256').update(`${username}|${rawSongKey}`).digest('hex').slice(0, 24)}`
    const key = taskMapKey(username, id)
    const existing = tasks.get(key)
    if (existing) {
      if (['waiting', 'downloading', 'tagging'].includes(existing.status)) continue

      const now = Date.now()
      existing.songKey = rawSongKey
      existing.activeSongKey = undefined
      existing.songInfo = input.songInfo
      existing.quality = quality
      existing.requestedQuality = quality
      existing.status = 'waiting'
      existing.progress = 0
      existing.total = 0
      existing.received = 0
      existing.speed = 0
      existing.errorMsg = ''
      existing.enableOnlyDownloadMode = !!input.enableOnlyDownloadMode
      existing.cacheLyric = input.cacheLyric !== false
      existing.embedLyric = input.embedLyric !== false
      existing.courseKind = input.courseKind
      existing.source = input.source
      existing.groupKey = input.groupKey
      existing.minGapMs = input.minGapMs
      existing.offlineMeta = input.offlineMeta
      existing.pausedByUser = false
      existing.createdAt = now
      existing.updatedAt = now
      added.push(existing)
      continue
    }
    const now = Date.now()
    const task: ServerDownloadTask = {
      id, username,
      songKey: rawSongKey,
      songInfo: input.songInfo,
      quality,
      requestedQuality: quality,
      status: 'waiting', progress: 0, total: 0, received: 0, speed: 0, errorMsg: '',
      enableOnlyDownloadMode: !!input.enableOnlyDownloadMode,
      cacheLyric: input.cacheLyric !== false,
      embedLyric: input.embedLyric !== false,
      courseKind: input.courseKind,
      source: input.source,
      groupKey: input.groupKey,
      minGapMs: input.minGapMs,
      offlineMeta: input.offlineMeta,
      pausedByUser: false,
      createdAt: now, updatedAt: now,
    }
    tasks.set(key, task)
    added.push(task)
  }
  saveNow()
  void processQueue()
  return added.map(task => getPublicTask(task))
}

export const list = (username: string) => Array.from(tasks.values())
  .filter(task => task.username === username)
  .sort((a, b) => a.createdAt - b.createdAt)
  .map(task => getPublicTask(task))

export const pause = (username: string, id?: string) => {
  for (const task of tasks.values()) {
    if (task.username !== username || (id && task.id !== id)) continue
    if (!['waiting', 'downloading', 'tagging'].includes(task.status)) continue
    task.status = 'paused'
    task.speed = 0
    task.errorMsg = '已暂停'
    task.updatedAt = Date.now()
    controllers.get(taskMapKey(username, task.id))?.abort()
  }
  saveNow()
}

export const resume = (username: string, id?: string) => {
  for (const task of tasks.values()) {
    if (task.username !== username || (id && task.id !== id)) continue
    if (task.status !== 'paused' && task.status !== 'error') continue
    task.status = 'waiting'
    task.pausedByUser = false
    task.progress = 0
    task.total = 0
    task.received = 0
    task.speed = 0
    task.errorMsg = ''
    task.activeSongKey = undefined
    task.quality = task.requestedQuality
    task.updatedAt = Date.now()
  }
  saveNow()
  void processQueue()
}

export const remove = (username: string, options: { id?: string; all?: boolean; completed?: boolean }) => {
  for (const [key, task] of tasks) {
    if (task.username !== username) continue
    const shouldRemove = options.all || (options.id && task.id === options.id) || (options.completed && ['finished', 'exists'].includes(task.status))
    if (!shouldRemove) continue
    controllers.get(key)?.abort()
    tasks.delete(key)
  }
  saveNow()
  void processQueue()
}
