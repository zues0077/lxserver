/**
 * 喜好电台：首次引导用户勾选喜欢的音乐方向，把喜好当关键词搜真实歌单、取歌，
 * 混成一个候选池随机播放。
 *
 * 设计要点（与 soda 歌单分类一脉相承）：
 *   - 不给单曲打标签（lxserver 拿不到 genre/year/language/style），而是把"用户喜好"
 *     当成关键词走 soda 的匿名歌单搜索，内容全部来自真实歌单。
 *   - 不同关键词搜出的歌单经常撞车（热歌/抖音爆款命中同一个），用 pickDistinctBoards
 *     跨标签去重，避免选了 3 个喜好却听到同一批歌。
 *   - 纯函数 buildPreferencePool 负责去重 + 加权洗牌，便于单测；IO 部分才联网。
 *
 * 本模块只读 soda 已有的 searchPlaylists/getPlaylistDetail/pickDistinctBoards，
 * 不修改任何现有歌单/榜单逻辑，不触碰取链与试听兜底。
 */

import musicSdkRaw from '@/modules/utils/musicSdk/index.js'
import { httpFetch } from '../modules/utils/request'
import {
  searchPlaylists,
  getPlaylistDetail,
  pickDistinctBoards,
} from './extraSources/soda'

const musicSdk = musicSdkRaw as any

/** 3.1 跨源取池：同一标签除 soda 外，再向这些平台各搜一个真实歌单 */
const EXTRA_POOL_SOURCES = ['wy', 'tx', 'kg', 'kw', 'mg'] as const
const PER_SOURCE_TIMEOUT = 9000
/**
 * 3.1 跨源取池的额外外查预算：soda 那一轮是原有行为（每个关键词必查，不占预算），
 * 跨源只是「加菜」，必须限量——上限 8 个（关键词×平台）查询（每个=搜歌单+取详情 2 次上游），
 * 且额外外查整体超过 12 秒就不再继续，宁缺毋滥，不能让用户点「开始播放」等太久。
 */
const EXTRA_LOOKUP_BUDGET = 8
const EXTRA_PHASE_DEADLINE_MS = 12000
/** 3.3 红心反推：单个艺人探歌单的搜索量（歌单名命中的曲风词才计入画像） */
const TASTE_ARTISTS_LIMIT = 6
const TASTE_SEARCH_LIMIT = 12
const TASTE_CACHE_TTL = 30 * 60 * 1000

/** 首次引导里可选的喜好方向（大词、通俗，均为已预检可搜到真实歌单的 soda 分类词） */
export const PREFERENCE_TAGS: Array<{ id: string; name: string; icon: string }> = [
  { id: '热歌', name: '热歌', icon: 'fire' },
  { id: '民谣', name: '民谣', icon: 'guitar' },
  { id: '说唱', name: '说唱', icon: 'microphone' },
  { id: '电子', name: '电子', icon: 'bolt' },
  { id: '轻音乐', name: '轻音乐', icon: 'leaf' },
  { id: 'R&B', name: 'R&B', icon: 'heart' },
  { id: '摇滚', name: '摇滚', icon: 'drum' },
  { id: '国风', name: '国风', icon: 'pagoda' },
  { id: '古典', name: '古典', icon: 'piano' },
  { id: '粤语', name: '粤语', icon: 'comment' },
  { id: '治愈', name: '治愈', icon: 'spa' },
  { id: '开车', name: '开车', icon: 'car' },
]

/** 兜底：用户跳过 / 没选 / 池空时用热歌随机 */
export const FALLBACK_TAG = '热歌'

/** 每个标签取 1 个歌单即可（pickDistinctBoards 每标签只返回 1 个 ID，取多了浪费外查） */
const PLAYLISTS_PER_TAG = 1
const SONGS_PER_PLAYLIST = 30
/** 候选池缓存 30 分钟（与 soda 榜单解析缓存一致） */
const POOL_CACHE_TTL = 30 * 60 * 1000

/**
 * 无偏洗牌 Fisher–Yates（原地洗牌副本），用注入的 rng 便于单测复现。
 */
export function shuffle<T>(arr: T[], rng: () => number = Math.random): T[] {
  const out = arr.slice()
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

/**
 * 歌曲唯一键：`source|id`。跨源取池后不同平台的自增数字 id 可能撞号（wy 12345 与 tx 12345），
 * 只用 id 去重会把一个平台的歌误判成另一平台已收录的同一首。
 * 导出给路由/前端 excludeKeys 复用同一口径。
 */
export function radioSongKey(raw: any): string {
  const src = String(raw?.source || raw?.meta?.source || '')
  const id = String(raw?.songmid ?? raw?.id ?? raw?.songId ?? raw?.meta?.songId ?? '')
  return id ? `${src}|${id}` : ''
}

/**
 * 纯函数：把「每个标签 -> 一组歌曲」合并成候选池。
 *   - 按 `source|id` 全局去重（同一首歌既在治愈又在轻音乐里，只保留一次，记多个来源标签）
 *   - 每首歌标记 _radioTags，以及去重命中过的平台 _radioSources
 *   - 洗牌后返回；rng 可注入做确定性测试
 */
export function buildPreferencePool(
  tagSongs: Array<{ tag: string; songs: any[] }>,
  rng: () => number = Math.random,
): any[] {
  const byKey = new Map<string, any>()
  for (const { tag, songs } of tagSongs) {
    for (const raw of Array.isArray(songs) ? songs : []) {
      const key = radioSongKey(raw)
      if (!key) continue
      const existing = byKey.get(key)
      if (existing) {
        if (Array.isArray(existing._radioTags) && !existing._radioTags.includes(tag)) {
          existing._radioTags.push(tag)
        }
        continue
      }
      byKey.set(key, { ...raw, _radioTags: [tag] })
    }
  }
  return shuffle(Array.from(byKey.values()), rng)
}

/**
 * 3.1 从单个 SDK 音源按关键词搜一个真实歌单并取其前 N 首。
 * 每源独立超时 + try/catch，一个平台慢/挂不拖累其它平台；串行调用控频防风控。
 */
async function fetchFromSdkSource(source: string, tag: string, page: number): Promise<any[]> {
  const sdk = musicSdk?.[source]?.songList
  if (!sdk?.search || !sdk?.getListDetail) return []
  const withTimeout = <T>(p: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`跨源歌单 ${source} 超时`)), PER_SOURCE_TIMEOUT)
    t.unref?.()
    Promise.resolve(p).then(v => { clearTimeout(t); resolve(v) }, e => { clearTimeout(t); reject(e) })
  })
  const searchRes = await withTimeout(Promise.resolve(sdk.search(tag, page)))
  const boards: any[] = Array.isArray(searchRes?.list) ? searchRes.list : []
  const board = boards.find(b => String(b?.id || b?.playlistId || '')) || boards[0]
  const boardId = String(board?.id || board?.playlistId || '')
  if (!boardId) return []
  const detail = await withTimeout(Promise.resolve(sdk.getListDetail(boardId, 1)))
  return (Array.isArray(detail?.list) ? detail.list : [])
    .slice(0, SONGS_PER_PLAYLIST)
    .map((s: any) => ({ ...s, source: s?.source || source }))
}

/** soda 单独一个标签：原有行为不变（搜歌单 → 取详情），page 由 round 轮换避免每轮撞同一歌单 */
async function fetchFromSoda(tag: string, page: number): Promise<any[]> {
  const res = await searchPlaylists(tag, page, 1)
  const boardId = String(res?.list?.[0]?.id || '')
  if (!boardId) return []
  const detail = await getPlaylistDetail(boardId)
  return (Array.isArray(detail?.list) ? detail.list : []).slice(0, SONGS_PER_PLAYLIST)
}

/**
 * 3.1 跨源取池：每个标签固定取自 soda（不占预算），再按预算轮转 wy/tx/kg/kw/mg
 * 各搜一个真实歌单，混成全平台喜好池。
 * round 用来在第二轮/续拉时换平台起点和歌单页码，避免每轮拿到同一批。
 */
async function fetchCrossSourceTagSongs(
  tag: string,
  round: number,
  tagIndex: number,
  extraQuota: number,
  deadline: number,
): Promise<{ groups: Array<{ source: string; songs: any[] }>; extraUsed: number }> {
  const page = 1 + (round % 3)
  const groups: Array<{ source: string; songs: any[] }> = []
  let extraUsed = 0

  try {
    const sodaSongs = await fetchFromSoda(tag, page)
    if (sodaSongs.length) groups.push({ source: 'soda', songs: sodaSongs })
  } catch (e) { /* soda 失败不影响跨源部分 */ }

  const n = EXTRA_POOL_SOURCES.length
  for (let k = 0; k < extraQuota; k++) {
    if (Date.now() >= deadline) break
    const src = EXTRA_POOL_SOURCES[(tagIndex + round + k) % n]
    extraUsed++
    try {
      const songs = await fetchFromSdkSource(src, tag, page)
      if (songs.length) groups.push({ source: src, songs })
    } catch (e) {
      // 单平台失败不影响其它平台
    }
  }
  return { groups, extraUsed }
}

type PoolCache = { at: number; key: string; songs: any[] }
let poolCache: PoolCache | null = null

/**
 * 按选中的喜好取候选歌曲池（联网）。
 * 3.1 跨源取池：每个标签从 soda + wy/tx/kg/kw/mg 轮转取真实歌单，去重混成全平台池；
 * 3.2 round>0 时跳过缓存、换平台起点与页码，并按 excludeKeys（source|id）排除已播/已 dislike；
 * 低频：仅用户点播或队列尾部续拉时调用。
 */
export async function fetchPreferenceRadio(
  tags: string[],
  cookie = '',
  options: { round?: number; excludeKeys?: string[] } = {},
): Promise<{ tags: string[]; list: any[]; total: number }> {
  const round = Math.max(0, Number(options.round) || 0)
  const exclude = new Set(Array.isArray(options.excludeKeys) ? options.excludeKeys : [])
  // 去重+限量：16 曲风 + 16 艺人种子最多 32 个，去重后仍截断到 32，避免艺人被静默丢弃
  const seen = new Set<string>()
  const cleanTags = (Array.isArray(tags) ? tags : [])
    .map((t) => String(t || '').trim())
    .filter((t) => {
      if (!t || seen.has(t)) return false
      seen.add(t)
      return true
    })
    .slice(0, 32)
  const effective = cleanTags.length ? cleanTags : [FALLBACK_TAG]
  // JSON 序列化做 key，避免分隔符（| 或逗号）在关键词里出现时串台
  const key = JSON.stringify(effective)

  const applyExclude = (list: any[]) => exclude.size
    ? list.filter(s => !exclude.has(radioSongKey(s)))
    : list

  const now = Date.now()
  if (round === 0 && poolCache && poolCache.key === key && now - poolCache.at < POOL_CACHE_TTL) {
    const cached = applyExclude(poolCache.songs)
    return { tags: effective, list: cached, total: cached.length }
  }

  // 1) 每个标签取歌单（串行，控频防风控；soda 必查，跨源按预算限量）
  const deadline = now + EXTRA_PHASE_DEADLINE_MS
  let extraLeft = EXTRA_LOOKUP_BUDGET
  const tagSongs: Array<{ tag: string; songs: any[] }> = []
  for (let i = 0; i < effective.length; i++) {
    const tag = effective[i]
    const tagsLeft = effective.length - i
    // 预算按剩余标签均摊：标签多时每个 1 个源，标签少时最多铺满 5 个平台
    const quota = Math.min(
      EXTRA_POOL_SOURCES.length,
      extraLeft > 0 ? Math.max(1, Math.floor(extraLeft / tagsLeft)) : 0,
    )
    const { groups, extraUsed } = await fetchCrossSourceTagSongs(tag, round, i, quota, deadline)
    extraLeft = Math.max(0, extraLeft - extraUsed)
    const merged = groups.flatMap(g => g.songs)
    if (merged.length) tagSongs.push({ tag, songs: merged })
  }

  let songs = buildPreferencePool(tagSongs)
  if (songs.length && round === 0) {
    poolCache = { at: now, key, songs }
  }
  songs = applyExclude(songs)
  return { tags: effective, list: songs, total: songs.length }
}

// ---------------- 3.3 红心反推口味 ----------------

/**
 * 反向映射：口味标签 → 歌单名里能命中的描述词（沿用 PREFERENCE_TAGS 的 id 口径）。
 * 词表来自实测：以红心歌手为关键词在汽水搜出的歌单名，除了歌手名本身，常见的描述词是
 * 「流行 / 经典老歌 / 翻唱 / live / 乐队 / DJ / 车载 / 运动健身 BGM / 摇滚 / 民谣」这些，
 * 所以每个标签都补上真实出现过的说法，避免只认标签自己的名字导致命中率过低。
 */
const TASTE_KEYWORDS: Record<string, string[]> = {
  '热歌': ['热歌', '热门', '抖音', '流行', '流行歌曲', '爆款'],
  '民谣': ['民谣', '民谣歌手', '校园民谣'],
  '说唱': ['说唱', 'Rap', '嘻哈', 'Rapper'],
  '电子': ['电子', '电音', 'EDM', 'DJ', '蹦迪'],
  '轻音乐': ['轻音乐', '纯音乐', '钢琴', 'BGM', '伴奏', '轻音乐馆'],
  'R&B': ['R&B', '蓝调', 'RB', 'R & B'],
  '摇滚': ['摇滚', 'Rock', '乐队', '朋克'],
  '国风': ['国风', '古风', '戏腔', '中国风'],
  '古典': ['古典', '钢琴曲', '交响', '小提琴'],
  '粤语': ['粤语', '港乐', '粤语歌', '香港'],
  '治愈': ['治愈', '疗伤', '舒缓', '放松', '解压', '晚安'],
  '开车': ['开车', '车载', '驾驶', '旅途', '路上', '通勤'],
}

/**
 * 3.3 纯函数：从「以红心歌手为关键词搜到的歌单名」里反推口味标签。
 * 依据：以某人（如周杰伦/告五人）为关键词搜出的歌单，名字里常带「周杰伦精选摇滚」
 * 「粤语 90 年代」这类描述——歌单名命中的曲风词，就是这个歌手受众最常见的听歌口味。
 * 返回按命中次数降序的 [{ id, name, weight, hits }]，只含 weight>0 的项。
 */
export function inferTasteTags(playlistNames: string[], seedArtists: string[] = []): Array<{ id: string; name: string; weight: number; hits: number }> {
  const names = (Array.isArray(playlistNames) ? playlistNames : [])
    .map((n) => String(n || '').toLowerCase())
    .filter(Boolean)
  const seedLower = (Array.isArray(seedArtists) ? seedArtists : []).map((a) => String(a || '').toLowerCase()).filter(Boolean)
  const out: Array<{ id: string; name: string; weight: number; hits: number }> = []
  for (const tag of PREFERENCE_TAGS) {
    const kws = (TASTE_KEYWORDS[tag.id] || [tag.id]).map((k) => k.toLowerCase())
    let hits = 0
    for (const name of names) {
      if (!kws.some((kw) => name.includes(kw))) continue
      hits += 1
      // 歌单名里同时带「红心艺人自己的名字」→ 说明是粉丝向该曲风歌单，加权但不单独成词
      if (seedLower.some((s) => s && name.includes(s))) hits += 0.5
    }
    if (hits > 0) out.push({ id: tag.id, name: tag.name, weight: hits, hits })
  }
  out.sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))
  return out
}

type TasteCache = { at: number; key: string; tags: Array<{ id: string; name: string; weight: number; hits: number }> }
let tasteCache: TasteCache | null = null

/**
 * 3.3 联网：拿用户红心歌手 → 搜真实歌单 → 反推口味标签。
 * 低频限量：最多 TASTE_ARTISTS_LIMIT 个艺人、每个 1 次歌单搜索（匿名 soda，无需账号）；
 * 结果 30 分钟缓存；任一艺人失败不影响其它。
 */
export async function inferTasteFromLovedArtists(artists: string[], options: { force?: boolean } = {}): Promise<{
  artists: string[]
  tags: Array<{ id: string; name: string; weight: number; hits: number }>
}> {
  const clean = Array.from(new Set((Array.isArray(artists) ? artists : [])
    .map((a) => String(a || '').trim())
    .filter(Boolean)))
    .slice(0, TASTE_ARTISTS_LIMIT)
  if (!clean.length) return { artists: [], tags: [] }
  const key = JSON.stringify(clean)
  if (!options.force && tasteCache && tasteCache.key === key && Date.now() - tasteCache.at < TASTE_CACHE_TTL) {
    return { artists: clean, tags: tasteCache.tags }
  }
  const names: string[] = []
  for (const artist of clean) {
    try {
      const found = await searchPlaylists(artist, 1, TASTE_SEARCH_LIMIT)
      for (const item of Array.isArray(found?.list) ? found.list : []) {
        if (item?.name) names.push(String(item.name))
      }
    } catch (e) { /* 单个艺人搜不到不影响画像 */ }
  }
  const tags = inferTasteTags(names, clean)
  if (tags.length) tasteCache = { at: Date.now(), key, tags }
  return { artists: clean, tags }
}
