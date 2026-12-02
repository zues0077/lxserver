/**
 * 汽水音乐（LX source id：soda）
 *
 * 实测事实（2026-10-25，两次实测，第二次修正了第一次的错误结论）：
 *
 * 1) **搜索：2026-11-22 起 Android 端点失效，改走 PC Web。**
 *    Android `api.qishui.com/luna/search/*` 无论带不带账号 Cookie 都恒回
 *    `{"extra":{"empty_search":1}}`；免签名可用的通道是 `/luna/pc/search/*`
 *    （device_platform=web / channel=pc_web）。playlist/artist/album 各自出 20 条；
 *    track 免签名请求回空 body，签名器在线时走 `/luna/pc/search/track` 拿 20 首，
 *    签名器离线才退回 `/luna/pc/search/all` 的 tracks 组（5~7 首）。
 *    参考实现：github.com/guohuiyuan/music-lib/soda/search.go。
 *
 * 2) **播放：可播，但分两种曲目（这是第二次实测的关键发现）。**
 *    - 正确端点是 `/luna/h5/track_v2`（device_platform=web），它返回 `track_player.video_model`，
 *      里面 `video_list` 给出 medium(65k) / higher(129k) / highest(257k) 三条 m4a 直链；
 *    - **可免费播的曲目（cover / UGC / 部分授权曲）下发完整时长** —— 实测 20 首里 12 首是全长
 *      （例：搁浅(Cover) 曲长 244.8s、流长 244.758s、highest 7.87MB，直链 206 audio/mp4 可拉）；
 *    - **版权受限曲目只下发 30s / 60s 试听**（布拉格广场 / 兰亭序 / 屋顶 / 因为爱情），
 *      这种要整曲就必须走官方 Windows 客户端的签名（x-helios / x-medusa），NAS 做不到；
 *    - 直链 `*.douyinvod.com` 只带 UA 就能拉，**带 Referer: qishui.com 反而 403**。
 *
 * 3) 所以「账号」对汽水的意义：能拿到登录态（Cookie/扫码都支持），
 *    但**会员无损整曲依然卡在签名**上；免费可播曲匿名就能放。
 *    对外文案必须说清「版权试听」与「未实现签名器」两件事，不要让用户以为是网速问题。
 *
 * 4) **2026-11-06 补充实测：电脑端受限曲的根因是「不下发密钥」，与会员身份无关。**
 *    - 手机端 App 播放受限曲时，`track.player_info.video_model.video_list[].encrypt_info.spade_a`
 *      会随流下发（52 字符）；用 `utils/sodaDecrypt.ts` 的 `resolveAudioKey` 可直接解出
 *      32 位 hex AES 密钥。实测 12 首 × 5~6 档全部有效；151.7s 的 CENC 整曲端到端解出
 *      6536 帧 AAC，帧首元素 100% 合法（P-0920 判据）。
 *    - **电脑端三条通道（h5 / seo / 火山 GetPlayInfo）对同一首受限曲只给 60.001s、
 *      `PlayAuth` 长度恒为 0** —— 所以「电脑端解不开」是平台策略（不给电脑端密钥），
 *      不是会员到期、也不是账号没权益。据此，`hintForMissing` / 取流失败文案已同步改准。
 *    - 手机端按 **`vid`**（形如 `v0300fg10000cvdb...`，与数字 `track_id` 是两套 ID）
 *      把 video_model 缓存在本地 `player_info` 表（Room：`mediaId/urlPlayerInfo/expireAt/
 *      videoModelString/videoModelType`），播放走**预取队列**。
 *      → 因此没有「按 track_id 单曲取链」的免签接口；`/luna/track/player` 路径存在，
 *      但裸调返回 `1000006 ERR_REQUEST_FORBIDDEN`（需 mssdk 签名），
 *      `/luna/feed/song-tab` 免签可调但**只下发元数据**（含 `vid` / `bit_rates` /
 *      `playable_range`），不下发 `video_list`。
 *    - 结论：要让 lxserver 播受限曲整曲，终点仍是「让官方 App 自己完成取链」的代理方案，
 *      而不是把手机端凭证移植进电脑端链路。
 */

import { randomUUID } from 'crypto'
import { request } from '../musicAccount/http'
import * as store from '../musicAccount/store'
import * as pending from './pending'
import * as signer from './signer'
import * as sodaProxy from './sodaProxy'
import { registerSodaKey, getSodaKey, resolveAudioKey, isHexKey, sodaTrackIdOf } from '../utils/sodaDecrypt'
import { isEncryptedRemoteStream } from '../utils/streamEncryption'
import { extractSodaKey } from './sodaKey'
import { parseSodaQrc } from '@/utils/lyricMatch'

const SEARCH_UA = 'com.luna.music/100198030 (Linux; U; Android 15; zh_CN_#Hans; ABR-AL80; Build/V417IR;tt-ok/3.12.13.19)'
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'

/**
 * 固定设备指纹：上游 go-music-dl 实测可用的一套（换成随机值会被风控软拒）。
 * 只是搜索用，不涉及登录态，所以不需要跟 Cookie 对齐。
 */
const DEVICE_FINGERPRINT: Record<string, string> = {
  device_platform: 'android',
  os: 'android',
  ssmix: 'a',
  cdid: '46556f98-1720-4248-83da-62b74b60b46a',
  channel: 'xiaomi_8478_64',
  aid: '8478',
  app_name: 'luna',
  version_code: '100198030',
  version_name: '19.8.0',
  manifest_version_code: '100198030',
  update_version_code: '100198030',
  resolution: '1080*1920',
  dpi: '480',
  device_type: 'ABR-AL80',
  device_brand: 'HUAWEI',
  language: 'zh',
  os_api: '35',
  os_version: '15',
  ac: 'wifi',
  device_model: 'ABR-AL80',
  save_power: '0',
  font_size: '1.00',
  luna_first_launch_apk_type: 'normal_apk',
  diversion_channel_name: 'xiaomi_8478_64',
  is_car_play: '0',
  battery: '0.99',
  network_speed: '10156',
  hybrid_version_code: '100198030',
  tz_name: 'Asia/Shanghai',
  tz_offset: '28800',
  luna_register_time: '1784311292',
  package: 'com.luna.music',
  charge: '0',
  luna_apk_type: 'normal_apk',
  output_device_type: 'Phone',
  volume: '1.00',
  brightness: '0.08',
  need_personal_recommend: '1',
  is_teen_mode: '0',
  sim_region: 'cn',
  android_device_type: 'default',
  iid: '2204957404569386',
  device_id: '2204957404565290',
}

const IMAGE_BASE = 'https://p3-luna.douyinpic.com/img/'
/** h5 端点：唯一实测能正常下发 video_list 的取流入口（pc 端恒 200+0 字节） */
const H5_TRACK_API = 'https://api.qishui.com/luna/h5/track_v2'
/**
 * SEO / 分享页端点：与 h5 **不同域名**（beta-luna vs api），免签名、明文。
 *
 * 参考实现：`jiuhunwl/music_jx` 的 `qsmusic.php`、`libresoda` 的 `fetch_seo_track_data`。
 * libresoda 的 `fetch_web_track_v2` 就是 track_v2 一挂（HTTP 失败或解析失败）就退到它，
 * 我们照抄这条兜底链：`api.qishui.com` 抽风/被风控时，这里往往还能取到流。
 */
const SEO_TRACK_API = 'https://beta-luna.douyin.com/luna/h5/seo_track'
/** SEO 端点跟 h5 一样只认「朴素」UA；移动端 UA 实测最稳 */
const SEO_UA = 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36'
/** 账号信息（带 Cookie 可读，无需签名） */
const ME_API = 'https://api.qishui.com/luna/pc/me'

/**
 * 把汽水/抖音的图片节点拼成可直接访问的封面 URL。
 *
 * 关键点：抖音图片 CDN（p3-luna.douyinpic.com）的裸路径（`urls[0]+uri`）会返回
 * 400（{"code":2004,"error":"fail to handle request"}），必须再拼上模板后缀
 * `~{template_prefix}-image.jpeg` 才能出图。否则：
 *   - 浏览器里汽水封面同样加载不出；
 *   - 服务端抓封面失败（fileCache 用裸 https.get 抓取），下载文件既不内嵌封面也不缓存封面。
 * 这是汽水专属问题：其他平台（kw/kg/wy/mg）的封面 CDN 不需要这层转换。
 *
 * 兼容两种节点形态：有 `template_prefix`（封面/头像多为这种）就拼后缀；否则退回裸路径。
 */
function pickImage(node: any): string {
  if (!node) return ''
  const urls: string[] = Array.isArray(node?.urls) ? node.urls : []
  const uri = String(node?.uri || '')
  if (!urls.length || !uri) return ''
  const url = `${urls[0]}${uri}`
  const prefix = String(node?.template_prefix || '').trim()
  return /^tplv-/.test(prefix) ? `${url}~${prefix}-image.jpeg` : url
}

function pickArtists(track: any): string {
  const list: any[] = Array.isArray(track?.artists) ? track.artists : []
  const names = list.map(a => String(a?.name || '').trim()).filter(Boolean)
  return names.join(' / ')
}

function secToInterval(ms: number): string {
  const sec = Math.max(0, Math.round(Number(ms || 0) / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function isSodaId(id: string): boolean {
  return /^\d{10,}$/.test(String(id || '').trim())
}

/** 搜索请求头（Android 通道已失效，保留给对照探测用）。 */
function searchHeaders(cookie?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': SEARCH_UA,
    'content-type': 'application/json; charset=UTF-8',
  }
  const c = String(cookie || '').trim()
  if (c) headers.Cookie = c
  return headers
}

/**
 * 上游把搜索结果判空时的留痕。
 *
 * 2026-11-22 起汽水的 `/luna/search/*`（track / playlist / artist / album / all，连 suggest）
 * 对 Android 指纹统一回 `{"status_info":{…},"extra":{"empty_search":1}}`，没有 result_groups，
 * 带不带账号 Cookie 都一样——不是我们解析坏了，也不是登录态问题，是端点/指纹被上游判匿名。
 * 这里只在真出现空判时打一行，避免正常搜索刷日志。
 */
function warnIfEmptySearch(body: any, what: string): void {
  if (Number(body?.extra?.empty_search) === 1) {
    const logId = body?.status_info?.log_id ? ` log_id=${body.status_info.log_id}` : ''
    console.log(`[汽水] ${what} 被判为空（empty_search=1）：该端点/指纹已失效，不是 Cookie 问题${logId}`)
  }
}

/**
 * 搜索歌曲。
 *
 * 2026-11-23 实测：Android `/luna/search/track` 连账号 Cookie 都恒 empty_search=1；
 * 免签名的 PC Web `/luna/pc/search/track` 返回空 body。两条可用通道：
 *   1) 签名器在线：`/luna/pc/search/track` 带 x-helios / x-medusa，稳定 20 首；
 *   2) 签名器离线：退回 `/luna/pc/search/all`，从 tracks 组取 5~7 首兜底。
 * 搜索本身匿名可用（签名器也不需要账号 Cookie），所以这里**不把 Cookie 送出去**：
 * 既和「账号取链总开关」彻底解耦，也避免把 session 交给局域网签名器。
 * 签名器只影响「歌曲搜索条数」，歌单/歌手/专辑/榜单都不依赖它。
 */
export async function searchSongs(keyword: string, page = 1, pageSize = 20, cookie = ''): Promise<{
  list: any[]
  total: number
  allPage: number
}> {
  // 参数保留是为了兼容调用方；搜索结果不随账号/总开关变化，固定匿名。
  void cookie
  let body: any = null
  const signed = await signedPcTrackSearch(keyword, page, pageSize, '').catch((e: any) => {
    console.log(`[汽水] 签名歌曲搜索失败，退回 all：${e?.message || e}`)
    return null
  })
  if (signed) {
    const groups: any[] = Array.isArray(signed.result_groups) ? signed.result_groups : []
    if (groups.some((g: any) => (g?.data || []).some((it: any) => it?.entity?.track?.id))) body = signed
  }
  if (!body) body = await pcWebSearch('all', keyword, page, pageSize, '')
  const groups: any[] = Array.isArray(body.result_groups) ? body.result_groups : []
  const list: any[] = []
  let hasMore = false
  for (const group of groups) {
    if (group?.has_more) hasMore = true
    for (const item of (group?.data || [])) {
      const track = item?.entity?.track
      if (!track?.id) continue
      const id = String(track.id)
      list.push({
        source: 'soda',
        id,
        songmid: id,
        name: String(track.name || id).trim(),
        singer: pickArtists(track),
        // 汽水有真实艺人实体：带上 artistId 后前端点作者名能直接进歌手主页
        artistId: track.artists?.[0]?.id ? String(track.artists[0].id) : undefined,
        artistName: track.artists?.[0]?.name ? String(track.artists[0].name) : undefined,
        albumName: String(track.album?.name || ''),
        albumId: String(track.album?.id || ''),
        interval: secToInterval(track.duration),
        img: pickImage(track.album?.url_cover),
        types: [
          { type: '128k' },
          { type: '320k' },
          { type: 'flac' },
          { type: 'flac24bit' },
        ],
        _types: {},
        typeUrl: {},
        meta: { trackId: id },
      })
    }
  }

  // 汽水不给总条数，只给 has_more；用「本页是否满 + has_more」推一个够用的 allPage
  const allPage = hasMore ? page + 1 : page
  return { list, total: list.length + (hasMore ? pageSize : 0), allPage }
}

/**
 * 账号信息：`/luna/pc/me` 带 Cookie 就能读，**不需要签名**（2026-10-25 用真实客户端 Cookie 实测）。
 * 返回 my_info 里有 `id / nickname / is_vip / vip_stage`，所以汽水可以做到「在线校验」，
 * 不用像酷我那样只做结构校验。
 *
 * 注意 `is_vip` 只代表会员身份；即使 is_vip=true，受限曲整曲仍要签名器 —— 这是两回事。
 */
export async function getAccountInfo(cookie: string): Promise<{
  ok: boolean
  isVip?: boolean
  nickname?: string
  message?: string
  verified?: 'online' | 'structural'
}> {
  if (!cookie) return { ok: false, verified: 'online', message: '未配置 Cookie' }
  try {
    const resp = await request<any>(`${ME_API}?aid=386088&device_platform=web`, {
      headers: { 'User-Agent': WEB_UA, Cookie: cookie },
      timeout: 12000,
    })
    const body: any = resp.body || {}
    const info: any = body.my_info || {}
    if (!info.id) {
      return { ok: false, verified: 'online', message: 'Cookie 已失效（/luna/pc/me 没有返回账号信息），请重新登录' }
    }
    const isVip = info.is_vip === true
    const stage = String(info.vip_stage || (isVip ? 'vip' : 'free'))
    return {
      ok: true,
      isVip,
      nickname: String(info.nickname || ''),
      verified: 'online',
      message: isVip
        ? `已登录（${stage}），会员身份有效；受限曲整曲仍需签名器`
        : `已登录（${stage}），非会员：受限曲只有 30/60 秒试听`,
    }
  } catch (e: any) {
    return { ok: false, verified: 'structural', message: `登录态校验失败：${e?.message || e}` }
  }
}

/**
 * 取音频直链（实测可用，2026-10-25 修正）。
 *
 * ⚠️ 上一版结论「汽水纯服务端完全取不到流」是**错的**，错在两点：
 *   1) 只测了 6 首恰好都是版权受限的曲子（原版大牌），它们本来就只有试听；
 *   2) 用错了端点 —— `/luna/pc/track_v2` 恒返回 200 + 0 字节，
 *      而 `/luna/h5/track_v2`（device_platform=web）会正常下发 `track_player.video_model`。
 *
 * 现在的事实（实测 20 首「周杰伦」）：
 *   - 可免费播的曲目（cover / UGC / 部分授权曲）→ 下发**完整时长**，
 *     video_list 里按 medium(65k) / higher(129k) / highest(257k) 给三条 m4a 直链；
 *     例：搁浅(Cover) 曲长 244.8s、流长 244.758s、highest 7.87MB。
 *   - 版权受限曲目（布拉格广场 / 兰亭序 / 屋顶 / 因为爱情）→ video_duration 只有 30s 或 60s。
 *   - 直链（v26-luna.douyinvod.com）实测**只带 UA 就能拉**（206 audio/mp4），
 *     反而带 `Referer: qishui.com` 会 403 —— 所以这里不要加 Referer。
 *
 * 也就是说：汽水**不需要签名器也能播一部分**，签名器只影响「会员无损/受限曲整曲」。
 * 因此本函数把「能否播」如实分级，播不了就说清楚是版权试听，而不是报「不支持」。
 */

/** video_list 的 quality → 档位权重 */
const QUALITY_RANK: Record<string, number> = {
  medium: 1,
  higher: 2,
  highest: 3,
  lossless: 4,
}

/** 签名通道返回的 6 档 → LX 音质标签 + 档位权重（实测：lossless 852kbps / hi_res 324kbps） */
const SIGNED_QUALITY: Record<string, { label: string; rank: number }> = {
  medium: { label: '128k', rank: 2 },
  higher: { label: '320k', rank: 3 },
  highest: { label: '320k', rank: 3 },
  spatial: { label: 'atmos', rank: 4 },
  lossless: { label: 'flac', rank: 5 },
  hi_res: { label: 'flac24bit', rank: 6 },
}

/** 请求音质 → 可接受的档位权重 */
const REQUEST_RANK: Record<string, number> = {
  '128k': 2,
  '320k': 3,
  flac: 5,
  flac24bit: 6,
  atmos: 4,
}

/** 发给 LX 的音质标签（LX 只有 128k/320k/flac/flac24bit 四档） */
const QUALITY_LABEL: Record<string, string> = {
  medium: '128k',
  higher: '320k',
  highest: '320k',
  lossless: 'flac',
}

interface SodaVideoItem {
  main_url?: string
  backup_url?: string
  video_meta?: {
    quality?: string
    vtype?: string
    bitrate?: number
    size?: number
    codec_type?: string
  }
  /** 火山 GetPlayInfo 每个码率项可能随带的 CENC 解密密钥（play_auth）；先带出，真正取钥见 grabKeyFromPlayerInfo */
  play_auth?: string
}

/**
 * [汽水解密] GetPlayInfo 是**逐码率项**各带一把钥匙（`PlayInfoList[].PlayAuth`），
 * 所以要按「直链 / 码率」把钥匙归属记下来，选流时按本次选中的那条回查，
 * 避免拿 A 档的钥匙去解 B 档的流（libresoda issue #7 讨论的就是这个对应关系）。
 * 上限保护：只缓存最近若干条，避免长期运行时无界增长。
 */
/**
 * 「这首只有试听」的负缓存。
 *
 * 版权受限曲（布拉格广场 / 兰亭序 / 屋顶 / 因为爱情 …）匿名与账号通道都只给 30/60 秒，
 * 而判定它要跑完「签名器 8s + 加密探测 + h5 12s + seo 12s」，实测一次能吃满 25 秒预算；
 * 换源、重试、按音质档再问一遍，同一首歌能被反复判死四五次，用户看到的就是「点了没反应 / 一直缓冲」。
 *
 * 结论本身在几分钟内不会变（除非签名器刚上线），所以记 5 分钟：命中就立刻按同一句话判失败，
 * 把时间省给换源，也让错误文案保持一致。
 */
const PREVIEW_VERDICT_TTL_MS = 5 * 60 * 1000
const previewVerdictByTrack = new Map<string, { at: number; message: string }>()
/** 最近一次「整曲拿不到、只有试听」的判定，供账号体检/接口展示（不参与逻辑） */
let lastPreviewVerdict: { at: number; trackId: string; message: string } | null = null

function readPreviewVerdict(trackId: string): string | null {
  const hit = previewVerdictByTrack.get(trackId)
  if (!hit) return null
  if (Date.now() - hit.at >= PREVIEW_VERDICT_TTL_MS) {
    previewVerdictByTrack.delete(trackId)
    return null
  }
  return hit.message
}

function rememberPreviewVerdict(trackId: string, message: string): void {
  if (previewVerdictByTrack.size > 300) {
    const cutoff = Date.now() - PREVIEW_VERDICT_TTL_MS
    for (const [k, v] of previewVerdictByTrack) if (v.at <= cutoff) previewVerdictByTrack.delete(k)
    if (previewVerdictByTrack.size > 300) previewVerdictByTrack.clear()
  }
  previewVerdictByTrack.set(trackId, { at: Date.now(), message })
  lastPreviewVerdict = { at: Date.now(), trackId, message }
}

/**
 * [R75-3] 供取链出口门禁（server.ts）记录「试听片段」判定（R75-1 时长校验命中的曲子）。
 * 记入后 5 分钟内同曲取链直接按同一句话判失败，把时间让给换源——
 * 否则同一首试听曲要反复跑完「取链 → ffprobe → 换源」整条链才能落到换源结果。
 */
export function noteSodaPreviewVerdict(songInfo: any, message: string): void {
  const trackId = sodaTrackIdOf(songInfo)
  if (!isSodaId(trackId)) return
  rememberPreviewVerdict(trackId, message)
}

/**
 * 汽水账号体检结论（只读，供 `/api/music/accounts` 之类接口展示）。
 * 返回 null 表示最近没有出现过「只有试听」的判定。
 */
export function getSodaEntitlementVerdict(): { at: number; trackId: string; level: 'preview'; message: string } | null {
  if (!lastPreviewVerdict) return null
  if (Date.now() - lastPreviewVerdict.at > 6 * 3600_000) return null
  return { ...lastPreviewVerdict, level: 'preview' }
}


const streamKeyByUrl = new Map<string, string>()
const streamKeyByBitrate = new Map<string, string>()
const MAX_STREAM_KEY_ENTRIES = 600

function rememberStreamKey(url: string, bitrateKbps: number, key: string): void {
  if (streamKeyByUrl.size >= MAX_STREAM_KEY_ENTRIES) {
    streamKeyByUrl.clear()
    streamKeyByBitrate.clear()
  }
  if (url) streamKeyByUrl.set(url, key)
  if (bitrateKbps > 0) streamKeyByBitrate.set(String(bitrateKbps), key)
}

/** 按直链优先、码率次之查出该条流的密钥；查不到返回空串（调用方再走全局兜底）。 */
function sodaKeyForStream(url: string, bitrate?: number): string {
  if (url) {
    const direct = streamKeyByUrl.get(url)
    if (direct) return direct
  }
  const kbps = Math.round(toNumber(bitrate) / 1000)
  return kbps > 0 ? streamKeyByBitrate.get(String(kbps)) || '' : ''
}

/** 一条取流通道取回来的东西：原始响应 + 候选流 + 时长信息 */

export interface PlainFetch {
  tag: string
  parsed: any
  items: SodaVideoItem[]
  /** 实际下发的流时长（秒） */
  streamDuration: number
  /** 元数据里的整曲时长（秒） */
  trackDuration: number
  /** 元数据里平台声明的试听时长（秒） */
  previewDuration: number
  /** 平台若下发了 play_auth.spade_a，这里给出解出的十六进制密钥 */
  key?: string
}

/**
 * PC 客户端 UA 的**回退值**。实测（2026-10-25）3.7.0 这一套是可用的：
 *   UA = LunaPC/3.7.0(30080000)；query 里 app_name=luna_pc、device_platform=windows、
 *   version_code=30080000、version_name=3.7.0。
 * 用 Android 的 com.luna.music UA 或 3.3.0 版本号，即使签名正确上游也只回 0 字节。
 *
 * 注意：真正发请求时优先用签名器上报的版本（见 resolveAppProfile），
 * 这里只是「签名器没上报 / 老版本签名器」时的兜底。
 */
const DEFAULT_APP_VERSION = '3.7.0'
const DEFAULT_BUILD_ID = '30080000'

/**
 * 解析「这次请求该用哪套版本号」。
 * 优先级：签名器上报的显式字段 → 从签名器上报的 UA 里解析 → 代码内置默认值。
 * 这样客户端大版本升级后，只需签名器更新上报值，服务端无需改代码或重建镜像。
 */
function resolveAppProfile(dev: {
  userAgent?: string
  appVersion?: string
  buildId?: string
} | null): { appVersion: string; buildId: string; userAgent: string } {
  let appVersion = String(dev?.appVersion || '').trim()
  let buildId = String(dev?.buildId || '').trim()
  const reportedUa = String(dev?.userAgent || '').trim()
  const m = reportedUa.match(/LunaPC\/([\d.]+)\((\d+)\)/i)
  if (m) {
    if (!appVersion) appVersion = m[1]
    if (!buildId) buildId = m[2]
  }
  if (!/^\d+\.\d+\.\d+$/.test(appVersion)) appVersion = DEFAULT_APP_VERSION
  if (!/^\d+$/.test(buildId)) buildId = DEFAULT_BUILD_ID
  const userAgent = /^LunaPC\//i.test(reportedUa) ? reportedUa : `LunaPC/${appVersion}(${buildId})`
  return { appVersion, buildId, userAgent }
}

/**
 * 走签名器取「受限曲整曲」。
 *
 * 这条路只有签名器在线时才会被调用：签名器（Windows 侧官方客户端）负责生成
 * x-helios / x-medusa，我们只负责把请求发出去并解析。任何一步不满足就返回 null，
 * 由调用方记进待补清单 —— 绝不让签名器故障变成「播放报错还看不出原因」。
 */
/**
 * [R76] 签名通道选流（纯函数，供单测）：在预算内按码率选档的基础上，**优先选「带解密密钥的档」**。
 *
 * 背景（2026-11-07 任素汐 140 次取链审计 + 坏流 box 解析实验证实）：版权曲直链是 CENC
 * 加密流（stsd=enca），密钥随火山 GetPlayInfo 的 `PlayInfoList[].PlayAuth` **逐码率下发**、
 * 且常只有部分档带钥（第一项常为空，libresoda issue #7「哪把钥匙配哪个文件」）；原逻辑
 * 只按码率盲选 → 选中无钥档 → 返回无钥加密直链，明明别档有钥匙却只能被门禁拦截换源。
 * 策略：宁降一档可播，不选无钥加密流。
 *
 * @param ranked 已按 rank 降序（同 rank 按码率降序）的候选档
 * @param wantRank 请求音质允许的最高 rank
 * @param keyOf 判断某档是否带钥（按 URL/码率回查登记表）
 * @param hasTrackLevelKey 是否存在「档位无关」的钥匙兑底（track_v2 顶层 / 全局登记表）
 * @returns 选中的档 + 是否发生了降档（降档只发生在「预算内全无钥、预算外有钥」时）
 */
export function chooseSignedStream<T extends { meta: { rank: number } }>(
  ranked: T[],
  wantRank: number,
  keyOf: (item: T) => boolean,
  hasTrackLevelKey: boolean,
): { item: T; downgraded: boolean } {
  const budgeted = ranked.filter(x => x.meta.rank <= wantRank)
  const pool = budgeted.length ? budgeted : [ranked[ranked.length - 1]]
  const keyed = pool.filter(keyOf)
  if (keyed.length) return { item: keyed[0], downgraded: false }
  // 有档位无关的钥匙兑底时维持原选（钥匙回读逻辑会给它配上）
  if (hasTrackLevelKey) return { item: pool[0], downgraded: false }
  const keyedAny = ranked.filter(keyOf)
  if (keyedAny.length) return { item: keyedAny[0], downgraded: true }
  return { item: pool[0], downgraded: false }
}

async function trySignedStream(trackId: string, cookie: string, quality = '320k'): Promise<{
  url: string
  quality: string
  via: string
  ext?: string
  key?: string
} | null> {
  if (!signer.isConfigured()) return null
  const st = await signer.status()
  if (!st.online) return null

  const dev = await signer.deviceConfig()
  const profile = resolveAppProfile(dev)
  const params = new URLSearchParams({
    track_id: trackId,
    media_type: 'track',
    aid: '386088',
    app_name: 'luna_pc',
    device_platform: 'windows',
    channel: 'official',
    version_code: profile.buildId,
    version_name: profile.appVersion,
  })
  if (dev?.deviceId) {
    params.set('device_id', dev.deviceId)
    params.set('did', dev.deviceId)
  }
  if (dev?.iid) {
    params.set('iid', dev.iid)
    params.set('install_id', dev.iid)
  }
  if (dev?.fp) params.set('fp', dev.fp)

  const url = `https://api.qishui.com/luna/pc/track_v2?${params.toString()}`
  const baseHeaders: Record<string, string> = { 'User-Agent': profile.userAgent }
  if (cookie) baseHeaders.Cookie = cookie

  let signedHeaders: Record<string, string>
  try {
    signedHeaders = await signer.sign({ url, method: 'GET', headers: baseHeaders })
  } catch (e: any) {
    console.log(`[汽水签名] 签名失败：${e?.message || e}`)
    return null
  }

  const resp = await request<any>(url, {
    headers: { ...baseHeaders, ...signedHeaders },
    timeout: 15000,
  })
  const parsed = parseJsonBody(resp)
  if (!parsed) return null

  const model = parseVideoModel(parsed?.track_player?.video_model)
  const usable = videoItems(model)
  if (!usable.length) return null

  // [汽水解密] 版权曲直链是 CENC 加密流，密钥按参考实现应随 play_auth.spade_a 下发。
  // 实测（2026-10-28，246）track_v2 与 media-player 都不下发密钥，详见 sodaKey.ts 头部注释。
  // 这里保留抓取：一旦平台重新下发，下面这套登记 + fileCache 解密分支就直接可用。
  const hexKey = extractSodaKey(parsed)
  if (hexKey) registerSodaKey(trackId, hexKey)
  // [汽水解密] 第二处盲区：签名通道的 track_player 里可能也有 url_player_info（GetPlayInfo），
  // 其 PlayInfoList[].play_auth 可能带密钥——track_v2 本身不带时从这里兜底。
  await grabKeyFromPlayerInfo(parsed?.track_player, cookie, trackId)

  // 签名 ≠ 有版权：受限曲照样只给 30/60 秒，这里必须拦住，否则播放器会播到一半静音
  if (isPreviewStream({
    tag: 'pc',
    parsed,
    items: usable,
    streamDuration: toNumber(model?.video_duration),
    trackDuration: normalizeDurationSec(parsed?.track?.duration),
    previewDuration: normalizeDurationSec(parsed?.track?.preview?.duration),
  })) return null

  const wantRank = REQUEST_RANK[quality] ?? 3
  // 同权重（higher/highest 都映射到 320k）要按真实码率再排一次，
  // 否则会稳定选中 132k 的 higher，而不是 260k 的 highest —— 这个坑实测踩过。
  const bitrate = (v: SodaVideoItem) => toNumber(v.video_meta?.bitrate)
  const ranked = usable
    .map(v => ({ v, meta: SIGNED_QUALITY[String(v.video_meta?.quality || '')] }))
    .filter(x => x.meta)
    .sort((a, b) => (b.meta!.rank - a.meta!.rank) || (bitrate(b.v) - bitrate(a.v)))
  if (!ranked.length) return null
  // [R76] 带钥档优先：选中的档无钥而其他档有钥时降档换可播（详见 chooseSignedStream 注释）
  const hasTrackLevelKey = Boolean(hexKey || getSodaKey(trackId))
  const keyOf = (x: { v: SodaVideoItem; meta: { label: string; rank: number } }) =>
    Boolean(sodaKeyForStream(String(x.v.main_url || x.v.backup_url), x.v.video_meta?.bitrate))
  const picked = chooseSignedStream(ranked, wantRank, keyOf, hasTrackLevelKey)
  const chosen = picked.item
  if (picked.downgraded) {
    console.log(
      `[汽水签名] 请求音质档无解密密钥，降级到带钥档 ${chosen.v.video_meta?.quality}（R76：宁降档可播，不选无钥加密流）`,
    )
  }

  // [汽水解密] 关键回读：track_v2 本身不带密钥，但 GetPlayInfo（火山 VOD）那条通道带，
  // 且是**逐码率项**各带一把（PlayInfoList[].PlayAuth），所以要按 URL/码率回查本次选中的那条，
  // 不能拿别档的钥匙去解这一档（libresoda issue #7 就是这个「哪把钥匙配哪个文件」）。
  // 最后两级兜底：track_v2 顶层（历史路径）与全局登记表。
  const chosenUrl = String(chosen.v.main_url || chosen.v.backup_url)
  const key = sodaKeyForStream(chosenUrl, chosen.v.video_meta?.bitrate) || hexKey || getSodaKey(trackId) || ''

  console.log(`[汽水签名] ✓ 签名通道取流（${chosen.v.video_meta?.quality} / ${Math.round(toNumber(chosen.v.video_meta?.bitrate) / 1000)}k）${key ? ` [已捕获解密密钥 ${key.slice(0, 6)}…]` : ' [加密流·无密钥→将退回明文]'}`)
  return {
    url: chosenUrl,
    quality: chosen.meta!.label,
    via: `signer:pc_track_v2:${chosen.v.video_meta?.quality || '?'}`,
    ext: String(chosen.v.video_meta?.vtype || 'm4a'),
    key: key || undefined,
  }
}

function toNumber(value: any): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/**
 * 汽水这几个端点的响应体形态不固定：needle 只在 `content-type: application/json`
 * 时自动解析，而汽水时灵时不灵，于是拿到的可能是对象 / 字符串 / Buffer 三种之一。
 * 三种都得兼容，否则会误判成「上游返回非 JSON」。
 */
export function parseJsonBody(resp: any): any {
  const body: any = resp?.body
  if (body && typeof body === 'object' && !Buffer.isBuffer(body)) return body
  const raw = Buffer.isBuffer(body) ? body.toString('utf-8') : String(body || '')
  if (!raw.trim().startsWith('{')) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/** `video_model` 可能是对象、也可能是 JSON 字符串，还有 `"null"` 这种字面量 */
export function parseVideoModel(raw: any): any {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  const text = String(raw).trim()
  if (!text.startsWith('{')) return {}
  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}

/** 汽水的时长字段毫秒 / 秒混着用，>1000 一律按毫秒折算 */
function normalizeDurationSec(value: any): number {
  const n = toNumber(value)
  if (n <= 0) return 0
  return n > 1000 ? n / 1000 : n
}

/** 从 video_model 里挑出真正能用的候选流 */
export function videoItems(model: any): SodaVideoItem[] {
  const list: SodaVideoItem[] = Array.isArray(model?.video_list) ? model.video_list : []
  return list.filter(v => String(v?.main_url || '').startsWith('http') || String(v?.backup_url || '').startsWith('http'))
}

/**
 * 解析分支②：`url_player_info` 是火山 VOD `GetPlayInfo` 的**已签名地址**，
 * 要再 GET 一次才能拿到 `Result.Data.PlayInfoList[]`（字段名是 PascalCase，
 * 与 `video_list` 的 snake_case 完全不同，所以必须单独映射一次）。
 *
 * 这条分支是原实现的盲区：上游只给 `url_player_info` 的曲目会被误报成
 * 「未返回可用音频流」。
 */
async function fetchPlayerInfo(player: any, cookie: string): Promise<{ items: SodaVideoItem[]; duration: number }> {
  const infoUrl = String(player?.url_player_info || '').trim()
  if (!infoUrl.startsWith('http')) return { items: [], duration: 0 }

  const info = parseJsonBody(await request<any>(infoUrl, {
    headers: { 'User-Agent': SEO_UA, ...(cookie ? { Cookie: cookie } : {}) },
    timeout: 15000,
  }))
  const list: any[] = info?.Result?.Data?.PlayInfoList ?? info?.result?.data?.play_info_list ?? []
  const withDuration = list.find((it: any) => toNumber(it?.Duration) > 0)
  return {
    items: mapPlayerInfoItems(list),
    duration: withDuration ? normalizeDurationSec(withDuration.Duration) : 0,
  }
}

/**
 * [汽水解密] 从「火山 VOD `GetPlayInfo`」响应里抠解密密钥（第二处盲区）。
 *
 * 实测（2026-10-28，246）`/luna/pc/track_v2` 与 `/luna/h5/track_v2` 都不下发 `play_auth`，
 * 但参考实现 libresoda 的密钥还可能藏在 `url_player_info`（即 GetPlayInfo）的
 * `Result.Data.PlayInfoList[].play_auth` 里——原 `fetchPlayerInfo` 只取了直链、把 play_auth 整个丢了。
 *
 * 这里补齐：解析 GetPlayInfo 后**逐项**读 `PlayInfoList[].PlayAuth`（base64 spade），
 * 每项各自推导密钥并按「直链 / 码率」登记，再 `registerSodaKey` 记一份兜底。
 *
 * ⚠️ 实测（2026-10-28 12:31，246）：GetPlayInfo 的第一项 `PlayAuth` 常常是空串，
 * 密钥可能只在某一档（其余为空）——所以不能只读 `[0]`，必须遍历全部项。
 * 而且不同档可能各带一把钥匙，选流时得按码率回查（见 `sodaKeyForStream`）。
 */
async function grabKeyFromPlayerInfo(player: any, cookie: string, trackId: string): Promise<void> {
  const infoUrl = String(player?.url_player_info || '').trim()
  if (!infoUrl.startsWith('http')) return
  try {
    const info = parseJsonBody(await request<any>(infoUrl, {
      headers: { 'User-Agent': SEO_UA, ...(cookie ? { Cookie: cookie } : {}) },
      timeout: 15000,
    }))
    if (!info) return
    const list: any[] = info?.Result?.Data?.PlayInfoList ?? info?.result?.data?.play_info_list ?? []
    let firstKey = ''
    let filled = 0
    for (const it of list) {
      const raw = String(it?.PlayAuth ?? it?.play_auth ?? it?.PlayAuthID ?? '').trim()
      if (!raw) continue
      let candidate = ''
      try {
        candidate = resolveAudioKey({ spade_a: raw }).toLowerCase()
      } catch {
        continue
      }
      if (!isHexKey(candidate)) continue
      rememberStreamKey(
        String(it?.MainPlayUrl ?? it?.main_play_url ?? ''),
        Math.round(toNumber(it?.Bitrate ?? it?.bitrate) / 1000),
        candidate,
      )
      if (!firstKey) firstKey = candidate
      filled += 1
    }
    if (firstKey) {
      registerSodaKey(trackId, firstKey)
      console.log(
        `[汽水解密] 从 GetPlayInfo 捕获到密钥 trackId=${trackId}（${filled}/${list.length} 档，指纹 ${firstKey.slice(0, 6)}…）`,
      )
    } else {
      // 极少数结构（spade_a 嵌在对象里）走旧的深度递归路径，保持兼容
      const legacy = extractSodaKey(info)
      if (legacy) registerSodaKey(trackId, legacy)
    }
  } catch (e: any) {
    console.warn(`[汽水解密] GetPlayInfo 取钥失败（忽略）：${e?.message || e}`)
  }
}

/**
 * 映射火山 VOD 的 `PlayInfoList[]` → 统一的 `SodaVideoItem[]`。
 *
 * 字段是 **PascalCase**（`MainPlayUrl` / `Quality` / `Bitrate` …），
 * 与 `video_list` 的 snake_case 完全对不上，所以只能单独映射一次。
 * 大小写两种写法都认：平台不同版本返回风格不一致，只认一种会随机漏流。
 */
export function mapPlayerInfoItems(list: any[]): SodaVideoItem[] {
  return (Array.isArray(list) ? list : [])
    .map((it: any) => ({
      main_url: String(it?.MainPlayUrl ?? it?.main_play_url ?? ''),
      backup_url: String(it?.BackupPlayUrl ?? it?.backup_play_url ?? ''),
      video_meta: {
        quality: String(it?.Quality ?? it?.quality ?? ''),
        vtype: String(it?.Format ?? it?.format ?? 'm4a'),
        bitrate: toNumber(it?.Bitrate ?? it?.bitrate),
        size: toNumber(it?.Size ?? it?.size),
        codec_type: String(it?.Codec ?? it?.codec ?? ''),
      },
      // [汽水解密] 火山 GetPlayInfo 每个码率项可能随带 play_auth（内含 spade_a 密钥）；
      // 先带出，真正取钥在 grabKeyFromPlayerInfo 里对整个响应跑 extractSodaKey。
      play_auth: String(it?.PlayAuth ?? it?.play_auth ?? '').trim(),
    }))
    .filter(v => String(v.main_url || v.backup_url).startsWith('http'))
}

/**
 * 流是否只是试听片段。
 *
 * 判据两条（口径同 libresoda 的 `sodaDownloadInfoIsPreview`，再加一条平台声明）：
 *   - 平台在 `track.preview.duration` 里**明确给了试听时长** → 流时长与它吻合即试听（最准）；
 *   - 否则退回「流时长明显短于整曲（差 5 秒以上）」。
 */
export function isPreviewStream(fetch: PlainFetch): boolean {
  const { streamDuration, trackDuration, previewDuration } = fetch
  if (streamDuration <= 0) return false
  if (previewDuration > 0 && Math.abs(streamDuration - previewDuration) <= 1.5) return true
  if (trackDuration <= 0) return false
  return streamDuration + 5 < trackDuration
}

/** 请求音质 → 明文通道可接受的最高档位权重（原实现恒为 3，等于无视用户选的音质） */
const PLAIN_REQUEST_RANK: Record<string, number> = {
  '128k': 1,
  '320k': 3,
  atmos: 3,
  flac: 4,
  flac24bit: 4,
}

/** 明文通道：从候选流里挑一条最合适的（按请求音质封顶，再按真实码率排序） */
export function chooseStream(items: SodaVideoItem[], quality: string): SodaVideoItem | null {
  if (!items.length) return null
  const wantRank = PLAIN_REQUEST_RANK[quality] ?? 3
  const rankOf = (v: SodaVideoItem) => QUALITY_RANK[String(v?.video_meta?.quality || '')] || 1
  const sorted = [...items].sort((a, b) => toNumber(b?.video_meta?.bitrate) - toNumber(a?.video_meta?.bitrate))
  return sorted.find(v => rankOf(v) <= wantRank) || sorted[sorted.length - 1]
}

/** 明文通道①：`api.qishui.com/luna/h5/track_v2`（原主路径） */
async function fetchH5Track(trackId: string, cookie: string): Promise<PlainFetch | null> {
  const params = new URLSearchParams({
    track_id: trackId,
    media_type: 'track',
    aid: '386088',
    device_platform: 'web',
    channel: 'pc_web',
  })
  // 注意：不要带 Referer，douyinvod 见到 qishui 域来源会 403；取流接口本身也不挑 Referer
  const parsed = parseJsonBody(await request<any>(`${H5_TRACK_API}?${params.toString()}`, {
    headers: { 'User-Agent': WEB_UA, ...(cookie ? { Cookie: cookie } : {}) },
    timeout: 15000,
  }))
  if (!parsed) return null
  return completePlainFetch(shapePlainFetch('h5', parsed), cookie, trackId)
}

/**
 * 明文通道②：`beta-luna.douyin.com/luna/h5/seo_track`（新增兜底）。
 *
 * 价值在两处，缺一不可：
 *   - **换域名**：`api.qishui.com` 抽风 / 被风控时，这里往往还能取到流；
 *   - **换解析分支**：SEO 端点除了 `video_model`，还会给 `url_player_info`
 *     （火山 VOD 的 GetPlayInfo 已签名地址），而 h5 端点基本只给 `video_model`。
 *
 * 需要签名器才能播的会员曲，这里拿到的同样是试听片段 —— 所以它解决的是
 * 「取不到流」，不是「拿不到无损」。
 */
async function fetchSeoTrack(trackId: string, cookie: string): Promise<PlainFetch | null> {
  const url = `${SEO_TRACK_API}?${new URLSearchParams({ track_id: trackId, device_platform: 'web' }).toString()}`
  const parsed = parseJsonBody(await request<any>(url, {
    headers: {
      'User-Agent': SEO_UA,
      'X-Requested-With': 'XMLHttpRequest',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    timeout: 15000,
  }))
  if (!parsed) return null
  return completePlainFetch(shapePlainFetch('seo', parsed), cookie, trackId)
}

/**
 * 把一条通道的原始响应整理成统一结构（**纯函数，不联网**）。
 *
 * 曲目元数据的挂载点两个端点不一样：h5 在 `track` 下，SEO 在 `seo_track.track` 下，
 * 所以两个都要认 —— 只认一个的话，另一条通道取回来的时长全是 0，
 * 试听判定就直接失效了。
 */
export function shapePlainFetch(tag: string, parsed: any): PlainFetch {
  const player: any = parsed?.track_player || {}
  const track: any = parsed?.track?.id ? parsed.track : (parsed?.seo_track?.track || parsed?.track || {})
  const model = parseVideoModel(player.video_model)
  const hexKey = extractSodaKey(parsed)

  return {
    tag,
    parsed,
    items: videoItems(model),
    streamDuration: normalizeDurationSec(model.video_duration),
    trackDuration: normalizeDurationSec(track?.duration),
    previewDuration: normalizeDurationSec(track?.preview?.duration),
    key: hexKey || undefined,
  }
}

/** 补齐火山 VOD 分支（需要联网）+ 把密钥登记进进程内登记表 */
async function completePlainFetch(fetch: PlainFetch, cookie: string, trackId: string): Promise<PlainFetch> {
  if (!fetch.items.length) {
    const got = await fetchPlayerInfo(fetch.parsed?.track_player, cookie)
    fetch.items = got.items
    if (!fetch.streamDuration) fetch.streamDuration = got.duration
  }
  // [汽水解密] 平台一旦重新下发 play_auth.spade_a，这里就登记，
  // fileCache 的解密分支随即生效（见 sodaKey.ts 头部的实测结论）。
  if (fetch.key) registerSodaKey(trackId, fetch.key)
  // 第二处盲区：track_v2 / media-player 都不带 play_auth，但火山 GetPlayInfo
  // （url_player_info）的 `PlayInfoList[].play_auth` 可能带。即便 video_list 已经取到直链，
  // 也照样探一次 GetPlayInfo 取钥（密钥和直链可以来自不同地方）。
  await grabKeyFromPlayerInfo(fetch.parsed?.track_player, cookie, trackId)
  return fetch
}

/**
 * 取链代理通道（sodaProxy）：手机端 App 自己签名取链，每档都带 `spade_a`。
 *
 * 与另外三条通道的区别：签名器/明文通道拿到的受限曲只有 60 秒试听且**没有密钥**，
 * 而代理返回的是手机端 video_model，既有整曲直链也有密钥 —— 所以它是**唯一**能
 * 让受限曲也整曲播放的通道（解密仍走 sodaKey 现成管线）。
 *
 * 这里只走 `fast=1`（查设备上的播放队列缓存，实测 1~7 秒）。慢路径要 60~90 秒，
 * 由 `warmUp()` 在后台跑，下次点同一首就能命中 —— 见 getAudioUrl 末尾的失败分支。
 */
async function tryProxyStream(trackId: string, songInfo: any, quality: string): Promise<{
  url: string
  quality: string
  via: string
  ext: string
  key?: string
} | null> {
  if (!sodaProxy.isConfigured()) return null
  // 先过探活（60 秒缓存）：设备/服务挂掉时不必每首歌都白等 9 秒超时
  const st = await sodaProxy.status().catch(() => null)
  if (!st?.online) return null
  const name = String(songInfo?.name || songInfo?.title || '')
  const res = await sodaProxy.resolveStreams(trackId, { name, fast: true }).catch(() => null)
  if (!res?.ok || !res.streams.length) return null

  // 复用明文通道的选择器：代理返回的档位与 video_list 同构（quality/bitrate/size）
  const items: SodaVideoItem[] = res.streams.map(s => ({
    main_url: s.mainUrl,
    video_meta: { quality: s.quality, bitrate: s.bitrate, size: s.size, vtype: s.vtype || 'm4a' },
  }))
  const chosen = chooseStream(items, quality)
  if (!chosen) return null
  const hit = res.streams.find(s => s.mainUrl === chosen.main_url)
  if (!hit) return null

  const bitrate = Math.round(hit.bitrate / 1000)
  return {
    url: hit.mainUrl,
    quality: SIGNED_QUALITY[hit.quality]?.label || QUALITY_LABEL[hit.quality] || '320k',
    via: `proxy:${hit.quality || '?'}(${bitrate}k)`,
    ext: String(hit.vtype || 'm4a'),
    key: hit.spadeA || undefined,
  }
}

type PlainOutcome =
  | { ok: true; url: string; quality: string; via: string; ext: string; key?: string }
  | { ok: false; reason: 'preview'; seconds: number; full: number; url: string; quality: string; via: string; ext: string; key?: string }
  | { ok: false; reason: 'no-stream' }

/**
 * 免签名明文取流：h5 优先，SEO 兜底。
 *
 * 两条通道不是「谁更好」的关系，而是**互为备份** —— 域名不同、解析分支互补，
 * 一条挂了另一条大概率还在。所以 h5 取不到流 / 只拿到试听时，
 * **必须再试一次 SEO**，而不是直接抛错（原实现就在这里直接报错了）。
 */
async function resolvePlainStream(trackId: string, cookie: string, quality: string): Promise<PlainOutcome> {
  const fetchers: Array<() => Promise<PlainFetch | null>> = [
    () => fetchH5Track(trackId, cookie),
    () => fetchSeoTrack(trackId, cookie),
  ]
  let preview: { seconds: number; full: number; url: string; quality: string; via: string; ext: string; key?: string } | null = null

  for (const run of fetchers) {
    const got = await run().catch(() => null)
    if (!got) continue
    const chosen = chooseStream(got.items, quality)
    if (!chosen) continue
    if (isPreviewStream(got)) {
      // 记住第一条通道看到的试听信息（含直链）：两条都只给试听时，用它做「允许试听」候选
      if (!preview) preview = {
        seconds: Math.round(got.streamDuration),
        full: Math.round(got.trackDuration),
        url: String(chosen.main_url || chosen.backup_url),
        quality: QUALITY_LABEL[String(chosen.video_meta?.quality || '')] || '320k',
        via: `${got.tag}:preview(${Math.round(toNumber(chosen.video_meta?.bitrate) / 1000)}k)`,
        ext: String(chosen.video_meta?.vtype || 'm4a'),
        key: got.key,
      }
      continue
    }
    const bitrate = toNumber(chosen.video_meta?.bitrate)
    return {
      ok: true,
      url: String(chosen.main_url || chosen.backup_url),
      quality: QUALITY_LABEL[String(chosen.video_meta?.quality || '')] || '320k',
      via: `${got.tag}:${chosen.video_meta?.quality || '?'}(${Math.round(bitrate / 1000)}k)`,
      ext: String(chosen.video_meta?.vtype || 'm4a'),
      key: got.key,
    }
  }

  if (preview) return { ok: false, reason: 'preview', seconds: preview.seconds, full: preview.full, url: preview.url, quality: preview.quality, via: preview.via, ext: preview.ext, key: preview.key }
  return { ok: false, reason: 'no-stream' }
}

/**
 * 取音频直链（对外入口）。
 *
 * 通道优先级：**签名器（App，可达无损）→ h5（明文）→ SEO（明文兜底）**。
 * 前两级任一拿到**非试听**流即返回；都只给试听时，抛出的错误里带上诊断提示，
 * 让用户知道「是签名器没配 / 没开」还是「这曲本来就没整曲权益」。
 *
 * @param cookie 账号 Cookie（可不传）。实测匿名即可拿到可播曲的直链；
 *               带 Cookie 时应能多解锁一部分（会员曲整曲仍需客户端签名）。
 */
export async function getAudioUrl(songInfo: any, quality: string, cookie = '', username = ''): Promise<{
  url: string
  quality: string
  via: string
  ext?: string
  key?: string
}> {
  // 从缓存/本地列表点进来的歌，id 会被规范化成 `soda_<纯数字>`（fileCache 索引口径），
  // 而汽水接口只认纯数字。不剥前缀就会稳定报「id 不合法」，表现为
  // 「本地列表里的汽水歌一点就提示搜索音源」。
  const trackId = sodaTrackIdOf(songInfo)
  if (!isSodaId(trackId)) throw new Error(`汽水歌曲 id 不合法（${trackId || '空'}）`)

  // ⓪ 取链代理：唯一能拿到「整曲 + spade_a」的通道（手机端 App 自己签名取链）。
  //    必须排在「仅试听」负缓存之前 —— 后台预热成功后要靠这一步翻身，
  //    否则会一直被 5 分钟前的旧判定挡住，表现为「明明预热好了还是报试听」。
  const proxyName = String(songInfo?.name || songInfo?.title || '')
  const proxied = await tryProxyStream(trackId, songInfo, quality).catch(() => null)
  if (proxied) {
    pending.remove(`soda:${trackId}`)
    previewVerdictByTrack.delete(trackId)
    return proxied
  }

  // 5 分钟内已经判过「只有试听」：直接按同一句话失败，不再把 25 秒重花一遍
  const cachedVerdict = readPreviewVerdict(trackId)
  if (cachedVerdict) {
    console.log(`[汽水取流] 命中「仅试听」判定（5 分钟内），跳过重试直接判失败：${trackId}`)
    throw new Error(cachedVerdict)
  }

  // ① 签名器在线 → App 端点：6 档音质（lossless 852k / hi_res / spatial）。
  //
  // ⚠️ 关键：PC 端点对**版权曲**下发的就是 CENC 加密流，而我们实测平台并不下发
  // `spade_a`（见 sodaKey.ts 头部），也就是拿到手也解不开。以前的做法是「签名通道
  // 成功就直接返回」，结果加密流一路走到 `<audio>` 才炸，表现为「缓存显示成功但没声音」。
  // 现在先探一下：确认加密且无密钥 → **不采纳**，继续走下面的明文通道。
  // 这一条对 UGC / cover 曲尤其有效——它们在明文通道本来就是完整可播的。
  const signed = await trySignedStream(trackId, cookie, quality).catch(() => null)
  if (signed?.key) {
    pending.remove(`soda:${trackId}`)
    previewVerdictByTrack.delete(trackId)
    return signed
  }
  if (signed) {
    const encrypted = await isEncryptedRemoteStream(signed.url).catch(() => false)
    if (!encrypted) {
      pending.remove(`soda:${trackId}`)
      previewVerdictByTrack.delete(trackId)
      return signed
    }
    console.log('[汽水取流] 签名通道返回 CENC 加密流且无密钥 → 退回明文通道')
  }

  // ② 免签名明文通道：h5 优先，SEO 兜底
  const plain = await resolvePlainStream(trackId, cookie, quality)
  if (plain.ok) {
    pending.remove(`soda:${trackId}`)
    previewVerdictByTrack.delete(trackId)
    return {
      url: plain.url,
      quality: plain.quality,
      via: plain.via,
      ext: plain.ext,
      key: plain.key,
    }
  }

  const reason = plain.reason === 'preview' ? 'preview-only' : 'no-stream'
  let msg = plain.reason === 'preview'
    ? `汽水电脑端仅提供 ${plain.seconds} 秒试听（该曲完整 ${plain.full} 秒；平台对电脑端不下发整曲密钥，与会员身份无关），${await hintForMissing(cookie)}`
    : '汽水未返回可用音频流（该曲可能已下架或仅支持客户端播放）'

  // 「允许试听」兜底（2026-11-13 方案）：完整版永远优先 —— 整曲的签名/明文/代理通道
  // 都没命中时，若开关开启，把试听直链**作为候选返回**（via 带 :preview 标记），
  // 交给上层 R75-1 可播性门禁与「换源失败后才投放」的兜底链路处理，不在本层直接定论。
  // 开关关闭时保持原行为：按试听失败抛错。
  if (plain.reason === 'preview') {
    const allowPreview = (() => {
      try { return (globalThis as any).lx?.config?.['soda.allowPreview'] === true } catch { return false }
    })()
    if (allowPreview && plain.url) {
      pending.remove(`soda:${trackId}`)
      previewVerdictByTrack.delete(trackId)
      console.log(`[汽水取流] 试听兜底开启：整曲各通道未命中，返回 ${plain.seconds}s 试听候选（门禁与换源链路继续把关）: ${trackId}`)
      return {
        url: plain.url,
        quality: plain.quality,
        via: `${plain.via}:preview`,
        ext: plain.ext,
        key: plain.key,
      }
    }
  }

  // 配了取链代理就顺手把这首丢到后台预热：慢路径要 60~90 秒，绝不能在这里同步等，
  // 但「等一次、下次秒出」是划算的 —— 用户按提示重试就能拿到整曲。
  if (sodaProxy.isConfigured()) {
    sodaProxy.warmUp(trackId, proxyName)
    msg += '；已在后台通过取链代理预热，约 1 分钟后重新点击可播整曲'
  }
  // 记待补：等签名器在线时自动补，不让用户凭记忆重新找歌
  pending.add(songInfo, reason, msg, username)
  // 只有试听：记 5 分钟，后续同一首直接判失败，把时间让给换源
  if (plain.reason === 'preview') rememberPreviewVerdict(trackId, msg)
  throw new Error(msg)
}

export function hasAccount(): boolean {
  return !!store.getCookie('soda')
}

/** 曲目在平台侧是否属「仅会员可播」 */
function trackRequiresVip(track: any): boolean {
  const info: any = track?.label_info || {}
  return info.only_vip_playable === true || info.only_vip_download === true
}

/** 拿不到整曲时，告诉用户「还差什么」—— 签名器缺了就直说缺签名器 */
async function hintForMissing(cookie: string): Promise<string> {
  const hasSigner = signer.isConfigured()
  if (!hasSigner) return '如需整曲可配置汽水签名器（仅对可免费播的曲目有效，电脑端受限曲仍只有试听）'
  let online = false
  let message = ''
  try {
    const st = await signer.status(true)
    online = !!st?.online
    message = String(st?.message || '')
  } catch (e: any) {
    message = e?.message || String(e)
  }
  if (online) return '签名器模拟的是电脑客户端，而汽水对电脑端不下发整曲密钥（只给 60 秒），与会员身份无关'
  return `签名器已配置但离线（${message || '无法连接'}），请检查 Windows 侧签名器是否启动`
}

/**
 * 取流诊断（口径借 libresoda 的 `check_stream_access`）。
 *
 * 原实现的失败提示只有一句「未返回可用音频流」，用户和排障的人都看不出
 * 到底是**没配签名器 / 签名器离线 / 账号没权益 / 曲子下架**。这里把一次取流
 * 看到的全部信息摊开：拿到的是整曲还是试听、走的是哪条通道、签名链路缺哪一环。
 */
export interface SodaStreamDiagnosis {
  trackId: string
  /** 元数据里的整曲时长（秒） */
  trackDurationSeconds: number
  /** 实际拿到流的时长（秒） */
  streamDurationSeconds: number
  /** 选中流来自哪条通道：`signer` / `h5` / `seo`；一条都没有时为 '' */
  source: string
  /** LX 音质标签 */
  quality: string
  url: string
  isPreview: boolean
  isLossless: boolean
  requiresVip: boolean
  hasCookie: boolean
  /**
   * 账号 Cookie 的在线探测结果：
   *   null  = 没探测（本次请求没带 Cookie）
   *   true  = 登录态有效
   *   false = 已失效
   * 之所以要单独标出来：整曲解密依赖账号（GetPlayInfo 的 PlayAuth 只对登录态下发），
   * Cookie 一过期，所有受限曲都会退化成试听，但表现和「该曲受版权限制」一模一样。
   */
  accountOk: boolean | null
  /** 账号探测的说明（昵称/会员/失效原因），可直接展示 */
  accountMessage: string
  /** 是否配置了签名器地址 */
  hasSigner: boolean
  /** 签名器是否在线 */
  signerOnline: boolean
  /** 签名通道不可用时的具体原因 */
  signerError: string
  /** 是否配置了取链代理地址（sodaProxy） */
  hasProxy: boolean
  /** 取链代理是否在线 */
  proxyOnline: boolean
  /** 取链代理通道的探测结果（可直接展示） */
  proxyMessage: string
  /** 两条明文通道各自的探测结果 */
  channels: Array<{ tag: string; ok: boolean; items: number; streamDuration: number; error: string }>
  /** 人话结论，可直接展示给终端用户 */
  hint: string
}

export async function diagnoseStream(songInfo: any, quality = '320k', cookie = ''): Promise<SodaStreamDiagnosis> {
  const trackId = sodaTrackIdOf(songInfo)
  const report: SodaStreamDiagnosis = {
    trackId,
    trackDurationSeconds: 0,
    streamDurationSeconds: 0,
    source: '',
    quality: '',
    url: '',
    isPreview: false,
    isLossless: false,
    requiresVip: false,
    hasCookie: !!cookie,
    accountOk: null,
    accountMessage: '',
    hasSigner: false,
    signerOnline: false,
    signerError: '',
    hasProxy: false,
    proxyOnline: false,
    proxyMessage: '',
    channels: [],
    hint: '',
  }
  if (!isSodaId(trackId)) {
    report.hint = `汽水歌曲 id 不合法（${trackId || '空'}）`
    return report
  }

  // ⓪ 账号态：`/luna/pc/me` 免签名，一次请求就能判断 Cookie 死活。
  //    必须放在最前面 —— 打通往解密后，整曲链路完全依赖账号 Cookie，
  //    「Cookie 过期」已经成了最常见的整曲失败原因，而它的症状（只有试听）
  //    和「该曲受版权限制」完全一样，不探测就只能给出误导性的结论。
  if (cookie) {
    try {
      const info = await getAccountInfo(cookie)
      report.accountOk = !!info.ok
      report.accountMessage = info.message || ''
    } catch (e: any) {
      report.accountOk = null
      report.accountMessage = `账号探测失败：${e?.message || e}`
    }
  }

  // ① 取链代理（唯一能拿整曲 + 密钥的通道）。诊断口径与 getAudioUrl 一致：
  //    先看它有没有命中，命中就是天花板。
  report.hasProxy = sodaProxy.isConfigured()
  let proxyPick: { url: string; quality: string; ext: string; key?: string } | null = null
  if (report.hasProxy) {
    try {
      const st = await sodaProxy.status(true)
      report.proxyOnline = !!st?.online
      report.proxyMessage = String(st?.message || '')
      if (report.proxyOnline) {
        proxyPick = await tryProxyStream(trackId, songInfo, 'flac24bit')
        report.proxyMessage = proxyPick
          ? '代理队列已命中（整曲 + spade_a 密钥）'
          : '代理在线，但播放队列里没有该曲（需搜索兜底预热，重试可取到）'
      }
    } catch (e: any) {
      report.proxyMessage = `取链代理探测失败：${e?.message || e}`
    }
  }

  // ② 签名链路状态
  report.hasSigner = signer.isConfigured()
  if (!report.hasSigner) {
    report.signerError = '未配置签名器地址（qishui.signerUrl）'
  } else {
    try {
      const st = await signer.status(true)
      report.signerOnline = !!st?.online
      if (!report.signerOnline) report.signerError = String(st?.message || '签名器离线')
    } catch (e: any) {
      report.signerError = `签名器状态查询失败：${e?.message || e}`
    }
  }

  // ② 逐个探明文通道，挑最优（诊断看的是「天花板」，所以不按请求音质封顶）
  const fetchers: Array<{ tag: string; run: () => Promise<PlainFetch | null> }> = [
    { tag: 'h5', run: () => fetchH5Track(trackId, cookie) },
    { tag: 'seo', run: () => fetchSeoTrack(trackId, cookie) },
  ]
  let best: { got: PlainFetch; item: SodaVideoItem } | null = null

  for (const { tag, run } of fetchers) {
    let got: PlainFetch | null = null
    let error = ''
    try {
      got = await run()
    } catch (e: any) {
      error = e?.message || String(e)
    }
    report.channels.push({
      tag,
      ok: !!(got && got.items.length),
      items: got?.items.length ?? 0,
      streamDuration: Math.round(got?.streamDuration ?? 0),
      error: error || (got && got.items.length ? '' : '未解析到候选流'),
    })
    if (!got || !got.items.length) continue
    const item = chooseStream(got.items, 'flac24bit')
    if (!item) continue
    // 整曲优先：只要有一条通道不是试听，就用它
    if (!best || (isPreviewStream(best.got) && !isPreviewStream(got))) best = { got, item }
  }

  // ③ 签名器在线就再探一次 App 端点，确认整曲是否真的拿得到。
  //    但 App 端点对版权曲下发的是 CENC 加密流、且平台不下发密钥（见 sodaKey.ts），
  //    这种「拿到也播不了」。诊断口径必须和 getAudioUrl 一致：判成无效、退回明文通道，
  //    否则 hint 会写「已拿到整曲流（通道 signer）」把用户骗了。
  const signed = report.signerOnline
    ? await trySignedStream(trackId, cookie, quality).catch((e: any) => {
        report.signerError = `App 端点取流失败：${e?.message || e}`
        return null
      })
    : null

  let signedUsable: typeof signed = null
  if (signed?.key) {
    signedUsable = signed
  } else if (signed) {
    const encrypted = await isEncryptedRemoteStream(signed.url).catch(() => false)
    if (!encrypted) signedUsable = signed
    else report.signerError = '签名器返回的是 CENC 加密流且无密钥，浏览器无法播放，已退回明文通道'
  }

  if (proxyPick) {
    // 代理命中就是天花板：整曲 + 密钥，另外三条通道都拿不到这个
    report.source = 'proxy'
    report.quality = proxyPick.quality
    report.url = proxyPick.url
    report.isPreview = false
    report.isLossless = String(proxyPick.quality).startsWith('flac') || proxyPick.ext === 'flac'
    report.trackDurationSeconds = Math.round(best?.got.trackDuration || 0)
    report.streamDurationSeconds = 0
  } else if (signedUsable) {
    report.source = 'signer'
    report.quality = signedUsable.quality
    report.url = signedUsable.url
    report.isPreview = false
    report.isLossless = String(signedUsable.quality).startsWith('flac') || signedUsable.ext === 'flac'
    report.trackDurationSeconds = Math.round(best?.got.trackDuration || 0)
    report.streamDurationSeconds = 0
  } else if (best) {
    report.source = best.got.tag
    report.quality = QUALITY_LABEL[String(best.item.video_meta?.quality || '')] || '320k'
    report.url = String(best.item.main_url || best.item.backup_url)
    report.trackDurationSeconds = Math.round(best.got.trackDuration)
    report.streamDurationSeconds = Math.round(best.got.streamDuration)
    report.isPreview = isPreviewStream(best.got)
    report.isLossless = String(best.item.video_meta?.quality) === 'lossless' || String(best.item.video_meta?.vtype) === 'flac'
  }

  const trackNode = best?.got?.parsed?.track?.id
    ? best.got.parsed.track
    : (best?.got?.parsed?.seo_track?.track || {})
  report.requiresVip = trackRequiresVip(trackNode)

  report.hint = buildHint(report)
  return report
}

/** 诊断结论的人话版（口径同 libresoda `build_hint`） */
export function buildHint(r: SodaStreamDiagnosis): string {
  // 账号失效排在最前：它会让**所有**受限曲退化成试听，症状和「版权限制」一模一样。
  // 若不先判，用户会去折腾签名器/换曲，实际只需重新导一次 Cookie。
  const accountDead = r.accountOk === false
  // accountMessage 本身常常就是「Cookie 已失效（原因）」，直接塞进模板会重复一遍
  // （曾经出过「账号 Cookie 已失效（Cookie 已失效（…））」这种重影，别改回去）
  const accountDetail = r.accountMessage && !/已?失效/.test(r.accountMessage)
    ? `（${r.accountMessage}）`
    : ''

  if (!r.url) {
    if (accountDead) return `账号 Cookie 已失效${accountDetail}，汽水连明文试听流都没返回；请重新从 PC 客户端导出 Cookie`
    if (r.hasProxy && !r.proxyOnline) {
      return `汽水各通道都没解析到播放流，且取链代理不可达（${r.proxyMessage || '未知原因'}）`
    }
    return r.hasSigner && !r.signerOnline
      ? `汽水两条免签名通道都没解析到播放流，且签名器离线（${r.signerError || '未知原因'}）`
      : '汽水两条免签名通道都没解析到播放流，请检查曲目 ID 与网络连通性'
  }
  if (!r.isPreview) {
    if (r.isLossless) return `已拿到整曲无损流（通道 ${r.source}）`
    return `已拿到整曲流（通道 ${r.source}）`
  }
  // 试听片段
  const shown = r.streamDurationSeconds || 0
  if (accountDead) {
    return `账号 Cookie 已失效${accountDetail}，整曲取不到解密密钥，只剩 ${shown} 秒试听；请重新导出 Cookie 后再试`
  }
  if (r.requiresVip && !r.signerOnline) {
    return `该曲整曲仅限会员播放：明文通道只有 ${shown} 秒试听，需「设备指纹 + 签名器」后走 App 端点；${r.signerError || '未配置签名器'}`
  }
  if (r.requiresVip && r.signerOnline) {
    return `签名器在线但仍只拿到 ${shown} 秒试听，通常是签名器与设备指纹不匹配，或该账号对此曲没有整曲权益`
  }
  if (r.hasProxy && r.proxyOnline) {
    return `只拿到 ${shown} 秒试听（整曲 ${r.trackDurationSeconds} 秒）；取链代理在线但队列里还没这首，后台预热完成后重试即可整曲`
  }
  return `只拿到 ${shown} 秒试听片段（整曲 ${r.trackDurationSeconds} 秒），该曲在汽水侧受版权限制`
}

// ===========================================================================
// 歌手 / 专辑搜索与详情（2026-10-28 实测，全部免签名，不需要 Cookie）
//
// 端点清单（参考 libresoda `src/soda/{artist,album,search,mod}.rs` + 实测修正）：
//   搜索  GET /luna/search/artist | /luna/search/album   （Android 指纹，aid 必须覆盖成 386088）
//   详情  GET /luna/pc/artists/{id}[/tracks|/albums]      （PC 公共参数 + LunaPC UA + 三个 x-luna-* 头）
//   专辑  GET /luna/pc/albums/{id}                        （顶层 tracks[] 是曲目）
//
// 坑：
//   - PC 端点 device_id/iid/fp 用同一毫秒时间戳即可（libresoda 的 fallback 做法），不用签名器；
//   - count 不严格生效（要 20 给 50）；翻页用 next_cursor（艺人搜索的是 (page-1)*size，实测可行）；
//   - 同名艺人极多（周杰伦搜出 7 个同名），真身按 count_tracks + count_collected 加权排序；
//   - 汽水曲库比真实小很多（周杰伦真身 count_tracks 只有 9），属平台特性不是 bug。
// ===========================================================================

const PC_ARTIST_UA = 'LunaPC/3.3.0(359450208)'

/** PC 端点公共参数（免签名，device_id/iid/fp 用同一毫秒时间戳） */
function pcCommonParams(): Record<string, string> {
  const now = String(Date.now())
  return {
    aid: '386088',
    app_name: 'luna_pc',
    region: 'cn',
    geo_region: 'cn',
    os_region: 'cn',
    sim_region: '',
    device_id: now,
    cdid: '',
    iid: now,
    version_name: '3.3.0',
    version_code: '30030000',
    channel: 'official',
    build_mode: 'master',
    network_carrier: '',
    ac: 'wifi',
    tz_name: 'Asia/Shanghai',
    resolution: '',
    device_platform: 'windows',
    device_type: 'Windows',
    os_version: 'Windows 11',
    fp: now,
  }
}

/** PC 端点 GET（免签名）：LunaPC UA + 三个 x-luna-* 头；带 cookie 时附登录态 */
async function pcGet(path: string, extra: Record<string, string> = {}, cookie = ''): Promise<any> {
  const params = new URLSearchParams({ ...pcCommonParams(), ...extra })
  const headers: Record<string, string> = {
    'User-Agent': PC_ARTIST_UA,
    'x-luna-background-type': 'foreground',
    'x-luna-is-background-req': '0',
    'x-luna-is-local-user': '1',
  }
  const c = String(cookie || '').trim()
  if (c) headers.Cookie = c
  const resp = await request<any>(`https://api.qishui.com${path}?${params.toString()}`, {
    headers,
    timeout: 15000,
  })
  const body = resp.body ?? null
  warnIfEmptySearch(body, path)
  return body
}

/** Android 搜索通道（已失效：2026-11-22 起恒 empty_search=1，保留仅作对照）。 */
async function androidSearch(searchType: string, keyword: string, page: number, pageSize: number, cookie = ''): Promise<any> {
  const params = new URLSearchParams({
    ...DEVICE_FINGERPRINT,
    q: keyword,
    cursor: String(Math.max(0, (page - 1) * pageSize)),
    count: String(pageSize),
    _rticket: String(Date.now()),
    aid: '386088',
  })
  const resp = await request<any>(`https://api.qishui.com/luna/search/${searchType}?${params.toString()}`, {
    headers: searchHeaders(cookie),
    timeout: 15000,
  })
  const body = resp.body || {}
  warnIfEmptySearch(body, `${searchType} 搜索`)
  return body
}

const PC_WEB_SEARCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

/**
 * PC Web 搜索通道（2026-11-23 实测）。
 *
 * 为什么换掉 Android 通道：`/luna/search/track|playlist|artist|album` 从 11-22 起
 * 无论带不带账号 Cookie 都恒回 `{"extra":{"empty_search":1}}`（Android 指纹 + 386088
 * 被风控判成匿名）。PC Web 的 `/luna/pc/search/*` 走 `device_platform=web` /
 * `channel=pc_web`，不需要 x-helios / x-medusa 签名：
 *   - playlist / artist / album 各自 20 条；
 *   - track 单独请求返回空 body，所以歌曲搜索改用 `all`，从 tracks 组取曲目。
 * 参考实现：github.com/guohuiyuan/music-lib/soda/search.go。
 */
async function pcWebSearch(searchType: string, keyword: string, page: number, pageSize: number, cookie = ''): Promise<any> {
  const params = new URLSearchParams({
    q: keyword,
    cursor: String(Math.max(0, (page - 1) * pageSize)),
    count: String(pageSize),
    search_id: randomUUID(),
    search_method: 'input',
    debug_params: '',
    from_search_id: '',
    search_scene: '',
    aid: '386088',
    device_platform: 'web',
    channel: 'pc_web',
  })
  const headers: Record<string, string> = {
    'User-Agent': PC_WEB_SEARCH_UA,
    Accept: 'application/json',
    Referer: 'https://www.qishui.com/',
  }
  const c = String(cookie || '').trim()
  if (c) headers.Cookie = c
  const resp = await request<any>(`https://api.qishui.com/luna/pc/search/${searchType}?${params.toString()}`, {
    headers,
    timeout: 15000,
  })
  const body = resp.body || {}
  warnIfEmptySearch(body, `${searchType} 搜索`)
  return body
}

/**
 * 签名器通道的 PC 歌曲搜索（2026-11-23 实测 20 首）。
 *
 * 为什么需要签名：`/luna/pc/search/track` 不带 x-helios / x-medusa 时上游回 200 + 空 body，
 * 但同一个 URL 经签名器（官方 Windows 客户端原生组件）签名后能稳定返回 20 条 track。
 * 签名器离线时返回 null，由 searchSongs 退回免签名的 `/luna/pc/search/all`（5~7 首）。
 */
async function signedPcTrackSearch(keyword: string, page: number, pageSize: number, cookie = ''): Promise<any | null> {
  if (!signer.isConfigured()) return null
  const st = await signer.status()
  if (!st.online) return null
  const dev = await signer.deviceConfig()
  const profile = resolveAppProfile(dev)

  const params = new URLSearchParams({
    q: keyword,
    cursor: String(Math.max(0, (page - 1) * pageSize)),
    count: String(pageSize),
    search_id: randomUUID(),
    search_method: 'input',
    aid: '386088',
    app_name: 'luna_pc',
    device_platform: 'windows',
    channel: 'official',
    version_code: profile.buildId,
    version_name: profile.appVersion,
  })
  if (dev?.deviceId) {
    params.set('device_id', dev.deviceId)
    params.set('did', dev.deviceId)
  }
  if (dev?.iid) {
    params.set('iid', dev.iid)
    params.set('install_id', dev.iid)
  }
  if (dev?.fp) params.set('fp', dev.fp)

  const url = `https://api.qishui.com/luna/pc/search/track?${params.toString()}`
  const baseHeaders: Record<string, string> = { 'User-Agent': profile.userAgent }
  const c = String(cookie || '').trim()
  if (c) baseHeaders.Cookie = c

  const signedHeaders = await signer.sign({ url, method: 'GET', headers: baseHeaders })
  const resp = await request<any>(url, {
    headers: { ...baseHeaders, ...signedHeaders },
    timeout: 15000,
  })
  return parseJsonBody(resp)
}

function firstGroup(body: any): any {  const groups: any[] = Array.isArray(body?.result_groups) ? body.result_groups : []
  return groups[0] || {}
}

function imageOf(node: any): string {
  return pickImage(node)
}

/** 歌手搜索。同名艺人按 count_tracks（真身优先）+ count_collected 加权排序。 */
export async function searchSingers(keyword: string, page = 1, pageSize = 20, cookie = ''): Promise<{
  list: any[]
  total: number
  allPage: number
}> {
  void cookie
  const group = firstGroup(await pcWebSearch('artist', keyword, page, pageSize, ''))
  const artists: any[] = (group.data || [])
    .map((item: any) => item?.entity?.artist)
    .filter((a: any) => a?.id)
  // 官方排序里同名 UGC 号经常压过真身：搜「周杰伦」排第一的是「哇欣」（曲目数多），
  // 所以先按「艺人名与关键词的吻合度」分档（完全一致 > 包含 > 其它），档内再按曲目数/收藏数
  const normName = (value: any) => String(value || '').toLowerCase().replace(/[\s\-_·・()（）[\]【】]/g, '')
  const kw = normName(keyword)
  const rankOf = (a: any) => {
    const name = normName(a.name)
    const nameTier = name === kw ? 2 : (kw && (name.includes(kw) || kw.includes(name)) ? 1 : 0)
    return nameTier * 1e15
      + (Number(a.count_tracks) || 0) * 1e6
      + Math.min(Number(a.stats?.count_collected) || 0, 999_999)
  }
  artists.sort((a: any, b: any) => rankOf(b) - rankOf(a))
  const list = artists.map((a: any) => ({
    id: String(a.id),
    name: String(a.name || '').trim(),
    picUrl: imageOf(a.url_avatar),
    alias: [],
    albumSize: Number(a.count_albums) || 0,
    musicSize: Number(a.count_tracks) || 0,
    source: 'soda',
  }))
  const hasMore = !!group.has_more
  return { list, total: list.length + (hasMore ? pageSize : 0), allPage: hasMore ? page + 1 : page }
}

/** 专辑搜索 */
export async function searchAlbums(keyword: string, page = 1, pageSize = 20, cookie = ''): Promise<{
  list: any[]
  total: number
  allPage: number
}> {
  void cookie
  const group = firstGroup(await pcWebSearch('album', keyword, page, pageSize, ''))
  const albums: any[] = (group.data || [])
    .map((item: any) => item?.entity?.album)
    .filter((a: any) => a?.id)
  const list = albums.map((a: any) => ({
    id: String(a.id),
    name: String(a.name || '').trim(),
    picUrl: imageOf(a.url_cover),
    artistName: (Array.isArray(a.artists) ? a.artists : []).map((x: any) => String(x?.name || '').trim()).filter(Boolean).join(' / '),
    artistId: a.artists?.[0]?.id ? String(a.artists[0].id) : '',
    size: Number(a.count_tracks) || 0,
    publishTime: a.release_date ? new Date(Number(a.release_date)).toISOString().slice(0, 10) : '',
    source: 'soda',
  }))
  const hasMore = !!group.has_more
  return { list, total: list.length + (hasMore ? pageSize : 0), allPage: hasMore ? page + 1 : page }
}

/** 把 PC 端点返回的 track 节点转成与 searchSongs 一致的歌曲条目 */
function mapTrackNode(track: any): any {
  if (!track?.id) return null
  const id = String(track.id)
  return {
    source: 'soda',
    id,
    songmid: id,
    name: String(track.name || id).trim(),
    singer: pickArtists(track),
    artistId: track.artists?.[0]?.id ? String(track.artists[0].id) : undefined,
    artistName: track.artists?.[0]?.name ? String(track.artists[0].name) : undefined,
    albumName: String(track.album?.name || ''),
    albumId: String(track.album?.id || ''),
    interval: secToInterval(track.duration),
    img: pickImage(track.album?.url_cover),
    types: [
      { type: '128k' },
      { type: '320k' },
      { type: 'flac' },
      { type: 'flac24bit' },
    ],
    _types: {},
    typeUrl: {},
    meta: { trackId: id },
  }
}

// ---- 歌单 / 排行榜 ----
//
// 汽水的这两个维度与 musicSdk 平台不同，没有「按分类浏览」的官方目录接口：
//   - `/luna/pc/charts`（榜单）与 `/luna/pc/discover/mix`（推荐歌单）**实测已 404 失效**；
//   - 可用的只有关键词搜索 `/luna/search/playlist` 与歌单详情 `/luna/pc/playlist/detail`。
// 因此这里的做法是：用「精选关键词」充当分类标签与榜单，内容全部来自真实歌单。

/** 歌单详情回包里的歌曲在 media_resources[].entity.track_wrapper.track */
function mapMediaResources(body: any): any[] {
  const raw: any[] = Array.isArray(body?.media_resources) ? body.media_resources : []
  return raw
    .map((r: any) => r?.entity?.track_wrapper?.track)
    .filter(Boolean)
    .map(mapTrackNode)
    .filter(Boolean)
}

function mapPlaylistNode(p: any): any {
  // 封面同时给 img 与 picUrl：歌单列表/详情页（songlist_manager.js）只读 item.img / info.img，
  // 而专辑页等读 picUrl；其它 musicSdk 平台 songList 返回的是 img 字段，故 soda 也要给 img，
  // 否则汽水歌单卡片会全部回退成占位图（之前只给了 picUrl，导致歌单页无封面）。
  const cover = imageOf(p.url_cover)
  return {
    id: String(p.id),
    name: String(p.title || '').trim(),
    img: cover,
    picUrl: cover,
    playCount: Number(p.stats?.count_played) || 0,
    desc: String(p.desc || ''),
    author: String(p.owner?.nickname || p.owner?.public_name || ''),
    total: Number(p.count_tracks) || 0,
    source: 'soda',
  }
}

/** 搜歌单（PC Web `/luna/pc/search/playlist`，匿名可用，不依赖账号 Cookie） */
export async function searchPlaylists(keyword: string, page = 1, pageSize = 20, cookie = ''): Promise<{
  list: any[]
  total: number
  allPage: number
}> {
  void cookie
  const group = firstGroup(await pcWebSearch('playlist', keyword, page, pageSize, ''))
  const items: any[] = (group.data || [])
    .map((item: any) => item?.entity?.playlist)
    .filter((p: any) => p?.id)
  const list = items.map(mapPlaylistNode)
  const hasMore = !!group.has_more
  return { list, total: list.length + (hasMore ? pageSize : 0), allPage: hasMore ? page + 1 : page }
}

/** 歌单详情：元信息 + 歌曲列表 */
export async function getPlaylistDetail(playlistId: string, cookie = ''): Promise<any> {
  const id = String(playlistId || '').trim()
  if (!id) throw new Error('缺少歌单 ID')
  const body = await pcGet('/luna/pc/playlist/detail', { playlist_id: id }, cookie)
  const info = body?.playlist
  if (!info?.id) throw new Error('汽水歌单不存在或为私密歌单')
  const list = mapMediaResources(body)
  const cover = imageOf(info.url_cover)
  // 汽水 playlist.count_tracks 会把「已下架/无版权」的条目也算进去，实际 medias 少 1~5 条。
  // 前端按 info.total 显示「共 N 首」，会和列表最后一页对不上；这里以实际返回的曲目数为准。
  const upstreamTotal = Number(info.count_tracks) || list.length
  return {
    info: {
      id: String(info.id),
      name: String(info.title || '').trim(),
      img: cover,
      picUrl: cover,
      desc: String(info.desc || ''),
      author: String(info.owner?.nickname || info.owner?.public_name || ''),
      total: list.length,
      upstreamTotal,
      source: 'soda',
    },
    list,
    total: list.length,
  }
}

/** 歌单分类标签：无官方分类接口，用精选关键词充当（前端渲染为一组标签按钮） */
export const PLAYLIST_TAGS: Array<{ id: string; name: string }> = [
  // 原有 6 个热门词
  { id: '热歌', name: '热歌' },
  { id: '抖音爆款', name: '抖音爆款' },
  { id: '华语', name: '华语' },
  { id: '民谣', name: '民谣' },
  { id: '说唱', name: '说唱' },
  { id: '电子', name: '电子' },
  // 场景 / 心情
  { id: '夜晚', name: '夜晚' },
  { id: '治愈', name: '治愈' },
  { id: '助眠', name: '助眠' },
  { id: '放松', name: '放松' },
  { id: '浪漫', name: '浪漫' },
  { id: '怀旧', name: '怀旧' },
  { id: '睡前', name: '睡前' },
  // 活动 / 场景
  { id: '开车', name: '开车' },
  { id: '健身', name: '健身' },
  { id: '通勤', name: '通勤' },
  { id: '学习', name: '学习' },
  { id: '旅行', name: '旅行' },
  // 曲风 / 语言
  { id: '轻音乐', name: '轻音乐' },
  { id: 'R&B', name: 'R&B' },
  { id: '摇滚', name: '摇滚' },
  { id: '国风', name: '国风' },
  { id: '古典', name: '古典' },
  { id: '粤语', name: '粤语' },
  { id: 'DJ', name: 'DJ' },
  { id: 'K-pop', name: 'K-pop' },
]

export async function getPlaylistTags(): Promise<any> {
  return { tags: [{ name: '精选关键词', list: PLAYLIST_TAGS }], hotTag: PLAYLIST_TAGS[0] }
}

/** 按标签（关键词）取歌单列表 */
export async function getPlaylistList(tagId: string, page = 1, pageSize = 20, cookie = ''): Promise<any> {
  const keyword = String(tagId || '').trim() || '热歌'
  const res = await searchPlaylists(keyword, page, pageSize, cookie)
  return { list: res.list, total: res.total }
}

/** 排行榜：官方 charts 接口已失效，用精选关键词歌单充当榜单（内容真实可播） */
export const SODA_BOARDS: Array<{ id: string; name: string; keyword: string }> = [
  { id: 'soda-hot', name: '汽水热歌榜', keyword: '热歌' },
  { id: 'soda-douyin', name: '抖音爆款榜', keyword: '抖音热门' },
  { id: 'soda-mandarin', name: '华语精选榜', keyword: '华语' },
  { id: 'soda-folk', name: '民谣精选榜', keyword: '民谣' },
  { id: 'soda-rap', name: '说唱精选榜', keyword: '说唱' },
]

/**
 * 榜单 → 歌单 ID 的解析缓存。
 *
 * 为什么需要它：不同关键词在汽水搜出来的**第一个歌单经常是同一个**（最典型的是
 * 「热歌」和「抖音爆款」都命中「2026抖音爆款热歌丨好听到可以单曲循环」），
 * 于是两个榜点进去内容完全一样，用户会以为榜单是坏的。
 *
 * 现在按 SODA_BOARDS 的声明顺序依次解析，并跳过已经被前面榜单占用的歌单 ID，
 * 保证 5 个榜各自指向不同歌单；即使将来某个关键词再次撞车也会自动顺延到下一个。
 * 解析要发 5 次搜索，故缓存 30 分钟。
 */
let boardResolveCache: { at: number; map: Record<string, string> } | null = null
const BOARD_RESOLVE_TTL = 30 * 60 * 1000

/**
 * 从「每个榜搜索到的候选歌单」里挑出互不重复的 ID。
 *
 * 纯函数（无 IO），导出是为了能用固定用例验证「关键词撞车时会不会顺延」。
 */
export function pickDistinctBoards(
  candidates: Array<{ id: string; list: any[] }>,
): Record<string, string> {
  const used = new Set<string>()
  const map: Record<string, string> = {}
  for (const candidate of candidates) {
    const pick = (Array.isArray(candidate.list) ? candidate.list : [])
      .find((item: any) => item?.id && !used.has(String(item.id)))
    if (!pick?.id) continue
    map[candidate.id] = String(pick.id)
    used.add(String(pick.id))
  }
  return map
}

async function resolveBoardPlaylists(force = false, cookie = ''): Promise<Record<string, string>> {
  const now = Date.now()
  if (!force && boardResolveCache && now - boardResolveCache.at < BOARD_RESOLVE_TTL) {
    return boardResolveCache.map
  }
  const candidates: Array<{ id: string; list: any[] }> = []
  for (const board of SODA_BOARDS) {
    try {
      const found = await searchPlaylists(board.keyword, 1, 5, cookie)
      candidates.push({ id: board.id, list: Array.isArray(found?.list) ? found.list : [] })
    } catch (e: any) {
      // 单个榜解析失败不影响其它榜，getBoardSongs 会退回按关键词兜底
      console.log(`[汽水榜单] 解析「${board.name}」失败: ${e?.message || e}`)
    }
  }
  const map = pickDistinctBoards(candidates)
  boardResolveCache = { at: now, map }
  return map
}

export async function getBoards(): Promise<any> {
  return { list: SODA_BOARDS.map(b => ({ bangid: b.id, name: b.name })) }
}

export async function getBoardSongs(boardId: string, cookie = ''): Promise<any> {
  const wanted = String(boardId || '').trim()
  const board = SODA_BOARDS.find(b => b.id === wanted)
  if (board) {
    const map = await resolveBoardPlaylists(false, cookie)
    const playlistId = map[board.id]
    if (playlistId) {
      const detail = await getPlaylistDetail(playlistId, cookie)
      return { list: detail.list, total: detail.list.length, boardName: board.name }
    }
  }
  // 未知 bangid（或该榜解析失败）：退回按关键词取第一个歌单
  const keyword = board?.keyword || wanted || '热歌'
  const found = await searchPlaylists(keyword, 1, 3, cookie)
  const first = found.list[0]
  if (!first?.id) throw new Error(`汽水榜单「${board?.name || boardId}」暂无可播内容`)
  const detail = await getPlaylistDetail(first.id, cookie)
  return { list: detail.list, total: detail.list.length, boardName: board?.name || '' }
}

/** 艺人详情。对齐 extendDetail.getArtistDetail 的返回结构（前端歌手页头部直接渲染）。 */
export async function getArtistDetail(artistId: string, cookie = ''): Promise<any> {
  const body = await pcGet(`/luna/pc/artists/${String(artistId).trim()}`, {}, cookie)
  const info = body?.artist_info
  if (!info?.id) throw new Error('汽水艺人不存在或已下架')
  return {
    source: 'soda',
    id: String(info.id),
    name: String(info.name || '').trim(),
    desc: String(info.artist_profile?.intro || '').trim(),
    avatar: imageOf(info.url_avatar),
    musicSize: Number(info.count_tracks) || 0,
    albumSize: Number(info.count_albums) || 0,
  }
}

/** 艺人单曲。平台固定按 50 条/页下发（count 不严格生效），cursor=(page-1)*size 实测可行。 */
export async function getArtistSongs(artistId: string, page = 1, pageSize = 50, cookie = ''): Promise<{ source: string; list: any[]; total: number }> {
  const body = await pcGet(`/luna/pc/artists/${String(artistId).trim()}/tracks`, {
    cursor: String(Math.max(0, (page - 1) * pageSize)),
    count: String(Math.min(100, Math.max(1, pageSize))),
  }, cookie)
  const list = (Array.isArray(body?.tracks) ? body.tracks : [])
    .map(mapTrackNode)
    .filter(Boolean)
  return { source: 'soda', list, total: list.length + (body?.has_more ? pageSize : 0) }
}

/** 艺人专辑列表 */
export async function getArtistAlbums(artistId: string, page = 1, pageSize = 30, cookie = ''): Promise<{ source: string; list: any[]; total: number }> {
  const body = await pcGet(`/luna/pc/artists/${String(artistId).trim()}/albums`, {
    cursor: String(Math.max(0, (page - 1) * pageSize)),
    count: String(Math.min(100, Math.max(1, pageSize))),
  }, cookie)
  const list = (Array.isArray(body?.albums) ? body.albums : [])
    .filter((a: any) => a?.id)
    .map((a: any) => ({
      id: String(a.id),
      name: String(a.name || '').trim(),
      img: imageOf(a.url_cover),
      singer: (Array.isArray(a.artists) ? a.artists : []).map((x: any) => String(x?.name || '').trim()).filter(Boolean).join(' / '),
      publishTime: a.release_date ? new Date(Number(a.release_date)).toISOString().slice(0, 10) : '',
      total: Number(a.count_tracks) || 0,
      source: 'soda',
    }))
  return { source: 'soda', list, total: list.length + (body?.has_more ? pageSize : 0) }
}

/** 专辑详情 + 曲目列表（顶层 tracks[]） */
export async function getAlbumSongs(albumId: string, cookie = ''): Promise<any> {
  const body = await pcGet(`/luna/pc/albums/${String(albumId).trim()}`, {}, cookie)
  const info = body?.album_info
  if (!info?.id) throw new Error('汽水专辑不存在或已下架')
  const list = (Array.isArray(body?.tracks) ? body.tracks : [])
    .map(mapTrackNode)
    .filter(Boolean)
  return {
    source: 'soda',
    list,
    total: Number(info.count_tracks) || list.length,
    name: String(info.name || '').trim(),
    artistName: (Array.isArray(info.artists) ? info.artists : []).map((x: any) => String(x?.name || '').trim()).filter(Boolean).join(' / '),
    desc: String(info.company || '').trim(),
    img: imageOf(info.url_cover),
    picUrl: imageOf(info.url_cover),
    source_id: String(info.id),
  }
}

/* ============================ 歌词 ============================ */

/** 汽水逐字歌词解析见 @/utils/lyricMatch（纯函数，可单测） */
export { parseSodaQrc } from '@/utils/lyricMatch'

/**
 * 取汽水曲目的在线歌词。h5 端点拿不到就退 SEO 端点（与取流同一条兜底思路）。
 *
 * 注意：这里刻意不走 `fetchH5Track` —— 那个函数会顺带补 `track_player`
 * （需要额外请求 + 登记密钥），只为歌词没必要。
 */
export async function getTrackLyric(trackId: string, cookie = ''): Promise<{ lyric: string; lxlyric: string } | null> {
  const id = sodaTrackIdOf({ songmid: String(trackId || '') }) || String(trackId || '').trim()
  if (!id) return null
  const read = (node: any) => {
    const content = String(node?.lyric?.content || '')
    return content ? parseSodaQrc(content) : null
  }
  try {
    const params = new URLSearchParams({
      track_id: id,
      media_type: 'track',
      aid: '386088',
      device_platform: 'web',
      channel: 'pc_web',
    })
    const parsed = parseJsonBody(await request<any>(`${H5_TRACK_API}?${params.toString()}`, {
      headers: { 'User-Agent': WEB_UA, ...(cookie ? { Cookie: cookie } : {}) },
      timeout: 12000,
    }))
    const hit = read(parsed)
    if (hit && hit.lyric) return hit
  } catch { /* 落到 SEO 端点 */ }
  try {
    const url = `${SEO_TRACK_API}?${new URLSearchParams({ track_id: id, device_platform: 'web' }).toString()}`
    const parsed = parseJsonBody(await request<any>(url, {
      headers: {
        'User-Agent': SEO_UA,
        'X-Requested-With': 'XMLHttpRequest',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      timeout: 12000,
    }))
    return read(parsed)
  } catch {
    return null
  }
}
