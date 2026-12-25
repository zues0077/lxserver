/**
 * 有声书服务端离线缓存索引（按「书 → 章节原始顺序」管理）。
 *
 * 与 fileCache 三目录完全隔离：
 *   - 音频落盘： <DATA_PATH>/audiobook/<username>/<source>/<bookId>/<chapterId>.<ext>
 *   - 索引文件： <DATA_PATH>/runtime/audiobook-offline-index.json
 * 不写 cache_index.json / music_index.json / custom_index.json，避免污染音乐本地曲库；
 * 不存 headers / token / Cookie，避免凭据落盘。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

export interface OfflineChapterMeta {
  source: string
  bookId: string
  bookTitle: string
  author: string
  cover: string
  chapterId: string
  chapterTitle: string
  /** 1 起；0 表示未知（老数据兼容） */
  order: number
  durationSec: number
}

export interface OfflineChapterEntry extends OfflineChapterMeta {
  username: string
  filename: string
  sizeBytes: number
  cachedAt: number
}

interface IndexFile {
  version: number
  users: Record<string, OfflineChapterEntry[]>
}

const INDEX_VERSION = 1
const indexPath = () => path.join(global.lx.dataPath, 'runtime', 'audiobook-offline-index.json')
const audioRoot = () => path.join(global.lx.dataPath, 'audiobook')

/** 路径段安全化：只允许 [A-Za-z0-9_-]，其它字符哈希化，禁路径穿越 */
export function safeSegment(raw: string): string {
  const s = String(raw || '')
  if (/^[A-Za-z0-9_-]{1,120}$/.test(s)) return s
  return `h_${createHash('sha256').update(s).digest('hex').slice(0, 24)}`
}

/** 书名安全化：保留中文/字母/数字以便文件夹可读，去路径分隔符与控制字符，防 .. 与超长 */
export function safeBookTitle(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[\\/:*?"<>|\r\n\t\0]/g, ' ')
    .replace(/\.\.+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 60)
  return cleaned || 'untitled'
}

export function normalizeUser(username?: string | null): string {
  return safeSegment(String(username || 'default').trim().toLowerCase() || 'default')
}

/** 书目录：<DATA_PATH>/audiobook/<user>/<source>/<书名>_<bookId短哈希>/ */
export function bookDirPath(username: string, source: string, bookId: string, bookTitle = ''): string {
  const shortHash = createHash('sha256').update(String(bookId || '')).digest('hex').slice(0, 8)
  const folder = `${safeBookTitle(bookTitle)}_${shortHash}`
  return path.join(audioRoot(), normalizeUser(username), safeSegment(source), folder)
}

/** 章节文件：<书目录>/<3位集序>_<chapterId>.<ext> */
export function chapterFilePath(username: string, meta: OfflineChapterMeta, ext = '.m4a'): string {
  const safeExt = /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : '.m4a'
  const order = Number(meta.order) > 0 ? String(Math.min(9999, Number(meta.order))).padStart(3, '0') : '000'
  return path.join(bookDirPath(username, meta.source, meta.bookId, meta.bookTitle), `${order}_${safeSegment(meta.chapterId)}${safeExt}`)
}

let cache: IndexFile | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null

function load(): IndexFile {
  if (cache) return cache
  const file = indexPath()
  try {
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (data && data.version === INDEX_VERSION && data.users && typeof data.users === 'object') {
        cache = data as IndexFile
        return cache!
      }
    }
  } catch (e) {
    console.warn('[有声书离线索引] 读取失败，使用空索引:', e)
  }
  cache = { version: INDEX_VERSION, users: {} }
  return cache
}

function saveNow(): void {
  if (!cache) return
  const file = indexPath()
  const tmp = `${file}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  } catch (e) {
    console.warn('[有声书离线索引] 保存失败:', e)
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch {}
  }
}

function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => { saveTimer = null; saveNow() }, 150)
}

const keyOf = (e: OfflineChapterMeta) => `${safeSegment(e.source)}|${safeSegment(e.bookId)}|${safeSegment(e.chapterId)}`

export function recordSuccess(username: string, meta: OfflineChapterMeta, filename: string, sizeBytes: number): void {
  const db = load()
  const user = normalizeUser(username)
  const list = db.users[user] || (db.users[user] = [])
  const k = keyOf(meta)
  const idx = list.findIndex(x => keyOf(x) === k)
  const entry: OfflineChapterEntry = {
    ...meta,
    username: user,
    filename: path.basename(filename),
    sizeBytes: Math.max(0, Number(sizeBytes) || 0),
    cachedAt: Date.now(),
  }
  if (idx >= 0) list[idx] = entry
  else list.push(entry)
  scheduleSave()
}

export function getBooks(username: string): Array<{
  source: string; bookId: string; bookTitle: string; author: string; cover: string
  chapterCount: number; totalBytes: number; lastCachedAt: number
}> {
  const list = load().users[normalizeUser(username)] || []
  const groups = new Map<string, OfflineChapterEntry[]>()
  for (const e of list) {
    const k = keyOf(e)
    const arr = groups.get(k) || []
    arr.push(e)
    groups.set(k, arr)
  }
  const books = new Map<string, OfflineChapterEntry[]>()
  for (const e of list) {
    const bk = `${e.source}|${e.bookId}`
    const arr = books.get(bk) || []
    arr.push(e)
    books.set(bk, arr)
  }
  return [...books.values()].map(arr => {
    const sorted = [...arr].sort(compareByOrder)
    const first = sorted[0]
    return {
      source: first.source, bookId: first.bookId, bookTitle: first.bookTitle,
      author: first.author, cover: first.cover,
      chapterCount: sorted.length,
      totalBytes: sorted.reduce((n, x) => n + x.sizeBytes, 0),
      lastCachedAt: Math.max(...sorted.map(x => x.cachedAt)),
    }
  }).sort((a, b) => b.lastCachedAt - a.lastCachedAt)
}

export function compareByOrder(a: OfflineChapterMeta, b: OfflineChapterMeta): number {
  if (a.order > 0 && b.order > 0 && a.order !== b.order) return a.order - b.order
  return String(a.chapterId).localeCompare(String(b.chapterId))
}

export function getChapters(username: string, source: string, bookId: string): OfflineChapterEntry[] {
  const list = load().users[normalizeUser(username)] || []
  const s = safeSegment(source), b = safeSegment(bookId)
  return list.filter(e => safeSegment(e.source) === s && safeSegment(e.bookId) === b).sort(compareByOrder)
}

export function hasChapter(username: string, meta: OfflineChapterMeta): boolean {
  const list = load().users[normalizeUser(username)] || []
  const k = keyOf(meta)
  return list.some(e => keyOf(e) === k)
}

export function removeBook(username: string, source: string, bookId: string, bookTitle = ''): number {
  const db = load()
  const user = normalizeUser(username)
  const list = db.users[user] || []
  const s = safeSegment(source), b = safeSegment(bookId)
  const removed = list.filter(e => safeSegment(e.source) === s && safeSegment(e.bookId) === b)
  db.users[user] = list.filter(e => !(safeSegment(e.source) === s && safeSegment(e.bookId) === b))
  const dirs = new Set(removed.map(e => bookDirPath(user, e.source, e.bookId, e.bookTitle)))
  dirs.add(bookDirPath(user, source, bookId, bookTitle))
  for (const e of removed) {
    try {
      const f = path.join(bookDirPath(user, e.source, e.bookId, e.bookTitle), e.filename)
      if (fs.existsSync(f)) fs.unlinkSync(f)
    } catch (err) {
      console.warn('[有声书离线索引] 删除文件失败:', e.filename, err)
    }
  }
  for (const dir of dirs) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
    } catch {}
  }
  scheduleSave()
  return removed.length
}

/** 启动时索引↔磁盘双向对账；孤儿只清本模块已知文件名，避免误删其它缓存 */
export function reconcile(username: string): { dropped: number } {
  const db = load()
  const user = normalizeUser(username)
  const list = db.users[user] || []
  const alive: OfflineChapterEntry[] = []
  for (const e of list) {
    try {
      const f = path.join(bookDirPath(user, e.source, e.bookId, e.bookTitle), e.filename)
      if (fs.existsSync(f) && fs.statSync(f).size > 0) alive.push(e)
    } catch {}
  }
  const dropped = list.length - alive.length
  if (dropped > 0) {
    db.users[user] = alive
    scheduleSave()
  }
  return { dropped }
}

/** 启动时对账所有用户（容器重启后清掉失效索引） */
export function reconcileAll(): number {
  const db = load()
  let dropped = 0
  for (const user of Object.keys(db.users)) dropped += reconcile(user).dropped
  if (dropped > 0) console.log(`[有声书离线索引] 启动对账清理 ${dropped} 条失效记录`)
  return dropped
}

/** 独立有声书目录占用统计（字节与集数），不扫 fileCache 三目录 */
export function diskUsage(username: string): { bytes: number; chapters: number } {
  const list = load().users[normalizeUser(username)] || []
  return { bytes: list.reduce((n, e) => n + e.sizeBytes, 0), chapters: list.length }
}

/** 单用户离线缓存容量上限（默认 20GB，可用环境变量 AUDIOBOOK_OFFLINE_QUOTA_BYTES 覆盖）；0/负值=不限 */
export function quotaBytes(): number {
  const raw = Number(process.env.AUDIOBOOK_OFFLINE_QUOTA_BYTES)
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 20 * 1024 * 1024 * 1024
}

/** 入队前空间护栏：已用 + 预计新增 > 上限则拒绝，避免 NAS 被写满 */
export function checkQuota(username: string, addBytes: number): { ok: boolean; usedBytes: number; limitBytes: number; addBytes: number } {
  const usedBytes = diskUsage(username).bytes
  const limitBytes = quotaBytes()
  return { ok: limitBytes > 0 ? usedBytes + addBytes <= limitBytes : true, usedBytes, limitBytes, addBytes }
}

/** 按 128~192kbps 估算整批所需字节（按 192kbps + 2MB/集安全余量） */
export function estimateSpaceBytes(durationSecs: number[], chapters = durationSecs.length): number {
  return Math.round(durationSecs.reduce((a, b) => a + Math.max(0, Number(b) || 0), 0) * 24000 + chapters * 2 * 1024 * 1024)
}
