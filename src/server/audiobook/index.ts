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
    title: String(raw.title ?? raw.name ?? ''),
    author: String(raw.author ?? raw.artistName ?? raw.singer ?? ''),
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
    title: String(it.name ?? `第${i + 1}集`),
    duration: normalizeDuration(it.interval || it.duration),
    source: 'kw' as const,
    songInfo: it,
  }))
  const book: Audiobook = {
    id: bookId,
    title: String(data.name || ''),
    author: String(data.singer || ''),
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
    title: String(it.name ?? `第${i + 1}集`),
    duration: normalizeDuration(it.interval || it.meta?.duration),
    source: 'bili' as const,
    songInfo: it,
  }))
  const book: Audiobook = {
    id: bookId,
    title: String(data.name || ''),
    author: String(data.singer || ''),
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
    title: String(it.name ?? `第${i + 1}集`),
    duration: normalizeDuration(it.interval || it.duration),
    source: 'wy' as const,
    songInfo: it.songInfo || it,
    needPay: !!it.needPay,
  }))
  const book: Audiobook = {
    id: bookId,
    title: String(data.name || ''),
    author: String(data.singer || ''),
    cover: String(data.picUrl || ''),
    chaptersCount: Number(data.total) || chapters.length,
    source: 'wy',
  }
  return { book, chapters, total: Number(data.total) || chapters.length, allPage: Number(data.allPage) || 1 }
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
