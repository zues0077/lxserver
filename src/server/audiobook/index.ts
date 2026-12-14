/**
 * 有声书栏目统一聚合层（2026-12）。
 *
 * 把三个主力源（kw 酷我 / bili B站 / wy 网易云电台）的「书 → 集」结构
 * 归一成统一模型，供 /api/music/audiobook/* 路由消费。
 *
 * 设计原则：
 *   - 只聚合、不取链：章节里带的是 songInfo（可直接喂现有 /api/music/url），
 *     本模块不碰取链，账号优先/降级/缓存全部复用现有管线。
 *   - 只做免费公开内容：付费章节（如 wy fee=1）标记 needPay=true、不取链，由前端展示提示。
 *   - 复用现成音源能力：kw/bili 直接调 musicSdk / extraSources 已有函数，不另起炉灶。
 */

import * as bili from '../extraSources/bilibili'
// musicSdk / musicAccount 在 server 运行时由全局注入，这里用动态 require 避免 ESM 初始化顺序问题
// eslint-disable-next-line @typescript-eslint/no-var-requires
const kwSdk = require('../../modules/utils/musicSdk/kw').default || require('../../modules/utils/musicSdk/kw')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const wySdkRaw = require('../../modules/utils/musicSdk/wy')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const wySdk = wySdkRaw.default || wySdkRaw

export type AudiobookSource = 'kw' | 'bili' | 'wy'

export interface Audiobook {
  id: string
  title: string
  author: string
  cover: string
  chaptersCount: number
  source: AudiobookSource
  description?: string
}

export interface AudiobookChapter {
  id: string
  title: string
  /** mm:ss 或 h:mm:ss */
  duration: string
  source: AudiobookSource
  /** 可直接 POST 给 /api/music/url 的 songInfo */
  songInfo: any
  /** 付费内容：只展示、不取链 */
  needPay?: boolean
}

export interface AudiobookDetail {
  book: Audiobook
  chapters: AudiobookChapter[]
  total: number
  allPage: number
}

export const AUDIOBOOK_SOURCES: AudiobookSource[] = ['kw', 'bili', 'wy']

/** 上游（尤其酷我）会把 & / 空格 等编成字面转义串，展示前统一还原 */
function cleanText(raw: any): string {
  let s = String(raw ?? '')
  // 双反斜杠字面量 \\u0026 或单反斜杠 \u0026 都还原成 &
  s = s.replace(/\\{1,2}u0026/gi, '&')
  s = s.replace(/\\{1,2}u003c/gi, '<').replace(/\\{1,2}u003e/gi, '>')
  // HTML 实体（&nbsp; &amp; 等），最多解两轮以覆盖 &amp;nbsp; 这类嵌套
  const unescapeHtml = (t: string) => t.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) ? String.fromCodePoint(n) : m
    }
    const map: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    return map[code.toLowerCase()] ?? m
  })
  s = unescapeHtml(unescapeHtml(s))
  return s
}

function normalizeDuration(raw: any): string {
  if (typeof raw === 'string') return raw
  const sec = Number(raw) || 0
  if (!sec) return ''
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  const pad = (n: number) => String(n).padStart(2, '0')
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

function normalizeAudiobook(raw: any, source: AudiobookSource): Audiobook {
  return {
    id: String(raw.id ?? raw.albumId ?? ''),
    title: cleanText(raw.title ?? raw.name ?? ''),
    author: cleanText(raw.author ?? raw.artistName ?? raw.singer ?? ''),
    cover: String(raw.cover ?? raw.picUrl ?? raw.img ?? ''),
    chaptersCount: Number(raw.chaptersCount ?? raw.size ?? raw.total ?? 0) || 0,
    source,
    description: raw.description ? String(raw.description) : undefined,
  }
}

// ---------------- kw 酷我 ----------------
async function searchKw(keyword: string, page: number): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  const data = await kwSdk.extendSearch.searchAlbum(keyword, page, 20)
  return {
    list: (data.list || []).map((it: any) => normalizeAudiobook(it, 'kw')),
    total: Number(data.total) || 0,
    allPage: Number(data.allPage) || 1,
  }
}

async function detailKw(bookId: string, page: number): Promise<AudiobookDetail> {
  const data = await kwSdk.extendDetail.getAlbumSongs(bookId)
  const chapters: AudiobookChapter[] = (data.list || []).map((it: any, i: number) => ({
    id: String(it.songmid ?? it.id ?? i),
    title: cleanText(it.name ?? `第${i + 1}集`),
    duration: normalizeDuration(it.interval || it.duration),
    source: 'kw' as const,
    songInfo: it,
  }))
  const book: Audiobook = {
    id: bookId,
    title: cleanText(data.name || ''),
    author: cleanText(data.singer || ''),
    cover: String(data.picUrl || chapters[0]?.songInfo?.img || ''),
    chaptersCount: Number(data.total) || chapters.length,
    source: 'kw',
  }
  return { book, chapters, total: Number(data.total) || chapters.length, allPage: 1 }
}

// ---------------- bili B站 ----------------
async function searchBili(keyword: string, page: number): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  const data = await bili.searchAlbums(keyword, page, 20)
  return {
    list: (data.list || []).map((it: any) => normalizeAudiobook(it, 'bili')),
    total: Number(data.total) || 0,
    allPage: Number(data.allPage) || 1,
  }
}

async function detailBili(bookId: string, page: number): Promise<AudiobookDetail> {
  const data = await bili.getAlbumSongs(bookId)
  const chapters: AudiobookChapter[] = (data.list || []).map((it: any, i: number) => ({
    id: String(it.songmid ?? it.id ?? i),
    title: cleanText(it.name ?? `第${i + 1}集`),
    duration: normalizeDuration(it.interval || it.meta?.duration),
    source: 'bili' as const,
    songInfo: it,
  }))
  const book: Audiobook = {
    id: bookId,
    title: cleanText(data.name || ''),
    author: cleanText(data.singer || ''),
    cover: String(data.picUrl || chapters[0]?.songInfo?.img || ''),
    chaptersCount: Number(data.total) || chapters.length,
    source: 'bili',
  }
  return { book, chapters, total: Number(data.total) || chapters.length, allPage: 1 }
}

// ---------------- wy 网易云电台 ----------------
async function searchWy(keyword: string, page: number): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  const data = await wySdk.djRadio.searchRadio(keyword, page, 20)
  return {
    list: (data.list || []).map((it: any) => normalizeAudiobook(it, 'wy')),
    total: Number(data.total) || 0,
    allPage: Number(data.allPage) || 1,
  }
}

async function detailWy(bookId: string, page: number, cookie = ''): Promise<AudiobookDetail> {
  const data = await wySdk.djRadio.getPrograms(bookId, page, 100, cookie)
  const chapters: AudiobookChapter[] = (data.list || []).map((it: any, i: number) => ({
    id: String(it.id ?? i),
    title: cleanText(it.name ?? `第${i + 1}集`),
    duration: normalizeDuration(it.interval || it.duration),
    source: 'wy' as const,
    songInfo: it.songInfo || it,
    needPay: !!it.needPay,
  }))
  const book: Audiobook = {
    id: bookId,
    title: cleanText(data.name || ''),
    author: cleanText(data.singer || ''),
    cover: String(data.picUrl || ''),
    chaptersCount: Number(data.total) || chapters.length,
    source: 'wy',
  }
  return { book, chapters, total: Number(data.total) || chapters.length, allPage: Number(data.allPage) || 1 }
}

// ---------------- 推荐 ----------------
// 每个源用少量高热词各取前几本，拼成「进页即有」的推荐位；带内存缓存避免频繁打上游。
const RECOMMEND_KEYWORDS: Record<AudiobookSource, string[]> = {
  kw: ['有声小说', '评书', '盗墓笔记', '三体'],
  bili: ['有声书', '广播剧', '小说'],
  wy: ['有声书', '评书', '小说'],
}
const recommendCache = new Map<AudiobookSource, { at: number; list: Audiobook[] }>()
const RECOMMEND_TTL = 5 * 60 * 1000

export async function getRecommendBooks(source: AudiobookSource): Promise<Audiobook[]> {
  const cached = recommendCache.get(source)
  if (cached && Date.now() - cached.at < RECOMMEND_TTL) return cached.list
  const keywords = RECOMMEND_KEYWORDS[source] || []
  const perKeyword = 6
  const results = await Promise.all(keywords.map((kw) => searchAudiobooks(source, kw, 1).catch(() => ({ list: [] as Audiobook[], total: 0, allPage: 1 }))))
  const seen = new Set<string>()
  const list: Audiobook[] = []
  for (const r of results) {
    for (const b of r.list.slice(0, perKeyword)) {
      if (seen.has(b.id)) continue
      seen.add(b.id)
      list.push(b)
    }
  }
  recommendCache.set(source, { at: Date.now(), list })
  return list
}

/** 三平台热门推荐，一次拿齐（各源独立缓存） */
export async function getRecommendAll(): Promise<Record<AudiobookSource, Audiobook[]>> {
  const [kw, bili, wy] = await Promise.all(
    AUDIOBOOK_SOURCES.map((s) => getRecommendBooks(s).catch(() => [] as Audiobook[]))
  )
  return { kw, bili, wy }
}

// ---------------- 统一出口 ----------------
export async function searchAudiobooks(source: AudiobookSource, keyword: string, page = 1): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  switch (source) {
    case 'kw': return searchKw(keyword, page)
    case 'bili': return searchBili(keyword, page)
    case 'wy': return searchWy(keyword, page)
    default: throw new Error(`不支持的有声书来源: ${source}`)
  }
}

export async function getAudiobookDetail(source: AudiobookSource, bookId: string, page = 1, cookie = ''): Promise<AudiobookDetail> {
  switch (source) {
    case 'kw': return detailKw(bookId, page)
    case 'bili': return detailBili(bookId, page)
    case 'wy': return detailWy(bookId, page, cookie)
    default: throw new Error(`不支持的有声书来源: ${source}`)
  }
}
