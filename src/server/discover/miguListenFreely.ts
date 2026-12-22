/**
 * 咪咕「畅听模式」（3 固定模式 + 14 场景）后端适配。
 *
 * 事实来源（2026-12-23 root 平板 sp1099x 上咪咕 App 离线缓存解出，与截图逐项核对）：
 *   固定模式：默认模式 701000 / 新鲜模式 701002 / 熟悉模式 701001
 *   场景：国风 701011、国风说唱 701074、听杰伦 701012、通勤 701006、专注 701005、
 *         运动 701003、助眠 701008、KTV必点 701028、疗愈 701070、怀旧老歌 701027、
 *         快乐时光 701044、动感DJ 703019、粤语 701019、听相声 701067
 *   线上匿名 tab 接口文案是「默认/探索/回忆/彩铃」，ID 与上表一致，只是 App 换了文案。
 *
 * 取歌接口：GET https://app.c.nf.migu.cn/resource-dataloader/recommend/listen-freely/v2.0?modelId=
 *   必须带 Cookie: pacmtoken；匿名返回 {isRecommend:0, modelId}，每次 5 首。
 *
 * 归一化口径与 discover/qishuiRoam.ts 一致：歌曲统一 source='mg'、id='mg_<contentId>'、
 * meta.songId=<contentId>，以复用现有全音源取链与 fileCache；响应里若刷新 pacmtoken，
 * 通过 onNewPacmtoken 回调交回调用方写回账号存储（与 musicAccount/resolvers/migu.ts 同口径）。
 */

import { httpFetch } from '../../modules/utils/request'

const TAB_URL = 'https://app.c.nf.migu.cn/bmw/page/view/listen-freely/v1.0'
const FEED_URL = 'https://app.c.nf.migu.cn/resource-dataloader/recommend/listen-freely/v2.0'
const TIMEOUT = 10000
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

/** App 内真实模式/场景表（与截图一致） */
export const MIGU_LISTEN_MODES = [
  { id: '701000', name: '默认模式', group: '固定模式' },
  { id: '701002', name: '新鲜模式', group: '固定模式' },
  { id: '701001', name: '熟悉模式', group: '固定模式' },
  { id: '701011', name: '国风', group: '场景' },
  { id: '701074', name: '国风说唱', group: '场景' },
  { id: '701012', name: '听杰伦', group: '场景' },
  { id: '701006', name: '通勤', group: '场景' },
  { id: '701005', name: '专注', group: '场景' },
  { id: '701003', name: '运动', group: '场景' },
  { id: '701008', name: '助眠', group: '场景' },
  { id: '701028', name: 'KTV必点', group: '场景' },
  { id: '701070', name: '疗愈', group: '场景' },
  { id: '701027', name: '怀旧老歌', group: '场景' },
  { id: '701044', name: '快乐时光', group: '场景' },
  { id: '703019', name: '动感DJ', group: '场景' },
  { id: '701019', name: '粤语', group: '场景' },
  { id: '701067', name: '听相声', group: '场景' },
]

function parseCookiePairs(cookie: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const seg of String(cookie || '').split(';')) {
    const i = seg.indexOf('=')
    if (i > 0) out[seg.slice(0, i).trim()] = seg.slice(i + 1).trim()
  }
  return out
}

/**
 * 从 cookie 串（或已经是裸票的入参）里取 pacmtoken。
 * 正常形态是独立的 `pacmtoken=xxx` 一项；但实测（120 测试容器 2026-12-22）
 * 有的导入 cookie 把 `pacmtoken=` 挤进了别的字段值里（没有分号隔开），
 * 当成独立键解析不到 → 明明有票却被判「需要先配置咪咕账号」。
 * 顺序：① 标准 cookie 解析 → ② 整串里捞 `pacmtoken=<值>` → ③ 裸票原样用。
 */
export function pickPacmToken(cookie: string): string {
  const raw = String(cookie || '').trim()
  if (!raw) return ''
  if (raw.includes(';')) {
    // 整串 Cookie：先按标准 cookie 解析，再兜底从值里捞被挤进去的 pacmtoken=
    const pairs = parseCookiePairs(raw)
    if (pairs.pacmtoken) return pairs.pacmtoken
    const m = /pacmtoken=([^;]+)/i.exec(raw)
    return m ? m[1].trim() : ''
  }
  // 无分号：要么是 "pacmtoken=xxx" 单项，要么调用方已经把裸票取好传进来
  // （裸票本身可能含 `=` 与 `-`，不能按 cookie 规则拆）
  return raw.replace(/^pacmtoken=/i, '').trim()
}

function secondsToInterval(sec: number): string {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** 把咪咕畅听返回的一首歌归一成播放器可用结构 */
export function normalizeMiguTrack(raw: any): any | null {
  const src = raw?.song && typeof raw.song === 'object' ? raw.song : raw
  const contentId = String(src?.contentId || src?.id || '').trim()
  const mediaSongId = String(src?.songId || contentId || '').trim()
  const id = contentId || mediaSongId
  const name = String(src?.songName || src?.name || '').trim()
  if (!id || !name) return null
  const singers = Array.isArray(src?.singerList)
    ? src.singerList.map((a: any) => String(a?.name || '')).filter(Boolean).join('、')
    : (Array.isArray(src?.artists)
      ? src.artists.map((a: any) => String(a?.name || '')).filter(Boolean).join('、')
      : String(src?.singerName || src?.artistName || src?.singer || '').trim())
  const albumName = String(src?.albumName || src?.album || src?.album?.name || '').trim()
  const img = String(src?.img3 || src?.img2 || src?.img1 || src?.coverUrl || src?.picUrl || src?.albumPic || src?.img || '').trim()
  const durationSec = Number(src?.duration || src?.durationSec || 0)
  // 取链走 resolvers/migu 的 pickIds：songmid 优先。mg 全音源条目的 songmid 是数字 songId
  // （musicSearch.js: songmid: data.songId），不是 contentId；toneFlag 接口只认这一形态。
  const types: Array<{ type: string; size: string }> = []
  const _types: Record<string, { size: string }> = {}
  const sizeText = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(2)} MB` : `${Math.round(n / 1024)} KB`)
  if (Array.isArray(src?.audioFormats)) {
    for (const f of src.audioFormats) {
      const bytes = Number(f?.asize ?? f?.isize ?? 0)
      const size = bytes > 0 ? sizeText(bytes) : ''
      if (f?.formatType === 'PQ') { types.push({ type: '128k', size }); _types['128k'] = { size } }
      else if (f?.formatType === 'HQ') { types.push({ type: '320k', size }); _types['320k'] = { size } }
      else if (f?.formatType === 'SQ') { types.push({ type: 'flac', size }); _types.flac = { size } }
      else if (f?.formatType === 'ZQ24') { types.push({ type: 'flac24bit', size }); _types.flac24bit = { size } }
    }
  }
  const copyrightId = String(src?.copyrightId || '').trim()
  return {
    id: `mg_${id}`,
    songId: mediaSongId,
    songmid: mediaSongId,
    copyrightId,
    name,
    singer: singers || '未知歌手',
    albumName,
    albumId: String(src?.albumId || '').trim(),
    interval: durationSec > 0 ? secondsToInterval(durationSec) : '',
    img,
    source: 'mg',
    types,
    _types,
    _discoverSource: 'migu_listen_freely',
    meta: { songId: id, contentId: id, songmid: mediaSongId, copyrightId, albumName, picUrl: img },
  }
}

async function miguGet(url: string, pacmtoken: string): Promise<{ body: any; setCookie: string[] }> {
  const res: any = await (httpFetch(url, {
    method: 'get',
    timeout: TIMEOUT,
    headers: {
      'User-Agent': UA,
      Referer: 'https://music.migu.cn/',
      Cookie: `pacmtoken=${pacmtoken}`,
    },
  } as any) as any).promise
  const rawHeaders = res?.headers || {}
  const setCookieRaw = rawHeaders['set-cookie'] || rawHeaders['Set-Cookie']
  const setCookie = Array.isArray(setCookieRaw) ? setCookieRaw : (setCookieRaw ? [String(setCookieRaw)] : [])
  return { body: res?.body || {}, setCookie }
}

function extractPacmtoken(setCookie: string[]): string {
  for (const line of setCookie) {
    const part = String(line || '').split(';')[0].trim()
    if (part.toLowerCase().startsWith('pacmtoken=')) return part.slice('pacmtoken='.length).trim()
  }
  return ''
}

/** 取模式/场景 tab（有 pacmtoken 时场景更全；匿名只返回 3 固定模式） */
export async function fetchMiguListenFreelyTab(pacmtoken = ''): Promise<{ list: any[]; newPacmtoken: string }> {
  const { body, setCookie } = await miguGet(TAB_URL, pacmtoken)
  if (String(body?.code ?? '') !== '000000') throw new Error(`咪咕畅听 tab 返回异常 code=${body?.code}`)
  const sections: any[] = Array.isArray(body?.data) ? body.data : []
  const list: any[] = []
  for (const sec of sections) {
    for (const item of Array.isArray(sec?.content) ? sec.content : []) {
      const id = String(item?.modelId || '')
      if (!id) continue
      list.push({
        id,
        name: String(item?.title || ''),
        subTitle: String(item?.subTitle || ''),
        img: String(item?.img || ''),
        group: sec?.view === 'listen' ? '固定模式' : '场景',
      })
    }
  }
  return { list, newPacmtoken: extractPacmtoken(setCookie) }
}

/**
 * 取咪咕畅听推荐歌曲（每次 5 首，可反复调用成无限流）。
 * 无 pacmtoken 直接拒绝，避免用空票打上游。
 */
export async function fetchMiguListenFreely(
  pacmtoken: string,
  modelId = '701000',
  onNewPacmtoken?: (token: string) => void,
): Promise<any[]> {
  const token = pickPacmToken(pacmtoken)
  if (!token) throw new Error('咪咕畅听需要先配置咪咕账号')
  if (!/^\d{6}$/.test(String(modelId))) throw new Error('咪咕畅听 modelId 不合法')
  const { body, setCookie } = await miguGet(`${FEED_URL}?modelId=${encodeURIComponent(modelId)}`, token)
  if (String(body?.code ?? '') !== '000000') throw new Error(`咪咕畅听返回异常 code=${body?.code}`)
  const newToken = extractPacmtoken(setCookie)
  if (newToken && typeof onNewPacmtoken === 'function') onNewPacmtoken(newToken)
  // 真实返回（2026-12-22 120 实测）：data.dataList[].song，兼容旧字段名兜底。
  // 注意别把 data.isRecommend=0 当成「没有推荐」提前返回：实测 0 就是正常出歌，
  // 之前那行 `isRecommend === 0 → return []` 把 6 首歌直接丢光了。
  const rawList: any[] = Array.isArray(body?.data?.dataList)
    ? body.data.dataList
    : (Array.isArray(body?.data?.songs)
      ? body.data.songs
      : (Array.isArray(body?.data?.songList) ? body.data.songList : (Array.isArray(body?.data?.list) ? body.data.list : [])))
  return rawList.map(normalizeMiguTrack).filter((t): t is any => t !== null)
}
