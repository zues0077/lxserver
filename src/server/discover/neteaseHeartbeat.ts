/**
 * 网易云「心动模式」（智能播放）后端适配。
 *
 * 官方产品定义：https://music.163.com/topic?id=43237122
 *   收听「我喜欢的音乐」时，算法参考用户全部红心单曲 + 开启时正在播放的单曲，
 *   推荐「红心旧爱 + 云端新欢」的相似风格无限流；重点关注当前播放的那首。
 *
 * 接口（NeteaseCloudMusicApi 4.34.1 module/playmode_intelligence_list.js 实证）：
 *   POST https://music.163.com/weapi/playmode/intelligence/list
 *   weapi 参数：songId=<当前歌ID>, playlistId=<歌单ID>, startMusicId=<起始歌ID>,
 *               type='fromPlayOne', count=N, csrf_token
 *   ⚠ 2026-12-22 实测：字段名是 songId / playlistId / startMusicId，
 *     沿用老博客里的 id / pid / sid 会被服务端软拒成 code=500（data:null），
 *     别被「参数名不对但接口 200」骗了。
 *   需登录 wy Cookie；请求体不上传红心列表，画像由网易云服务端按账号计算。
 *
 * playlistId 自动取 wy「我喜欢的音乐」歌单 ID（/weapi/user/playlist 中 specialType=5），
 * 缓存 30 分钟；startMusicId 取当前播放歌 id，因此当前播放歌必须是 wy 源。
 *
 * 响应 data[] 每项为 { id, alg, recommended, songInfo }：
 *   songInfo 里 id/name/ar[].name/al.{name,picUrl}/dt(毫秒)，与搜索接口的平铺结构不同。
 *
 * 归一化口径同 discover/qishuiRoam.ts：source='wy'、id 为数字 songId、meta.songId 为字符串，
 * 复用现有全音源取链。
 */

import * as store from '../musicAccount/store'
import { weapi } from '@/modules/utils/musicSdk/wy/utils/crypto.js'
import { buildQualitys } from '@/modules/utils/musicSdk/wy/quality.js'
import { httpFetch } from '../../modules/utils/request'

const MUSIC_BASE = 'https://music.163.com'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

function cookieJar(cookie: string): Record<string, string> {
  const jar: Record<string, string> = {}
  for (const part of String(cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) jar[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return jar
}

function wyPost(path: string, payload: any, cookie: string): Promise<any> {
  const jar = cookieJar(cookie)
  const enc = weapi({ ...payload, csrf_token: jar.__csrf || '' })
  const form = new URLSearchParams({ params: enc.params, encSecKey: enc.encSecKey }).toString()
  return (httpFetch(MUSIC_BASE + path, {
    method: 'post',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: MUSIC_BASE,
      Referer: MUSIC_BASE + '/',
      Cookie: cookie,
    },
    form,
  } as any) as any).promise.then(({ body }: any) => body)
}

const uidCache = new Map<string, { uid: string; at: number }>()
const pidCache = new Map<string, { pid: string; at: number }>()
const CACHE_TTL = 30 * 60_000

async function resolveWyUid(cookie: string): Promise<string> {
  const hit = uidCache.get(cookie)
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.uid
  const body = await wyPost('/weapi/nuser/account/get', {}, cookie)
  const uid = String(body?.account?.id || body?.profile?.userId || '')
  if (!uid) throw new Error(`wy 账号 uid 获取失败 code=${body?.code}`)
  uidCache.set(cookie, { uid, at: Date.now() })
  return uid
}

/** 取「我喜欢的音乐」歌单 ID（specialType=5，subscribed=false） */
async function resolveLikedPlaylistId(cookie: string): Promise<string> {
  const hit = pidCache.get(cookie)
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.pid
  const uid = await resolveWyUid(cookie)
  const body = await wyPost('/weapi/user/playlist', { uid, limit: 100, offset: 0, includeVideo: true }, cookie)
  if (Number(body?.code) !== 200) throw new Error(`wy 个人歌单返回异常 code=${body?.code}`)
  const lists: any[] = Array.isArray(body?.playlist) ? body.playlist : []
  const liked = lists.find(p => Number(p?.specialType) === 5) ||
    lists.find(p => p?.subscribed === false && String(p?.name || '').includes('喜欢的音乐'))
  const pid = String(liked?.id || '')
  if (!pid) throw new Error('未找到网易云「我喜欢的音乐」歌单，无法开启心动模式')
  pidCache.set(cookie, { pid, at: Date.now() })
  return pid
}

export function normalizeHeartbeatSong(raw: any): any | null {  // eapi 响应里歌曲本体在 songInfo，老的平铺结构直接当兜底
  const src = raw?.songInfo && typeof raw.songInfo === 'object' ? raw.songInfo : raw
  const id = Number(src?.id)
  const name = String(src?.name || '').trim()
  if (!Number.isFinite(id) || id <= 0 || !name) return null
  const artists = Array.isArray(src?.ar) ? src.ar : (Array.isArray(src?.artists) ? src.artists : [])
  const singer = artists
    .map((a: any) => String(a?.name || '')).filter(Boolean).join('、') ||
    String(src?.ar?.[0]?.name || src?.singer || '').trim()
  const albumName = String(src?.al?.name || src?.album?.name || '').trim()
  const img = String(src?.al?.picUrl || src?.album?.picUrl || src?.picUrl || '').trim()
  const durationMs = Number(src?.dt || src?.duration || 0)
  // 2026-12-23：原实现只给了 id/songId，没给 songmid 与 types/_types。
  // 取链（callUserApiGetMusicUrl）和投送小爱（resolvePlayableAudio）都按 mg/qq 同口径读
  // songmid + types/_types，缺了会导致「小爱投送/取链无反应」。
  // 这里复用 wy SDK 的 buildQualitys（读 privilege.maxbr 与 l/h/sq/hr 字段）；
  // 心动接口的 songInfo 通常不带这些字段 → 兜底给 128k/320k 两档，保证取链有档可挑。
  let types: any[] = []
  let _types: Record<string, any> = {}
  try {
    const built = buildQualitys(src, src?.privilege || {})
    types = built.types
    _types = built._types
  } catch (e) { /* 兜底在下面 */ }
  if (!types.length) {
    types = [{ type: '128k', size: '未知大小' }, { type: '320k', size: '未知大小' }]
    _types = { '128k': {}, '320k': {} }
  }
  return {
    id,
    songId: id,
    songmid: String(id),
    name,
    singer: singer || '未知歌手',
    albumName,
    interval: durationMs > 0 ? `${Math.floor(durationMs / 60000)}:${String(Math.floor((durationMs % 60000) / 1000)).padStart(2, '0')}` : '',
    img,
    source: 'wy',
    _discoverSource: 'netease_heartbeat',
    types,
    _types,
    meta: { songId: String(id), songmid: String(id), albumName, picUrl: img },
  }
}

/**
 * 给「当前歌不是 wy」的场景找一个可用的种子（2026-12-23 在 120 实测的三种兜底）：
 *   ① 歌名 + 歌手 搜 wy 云搜索，命中同曲 → 用网易 id 当种子（真·同名曲相似流，alg 带 _simArtist）
 *   ② 搜不到 → 传 songId:0 / startMusicId:0，让网易用账号红心画像出流（alg 全是 _RH，
 *      实测 139~144 条；注意 songId 这个键不能整个省略，省略返 code=500）
 *   ③ 连红心歌单都拿不到（无 red heart）→ 用红心歌单首曲当种子兜底
 * 返回 0 表示「用纯画像流」。
 */
export async function resolveHeartsSeed(
  name: string,
  singer: string,
  cookie: string,
): Promise<number> {
  const kw = [name, singer].map(s => String(s || '').trim()).filter(Boolean).join(' ')
  if (kw) {
    try {
      const body = await wyPost('/weapi/cloudsearch/get/web', {
        s: kw, type: 1, limit: 5, offset: 0, total: true,
      }, cookie)
      const songs: any[] = body?.result?.songs || []
      if (songs.length) {
        // 优先同名（去掉 (Live)/(伴奏) 之类后缀再比），否则用首条
        const norm = (s: string) => String(s || '').replace(/[（(].*?[)）]/g, '').trim().toLowerCase()
        const want = norm(name)
        const hit = songs.find(s => norm(s?.name) === want) || songs[0]
        const hitId = Number(hit?.id)
        if (Number.isFinite(hitId) && hitId > 0) return hitId
      }
    } catch (e) { /* 搜索失败不拦，落到纯画像流 */ }
  }
  return 0
}

/**
 * 取网易云心动模式推荐歌曲。
 * @param songId 当前播放的 wy 歌曲 ID（作为 sid 与 id）；传 0/空 时按 hint（歌名+歌手）
 *               去网易搜同名曲，搜不到就用账号红心画像出流（songId:0，实测可用）。
 * @param count  单次取歌数，默认 10，限 1~30
 * @param hint   非 wy 来源当前歌的歌名/歌手，用于跨源匹配种子
 */
export async function fetchNeteaseHeartbeat(
  songId: string,
  count = 10,
  hint?: { name?: string; singer?: string },
): Promise<any[]> {
  const cookie = store.getCookie('wy') || ''
  if (!cookie) throw new Error('网易云心动模式需要先配置网易云账号')
  const rawId = Number(songId)
  let id = Number.isFinite(rawId) && rawId > 0 ? rawId : 0
  if (!id && (hint?.name || hint?.singer)) {
    id = await resolveHeartsSeed(hint.name || '', hint.singer || '', cookie)
  }
  const pid = await resolveLikedPlaylistId(cookie)
  const safeCount = Math.min(Math.max(Number(count) || 10, 1), 30)
  const body = await wyPost('/weapi/playmode/intelligence/list', {
    songId: id,
    playlistId: pid,
    startMusicId: id,
    type: 'fromPlayOne',
    count: safeCount,
  }, cookie)
  if (Number(body?.code) !== 200) throw new Error(`网易云心动模式返回异常 code=${body?.code}`)
  const rawList: any[] = Array.isArray(body?.data) ? body.data : []
  // 实测（2026-12-22 120）即使传 count=5，上游也会一次回 130+ 条（完整相似池）；
  // 按请求的 count 截断（归一化后截，data 里混有 songInfo 为空的空壳项），
  // 避免响应体几百 KB 白传给前端和音箱
  return rawList.map(normalizeHeartbeatSong).filter((t): t is any => t !== null).slice(0, safeCount)
}
