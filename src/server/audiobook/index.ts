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
import * as ting from './tingreader'
import * as tingAccounts from '../tingreaderAccounts'
// musicSdk / musicAccount 在 server 运行时由全局注入，这里用动态 require 避免 ESM 初始化顺序问题
// eslint-disable-next-line @typescript-eslint/no-var-requires
const kwSdk = require('../../modules/utils/musicSdk/kw').default || require('../../modules/utils/musicSdk/kw')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const wySdkRaw = require('../../modules/utils/musicSdk/wy')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const wySdk = wySdkRaw.default || wySdkRaw
import * as gateway from './gateway'

export type AudiobookSource = 'kw' | 'bili' | 'wy' | 'tingreader' | 'gateway'

/** tingreader 专用上下文：nasId + 按访问者网络解析好的 baseUrl */
export interface TingContext { nasId: string; baseUrl: string }

export interface Audiobook {
  id: string
  title: string
  author: string
  cover: string
  chaptersCount: number
  source: AudiobookSource
  description?: string
  /** 来源标签：Ting Reader 为 NAS 名，在线源为平台名；用于融合展示时区分 */
  sourceLabel?: string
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

export const AUDIOBOOK_SOURCES: AudiobookSource[] = ['kw', 'bili', 'wy', 'tingreader', 'gateway']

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

// ---------------- tingreader ----------------
/** 解析 tingreader 上下文：nasId -> NAS 记录 + baseUrl（按 req 网络选内外网） */
export function getTingContext(nasId: string, req?: any): TingContext {
  const nas = tingAccounts.getNasById(nasId)
  if (!nas) throw new Error('未找到该 Ting Reader NAS，请先在后台添加')
  const baseUrl = tingAccounts.resolveNasBaseUrl(nas, req)
  if (!baseUrl) throw new Error('该 NAS 未配置可用地址（内网/公网至少填一个）')
  return { nasId: nas.id, baseUrl }
}

async function searchTing(keyword: string, page: number, ctx: TingContext): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  const nas = tingAccounts.getNasById(ctx.nasId)
  if (!nas) return { list: [], total: 0, allPage: 1 }
  const data = await ting.searchBooks(nas, ctx.baseUrl, keyword, page, 20)
  return {
    list: data.list.map((b) => normalizeTingBook(b, ctx, nas.name || 'Ting Reader')),
    total: data.total,
    allPage: data.allPage,
  }
}

async function detailTing(bookAndNas: string, page: number, ctx: TingContext): Promise<AudiobookDetail> {
  const nas = tingAccounts.getNasById(ctx.nasId)
  if (!nas) throw new Error('未找到该 Ting Reader NAS')
  // bookId 可能带 "<nasId>:" 前缀，剥掉
  const rawId = String(bookAndNas || '')
  const bookId = rawId.includes(':') ? rawId.slice(rawId.indexOf(':') + 1) : rawId
  const [bookInfo, chaptersData] = await Promise.all([
    ting.getBook(nas, ctx.baseUrl, bookId).catch(() => null),
    ting.getChapters(nas, ctx.baseUrl, bookId, page, 100),
  ])
  const chapters: AudiobookChapter[] = chaptersData.chapters.map((c) => ({
    id: String(c.id),
    title: cleanText(c.title),
    duration: normalizeDuration(c.durationSec),
    source: 'tingreader' as const,
    songInfo: {
      id: `${ctx.nasId}:${c.id}`,
      name: cleanText(c.title),
      source: 'tingreader',
      nasId: ctx.nasId,
      chapterId: String(c.id),
      baseUrl: ctx.baseUrl,
      // 音频直连 URL 带短时效 token，取链时现算（见 server.ts /api/music/url 分支）
      _tingChapterId: String(c.id),
      _tingNasId: ctx.nasId,
      _tingBaseUrl: ctx.baseUrl,
      _tingDuration: c.durationSec,
    },
  }))
  const book: Audiobook = {
    id: bookAndNas,
    title: cleanText(bookInfo?.title || bookAndNas),
    author: cleanText(bookInfo?.author || bookInfo?.narrator || ''),
    cover: bookInfo?.cover_url
      ? `/api/music/audiobook/tingreader/cover?nasId=${encodeURIComponent(ctx.nasId)}&path=${encodeURIComponent(String(bookInfo.cover_url))}`
      : '',
    chaptersCount: chaptersData.total || chapters.length,
    source: 'tingreader',
    description: bookInfo?.description ? String(bookInfo.description) : undefined,
  }
  return { book, chapters, total: chaptersData.total || chapters.length, allPage: chaptersData.allPage }
}

// ---------------- gateway（zues-ting 自建插件化网关）----------------
const GATEWAY_SOURCE = 'lrts' // 当前网关只有懒人插件；后续多插件可按需要扩展
// 网关 /chapters 只回章节不回书名/封面：搜索时把书目元数据记下来，详情页回填用
const gwBookCache = new Map<string, Audiobook>()

async function searchGateway(keyword: string, page: number): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  if (!gateway.gatewayConfig().enabled) return { list: [], total: 0, allPage: 1 }
  const data = await gateway.gatewaySearch(GATEWAY_SOURCE, keyword, page)
  const list: Audiobook[] = (data.books || []).map((b: any) => normalizeAudiobook({
    id: b.id, title: b.title, author: b.author || b.narrator, cover: b.cover,
    chaptersCount: b.chaptersCount, description: b.description,
  }, 'gateway'))
  for (const b of list) {
    gwBookCache.delete(b.id)
    gwBookCache.set(b.id, b)
  }
  if (gwBookCache.size > 500) {
    for (const k of gwBookCache.keys()) { if (gwBookCache.size <= 300) break; gwBookCache.delete(k) }
  }
  return { list, total: Number(data.total || list.length), allPage: 1 }
}

async function detailGateway(bookId: string, page: number): Promise<AudiobookDetail> {
  // bookId 形如 lrts:24186919；网关章节接口要完整 book_id
  const fullId = bookId.includes(':') ? bookId : `${GATEWAY_SOURCE}:${bookId}`
  const data = await gateway.gatewayChapters(fullId)
  const chapters: AudiobookChapter[] = (data.chapters || []).map((c: any) => ({
    id: String(c.id),
    title: cleanText(c.title),
    duration: normalizeDuration(c.duration),
    source: 'gateway' as const,
    songInfo: {
      id: String(c.id),
      name: cleanText(c.title),
      source: 'gateway',
      // 网关章节 id 已含 source 前缀与复合引用，取链时原样透传给 /audio
      _gwChapterId: String(c.id),
      _gwDuration: c.duration,
    },
  }))
  const cached = gwBookCache.get(fullId) || gwBookCache.get(bookId)
  const book: Audiobook = {
    id: fullId,
    title: cached?.title || '',
    author: cached?.author || '',
    cover: cached?.cover || '',
    chaptersCount: Number(data.total || chapters.length),
    source: 'gateway',
    sourceLabel: 'zues-ting',
    description: cached?.description,
  }
  return { book, chapters, total: Number(data.total || chapters.length), allPage: 1 }
}

// ---------------- 推荐 ----------------
// 每个源用少量高热词各取前几本，拼成「进页即有」的推荐位；带内存缓存避免频繁打上游。
const RECOMMEND_KEYWORDS: Record<AudiobookSource, string[]> = {
  kw: ['有声小说', '评书', '盗墓笔记', '三体'],
  bili: ['有声书', '广播剧', '小说'],
  wy: ['有声书', '评书', '小说'],
  tingreader: ['有声', '小说', '评书'],
  gateway: ['评书', '有声小说', '单田芳'],
}
const recommendCache = new Map<AudiobookSource, { at: number; list: Audiobook[] }>()
const RECOMMEND_TTL = 5 * 60 * 1000

export async function getRecommendBooks(source: AudiobookSource, req?: any): Promise<Audiobook[]> {
  // tingreader 推荐：遍历所有 NAS，各取关键词命中书，去重后合并（每本已带 sourceLabel=NAS 名）
  if (source === 'tingreader') {
    const nasList = tingAccounts.listNas()
    if (!nasList.length) return []
    const ctxs = nasList.map((n) => {
      try { return getTingContext(n.id, req) } catch { return null }
    }).filter(Boolean) as TingContext[]
    if (!ctxs.length) return []
    const realCacheKey = `tingreader:${ctxs.map((c) => c.baseUrl).join('|')}` as any
    const cachedT = recommendCache.get(realCacheKey)
    if (cachedT && Date.now() - cachedT.at < RECOMMEND_TTL) return cachedT.list
    const tasks: Promise<{ list: Audiobook[] }>[] = []
    for (const ctx of ctxs) {
      for (const kw of (RECOMMEND_KEYWORDS.tingreader || [])) {
        tasks.push(searchTing(kw, 1, ctx).catch(() => ({ list: [] as Audiobook[], total: 0, allPage: 1 })))
      }
    }
    const results = await Promise.all(tasks)
    const seen = new Set<string>()
    const list: Audiobook[] = []
    for (const r of results) for (const b of r.list.slice(0, 6)) {
      if (seen.has(b.id)) continue
      seen.add(b.id); list.push(b)
    }
    recommendCache.set(realCacheKey, { at: Date.now(), list })
    return list
  }
  const cached = recommendCache.get(source)
  if (cached && Date.now() - cached.at < RECOMMEND_TTL) return cached.list
  const keywords = RECOMMEND_KEYWORDS[source] || []
  const perKeyword = 6
  const results = await Promise.all(keywords.map((kw) => searchAudiobooks(source, kw, 1).catch(() => ({ list: [] as Audiobook[], total: 0, allPage: 1 }))))
  const seen = new Set<string>()
  const list: Audiobook[] = []
  const srcLabel = { kw: '酷我', bili: 'B站', wy: '网易云', gateway: 'zues-ting' }[source] || ''
  for (const r of results) {
    for (const b of r.list.slice(0, perKeyword)) {
      if (seen.has(b.id)) continue
      seen.add(b.id)
      list.push({ ...b, sourceLabel: b.sourceLabel || srcLabel })
    }
  }
  recommendCache.set(source, { at: Date.now(), list })
  return list
}

/** 全平台热门推荐，一次拿齐（各源独立缓存） */
export async function getRecommendAll(req?: any): Promise<Record<string, Audiobook[]>> {
  const entries = await Promise.all(
    AUDIOBOOK_SOURCES.map(async (s) => [s, await getRecommendBooks(s, req).catch(() => [] as Audiobook[])] as [string, Audiobook[]])
  )
  const out: Record<string, Audiobook[]> = {}
  for (const [k, v] of entries) out[k] = v
  return out
}

// ---------------- tingreader 合集（series）----------------
export interface TingSeriesGroup {
  /** `${nasId}:${seriesId}`，跨 NAS 唯一 */
  id: string
  nasId: string
  title: string
  sourceLabel: string
  cover: string
  description?: string
  books: Audiobook[]
}

/** 把 ting 层归一后的 TingBook 转成聚合层 Audiobook（带 nasId 前缀），供 search/series 共用 */
function normalizeTingBook(b: ting.TingBook, ctx: TingContext, nasName: string): Audiobook {
  return {
    id: `${ctx.nasId}:${b.id}`,
    title: cleanText(b.title),
    author: cleanText(b.author || b.narrator),
    cover: b.cover,
    chaptersCount: b.chaptersCount,
    source: 'tingreader' as const,
    description: b.description,
    sourceLabel: nasName || 'Ting Reader',
  }
}

const seriesCache = new Map<string, { at: number; data: any }>()
const SERIES_TTL = 5 * 60 * 1000

/**
 * 遍历所有 Ting Reader NAS，拉合集并按 NAS 融合；同时反查算出未进任何合集的书（孤儿书）。
 */
export async function getTingSeries(req?: any, nasIdFilter = ''): Promise<{ groups: TingSeriesGroup[]; orphans: Audiobook[]; totalSeries: number; totalBooks: number }> {
  const nasList = tingAccounts.listNas().filter((n) => !nasIdFilter || n.id === nasIdFilter)
  if (!nasList.length) return { groups: [], orphans: [], totalSeries: 0, totalBooks: 0 }
  const ctxs = nasList.map((n) => {
    try { return { ctx: getTingContext(n.id, req), name: n.name || 'Ting Reader' } } catch { return null }
  }).filter(Boolean) as { ctx: TingContext; name: string }[]
  if (!ctxs.length) return { groups: [], orphans: [], totalSeries: 0, totalBooks: 0 }

  const cacheKey = `series:${nasIdFilter}:${ctxs.map((c) => c.ctx.baseUrl).join('|')}`
  const cached = seriesCache.get(cacheKey)
  if (cached && Date.now() - cached.at < SERIES_TTL) return cached.data

  const groups: TingSeriesGroup[] = []
  const groupedKeys = new Set<string>() // `${nasId}:${bookId}` 已进入合集的书
  const orphansRaw: Audiobook[] = []
  let totalBooks = 0

  for (const { ctx, name } of ctxs) {
    const nas = tingAccounts.getNasById(ctx.nasId)
    if (!nas) continue
    try {
      const seriesList = await ting.getSeriesList(nas, ctx.baseUrl)
      for (const s of seriesList) {
        const books: Audiobook[] = s.books.map((b) => {
          groupedKeys.add(`${ctx.nasId}:${b.id}`)
          return normalizeTingBook(b as any, ctx, name)
        })
        groups.push({
          id: `${ctx.nasId}:${s.id}`,
          nasId: ctx.nasId,
          title: cleanText(s.title),
          sourceLabel: name,
          cover: s.cover,
          description: s.description,
          books,
        })
      }
    } catch (e) {
      console.error('[audiobook] 拉取 series 失败', ctx.nasId, (e as any)?.message)
    }
    // 拉全量书算孤儿：/api/books 无分页参数时返回全量
    try {
      const all = await ting.searchBooks(nas, ctx.baseUrl, '', 1, 100000)
      totalBooks += all.total
      for (const b of all.list) {
        const key = `${ctx.nasId}:${b.id}`
        if (groupedKeys.has(key)) continue
        orphansRaw.push(normalizeTingBook(b, ctx, name))
      }
    } catch (e) {
      console.error('[ting series] 拉全量书失败', ctx.nasId, (e as any)?.message)
    }
  }

  // 孤儿书按 id 去重（跨合集重复引用只留一份）
  const seen = new Set<string>()
  const orphans = orphansRaw.filter((b) => (seen.has(b.id) ? false : (seen.add(b.id), true)))
  const data = { groups, orphans, totalSeries: groups.length, totalBooks }
  seriesCache.set(cacheKey, { at: Date.now(), data })
  return data
}

// ---------------- 统一出口 ----------------
export async function searchAudiobooks(source: AudiobookSource, keyword: string, page = 1, ctx?: TingContext): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  switch (source) {
    case 'kw': return searchKw(keyword, page)
    case 'bili': return searchBili(keyword, page)
    case 'wy': return searchWy(keyword, page)
    case 'tingreader': return searchTing(keyword, page, ctx || getTingContext(''))
    case 'gateway': return searchGateway(keyword, page)
    default: throw new Error(`不支持的有声书来源: ${source}`)
  }
}

export async function getAudiobookDetail(source: AudiobookSource, bookId: string, page = 1, cookie = '', ctx?: TingContext): Promise<AudiobookDetail> {
  switch (source) {
    case 'kw': return detailKw(bookId, page)
    case 'bili': return detailBili(bookId, page)
    case 'wy': return detailWy(bookId, page, cookie)
    case 'tingreader': return detailTing(bookId, page, ctx || getTingContext(''))
    case 'gateway': return detailGateway(bookId, page)
    default: throw new Error(`不支持的有声书来源: ${source}`)
  }
}
