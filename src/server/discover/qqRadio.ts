/**
 * QQ 音乐「个性电台」（猜你喜欢，id=99）后端适配（第二梯队）。
 *
 * 事实来源（2026-12-22 平板 sp1099x QQ音乐 21.0.7.8 已登录账号实测，非推测）：
 *   - App 真实走的是 https://u6.y.qq.com/cgi-bin/musics.fcg?cgiKey=music.radioProxy.MbTrackRadioSvr.get_radio_track
 *     （请求体两层 zlib，comm 里带设备指纹 QIMEI36/M-Value + 登录 uid/sid）。私有 comp 加密，复刻不了。
 *   - 同一份业务数据在通用的 POST https://u.y.qq.com/cgi-bin/musicu.fcg 上可用：
 *       {"comm": {...}, "req_0": {"module":"music.radioProxy.MbTrackRadioSvr",
 *                                 "method":"get_radio_track","param":{id:99,num:3,from:2,scene:0,song_ids:[]}}}
 *     返回 req_0.code=0, req_0.data.tracks[]，字段与 tx 搜索一致（mid/name/id/singer/album/file/interval...）。
 *
 * 实测认证规则（矩阵测出来的，别凭猜）：
 *   - **必须**在 comm 里给出非 0 的 uid（`ct:11` 移动端 comm），否则一律 1000 / tracks=null；
 *   - uid 与 Cookie 不匹配也照样出歌，服务端只按 uid 算画像，不校验口令 —— 所以想拿「登录账号的
 *     个性化结果」，必须把账号真实的 uin 放进 comm.uid；
 *   - 只带 Cookie 不填 comm.uid → 1000（tracks 空）；
 *   - `ct:24` 网页 comm → 1000；
 *   - 账号真实 uin 取自平台 Cookie（uin / wxuin，可能带 `o` 前缀，需剥掉）。
 *
 * 归一化口径同 discover/neteaseHeartbeat.ts / miguListenFreely.ts：source='tx'，
 * 并补齐 tx 取链与歌词依赖的原生字段（songId / songmid / strMediaMid / albumMid / types / _types），
 * 这样能直接复用现有全音源取链链路。
 */

import * as store from '../musicAccount/store'
import { httpFetch } from '../../modules/utils/request'
import { buildQualitys } from '@/modules/utils/musicSdk/tx/quality.js'

const MUSICU_URL = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
/** 移动端 comm：ct=11 是实测唯一能出曲的形态（ct=24 网页端一律 1000） */
const MODULE = 'music.radioProxy.MbTrackRadioSvr'
const METHOD = 'get_radio_track'
/** 默认电台 id：99 = 猜你喜欢（个性电台） */
const RADIO_ID = 99
const TIMEOUT = 12000
const UA = 'QQMusic 21000708(android 9)'

export interface QqRadioAccount {
  uin: string
  cookie: string
}

/** 从平台 Cookie 里取登录 uin（qq/wx 登录都认，带 o 前缀的剥掉） */
export function qqUinOfCookie(cookie: string): string {
  const map: Record<string, string> = {}
  for (const part of String(cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) map[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim()
  }
  const raw = String(map.uin || map.wxuin || map.qqmusic_uin || '').trim()
  const digits = raw.replace(/^[oO]/, '')
  return /^\d+$/.test(digits) && digits !== '0' ? digits : ''
}

function formatInterval(sec: number): string {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/**
 * 把 get_radio_track 的 track 归一成播放器可用的 tx 曲目。
 * 字段尽量对齐 tx/songList.js 的 filterListDetail（取链/歌词/收藏都按这套吃）。
 */
export function normalizeQqRadioTrack(raw: any): any | null {
  const mid = String(raw?.mid || raw?.songmid || '').trim()
  const name = String(raw?.title || raw?.name || '').trim()
  if (!mid || !name) return null
  const file = raw?.file || {}
  const album = raw?.album || {}
  const { types, _types } = buildQualitys(file)
  const singers: any[] = Array.isArray(raw?.singer) ? raw.singer : []
  const singer = singers.map((s: any) => String(s?.name || '').trim()).filter(Boolean).join('、') || '未知歌手'
  const firstSingerMid = String(singers[0]?.mid || '')
  const albumMid = String(album.mid || '')
  const img = albumMid && albumMid !== '空'
    ? `https://y.gtimg.cn/music/photo_new/T002R800x800M000${albumMid}.jpg`
    : (firstSingerMid ? `https://y.gtimg.cn/music/photo_new/T001R800x800M000${firstSingerMid}.jpg` : '')
  const songId = Number(raw?.id) || 0
  return {
    singer,
    artistId: firstSingerMid || undefined,
    artistName: String(singers[0]?.name || '') || undefined,
    name,
    albumName: String(album.name || '').trim(),
    albumId: albumMid,
    albumMid,
    source: 'tx',
    interval: formatInterval(raw?.interval),
    songId,
    strMediaMid: String(file.media_mid || mid),
    songmid: mid,
    img,
    types,
    _types,
    typeUrl: {},
    _discoverSource: 'qq_radio',
    meta: { songId: songId ? String(songId) : '', songmid: mid, strMediaMid: String(file.media_mid || mid), albumMid, albumName: String(album.name || '').trim(), picUrl: img },
  }
}

function buildComm(uin: string): Record<string, any> {
  return {
    ct: 11,
    cv: 21000708,
    v: 21000708,
    chid: '73387',
    tmeAppID: 'qqmusic',
    tmeLoginType: '1',
    // 实测字段名是 uid（不是 uin）：comm.uid 缺失/为 0 上游一律回 1000，tracks=null
    uid: uin,
    format: 'json',
    inCharset: 'utf-8',
    outCharset: 'utf-8',
    notice: 0,
  }
}

/**
 * 取 QQ 音乐个性电台曲目。
 * @param o.num   单次取几首（上游上限 5，实测 num=10 也只回 5 首）
 * @param o.from  流派/场景位（0/1/2 各方向，实测同 uid 会出不同批）
 * @param o.scene 场景位（默认 0）
 * @returns 归一化后的 tx 曲目数组
 */
export async function fetchQqRadio(o: {
  uin?: string
  cookie?: string
  num?: number
  from?: number
  scene?: number
} = {}): Promise<any[]> {
  const cookie = o.cookie || store.getCookie('tx') || ''
  const uin = String(o.uin || qqUinOfCookie(cookie) || '').trim()
  if (!/^\d+$/.test(uin) || uin === '0') throw new Error('QQ 音乐个性电台需要先配置 QQ 音乐账号（Cookie 缺 uin）')
  const num = Math.min(Math.max(Number(o.num) || 5, 1), 5)
  const from = Number.isFinite(Number(o.from)) ? Number(o.from) : 2
  const scene = Number.isFinite(Number(o.scene)) ? Number(o.scene) : 0
  const body = {
    comm: buildComm(uin),
    req_0: { module: MODULE, method: METHOD, param: { id: RADIO_ID, num, from, scene, song_ids: [] } },
  }
  const headers: Record<string, string> = { 'User-Agent': UA, 'Content-Type': 'application/json' }
  if (cookie) headers.Cookie = cookie
  const res: any = await (httpFetch(MUSICU_URL, {
    method: 'POST',
    timeout: TIMEOUT,
    headers,
    body: JSON.stringify(body),
  } as any) as any).promise
  let data = res?.body
  if (typeof data === 'string') {
    try { data = JSON.parse(data) } catch { data = {} }
  }
  const node = data?.req_0 || {}
  const code = Number(node?.code)
  if (code !== 0) {
    const hint = code === 1000 ? '（comm.uid 缺失或未登录态）' : (code === 2000 ? '（上游要求签名）' : '')
    throw new Error(`QQ 音乐个性电台返回异常 code=${node?.code ?? data?.code}${hint}`)
  }
  const rawList: any[] = Array.isArray(node?.data?.tracks) ? node.data.tracks : []
  return rawList.map(normalizeQqRadioTrack).filter((t): t is any => t !== null)
}
