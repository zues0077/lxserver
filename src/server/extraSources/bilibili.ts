/**
 * Bilibili 音频源（LX source id：bili）
 *
 * 为什么单独放在 extraSources 而不是 musicSdk：
 *   musicSdk 会被上游 lx-music 的新版本整体覆盖（见 src/modules/utils/musicSDK1.md），
 *   所以「额外平台」一律走本目录，只在 server.ts 的路由口插入一次分发。
 *
 * 实测结论（2026-10-25，本机直连 api.bilibili.com 全部 200）：
 *   - 搜索不需要 Cookie：/x/web-interface/search/type 匿名可搜。
 *   - 取流用 /x/player/playurl：普通 6 档 fnval=80，大会员 fnval=4048（含 Hi-Res / 杜比）。
 *   - 音频地址实测**不带 Referer 也能拉**（mcdn 节点返回 200，2.7MB），
 *     但仍统一带 Referer + UA，避免换到会校验来源的 CDN 节点时突然 403。
 *   - 音质档位与 LX 的对应（B站按 audio id 区分，不是按码率）：
 *       30251 = Hi-Res FLAC → flac24bit
 *       30250 = 杜比全景声   → flac（LX 没有 dolby 档，用 flac 承载，via 里写明）
 *       30280 = 192k         → 320k（LX 无 192k 档，就近归入 320k，via 里标明真实码率）
 *       30232 = 132k         → 128k
 *       30216 = 64k          → 128k
 *
 * 账号（Cookie）带来的增益：大会员解锁 Hi-Res FLAC / 杜比；非会员只有 192k 及以下。
 */

import { createHash } from 'node:crypto'
import { request, extFromUrl } from '../musicAccount/http'
import * as store from '../musicAccount/store'
import { runWithConcurrency } from '../utils/concurrency'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const REFERER = 'https://www.bilibili.com/'
const BASE_HEADERS = { 'User-Agent': UA, Referer: REFERER }

const SEARCH_API = 'https://api.bilibili.com/x/web-interface/search/type'
const PAGELIST_API = 'https://api.bilibili.com/x/player/pagelist'
const PLAYURL_API = 'https://api.bilibili.com/x/player/playurl'
const NAV_API = 'https://api.bilibili.com/x/web-interface/nav'
const FINGER_API = 'https://api.bilibili.com/x/frontend/finger/spi'

/**
 * 匿名 buvid3 / buvid4。
 *
 * 实测（2026-10-25）：不带它请求搜索接口一律 **HTTP 412 风控页**（HTML），
 * 只带 UA+Referer 也不够 —— 这是 B 站对「无指纹客户端」的硬拦截。
 * 从官方 finger/spi 接口取一对匿名指纹缓存起来即可，无需用户登录。
 */
let anonFingerprint: { at: number; cookie: string } | null = null
const FINGER_TTL = 12 * 60 * 60 * 1000

async function anonymousCookie(): Promise<string> {
  if (anonFingerprint && Date.now() - anonFingerprint.at < FINGER_TTL) return anonFingerprint.cookie
  try {
    const resp = await request<any>(FINGER_API, { headers: BASE_HEADERS, timeout: 10000 })
    const b3 = String(resp.body?.data?.b_3 || '')
    const b4 = String(resp.body?.data?.b_4 || '')
    const cookie = b3 ? `buvid3=${b3}${b4 ? `; buvid4=${b4}` : ''}` : ''
    if (cookie) anonFingerprint = { at: Date.now(), cookie }
    return cookie
  } catch {
    return ''
  }
}

/** 合并「匿名指纹 + 账号 Cookie」，账号同名项优先 */
function mergeCookie(anon: string, account: string): string {
  const map: Record<string, string> = {}
  for (const part of `${anon}; ${account}`.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k && v) map[k] = v
  }
  return Object.keys(map).map(k => `${k}=${map[k]}`).join('; ')
}

async function headersWithCookie(account: string): Promise<Record<string, string>> {
  const anon = await anonymousCookie()
  const cookie = mergeCookie(anon, account)
  return cookie ? { ...BASE_HEADERS, Cookie: cookie } : { ...BASE_HEADERS }
}

/** LX 音质 → 可接受的 B 站音频档位（rank 越大越好） */
const QUALITY_RANK: Record<string, number> = {
  '128k': 2,
  '320k': 3,
  flac: 4,
  flac24bit: 5,
  atmos: 5,
}

interface AudioTier {
  id: number
  rank: number
  /** 回报给 LX 的音质标签 */
  quality: string
  /** 真实档位说明，写进 via 便于排查 */
  label: string
}

const TIERS: AudioTier[] = [
  { id: 30216, rank: 1, quality: '128k', label: '64k' },
  { id: 30232, rank: 2, quality: '128k', label: '132k' },
  { id: 30280, rank: 3, quality: '320k', label: '192k' },
  { id: 30250, rank: 4, quality: 'flac', label: 'dolby' },
  { id: 30251, rank: 5, quality: 'flac24bit', label: 'hires' },
]

/** 大会员状态缓存，避免每首歌都打一次 nav */
let vipCache: { at: number; isVip: boolean; nickname: string } | null = null
const VIP_TTL = 10 * 60 * 1000

function decodeEntities(text: string): string {
  return String(text || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim()
}

function normalizeCover(pic: string): string {
  const raw = String(pic || '').trim()
  if (!raw) return ''
  if (raw.startsWith('//')) return `https:${raw}`
  return raw
}

/** mm:ss → 秒 */
function durationToSec(raw: any): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw)
  const text = String(raw || '').trim()
  const parts = text.split(':').map(n => Number(n))
  if (!parts.length || parts.some(n => !Number.isFinite(n))) return 0
  return parts.reduce((acc, n) => acc * 60 + n, 0)
}

function secToInterval(sec: number): string {
  if (!sec || sec < 0) return '00:00'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/** 从 songInfo 里取 bvid / cid（id 形如 `BV1xx|12345` 或纯 bvid） */
function pickIds(songInfo: any): { bvid: string; cid: string } {
  const rawId = String(songInfo?.meta?.bvid && !songInfo?.cid
    ? songInfo?.meta?.bvid
    : songInfo?.id ?? songInfo?.songmid ?? songInfo?.meta?.bvid ?? '')
  const fromMeta = String(songInfo?.meta?.bvid || '')
  const idText = String(songInfo?.id ?? songInfo?.songmid ?? '')
  const source = `${fromMeta || idText}`
  const [bvidPart, cidPart] = source.split('|')
  return {
    bvid: bvidPart.trim() || rawId.trim(),
    cid: String(cidPart || songInfo?.meta?.cid || '').trim(),
  }
}

export function isBilibiliId(id: string): boolean {
  return /^BV[0-9A-Za-z]{8,}$/.test(String(id || '').trim())
}

/** 从 B站搜索返回的原始标题里取干净展示名（温和清洗，绝不误删正文歌名；原题保留在 meta.originalTitle） */
export function cleanBiliTitle(rawTitle: string): string {
  const original = String(rawTitle || '').trim()
  if (!original) return original
  // 只剥括号组内明确属于视频元信息的标签（【MV】【中字】【Hi-Res】保留 Hi-Res 不动）；
  // 不把正文里的 Video Games / MV (歌名) 误删：全标题规则只删【纯MV标签括号】和已知前缀模板。
  const bracketNoise = /^(?:\s*(?:官方)?(?:mv|pv|video|字幕|中字|中译|熟肉|生肉|翻唱|原创|自制|转载|搬运|官方投稿|本家投稿|4k|1080p|60fps|无损音质|高音质|纯享版|完整版)\s*[\/·|、]?\s*)+$/i
  const qualityKeep = /hi-?res|无损|flac|杜比|dolby|全景声/i
  // 解析成顶层片段（正文 vs 括号组），只清理括号组内噪音
  const parts: string[] = []
  let i = 0
  const pairs: Record<string, string> = { '【': '】', '[': ']', '（': '）', '(': ')' }
  while (i < original.length) {
    const ch = original[i]
    if (pairs[ch]) {
      const close = pairs[ch]
      const end = original.indexOf(close, i + 1)
      if (end > i) {
        const inner = original.slice(i + 1, end)
        // 括号内按 / · | 切段，删除噪音段，保留 Hi-Res 等非噪音段
        const segs = inner.split(/\s*[\/·|｜]\s*/).filter(seg => seg && !(bracketNoise.test(seg) && !qualityKeep.test(seg)))
        if (segs.length) parts.push(`${ch}${segs.join(' / ')}${close}`)
        i = end + 1
        continue
      }
    }
    parts.push(ch)
    i++
  }
  let cleaned = parts.join('').replace(/[\s|｜·\-—]+$/g, '').replace(/^[\s|｜·]+/g, '').replace(/\s{2,}/g, ' ').trim()
  // 兜底：全删空或结果为空则返回原标题
  if (!cleaned) return original
  return cleaned
}

/** BV / AV 号识别：支持纯 BV1xxxx / av12345 / 含 BV 的链接 */
export function parseBiliDirectInput(raw: string): { kind: 'bvid' | 'av'; value: string } | null {
  const s = String(raw || '').trim()
  if (!s) return null
  const mB = s.match(/(?:^|\/|\?|&|[=\s])(BV1[0-9A-Za-z]{9})(?:$|[/?&=\s])/) || s.match(/^(BV1[0-9A-Za-z]{9})$/)
  if (mB && mB[1]) {
    const b = mB[1]
    return { kind: 'bvid', value: 'BV1' + b.slice(3) }
  }
  const mA = s.match(/(?:^|\b|\/)(?:av)(\d{3,15})(?:\b|$|[/?&])/i)
  if (mA && mA[1]) return { kind: 'av', value: mA[1] }
  return null
}

/** AV 号转 BV 号（标准算法，支持大数值用 BigInt 防精度溢出） */
export function avToBvid(aidRaw: string | number): string {
  const table = 'fZodR9XQDSUm21yCkr6zBqiveYah8bt4xsWpHnJE7jL5VG3guMTKNPAwcF'
  const xor = 23442827791579n
  const add = 8728348608n
  let aid = BigInt(String(aidRaw)) & 0xffffffffffffffffn
  aid = (aid ^ xor) + add
  const pos = [11n, 10n, 3n, 8n, 4n, 6n]
  const arr = ['B', 'V', '1', '0', '0', '0', '0', '0', '0', '0', '0', '0']
  for (let i = 0; i < 6; i++) {
    const idx = Number((aid / (58n ** BigInt(i))) % 58n)
    arr[Number(pos[i])] = table[idx]
  }
  return arr.join('')
}

/** 搜索联想词（s.search.bilibili.com/main/suggest，返回 result.tag[].value） */
const tipCache = new Map<string, { at: number; tips: string[] }>()
export async function searchTips(term: string): Promise<string[]> {
  const q = String(term || '').trim()
  if (!q) return []
  const hit = tipCache.get(q)
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.tips
  try {
    const url = `https://s.search.bilibili.com/main/suggest?term=${encodeURIComponent(q)}&main_ver=v1&highlight=`
    const r = await request<any>(url, { headers: await headersWithCookie(''), timeout: 6000 })
    // http.request 对非 JSON content-type 可能给 Buffer 或原始字符串，做一层解析
    let body: any = r.body
    if (Buffer.isBuffer(body)) body = JSON.parse(body.toString('utf-8'))
    else if (typeof body === 'string') body = JSON.parse(body)
    const tags: any[] = body?.result?.tag || []
    const tips = tags.map(t => String(t?.value || t?.term || '').trim()).filter(Boolean).slice(0, 10)
    tipCache.set(q, { at: Date.now(), tips })
    if (tipCache.size > 300) tipCache.clear()
    return tips
  } catch {
    return []
  }
}

/** AV 号查真实稿件详情（走 view?aid=，以 B站服务端返回的真实 bvid 为准，不依赖本地转换算法） */
export async function searchByAid(aidRaw: string | number): Promise<any | null> {
  const aid = String(aidRaw || '').replace(/\D/g, '')
  if (!aid) return null
  const account = store.getCookie('bili') || ''
  const r = await request<any>(`${VIEW_API}?aid=${encodeURIComponent(aid)}`, {
    headers: await headersWithCookie(account), timeout: 10000,
  }).catch(() => null)
  if (Number(r?.body?.code) !== 0 || !r?.body?.data?.bvid) return null
  const realBvid = String(r.body.data.bvid || '')
  return isBilibiliId(realBvid) ? searchByBvid(realBvid) : null
}

/** 搜指定 BV 号的单条详情（直搜入口用，绕过关键词排序） */
export async function searchByBvid(bvidRaw: string): Promise<any | null> {
  const bvid = String(bvidRaw || '').trim()
  if (!isBilibiliId(bvid)) return null
  let v: any = await fetchWbiViewOnce(bvid, await wbiMixinKey('').catch(() => '')).catch(() => null)
  if (!v?.title) {
    const account = store.getCookie('bili') || ''
    const r = await request<any>(`${VIEW_API}?bvid=${encodeURIComponent(bvid)}`, {
      headers: await headersWithCookie(account), timeout: 10000,
    }).catch(() => null)
    if (Number(r?.body?.code) === 0 && r?.body?.data?.bvid) v = r.body.data
  }
  if (!v?.title) return null
  const owner = v.owner || {}
  const sec = Number(v.duration || v.pages?.[0]?.duration || 0)
  return {
    source: 'bili',
    id: bvid,
    songmid: bvid,
    name: cleanBiliTitle(v.title || bvid) || bvid,
    singer: decodeEntities(String(owner.name || '')),
    albumName: '', albumId: '',
    duration: secToInterval(sec) === '00:00' ? sec : secToInterval(sec),
    interval: secToInterval(sec),
    img: normalizeCover(String(v.pic || '')),
    description: decodeEntities(String(v.desc || '')),
    tag: '',
    types: [{ type: '128k' }, { type: '320k' }, { type: 'flac' }, { type: 'flac24bit' }],
    _types: {}, typeUrl: {},
    artistId: owner.mid ? String(owner.mid) : undefined,
    artistName: owner.name || undefined,
    singerId: owner.mid ? String(owner.mid) : undefined,
    meta: { bvid, cid: v.cid ? String(v.cid) : undefined, mid: owner.mid ? String(owner.mid) : '', videos: Number(v.videos || v.pages?.length || 1), hasMultiP: Number(v.pages?.length || 1) > 1, originalTitle: String(v.title || '') },
  }
}

// ---- 搜索接口：WBI 签名 + 同出口限速 + 风控熔断 ----
//
// 实测（2026-12-16，本机直连）：`/x/web-interface/search/type` 免签也能 200，
// 但**无间隔连打几次就会吃 412**（返回 HTML 风控页），老实现的报错文案里写着「匿名指纹获取失败」，
// 其实真正的原因是连发 —— 有声书推荐一次要打好几个关键词，3 个词并发直打就整页空。
// 所以这里三管齐下：
//   1) 改走 WBI 签名的 `/x/web-interface/wbi/search/type`（与 wbi/view 共用同一份 mixin key，1 小时缓存）；
//      实测同一个词 wbi 版 200/code=0，results=20，与免签版结果一致。
//   2) 所有搜索请求在模块级**串行排队**，相邻两次至少间隔 SEARCH_MIN_INTERVAL_MS（1.8s）。
//   3) 连续 2 次 412 / -799（请求过于频繁）/ -352（风控校验失败）就熔断 SEARCH_COOLDOWN_MS，
//      期间直接抛错、不再碰上游（参照投稿接口 arc 熔断，见 arcBlockedUntil）。

const WBI_SEARCH_API = 'https://api.bilibili.com/x/web-interface/wbi/search/type'
/** 同出口两次搜索请求的最小间隔（毫秒） */
const SEARCH_MIN_INTERVAL_MS = 1800
/** 连续风控失败后的冷却时长 */
const SEARCH_COOLDOWN_MS = 5 * 60 * 1000

let searchQueue: Promise<void> = Promise.resolve()
let searchLastAt = 0
let searchFailStreak = 0
let searchBlockedUntil = 0

/** 排队拿一个「可以发请求」的时隙：串行 + 与上一次至少间隔 SEARCH_MIN_INTERVAL_MS */
async function takeSearchSlot(): Promise<void> {
  const prev = searchQueue
  let release!: () => void
  searchQueue = new Promise<void>(resolve => { release = resolve })
  await prev
  try {
    const wait = SEARCH_MIN_INTERVAL_MS - (Date.now() - searchLastAt)
    if (wait > 0) await new Promise<void>(resolve => { setTimeout(resolve, wait) })
    searchLastAt = Date.now()
  } finally {
    release()
  }
}

/** 搜索接口还剩多少毫秒冷却（0 = 可用） */
export function searchCooldownLeftMs(): number {
  return Math.max(0, searchBlockedUntil - Date.now())
}

/**
 * 打一次 search 接口：WBI 签名 + 限速 + 熔断。
 * `search_type=video` 拿歌曲/视频，`bili_user` 拿 UP 主 —— 同一个端点。
 * 412 / -799 / -352 时抛错并累计失败次数，连续 2 次进入冷却。
 */
async function searchTypeRequest(params: Record<string, string | number>): Promise<{ statusCode: number; body: any }> {
  const left = searchCooldownLeftMs()
  if (left > 0) {
    throw new Error(`B站搜索接口处于风控冷却中（连续失败熔断），约 ${Math.ceil(left / 60000)} 分钟后自动恢复`)
  }
  let mixin = await wbiMixinKey('').catch(() => '')
  const sendOnce = async (mix: string) => {
    const query = mix
      ? wbiSign(params, mix)
      : new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString()
    const url = `${mix ? WBI_SEARCH_API : SEARCH_API}?${query}`
    await takeSearchSlot()
    return request<any>(url, { headers: await headersWithCookie(''), timeout: 15000 })
  }
  let resp = await sendOnce(mixin)
  // 未签名/旧口令撞风控（412 / -352 / -412）或 Gaia v_voucher 伪成功：强制刷新 WBI 口令补签重试 1 次
  const needResign = resp.statusCode === 412
    || Number(resp.body?.code) === -352
    || Number(resp.body?.code) === -412
    || isVoucherOnly(resp.body)
  if (needResign) {
    mixin = await wbiMixinKey('', true).catch(() => mixin)
    if (mixin) resp = await sendOnce(mixin)
  }
  if (resp.statusCode === 412) {
    searchFailStreak += 1
    if (searchFailStreak >= 2) searchBlockedUntil = Date.now() + SEARCH_COOLDOWN_MS
    throw new Error('B站搜索被风控拦截（HTTP 412）：匿名指纹获取失败或 IP 被限，请稍后重试或配置服务器代理')
  }
  if (isVoucherOnly(resp.body)) {
    searchFailStreak += 1
    if (searchFailStreak >= 2) searchBlockedUntil = Date.now() + SEARCH_COOLDOWN_MS
    throw new Error('B站搜索触发 Gaia 风控（返回 v_voucher 校验凭证，非真实搜索结果），请稍后重试')
  }
  const code = Number(resp.body?.code)
  // -799 请求过于频繁 / -352、-412 风控：再打只会更糟，累计到 2 次就熔断
  if (code === -799 || code === -352 || code === -412) {
    searchFailStreak += 1
    if (searchFailStreak >= 2) searchBlockedUntil = Date.now() + SEARCH_COOLDOWN_MS
  } else if (code === 0) {
    searchFailStreak = 0
  }
  return resp
}

export interface BiliVideoSearchOptions {
  /** B站时长筛选：1=10分钟以下 2=10~30分钟 3=30~60分钟 4=60分钟以上；0=全部 */
  duration?: number
  /** B站分区 tid（如 195 广播剧 / 267 轻小说 / 228 有声读物相关） */
  tids?: number
}

/** B站官方视频搜索只认 page_size=20（传 50 会被静默降级），这里固定 20 并向上限裁剪 */
export const BILI_SEARCH_PAGE_SIZE = 20

/** 搜索歌曲（视频）。WBI 签名 + 限速，匿名即可。 */
export async function searchSongs(keyword: string, page = 1, _pageSize = BILI_SEARCH_PAGE_SIZE, opts?: BiliVideoSearchOptions): Promise<{
  list: any[]
  total: number
  allPage: number
}> {
  const params: Record<string, string | number> = {
    search_type: 'video',
    keyword,
    page: Math.max(1, page),
    page_size: BILI_SEARCH_PAGE_SIZE,
  }
  const duration = Number(opts?.duration || 0)
  if ([1, 2, 3, 4].includes(duration)) params.duration = duration
  const tids = Number(opts?.tids || 0)
  if (tids > 0) params.tids = tids
  const resp = await searchTypeRequest(params)
  const body: any = resp.body || {}
  if (Number(body.code) !== 0) {
    throw new Error(`B站搜索失败（code=${body.code ?? '-'}，${body.message || '无返回'}）`)
  }
  const rawList: any[] = Array.isArray(body.data?.result) ? body.data.result : []
  const list = rawList
    .filter(item => item && item.bvid)
    .map(item => {
      const bvid = String(item.bvid)
      const sec = durationToSec(item.duration)
      const title = decodeEntities(item.title)
      const upMid = String(item.mid || '')
      const upName = decodeEntities(item.author)
      const rawDur = String(item.duration || '')
      // 保留 B站搜索原生的分/P 数与 typeid/标签/简介，供有声书栏目做「有声 vs 解说/短视频」过滤
      const videos = Number(item.videos || 0) || 0
      const typeid = Number(item.typeid || 0) || 0
      return {
        source: 'bili',
        // 播放时 cid 再查 pagelist 补，搜索阶段不多打 20 个请求（否则一次搜索要 20 秒）
        id: bvid,
        songmid: bvid,
        name: cleanBiliTitle(title || bvid) || bvid,
        singer: upName,
        albumName: '',
        albumId: '',
        duration: sec || rawDur,
        interval: secToInterval(sec),
        img: normalizeCover(item.pic),
        description: decodeEntities(item.description || ''),
        tag: decodeEntities(item.tag || ''),
        types: [
          { type: '128k' },
          { type: '320k' },
          { type: 'flac' },
          { type: 'flac24bit' },
        ],
        _types: {},
        typeUrl: {},
        // B站没有歌手实体，UP 主就是最接近的语义：artstId 直接带 mid，
        // 前端点作者名就能进 UP 主页（以前只有 meta.mid，界面点作者只会跳到搜索）
        artistId: upMid || undefined,
        artistName: upName || undefined,
        singerId: upMid || undefined,
        // 多P 标记：视频搜索接口本身不返回分P数（item.videos 恒缺省），先置 null 交给前端批量探测回填
        meta: { bvid, mid: upMid, videos: 0, typeid, hasMultiP: false, multiPKnown: false, originalTitle: decodeEntities(item.title) },
      }
    })

  const total = Number(body.data?.numResults || list.length)
  const allPage = Number(body.data?.numPages || Math.max(1, Math.ceil(total / BILI_SEARCH_PAGE_SIZE)))
  return { list, total, allPage }
}

// 多P 页数缓存（30 分钟）+ 批量探测：避免每次渲染搜索列表都为 20 个视频各打一次 pagelist
const MULTIPART_COUNT_TTL = 30 * 60 * 1000
const multipageCountCache = new Map<string, { at: number; videos: number; totalDurationSec: number }>()

export async function getVideoPagesInfo(bvidRaw: string): Promise<{ videos: number; totalDurationSec: number }> {
  const bvid = String(bvidRaw || '').trim()
  if (!isBilibiliId(bvid)) return { videos: 0, totalDurationSec: 0 }
  const hit = multipageCountCache.get(bvid)
  if (hit && Date.now() - hit.at < MULTIPART_COUNT_TTL) return { videos: hit.videos, totalDurationSec: hit.totalDurationSec }
  const r = await request<any>(`${PAGELIST_API}?bvid=${encodeURIComponent(bvid)}`, {
    headers: await headersWithCookie(''),
    timeout: 8000,
  }).catch(() => null)
  const pages: any[] = Array.isArray(r?.body?.data) ? r.body.data : []
  const totalDurationSec = pages.reduce((s: number, p: any) => s + (Number(p?.duration) || 0), 0)
  const info = { videos: pages.length || 1, totalDurationSec }
  if (pages.length) {
    if (multipageCountCache.size >= 2000) multipageCountCache.delete(multipageCountCache.keys().next().value!)
    multipageCountCache.set(bvid, { at: Date.now(), ...info })
  }
  return info
}

/** 批量探测一组 BV 的真实分P页数（小并发池限流；已缓存的直接命中，不再重复打 pagelist） */
export async function fetchMultipartCounts(bvidsRaw: string[], concurrency = 4): Promise<Record<string, number>> {
  const bvids = Array.from(new Set((bvidsRaw || []).map(v => String(v || '').trim()).filter(isBilibiliId))).slice(0, 50)
  const out: Record<string, number> = {}
  const pending: string[] = []
  for (const bvid of bvids) {
    const hit = multipageCountCache.get(bvid)
    if (hit && Date.now() - hit.at < MULTIPART_COUNT_TTL) out[bvid] = hit.videos
    else pending.push(bvid)
  }
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, 4)) }, async () => {
    while (pending.length) {
      const bvid = pending.shift()
      if (!bvid) break
      out[bvid] = (await getVideoPagesInfo(bvid)).videos
    }
  })
  await Promise.all(workers)
  return out
}

/** 查大会员状态（失败按非会员处理，不影响取链） */
export async function getAccountInfo(cookie: string): Promise<{
  ok: boolean
  isVip?: boolean
  nickname?: string
  message?: string
  verified?: 'online' | 'structural'
}> {
  if (!cookie) return { ok: false, verified: 'online', message: '未配置 Cookie' }
  try {
    const resp = await request<any>(NAV_API, { headers: { ...BASE_HEADERS, Cookie: cookie }, timeout: 12000 })
    const body: any = resp.body || {}
    const data: any = body.data || {}
    if (Number(body.code) === -101 || data.isLogin !== true) {
      return { ok: false, verified: 'online', message: 'B站 Cookie 已失效（接口返回未登录），请重新扫码或重新复制' }
    }
    const isVip = Number(data.vipStatus) === 1 && Number(data.vipType) > 0
    return {
      ok: true,
      isVip,
      nickname: String(data.uname || ''),
      verified: 'online',
      message: isVip ? '已登录，大会员生效（可解锁 Hi-Res / 杜比）' : '已登录，当前不是大会员（最高 192k）',
    }
  } catch (e: any) {
    return { ok: false, verified: 'structural', message: `B站登录态校验失败：${e?.message || e}` }
  }
}

/** 取当前 Cookie 对应的大会员状态（带缓存） */
async function isVipAccount(cookie: string): Promise<boolean> {
  if (!cookie) return false
  if (vipCache && Date.now() - vipCache.at < VIP_TTL) return vipCache.isVip
  const info = await getAccountInfo(cookie)
  if (info.ok) {
    vipCache = { at: Date.now(), isVip: !!info.isVip, nickname: info.nickname || '' }
    return !!info.isVip
  }
  return false
}

function biliSongDurationSec(song: any): number {
  return durationToSec(song?.interval || song?.duration)
}

/** bvid → 第一个分P的 cid */
async function fetchCid(bvid: string, cookie: string): Promise<string> {
  const resp = await request<any>(`${PAGELIST_API}?bvid=${encodeURIComponent(bvid)}`, {
    headers: await headersWithCookie(cookie),
    timeout: 12000,
  })
  const pages: any[] = resp.body?.data || []
  const cid = pages.length ? String(pages[0].cid || '') : ''
  if (!cid) throw new Error('B站视频没有可用的分P（cid），无法取音频')
  return cid
}

interface DashAudio {
  id?: number
  baseUrl?: string
  base_url?: string
  backupUrl?: string | string[]
  backup_url?: string | string[]
  backupUrls?: string[]
  backup_urls?: string[]
  bandwidth?: number
}

export interface BilibiliStream {
  url: string
  quality: string
  via: string
  ext?: string
  /**
   * 同一音轨的备用镜像（playurl 的 backupUrl，按 host 去重、排除 url 本身）。
   * 主链被 CDN 节点拒（403/567）时上层可以换一条再试 —— 社区验证（mygo/listen1）：
   * 同一次 playurl 返回的多条链有效期一致，换 host 常常能直接 206。
   */
  backupUrls?: string[]
}

/**
 * 取音频直链。
 * @param cookie 可为空：匿名也能取（最高 192k）
 */
export async function getAudioUrl(songInfo: any, quality: string, cookie = ''): Promise<BilibiliStream> {
  // 音频（MAID）优先：歌单/排行榜里的音频走 music-service-c/web/url
  const audioId = String(songInfo?.meta?.audioId || '').trim()
  if (audioId) {
    const auid = auidOf(audioId)
    if (auid) {
      try {
        return await fetchAudioStream(auid, quality, cookie)
      } catch (e: any) {
        // ⚠️ 排行榜（copyright-music-publicity/toplist/music_list）的 music_id 不是音频区 sid，
        // 直连 web/url 全报 4511001「音频未找到或已下架」（2026-10-30 实测 5/5）。
        // 官方页面用关联稿件播放，azusa-player 也走 creation_bvid —— 有 bvid 就回落视频取流。
        const fbBvid = String(songInfo?.meta?.bvid || '')
        if (fbBvid && isBilibiliId(fbBvid)) {
          console.warn(`[bili] 音频 sid=${auid} 取流失败（${String(e?.message || e).slice(0, 60)}），回落 bvid=${fbBvid}`)
        } else {
          throw e
        }
      }
    }
  }
  // 否则按视频（bvid→cid→playurl）处理
  const { bvid, cid: rawCid } = pickIds(songInfo)
  if (!isBilibiliId(bvid)) throw new Error(`B站歌曲 id 不合法（${bvid || '空'}），无法取链`)

  const cid = rawCid || await fetchCid(bvid, cookie)
  const vip = await isVipAccount(cookie)

  // fnval=4048 只在大会员时请求 Hi-Res / 杜比，非会员请求了也拿不到，反而多一趟
  const fnval = vip ? 4048 : 80
  const params = new URLSearchParams({
    fnval: String(fnval),
    qn: '127',
    bvid,
    cid,
  })
  const resp = await request<any>(`${PLAYURL_API}?${params.toString()}`, {
    headers: await headersWithCookie(cookie),
    timeout: 15000,
  })
  const body: any = resp.body || {}
  if (Number(body.code) !== 0) {
    throw new Error(`B站取流失败（code=${body.code ?? '-'}，${body.message || '无返回'}）`)
  }

  const dash = body.data?.dash || {}
  const candidates: Array<{ tier: AudioTier; url: string; backups: string[] }> = []
  const pushTier = (tierId: number, url: string, backups: string[] = []): void => {
    const tier = TIERS.find(t => t.id === tierId)
    if (tier && url) candidates.push({ tier, url, backups })
  }
  // playurl 的备份镜像字段名随版本不同：backupUrl / backup_url 既可能是字符串也可能是数组，
  // 另外还有 backupUrls / backup_urls（数组）。逐种取值、只留非空字符串。
  const backupsOf = (item: DashAudio): string[] => {
    const raw: string[] = []
    const pushAny = (v: any) => {
      if (typeof v === 'string' && v) raw.push(v)
      else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && x) raw.push(x)
    }
    pushAny(item?.backupUrl)
    pushAny(item?.backup_url)
    pushAny(item?.backupUrls)
    pushAny(item?.backup_urls)
    return raw
  }

  const flac: DashAudio | undefined = dash.flac?.audio
  if (flac?.baseUrl || flac?.base_url) pushTier(30251, String(flac.baseUrl || flac.base_url), backupsOf(flac))
  for (const item of (dash.dolby?.audio || []) as DashAudio[]) {
    if (item?.baseUrl || item?.base_url) pushTier(30250, String(item.baseUrl || item.base_url), backupsOf(item))
  }
  for (const item of (dash.audio || []) as DashAudio[]) {
    const id = Number(item?.id)
    const url = String(item?.baseUrl || item?.base_url || '')
    if (url) pushTier(id, url, backupsOf(item))
  }

  if (!candidates.length) {
    // 部分老视频只有 durl（单文件 mp4），没有 dash 音频轨
    const durl: any[] = body.data?.durl || []
    const url = String(durl[0]?.url || '')
    if (!url) throw new Error('B站未返回音频流（可能是互动视频或版权受限）')
    const durlBackups = backupsOf(durl[0] as DashAudio)
    return { url, quality: '128k', via: 'playurl:durl', ext: extFromUrl(url) || 'mp4', ...(durlBackups.length ? { backupUrls: durlBackups } : {}) }
  }

  const wantRank = QUALITY_RANK[quality] ?? 3
  candidates.sort((a, b) => b.tier.rank - a.tier.rank)
  const exact = candidates.find(c => c.tier.rank <= wantRank)
  // 请求档以下没有可用档（例如非会员要 flac）→ 退回该账号能拿到的最高档
  const chosen = exact || candidates[candidates.length - 1]

  // 备用镜像按 host 去重、排除主链自身；最多留 3 条（社区实测：同一次 playurl 的镜像
  // 有效期一致，主链被拒时换 host 往往就能 206；留太多只会拖慢探测）
  const seenHosts = new Set<string>()
  try { seenHosts.add(new URL(chosen.url).hostname.toLowerCase()) } catch { /* 坏 URL：仍按原样返回 */ }
  const backupUrls: string[] = []
  for (const b of chosen.backups) {
    let host = ''
    try { host = new URL(b).hostname.toLowerCase() } catch { continue }
    if (!host || seenHosts.has(host)) continue
    seenHosts.add(host)
    backupUrls.push(b)
    if (backupUrls.length >= 3) break
  }

  return {
    url: chosen.url,
    quality: chosen.tier.quality,
    via: `playurl:${chosen.tier.id}(${chosen.tier.label})${vip ? '+vip' : ''}`,
    ext: extFromUrl(chosen.url) || 'm4a',
    ...(backupUrls.length ? { backupUrls } : {}),
  }
}

/** 当前是否配置了 B站 账号（供上层判断是否需要把 VIP 档列进音质选择） */
export function hasAccount(): boolean {
  return !!store.getCookie('bili')
}

// ---- 歌单 / 排行榜（B站音频区，独立于视频投稿体系） ----
//
// 与视频投稿（bv）是两套接口：
//   - 排行榜：api.bilibili.com/x/copyright-music-publicity/toplist/{all_period,music_list}
//   - 歌单  ：www.bilibili.com/audio/music-service-c/web/{menu/rank,menu/info,song/of-menu}
// 实测均不需要 WBI 签名，匿名即可（带匿名指纹 buvid3）。
// 音频流用 web/url（sid=MA音频id），与视频取流（playurl）是两条独立路径。

const RANK_API = 'https://api.bilibili.com/x/copyright-music-publicity/toplist'
const MENU_API = 'https://www.bilibili.com/audio/music-service-c/web'

const BILI_BOARDS: Array<{ bangid: string; name: string; list_type: number; kind?: 'toplist' | 'region_rank' }> = [
  { bangid: 'hot', name: 'B站热歌榜', list_type: 1 },
  { bangid: 'original', name: 'B站原创榜', list_type: 2 },
  // list_type=3 实测 2025-2026 每期 30 首；官方 bundle 枚举名为 RECREATION（二创榜），站内标题「bilibili全站多元创作榜」
  { bangid: 'recreation', name: 'B站多元创作榜（二创）', list_type: 3 },
  // 视频分区榜（rid=1003 音乐主分区）：直接用 bvid 走 playurl 取流，不经过音频区 MA 下架坑
  { bangid: 'music_rank', name: 'B站音乐区总榜（视频榜）', list_type: 0, kind: 'region_rank' },
]

let periodCache: { at: number; ids: Record<number, number> } | null = null
const PERIOD_TTL = 60 * 60 * 1000
const BOARD_LIST_CACHE = new Map<string, { at: number; data: any }>()
const BOARD_LIST_TTL = 10 * 60 * 1000

/** MA音频id → 纯数字 auid（music-service-c/web/url 用） */
function auidOf(raw: any): string {
  const s = String(raw || '').trim()
  if (!s) return ''
  return s.replace(/^MA/i, '')
}

/** 音频条目 → LX songInfo（meta.audioId 保留给 getAudioUrl 取流用；creation_bvid 为空时回退 arc_list[0] 爆款二创视频） */
function mapAudioSong(raw: any): any {
  const auidRaw = String(raw?.id ?? raw?.music_id ?? '')
  const auid = auidRaw.replace(/^MA/i, '')
  const maId = raw?.music_id ? String(raw.music_id) : `MA${auid}`
  const cover = normalizeCover(raw?.cover ?? raw?.mv_cover ?? raw?.creation_cover ?? raw?.arc_list?.[0]?.cover ?? '')
  const title = decodeEntities(raw?.music_title ?? raw?.title ?? '')
  const singer = decodeEntities(raw?.singer ?? raw?.author ?? '')
  // 多元榜等条目 creation_bvid 为空时取 arc_list 中播放量最高的关联稿件 bvid + first_cid 直链取流
  const arc0 = Array.isArray(raw?.arc_list) && raw.arc_list.length ? raw.arc_list[0] : null
  const bvid = String(raw?.creation_bvid ?? raw?.bvid ?? '') || String(arc0?.bvid || '')
  const cid = raw?.creation_first_cid ? String(raw.creation_first_cid) : (arc0?.first_cid ? String(arc0.first_cid) : '')
  const duration = Number(raw?.duration ?? raw?.creation_duration ?? raw?.arc_list?.[0]?.duration ?? 0)
  // 多元榜（list_type=3）若直接用 MA 音频拉流会失败（can_listen=false），直接以关联视频为取流主路径
  const useBvidDirect = !raw?.creation_bvid && !!bvid
  const idVal = useBvidDirect ? (cid ? `${bvid}|${cid}` : bvid) : `bili_${auid}`
  return {
    source: 'bili',
    id: idVal,
    songmid: useBvidDirect ? bvid : auid,
    name: title || `音频 ${auid}`,
    singer,
    albumName: decodeEntities(raw?.album ?? ''),
    albumId: '',
    interval: secToInterval(duration),
    img: cover,
    types: [
      { type: '128k' },
      { type: '192k' },
    ],
    _types: {},
    typeUrl: {},
    meta: {
      ...(useBvidDirect ? {} : { audioId: maId }),
      bvid: bvid || String(raw?.creation_bvid ?? raw?.bvid ?? ''),
      ...(useBvidDirect && cid ? { cid } : {}),
      ...(bvid ? { originalTitle: decodeEntities(String(raw?.arc_list?.[0]?.title || '')) } : {}),
      source: 'bili',
    },
  }
}

function mapMenuCard(m: any): any {
  const cover = normalizeCover(m?.cover)
  return {
    id: String(m?.menuId ?? m?.id ?? ''),
    name: decodeEntities(m?.title ?? ''),
    img: cover,
    picUrl: cover,
    author: decodeEntities(m?.uname ?? ''),
    total: Number(m?.snum ?? 0),
    desc: decodeEntities(m?.intro ?? ''),
    source: 'bili',
  }
}

/** 取某榜单类型当前最新一期的 list_id（按 publish_time 取最大） */
async function latestPeriodId(listType: number): Promise<number> {
  const now = Date.now()
  if (periodCache && now - periodCache.at < PERIOD_TTL && periodCache.ids[listType]) {
    return periodCache.ids[listType]
  }
  const resp = await request<any>(`${RANK_API}/all_period?list_type=${listType}`, {
    headers: await headersWithCookie(''),
    timeout: 12000,
  })
  const body: any = resp.body || {}
  if (Number(body.code) !== 0) throw new Error(`B站榜单列表获取失败（code=${body.code}）`)
  const yearMap: any = body.data?.list || {}
  let maxTime = 0
  let id = 0
  for (const year of Object.keys(yearMap)) {
    for (const period of (yearMap[year] || [])) {
      const t = Number(period?.publish_time || 0)
      if (t > maxTime) { maxTime = t; id = Number(period?.ID || 0) }
    }
  }
  if (!id) throw new Error('B站榜单暂无可用期数')
  if (!periodCache) periodCache = { at: now, ids: {} }
  periodCache.ids[listType] = id
  periodCache.at = now
  return id
}

export async function getLeaderboardBoards(): Promise<{ list: any[] }> {
  return { list: BILI_BOARDS.map(b => ({ bangid: b.bangid, name: b.name })) }
}

export async function getLeaderboardList(bangid: string): Promise<any> {
  const key = String(bangid || '').trim()
  const hit = BOARD_LIST_CACHE.get(key)
  if (hit && Date.now() - hit.at < BOARD_LIST_TTL) return hit.data
  const board = BILI_BOARDS.find(b => b.bangid === key)
  if (!board) throw new Error(`未知 B站榜单：${bangid}`)

  let result: any
  if (board.kind === 'region_rank') {
    // 音乐区总榜 rid=1003（实测 100 条视频投稿，自带 cid，可直接 bvid|cid 播放）
    const resp = await request<any>('https://api.bilibili.com/x/web-interface/ranking/v2?rid=1003&type=all', {
      headers: await headersWithCookie(''), timeout: 15000,
    })
    const body: any = resp.body || {}
    if (Number(body.code) !== 0 || !Array.isArray(body.data?.list)) {
      throw new Error(`B站音乐区总榜获取失败（code=${body.code ?? '-'}）`)
    }
    const list = body.data.list.map((it: any) => toBiliSong({
      bvid: it.bvid,
      title: it.title,
      author: it.owner?.name,
      pic: it.pic,
      duration: it.duration,
      mid: String(it.owner?.mid || ''),
      cid: it.cid ? String(it.cid) : undefined,
    })).filter(Boolean)
    result = { list, total: list.length, boardName: board.name }
  } else {
    const listId = await latestPeriodId(board.list_type)
    const resp = await request<any>(`${RANK_API}/music_list?list_id=${listId}`, {
      headers: await headersWithCookie(''),
      timeout: 15000,
    })
    const body: any = resp.body || {}
    if (Number(body.code) !== 0) throw new Error(`B站榜单内容获取失败（code=${body.code}）`)
    const rawList: any[] = Array.isArray(body.data?.list) ? body.data.list : []
    const list = rawList.map(mapAudioSong)
    result = { list, total: list.length, boardName: board.name }
  }
  BOARD_LIST_CACHE.set(key, { at: Date.now(), data: result })
  return result
}

/**
 * 歌单分类标签：标签名本身按「风格/场景」归类（与 bilimusic 类似，本地维护检索维度），
 * 但点进去后全部实时请求 B站「合集/多P 歌单」通道返回真实数据，不返回本地假歌单。
 */
const BILI_TAG_DEFS: Record<string, { name: string; group: string; keyword: string }> = {
  'genre-pop': { name: '流行', group: '风格流派', keyword: '流行音乐 合集' },
  'genre-gufeng': { name: '古风', group: '风格流派', keyword: '古风歌曲 合集' },
  'genre-rock': { name: '摇滚', group: '风格流派', keyword: '摇滚音乐 合集' },
  'genre-elec': { name: '电子', group: '风格流派', keyword: '电音 EDM 合集' },
  'genre-inst': { name: '纯音乐', group: '风格流派', keyword: '纯音乐 轻音乐 合集' },
  'genre-acg': { name: 'ACG / 二次元', group: '风格流派', keyword: 'ACG 动漫歌曲 合集' },
  'genre-jp': { name: '日系 / 日语', group: '风格流派', keyword: '日语歌曲 合集' },
  'genre-folk': { name: '民谣', group: '风格流派', keyword: '民谣歌曲 合集' },
  'scene-sleep': { name: '助眠 / 白噪音', group: '场景与情绪', keyword: '助眠 白噪音 音乐' },
  'scene-study': { name: '学习 / 专注', group: '场景与情绪', keyword: '学习 专注 纯音乐 合集' },
  'scene-drive': { name: '车载 / 通勤', group: '场景与情绪', keyword: '开车 车载音乐 合集' },
  'scene-heal': { name: '治愈 / 放松', group: '场景与情绪', keyword: '治愈 放松 音乐 合集' },
}

export async function getSongListTags(): Promise<any> {
  const groups = new Map<string, Array<{ id: string; name: string }>>()
  groups.set('官方推荐', [
    { id: 'rank', name: '官方推荐歌单' },
    { id: 'hot', name: '音乐区热门合集' },
    { id: 'new', name: '音乐区新投稿合集' },
  ])
  for (const [id, d] of Object.entries(BILI_TAG_DEFS)) {
    if (!groups.has(d.group)) groups.set(d.group, [])
    groups.get(d.group)!.push({ id, name: d.name })
  }
  // 如果已登录 B站账号，附加「我的收藏夹」分组，点进去就是当前账号真实收藏夹列表
  if (store.getCookie('bili')) {
    groups.set('我的 B站收藏', [
      { id: 'my-fav', name: '我创建的收藏夹' },
      { id: 'my-collected', name: '我收藏的收藏夹/合集' },
    ])
  }
  return {
    tags: Array.from(groups.entries()).map(([name, list]) => ({ name, list })),
    hotTag: { id: 'genre-gufeng', name: '古风' },
  }
}

export async function getSongListList(tagId: string, page = 1, pageSize = 20): Promise<any> {
  const tag = String(tagId || '').trim() || 'rank'
  const pn = Math.max(1, page)
  const size = Math.max(1, Math.min(100, Number(pageSize) || 20))
  let cards: any[]
  if (tag === 'hot' || tag === 'new') {
    cards = await fetchRegionPlaylistCards(tag)
    const start = (pn - 1) * size
    return {
      list: cards.slice(start, start + size), total: cards.length,
      allPage: Math.max(1, Math.ceil(cards.length / size)), limit: size,
    }
  }
  if (BILI_TAG_DEFS[tag]) {
    // 风格/场景分类：直接走已验证的「合集/多P 当歌单」搜索（自带分页，不要二次切片）
    const r = await searchPlaylists(BILI_TAG_DEFS[tag].keyword, pn, size)
    return { list: r.list, total: r.total, allPage: r.allPage || 1, limit: size }
  }
  if (tag === 'my-fav' || tag === 'my-collected') {
    return getBiliFavFolderCards(tag === 'my-collected', pn, size)
  }
  // 官方推荐：menu/rank 与 menu/hit 合并去重
  cards = (await fetchOfficialMenus()).map(mapMenuCard)
  const start = (pn - 1) * size
  return {
    list: cards.slice(start, start + size),
    total: cards.length,
    allPage: Math.max(1, Math.ceil(cards.length / size)),
    limit: size,
  }
}

// ---- B站收藏夹歌单导入（只读，使用已配置的 B站账号 Cookie） ----
const FAV_COL_ID_PREFIX = 'bili-fav|'
const FAV_SEASON_ID_PREFIX = 'bili-favseason|'

async function getBiliFavFolderCards(collected: boolean, page: number, size: number): Promise<any> {
  const account = store.getCookie('bili') || ''
  if (!account) throw new Error('使用 B站收藏夹需要先配置 B站账号 Cookie')
  const nav = await request<any>(NAV_API, { headers: await headersWithCookie(account), timeout: 10000 })
  const myMid = Number(nav.body?.data?.mid || 0)
  if (!myMid || nav.body?.data?.isLogin !== true) throw new Error('B站账号 Cookie 已失效，请重新登录')

  if (!collected) {
    const r = await request<any>(`https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${myMid}`, {
      headers: await headersWithCookie(account), timeout: 12000,
    })
    const raw: any[] = r.body?.data?.list || []
    const list = raw.map(f => {
      const cover = normalizeCover(f?.cover || '')
      return {
        id: `${FAV_COL_ID_PREFIX}${f.id}`,
        name: decodeEntities(f?.title || '收藏夹'),
        img: cover, picUrl: cover, author: '我的收藏',
        total: Number(f?.media_count || 0), desc: '', source: 'bili',
        meta: { kind: 'fav_folder', mediaId: Number(f?.id || 0) },
      }
    }).filter((c: any) => c.id)
    const start = (page - 1) * size
    return { list: list.slice(start, start + size), total: list.length, allPage: Math.max(1, Math.ceil(list.length / size)), limit: size }
  }

  // 收藏的收藏夹 + 追的合集：platform=web 同时返回 type=11（普通收藏夹，id=media_id）与 type=21（合集，id=season_id）
  const r = await request<any>(`https://api.bilibili.com/x/v3/fav/folder/collected/list?up_mid=${myMid}&ps=${Math.min(size, 20)}&pn=${page}&platform=web`, {
    headers: await headersWithCookie(account), timeout: 12000,
  })
  const raw: any[] = r.body?.data?.list || []
  const total = Number(r.body?.data?.count || raw.length)
  const list = raw.map((f: any) => {
    const isSeason = Number(f?.type) === 21 || f?.type === 'season'
    const fid = isSeason ? `${FAV_SEASON_ID_PREFIX}${f?.mid || f?.upper?.mid || ''}|${f?.id}` : `${FAV_COL_ID_PREFIX}${f?.id}`
    const cover = normalizeCover(f?.cover || '')
    return {
      id: fid,
      name: decodeEntities(f?.title || '收藏夹'),
      img: cover, picUrl: cover,
      author: decodeEntities(f?.upper?.name || ''),
      total: Number(f?.media_count || 0), desc: '', source: 'bili',
      meta: isSeason ? { kind: 'season', mid: String(f?.mid || f?.upper?.mid || ''), collectionId: String(f?.id) } : { kind: 'fav_folder', mediaId: Number(f?.id) },
    }
  }).filter((c: any) => c.id)
  return { list, total, allPage: Math.max(1, Math.ceil(total / Math.max(1, size))), limit: size }
}

/** 收藏夹 / 收藏的合集内容（自动翻页拉全量，过滤 attr/state 已失效稿件，上限 500 首防失控） */
async function getBiliFavFolderDetail(mediaId: string): Promise<any> {
  const account = store.getCookie('bili') || ''
  if (!account) throw new Error('需要 B站账号 Cookie 才能读取收藏夹内容')
  const all: any[] = []
  let info: any = {}
  for (let pn = 1; pn <= 20; pn++) {
    const r = await request<any>(`https://api.bilibili.com/x/v3/fav/resource/list?media_id=${encodeURIComponent(mediaId)}&platform=web&pn=${pn}&ps=50`, {
      headers: await headersWithCookie(account), timeout: 12000,
    })
    const data: any = r.body?.data || {}
    if (Number(r.body?.code) !== 0) throw new Error(`B站收藏夹读取失败（code=${r.body?.code ?? '-'}）`)
    info = data.info || info
    const medias: any[] = Array.isArray(data.medias) ? data.medias : []
    for (const m of medias) {
      // 失效稿件 attr 位（1=已删除/失效，或 attr 非 0 常见失效；state 异常）跳过
      if (Number(m?.attr) !== 0) continue
      const bvid = String(m?.bvid || '')
      if (!isBilibiliId(bvid)) continue
      const mapped = toBiliSong({
        bvid, title: m.title, author: m.upper?.name, pic: m.cover,
        duration: m.duration, mid: String(m.upper?.mid || ''), cid: m.cid ? String(m.cid) : undefined,
      })
      if (mapped) all.push(mapped)
    }
    if (data.has_more !== true || !medias.length || all.length >= 500) break
  }
  const cover = normalizeCover(info.cover || all[0]?.img || '')
  return {
    info: { id: `${FAV_COL_ID_PREFIX}${mediaId}`, name: decodeEntities(info.title || 'B站收藏夹'), img: cover, picUrl: cover, desc: '', author: 'B站收藏夹', total: all.length, source: 'bili' },
    list: all.slice(0, 500), total: Math.min(all.length, 500),
  }
}

export async function getSongListDetail(id: string): Promise<any> {
  const sid = String(id || '').trim()
  if (!sid) throw new Error('缺少歌单 ID')
  // 0) B站收藏夹 / 收藏的合集
  if (sid.startsWith(FAV_COL_ID_PREFIX)) return getBiliFavFolderDetail(sid.slice(FAV_COL_ID_PREFIX.length))
  if (sid.startsWith(FAV_SEASON_ID_PREFIX)) {
    const [, mid, seasonId] = sid.split('|')
    if (mid && seasonId) {
      return getAlbumSongs(`${SEASON_ID_PREFIX}${mid}|${seasonId}`).then(d => ({
        info: { id: sid, name: String(d.name || '合集'), img: normalizeCover(String(d.picUrl || '')), picUrl: normalizeCover(String(d.picUrl || '')), author: String(d.singer || ''), desc: '', total: d.list.length, source: 'bili' },
        list: d.list, total: d.list.length,
      }))
    }
  }
  // 1) 多P 视频当歌单（`bili-mp|BV...`；直接按 BV 号点进来也当多P 视频处理）
  const mpBvid = parseBiliMpId(sid) || (isBilibiliId(sid) ? sid : '')
  if (mpBvid) return getMultipartPlaylistDetail(mpBvid)
  // 2) 合集/系列当歌单（复用专辑侧的全量翻页逻辑）
  if (parseBiliVideoId(sid)) {
    const d = await getAlbumSongs(sid)
    const cover = normalizeCover(String(d.picUrl || ''))
    return {
      info: {
        id: sid,
        name: String(d.name || '合集'),
        img: cover,
        picUrl: cover,
        author: String(d.singer || ''),
        desc: '',
        total: Number(d.total) || d.list.length,
        source: 'bili',
      },
      list: d.list,
      total: Number(d.total) || d.list.length,
    }
  }
  return getOfficialMenuDetail(sid)
}

/** 官方音频区菜单详情（MA 歌单，sid 为纯数字 menuId） */
async function getOfficialMenuDetail(sid: string): Promise<any> {
  // 原 PC 端 /web/song/of-menu 已被 B站下线（恒 404），歌单详情恒空。
  // 改用移动端 H5 接口 h5/menus/{sid}：一次返回元数据 + 全量 songsList，无分页、无需登录。
  // 依据：B站音频移动端 bundle 里 fetch `/audio/music-service-c/h5/menus/{sid}`；实测 12 个歌单 songNum == 条数。
  const resp = await request<any>(`https://api.bilibili.com/audio/music-service-c/h5/menus/${encodeURIComponent(sid)}`, {
    headers: await headersWithCookie(''),
    timeout: 15000,
  })
  const body: any = resp.body || {}
  if (Number(body.code) !== 0 || !body.data?.menusRespones) throw new Error('B站歌单不存在或已下架')
  const infoData = body.data.menusRespones
  const rawSongs: any[] = Array.isArray(body.data.songsList) ? body.data.songsList : []
  // H5 字段平替成 mapAudioSong 认识的形态（cover_url→cover、author→singer）。
  const list = rawSongs.map(s => mapAudioSong({
    id: s.id,
    title: s.title,
    author: s.author || s.uploader_name || '',
    cover: s.cover_url,
    duration: s.duration,
    bvid: s.bvid,
  }))
  const cover = normalizeCover(infoData.coverUrl)
  return {
    info: {
      id: String(infoData.menuId),
      name: decodeEntities(infoData.title),
      img: cover,
      picUrl: cover,
      desc: decodeEntities(infoData.intro),
      author: decodeEntities(infoData.uname),
      total: Number(infoData.songNum ?? list.length),
      source: 'bili',
    },
    list,
    total: list.length,
  }
}

// ---- 歌单（视频 → 合集/多P 路线，与官方音频区菜单并行） ----
//：B站音频区没有「歌单搜索」接口——menu/rank 与 menu/hit 合计只有 21 个
// 官方歌单，按标题过滤关键词不命中就空列表。社区做法（azusa-player / music-lib 等）是把
// **视频当歌单**：搜索视频 → `wbi/view` 看这条视频是否属于合集(ugc_season) 或是多P(pages>1)
// → 合集用 `seasons_archives_list` 取全量稿件、多P 用 `player/pagelist` 取全部分P。
//
// 实测（2026-12，匿名）：
//   - `x/web-interface/wbi/view` 带 WBI 签名匿名 200，一次返回 pages / ugc_season / owner / stat；
//     普通 `x/web-interface/view` 常 412，走 WBI 稳定。
//   - 20 条视频搜结果 + 5 并发 wbi/view ≈ 1.3~1.8s（合集字段 ep_count、sections[].episodes 都在）。
//   - 搜「古风」20 条里 17 条是合集或多P（season 9 + 多P 8）；搜「周杰伦 合集」10 条里 2 合集、3 多P。
//   - 大合集（745 集）wbi/view 一次返回全量 episodes、体积 1.2MB，走 seasons_archives_list 翻页更省。

const WBI_VIEW_API = 'https://api.bilibili.com/x/web-interface/wbi/view'
const MP_ID_PREFIX = 'bili-mp|'
/** 多P 视频当歌单时的 id 前缀（`bili-mp|<bvid>`） */
export const isBiliMpId = (id: string): boolean => String(id || '').startsWith(MP_ID_PREFIX)
export const parseBiliMpId = (id: string): string => {
  const text = String(id || '')
  return text.startsWith(MP_ID_PREFIX) ? text.slice(MP_ID_PREFIX.length).trim() : ''
}

/** 视频搜结果 → wbi/view 探测容器：并发 5，单个 8s 超时，失败静默跳过 */
const PL_VIEW_CONCURRENCY = 5
const PL_VIEW_TIMEOUT = 8000
const PL_VIEW_LIMIT = 20

const PL_INFLIGHT_VIEW = new Map<string, Promise<any | null>>()
async function fetchWbiViewOnce(bvid: string, mixin: string): Promise<any | null> {
  const hit = PL_INFLIGHT_VIEW.get(bvid)
  if (hit) return hit
  const task = (async () => {
    try {
      const resp = await request<any>(`${WBI_VIEW_API}?${wbiSign({ bvid }, mixin)}`, {
        headers: await headersWithCookie(''),
        timeout: PL_VIEW_TIMEOUT,
      })
      const body: any = resp.body || {}
      if (Number(body.code) !== 0) return null
      return body.data || null
    } catch {
      return null
    }
  })().then(v => v)
  PL_INFLIGHT_VIEW.set(bvid, task)
  task.finally(() => PL_INFLIGHT_VIEW.delete(bvid)).catch(() => {})
  return task
}

/** wbi/view 的 ugc_season → 歌单卡片（id 沿用专辑侧的 `bili-season|<mid>|<season_id>`） */
function seasonToPlaylistCard(ugcSeason: any, hit: any): any | null {
  const sid = String(ugcSeason?.id || '').trim()
  const mid = String(ugcSeason?.mid || hit?._mid || '').trim()
  if (!sid || !mid) return null
  const cover = normalizeCover(String(ugcSeason.cover || hit?.img || ''))
  const ep = Array.isArray(ugcSeason.sections)
    ? ugcSeason.sections.reduce((n: number, s: any) => n + (Array.isArray(s?.episodes) ? s.episodes.length : 0), 0)
    : 0
  return {
    source: 'bili',
    id: `${SEASON_ID_PREFIX}${mid}|${sid}`,
    name: decodeEntities(String(ugcSeason.title || hit?.name || '合集')),
    img: cover,
    picUrl: cover,
    author: decodeEntities(String(hit?.singer || '')),
    total: Number(ugcSeason.ep_count) || ep,
    play_count: Number(ugcSeason?.stat?.view || 0) || undefined,
    desc: decodeEntities(String(ugcSeason.intro || '')),
    meta: { kind: 'season', mid, collectionId: sid, bvid: String(hit?.id || '') },
  }
}

/** 多P 视频 → 歌单卡片（id = `bili-mp|<bvid>`） */
function multipartToPlaylistCard(view: any, hit: any): any | null {
  const bvid = String(view?.bvid || hit?.id || '').trim()
  const pages: any[] = Array.isArray(view?.pages) ? view.pages : []
  if (!bvid || pages.length <= 1) return null
  const cover = normalizeCover(String(view.pic || hit?.img || ''))
  const owner = view.owner || {}
  return {
    source: 'bili',
    id: `${MP_ID_PREFIX}${bvid}`,
    name: decodeEntities(String(view.title || hit?.name || bvid)),
    img: cover,
    picUrl: cover,
    author: decodeEntities(String(owner.name || hit?.singer || '')),
    total: pages.length,
    play_count: Number(view?.stat?.view || 0) || undefined,
    desc: decodeEntities(String(view.desc || '').slice(0, 140)),
    meta: { kind: 'multipart', bvid, mid: String(owner.mid || ''), cid: String(view.cid || pages[0]?.cid || '') },
  }
}

/** 官方音频区菜单（menu/rank + menu/hit 合并去重，共 21~22 个） */
let officialMenuCache: { at: number; menus: any[] } | null = null
const OFFICIAL_MENU_TTL = 10 * 60 * 1000
async function fetchOfficialMenus(): Promise<any[]> {
  if (officialMenuCache && Date.now() - officialMenuCache.at < OFFICIAL_MENU_TTL) return officialMenuCache.menus
  const [rank, hit] = await Promise.allSettled([
    request<any>(`${MENU_API}/menu/rank?pn=1&ps=50`, { headers: await headersWithCookie(''), timeout: 12000 }),
    request<any>(`${MENU_API}/menu/hit?pn=1&ps=50`, { headers: await headersWithCookie(''), timeout: 12000 }),
  ])
  const seen = new Set<string>()
  const list: any[] = []
  for (const r of [rank, hit]) {
    if (r.status !== 'fulfilled') continue
    const menus: any[] = Array.isArray(r.value?.body?.data?.data) ? r.value.body.data.data : []
    for (const m of menus) {
      const id = String(m?.menuId ?? '')
      if (!id || seen.has(id)) continue
      seen.add(id)
      list.push(m)
    }
  }
  if (list.length) officialMenuCache = { at: Date.now(), menus: list }
  return list
}

/** 音乐分区榜单 / 新投稿 → 视频当歌单卡片（合集 + 多P） */
const REGION_CACHE = new Map<string, { at: number; cards: any[] }>()
const REGION_TTL = 10 * 60 * 1000
const REGION_RANKING_API = 'https://api.bilibili.com/x/web-interface/ranking/v2?rid=3&type=all'
const REGION_NEWLIST_API = 'https://api.bilibili.com/x/web-interface/newlist?rid=3&pn=1&ps=50'
/** 榜单/新投稿里最多探多少条 wbi/view 判合集（每条一次上游，控量防风控） */
const REGION_PROBE_LIMIT = 40

async function fetchRegionPlaylistCards(tag: 'hot' | 'new'): Promise<any[]> {
  const cached = REGION_CACHE.get(tag)
  if (cached && Date.now() - cached.at < REGION_TTL) return cached.cards
  const url = tag === 'new' ? REGION_NEWLIST_API : REGION_RANKING_API
  const resp = await request<any>(url, { headers: await headersWithCookie(''), timeout: 15000 })
  const data: any = resp.body?.data || {}
  const raw: any[] = Array.isArray(data.list) ? data.list : (Array.isArray(data.archives) ? data.archives : [])
  const rows = raw
    .map((it: any) => ({
      _bvid: String(it?.bvid || it?.aid || ''),
      source: 'bili',
      id: String(it?.bvid || ''),
      name: decodeEntities(String(it?.title || '')),
      singer: decodeEntities(String(it?.owner?.name || '')),
      img: normalizeCover(String(it?.pic || '')),
      meta: { mid: String(it?.owner?.mid || '') },
      _videos: Number(it?.videos || 0),
    }))
    .filter((it: any) => /^BV[0-9A-Za-z]{8,}$/.test(it.id))
  // 「videos > 1」的直接是多P（省掉 wbi/view 判断）；videos == 1 的还要查 view 判合集，
  // 因为合集(UGC season)在列表接口里看不出来，只有 wbi/view 的 ugc_season 有。
  //
  // 榜单有 97 条、其中 95 条 videos==1：逐条 wbi/view 会打 95 次上游（~95/5 批 ≈ 6s 且吃风控）。
  // 所以只探前 REGION_PROBE_LIMIT 条（实测 40 条里 16 合集 + 1 多P，命中率 ~42%，
  // 前 30 条足够凑一页 20 张卡），多P 那几条不占名额、照样探。
  const mixin = await wbiMixinKey('').catch(() => '')
  const views = new Map<string, any | null>()
  if (mixin) {
    const multi = rows.filter((it: any) => it._videos > 1)
    const singles = rows.filter((it: any) => it._videos <= 1).slice(0, REGION_PROBE_LIMIT)
    await runWithConcurrency([...multi, ...singles], PL_VIEW_CONCURRENCY, async (hit: any) => {
      const view = await fetchWbiViewOnce(hit.id, mixin)
      views.set(hit.id, view)
    })
  }
  const cards: any[] = []
  const seen = new Set<string>()
  for (const hit of rows) {
    const view = views.get(hit.id)
    const season = view?.ugc_season
    let card: any = null
    if (season && season.id) {
      card = seasonToPlaylistCard(season, { ...hit, _mid: hit.meta?.mid || String(view?.owner?.mid || '') })
    } else if (hit._videos > 1 || (Array.isArray(view?.pages) && view!.pages.length > 1)) {
      card = multipartToPlaylistCard(view, hit)
    }
    if (!card || seen.has(card.id)) continue
    seen.add(card.id)
    cards.push(card)
  }
  if (REGION_CACHE.size >= 20 && !REGION_CACHE.has(tag)) {
    const oldest = REGION_CACHE.keys().next().value
    if (oldest !== undefined) REGION_CACHE.delete(oldest)
  }
  REGION_CACHE.set(tag, { at: Date.now(), cards })
  return cards
}

/**
 * 歌单搜索：视频当歌单（合集 / 多P）+ 官方菜单标题过滤兜底。
 * 空关键词 = 官方菜单全量；关键词命中官方菜单的附在第一页视频歌单后面。
 *
 * 翻页语义：视频搜索自带 page，每一页各自探测、各自返回（不能拿第 2 页结果再按
 * `(page-1)*pageSize` 切片 —— 那样第 2 页永远是空的）。
 */
export async function searchPlaylists(keyword: string, page = 1, pageSize = 20): Promise<any> {
  const text = String(keyword || '').trim()
  const pn = Math.max(1, page)
  const size = Math.max(1, Math.min(100, Number(pageSize) || 20))
  const officialRaw = await fetchOfficialMenus().catch(() => [] as any[])
  const officialMatched = text
    ? officialRaw.filter(m => `${m?.title || ''} ${m?.intro || ''}`.toLowerCase().includes(text.toLowerCase()))
    : officialRaw
  const officialCards = officialMatched.map(mapMenuCard)

  if (!text) {
    const start = (pn - 1) * size
    const list = officialCards.slice(start, start + size)
    return { list, total: officialCards.length, allPage: Math.max(1, Math.ceil(officialCards.length / size)) }
  }

  // 视频当歌单：先搜视频，再并发 wbi/view 判合集/多P
  const cards: any[] = []
  const seen = new Set<string>()
  const pushCard = (card: any): void => {
    if (!card || !card.id || seen.has(card.id)) return
    seen.add(card.id)
    cards.push(card)
  }

  let allPage = pn
  try {
    const mixin = await wbiMixinKey('')
    if (mixin) {
      const data = await searchSongs(text, pn, 20)
      const hits = (data.list || []).slice(0, PL_VIEW_LIMIT)
      allPage = Math.max(pn, Number(data.allPage) || pn)
      const views = new Map<string, any | null>()
      await runWithConcurrency(hits, PL_VIEW_CONCURRENCY, async (hit: any) => {
        const bvid = String(hit?.id || '').trim()
        if (!bvid) return
        const view = await fetchWbiViewOnce(bvid, mixin)
        views.set(bvid, view)
      })
      for (const hit of hits) {
        const view = views.get(String(hit?.id || ''))
        if (!view) continue
        const season = view.ugc_season
        if (season && season.id) {
          pushCard(seasonToPlaylistCard(season, { ...hit, _mid: String(view.owner?.mid || hit?.meta?.mid || '') }))
          continue
        }
        const pages: any[] = Array.isArray(view.pages) ? view.pages : []
        if (pages.length > 1) pushCard(multipartToPlaylistCard(view, hit))
      }
    }
  } catch (e: any) {
    console.warn(`[B站歌单] 视频当歌单解析失败（${text}）：${String(e?.message || e).slice(0, 100)}`)
  }

  // 官方菜单命中只在第一页补在后面，避免翻页时重复出现
  if (pn === 1) for (const card of officialCards) pushCard(card)

  const list = cards.slice(0, size)
  const total = cards.length
  return { list, total, allPage: Math.max(allPage, pn) }
}

/** 多P 视频详情：pagelist 取全部分P（标题/时长），wbi/view 补 UP 名与封面 */
async function getMultipartPlaylistDetail(bvid: string): Promise<any> {
  const mixin = await wbiMixinKey('').catch(() => '')
  const [viewRes, pageRes] = await Promise.all([
    mixin ? fetchWbiViewOnce(bvid, mixin) : Promise.resolve(null),
    request<any>(`${PAGELIST_API}?bvid=${encodeURIComponent(bvid)}`, {
      headers: await headersWithCookie(''),
      timeout: 12000,
    }).catch(() => null),
  ])
  const pagesRaw: any[] = Array.isArray(pageRes?.body?.data) ? pageRes.body.data : []
  const viewPages: any[] = Array.isArray(viewRes?.pages) ? viewRes.pages : []
  const pages = pagesRaw.length ? pagesRaw : viewPages
  if (!pages.length) throw new Error('B站视频没有可用的分P')
  const ownerName = decodeEntities(String(viewRes?.owner?.name || ''))
  const mid = String(viewRes?.owner?.mid || '')
  const rootTitle = decodeEntities(String(viewRes?.title || bvid))
  const cover = normalizeCover(String(viewRes?.pic || pages[0]?.first_frame || ''))
  const list = pages.map((p: any) => {
    const part = decodeEntities(String(p?.part || ''))
    const name = part && part !== rootTitle ? part : rootTitle
    return toBiliSong({
      bvid,
      title: name,
      author: ownerName,
      pic: normalizeCover(String(p?.first_frame || viewRes?.pic || '')),
      duration: p?.duration,
      mid,
      cid: String(p?.cid || ''),
    })
  }).filter(Boolean)
  const totalDurationSec = list.reduce((s: number, it: any) => s + (biliSongDurationSec(it) || 0), 0)
  multipageCountCache.set(bvid, { at: Date.now(), videos: pages.length, totalDurationSec })
  return {
    info: {
      id: `${MP_ID_PREFIX}${bvid}`,
      name: rootTitle,
      img: cover,
      picUrl: cover,
      author: ownerName,
      desc: decodeEntities(String(viewRes?.desc || '').slice(0, 200)),
      total: list.length,
      source: 'bili',
    },
    list,
    total: list.length,
    totalDurationSec,
  }
}

/** 音频流（MAID）→ 直链，优先级高于视频（bvid）路径 */
async function fetchAudioStream(auid: string, quality: string, cookie: string): Promise<BilibiliStream> {
  // ⚠️ 2026-10-30 实测（手册 P-0959）：music-service-c/web/url 的 quality 参数（0=128K/1=192K/2=320K/3=FLAC，
  // 见 wood3n/biu 项目的注释）**服务端实际忽略**——0/1/2/3 四档返回同一个文件。
  // B站音频区每首歌只有官方上传的一档流，实测 112s/2.73MB ≈ 195kbps ≈ 192k AAC。
  // 所以请求值只按档位给个建议值，返回时如实标 192k 上限，不虚标 320k/flac。
  const qMap: Record<string, number> = { '128k': 0, '192k': 1, '320k': 2, flac: 3, flac24bit: 3, atmos: 3, master: 3 }
  const qn = qMap[quality] ?? 2
  const params = new URLSearchParams({ sid: auid, privilege: '2', quality: String(qn) })
  const resp = await request<any>(`${MENU_API}/url?${params.toString()}`, {
    headers: await headersWithCookie(cookie),
    timeout: 15000,
  })
  const body: any = resp.body || {}
  if (Number(body.code) !== 0) throw new Error(`B站音频取流失败（code=${body.code} ${body.msg || ''}）`)
  const cdns: string[] = Array.isArray(body.data?.cdns) ? body.data.cdns : []
  if (!cdns.length) throw new Error('B站音频未返回可用 cdns（可能无版权或需登录）')
  const isPreview = Number(body.data?.type) === -1
  // 服务端忽略 quality：B站音频区实际最高 192k，高于此的请求如实降标
  const actualQuality = (QUALITY_RANK[quality] ?? 3) > (QUALITY_RANK['192k'] ?? 3) ? '192k' : quality
  // web/url 的 cdns 本身就是一个镜像列表：主链用第一条，其余按 host 去重留作备份
  const seenCdnHosts = new Set<string>()
  try { seenCdnHosts.add(new URL(cdns[0]).hostname.toLowerCase()) } catch { /* 坏 URL */ }
  const backupUrls: string[] = []
  for (const c of cdns.slice(1)) {
    let host = ''
    try { host = new URL(c).hostname.toLowerCase() } catch { continue }
    if (!host || seenCdnHosts.has(host)) continue
    seenCdnHosts.add(host)
    backupUrls.push(c)
    if (backupUrls.length >= 3) break
  }
  return {
    url: cdns[0],
    quality: actualQuality,
    via: `audio:q${qn}${isPreview ? '(试听)' : ''}`,
    ext: extFromUrl(cdns[0]) || 'm4a',
    ...(backupUrls.length ? { backupUrls } : {}),
  }
}

// ---------------------------------------------------------------------------
// 歌手 / 专辑维度
//
// B站没有「歌手」「专辑」实体，这里给两层映射，都在界面上标了来源，不会伪装成别的平台：
//   歌手 → UP 主（search_type=bili_user）。点进去用「UP 主名」搜视频、再按 mid 过滤，
//          拿到的是该 UP 主的投稿，不需要 WBI 签名（space/wbi 那套很容易 412）。
//   专辑 → 「视频合集」：把关键词包装成一条虚拟专辑（id 里带 `kw|` 前缀 + base64 关键词），
//          点进去就是该关键词的视频列表。B站确实没有专辑，这是能给出的最接近的东西。
// ---------------------------------------------------------------------------

const CARD_API = 'https://api.bilibili.com/x/web-interface/card'

/** 虚拟专辑 id：`bili-kw|<base64url(关键词)>` */
const KW_ALBUM_PREFIX = 'bili-kw|'

const encodeKeywordId = (keyword: string): string =>
  KW_ALBUM_PREFIX + Buffer.from(String(keyword || ''), 'utf8').toString('base64url')

/** 解析虚拟专辑 id；不是虚拟专辑就返回空串 */
export const decodeKeywordId = (id: string): string => {
  const text = String(id || '')
  if (!text.startsWith(KW_ALBUM_PREFIX)) return ''
  try {
    return Buffer.from(text.slice(KW_ALBUM_PREFIX.length), 'base64url').toString('utf8')
  } catch {
    return ''
  }
}

export const isKeywordAlbumId = (id: string): boolean => String(id || '').startsWith(KW_ALBUM_PREFIX)

// ---- 搜索结果与关键词的贴近度（决定「这张合集」用哪条视频当门面） ----
//
// 一次 B站视频搜索会回 50 条，标题相关度差别很大，而且**第一条往往不是最相关的**：
// 实测搜「【推荐歌单】2026年最火的热门歌曲合集，好听的流行音乐合集」，
// 第一条是「2026网络最好听100首热门歌曲」（相似度 0.44），
// 真正那条一模一样的标题排在第二位（相似度 1.0）。
// 原来直接取 hits[0] 当封面和歌单名，用户看到的就是「搜出来的和 B站对不上」。

/** 归一化：剥高亮标签、全角转半角、只留字母数字与汉字 */
const normalizeTitle = (text: string): string =>
  String(text || '')
    .replace(/<[^>]+>/g, '')
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')

function bigramCount(text: string): Map<string, number> {
  const map = new Map<string, number>()
  if (text.length < 2) {
    if (text) map.set(text, 1)
    return map
  }
  for (let i = 0; i < text.length - 1; i++) {
    const gram = text.slice(i, i + 2)
    map.set(gram, (map.get(gram) || 0) + 1)
  }
  return map
}

/** 0~1，1 表示归一化后完全一致；包含关系（「标题｜分P版」）给 0.8 以上 */
export function titleSimilarity(a: string, b: string): number {
  const x = normalizeTitle(a)
  const y = normalizeTitle(b)
  if (!x || !y) return 0
  if (x === y) return 1
  if (x.includes(y) || y.includes(x)) {
    const shortRatio = Math.min(x.length, y.length) / Math.max(x.length, y.length)
    return 0.8 + 0.19 * shortRatio
  }
  const bx = bigramCount(x)
  const by = bigramCount(y)
  let inter = 0
  let total = 0
  bx.forEach((n, gram) => {
    total += n
    const m = by.get(gram)
    if (m) inter += Math.min(n, m)
  })
  by.forEach(n => { total += n })
  if (!total) return 0
  return Math.min(1, (2 * inter) / total)
}

/**
 * 关键词字符**按顺序**被候选覆盖的比例（0~1）。
 *
 * 为什么要这个：中文标题里漏字/多字很常见，用户搜「神仙诗班」，
 * 真合集叫「神仙**唱**诗班」，bigram 相似度只有 0.2（差一个字就跨了两个 bigram），
 * 但「神仙诗班」四个字按顺序都出现在「神仙唱诗班」里 → 覆盖率 1.0。
 * 只用它判定太松（长标题里总能凑出子序列），所以和 bigram 相似度一起加权。
 */
export function subsequenceCoverage(short: string, long: string): number {
  const s = normalizeTitle(short)
  const l = normalizeTitle(long)
  if (!s || !l) return 0
  if (l.includes(s)) return 1
  let i = 0
  for (let j = 0; j < l.length && i < s.length; j++) {
    if (l[j] === s[i]) i++
  }
  return i / s.length
}

/**
 * 从视频标题里抽出「系列 / 合集名前缀」。
 *
 * B站 UP 主的系列视频几乎都写成「【合集名】丨本期标题」「《合集名》- 本期」，
 * 这个前缀往往**和合集名一字不差**，是「搜视频 → 找合集」之间唯一的桥：
 * 实测少吆的 7 条投稿前缀都是「【神仙唱诗班】」，而他名下的合集就叫
 * 「合集·【神仙唱诗班】丨神仙唱歌给你听还不够你拽的」。
 */
export function extractTitlePrefix(title: string): string {
  const raw = String(title || '').replace(/<[^>]+>/g, '').trim()
  if (!raw) return ''
  // 1) 方括号/书名号里的内容（取第一个有实义且不太短的）
  const brackets = raw.match(/【([^】]{2,40})】|「([^」]{2,40})」|『([^』]{2,40})』|《([^》]{2,40})》/g)
  if (brackets) {
    for (const item of brackets) {
      const text = item.replace(/^[【「『《]|[】」』》]$/g, '').trim()
      if (text.length >= 2) return text
    }
  }
  // 2) 没有括号：按分隔符取第一段（「神仙诗班 丨 某某」→「神仙诗班」）
  const seg = raw.split(/[丨｜|｜/\\:：,，、\-—–~～!！?？]+/).map(s => s.trim()).find(s => s.length >= 2)
  return seg || raw.slice(0, 30)
}

/**
 * 专辑搜索关键词清洗。
 *
 * 用户经常把 B站 的**整行合集标题**粘进搜索框（截图里就是
 * 「合集：『神仙诗班』｜『神仙唱歌给你听还不够你拽的」），
 * 直接拿这串去搜视频，B站的召回会被拆得七零八落，返回一堆无关视频
 * （实测搜出「中国唱诗班--《相思》」）。这里剥掉标记、按分隔符取最靠前的一段。
 */
export function cleanAlbumKeyword(raw: string): string {
  let text = String(raw || '').replace(/<[^>]+>/g, '').trim()
  if (!text) return ''
  text = text.replace(/^[\s　]*(合集|系列|专辑|合辑|歌单)\s*[·:：\-—]?\s*/u, '')
  // 包裹符一律当分隔符：`【周杰伦】范特西` → `周杰伦 | 范特西`
  const parts = text
    .replace(/[【「『《\[(（"'“”]/g, ' ')
    .replace(/[】」』》\])）"'“”]/g, ' | ')
    .split(/[丨｜|/\\:：,，、;；!！?？~～|]+/)
    .map(seg => seg.trim())
    .filter(seg => seg.length >= 2)
  if (!parts.length) return text.replace(/[^\p{L}\p{N}]+/gu, '').trim()
  return parts[0]
}

/**
 * 合集名与关键词的匹配分（0~1）。
 *
 * 合集名常带一串包装（「合集·【神仙唱诗班】丨神仙唱歌给你听还不够你拽的」），
 * 直接和「神仙诗班」比 bigram 只有 0.2。所以两边都先归一化成「系列名」再比：
 * 合集名取方括号里的核心名（神仙唱诗班），关键词先清洗；
 * 分值取「bigram 相似度」与「字符覆盖率（带长度惩罚）」的较大值 ——
 * 前者管一字不差，后者管漏字/错字（神仙诗班 ↔ 神仙唱诗班）。
 */
export function albumMatchScore(keyword: string, albumName: string): number {
  const raw = String(albumName || '')
  const kw = cleanAlbumKeyword(keyword) || String(keyword || '')
  const nk = normalizeTitle(kw)
  const names = [raw, extractTitlePrefix(raw) || raw]
    .map(s => normalizeTitle(s))
    .filter(Boolean)
  if (!nk || !names.length) return 0
  let best = 0
  for (const nm of names) {
    const dice = titleSimilarity(nm, nk)
    const cov = subsequenceCoverage(nk, nm)
    // 合集名通常比关键词长（带「合集·」「丨后半句」），长太多就按比例衰减覆盖率
    const ratio = Math.min(1, (nk.length + 4) / Math.max(nk.length + 4, nm.length))
    best = Math.max(best, dice, cov * ratio)
  }
  return best
}

/**
 * 标题 vs 关键词的匹配分（用于「视频标题直接当书名」的多P/虚拟专辑通道）。
 *
 * `albumMatchScore` 是给「合集名」比 keyword 用的：合集名通常比关键词长很多，
 * 所以有长度惩罚。而多P 视频的标题就是书名本身（「【400回全本】长篇评书《白眉大侠》，单田芳播讲」），
 * 用户搜「单田芳 评书」这种两段词时整串比只有 0.24 —— 其实标题里两个词都在，应该算命中。
 * 所以这里：整串分 与「按空格/标点拆词后各词分的最小值」取大者。
 */
export function titleAlbumScore(keyword: string, title: string): number {
  const whole = albumMatchScore(keyword, title)
  const parts = String(keyword || '')
    .split(/[\s　,，、;；|丨/\\]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 2)
  if (parts.length < 2) return whole
  const each = parts.map(part => albumMatchScore(part, title))
  return Math.max(whole, Math.min(...each))
}

/** 挑最贴近关键词的一条；同分保留靠前的（B站综合排序本身就是从相关到不相关） */
export function pickClosestVideo<T extends { name?: string }>(hits: T[], keyword: string): { item: T | null, score: number } {
  let item: T | null = null
  let best = -1
  for (const hit of hits || []) {
    const score = titleSimilarity(String(hit?.name || ''), keyword)
    if (score > best) {
      best = score
      item = hit
    }
  }
  return { item, score: best < 0 ? 0 : best }
}

// ---- UP 主投稿 / 合集 / 系列（B站「歌手 / 专辑」维度的真实数据源） ----
//
// 背景（2026-10-31 实测，用户反馈「B站搜歌手点开没有列表」）：
// 早先的实现是「拿 UP 主名当关键词搜视频、再按 mid 过滤」，名字越通用越惨 ——
// 「全球热门音乐推荐」（258 个投稿）、「热门音乐秀」（196 个）前 3 页一条都匹配不上，
// 用户点开歌手就是空列表。而且「专辑」tab 直接返回空列表，永远没有内容。
//
// 现在按可靠度排三层取数，任何一层拿到东西就不会是空列表：
//   1) 官方投稿接口 x/space/arc/search —— 最准（真实分页 + 总数），但风控极严：
//      匿名请求 412、连刷几次就 -799「请求过于频繁」（同一个出口 IP 会长时间被限）。
//      所以：必须带账号 Cookie、加熔断（连续失败冷却 30 分钟）和 10 分钟缓存，失败静默降级。
//   2) 名搜兜底：搜 3 页（150 条）按 mid 过滤，即原来的做法。
//   3) 合集兜底：UP 主的「合集(season) / 系列(series)」里的稿件并进来 —— 这两条接口实测
//      匿名稳定 200，是最保底的内容来源，也正好是「专辑」维度的数据源。
//
// 专辑维度：B站没有专辑实体，但 UP 主确实有「合集/系列」，那就是他的一张专辑，
// 直接把合集/系列当专辑返回（id 编成 bili-season|<mid>|<id> / bili-series|<mid>|<id>）。

const SPACE_ARC_API = 'https://api.bilibili.com/x/space/arc/search'
const SEASONS_API = 'https://api.bilibili.com/x/polymer/web-space/seasons_series_list'
const SEASON_ARCHIVES_API = 'https://api.bilibili.com/x/polymer/web-space/seasons_archives_list'
const SERIES_ARCHIVES_API = 'https://api.bilibili.com/x/series/archives'
const SEASON_ID_PREFIX = 'bili-season|'
const SERIES_ID_PREFIX = 'bili-series|'

/** 投稿接口熔断：连续失败就冷却，避免每次点歌手白等一次 412/-799。
 *  冷却从 30 分钟收到 5 分钟：风控多是短时触发，冷却太久会出现
 *  「点歌手一会儿有歌、一会儿空列表，且要等半小时」的观感。 */
let arcFailStreak = 0
let arcBlockedUntil = 0
const ARC_COOLDOWN_MS = 5 * 60 * 1000

const videoCache = new Map<string, { at: number; list: any[]; total: number }>()
const VIDEO_TTL = 10 * 60 * 1000
/** 取到空结果后的短暂冷却：避免用户连点把上游打爆，但绝不像以前那样把「空」缓存 10 分钟 */
const videoNegCache = new Map<string, number>()
const VIDEO_NEG_TTL = 60 * 1000

/** 合集/系列列表缓存（按 mid） */
const collectionCache = new Map<string, { at: number; seasons: any[]; series: any[] }>()
const COLLECTION_TTL = 10 * 60 * 1000
/** 合集接口失败后的短暂冷却（以前失败会把「空合集」写进正常缓存，专辑 tab 白 10 分钟） */
const collectionNegCache = new Map<string, number>()
const COLLECTION_NEG_TTL = 60 * 1000

export function parseBiliVideoId(id: string): { kind: 'season' | 'series'; mid: string; cid: string } | null {
  const text = String(id || '')
  for (const [prefix, kind] of [[SEASON_ID_PREFIX, 'season'], [SERIES_ID_PREFIX, 'series']] as const) {
    if (!text.startsWith(prefix)) continue
    const rest = text.slice(prefix.length)
    const idx = rest.indexOf('|')
    if (idx <= 0) return null
    const mid = rest.slice(0, idx)
    const cid = rest.slice(idx + 1)
    if (!/^\d+$/.test(mid) || !/^\d+$/.test(cid)) return null
    return { kind, mid, cid }
  }
  return null
}

/** 统一的「稿件 → 歌曲」结构，字段与 searchSongs 的返回保持一致 */
function toBiliSong(o: {
  bvid?: string
  title?: string
  author?: string
  pic?: string
  duration?: number | string
  /** UP 主 mid：带上它前端点作者名就能进 UP 主页 */
  mid?: string
  /** 分P 的 cid：多P 歌单里每首都不同，播放时 pickIds 直接用它，不再查 pagelist */
  cid?: string
}): any | null {
  const bvid = String(o.bvid || '').trim()
  if (!bvid) return null
  // 两个接口的时长格式不一样：投稿列表给 "MM:SS"/"H:MM:SS" 字符串，合集给秒数
  let sec = 0
  const raw = o.duration
  if (typeof raw === 'string' && raw.includes(':')) {
    sec = raw.split(':').map(Number).reduce((acc, n) => acc * 60 + (Number.isFinite(n) ? n : 0), 0)
  } else {
    sec = Number(raw) || 0
  }
  const upMid = String(o.mid || '').trim()
  const upName = decodeEntities(String(o.author || ''))
  // 多P 歌单里每首对应一个分P：id 带上 cid（`BVxxx|123`），pickIds 会直接拿这个 cid 取流，
  // 避免 132P 视频的每首都在播放时回查 pagelist（而且 pagelist 首条永远是 P1，会串到第一首）
  const cid = String(o.cid || '').trim()
  const songId = cid ? `${bvid}|${cid}` : bvid
  return {
    source: 'bili',
    id: songId,
    songmid: songId,
    name: cleanBiliTitle(decodeEntities(String(o.title || ''))) || bvid,
    originalName: decodeEntities(String(o.title || '')) || bvid,
    singer: upName,
    albumName: '',
    albumId: '',
    interval: secToInterval(sec),
    img: normalizeCover(String(o.pic || '')),
    types: [{ type: '128k' }, { type: '320k' }, { type: 'flac' }, { type: 'flac24bit' }],
    _types: {},
    typeUrl: {},
    artistId: upMid || undefined,
    artistName: upName || undefined,
    singerId: upMid || undefined,
    meta: { bvid, mid: upMid, ...(cid ? { cid } : {}), originalTitle: decodeEntities(String(o.title || '')) },
  }
}

/**
 * 官方 UP 主投稿接口（一页）。
 * 实测（2026-12-26，120）：
 *   - 老免签接口 `/x/space/arc/search` 匿名一律 HTTP 412；带账号 Cookie 也常返回 -799 请求繁忙。
 *   - WBI 签名版 `/x/space/wbi/arc/search` **必须带已登录 B站 Cookie**：带账号 Cookie 实测 code=0 正常分页。
 * 因此：无账号 Cookie 时不打上游（直接抛错走 getUserVideos 的名搜+合集兜底），有 Cookie 时走 WBI 签名版并遇风控补签重试一次。
 */
async function spaceArcPage(
  mid: string,
  pn: number,
  ps: number,
  order: 'click' | 'pubdate',
  uname = '',
): Promise<{ list: any[]; total: number }> {
  if (Date.now() < arcBlockedUntil) throw new Error('B站投稿接口冷却中')
  const account = store.getCookie('bili') || ''
  if (!account) throw new Error('未配置 B站账号 Cookie，投稿接口需登录态（跳过官方接口走名搜/合集兜底）')
  const SPACE_WBI_ARC_API = 'https://api.bilibili.com/x/space/wbi/arc/search'

  const sendArc = async (mix: string) => {
    const query = wbiSign({ mid, pn, ps, order, tid: 0, platform: 'web', web_location: 1550101 }, mix)
    return request<any>(`${SPACE_WBI_ARC_API}?${query}`, { headers: await headersWithCookie(account), timeout: 12000 })
  }
  let mix = await wbiMixinKey(account)
  if (!mix) throw new Error('B站 WBI 口令获取失败')
  let resp = await sendArc(mix)
  const body0: any = resp.body || {}
  const needResign = resp.statusCode === 412 || Number(body0.code) === -352 || Number(body0.code) === -412 || isVoucherOnly(body0)
  if (needResign) {
    const fresh = await wbiMixinKey(account, true).catch(() => '')
    if (fresh) {
      mix = fresh
      await new Promise(r => setTimeout(r, 800))
      resp = await sendArc(mix)
    }
  }
  const body: any = resp.body || {}
  if (resp.statusCode === 412 || isVoucherOnly(body)) {
    arcFailStreak += 1
    if (arcFailStreak >= 2) arcBlockedUntil = Date.now() + ARC_COOLDOWN_MS
    throw new Error('B站投稿接口被风控（HTTP 412 / v_voucher）')
  }
  const code = Number(body.code)
  if (code !== 0) {
    // -799 请求过于频繁 / -352 风控：都算接口不可用，直接熔断免得每次点都白等
    if (code === -799 || code === -352 || code === -412) {
      arcFailStreak += 1
      if (arcFailStreak >= 2) arcBlockedUntil = Date.now() + ARC_COOLDOWN_MS
    }
    throw new Error(`B站投稿接口失败（code=${code}，${body.message || '无返回'}）`)
  }
  arcFailStreak = 0
  const vlist: any[] = Array.isArray(body.data?.list?.vlist) ? body.data.list.vlist : []
  const total = Number(body.data?.page?.count) || 0
  const list = vlist
    .map(item => toBiliSong({
      bvid: item?.bvid,
      title: item?.title,
      // 投稿列表的 vlist 里没有 author 字段，用 UP 主名兜底（避免歌手列显示「-」）
      author: item?.author || uname,
      pic: item?.pic,
      duration: item?.length,
      mid,
      cid: item?.cid ? String(item.cid) : undefined,
    }))
    .filter(Boolean) as any[]
  return { list, total }
}

/** UP 主的合集(season) + 系列(series)。匿名可用的稳定接口 */
async function listCollections(mid: string): Promise<{ seasons: any[]; series: any[] }> {
  const cached = collectionCache.get(mid)
  if (cached && Date.now() - cached.at < COLLECTION_TTL) return { seasons: cached.seasons, series: cached.series }
  const useStale = (): { seasons: any[]; series: any[] } => cached
    ? { seasons: cached.seasons, series: cached.series }
    : { seasons: [], series: [] }
  if ((collectionNegCache.get(mid) || 0) > Date.now()) return useStale()
  let body: any
  try {
    const resp = await request<any>(
      `${SEASONS_API}?mid=${encodeURIComponent(mid)}&page_num=1&page_size=10`,
      { headers: await headersWithCookie(''), timeout: 12000 },
    )
    body = resp.body || {}
  } catch {
    // 网络/超时：只记 60 秒冷却，不动正常缓存
    collectionNegCache.set(mid, Date.now() + COLLECTION_NEG_TTL)
    return useStale()
  }
  if (Number(body.code) !== 0) {
    collectionNegCache.set(mid, Date.now() + COLLECTION_NEG_TTL)
    return useStale()
  }
  const lists: any = body.data?.items_lists || {}
  const seasons: any[] = Array.isArray(lists.seasons_list) ? lists.seasons_list : []
  const series: any[] = Array.isArray(lists.series_list) ? lists.series_list : []
  // 接口成功返回（哪怕是「这个 UP 确实没有合集」）才写正常缓存
  collectionCache.set(mid, { at: Date.now(), seasons, series })
  return { seasons, series }
}

/** 合集 / 系列 里的稿件（一页） */
async function listCollectionArchives(
  kind: 'season' | 'series',
  mid: string,
  cid: string,
  pageNum = 1,
  pageSize = 50,
  uname = '',
): Promise<{ list: any[]; total: number }> {
  // 系列(`x/series/archives`)默认按投稿时间倒序（sort=desc → 最新在前），
  // 实测同一系列 sort=asc 就是「最早在前」。有声书/歌单章节要的是第 1 集在前，
  // 所以统一取 asc，和合集(pagelist/手动序多为正序)保持同一方向 ——
  // 前端 audiobook_manager.js 因此把 bili 当成「原生升序」，不再整体 reverse。
  const url = kind === 'season'
    ? `${SEASON_ARCHIVES_API}?mid=${encodeURIComponent(mid)}&season_id=${encodeURIComponent(cid)}&page_num=${pageNum}&page_size=${pageSize}`
    : `${SERIES_ARCHIVES_API}?mid=${encodeURIComponent(mid)}&series_id=${encodeURIComponent(cid)}&only_normal=true&sort=asc&pn=${pageNum}&ps=${pageSize}`
  const resp = await request<any>(url, { headers: await headersWithCookie(''), timeout: 12000 })
  const body: any = resp.body || {}
  if (Number(body.code) !== 0) return { list: [], total: 0 }
  const archives: any[] = Array.isArray(body.data?.archives) ? body.data.archives : []
  const total = Number(body.data?.page?.total) || archives.length
  const list = archives
    .map(item => toBiliSong({
      bvid: item?.bvid,
      title: item?.title,
      // 合集/系列的稿件不一定带作者名，用调用方传进来的 UP 名兜底
      author: item?.author || uname,
      pic: item?.pic,
      duration: item?.duration,
      mid,
    }))
    .filter(Boolean) as any[]
  return { list, total }
}

/** 把合集/系列里的稿件摊平成歌单（用于「点开歌手但没有投稿列表」的兜底） */
async function collectFromCollections(mid: string, uname = ''): Promise<any[]> {
  let cols: { seasons: any[]; series: any[] }
  try {
    cols = await listCollections(mid)
  } catch {
    return []
  }
  const out: any[] = []
  const tasks: Array<Promise<{ list: any[]; total: number }>> = []
  for (const s of cols.seasons.slice(0, 3)) {
    const sid = String(s?.meta?.season_id || '')
    if (sid) tasks.push(listCollectionArchives('season', mid, sid, 1, 50, uname))
  }
  for (const s of cols.series.slice(0, 3)) {
    const sid = String(s?.meta?.series_id || '')
    if (sid) tasks.push(listCollectionArchives('series', mid, sid, 1, 50, uname))
  }
  const results = await Promise.all(tasks.map(t => t.catch(() => ({ list: [], total: 0 }))))
  const seen = new Set<string>()
  for (const r of results) {
    for (const item of r.list) {
      const key = String(item.id)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(item)
    }
  }
  return out
}


/** 搜 UP 主（= 歌手维度）。返回结构与其它平台的 extendSearch.searchSinger 对齐 */
export async function searchUsers(keyword: string, page = 1, pageSize = 20): Promise<{
  list: any[]
  total: number
  allPage: number
}> {
  const resp = await searchTypeRequest({
    search_type: 'bili_user',
    keyword,
    page,
    page_size: pageSize,
  })
  const body: any = resp.body || {}
  if (Number(body.code) !== 0) {
    throw new Error(`B站 UP 主搜索失败（code=${body.code ?? '-'}，${body.message || '无返回'}）`)
  }
  const rawList: any[] = Array.isArray(body.data?.result) ? body.data.result : []
  const list = rawList
    .filter(item => item && item.mid)
    .map(item => {
      const mid = String(item.mid)
      const videos = Number(item.videos) || 0
      return {
        source: 'bili',
        // 歌手 id 直接用 mid，artistDetail / artistSongs 都按它查
        id: mid,
        name: decodeEntities(item.uname) || `UP主${mid}`,
        picUrl: normalizeCover(item.upic),
        // 简介放 alias，卡片上显示一行，和别的平台一致
        alias: item.usign ? [decodeEntities(item.usign)] : [],
        musicSize: videos,
        albumSize: 0,
        meta: { mid, fans: Number(item.fans) || 0, isUp: true },
      }
    })

  const total = Number(body.data?.numResults || list.length)
  const allPage = Number(body.data?.numPages || Math.max(1, Math.ceil(total / pageSize)))
  return { list, total, allPage }
}

/** UP 主名片 → 歌手详情。card 接口免签，实测 mid=2 直接 200 */
export async function getUserCard(mid: string): Promise<any> {
  const id = String(mid || '').trim()
  if (!/^\d+$/.test(id)) throw new Error('B站 UP 主 id 不合法')
  const resp = await request<any>(`${CARD_API}?mid=${encodeURIComponent(id)}`, {
    headers: await headersWithCookie(''),
    timeout: 12000,
  })
  const body: any = resp.body || {}
  if (Number(body.code) !== 0) {
    throw new Error(`B站 UP 主信息获取失败（code=${body.code ?? '-'}，${body.message || '无返回'}）`)
  }
  const card: any = body.data?.card || {}
  // 「专辑数」= 该 UP 的合集 + 系列数。以前硬编码 0，歌手页头部永远显示「0 专辑」，
  // 而专辑 tab 里明明有内容（同一个 UP 的 collectionCache 已经查过一次，这里基本不额外耗时）
  const cols = await listCollections(id).catch(() => null)
  const albumSize = cols ? cols.seasons.length + cols.series.length : 0
  return {
    source: 'bili',
    id,
    name: decodeEntities(card.name) || id,
    avatar: normalizeCover(card.face),
    picUrl: normalizeCover(card.face),
    desc: decodeEntities(card.sign) || '',
    musicSize: Number(body.data?.archive_count) || 0,
    albumSize,
    // 粉丝数借 alias 透出，卡片上不额外占位
    alias: Number(card.fans) ? [`${Number(card.fans)} 粉丝`] : [],
  }
}

/**
 * UP 主作品列表（= 歌手歌曲维度）。
 *
 * 三层取数（见上方注释）：官方投稿 → 名搜过滤 → 合集兜底。
 * 只返回一页：服务端 artistSongs 会按页循环拉；这里第一页给满 100 条，
 * 后续页返回空让循环立刻收敛（否则一个接口要打十几次上游，必被风控）。
 */
export async function getUserVideos(mid: string, uname: string, page = 1, pageSize = 100): Promise<{
  source: string
  list: any[]
  total: number
}> {
  const id = String(mid || '').trim()
  const name = String(uname || '').trim()
  if (!/^\d+$/.test(id)) return { source: 'bili', list: [], total: 0 }
  if (Math.max(1, page) > 1) return { source: 'bili', list: [], total: 0 }

  const cached = videoCache.get(id)
  if (cached && Date.now() - cached.at < VIDEO_TTL) {
    return { source: 'bili', list: cached.list, total: cached.total }
  }
  // 刚取到空结果：60 秒内不重复打上游，但优先用旧数据兜底
  if ((videoNegCache.get(id) || 0) > Date.now()) {
    if (cached) return { source: 'bili', list: cached.list, total: cached.total }
    return { source: 'bili', list: [], total: 0 }
  }

  const collected: any[] = []
  const seen = new Set<string>()
  const push = (items: any[]): void => {
    for (const item of items) {
      const key = String(item?.id || '')
      if (!key || seen.has(key)) continue
      seen.add(key)
      collected.push(item)
    }
  }

  let total = 0
  let fromArc = 0
  // 1) 官方投稿接口（最准）。风控失败就静默降级，不打扰用户
  try {
    for (const pn of [1, 2]) {
      const r = await spaceArcPage(id, pn, 50, 'pubdate', name)
      total = r.total || total
      fromArc += r.list.length
      push(r.list)
      if (r.list.length < 50) break
    }
  } catch {
    /* 落第 2 层 */
  }

  // 2) 名搜兜底：名字越通用命中越差，所以多扫几页
  if (collected.length === 0 && name) {
    for (let p = 1; p <= 5; p++) {
      let data: { list: any[] }
      try {
        data = await searchSongs(name, p, BILI_SEARCH_PAGE_SIZE)
      } catch {
        break
      }
      for (const item of data.list) {
        const itemMid = String(item?.meta?.mid || '')
        const sameAuthor = itemMid ? itemMid === id : String(item.singer || '').trim() === name
        if (sameAuthor) push([item])
      }
      if (data.list.length < BILI_SEARCH_PAGE_SIZE) break
    }
  }

  // 3) 合集兜底：名搜只捞到零星几条（通用名 UP 主常见）或一条没有时，
  //    把合集/系列里的稿件并进来 —— 保证「点开歌手」看到的是他那批歌，而不是三五条
  const beforeCollections = collected.length
  if (collected.length < 20) {
    push(await collectFromCollections(id, name))
  }

  const finalTotal = total || collected.length
  const list = collected.slice(0, Math.max(1, pageSize))
  if (list.length === 0) {
    // 三层都没拿到：不要把「空」缓存 10 分钟（以前一次风控就能让歌手页空半天），
    // 只记 60 秒冷却，并把上次的好数据顶上
    videoNegCache.set(id, Date.now() + VIDEO_NEG_TTL)
    if (cached) {
      console.warn(`[B站] UP ${name || id} 作品列表本次为空，回退上次缓存的 ${cached.list.length} 条`)
      return { source: 'bili', list: cached.list, total: cached.total }
    }
    console.warn(`[B站] UP ${name || id} 作品列表为空（官方接口 / 名搜 / 合集 都没有结果）`)
    return { source: 'bili', list: [], total: 0 }
  }
  console.log(`[B站] UP ${name || id} 作品：官方 ${fromArc} 条，名搜+合集 ${beforeCollections}→${collected.length} 条，返回 ${list.length} 条`)
  videoCache.set(id, { at: Date.now(), list, total: finalTotal })
  return { source: 'bili', list, total: finalTotal }
}

/**
 * 歌手 → 专辑列表：用 UP 主的「合集(season) / 系列(series)」当专辑。
 * 以前这里恒返回空数组，界面上点「专辑」永远是空白。
 */
export async function getArtistAlbums(mid: string, page = 1, upName = ''): Promise<{
  source: string
  list: any[]
  total: number
}> {
  const id = String(mid || '').trim()
  if (!/^\d+$/.test(id) || Math.max(1, page) > 1) return { source: 'bili', list: [], total: 0 }
  let cols: { seasons: any[]; series: any[] }
  try {
    cols = await listCollections(id)
  } catch {
    return { source: 'bili', list: [], total: 0 }
  }
  const name = upName || (await getUserCard(id).catch(() => null))?.name || ''
  const list: any[] = []
  for (const s of cols.seasons) {
    const meta = s?.meta || {}
    const sid = String(meta.season_id || '')
    if (!sid) continue
    list.push({
      source: 'bili',
      id: `${SEASON_ID_PREFIX}${id}|${sid}`,
      name: decodeEntities(meta.name) || '合集',
      picUrl: normalizeCover(meta.cover),
      singer: name,
      songCount: Number(meta.total) || (Array.isArray(s.archives) ? s.archives.length : 0),
      publishTime: '',
      meta: { mid: id, kind: 'season', collectionId: sid },
    })
  }
  for (const s of cols.series) {
    const meta = s?.meta || {}
    const sid = String(meta.series_id || '')
    if (!sid) continue
    list.push({
      source: 'bili',
      id: `${SERIES_ID_PREFIX}${id}|${sid}`,
      name: decodeEntities(meta.name) || '系列',
      picUrl: normalizeCover(meta.cover),
      singer: name,
      songCount: Number(meta.total) || (Array.isArray(s.archives) ? s.archives.length : 0),
      publishTime: '',
      meta: { mid: id, kind: 'series', collectionId: sid },
    })
  }
  return { source: 'bili', list, total: list.length }
}

/** 虚拟专辑的歌曲列表 / 合集与系列的歌曲列表 */
export async function getAlbumSongs(id: string): Promise<{
  source: string
  list: any[]
  total: number
  name?: string
  singer?: string
  artistId?: string
  picUrl?: string
}> {
  const mpBvid = parseBiliMpId(id)
  if (mpBvid) {
    // 多P 视频当合集（`bili-mp|<bvid>`）：有声书栏目搜到的「一本书」多数就是一条 N 百 P 的视频。
    // 复用歌单侧同一份 getMultipartPlaylistDetail（pagelist 拿全部分P + wbi/view 补 UP 名/封面），
    // 再把 {info} 的 name/img/author 映射到 detailBili 读的 name/picUrl/singer。
    const d = await getMultipartPlaylistDetail(mpBvid)
    return {
      source: 'bili',
      list: d.list || [],
      total: Number(d.total) || (d.list || []).length,
      name: String(d.info?.name || ''),
      singer: String(d.info?.author || ''),
      artistId: String(d.list?.[0]?.meta?.mid || ''),
      picUrl: String(d.info?.picUrl || d.info?.img || ''),
    }
  }
  const parsed = parseBiliVideoId(id)
  if (parsed) {
    // 合集/系列的稿件不一定带作者名，用 UP 名片补上，否则专辑页会显示「未知歌手」
    const upCard = await getUserCard(parsed.mid).catch(() => null)
    const upName = String(upCard?.name || '')
    const first = await listCollectionArchives(parsed.kind, parsed.mid, parsed.cid, 1, 50, upName)
    let list = first.list
    let total = first.total
    // 上游单页最多 50 条，>50 集的合集必须按实际条数翻页补全（旧版只翻 2 页=100 条会缺章）。
    const MAX_PAGES = 100
    const seen = new Set(list.map((s: any) => s.songmid || s.id).filter(Boolean))
    let page = 2
    while (list.length < total && page <= MAX_PAGES) {
      const more = await listCollectionArchives(parsed.kind, parsed.mid, parsed.cid, page, 50, upName)
        .catch(() => ({ list: [] as any[], total: 0 }))
      const moreList = (more.list || []).filter((s: any) => {
        const key = s.songmid || s.id
        if (!key || seen.has(key)) return false
        seen.add(key)
        return true
      })
      if (!moreList.length) break
      list = list.concat(moreList)
      page++
    }
    // 合集名用于专辑页标题；歌手名 + mid 让「点歌手」能回 UP 主页
    const cols = await listCollections(parsed.mid).catch(() => ({ seasons: [] as any[], series: [] as any[] }))
    const col = (parsed.kind === 'season' ? cols.seasons : cols.series)
      .map(s => s?.meta || {})
      .find(m => String(parsed.kind === 'season' ? m.season_id : m.series_id) === parsed.cid)
    return {
      source: 'bili',
      list,
      total,
      name: decodeEntities(String(col?.name || '')) || (parsed.kind === 'season' ? '合集' : '系列'),
      singer: upName,
      artistId: parsed.mid,
      picUrl: normalizeCover(String(col?.cover || '')) || upCard?.avatar || '',
    }
  }
  const keyword = decodeKeywordId(id)
  if (!keyword) throw new Error('B站没有专辑实体；这里只支持「UP 主合集/系列」或「关键词视频合集」')
  const data = await searchSongs(keyword, 1, BILI_SEARCH_PAGE_SIZE)
  const { item: hit } = pickClosestVideo(data.list, keyword)
  const represent = hit || data.list[0]
  // 用户是冲着这个标题来的，把命中的那条排到首位（其余保持 B站综合排序）
  const list = represent ? [represent, ...data.list.filter(s => s !== represent)] : data.list
  return {
    source: 'bili',
    list,
    total: list.length,
    // 头部信息一并带回去：不填的话前端会掉进「未知歌手 / 未知专辑」分支，
    // 歌手也没法点（没有 artistId 只能降级成搜索）
    name: String(represent?.name || keyword),
    singer: String(represent?.singer || 'B站'),
    artistId: String(represent?.meta?.mid || ''),
    picUrl: represent?.img || '',
  }
}

/** 专辑搜索结果缓存（关键词级）。合集侧有 10 分钟缓存，这里再包一层省掉视频搜索 */
const albumSearchCache = new Map<string, { at: number; data: { list: any[]; total: number; allPage: number }; ttl?: number }>()
const ALBUM_SEARCH_TTL = 10 * 60 * 1000
/**
 * 兜底结果（`bili-kw|` 虚拟专辑）的缓存时长。
 *
 * 兜底只代表「这一轮没匹配上」，可能是真的没有合集，也可能是那一轮的 B 站搜索召回、
 * 合集接口超时或限流导致的**瞬时失败**。用 10 分钟去缓存这个结论会有两个后果：
 * 1. 用户看到假专辑后立刻重搜，仍然命中缓存，怎么试都是假的（不能自愈）；
 * 2. 不同写法会归一到同一个 key（`cleanAlbumKeyword` 会剥掉「合集：」「丨后半句」），
 *    所以一次失败会把「用完整合集标题重搜」也一起毒掉。
 * 因此兜底只缓存 ALBUM_FALLBACK_TTL，让下一次搜索有机会重新解析真合集。
 */
const ALBUM_FALLBACK_TTL = 60 * 1000
/**
 * 解析没命中时是否值得重搜一次：至少还要留 3 秒预算，
 * 否则重搜会把整次请求拖出 9 秒预算，反而让首屏更慢。
 */
const ALBUM_RETRY_MIN_BUDGET_MS = 3000

/** 是否重试一次专辑解析（纯函数，便于单测） */
export const shouldRetryAlbumResolve = (foundCount: number, remainingMs: number): boolean =>
  foundCount === 0 && remainingMs > ALBUM_RETRY_MIN_BUDGET_MS
const ALBUM_SEARCH_CACHE_MAX = 200
/** 整次专辑搜索的时间预算：1 次视频搜索 + 最多 6 次合集列表，超了就用手上已有的结果 */
const ALBUM_SEARCH_BUDGET_MS = 9000
/** 最多反查几个 UP 主的合集（每个 UP 一次 seasons_series_list） */
const ALBUM_UP_LIMIT = 6
const ALBUM_RESULT_LIMIT = 10
/** 合集名与关键词的匹配门槛（低于它宁可不给，也不拿无关合集凑数） */
const ALBUM_MATCH_MIN = 0.4
/**
 * 「视频标题前缀」这条通道的启用门槛：前缀本身得和关键词沾边。
 * 不设这道闸门的话，某个 UP 的前缀（比如「Playlist」）会和他自己名下**所有**合集对上，
 * 于是搜「纯音乐」把「合集·【Playlist】充电专属」也拉了进来 —— 实测踩过。
 */
const ALBUM_PREFIX_MIN = 0.5

/** 写专辑搜索缓存（带容量上限，防止长期运行时按关键词无限累积） */
function putAlbumCache(kw: string, data: { list: any[]; total: number; allPage: number }, ttl?: number): void {
  if (albumSearchCache.size >= ALBUM_SEARCH_CACHE_MAX && !albumSearchCache.has(kw)) {
    const oldest = albumSearchCache.keys().next().value
    if (oldest !== undefined) albumSearchCache.delete(oldest)
  }
  albumSearchCache.set(kw, ttl ? { at: Date.now(), data, ttl } : { at: Date.now(), data })
}

/**
 * 专辑维度。
 *
 * B站没有专辑实体，真正能当「专辑」用的只有 UP 主的**合集(season) / 系列(series)**。
 * 老实现是「拿关键词搜视频，把最像的一条包装成一张虚拟专辑」——点进去其实还是视频列表，
 * 而且搜「合集：『神仙诗班』｜『神仙唱歌…」这种整行标题时，B站会召回一堆「唱诗班」，
 * 门面视频选成「中国唱诗班--《相思》」，用户看到的完全不是自己搜的东西。
 *
 * 现在的做法（2026-10-31 实测可行）：
 *   1) 先把关键词洗干净（剥「合集·」「丨后半句」「【】」）；
 *   2) 搜 50 条视频 → 按「同一 UP 出现的次数 + 标题前缀与关键词的相似度」给 UP 打分；
 *      少吆搜「神仙诗班」时排行 19，但同一个 UP 有 3 条、标题前缀都是「【神仙唱诗班】」，
 *      加权后稳稳进前几名；
 *   3) 只对前 6 个 UP 查一次 seasons_series_list（匿名稳定 200、10 分钟缓存），
 *      用「合集名 ≈ 关键词」或「合集名 ≈ 视频标题前缀」判定命中 → 返回**真合集**当专辑，
 *      点进去就是合集里的稿件（getAlbumSongs 已认 bili-season| / bili-series|）；
 *   4) 一个都没匹配上才退回「关键词虚拟专辑」，且标题改用清洗后的关键词，
 *      不再拿那条不相关的视频标题冒充专辑名。
 */
export async function searchAlbums(keyword: string, page = 1, _pageSize = 20): Promise<{
  list: any[]
  total: number
  allPage: number
}> {
  const empty = { list: [] as any[], total: 0, allPage: 1 }
  if (Math.max(1, page) > 1) return empty
  const raw = String(keyword || '').trim()
  if (!raw) return empty
  const kw = cleanAlbumKeyword(raw) || raw

  const cachedAlbum = albumSearchCache.get(kw)
  if (cachedAlbum && Date.now() - cachedAlbum.at < (cachedAlbum.ttl ?? ALBUM_SEARCH_TTL)) return cachedAlbum.data

  const deadline = Date.now() + ALBUM_SEARCH_BUDGET_MS
  const data = await searchSongs(kw, 1, BILI_SEARCH_PAGE_SIZE).catch(() => ({ list: [] as any[], total: 0, allPage: 1 }))
  const hits = data.list || []
  if (!hits.length) return empty

  // ---- 1)+2) 从「视频命中」里解析真合集：给候选 UP 打分 → 反查它们的合集/系列 ----
  // 抽成函数是为了能重试一次：B站搜索召回和合集接口都会偶发抖动（实测同一个关键词
  // 13:00 解析失败、16:16 又能命中 3 个合集），一次抖动就回落假专辑对用户太亏。
  type AlbumHit = { score: number; album: any }
  const collectFromHits = async (runHits: any[], runDeadline: number): Promise<{ found: AlbumHit[]; ups: number; colsOk: number }> => {
    // 按 (UP, 标题前缀) 两维统计：同一个 UP 有 3 条「【神仙唱诗班】」说明那是个真系列，
    // 而某个 UP 只发过 1 条带某前缀的视频时，前缀大概率只是这期标题的一部分（噪声）。
    type UpAgg = { mid: string; name: string; prefixes: Map<string, number> }
    const upAgg = new Map<string, UpAgg>()
    for (const hit of runHits) {
      const mid = String(hit?.meta?.mid || '').trim()
      if (!/^\d+$/.test(mid)) continue
      let agg = upAgg.get(mid)
      if (!agg) {
        agg = { mid, name: String(hit?.singer || ''), prefixes: new Map() }
        upAgg.set(mid, agg)
      }
      const prefix = extractTitlePrefix(String(hit?.name || ''))
      if (prefix) agg.prefixes.set(prefix, (agg.prefixes.get(prefix) || 0) + 1)
    }
    const candidates = [...upAgg.values()]
      .map((agg) => {
        let best = { prefix: '', prefixCount: 0, sim: 0, score: 0 }
        for (const [prefix, count] of agg.prefixes) {
          const sim = albumMatchScore(kw, prefix)
          const score = Math.min(5, count) * 0.4 + sim
          if (score > best.score) best = { prefix, prefixCount: count, sim, score }
        }
        return { mid: agg.mid, name: agg.name, ...best }
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, ALBUM_UP_LIMIT)

    const found: AlbumHit[] = []
    const seenAlbum = new Set<string>()
    let colsOk = 0
    await Promise.all(candidates.map(async (up) => {
      if (Date.now() > runDeadline) return
      const cols = await listCollections(up.mid).catch(() => null)
      if (!cols) return
      // 拿到响应就算「接口通」，哪怕这个 UP 真的没有合集 —— 用来区分
      // 「接口限流导致全空」和「确实没有对得上的合集」，只有前者值得重试
      colsOk++
      const groups: Array<[string, any[], string]> = [
        ['season', cols.seasons, SEASON_ID_PREFIX],
        ['series', cols.series, SERIES_ID_PREFIX],
      ]
      for (const [kind, arr, prefixId] of groups) {
        for (const item of arr) {
          const meta = item?.meta || {}
          const cid = String(kind === 'season' ? meta.season_id : meta.series_id)
          if (!cid) continue
          const name = decodeEntities(String(meta.name || ''))
          // 两条通道取高分：用户搜的词本身，或该 UP 视频标题里的系列前缀。
          // 前缀通道要同时满足：前缀与关键词相关、且该前缀在搜索结果里出现 ≥2 次（是真系列）
          const kwScore = albumMatchScore(kw, name)
          const prefixScore = up.prefixCount >= 2 && up.sim >= ALBUM_PREFIX_MIN
            ? albumMatchScore(up.prefix, name)
            : 0
          const score = Math.max(kwScore, prefixScore)
          if (score < ALBUM_MATCH_MIN) continue
          const id = `${prefixId}${up.mid}|${cid}`
          if (seenAlbum.has(id)) continue
          seenAlbum.add(id)
          found.push({
            score,
            album: {
              source: 'bili',
              id,
              name,
              picUrl: normalizeCover(String(meta.cover || '')),
              singer: up.name,
              artistName: up.name,
              artistId: up.mid,
              songCount: Number(meta.total) || (Array.isArray(item?.archives) ? item.archives.length : 0) || 0,
              publishTime: '',
              // 真合集：点进去是合集里的稿件，不再是「关键词视频列表」
              meta: { mid: up.mid, kind, collectionId: cid, collection: true, matchScore: Number(score.toFixed(3)) },
            },
          })
        }
      }
    }))
    return { found, ups: candidates.length, colsOk }
  }

  // ---- 2.5) 多P 合集（有声书的主力形态）----
  //
  // 有声书在 B站上几乎都是「一条视频 N 个分P」（实测搜「单田芳 评书」前 9 条里 8 条是多P：
  // 60P / 100P / 150P / 180P / 200P），而上面的 UP 合集通道只看 seasons/series ——
  // 这些 UP（如 39970344 进球狂人）根本没有建合集，于是整页 0 命中，
  // 一路回落到 `bili-kw|` 假专辑（点进去是关键词视频列表，不是一本书）。
  // 这里补一条通道：对搜索命中的视频做 wbi/view 探测，`pages.length > 1` 的
  // 直接产出 `bili-mp|<bvid>` 真合集卡片（getAlbumSongs 已认这个前缀）。
  // 探测并发/条数沿用歌单侧常量（PL_VIEW_CONCURRENCY=5），最多探前 12 条（实测前 10 条里
  // 已有 8~9 条命中多P，再多探只是徒增风控暴露），
  // 卡片按「标题与关键词的匹配分」排序，过不了 ALBUM_MATCH_MIN 的一律丢掉，
  // 免得把整页不相关的多P 视频也塞进「书」的搜索结果。
  const MP_PROBE_LIMIT = 12
  async function collectMultipart(runHits: any[], runDeadline: number): Promise<AlbumHit[]> {
    const mixin = await wbiMixinKey('').catch(() => '')
    if (!mixin) return []
    const targets = runHits
      .filter((h: any) => /^BV[0-9A-Za-z]{8,}$/.test(String(h?.id || '')))
      .slice(0, MP_PROBE_LIMIT)
    if (!targets.length) return []
    const views = new Map<string, any | null>()
    await runWithConcurrency(targets, PL_VIEW_CONCURRENCY, async (hit: any) => {
      if (Date.now() > runDeadline) return
      const view = await fetchWbiViewOnce(String(hit.id), mixin)
      if (view) views.set(String(hit.id), view)
    })
    const out: AlbumHit[] = []
    for (const hit of targets) {
      const view = views.get(String(hit.id))
      if (!view) continue
      // 已经是合集(ugc_season)的由 season 通道负责，这里只收真多P
      if (view.ugc_season && view.ugc_season.id) continue
      const pages: any[] = Array.isArray(view.pages) ? view.pages : []
      if (pages.length <= 1) continue
      const card = multipartToPlaylistCard(view, hit)
      if (!card) continue
      const score = titleAlbumScore(kw, String(card.name || ''))
      if (score < ALBUM_MATCH_MIN) continue
      out.push({
        score,
        album: {
          source: 'bili',
          id: card.id,
          name: card.name,
          picUrl: normalizeCover(String(card.img || '')),
          singer: card.author,
          artistName: card.author,
          artistId: String(card.meta?.mid || ''),
          // 分P 数 = 这本书的集数 → normalizeAudiobook 会读成 chaptersCount
          songCount: Number(card.total) || pages.length,
          publishTime: '',
          // 真合集：点进去是这本书的分P 章节。`collection: true` 让调用方能把
          // 它和「关键词虚拟专辑(bili-kw|)` 区分开（有声书栏目只收真合集）
          meta: { ...card.meta, collection: true, matchScore: Number(score.toFixed(3)) },
        },
      })
    }
    // 卡片按分数降序（同分保持 B站 综合排序，因为 out 是按 targets 顺序 push 的）
    out.sort((a, b) => b.score - a.score)
    return out
  }

  // 一条通道跑完（UP 合集 → 多P）：多P 探测只在 UP 合集一无所获时才做，
  // 正常「音乐合集」的关键词不该白白多打 20 次 wbi/view（B站 风控很敏感）。
  const runChannels = async (runHits: any[], runDeadline: number): Promise<{ found: AlbumHit[]; ups: number; colsOk: number; via: 'collection' | 'multipart' | '' }> => {
    const cols = await collectFromHits(runHits, runDeadline)
    if (cols.found.length) return { ...cols, via: 'collection' }
    const mp = await collectMultipart(runHits, runDeadline).catch(() => [] as AlbumHit[])
    return { ...cols, found: mp, via: mp.length ? 'multipart' : '' }
  }

  let attempt = await runChannels(hits, deadline)
  let retried = false
  // 一条都没命中且预算还够 → 重搜一次再解析（B站搜索召回抖动，重搜通常能换一批候选）
  if (!attempt.found.length && shouldRetryAlbumResolve(attempt.found.length, deadline - Date.now())) {
    retried = true
    await new Promise<void>(resolve => { setTimeout(resolve, 400) })
    const again = await searchSongs(kw, 1, BILI_SEARCH_PAGE_SIZE).catch(() => null)
    const againHits = again?.list || []
    if (againHits.length) {
      const second = await runChannels(againHits, Math.max(deadline, Date.now() + 3000))
      attempt = second.found.length
        ? second
        : { found: [], ups: second.ups, colsOk: Math.max(attempt.colsOk, second.colsOk), via: '' }
    }
  }
  const found = attempt.found

  if (found.length) {
    found.sort((a, b) => b.score - a.score)
    const list = found.slice(0, ALBUM_RESULT_LIMIT).map(h => h.album)
    const result = { list, total: list.length, allPage: 1 }
    putAlbumCache(kw, result)
    console.log(`[B站] 专辑搜索「${raw}」→ 清洗「${kw}」，命中 ${list.length} 个${attempt.via === 'multipart' ? '多P 视频合集' : '合集/系列'}${retried ? '（重试一次后）' : ''}`)
    return result
  }

  // ---- 3) 兜底：关键词虚拟专辑（点进去是关键词视频列表） ----
  const { item: hit, score } = pickClosestVideo(hits, kw)
  const represent = hit || hits[0]
  const mid = String(represent?.meta?.mid || '')
  console.log(`[B站] 专辑搜索「${raw}」→ 清洗「${kw}」，无合集命中，回落关键词视频（相似度 ${score.toFixed(2)}；候选UP ${attempt.ups}、合集接口通 ${attempt.colsOk}${retried ? '、已重试' : ''}）`)
  const fallback = {
    list: [{
      source: 'bili',
      id: encodeKeywordId(kw),
      // 标题用清洗后的关键词，不再拿那条不相关视频的标题冒充专辑名
      // （以前搜整行合集标题会显示成「中国唱诗班--《相思》」，用户以为搜错了）
      name: kw,
      picUrl: represent?.img || '',
      singer: String(represent?.singer || 'B站'),
      artistName: String(represent?.singer || 'B站'),
      artistId: mid,
      songCount: hits.length,
      publishTime: '',
      meta: { keyword: kw, virtual: true, mid, bvid: represent?.id, matchScore: Number(score.toFixed(3)) },
    }],
    total: 1,
    allPage: 1,
  }
  putAlbumCache(kw, fallback, ALBUM_FALLBACK_TTL)
  return fallback
}

/** 评论接口用的是 aid（数字），不是 BV 号 */
const VIEW_API = 'https://api.bilibili.com/x/web-interface/view'
const REPLY_API = 'https://api.bilibili.com/x/v2/reply'

const formatCommentTime = (ts: number): string => {
  if (!ts) return ''
  const d = new Date(ts * 1000)
  const p2 = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
}

const normalizeAvatar = (raw: any): string => {
  const url = String(raw || '').trim()
  if (!url) return ''
  return url.startsWith('//') ? `https:${url}` : url
}

/** bvid → aid 的内存缓存：评论翻页会反复问，命中一次就够一整天 */
const AID_CACHE = new Map<string, { aid: number; at: number }>()
const AID_CACHE_TTL = 6 * 3600_000

/**
 * 评论 oid 需要的是 aid（数字），不是 BV 号。
 *
 * 三条路，按可靠性排：
 *   1) `/x/web-interface/view`：最准，但机房 IP 上随时吃 **412 风控**（实测连续几次后必挂）；
 *   2) **按标题走搜索接口**：搜索的风控明显比 view 宽松（实测 view 412 时搜索仍 200），
 *      结果里自带 `aid` 与 `bvid`，按 bvid 精确配对即可；
 *   3) 本地 base58 换算：只覆盖老号段，新号段（15 位 aid）会算错 —— 算错会把评论接到别的视频上，
 *      比报错更糟，所以只在 aid < 1e10 时采纳。
 */
async function fetchAid(bvid: string, cookie: string, title = ''): Promise<number> {
  const cached = AID_CACHE.get(bvid)
  if (cached && Date.now() - cached.at < AID_CACHE_TTL) return cached.aid
  const remember = (aid: number) => {
    AID_CACHE.set(bvid, { aid, at: Date.now() })
    return aid
  }

  // 1) view 接口
  try {
    const resp = await request<any>(`${VIEW_API}?bvid=${encodeURIComponent(bvid)}`, {
      headers: await headersWithCookie(cookie),
      timeout: 10000,
    })
    const aid = Number((resp?.body as any)?.data?.aid || 0)
    if (aid > 0) return remember(aid)
    const body: any = resp?.body
    const snippet = typeof body === 'string' ? String(body).replace(/\s+/g, ' ').slice(0, 60) : ''
    console.warn(
      `[bili] view 未返回 aid（${bvid}）：HTTP ${resp?.statusCode || '-'}` +
      `${body?.message ? ` ${body.message}` : ''}${snippet ? ` ${snippet}` : ''}`,
    )
  } catch (e: any) {
    console.warn(`[bili] view 异常（${bvid}）：${e?.message || e}`)
  }

  // 2) 搜索兜底（按标题找回这条视频）
  const keyword = String(title || '').trim()
  if (keyword) {
    try {
      const resp = await searchTypeRequest({
        search_type: 'video',
        keyword: keyword.slice(0, 40),
        page: 1,
        page_size: 20,
      })
      const list: any[] = Array.isArray((resp?.body as any)?.data?.result) ? (resp.body as any).data.result : []
      const hit = list.find((it: any) => String(it?.bvid || '') === bvid)
      const aid = Number(hit?.aid || 0)
      if (aid > 0) {
        console.log(`[bili] aid 由搜索兜底命中：${bvid} → ${aid}`)
        return remember(aid)
      }
      console.warn(`[bili] 搜索兜底未匹配到 ${bvid}（返回 ${list.length} 条）`)
    } catch (e: any) {
      console.warn(`[bili] 搜索兜底失败（${bvid}）：${e?.message || e}`)
    }
  }

  // 3) 本地换算（仅老号段可信）
  const local = bvidToAid(bvid)
  if (local > 0 && local < 1e10) {
    console.warn(`[bili] aid 由本地换算得到 ${local}（${bvid}），新号段可能不准`)
    return remember(local)
  }
  throw new Error(`B站取 aid 失败（${bvid}）：view 与搜索都没拿到，本地换算又不适用新号段`)
}

/**
 * BV 号 → aid（纯本地换算，零请求），**仅覆盖老号段**。
 *
 * BV 号是把 aid 混淆后用 base58 表重排得到的：av = (base58(BV) - add) ^ xor。
 * 已知对：BV1xx411c7mD → 2、BV17x411w7KC → 170001。
 *
 * ⚠️ 2023 年后新视频的 aid 已到 15 位（BV17vHA6aEm9 的真实 aid = 117493377010759），
 * 经典公式只对 32 位范围内有效，新号段会算出完全错误的值 —— 评论会错接到别的视频，
 * 所以这里只当 view 接口失败时的兜底，并且调用方会再卡一道 `aid < 1e10`。
 */
const BVID_TABLE = 'fZodR9XQDSUm21yCkr6zBqiveYah8bt4xsWpHnJE7jL5VG3guMTKNPAwcF'
const BVID_INDEX: Record<string, number> = {}
for (let i = 0; i < BVID_TABLE.length; i++) BVID_INDEX[BVID_TABLE[i]] = i
const BVID_SWAP = [11, 10, 3, 8, 4, 6]
const BVID_XOR = 177451812
const BVID_ADD = 8728348608

export function bvidToAid(bvid: string): number {
  const id = String(bvid || '').trim()
  if (!/^BV[0-9A-Za-z]{10}$/.test(id)) return 0
  let sum = 0
  for (let i = 0; i < 6; i++) {
    const digit = BVID_INDEX[id[BVID_SWAP[i]]]
    if (digit === undefined) return 0
    sum += digit * Math.pow(58, i)
  }
  const aid = ((Math.round(sum - BVID_ADD) ^ BVID_XOR) >>> 0)
  return aid > 0 ? aid : 0
}

/**
 * B站评论（视频评论区 type=1）。
 *
 * 走老接口 `/x/v2/reply`：匿名 + UA/Referer 就够，**不需要 wbi 签名**
 * （2026-11-02 实测 code=0，一个 1282 条评论的视频正常返回）。
 * 新接口 `/x/v2/reply/wbi/main` 要 w_rid/wts 签名，能用老的就不引签名逻辑。
 *
 * @param hot true = 按热度（sort=2），false = 按时间（sort=0）
 */
export async function getComments(
  songInfo: any,
  page = 1,
  limit = 20,
  hot = false,
): Promise<{ source: string; comments: any[]; total: number; page: number; limit: number; maxPage: number }> {
  const { bvid } = pickIds(songInfo)
  const cleanBvid = String(bvid || songInfo?.songmid || songInfo?.id || '').replace(/^bili_/i, '').trim()
  if (!isBilibiliId(cleanBvid)) throw new Error(`B站歌曲 id 不合法（${cleanBvid || '空'}），无法取评论`)

  const aid = await fetchAid(cleanBvid, '', String(songInfo?.name || ''))
  const ps = Math.min(Math.max(Math.round(Number(limit) || 20), 1), 49)
  const pn = Math.max(Math.round(Number(page) || 1), 1)
  const sort = hot ? 2 : 0
  const resp = await request<any>(`${REPLY_API}?type=1&oid=${aid}&pn=${pn}&ps=${ps}&sort=${sort}`, {
    headers: await headersWithCookie(''),
    timeout: 15000,
  })
  const code = Number(resp?.body?.code)
  if (code !== 0) throw new Error(`B站评论接口失败（code=${code}）：${resp?.body?.message || '未知'}`)

  const data = resp?.body?.data || {}
  const total = Number(data?.page?.count || 0)
  const list: any[] = Array.isArray(data?.replies) ? data.replies : []
  const toComment = (item: any) => ({
    id: String(item?.rpid || ''),
    text: String(item?.content?.message || ''),
    time: item?.ctime || '',
    timeStr: item?.ctime ? formatCommentTime(Number(item.ctime)) : '',
    location: String(item?.reply_control?.location || '').replace(/^IP属地[:：]\s*/, ''),
    userName: String(item?.member?.uname || ''),
    avatar: normalizeAvatar(item?.member?.avatar),
    userId: String(item?.member?.mid || ''),
    likedCount: Number(item?.like || 0),
    reply: [] as any[],
  })
  const comments = list.map((item: any) => {
    const base = toComment(item)
    const sub: any[] = Array.isArray(item?.replies) ? item.replies : []
    base.reply = sub.slice(0, 3).map(toComment)
    return base
  })
  return {
    source: 'bili',
    comments,
    total,
    page: pn,
    limit: ps,
    maxPage: Math.ceil(total / ps) || 1,
  }
}

// ===== 视频字幕当歌词（B站音乐视频自带的 CC / AI 字幕） =====
//
// 2026-11-02 实测（42 首真实搜索结果）：
//   - 单曲类 B 站视频 67% 带字幕，绝大多数是 `ai-zh`（平台 ASR 听写），
//     与官方歌词的字符 bigram 重合中位 **77%**（有错字、无逐字轴）；
//   - 现有「跨平台 + LRCLIB」链路对 B 站曲目已覆盖 71%，字幕只作**最后一级补漏**：
//     无词的单曲里约一半能靠它补上（实测 6 首补 3 首）；
//   - **必须登录态**：匿名打 player/v2 时 `subtitle.subtitles` 恒为空数组；
//   - **必须走 WBI 签名的 `/x/player/wbi/v2`**：普通 `/x/player/v2` 返回的是轮换脏数据
//     （实测同一份内容的 md5 会出现在毫不相干的 BV 上，内容与请求的视频完全无关；
//      换 WBI 后同一 BV 连测三轮 md5 一致）；
//   - 搜索结果里约 50% 是合集/长视频，整段听写毫无意义 → 用时长 + 行密度硬门槛拒掉。

const PLAYER_WBI_API = 'https://api.bilibili.com/x/player/wbi/v2'
/** 超过这个时长按「合集/串烧」处理：一条视频多首歌，拿不到「当前这首」的词 */
export const SUBTITLE_MAX_VIDEO_SEC = 600
/** 行密度合理区间（行/分钟）：歌曲实测 6~13，口播/直播回放 60~130 */
const SUBTITLE_MIN_LPM = 4
const SUBTITLE_MAX_LPM = 30
/** 字幕至少要盖到歌曲后半段，只盖开头的多半是片头字幕 */
const SUBTITLE_MIN_COVER = 0.5
const SUBTITLE_MIN_LINES = 8
const SUBTITLE_MIN_CHARS = 100

/** WBI 混淆表（B站前端固定常量） */
const WBI_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
]

let wbiCache: { key: string; at: number } = { key: '', at: 0 }
const WBI_TTL = 3600_000

/** 从 nav 接口的 wbi_img 两份 URL 里拼出 mixin key（1 小时缓存） */
async function wbiMixinKey(cookie: string, force = false): Promise<string> {
  if (!force && wbiCache.key && Date.now() - wbiCache.at < WBI_TTL) return wbiCache.key
  // 强制刷新时带时间戳穿透代理/CDN 缓存，确保拿到最新每日口令
  const url = force ? `${NAV_API}?t=${Date.now()}` : NAV_API
  const resp = await request<any>(url, { headers: await headersWithCookie(cookie), timeout: 10000 })
  const fileName = (u: string): string => {
    const last = String(u || '').split('/').pop() || ''
    return last.split('.')[0] || ''
  }
  const raw = fileName(resp.body?.data?.wbi_img?.img_url) + fileName(resp.body?.data?.wbi_img?.sub_url)
  if (raw.length < 64) return ''
  const key = WBI_TAB.map(i => raw[i] || '').join('').slice(0, 32)
  if (!key) return ''
  wbiCache = { key, at: Date.now() }
  return key
}

/**
 * Gaia 风控「伪成功」识别：code=0 但 data 里只有 v_voucher（或带 -352/-412 的嵌套 data），没有业务列表。
 * bilimusic BiliClient._isVoucherOnly 思路：命中后绝不当作「0 条结果」返回。
 */
export function isVoucherOnly(body: any): boolean {
  if (!body || Number(body.code) !== 0 || !body.data || typeof body.data !== 'object') return false
  const d = body.data
  if (!d.v_voucher) return false
  return !Array.isArray(d.result) && !Array.isArray(d.list) && d.mid === undefined && !d.pages
}

/** 按 WBI 规则签名：参数排序 → 过滤 !'()* → 拼 wts → md5(query + mixin) */
function wbiSign(params: Record<string, string | number>, mixin: string): string {
  const all: Record<string, string> = {}
  for (const [k, v] of Object.entries(params)) all[k] = String(v)
  all.wts = String(Math.round(Date.now() / 1000))
  const query = Object.keys(all)
    .sort()
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(all[k].replace(/[!'()*]/g, ''))}`)
    .join('&')
  return `${query}&w_rid=${createHash('md5').update(query + mixin).digest('hex')}`
}

function lrcTime(sec: number): string {
  const s = Math.max(0, sec)
  const m = Math.floor(s / 60)
  return `${String(m).padStart(2, '0')}:${(s - m * 60).toFixed(2).padStart(5, '0')}`
}

/**
 * 字幕 JSON → LRC。
 * 字幕体是 `[{from,to,content}]`，`content` 里常带 ♪ 装饰音标记，按句给轴（没有逐字轴）。
 * 连续重复行（ASR 抖动会产生）只留第一句。
 */
export function subtitleToLrc(body: any[]): { lyric: string; lines: number } {
  const out: string[] = []
  let prev = ''
  for (const item of body) {
    const raw = String(item?.content ?? '').replace(/[♪♫]/g, ' ').replace(/\s+/g, ' ').trim()
    if (!raw) continue
    if (!/[\u4e00-\u9fff\u3040-\u30ffa-zA-Z0-9]/.test(raw)) continue
    if (raw === prev) continue
    const from = Number(item?.from)
    if (!Number.isFinite(from) || from < 0) continue
    out.push(`[${lrcTime(from)}]${raw}`)
    prev = raw
  }
  return { lyric: out.join('\n'), lines: out.length }
}

export interface SubtitleLyric {
  lyric: string
  /** 命中的字幕语言，如 ai-zh / zh-CN */
  lang: string
  lines: number
  /** 字幕覆盖到视频时长的比例 0~1 */
  covered: number
}

export interface SubtitleMetrics {
  /** 该分P的时长（秒）——注意用分P时长，不是整条视频总时长 */
  durationSec: number
  lines: number
  chars: number
  lpm: number
  covered: number
}

/**
 * 字幕能不能当歌词用。
 *
 * 三条硬门槛都来自实测：
 *   - 时长 ≥600s 且是单P长视频 → 合集/串烧，整段听写是「多首歌混在一起」，只能拒；
 *   - 行密度 4~30 行/分 → 歌曲 6~13，口播/直播回放 60~130，靠这个把 vlog 挡掉；
 *   - 覆盖 ≥50% → 只盖开头的多半是片头字幕，不是整首歌词。
 */
export function isSubtitleUsable(m: SubtitleMetrics): boolean {
  if (!(m.durationSec > 0)) return false
  if (m.durationSec >= SUBTITLE_MAX_VIDEO_SEC) return false
  if (m.lines < SUBTITLE_MIN_LINES) return false
  if (m.chars < SUBTITLE_MIN_CHARS) return false
  if (m.lpm < SUBTITLE_MIN_LPM || m.lpm > SUBTITLE_MAX_LPM) return false
  return m.covered >= SUBTITLE_MIN_COVER
}

const SUB_LRC_CACHE = new Map<string, { value: SubtitleLyric | null; at: number }>()
const SUB_LRC_HIT_TTL = 12 * 3600_000
const SUB_LRC_MISS_TTL = 30 * 60_000
const SUB_LRC_MAX = 300

/**
 * 取某条 B 站视频的字幕并转成 LRC。
 *
 * 只在「跨平台 + LRCLIB 都没词」时由歌词兜底链路调用；返回 null 表示不能用，
 * 调用方按「暂无歌词」处理（不是错误）。
 */
export async function fetchSubtitleLyric(bvid: string, cookie = ''): Promise<SubtitleLyric | null> {
  const id = String(bvid || '').trim()
  if (!/^BV[0-9A-Za-z]{10}$/.test(id)) return null
  const cached = SUB_LRC_CACHE.get(id)
  if (cached) {
    const ttl = cached.value ? SUB_LRC_HIT_TTL : SUB_LRC_MISS_TTL
    if (Date.now() - cached.at < ttl) return cached.value
  }
  const save = (v: SubtitleLyric | null): SubtitleLyric | null => {
    if (SUB_LRC_CACHE.size >= SUB_LRC_MAX) {
      const first = SUB_LRC_CACHE.keys().next()
      if (!first.done) SUB_LRC_CACHE.delete(first.value)
    }
    SUB_LRC_CACHE.set(id, { value: v, at: Date.now() })
    return v
  }

  try {
    const pageResp = await request<any>(`${PAGELIST_API}?bvid=${encodeURIComponent(id)}`, {
      headers: await headersWithCookie(cookie),
      timeout: 6000,
    })
    const pages: any[] = Array.isArray(pageResp.body?.data) ? pageResp.body.data : []
    const cid = String(pages[0]?.cid || '')
    const duration = Number(pages[0]?.duration || 0)
    if (!cid) return save(null)
    if (duration >= SUBTITLE_MAX_VIDEO_SEC) {
      console.log(`[B站歌词] 跳过 ${id}：时长 ${duration}s，按合集/长视频处理`)
      return save(null)
    }

    const aid = await fetchAid(id, cookie).catch(() => 0)
    if (!aid) return save(null)
    const mixin = await wbiMixinKey(cookie)
    if (!mixin) {
      console.warn('[B站歌词] 取 WBI 密钥失败，跳过字幕')
      return save(null)
    }

    const resp = await request<any>(`${PLAYER_WBI_API}?${wbiSign({ aid, cid, bvid: id }, mixin)}`, {
      headers: await headersWithCookie(cookie),
      timeout: 6000,
    })
    const subs: any[] = resp.body?.data?.subtitle?.subtitles || []
    if (!subs.length) return save(null)

    // AI 字幕是整段听写（要的就是它）；人工 CC 更准但常常只是片头说明，
    // 所以 AI 优先，人工的靠行数/覆盖门槛自然淘汰。
    const ordered = subs
      .slice()
      .sort((a, b) => Number(/^ai-/.test(String(b?.lan))) - Number(/^ai-/.test(String(a?.lan))))

    for (const s of ordered.slice(0, 3)) {
      const url = String(s?.subtitle_url || '')
      if (!url) continue
      const jr = await request<any>(url.startsWith('//') ? `https:${url}` : url, {
        headers: BASE_HEADERS,
        timeout: 6000,
      })
      const body: any[] = Array.isArray(jr.body?.body) ? jr.body.body : []
      if (!body.length) continue
      const conv = subtitleToLrc(body)
      const lpm = duration > 0 ? conv.lines / (duration / 60) : 0
      const lastAt = Number(body[body.length - 1]?.to || 0)
      const covered = duration > 0 ? Math.min(1, lastAt / duration) : 0
      const chars = conv.lyric.replace(/\[[^\]]*\]/g, '').replace(/[^\u4e00-\u9fffa-zA-Z0-9]/g, '').length
      const usable = isSubtitleUsable({ durationSec: duration, lines: conv.lines, chars, lpm, covered })
      if (!usable) {
        if (process.env.LX_LYRIC_DEBUG) {
          console.log(`[B站歌词] 弃用 ${id} ${String(s?.lan || '')}：${conv.lines} 行 ${lpm.toFixed(1)}/分 覆盖 ${Math.round(covered * 100)}%`)
        }
        continue
      }
      const hit: SubtitleLyric = { lyric: conv.lyric, lang: String(s?.lan || ''), lines: conv.lines, covered }
      console.log(`[B站歌词] 字幕命中 ${id}：${hit.lines} 行（${hit.lang}，覆盖 ${Math.round(covered * 100)}%）`)
      return save(hit)
    }
    return save(null)
  } catch (e: any) {
    console.warn(`[B站歌词] 取字幕失败 ${id}：${String(e?.message || e).slice(0, 120)}`)
    return save(null)
  }
}
