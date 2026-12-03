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

import {
  searchPlaylists,
  getPlaylistDetail,
  pickDistinctBoards,
} from './extraSources/soda'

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
 * 纯函数：把「每个标签 -> 一组歌曲」合并成候选池。
 *   - 按歌曲 id 全局去重（同一首歌既在治愈又在轻音乐里，只保留一次，记多个来源标签）
 *   - 每首歌标记 _radioTags，供前端/日志参考
 *   - 洗牌后返回；rng 可注入做确定性测试
 */
export function buildPreferencePool(
  tagSongs: Array<{ tag: string; songs: any[] }>,
  rng: () => number = Math.random,
): any[] {
  const byId = new Map<string, any>()
  for (const { tag, songs } of tagSongs) {
    for (const raw of Array.isArray(songs) ? songs : []) {
      const id = String(raw?.id || raw?.songmid || '')
      if (!id) continue
      const existing = byId.get(id)
      if (existing) {
        if (Array.isArray(existing._radioTags) && !existing._radioTags.includes(tag)) {
          existing._radioTags.push(tag)
        }
        continue
      }
      byId.set(id, { ...raw, _radioTags: [tag] })
    }
  }
  return shuffle(Array.from(byId.values()), rng)
}

type PoolCache = { at: number; key: string; songs: any[] }
let poolCache: PoolCache | null = null

/**
 * 按选中的喜好取候选歌曲池（联网）。低频：仅在用户点播/重设时调用，结果缓存 30 分钟。
 */
export async function fetchPreferenceRadio(
  tags: string[],
  cookie = '',
): Promise<{ tags: string[]; list: any[]; total: number }> {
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

  const now = Date.now()
  if (poolCache && poolCache.key === key && now - poolCache.at < POOL_CACHE_TTL) {
    return { tags: effective, list: poolCache.songs, total: poolCache.songs.length }
  }

  // 1) 每个标签搜前 N 个歌单
  const candidates: Array<{ id: string; list: any[] }> = []
  for (const tag of effective) {
    try {
      const res = await searchPlaylists(tag, 1, PLAYLISTS_PER_TAG, cookie)
      candidates.push({ id: tag, list: Array.isArray(res?.list) ? res.list : [] })
    } catch (e) {
      candidates.push({ id: tag, list: [] })
    }
  }
  // 2) 跨标签挑互不重复的歌单 ID（撞车顺延）
  const picked = pickDistinctBoards(candidates)

  // 3) 取每个歌单详情里的歌曲
  const tagSongs: Array<{ tag: string; songs: any[] }> = []
  for (const tag of effective) {
    const playlistId = picked[tag]
    if (!playlistId) continue
    try {
      const detail = await getPlaylistDetail(playlistId, cookie)
      const songs = (Array.isArray(detail?.list) ? detail.list : []).slice(0, SONGS_PER_PLAYLIST)
      tagSongs.push({ tag, songs })
    } catch (e) {
      // 单个歌单失败不影响其它标签
    }
  }

  const songs = buildPreferencePool(tagSongs)
  if (songs.length) {
    poolCache = { at: now, key, songs }
  }
  return { tags: effective, list: songs, total: songs.length }
}
