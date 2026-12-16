/**
 * 在线收藏（登录账号的个人歌单）—— 2026-12 第一期
 *
 * 定位：歌单页「在线收藏」专区，列出「用平台登录账号能拿到、匿名拿不到」的个人歌单。
 * 详情与取链复用现有 `/api/music/songList/detail` 与 `/api/music/url`，本模块只负责「列歌单」。
 *
 * 原则：
 *   - 账号来自 musicAccount（管理员在后台配的 Cookie）；该用户无可用账号时 status 返回 false，
 *     前端整块隐藏，不灰掉、不报错。
 *   - 只读：不改用户账号数据。
 *   - 按源独立 try/catch：一个平台挂了不影响另一个。
 *
 * 实测（2026-12，验证容器 17950）：
 *   wy：/weapi/user/playlist 需 MUSIC_U，53 个（自建 12 + 收藏 40 + 年度歌单等）；
 *       只有 subscribed=false 的才是「自建」（「xxx喜欢的音乐」specialType=5、年度歌单 specialType=20），
 *       subscribed=true 的是「收藏（订阅）的别人的歌单」。
 *   tx：fcg_user_created_diss 回「自己的目录」——带非 0 tid 的「默认收藏(dirid=1)」与用户自建歌单，
 *       匿名 + cookie 都能拿到；tid=0 的 QZone 背景音乐（dirid=205）无独立歌单可打开，过滤掉。
 *       PlaylistBaseRead/GetPlaylistByUin 只回「我喜欢(dirId=201, 内容 0)」与「默认收藏(dirId=1)」；
 *       QQ 的「收藏的歌单/收藏目录」接口（PlaylistCollectRead、GetPlaylistCollectByUin、
 *       PlaylistInter.GetUserPlaylist、fcg_get_profile_order_asset cid=205/207/1）全部 860100001 报错，
 *       所以用户在 QQ 里另外建的「收藏目录」当前收不到——只收「默认收藏 + 自建歌单」。
 */

import * as store from './musicAccount/store'
import { weapi } from '@/modules/utils/musicSdk/wy/utils/crypto.js'
import { httpFetch } from '../modules/utils/request'

export type OnlineFavSource = 'wy' | 'tx'

export interface OnlineFavPlaylist {
  id: string
  source: OnlineFavSource
  name: string
  cover: string
  trackCount: number
  playCount: number
  subscribed: boolean
  creator: string
  updateTime: number
}

const ONLINE_FAV_SOURCES: OnlineFavSource[] = ['wy', 'tx']

export function isOnlineFavSource(s: string): s is OnlineFavSource {
  return (ONLINE_FAV_SOURCES as string[]).includes(s)
}

/** 某源此刻是否配了账号（只回布尔，不透 Cookie） */
export function hasOnlineFavAccount(source: OnlineFavSource): boolean {
  try {
    return !!store.getCookie(source)
  } catch {
    return false
  }
}

function toInt(v: any): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function parseCookiePairs(cookie: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const seg of String(cookie || '').split(';')) {
    const i = seg.indexOf('=')
    if (i <= 0) continue
    out[seg.slice(0, i).trim().toLowerCase()] = seg.slice(i + 1).trim()
  }
  return out
}

// ---------------- wy 网易云 ----------------

function wyPost(path: string, payload: any, cookie: string): Promise<any> {
  const enc = weapi(payload)
  const form = new URLSearchParams({ params: enc.params, encSecKey: enc.encSecKey }).toString()
  return (httpFetch('https://music.163.com' + path, {
    method: 'post',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: 'https://music.163.com/',
      Cookie: cookie,
    },
    form,
  } as any) as any).promise.then(({ body }: any) => body)
}

// MUSIC_U 里没有 uid：每次问一次账号接口太贵，短缓存
const wyUidCache = new Map<string, { uid: string; at: number }>()
const WY_UID_TTL = 30 * 60_000

async function resolveWyUid(cookie: string): Promise<string> {
  const hit = wyUidCache.get(cookie)
  if (hit && Date.now() - hit.at < WY_UID_TTL) return hit.uid
  const body = await wyPost('/weapi/nuser/account/get', { csrf_token: '' }, cookie)
  const uid = String(body?.account?.id || body?.profile?.userId || '')
  if (!uid) throw new Error(`wy 账号 uid 获取失败 code=${body?.code}`)
  wyUidCache.set(cookie, { uid, at: Date.now() })
  return uid
}

function mapWyPlaylist(p: any): OnlineFavPlaylist {
  return {
    id: String(p.id ?? ''),
    source: 'wy',
    name: String(p.name || ''),
    cover: String(p.coverImgUrl || p.picUrl || ''),
    trackCount: toInt(p.trackCount),
    playCount: toInt(p.playCount),
    subscribed: p.subscribed === true,
    creator: String(p.creator?.nickname || ''),
    updateTime: toInt(p.updateTime),
  }
}

async function wyList(): Promise<OnlineFavPlaylist[]> {
  const cookie = store.getCookie('wy') || ''
  if (!cookie) return []
  const uid = await resolveWyUid(cookie)
  const body = await wyPost('/weapi/user/playlist', { uid, limit: 100, offset: 0, includeVideo: true }, cookie)
  if (!body || Number(body.code) !== 200) throw new Error(`wy 个人歌单返回异常 code=${body?.code}`)
  return (body.playlist || []).map(mapWyPlaylist).filter((p: OnlineFavPlaylist) => p.id)
}

// ---------------- tx QQ ----------------

async function txList(): Promise<OnlineFavPlaylist[]> {
  const cookie = store.getCookie('tx') || ''
  if (!cookie) return []
  const pairs = parseCookiePairs(cookie)
  const uin = String(pairs['uin'] || pairs['wxuin'] || '').replace(/^o(?=\d)/i, '')
  if (!uin) throw new Error('tx 账号 Cookie 缺少 uin')
  // 不写死目录：走 fcg_user_created_diss，接口回什么带 tid 的目录就列什么。
  // 实测（2026-12，uin=702102544）：disslist 只含用户自己的目录——
  //   tid=5061292529 dirid=1 「默认收藏」cnt=18
  //   tid=0 dirid=205 「QZone背景音乐」cnt=4（tid=0 无独立歌单，跳过）
  // 用户以后在 QQ 里新建的自建歌单也会带非 0 tid 出现在这里，自动收录；
  // QQ「收藏的歌单（别人分享的）」走 PlaylistCollectRead 等接口，当前全部 860100001 不可用，故收不到。
  const url = `https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?hostuin=${encodeURIComponent(uin)}&sin=0&size=100&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0`
  const body = await (httpFetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Referer: 'https://y.qq.com/',
      Cookie: cookie,
    },
  } as any) as any).promise.then(({ body: b }: any) => b)
  if (!body || Number(body.code) !== 0) throw new Error(`tx 个人歌单返回异常 code=${body?.code}`)
  const avatar = `https://q1.qlogo.cn/g?b=qq&s=640&nk=${uin}&t=12345`
  const list: OnlineFavPlaylist[] = (body.data?.disslist || []).map((p: any): OnlineFavPlaylist => ({
    id: String(p.tid ?? ''),
    source: 'tx',
    name: String(p.diss_name || ''),
    cover: String(p.diss_cover || '') || avatar,
    trackCount: toInt(p.song_cnt),
    playCount: toInt(p.listen_num),
    subscribed: false,
    creator: String(body.data?.hostname || ''),
    updateTime: toInt(p.create_time),
  }))
  // 只列有 tid 且有歌的目录：tid=0（QZone背景音乐之类）无独立歌单可打开，songNum=0 的空目录没内容不展示
  return list.filter(p => p.id && p.id !== '0' && p.trackCount > 0)
}

// ---------------- 对外 ----------------

/**
 * 各源此刻对当前访问者是否可用（只看该用户是否被授权用账号 + 是否配了账号）。
 * 路由层传自己算好的布尔进来，本模块不碰权限。
 */
export function getOnlineFavStatus(usable: (source: OnlineFavSource) => boolean): Record<OnlineFavSource, boolean> {
  const out = {} as Record<OnlineFavSource, boolean>
  for (const s of ONLINE_FAV_SOURCES) {
    let ok = false
    try { ok = usable(s) && hasOnlineFavAccount(s) } catch { ok = false }
    out[s] = ok
  }
  return out
}

export async function getOnlineFavList(source: string): Promise<{ list: OnlineFavPlaylist[]; source: OnlineFavSource }> {
  if (!isOnlineFavSource(source)) throw Object.assign(new Error(`不支持在线收藏来源: ${source}`), { statusCode: 400 })
  const list = source === 'wy' ? await wyList() : await txList()
  return { list, source }
}
