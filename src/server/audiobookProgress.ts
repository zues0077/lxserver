/**
 * 有声书断点续播进度（2026-12）：分用户持久化「书 → 章节 → 播放秒数」，供登录用户多端同步。
 *
 * 参照 preferenceProfile.ts 的模式：
 *   - 存 data/users/<user>/audiobookProgress.json
 *   - 整文件覆写 + tmp+rename 原子写，避免写一半被读到脏数据
 *   - 仅登录用户使用；未登录用户由前端降级到 localStorage
 *
 * 数据结构（每个用户一个 JSON）：
 *   {
 *     version: 1,
 *     books: {
 *       "<source>:<bookId>": {
 *         title, source, bookId,
 *         chapterId, chapterTitle,        // 上次听到的章节
 *         position, duration,             // 秒
 *         updatedAt,
 *         chapters: { "<chapterId>": { position, duration, title, updatedAt } }
 *       }
 *     }
 *   }
 *
 * 说明：只存进度秒数，不碰取链；进度语义与播放器 currentTime 一致。
 * 前端用 window._resumeInfo 恢复到秒（app.js 已有 loadedmetadata 定位逻辑）。
 */
import fs from 'fs'
import path from 'path'

export interface ChapterProgress {
  position: number
  duration: number
  title: string
  updatedAt: number
}

export interface BookProgress {
  title: string
  source: string
  bookId: string
  chapterId: string
  chapterTitle: string
  position: number
  duration: number
  updatedAt: number
  chapters: Record<string, ChapterProgress>
}

export interface AudiobookProgress {
  version: number
  books: Record<string, BookProgress>
}

const EMPTY: AudiobookProgress = { version: 1, books: {} }

function getUserStoreFile(username: string): string {
  // 延迟 require：与 preferenceProfile.ts 一致，避免单测 import 时触发 user/data.ts 顶层依赖 global.lx
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { getUserDirname } = require('../user/index.js')
  const userPath = (global.lx && global.lx.userPath) || path.join(process.cwd(), 'data', 'users')
  const userDir = path.join(userPath, getUserDirname(username || 'default'))
  return path.join(userDir, 'audiobookProgress.json')
}

const num = (v: any): number => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0)

function normalize(raw: any): AudiobookProgress {
  if (!raw || typeof raw !== 'object') return { version: 1, books: {} }
  const out: AudiobookProgress = { version: 1, books: {} }
  const books = raw.books && typeof raw.books === 'object' ? raw.books : {}
  // 限制总量，避免异常数据膨胀（87本×章节，留足余量）
  let bookCount = 0
  for (const key of Object.keys(books)) {
    if (bookCount >= 500) break
    const b = books[key]
    if (!b || typeof b !== 'object') continue
    const chapters: Record<string, ChapterProgress> = {}
    const rawCh = b.chapters && typeof b.chapters === 'object' ? b.chapters : {}
    let chCount = 0
    for (const cid of Object.keys(rawCh)) {
      if (chCount >= 10000) break
      const c = rawCh[cid]
      if (!c || typeof c !== 'object') continue
      chapters[String(cid)] = {
        position: num(c.position),
        duration: num(c.duration),
        title: String(c.title || '').slice(0, 300),
        updatedAt: num(c.updatedAt),
      }
      chCount++
    }
    out.books[String(key)] = {
      title: String(b.title || '').slice(0, 300),
      source: String(b.source || ''),
      bookId: String(b.bookId || ''),
      chapterId: String(b.chapterId || ''),
      chapterTitle: String(b.chapterTitle || '').slice(0, 300),
      position: num(b.position),
      duration: num(b.duration),
      updatedAt: num(b.updatedAt),
      chapters,
    }
    bookCount++
  }
  return out
}

/** 读取全部进度；不存在返回空 */
export function getAudiobookProgress(username: string): AudiobookProgress {
  const storeFile = getUserStoreFile(username)
  try {
    if (fs.existsSync(storeFile)) {
      return normalize(JSON.parse(fs.readFileSync(storeFile, 'utf-8')))
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') console.error('[有声书进度] 读取异常:', err)
  }
  return { ...EMPTY, books: {} }
}

/** 读取单本书进度（含最近章节） */
export function getBookProgress(username: string, source: string, bookId: string): BookProgress | null {
  const all = getAudiobookProgress(username)
  return all.books[`${source}:${bookId}`] || null
}

/** 写入一个进度点（tmp+rename 原子写），返回写入后的该书进度 */
export function setChapterProgress(username: string, input: {
  source: string
  bookId: string
  title?: string
  chapterId: string
  chapterTitle?: string
  position: number
  duration: number
}): BookProgress | null {
  const source = String(input.source || '')
  const bookId = String(input.bookId || '')
  const chapterId = String(input.chapterId || '')
  if (!source || !bookId || !chapterId) return null
  const all = getAudiobookProgress(username)
  const key = `${source}:${bookId}`
  const now = Date.now()
  const prev: BookProgress = all.books[key] || {
    title: '', source, bookId, chapterId, chapterTitle: '',
    position: 0, duration: 0, updatedAt: 0, chapters: {},
  }
  const position = num(input.position)
  // 无声明时长时 dur=0（server.ts 已过滤高码率短试听流时长）；此时不判「已播完」，
  // 但仍保存 position 供续播，绝不清零。
  const duration = num(input.duration)
  // 播到 95% 视为已播完，续播时从头（与 Ting Reader 一致）
  const finished = duration > 0 && position / duration >= 0.95
  const ch: ChapterProgress = {
    position: finished ? 0 : position,
    duration,
    title: String(input.chapterTitle || '').slice(0, 300),
    updatedAt: now,
  }
  prev.chapters[chapterId] = ch
  // 最近章节：按更新顺序（ch.updatedAt）取最新
  const latest = Object.entries(prev.chapters)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))[0]
  if (latest) {
    prev.chapterId = latest[0]
    prev.chapterTitle = latest[1].title
    prev.position = latest[1].position
    prev.duration = latest[1].duration
  }
  if (input.title) prev.title = String(input.title).slice(0, 300)
  prev.source = source
  prev.bookId = bookId
  prev.updatedAt = now
  all.books[key] = prev

  const storeFile = getUserStoreFile(username)
  const dir = path.dirname(storeFile)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const tmp = storeFile + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf-8')
  fs.renameSync(tmp, storeFile)
  return prev
}

/** 清除某章进度（标记从头听） */
export function clearChapterProgress(username: string, source: string, bookId: string, chapterId: string): void {
  const all = getAudiobookProgress(username)
  const key = `${source}:${bookId}`
  const b = all.books[key]
  if (!b) return
  delete b.chapters[chapterId]
  const latest = Object.entries(b.chapters).sort((a, b2) => (b2[1].updatedAt || 0) - (a[1].updatedAt || 0))[0]
  if (latest) {
    b.chapterId = latest[0]
    b.chapterTitle = latest[1].title
    b.position = latest[1].position
    b.duration = latest[1].duration
  } else {
    delete all.books[key]
  }
  const storeFile = getUserStoreFile(username)
  const dir = path.dirname(storeFile)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const tmp = storeFile + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf-8')
  fs.renameSync(tmp, storeFile)
}
