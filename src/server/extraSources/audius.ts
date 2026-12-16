/**
 * Audius 音频源（LX source id：au）
 *
 * 第 9 个内置音源平台，定位与 bili 同级（匿名可用的公开平台）。
 * 与 doujs 脚本里的 audius provider 分工：
 *   - doujs 的 au provider 只有取链（getMusicUrl），没有搜索；
 *   - 这里自建搜索/取链/封面/歌手，走 Audius 公开 REST API，匿名带 app_name 即可。
 *
 * 实测结论（2026-12-06，api.audius.co 200）：
 *   - 搜索：/v1/tracks/search?query=&app_name= 匿名可用；
 *   - 取链：/v1/tracks/{id} 校验 is_streamable，通过后返回 /v1/tracks/{id}/stream，
 *     播放器跟随 302 到 creatornode CDN 得 206 audio/mpeg（见 doujs audiusGetUrl）。
 *   - 封面：artwork 自带 150x150 / 480x480 / 1000x1000；
 *   - 歌手：/v1/users/search、/v1/users/{id}、/v1/users/{id}/tracks。
 *   - 无歌词接口：getLyric 交回 null，上层照常跳过（同 bili 部分场景）。
 *
 * 用户注册的 Audius 账号仅备用：本实现不接登录态（无个人歌单/收藏/上传）。
 * 平台特性：曲库偏欧美独立/电子音乐，中文曲多为翻唱/remix，能播但正版覆盖有限。
 */

import { request, withTimeout } from '../musicAccount/http'

const API_BASE = 'https://api.audius.co/v1'
const APP_NAME = 'LxSource'
const SEARCH_TIMEOUT = 15000
const URL_TIMEOUT = 12000
// 歌单/榜单是「点进去就干等」的同步阻塞点：needle 的 response/read_timeout
// 在「建连后上游挂起」场景兜不住（实测用户点进歌单 60s 无响应）。这里再套一层
// JS 强超时，到点就降级返回空列表，前端不再一直转圈。正常响应 0.3~1.8s，5s 绰绰有余。
const LIST_TIMEOUT = 5000

/** 给歌单/榜单请求套 JS 层强超时，超时返回可识别的降级标记（不抛，避免前端干等） */
async function listRequest<T>(url: string, label: string): Promise<{ resp: any; degraded: boolean }> {
  try {
    const resp = await withTimeout(request<any>(url, { timeout: SEARCH_TIMEOUT }), LIST_TIMEOUT, label)
    return { resp, degraded: false }
  } catch (e: any) {
    return { resp: { statusCode: 0, body: null, degraded: true, message: `${label}超时（${LIST_TIMEOUT}ms），已返回空列表` }, degraded: true }
  }
}

/** 曲目 id 形态：Audius 是短串（如 QJpGKw），带 au_ 聚合前缀时先剥掉 */
export function normalizeTrackId(input: any): string {
  const raw =
    input?.songmid ?? input?.id ?? input?.meta?.trackId ??
    (typeof input === 'string' ? input : '')
  return String(raw || '').replace(/^au_/, '').trim()
}

function secToInterval(sec: number): string {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

function pickCover(artwork: any): string {
  if (!artwork || typeof artwork !== 'object') return ''
  return String(artwork['480x480'] || artwork['150x150'] || artwork['1000x1000'] || '')
}

/**
 * 把 Audius 曲目原始对象归一化成 LX 歌曲结构（纯函数）。
 * 搜索 / 榜单 / 歌单详情都复用这一份，避免三处映射漂移。
 */
export function adaptTrack(t: any): any | null {
  if (!t || !t.id || t.is_streamable === false) return null
  const id = String(t.id)
  const user = t.user || {}
  const artistName = String(user.name || '').trim()
  const artistId = String(user.id || '').trim()
  return {
    source: 'au',
    id,
    songmid: id,
    name: String(t.title || id),
    singer: artistName,
    albumName: '',
    albumId: '',
    interval: secToInterval(Number(t.duration) || 0),
    img: pickCover(t.artwork),
    types: [{ type: '128k' }, { type: '320k' }],
    _types: {},
    typeUrl: {},
    artistId: artistId || undefined,
    artistName: artistName || undefined,
    singerId: artistId || undefined,
    meta: {
      trackId: id,
      handle: String(user.handle || ''),
    },
  }
}

/**
 * 搜索曲目。匿名，返回结构对齐 extraSources 约定。
 */
export async function searchSongs(keyword: string, page = 1, pageSize = 20): Promise<{
  list: any[]
  total: number
  allPage: number
}> {
  const params = new URLSearchParams({
    query: String(keyword || ''),
    app_name: APP_NAME,
    limit: String(Math.max(1, Math.min(100, pageSize))),
    offset: String(Math.max(0, (page - 1) * pageSize)),
  })
  const resp = await request<any>(`${API_BASE}/tracks/search?${params.toString()}`, {
    timeout: SEARCH_TIMEOUT,
  })
  if (resp.statusCode !== 200) {
    throw new Error(`Audius 搜索失败（HTTP ${resp.statusCode}）`)
  }
  const rawList: any[] = Array.isArray(resp.body?.data) ? resp.body.data : []
  const list = rawList.map(adaptTrack).filter(Boolean)
  // Audius 搜索不返回总数/页数；用「本页条数 + 是否满页」给一个够用的近似值，
  // 让上层分页逻辑（searchAll 翻页）能正常工作。
  return {
    list,
    total: rawList.length,
    allPage: rawList.length >= pageSize ? page + 1 : page,
  }
}

export interface AudiusStream {
  url: string
  quality: string
  via: string
  ext?: string
}

/**
 * 取音频直链。
 * 校验 is_streamable 后返回 /stream 链（播放器跟随 302 到 CDN）；
 * 请求头带 range 时 CDN 返回 206，实测整曲可下载。
 */
export async function getAudioUrl(songInfo: any, quality = '128k', _cookie = ''): Promise<AudiusStream> {
  const id = normalizeTrackId(songInfo)
  if (!id) throw new Error('Audius 缺少曲目 id，无法取链')

  const meta = await request<any>(`${API_BASE}/tracks/${encodeURIComponent(id)}?app_name=${APP_NAME}`, {
    timeout: URL_TIMEOUT,
  })
  if (meta.statusCode !== 200 || !meta.body?.data) {
    throw new Error(`Audius 曲目不存在（HTTP ${meta.statusCode}，${id}）`)
  }
  const track = meta.body.data
  if (track.id !== id) throw new Error(`Audius 曲目 id 不匹配（${id}）`)
  if (track.is_streamable !== true) {
    throw new Error(`Audius 曲目不可流式（${id}）`)
  }
  const q = quality === '320k' ? '320k' : '128k'
  return {
    url: `${API_BASE}/tracks/${encodeURIComponent(id)}/stream?app_name=${APP_NAME}`,
    quality: q,
    via: 'audius-public',
    ext: 'mp3',
  }
}

/** 搜索歌手（Audius 有真实艺人实体） */
export async function searchUsers(keyword: string, page = 1, pageSize = 20): Promise<{
  list: any[]
  total: number
  allPage: number
}> {
  const params = new URLSearchParams({
    query: String(keyword || ''),
    app_name: APP_NAME,
    limit: String(Math.max(1, Math.min(100, pageSize))),
    offset: String(Math.max(0, (page - 1) * pageSize)),
  })
  const resp = await request<any>(`${API_BASE}/users/search?${params.toString()}`, { timeout: SEARCH_TIMEOUT })
  if (resp.statusCode !== 200) throw new Error(`Audius 歌手搜索失败（HTTP ${resp.statusCode}）`)
  const raw: any[] = Array.isArray(resp.body?.data) ? resp.body.data : []
  const list = raw.filter(u => u && u.id).map(u => {
    const avatar = String(u.profile_picture?.['150x150'] || u.profile_picture?.['480x480'] || '')
    return {
      source: 'au',
      id: String(u.id),
      name: String(u.name || u.handle || u.id),
      avatar,
      // 对齐 soda/bili 歌手搜索契约：收藏按钮与卡片用 picUrl，简介行用 alias
      picUrl: avatar,
      desc: String(u.bio || ''),
      alias: u.bio ? [String(u.bio)] : [],
      meta: { handle: String(u.handle || ''), userId: String(u.id) },
    }
  })
  return { list, total: raw.length, allPage: raw.length >= pageSize ? page + 1 : page }
}

/** 歌手详情 */
export async function getUserCard(userId: string): Promise<any> {
  const id = String(userId || '').replace(/^au_/, '').trim()
  if (!id) throw new Error('Audius 歌手 id 为空')
  const resp = await request<any>(`${API_BASE}/users/${encodeURIComponent(id)}?app_name=${APP_NAME}`, {
    timeout: URL_TIMEOUT,
  })
  if (resp.statusCode !== 200 || !resp.body?.data) throw new Error(`Audius 歌手不存在（${id}）`)
  const u = resp.body.data
  const avatar = String(u.profile_picture?.['480x480'] || u.profile_picture?.['150x150'] || '')
  return {
    source: 'au',
    id: String(u.id),
    name: String(u.name || u.handle || u.id),
    avatar,
    // 对齐 soda/bili 歌手详情契约：前端 renderArtistHeader 直接插值这两个字段，
    // 缺失会显示「undefined 歌曲/专辑」。Audius 公开 API 无稳定计数，取 0。
    picUrl: avatar,
    musicSize: 0,
    albumSize: 0,
    desc: String(u.bio || ''),
    meta: { handle: String(u.handle || ''), userId: String(u.id) },
  }
}

/** 歌手热门歌曲（Audius /users/{id}/tracks） */
export async function getUserTracks(userId: string, page = 1, pageSize = 50): Promise<{ list: any[]; total: number }> {
  const id = String(userId || '').replace(/^au_/, '').trim()
  if (!id) return { list: [], total: 0 }
  const params = new URLSearchParams({
    app_name: APP_NAME,
    limit: String(Math.max(1, Math.min(100, pageSize))),
    offset: String(Math.max(0, (page - 1) * pageSize)),
  })
  const resp = await request<any>(`${API_BASE}/users/${encodeURIComponent(id)}/tracks?${params.toString()}`, {
    timeout: SEARCH_TIMEOUT,
  })
  if (resp.statusCode !== 200) return { list: [], total: 0 }
  const raw: any[] = Array.isArray(resp.body?.data) ? resp.body.data : []
  const list = raw.filter(t => t && t.id && t.is_streamable !== false).map(t => ({
    source: 'au',
    id: String(t.id),
    songmid: String(t.id),
    name: String(t.title || t.id),
    singer: String(t.user?.name || ''),
    albumName: '',
    albumId: '',
    interval: secToInterval(Number(t.duration) || 0),
    img: pickCover(t.artwork),
    types: [{ type: '128k' }, { type: '320k' }],
    _types: {},
    meta: { trackId: String(t.id), handle: String(t.user?.handle || '') },
  }))
  return { list, total: raw.length }
}

/** 曲目 id 合法性（Audius 短串，6~12 位字母数字） */
export function isAudiusId(id: string): boolean {
  return /^[0-9A-Za-z]{4,16}$/.test(String(id || '').trim())
}

// ============================ 排行榜 ============================

/**
 * Audius 官方 trending 支持的周期（2026-12-06 实测：day/year 返回 400，仅这三个可用）。
 * bangid 用 au_ 前缀，避免与其它平台的榜单 id 冲突。
 */
export const AU_BOARDS = [
  { bangid: 'au_week', name: 'Audius 周榜', time: 'week' },
  { bangid: 'au_month', name: 'Audius 月榜', time: 'month' },
  { bangid: 'au_all', name: 'Audius 总榜', time: 'allTime' },
] as const

/** bangid → trending time 参数（纯函数，供单测） */
export function boardTimeOf(bangid: string): string | null {
  return AU_BOARDS.find(b => b.bangid === String(bangid || '').trim())?.time ?? null
}

export async function getLeaderboardBoards(): Promise<{ list: any[] }> {
  return { list: AU_BOARDS.map(b => ({ bangid: b.bangid, name: b.name })) }
}

export async function getLeaderboardList(bangid: string): Promise<any> {
  const time = boardTimeOf(bangid)
  if (!time) throw new Error(`未知 Audius 榜单：${bangid}`)
  const { resp, degraded } = await listRequest(`${API_BASE}/tracks/trending?app_name=${APP_NAME}&time=${time}&limit=50`, 'Audius 榜单')
  if (degraded) return { list: [], total: 0, degraded: true, message: `Audius 榜单超时（${LIST_TIMEOUT}ms），已返回空列表` }
  if (resp.statusCode !== 200) throw new Error(`Audius 榜单获取失败（HTTP ${resp.statusCode}）`)
  const rawList: any[] = Array.isArray(resp.body?.data) ? resp.body.data : []
  const list = rawList.map(adaptTrack).filter(Boolean)
  return {
    list,
    total: list.length,
    boardName: AU_BOARDS.find(b => b.time === time)?.name || 'Audius',
  }
}

// ============================ 歌单 ============================

/** 把 Audius playlist 原始对象归一化成 LX 歌单卡片结构（纯函数） */
export function adaptPlaylist(p: any): any | null {
  if (!p || !p.id) return null
  const user = p.user || {}
  return {
    source: 'au',
    id: String(p.id),
    name: String(p.playlist_name || p.title || p.id),
    img: pickCover(p.artwork),
    author: String(user.name || ''),
    authorId: String(user.id || ''),
    count: Array.isArray(p.tracks) ? p.tracks.length : Number(p.track_count || 0),
    desc: String(p.description || ''),
    meta: { playlistId: String(p.id), handle: String(user.handle || '') },
  }
}

export async function getSongListTags(): Promise<any> {
  // Audius 没有官方分类目录，用「推荐歌单」一个分类承载 playlists/trending
  return {
    tags: [{ name: '推荐歌单', list: [{ id: 'recommend', name: 'Audius 推荐歌单' }] }],
    hotTag: { id: 'recommend', name: 'Audius 推荐歌单' },
  }
}

export async function getSongListList(tagId: string, page = 1, pageSize = 20): Promise<any> {
  // tagId 目前只有 recommend，忽略（ Audius trending 不分页，用 limit+offset 近似）
  const params = new URLSearchParams({
    app_name: APP_NAME,
    limit: String(Math.max(1, Math.min(100, pageSize))),
    offset: String(Math.max(0, (page - 1) * pageSize)),
  })
  const { resp, degraded } = await listRequest(`${API_BASE}/playlists/trending?${params.toString()}`, 'Audius 歌单列表')
  if (degraded) return { list: [], total: 0, allPage: page, degraded: true, message: `Audius 歌单列表超时（${LIST_TIMEOUT}ms），已返回空列表` }
  if (resp.statusCode !== 200) throw new Error(`Audius 歌单列表获取失败（HTTP ${resp.statusCode}）`)
  const raw: any[] = Array.isArray(resp.body?.data) ? resp.body.data : []
  const list = raw.map(adaptPlaylist).filter(Boolean)
  return { list, total: raw.length, allPage: raw.length >= pageSize ? page + 1 : page }
}

export async function getSongListDetail(id: string): Promise<any> {
  const pid = String(id || '').replace(/^au_/, '').trim()
  if (!pid) throw new Error('缺少 Audius 歌单 ID')
  const { resp, degraded } = await listRequest(`${API_BASE}/playlists/${encodeURIComponent(pid)}?app_name=${APP_NAME}`, 'Audius 歌单详情')
  // 前端 loadDetail 读 data.info，renderDetail 首行 `if (!info) return`：
  // 必须返回 {info:{...}, list, total} 契约（与 bili/soda 一致），否则 info 为 undefined 整页卡在「正在加载」。
  if (degraded) return { info: { id: pid, name: 'Audius 歌单', source: 'au', total: 0 }, list: [], total: 0, degraded: true, message: `Audius 歌单详情超时（${LIST_TIMEOUT}ms），已返回空列表` }
  if (resp.statusCode !== 200) throw new Error(`Audius 歌单不存在（${pid}）`)
  const raw = resp.body?.data
  const p = Array.isArray(raw) ? raw[0] : raw
  if (!p) throw new Error(`Audius 歌单不存在（${pid}）`)
  const info = adaptPlaylist(p)
  const list = (Array.isArray(p.tracks) ? p.tracks : []).map(adaptTrack).filter(Boolean)
  return { info: { ...(info || {}), total: list.length }, list, total: list.length }
}

/**
 * Audius 歌单搜索 → 标题/描述过滤。
 *
 * 官方 `/playlists/search?query=` 对中文词与部分大词直接 **403 Forbidden**（实测
 * query=周杰伦 / chill / jay chou 都 403，lofi / lofi / electronic 200 回 20 条），
 * 原先非 200 直接抛错 → 前端只看到「搜索失败」。现在失败时退回 `/playlists/trending`
 * （200 稳定）再按标题/描述本地过滤，中文词至少能拿到一份可用候选，不是白屏。
 */
export async function searchSongList(text: string, page = 1, pageSize = 20): Promise<any> {
  const kw = String(text || '').trim()
  const size = Math.max(1, Math.min(100, pageSize))
  const params = new URLSearchParams({
    query: kw,
    app_name: APP_NAME,
    limit: String(size),
    offset: String(Math.max(0, (page - 1) * size)),
  })
  // null = 上游非 200（403 等），需要走 trending 兜底
  let raw: any[] | null = null
  try {
    const resp = await request<any>(`${API_BASE}/playlists/search?${params.toString()}`, {
      timeout: SEARCH_TIMEOUT,
    })
    if (resp.statusCode === 200 && Array.isArray(resp.body?.data)) raw = resp.body.data
  } catch {
    raw = null
  }

  // null = 上游非 200（403 等），empty = 200 但 0 条（大词常见）。两种都该走 trending 兜底首屏。
  const needFallback = raw === null || (raw.length === 0 && page === 1)
  if (needFallback) {
    // 兜底只服务第一页：翻页再打一次 trending 没有新内容
    if (page > 1) return { list: [], total: 0, allPage: page - 1, degraded: true }
    const { resp, degraded } = await listRequest(
      `${API_BASE}/playlists/trending?app_name=${APP_NAME}&limit=100&offset=0`,
      'Audius 歌单搜索兜底',
    )
    if (degraded || resp.statusCode !== 200) return { list: [], total: 0, allPage: 1, degraded: true }
    const pool: any[] = Array.isArray(resp.body?.data) ? resp.body.data : []
    const needle = kw.toLowerCase()
    const matched = needle
      ? pool.filter((p: any) => `${p?.playlist_name || p?.title || ''} ${p?.description || ''}`.toLowerCase().includes(needle))
      : pool
    const list = matched.slice(0, size).map(adaptPlaylist).filter(Boolean)
    return { list, total: matched.length, allPage: Math.max(1, Math.ceil(matched.length / size)), degraded: true }
  }

  const list = (raw || []).map(adaptPlaylist).filter(Boolean)
  return { list, total: raw?.length || 0, allPage: raw && raw.length >= size ? page + 1 : page }
}
