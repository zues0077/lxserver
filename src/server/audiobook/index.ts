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
 *
 * B站有声书对照 abts(阿B听书)/Timbre 优化（2026-12-25）：
 *   - 分类不靠单一关键词硬搜：用 abts 的 7 组题材词 + 有声特征词/时长/分区/噪声过滤，
 *     命中搜索结果直接当成「书」展示（B站有声书主力就是单视频多P，非 UP 合集）。
 *   - 风控：abts 的游客限速(450ms)、buvid 激活与阶梯退避吸收进 bilibili.ts 的
 *     串行队列 / WBI / 匿名指纹；本模块只做低请求量的分类书单与结果质量过滤。
 */

import * as bili from '../extraSources/bilibili'
import * as ting from './tingreader'
import * as migu from './migu'
import * as qq from './qq'
import * as tingAccounts from '../tingreaderAccounts'
import { PREVIEW_NO_DECLARED_MAX_SEC } from '../audiobookPreviewProbe'
import type { CatalogNode, CatalogShelf } from './catalog'
// musicSdk / musicAccount 在 server 运行时由全局注入，这里用动态 require 避免 ESM 初始化顺序问题
// eslint-disable-next-line @typescript-eslint/no-var-requires
const kwSdk = require('../../modules/utils/musicSdk/kw').default || require('../../modules/utils/musicSdk/kw')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const wySdkRaw = require('../../modules/utils/musicSdk/wy')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const wySdk = wySdkRaw.default || wySdkRaw
import * as gateway from './gateway'
import { normalizeGwPermission } from './gatewayContract'
import * as catalog from './catalog'
import * as audiobookStats from './stats'
import * as abThrottle from './throttle'
import { readDetailDiskCache, writeDetailDiskCache } from './detailDiskCache'

export type AudiobookSource = 'kw' | 'bili' | 'wy' | 'mg' | 'qq' | 'tingreader' | 'gateway' | `gateway:${string}`

/** tingreader 专用上下文：nasId + 按访问者网络解析好的 baseUrl */
export interface TingContext { nasId: string; baseUrl: string }

export interface Audiobook {
  id: string
  title: string
  author: string
  cover: string
  /** 真实集数；未知时写 0（绝不用假 1 占位），此时前端展示 durationText */
  chaptersCount: number
  source: AudiobookSource
  description?: string
  /** 真实总时长秒数（B站搜索阶段用单视频时长，多P卡片用总时长） */
  totalDurationSec?: number
  /** 预格式化的总时长文案（如「78小时」「45分钟」），chaptersCount 未知时展示 */
  durationText?: string
  /** 集数是否已核实（区分真 1P 与「不知道几P」） */
  chaptersKnown?: boolean
  /** 来源标签：Ting Reader 为 NAS 名，在线源为平台名；用于融合展示时区分 */
  sourceLabel?: string
  /** 网关插件名（纯诊断字段，不影响进度键） */
  plugin?: string
}

export interface AudiobookChapter {
  id: string
  title: string
  /** mm:ss 或 h:mm:ss */
  duration: string
  source: AudiobookSource
  /** 可直接 POST 给 /api/music/url 的 songInfo */
  songInfo: any
  /** 付费内容：只展示、不取链（兼容旧字段） */
  needPay?: boolean
  /** 统一权限口径：free=可播 / vip=需平台会员或单购 / preview=试听片段 / unavailable=源暂不可用 */
  permission?: 'free' | 'vip' | 'preview' | 'unavailable'
  /** 需要会员时的平台文案（如「QQ 听书会员 / 绿钻」） */
  payLabel?: string
  /** 试听片段时长（秒） */
  sampleDuration?: number
}

export interface AudiobookDetail {
  book: Audiobook
  chapters: AudiobookChapter[]
  total: number
  allPage: number
}

export const AUDIOBOOK_SOURCES: AudiobookSource[] = ['kw', 'bili', 'wy', 'mg', 'qq', 'tingreader', 'gateway']

/** 上游（尤其酷我）会把 & / 空格 等编成字面转义串或 HTML 实体，展示前统一还原、折叠换行、trim 并限长 */
export function cleanText(raw: any, maxLen = 200): string {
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
  s = s.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  return s.length > maxLen ? s.slice(0, maxLen).trimEnd() : s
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
    // `songCount` 是 B站合集/多P 卡片带的集数字段（bilibili.ts 的 searchAlbums/getArtistAlbums），
    // 漏了它 bili 的卡片恒显示 0 集（kw 走 size、网关走 chaptersCount、wy 走 total）。
    chaptersCount: Number(raw.chaptersCount ?? raw.size ?? raw.songCount ?? raw.total ?? 0) || 0,
    source,
    description: raw.description ? cleanText(raw.description, 500) : undefined,
  }
}

// ---------------- kw 酷我 ----------------
async function searchKw(keyword: string, page: number): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  const data = await kwSdk.extendSearch.searchAlbum(keyword, page, 20)
  const rawList: any[] = data.list || []
  // 酷我搜索结果带 startype：'专辑' 是音乐专辑，不是有声书；
  // 实测 startype 请求参数上游不生效，必须在结果层过滤（与 B站 meta.collection 同口径）。
  const real = rawList.filter((it: any) => it.startype && it.startype !== '专辑')
  return {
    list: real.map((it: any) => normalizeAudiobook(it, 'kw')),
    total: real.length,
    allPage: Number(data.allPage) || 1,
  }
}

async function detailKw(bookId: string, page: number): Promise<AudiobookDetail> {
  const data = await kwSdk.extendDetail.getAlbumSongs(bookId)
  const chapters: AudiobookChapter[] = (data.list || []).map((it: any, i: number) => {
    const needPay = !!it._kwNeedVip
    return {
      id: String(it.songmid ?? it.id ?? i),
      title: cleanText(it.name ?? `第${i + 1}集`),
      duration: normalizeDuration(it.interval || it.duration),
      source: 'kw' as const,
      // 酷我有声书章节标记：server.ts 的 _abNoCrossBookSwitch 靠它识别「有声书章节禁止跨书换源」
      // 并让取链失败返回 audiobookReason:'VIP_REQUIRED'，进而按业务域触发 cyp 按需领取。
      songInfo: { ...it, _abKwChapter: true },
      needPay,
      permission: needPay ? 'vip' : 'free',
      payLabel: '酷我听书 VIP',
    }
  })
  const book: Audiobook = {
    id: bookId,
    title: cleanText(data.name || ''),
    // 酷我 getAlbumSongs 返回 artistName / desc（与 singer 并列），
    // 有声书专辑常只有 artistName 没 singer，漏读就丢主播与简介
    author: cleanText(data.singer || data.artistName || ''),
    cover: String(data.picUrl || chapters[0]?.songInfo?.img || ''),
    chaptersCount: Number(data.total) || chapters.length,
    source: 'kw',
    description: data.desc ? cleanText(data.desc, 500) : undefined,
  }
  return { book, chapters, total: Number(data.total) || chapters.length, allPage: 1 }
}

// ---------------- bili B站 ----------------
// 对照 abts(阿B听书)/Timbre 的优化（不照搬整 App，只吸收搜索/分类/风控思路）：
//   1) B站有声书主力是「单视频多P」（实测「有声小说」前 6 条有 183P/90P/40P/197P，
//      「单田芳 评书」前 6 条有 150P/200P/180P/200P），不是 UP 主合集(season)。
//      旧实现走 searchAlbums 只认 meta.collection=true，彩色分类词下几乎恒空；
//      现在直接走 searchSongs + abts 有声判据，把每本书的多P章节挂到 bili-mp|<bvid>。
//   2) 沿用 abts 分类词（热门/广播剧/评书/相声/悬疑/玄幻仙侠/名著悦读），
//      并加「儿童故事」适配我们的「儿童」分类；abts 原词「儿童故事」实测仅 1/20 命中，
//      放宽为「儿童睡前故事」并只要求标题含「儿童/故事/童话/绘本」且时长≥5分钟。
//   3) 风控：复用 bilibili.ts 的 WBI 签名 + 1.8s 串行队列 + 匿名指纹，
//      再加请求级内存缓存与结果过滤，避免重复打同一关键词。
const BILI_AUDIO_HINTS = [
  '有声小说', '有声书', '有声剧', '有声读物', '有声', '听书', '评书', '相声',
  '广播剧', '演播', '朗读', '诵读', '长书', '连播', '说书', '单口', '播讲',
  '多人剧', '小说剧',
]
const BILI_NOISE_HINTS = [
  '一口气看完', '漫推', '漫画解说', '解说', '讲解', '解读', '动画', '鬼畜', '混剪',
  '沙雕', '速看', 'reaction', '预告', '游戏实况', '配音秀',
]
const BILI_PODCAST_HINTS = ['播客', '电台', '对谈', '访谈', '脱口秀', '圆桌', '茶话会']
const BILI_GENRE_HINTS = ['评书', '相声', '广播剧', '听书', '演播', '朗读', '诵读', '长书', '连播', '说书', '单口', '播讲']
const BILI_CHILD_HINTS = ['儿童', '睡前故事', '童话', '绘本', '幼儿', '少儿']
/** 戏曲品类词（配合「品类判据」：标题/tag/简介命中戏曲词 + 中长时长放行） */
const BILI_OPERA_HINTS = [
  '京剧', '黄梅戏', '越剧', '豫剧', '评剧', '昆曲', '秦腔', '粤剧', '川剧', '吕剧', '沪剧',
  '锡剧', '晋剧', '蒲剧', '梆子', '坠子', '鼓曲', '曲剧', '潮剧', '闽剧', '淮剧', '扬剧',
  '婺剧', '绍剧', '庐剧', '戏曲', '唱段', '选段', '折子戏', '本戏', '全本戏',
]
const BILI_OPERA_NOISE = ['教程', '教学', '身段', '把子功', '唱腔教学', '化妆', '扮戏']

export interface BiliSearchStrategy {
  keyword: string
  /** B站搜索时长档：1=<10分钟 2=10~30分钟 3=30~60分钟 4=>60分钟 */
  duration?: number
  /** B站分区 tid */
  tids?: number
  /** 判据模式：opera 走戏曲品类判据，sketch 走小品类目，story/classic 按 extraHints 额外放行 */
  kind?: 'default' | 'opera' | 'story' | 'classic' | 'sketch'
  /** 额外标题特征词（命中且时长>=300s 即放行） */
  extraHints?: string[]
}

/** 解析 B站搜索时长：可能是秒数，也可能是 "5152:33"（分:秒）或 "1:02:03" */
function biliDurationSec(raw: any): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw)
  const parts = String(raw || '').trim().split(':').map(n => Number(n))
  if (!parts.length || parts.some(n => !Number.isFinite(n))) return 0
  return parts.reduce((acc, n) => acc * 60 + n, 0)
}

/** 卡片总时长文案：>=1小时显示「XX小时」（如 78小时），不足 1 小时显示「XX分钟」 */
export function formatBiliTotalDuration(secRaw: number): string {
  const sec = Math.max(0, Math.round(Number(secRaw) || 0))
  if (sec < 60) return ''
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))}分钟`
  const hours = sec / 3600
  const text = Number.isInteger(hours) || hours >= 10
    ? String(Math.round(hours))
    : hours.toFixed(1).replace(/\.0$/, '')
  return `${text}小时`
}

/** abts 有声判据 + 品类策略（按我们的业务取舍：剔除漫推/解说/短视频，支持戏曲/民俗/国学判据） */
export function isBiliAudiobookResult(m: any, keyword: string, strategy?: Partial<BiliSearchStrategy>): boolean {
  const title = cleanText(m?.name ?? m?.title ?? '')
  const meta = cleanText(m?.description ?? '') + ' ' + cleanText(m?.tag ?? '')
  const kind = strategy?.kind || 'default'
  if (BILI_NOISE_HINTS.some(n => (title + ' ' + meta).toLowerCase().includes(n))) return false
  const sec = biliDurationSec(m?.interval || m?.duration)
  const typeid = Number(m?.meta?.typeid || m?.typeid || 0) || 0
  if (kind === 'opera') {
    if (BILI_OPERA_NOISE.some(n => title.includes(n))) return false
    return sec >= 300 && (BILI_OPERA_HINTS.some(h => title.includes(h)) || BILI_OPERA_HINTS.some(h => meta.includes(h) && sec >= 1200))
  }
  // 小品判据：小品属于曲艺而非有声书，标题/tag 含「小品」且时长≥10分钟即可；
  // 剔除豫剧/黄梅戏戏曲小品与「一口气看完」剪辑。
  if (kind === 'sketch') {
    if ((title.includes('一口气看完') || title.includes('沙雕动画')) || BILI_NOISE_HINTS.some(n => title.toLowerCase().includes(n))) return false
    if (['豫剧小品', '戏曲小品', '黄梅戏小品', '越剧小品'].some(h => title.includes(h))) return false
    return sec >= 600 && (title.includes('小品') || meta.includes('小品'))
  }
  // 故事/民俗/怪谈/国学判据：标题命中特征词 ≥5 分钟；tag/简介命中特征词 ≥15 分钟（且不带「一口气看完」噪声）
  if (Array.isArray(strategy?.extraHints)) {
    if (strategy.extraHints.some(h => title.includes(h)) && sec >= 300) return true
    if (sec >= 900 && strategy.extraHints.some(h => meta.includes(h))) return true
  }
  if (BILI_AUDIO_HINTS.some(h => title.includes(h)) && sec >= 300) return true
  if (typeid === 195 && sec >= 600) return true // 广播剧/音频剧分区
  if (BILI_AUDIO_HINTS.some(h => meta.includes(h)) && sec >= 1800) return true
  if (BILI_GENRE_HINTS.some(h => keyword.includes(h)) && sec >= 1200) return true
  if (BILI_PODCAST_HINTS.some(h => title.includes(h)) && sec >= 600) return true
  if ((keyword.includes('儿童') || kind === 'story') && BILI_CHILD_HINTS.some(h => title.includes(h)) && sec >= 300) return true
  return false
}

/** 从搜索结果构造 B站书卡片：单视频多P 用 bili-mp|<bvid>，点进去就是分P章节。
 *  页数未核实时 chaptersCount 写 0 并给 durationText，绝不展示假「1 集」。 */
function biliSearchResultToBook(m: any): Audiobook | null {
  const bvid = String(m?.id || m?.songmid || m?.meta?.bvid || '')
  if (!bili.isBilibiliId(bvid) || bvid !== String(m?.id || m?.songmid || '')) return null
  const sec = biliDurationSec(m?.interval || m?.duration)
  const knownPages = Number(m?.meta?.videos || m?.videos || 0)
  const hasPages = m?.meta?.multiPKnown !== false && knownPages > 1
  return {
    id: `bili-mp|${bvid}`,
    title: cleanText(m.name || m.title || bvid),
    author: cleanText(m.singer || m.artistName || m.meta?.author || ''),
    cover: String(m.img || m.picUrl || ''),
    chaptersCount: hasPages ? knownPages : 0,
    chaptersKnown: hasPages,
    totalDurationSec: sec || undefined,
    durationText: formatBiliTotalDuration(sec),
    source: 'bili',
    description: m.description ? cleanText(m.description, 500) : undefined,
  }
}

const biliSearchCache = new Map<string, { at: number; list: Audiobook[] }>()
const BILI_SEARCH_CACHE_TTL = 10 * 60 * 1000
const BILI_SEARCH_CACHE_MAX = 120

async function searchBili(
  keyword: string,
  page: number,
  strategy?: Partial<BiliSearchStrategy>,
): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  if (Math.max(1, page) > 1) return { list: [], total: 0, allPage: 1 }
  const key = String(strategy?.keyword || keyword || '').trim()
  if (!key) return { list: [], total: 0, allPage: 1 }
  const dur = Number(strategy?.duration || 0)
  const tids = Number(strategy?.tids || 0)
  const kind = strategy?.kind || 'default'
  const cacheKey = `${key}|d${dur}|t${tids}|${kind}`
  const hit = biliSearchCache.get(cacheKey)
  if (hit && Date.now() - hit.at < BILI_SEARCH_CACHE_TTL) return { list: hit.list, total: hit.list.length, allPage: 1 }
  const data = await bili.searchSongs(key, 1, bili.BILI_SEARCH_PAGE_SIZE, {
    ...(dur ? { duration: dur } : {}),
    ...(tids ? { tids } : {}),
  })
  const rawList: any[] = data.list || []
  const real = rawList.filter(m => isBiliAudiobookResult(m, key, strategy))
  const list = real.map(biliSearchResultToBook).filter((b): b is Audiobook => !!b)
  // 有界页数探测：最多补前 8 条、2.5s 内完成（并发受 bili.fetchMultipartCounts 内部小池限制）。
  // 拿到真实多P页数就显示真实「N集」，超预算/未查到的保留 chaptersCount=0 → 前端显示总时长。
  if (list.length) {
    const probeTargets = list.slice(0, 8)
    const probe = bili.fetchMultipartCounts(probeTargets.map((b) => b.id.slice(8)), 3)
    const timeout = new Promise<null>((resolve) => { const t = setTimeout(() => resolve(null), 2500); if (typeof t.unref === 'function') t.unref() })
    const counts = await Promise.race([probe, timeout]).catch(() => null) as Record<string, number> | null
    if (counts) {
      for (const b of probeTargets) {
        const n = Number(counts[b.id.slice(8)] || 0)
        if (n > 1) { b.chaptersCount = n; b.chaptersKnown = true }
      }
    }
  }
  if (biliSearchCache.size >= BILI_SEARCH_CACHE_MAX) {
    const oldest = biliSearchCache.keys().next().value
    if (oldest !== undefined) biliSearchCache.delete(oldest)
  }
  biliSearchCache.set(cacheKey, { at: Date.now(), list })
  return { list, total: list.length, allPage: 1 }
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
  const totalSec = chapters.reduce((s, c) => s + biliDurationSec(c.duration), 0)
  const total = Number(data.total) || chapters.length
  const book: Audiobook = {
    id: bookId,
    title: cleanText(data.name || ''),
    author: cleanText(data.singer || ''),
    cover: String(data.picUrl || chapters[0]?.songInfo?.img || ''),
    chaptersCount: total,
    chaptersKnown: total > 0,
    totalDurationSec: totalSec || undefined,
    durationText: formatBiliTotalDuration(totalSec),
    source: 'bili',
  }
  return { book, chapters, total, allPage: 1 }
}

interface BiliCategorySpec extends BiliSearchStrategy {
  key: string
  name: string
  group: string
}

/** B站题材分类：5 大组（表格实际列出的 27 个题材），与酷我/QQ 一致走分组矩阵展示。
 *  节点 id 用稳定的 `bili:cat:<key>`，不再把搜索词绑死在 id 上；宽词 + duration/tids + 专属判据，避免绑死单一名家/IP。 */
export const BILI_CATEGORY_SPECS: BiliCategorySpec[] = [
  // 热门题材（7）
  { key: 'radio-drama', name: '广播剧全集', group: '热门题材', keyword: '广播剧 全集', tids: 195 },
  { key: 'suspense', name: '悬疑推理', group: '热门题材', keyword: '悬疑 有声小说', extraHints: ['悬疑', '推理', '刑侦', '探案'] },
  { key: 'xuanhuan', name: '玄幻仙侠', group: '热门题材', keyword: '玄幻 仙侠 听书' },
  { key: 'wuxia', name: '武侠仙侠', group: '热门题材', keyword: '武侠 仙侠 有声小说' },
  { key: 'scifi', name: '科幻末世', group: '热门题材', keyword: '科幻 末世 有声小说', extraHints: ['科幻', '末世'] },
  { key: 'light-novel', name: '轻小说', group: '热门题材', keyword: '轻小说 有声', tids: 267 },
  { key: 'history-time', name: '历史穿越', group: '热门题材', keyword: '历史 穿越 有声小说' },
  // 相声曲艺（6）
  { key: 'xiangsheng-all', name: '相声全集', group: '相声曲艺', keyword: '相声 全集', duration: 4 },
  { key: 'deyunshe', name: '德云社', group: '相声曲艺', keyword: '德云社 相声' },
  { key: 'xiaopin', name: '小品', group: '相声曲艺', keyword: '小品 合集', duration: 4, kind: 'sketch' },
  { key: 'pingshu-all', name: '评书总汇', group: '相声曲艺', keyword: '评书 全集' },
  { key: 'yuan-kuocheng', name: '袁阔成', group: '相声曲艺', keyword: '评书 袁阔成', extraHints: ['袁阔成'] },
  { key: 'tian-lianyuan', name: '田连元', group: '相声曲艺', keyword: '评书 田连元', extraHints: ['田连元'] },
  // 戏曲文艺（4）：duration=2/3 + 戏曲品类判据
  { key: 'jingju', name: '京剧', group: '戏曲文艺', keyword: '京剧 全本', duration: 3, kind: 'opera' },
  { key: 'huangmeixi', name: '黄梅戏', group: '戏曲文艺', keyword: '黄梅戏 全集', duration: 2, kind: 'opera' },
  { key: 'yueju', name: '越剧', group: '戏曲文艺', keyword: '越剧 全本', duration: 3, kind: 'opera' },
  { key: 'opera-mix', name: '戏曲综合', group: '戏曲文艺', keyword: '戏曲 名段 合集', duration: 3, kind: 'opera' },
  // 故事·民俗·助眠（4）
  { key: 'folk-story', name: '民间故事', group: '故事·民俗·助眠', keyword: '民间故事 全集', kind: 'story', extraHints: ['民间故事', '民俗', '奇闻'] },
  { key: 'ghost-story', name: '鬼故事怪谈', group: '故事·民俗·助眠', keyword: '鬼故事 怪谈', duration: 2, kind: 'story', extraHints: ['鬼故事', '怪谈', '灵异', '恐怖故事', '诡异', '恐怖故事', '细思极恐'] },
  { key: 'romance-drama', name: '纯爱言情广播剧', group: '故事·民俗·助眠', keyword: '言情 广播剧', tids: 195 },
  { key: 'multi-voice', name: '多人有声剧', group: '故事·民俗·助眠', keyword: '多人有声剧', tids: 195 },
  // 儿童·国学·名著（6）
  { key: 'sleep-story', name: '儿童睡前故事', group: '儿童·国学·名著', keyword: '儿童睡前故事' },
  { key: 'fairy-tale', name: '童话故事', group: '儿童·国学·名著', keyword: '童话故事 睡前', kind: 'story' },
  { key: 'guoxue-child', name: '国学启蒙', group: '儿童·国学·名著', keyword: '三字经 诵读', kind: 'classic', extraHints: ['三字经', '千字文', '弟子规', '百家姓', '国学启蒙', '笠翁对韵', '声律启蒙'] },
  { key: 'guoxue-classic', name: '国学经典诵读', group: '儿童·国学·名著', keyword: '国学经典 诵读', kind: 'classic', extraHints: ['国学', '论语', '道德经', '诗经', '孟子', '庄子', '周易', '经典诵读'] },
  { key: 'classic-audio', name: '名著有声', group: '儿童·国学·名著', keyword: '名著 有声小说', tids: 228, kind: 'classic', extraHints: ['名著', '四大名著', '红楼梦', '水浒传', '三国演义', '西游记'] },
  { key: 'world-classic', name: '世界名著朗读', group: '儿童·国学·名著', keyword: '世界名著 朗读', kind: 'classic', extraHints: ['名著', '世界文学', '经典文学'] },
]

/** 拍平成目录节点（带 group 字段，前端 catalogNodesOf 走与 QQ 相同的分组逻辑） */
export const BILI_CATEGORY_NODES: CatalogNode[] = BILI_CATEGORY_SPECS.map((s) => ({
  id: `bili:cat:${s.key}`,
  name: s.name,
  group: s.group,
  nativeId: s.key,
}))

const BILI_SPEC_BY_KEY = new Map(BILI_CATEGORY_SPECS.map((s) => [s.key, s]))

function findBiliSpecByNodeId(nodeId: string): BiliCategorySpec | undefined {
  const raw = String(nodeId || '').trim()
  if (raw.startsWith('bili:cat:')) return BILI_SPEC_BY_KEY.get(raw.slice('bili:cat:'.length))
  const legacyKw = raw.startsWith('bili:') ? raw.slice(5) : ''
  if (legacyKw) return BILI_CATEGORY_SPECS.find((s) => s.keyword === legacyKw || s.name === legacyKw)
  return undefined
}

export async function biliCatalog(): Promise<CatalogNode[]> {
  return BILI_CATEGORY_NODES
}

export async function biliShelf(nodeId: string): Promise<CatalogShelf[]> {
  const spec = findBiliSpecByNodeId(nodeId)
  if (spec) {
    const r = await searchBili(spec.keyword, 1, spec)
    return r.list.length ? [{ title: spec.name, books: r.list.slice(0, 40) }] : []
  }
  // 兼容本地缓存里旧版 `bili:<搜索词>` 节点 id
  const kw = nodeId.startsWith('bili:') ? nodeId.slice(5).trim() : ''
  if (!kw) return []
  const r = await searchBili(kw, 1)
  return r.list.length ? [{ title: '分类书单', books: r.list.slice(0, 40) }] : []
}

async function detailWy(bookId: string, page: number, cookie = ''): Promise<AudiobookDetail> {
  const data = await wySdk.djRadio.getPrograms(bookId, page, 100, cookie)
  const chapters: AudiobookChapter[] = (data.list || []).map((it: any, i: number) => {
    const needPay = !!it.needPay
    return {
      id: String(it.id ?? i),
      title: cleanText(it.name ?? `第${i + 1}集`),
      duration: normalizeDuration(it.interval || it.duration),
      source: 'wy' as const,
      songInfo: it.songInfo || it,
      needPay,
      permission: needPay ? 'vip' : 'free',
      payLabel: '网易云黑胶 VIP',
    }
  })
  const book: Audiobook = {
    id: bookId,
    title: cleanText(data.name || ''),
    author: cleanText(data.singer || ''),
    cover: String(data.picUrl || ''),
    chaptersCount: Number(data.total) || chapters.length,
    source: 'wy',
    description: data.radio?.desc ? cleanText(data.radio.desc, 500) : undefined,
  }
  // getPrograms 的 radio 在匿名/无 cookie 时可能为空，书名/作者/封面全丢；
  // 按 bookId 反查「搜索缓存 / 分类书单缓存」或 searchRadio 回填（短缓存 + inflight 去重）
  if (!book.title || !book.author || !book.cover) {
    const meta = await wyBookMeta(bookId, book)
    if (meta) {
      book.title = book.title || meta.title
      book.author = book.author || meta.author
      book.cover = book.cover || meta.cover
      book.description = book.description || meta.description
    }
  }
  return { book, chapters, total: Number(data.total) || chapters.length, allPage: Number(data.allPage) || 1 }
}

// ---------------- wy 网易云电台 ----------------
/** wy 书目元数据回填：搜索缓存 → 分类书单缓存 → searchRadio（短缓存 + inflight 去重） */
type WyMeta = { at: number; book: Audiobook }
const WY_META_TTL = 10 * 60 * 1000
const wyMetaCache = new Map<string, WyMeta>()
const wySearchMeta = new Map<string, WyMeta>()
const wyMetaInflight = new Map<string, Promise<Audiobook | null>>()

async function wyBookMeta(bookId: string, fallback: Audiobook): Promise<Audiobook | null> {
  const id = String(bookId || '')
  const cached = wyMetaCache.get(id) || wySearchMeta.get(id)
  if (cached && Date.now() - cached.at < WY_META_TTL) return cached.book
  const running = wyMetaInflight.get(id)
  if (running) return running
  const task = (async () => {
    // 分类书单（wyShelf）缓存里也带书名/作者/封面，反查复用，不额外打上游
    for (const [, entry] of catalog.shelfCacheEntries()) {
      for (const s of entry.shelves) {
        for (const b of s.books || []) {
          if (b.source === 'wy' && String(b.id) === id && (b.title || b.cover)) return b
        }
      }
    }
    // G4-1：搜索缓存只读回填（只认非空字段，绝不把空值固化进缓存）
    for (const [, entry] of wySearchMeta) {
      const b = entry.book
      if (b.source === 'wy' && String(b.id) === id && (b.title || b.cover || b.author)) return b
    }
    // 按书名反查 searchRadio；书名为空时直接用 bookId 搜（cloudsearch type=1009 接受纯数字 rid）
    const keyword = fallback.title || id
    if (!keyword) return null
    try {
      const r = await wySdk.djRadio.searchRadio(keyword, 1, 20)
      const list = r.list || []
      const hit = list.find((it: any) => String(it.id ?? '') === id) ||
        (fallback.title ? list.find((it: any) => String(it.name || '') === fallback.title) : null)
      if (!hit) return null
      const book = normalizeAudiobook(hit, 'wy')
      wySearchMeta.set(id, { at: Date.now(), book })
      wyMetaCache.set(id, { at: Date.now(), book })
      if (wyMetaCache.size > 300) {
        for (const k of wyMetaCache.keys()) { if (wyMetaCache.size <= 200) break; wyMetaCache.delete(k) }
      }
      return book
    } catch { return null }
  })().finally(() => { wyMetaInflight.delete(id) })
  wyMetaInflight.set(id, task)
  return task
}

async function searchWy(keyword: string, page: number): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  const data = await wySdk.djRadio.searchRadio(keyword, page, 20)
  for (const it of data.list || []) {
    const b = normalizeAudiobook(it, 'wy')
    // G4-1 互审：只缓存非空元数据，避免空标题/空封面固化进搜索缓存
    if (b.title || b.cover || b.author) wySearchMeta.set(b.id, { at: Date.now(), book: b })
  }
  if (wySearchMeta.size > 500) {
    for (const k of wySearchMeta.keys()) {
      if (wySearchMeta.size <= 300) break
      wySearchMeta.delete(k)
    }
  }
  return {
    list: (data.list || []).map((it: any) => normalizeAudiobook(it, 'wy')),
    total: Number(data.total) || 0,
    allPage: Number(data.allPage) || 1,
  }
}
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
    description: bookInfo?.description ? cleanText(bookInfo.description, 500) : undefined,
  }
  return { book, chapters, total: chaptersData.total || chapters.length, allPage: chaptersData.allPage }
}

// ---------------- gateway（zues-ting 自建插件化网关）----------------
// 网关是多插件的（lrts 懒人 / qtfm 蜻蜓FM / fanqie 番茄听书…），对 lxserver 暴露成
// `gateway:<pluginId>` 动态子源（每次 /sources 发现）；裸 `gateway` 保留=历史默认 lrts，兼容旧书架记录。
const GATEWAY_LEGACY_SOURCE = 'lrts'
const GATEWAY_PREFIX = 'gateway:'
type GwBookRecord = { book: Audiobook; plugin: string }
// 网关 /chapters 只回章节不回书名/封面：搜索时把书目元数据记下来，详情页回填用
const gwBookCache = new Map<string, GwBookRecord>()
// 网关插件 id → 展示名（/sources 结果，供 sourceLabel 与前端下拉）
const gwPluginNames = new Map<string, string>()
// 网关 /search 元数据落盘（24h，复用 detailDiskCache.ts）：分类/榜单直达详情时 gwBookCache 为空，
// 从磁盘反查书名/作者/封面；与章节详情缓存分开 key，避免覆盖既有正常返回。
const GW_BOOK_DISK_PREFIX = 'gw-book'
const gwBookDiskLoaded = new Set<string>()

function gwDiskBookId(bookId: string): string {
  // 与 detailGatewayCached 的磁盘键统一按 bookId（已带 lrts: 等插件前缀）
  return bookId.includes(':') ? bookId : `lrts:${bookId}`
}

function gwCachedBook(bookId: string, fullId: string): GwBookRecord | undefined {
  const mem = gwBookCache.get(fullId) || gwBookCache.get(bookId)
  if (mem?.book.title) return mem
  const diskKey = gwDiskBookId(bookId)
  if (!gwBookDiskLoaded.has(diskKey)) {
    const disk = readDetailDiskCache<Audiobook>(GW_BOOK_DISK_PREFIX, diskKey)
    if (disk && disk.title) {
      gwBookCache.set(diskKey, { book: disk, plugin: diskKey.slice(0, diskKey.indexOf(':')) })
    }
    gwBookDiskLoaded.add(diskKey)
  }
  return gwBookCache.get(diskKey) || mem
}

function saveGwBookMeta(book: Audiobook, plugin: string): void {
  if (!book.title) return
  gwBookCache.delete(book.id)
  gwBookCache.set(book.id, { book, plugin })
  gwBookDiskLoaded.add(book.id)
  // 只把完整元数据落盘，不覆盖章节详情缓存（'gw' 前缀）
  writeDetailDiskCache(GW_BOOK_DISK_PREFIX, book.id, book)
}

function isGatewaySource(source: string): boolean {
  return source === 'gateway' || source.startsWith(GATEWAY_PREFIX)
}

/** gateway:fanqie → 网关插件 id；裸 gateway / 无前缀 → 默认 lrts */
function gwPluginOf(source: string): string {
  if (source.startsWith(GATEWAY_PREFIX)) return source.slice(GATEWAY_PREFIX.length)
  return GATEWAY_LEGACY_SOURCE
}

/** 允许的 gateway 子源：每次都问网关拿最新插件列表（gatewaySources 自身 5 分钟缓存），异常时退化为默认 */
async function resolveGatewaySource(source: string): Promise<{ plugin: string; name: string }> {
  const plugin = gwPluginOf(source)
  if (source !== 'gateway' && !plugin) throw new Error(`非法网关音源: ${source}`)
  let list: gateway.GatewaySource[] = []
  try { list = await gateway.gatewaySources() } catch { list = [] }
  for (const s of list) gwPluginNames.set(s.id, s.name)
  // 列表拿不到（网关临时抖动）时不拦截，让后续调用自己报错更具体
  if (list.length && !list.some((s) => s.id === plugin)) throw new Error(`网关没有插件音源: ${plugin}`)
  return { plugin, name: gwPluginNames.get(plugin) || plugin }
}

async function searchGateway(source: string, keyword: string, page: number): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  if (!gateway.gatewayConfig().enabled) return { list: [], total: 0, allPage: 1 }
  const { plugin, name } = await resolveGatewaySource(source)
  const data = await gateway.gatewaySearch(plugin, keyword, page)
  // 来源标签直接用插件展示名（番茄听书/荔枝FM…），不带网关代号 zues-ting（用户视角无意义）
  const label = name || plugin
  // B6：legado 搜索常无封面、chaptersCount=0；若 bookId 指向喜马拉雅专辑，
  // 仅从同批 ximalaya 结果借 cover/chaptersCount（零额外上游、不臆测、不改权限与取链）
  const xmMatches = new Map<string, any>()
  if (plugin === 'legado') {
    for (const b of (data.books || [])) {
      const m = /\/track\/(\d+)\//.exec(String(b.id || ''))
      if (m) xmMatches.set(m[1], b)
    }
  }
  const list: Audiobook[] = (data.books || []).map((b: any) => {
    let cover = gateway.normalizeCoverUrl(b.cover)
    let chaptersCount = b.chaptersCount
    if (plugin === 'legado' && (!cover || !Number(chaptersCount))) {
      const m = /\/track\/(\d+)\//.exec(String(b.id || ''))
      const xm = m && xmMatches.get(m[1])
      if (xm) {
        if (!cover) cover = gateway.normalizeCoverUrl(xm.cover)
        if (!Number(chaptersCount)) chaptersCount = xm.chaptersCount
      }
    }
    return {
      ...normalizeAudiobook({
        id: b.id, title: b.title, author: b.author || b.narrator, cover,
        chaptersCount, description: b.description,
      }, 'gateway'),
      sourceLabel: label,
    }
  })
  for (const b of list) saveGwBookMeta(b, plugin)
  if (gwBookCache.size > 500) {
    for (const k of gwBookCache.keys()) { if (gwBookCache.size <= 300) break; gwBookCache.delete(k) }
  }
  return { list, total: Number(data.total || list.length), allPage: 1 }
}

async function detailGateway(source: string, bookId: string, page: number): Promise<AudiobookDetail> {
  // bookId 形如 lrts:24186919 / fanqie:7644…；网关章节接口要完整 book_id
  const { plugin, name } = await resolveGatewaySource(source)
  const hasPluginPrefix = bookId.includes(':')
  const fullId = hasPluginPrefix ? bookId : `${plugin}:${bookId}`
  const effectivePlugin = hasPluginPrefix ? bookId.slice(0, bookId.indexOf(':')) : plugin
  const pluginName = gwPluginNames.get(effectivePlugin) || ''
  const cached = gwCachedBook(bookId, fullId)
  // 网关需逐页向上游拉目录：番茄实测 0.9s（缓存）~数十秒（冷拉），给足 180s
  const data = await gateway.gatewayChapters(fullId, effectivePlugin === 'fanqie' ? 180000 : 120000)
  const chapters: AudiobookChapter[] = (data.chapters || []).map((c: any) => {
    // 网关契约统一归一（gatewayContract.normalizeGwPermission）：
    // 包含 free===false / isPaid / price / accessPermission / URL 的 audiopay+buy_key / _preview_ / 标题「试听|片段」
    const norm = normalizeGwPermission(c)
    const paidFlag = norm.needPay
    const rawDur = Number(c.duration || c.durationSec || c.interval || c.audioDuration || c.times)
    const durationSec = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0
    const sampleSec = norm.sampleDuration ||
      // 网关部分插件不给试听时长但声明<=180s 且标了 preview/试听信号；
      // 与 audiobookPreviewProbe 无声明时长时的固定上限保持一致
      (durationSec > 0 && durationSec <= PREVIEW_NO_DECLARED_MAX_SEC &&
        (c.isPreview === true || c.preview === true || c._gwPreviewSignal === true) ? durationSec : 0)
    const previewFlag = norm.permission === 'preview' || sampleSec > 0
    const permission = paidFlag ? 'vip' : previewFlag ? 'preview' : 'free'
    return {
      id: String(c.id),
      title: cleanText(c.title),
      duration: normalizeDuration(durationSec || c.duration),
      source: 'gateway' as const,
      needPay: paidFlag,
      permission,
      payLabel: paidFlag ? '该平台会员 / 需付费' : undefined,
      sampleDuration: sampleSec || undefined,
      songInfo: {
        id: String(c.id),
        name: cleanText(c.title),
        source: 'gateway',
        // 网关章节 id 已含 source 前缀与复合引用，取链时原样透传给 /audio
        _gwChapterId: String(c.id),
        _gwDuration: durationSec || undefined,
        _gwPluginName: pluginName || name || '',
        ...(paidFlag ? { _abNeedPay: true } : {}),
        ...(previewFlag ? { _abIsPreview: true } : {}),
        ...(sampleSec > 0 ? { _abSampleDuration: sampleSec } : {}),
        ...(durationSec > 0 ? { _abDeclaredDuration: durationSec } : {}),
      },
    }
  })
  const book: Audiobook = {
    id: fullId,
    title: cached?.book.title || '',
    author: cached?.book.author || '',
    cover: gateway.normalizeCoverUrl(cached?.book.cover || ''),
    chaptersCount: Number(data.total || chapters.length),
    source: 'gateway',
    sourceLabel: pluginName || name || '网关',
    description: cached?.book.description,
    // C7：网关纯诊断字段（用于 _abProgress.plugin），不影响进度键
    plugin: effectivePlugin,
  }
  return { book, chapters, total: Number(data.total || chapters.length), allPage: 1 }
}

// ---------------- 推荐 ----------------
// 每个源用少量高热词各取前几本，拼成「进页即有」的推荐位；带内存缓存避免频繁打上游。
const RECOMMEND_KEYWORDS: Record<string, string[]> = {
  kw: ['有声小说', '评书', '盗墓笔记', '三体'],
  bili: ['有声小说', '广播剧 全集', '评书 全集'],
  wy: ['有声书', '评书', '小说'],
  mg: ['小说', '盗墓笔记', '三体'],
  // QQ 有声书搜索直达卡片命中率低，仅用高热词，避免推荐页空结果
  qq: ['老梁讲中国通史'],
  tingreader: ['有声', '小说', '评书'],
  gateway: ['评书', '有声小说', '单田芳'],
}
const recommendCache = new Map<string, { at: number; list: Audiobook[] }>()
// 同源推荐并发合并：启动预热（scheduleAudiobookWarmOnStartup）和用户首次进页可能同时到，
// 各算一轮就会把同一批关键词打两遍
const recommendInflight = new Map<string, Promise<Audiobook[]>>()
const seriesInflight = new Map<string, Promise<any>>()
function setAudiobookCache<T>(map: Map<string, { at: number; [k: string]: any }>, key: string, value: { at: number; [k: string]: any }, limit = 300) {
  if (map.size >= limit) {
    const cutoff = Date.now() - 30 * 60 * 1000
    for (const [k, v] of map) if (v.at <= cutoff) map.delete(k)
    if (map.size >= limit) map.delete(map.keys().next().value!)
  }
  map.set(key, value)
}

// ---------------- 分类推荐（关键词实现）----------------
// 全仓没有任何源透传分类字段（含网关），「分类」= 用分类词去各源搜索；不是 App 的栏目接口。
// 每个源一个分类词，B站/网关严格只 1 词（B站 1.8s 串行 + 风控，网关 400ms 串行、番茄并发≥2 回空）。
export const AUDIOBOOK_CATEGORIES = ['有声小说', '评书', '儿童', '相声'] as const
export type AudiobookCategory = typeof AUDIOBOOK_CATEGORIES[number]

/** 分类 → 各源搜索词；缺省回退到分类名本身。可按源调词，避免某些源用栏目词搜不到
 *  B 方案：Ting Reader 是个人 NAS 书库不参与公共分类条，故不配置 tingreader 词 */
const CATEGORY_SEARCH_WORDS: Record<string, Partial<Record<string, string>>> = {
  有声小说: { kw: '有声小说', bili: '有声小说', wy: '有声小说', mg: '小说', qq: '小说', gateway: '有声小说' },
  // 评书/相声用宽词（不带名家/IP），不再「评书 单田芳」「相声 德云社」一搜全是同一个人
  评书: { kw: '评书', bili: '评书 全集', wy: '评书', mg: '评书', qq: '评书', gateway: '评书' },
  儿童: { kw: '儿童', bili: '儿童睡前故事', wy: '儿童', mg: '儿童', qq: '儿童', gateway: '儿童' },
  相声: { kw: '相声', bili: '相声 全集', wy: '相声', mg: '相声', qq: '相声', gateway: '相声' },
  // B站顶部推荐 tab（10 个分类标签，仅 bili 使用，不污染公共 4 分类与其他源）
  广播剧: { bili: '广播剧 全集' },
  悬疑: { bili: '悬疑 有声小说' },
  玄幻仙侠: { bili: '玄幻 仙侠 听书' },
  科幻: { bili: '科幻 末世 有声小说' },
  名著悦读: { bili: '世界名著 朗读' },
  儿童故事: { bili: '儿童睡前故事' },
  民间故事: { bili: '民间故事 全集' },
  鬼故事: { bili: '鬼故事 怪谈' },
}
/** B站顶部推荐 tab 对应的后端分类（「热门」由前端 '' 承担，不重复设「热门推荐」） */
export const BILI_CATEGORIES = ['广播剧', '评书', '相声', '悬疑', '玄幻仙侠', '科幻', '名著悦读', '儿童故事', '民间故事', '鬼故事'] as const
export type AudiobookCategoryAny = AudiobookCategory | typeof BILI_CATEGORIES[number]

/** B站分类推荐可透传的分区/时长策略（轻量 tids/duration 复用 searchBili） */
const BILI_CATEGORY_STRATEGY: Record<string, Partial<BiliSearchStrategy>> = {
  广播剧: { keyword: '广播剧 全集', tids: 195 },
  评书: { keyword: '评书 全集' },
  相声: { keyword: '相声 全集', duration: 4 },
  悬疑: { keyword: '悬疑 有声小说', extraHints: ['悬疑', '推理', '刑侦', '探案'] },
  玄幻仙侠: { keyword: '玄幻 仙侠 听书' },
  科幻: { keyword: '科幻 末世 有声小说', extraHints: ['科幻', '末世'] },
  名著悦读: { keyword: '世界名著 朗读' },
  儿童故事: { keyword: '儿童睡前故事' },
  民间故事: { keyword: '民间故事 全集', kind: 'story', extraHints: ['民间故事', '民俗', '奇闻'] },
  鬼故事: { keyword: '鬼故事 怪谈', duration: 2, kind: 'story', extraHints: ['鬼故事', '怪谈', '灵异', '恐怖故事', '诡异', '细思极恐'] },
}

/** 分类是否合法（公共 4 分类 + B站专属 10 组） */
export function isAudiobookCategory(c: string): c is AudiobookCategory {
  return (AUDIOBOOK_CATEGORIES as readonly string[]).includes(c) || (BILI_CATEGORIES as readonly string[]).includes(c)
}

/** 分类 → 列表接口数据：供前端下拉选分类后展示。结构同 getRecommendAll 的 Record<source, Audiobook[]> */
export async function getCategoryRecommend(
  category: AudiobookCategoryAny,
  req?: any,
  onlySource?: string,
): Promise<Record<string, Audiobook[]>> {
  if (!isAudiobookCategory(category)) return {}
  const forcedSource = String(onlySource || '').trim()
  // 批次0：B站专属类（排除与公共 4 分类交集的「评书/相声」）只扫 bili，
  // 或调用方显式指定 onlySource（如 B站单源页面点「评书/相声」）时也只扫指定源，避免白打上游与冷延迟。
  const biliOnly = forcedSource === 'bili' || ((BILI_CATEGORIES as readonly string[]).includes(category) &&
    !(AUDIOBOOK_CATEGORIES as readonly string[]).includes(category) && !forcedSource)
  let gwList: string[] = []
  if (!biliOnly && !forcedSource) {
    try {
      const plugins = await gateway.gatewaySources()
      gwList = plugins.length ? plugins.map((p) => `${GATEWAY_PREFIX}${p.id}`) : ['gateway']
    } catch { gwList = ['gateway'] }
  }
  const baseSources = forcedSource
    ? [forcedSource]
    : (biliOnly
      ? ['bili']
      : (AUDIOBOOK_SOURCES.filter((s) => s !== 'gateway' && s !== 'tingreader') as string[]))
  const gwSources = (forcedSource || biliOnly) ? [] : gwList
  const fetchOne = async (s: string): Promise<[string, Audiobook[]]> => {
    const key = `${s}|cat:${category}`
    const cached = recommendCache.get(key)
    if (cached && Date.now() - cached.at < RECOMMEND_TTL) { audiobookStats.recordCache(true); return [s, cached.list] }
    const running = recommendInflight.get(key)
    if (running) return [s, (await running) as Audiobook[]]
    audiobookStats.recordCache(false)
    const neg = abThrottle.checkNegative('cat', s, category)
    if (neg.blocked) return [s, []]
    await abThrottle.throttle(s.startsWith('gateway:') ? s : 'default')
    const wordOf = (src: string) => CATEGORY_SEARCH_WORDS[category]?.[src] || category
    const task = (async () => {
      let list: Audiobook[] = []
      try {
        if (isGatewaySource(s)) {
          const r = await searchGateway(s, wordOf(s), 1)
          const { name } = await resolveGatewaySource(s).catch(() => ({ name: '' }))
          list = r.list.slice(0, 12).map((b) => ({ ...b, sourceLabel: b.sourceLabel || name }))
        } else if (s === 'bili') {
          const spec = BILI_CATEGORY_STRATEGY[category]
          const r = spec
            ? await searchBili(spec.keyword || wordOf(s), 1, spec)
            : await searchAudiobooks(s, wordOf(s), 1)
          list = r.list.slice(0, 12).map((b) => ({ ...b, sourceLabel: b.sourceLabel || 'B站' }))
        } else {
          const r = await searchAudiobooks(s, wordOf(s), 1)
          const label = ({ kw: '酷我', bili: 'B站', wy: '网易云', mg: '咪咕', qq: 'QQ音乐' } as Record<string, string>)[s] || ''
          list = r.list.slice(0, 12).map((b) => ({ ...b, sourceLabel: b.sourceLabel || label }))
        }
      } catch { list = [] }
      // 只缓成功：全空时可能是上游抖动，不锁 30 分钟；短负缓存 45s 防同轮重试风暴
      if (list.length) {
        abThrottle.clearFailure('cat', s, category)
        recommendCache.set(key, { at: Date.now(), list })
      } else {
        abThrottle.recordFailure('cat', s, category, '分类推荐为空')
      }
      return list
    })().finally(() => { recommendInflight.delete(key) })
    recommendInflight.set(key, task)
    return [s, await task]
  }

  const baseEntries = await Promise.all(baseSources.map(fetchOne))
  const gwEntries: [string, Audiobook[]][] = []
  // 网关子源同刻 ≥2 并发会触发番茄等上游整批回空，所以 cache-miss 仍串行 + 间隔；
  // 全热命中缓存时不再空等 400ms × 7（实测原实现全热仍有 2.8s 固定地板）。
  const gwCacheHit = new Set(gwSources.filter((s) => {
    const hit = recommendCache.get(`${s}|cat:${category}`)
    return hit && Date.now() - hit.at < RECOMMEND_TTL
  }))
  let lastMiss = false
  for (let i = 0; i < gwSources.length; i++) {
    const s = gwSources[i]
    const isHit = gwCacheHit.has(s)
    if (i > 0 && lastMiss && !isHit) await new Promise((r) => setTimeout(r, GATEWAY_RECOMMEND_GAP_MS))
    gwEntries.push(await fetchOne(s))
    lastMiss = !isHit
  }
  const out: Record<string, Audiobook[]> = {}
  for (const [k, v] of [...baseEntries, ...gwEntries]) out[k] = v
  return out
}
// 网关子源推荐关键词之间的间隔：每个词 = 一次网关 /search = 一次上游插件请求，
// 而番茄这类上游同刻 ≥2 并发就整批回空响应（2026-12-16 实测）→ 必须串行 + 留间隔
const GATEWAY_RECOMMEND_GAP_MS = 400
// 推荐是「进页即有」的展示位，内容本身几分钟内不会变；TTL 太短会让「每次进有声书都重新打一轮上游」。
// B站新实现复用 searchSongs 的 WBI + 1.8s 串行队列 + 10 分钟关键词缓存，不再探 20 次 wbi/view。
const RECOMMEND_TTL = 30 * 60 * 1000

export async function getRecommendBooks(source: string, req?: any): Promise<Audiobook[]> {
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
    if (list.length) setAudiobookCache(recommendCache, realCacheKey, { at: Date.now(), list })
    return list
  }
  const cached = recommendCache.get(source)
  if (cached && Date.now() - cached.at < RECOMMEND_TTL) { audiobookStats.recordCache(true); return cached.list }
  audiobookStats.recordCache(false)
  // 网关子源（gateway:fanqie 等）：用插件自己的展示名做标签
  if (isGatewaySource(source)) {
    const running = recommendInflight.get(source)
    if (running) return running
    const task = (async () => {
      const { plugin, name } = await resolveGatewaySource(source)
      const gk = `gateway:${plugin}`
      const keywords = RECOMMEND_KEYWORDS[gk] || ['评书', '有声小说', '单田芳']
      // 串行 + 间隔：一次并发 3 个关键词 = 同时 3 条网关 /search，上游插件要串行排队，
      // 番茄还会整批回空（同刻 ≥2 并发）；串行后单次进页/预热只占一条链，失败也各自独立
      const results: { list: Audiobook[] }[] = []
      for (let i = 0; i < keywords.length; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, GATEWAY_RECOMMEND_GAP_MS))
        try {
          results.push(await searchGateway(source, keywords[i], 1))
        } catch {
          results.push({ list: [] as Audiobook[] })
        }
      }
      const seen = new Set<string>()
      const list: Audiobook[] = []
      for (const r of results) {
        for (const b of r.list.slice(0, 6)) {
          if (seen.has(b.id)) continue
          seen.add(b.id)
          list.push({ ...b, sourceLabel: b.sourceLabel || name })
        }
      }
      // 一条都没拿到（全部失败/上游限流回空）时不写缓存：否则一次抖动会把推荐位空着锁 30 分钟，
      // 与详情缓存「只缓成功」的口径一致；拿到部分结果仍照常缓存（30 分钟内不再打上游）
      if (list.length > 0) recommendCache.set(source, { at: Date.now(), list })
      return list
    })().finally(() => { recommendInflight.delete(source) })
    recommendInflight.set(source, task)
    return task
  }
  const keywords = RECOMMEND_KEYWORDS[source] || []
  const perKeyword = 6
  const results = await Promise.all(keywords.map((kw) => searchAudiobooks(source as AudiobookSource, kw, 1).catch(() => ({ list: [] as Audiobook[], total: 0, allPage: 1 }))))
  const seen = new Set<string>()
  const list: Audiobook[] = []
  const srcLabel: Record<string, string> = { kw: '酷我', bili: 'B站', wy: '网易云', mg: '咪咕', qq: 'QQ音乐', gateway: '网关' }
  for (const r of results) {
    for (const b of r.list.slice(0, perKeyword)) {
      if (seen.has(b.id)) continue
      seen.add(b.id)
      list.push({ ...b, sourceLabel: b.sourceLabel || srcLabel[source] || '' })
    }
  }
  if (list.length) setAudiobookCache(recommendCache, source, { at: Date.now(), list })
  return list
}

/** 全平台热门推荐，一次拿齐（各源独立缓存） */
export async function getRecommendAll(req?: any): Promise<Record<string, Audiobook[]>> {
  // 网关源按 /sources 展开成 gateway:<plugin>（拿不到就退回裸 gateway）
  let gwList: string[] = AUDIOBOOK_SOURCES.filter((s) => s !== 'gateway')
  try {
    const plugins = await gateway.gatewaySources()
    if (plugins.length) gwList = [...gwList, ...plugins.map((p) => `${GATEWAY_PREFIX}${p.id}`)]
    else gwList = [...gwList, 'gateway']
  } catch { gwList = [...gwList, 'gateway'] }
  const entries = await Promise.all(
    gwList.map(async (s) => [s, await getRecommendBooks(s, req).catch(() => [] as Audiobook[])] as [string, Audiobook[]])
  )
  const out: Record<string, Audiobook[]> = {}
  for (const [k, v] of entries) out[k] = v
  return out
}

/** 校验 source：基础源或 `gateway:<plugin>` 动态子源 */
export function isAudiobookSource(source: string): boolean {
  return (AUDIOBOOK_SOURCES as string[]).includes(source) || /^gateway:[A-Za-z0-9_.-]+$/.test(source)
}

/** 当前全部可选有声书源（基础源 + 网关 /sources 展开的 gateway:<plugin>）；供 /api/music/audiobook/sources 前端下拉 */
export async function getAudiobookSources(): Promise<string[]> {
  const base = AUDIOBOOK_SOURCES.filter((s) => s !== 'gateway')
  try {
    const plugins = await gateway.gatewaySources()
    if (plugins.length) return [...base, ...plugins.map((p) => `${GATEWAY_PREFIX}${p.id}`)]
  } catch { /* 网关不可达 → 退回裸 gateway */ }
  return [...base, 'gateway']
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
function normalizeTingBook(b: ting.TingBook, ctx: TingContext, nasName: string, withDescription = true): Audiobook {
  return {
    id: `${ctx.nasId}:${b.id}`,
    title: cleanText(b.title),
    author: cleanText(b.author || b.narrator),
    cover: b.cover,
    chaptersCount: b.chaptersCount,
    source: 'tingreader' as const,
    description: withDescription ? cleanText(b.description, 500) : undefined,
    sourceLabel: nasName || 'Ting Reader',
  }
}

const seriesCache = new Map<string, { at: number; data: any }>()
// 与推荐同一套理由：合集归属也是「很少变」的展示数据，放宽到 30 分钟免得每次进页重拉全库
const SERIES_TTL = 30 * 60 * 1000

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
  const running = seriesInflight.get(cacheKey)
  if (running) return running

  const task = (async (): Promise<{ groups: TingSeriesGroup[]; orphans: Audiobook[]; totalSeries: number; totalBooks: number }> => {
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
          // 书墙只展示标题/作者/集数/封面，前端不读 description；全库 774 本的简介约 100KB，
          // 全部丢掉能让 series 响应瘦一圈（配合 gzip 更小）。
          return normalizeTingBook(b as any, ctx, name, false)
        })
        groups.push({
          id: `${ctx.nasId}:${s.id}`,
          nasId: ctx.nasId,
          title: cleanText(s.title),
          sourceLabel: name,
          cover: s.cover,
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
        orphansRaw.push(normalizeTingBook(b, ctx, name, false))
      }
    } catch (e) {
      console.error('[ting series] 拉全量书失败', ctx.nasId, (e as any)?.message)
    }
  }

  // 孤儿书按 id 去重（跨合集重复引用只留一份）
  const seen = new Set<string>()
  const orphans = orphansRaw.filter((b) => (seen.has(b.id) ? false : (seen.add(b.id), true)))
  const data = { groups, orphans, totalSeries: groups.length, totalBooks }
  // 只缓成功/非空：全空多半是 Ting Reader 抖动，不锁 30 分钟
  if (groups.length || orphans.length) setAudiobookCache(seriesCache, cacheKey, { at: Date.now(), data })
  return data
  })().finally(() => { seriesInflight.delete(cacheKey) })
  seriesInflight.set(cacheKey, task)
  return task
}

// ---------------- gateway 章节缓存 ----------------
// 网关 /chapters 每次都要逐页向上游重翻整本目录（lrts pageSize=10、每页 sleep 220ms；
// lizhi pageSize=200、每页 ~1.5s 且串行排队），320 回实测 9s、4000 集实测 45s，而且
// **完全没有缓存**——同一本书每点开一次就重等一遍，慢到让人以为卡死。
// 目录本身几乎不变（新书上线最多多几章），这里做两层缓存：
//   - 内存 30 分钟（DETAIL_TTL，热路径），同一本书并发点开只打一次上游（inflight 去重）；
//   - 磁盘 24 小时（detailDiskCache.ts，重启不丢）：进程重启或内存过期后，
//     优先命中磁盘，避免再次等 9~50 秒；
//   - 只缓成功，失败照旧抛给前端（避免把一次限流当永久结论）。
const GATEWAY_DETAIL_TTL = 30 * 60 * 1000
// 缓存键用 bookId（本身已带 `lrts:6522` 这种插件前缀，与插件一一对应）；
// 同一本书从 `gateway`（历史默认=lrts）或 `gateway:lrts` 进来都命中同一份，不会重复向上游翻页。
const gatewayDetailCache = new Map<string, { at: number; data: AudiobookDetail }>()
const gatewayDetailInflight = new Map<string, Promise<AudiobookDetail>>()
const GATEWAY_DETAIL_CACHE_MAX = 40
// G2-09：非网关详情也加 30min 内存 TTL + inflight 去重（避免重复点击/预热打爆上游）
const detailCache = new Map<string, { at: number; data: AudiobookDetail }>()
const detailInflight = new Map<string, Promise<AudiobookDetail>>()
const DETAIL_CACHE_TTL = 30 * 60 * 1000
const DETAIL_CACHE_MAX = 120

/** 仅测试用：清空内存与磁盘缓存（重置 inflight 不影响进行中请求） */
export function __clearGatewayDetailCacheForTest(): void {
  gatewayDetailCache.clear()
  gatewayDetailInflight.clear()
}

/** 仅测试用：清空 wy 元数据回填缓存（重置 inflight 不影响进行中请求） */
export function __clearWyMetaCacheForTest(): void {
  wyMetaCache.clear()
  wySearchMeta.clear()
  wyMetaInflight.clear()
}

async function detailGatewayCached(source: string, bookId: string, page: number): Promise<AudiobookDetail> {
  const key = bookId
  const hit = gatewayDetailCache.get(key)
  if (hit && Date.now() - hit.at < GATEWAY_DETAIL_TTL) return hit.data
  // 内存未命中（过期/重启）：磁盘里还有就先用，省掉一次逐页翻上游
  const disk = readDetailDiskCache<AudiobookDetail>('gw', bookId)
  if (disk) {
    gatewayDetailCache.delete(key)
    gatewayDetailCache.set(key, { at: Date.now(), data: disk })
    while (gatewayDetailCache.size > GATEWAY_DETAIL_CACHE_MAX) {
      const oldest = gatewayDetailCache.keys().next().value
      if (oldest === undefined) break
      gatewayDetailCache.delete(oldest)
    }
    return disk
  }
  const running = gatewayDetailInflight.get(key)
  if (running) return running
  const task = detailGateway(source, bookId, page).then((data) => {
    // 空章节（上游限流/瞬断也会 200 但 0 集）不进缓存：否则一次抖动会把这本书锁死 30 分钟/24 小时
    const cacheable = Array.isArray(data.chapters) && data.chapters.length > 0
    if (cacheable) {
      gatewayDetailCache.delete(key)
      gatewayDetailCache.set(key, { at: Date.now(), data })
      writeDetailDiskCache('gw', bookId, data)
    }
    // 简单 LRU：超上限时按插入序淘汰最旧的（每本书目录几百 KB，不能无限存）
    while (gatewayDetailCache.size > GATEWAY_DETAIL_CACHE_MAX) {
      const oldest = gatewayDetailCache.keys().next().value
      if (oldest === undefined) break
      gatewayDetailCache.delete(oldest)
    }
    return data
  }).finally(() => { gatewayDetailInflight.delete(key) })
  gatewayDetailInflight.set(key, task)
  return task
}

// ---------------- 统一出口 ----------------
export async function searchAudiobooks(source: string, keyword: string, page = 1, ctx?: TingContext): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  if (isGatewaySource(source)) return searchGateway(source, keyword, page)
  switch (source) {
    case 'kw': return searchKw(keyword, page)
    case 'bili': return searchBili(keyword, page)
    case 'wy': return searchWy(keyword, page)
    case 'mg': return migu.searchMigu(keyword, page)
    case 'qq': return qq.searchQQ(keyword, page)
    case 'tingreader': return searchTing(keyword, page, ctx || getTingContext(''))
    case 'gateway': return searchGateway(source, keyword, page)
    default: throw new Error(`不支持的有声书来源: ${source}`)
  }
}

export async function getAudiobookDetail(source: string, bookId: string, page = 1, cookie = '', ctx?: TingContext): Promise<AudiobookDetail> {
  if (isGatewaySource(source)) {
    audiobookStats.recordCache(true)
    return detailGatewayCached(source, bookId, page)
  }
  // G2-09：只缓存第 1 页且不含账号 cookie 的公共详情；wy 带账号 Cookie 的结果不入共享缓存，避免跨用户串号
  const cacheable = page === 1 && !cookie && source !== 'wy' && source !== 'tingreader'
  const key = `${source}|${bookId}|${page}`
  if (cacheable) {
    const hit = detailCache.get(key)
    if (hit && Date.now() - hit.at < DETAIL_CACHE_TTL) {
      audiobookStats.recordCache(true)
      return hit.data
    }
    const running = detailInflight.get(key)
    if (running) return running
    audiobookStats.recordCache(false)
  }
  const task = (async () => {
    let data: AudiobookDetail
    switch (source) {
      case 'kw': data = await detailKw(bookId, page); break
      case 'bili': data = await detailBili(bookId, page); break
      case 'wy': data = await detailWy(bookId, page, cookie); break
      case 'mg': data = await migu.detailMigu(bookId, page); break
      case 'qq': data = await qq.detailQQ(bookId, page); break
      case 'tingreader': data = await detailTing(bookId, page, ctx || getTingContext('')); break
      case 'gateway': data = await detailGatewayCached(source, bookId, page); break
      default: throw new Error(`不支持的有声书来源: ${source}`)
    }
    if (cacheable && data.chapters.length) {
      if (detailCache.size >= DETAIL_CACHE_MAX) detailCache.delete(detailCache.keys().next().value!)
      detailCache.set(key, { at: Date.now(), data })
    }
    return data
  })().finally(() => { detailInflight.delete(key) })
  if (cacheable) detailInflight.set(key, task)
  return task
}
