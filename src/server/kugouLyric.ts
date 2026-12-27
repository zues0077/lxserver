/**
 * 酷狗歌词两步回退源（G4-2）。
 *
 * 抓包契约（E:\AI\Deva\lxserver\_capture\1797989939728_lyrics_kugou_com.json 等）：
 *   1) GET https://lyrics.kugou.com/v1/search?ver=1&man=1&client=mobi&hash=<hash>&album_audio_id=<id>&duration=<s>&keyword=<name>-<singer>
 *      → candidates[0].id / accesskey（expire:7200s）
 *   2) GET https://lyrics.kugou.com/download?ver=1&client=mobi&fmt=krc|lrc&charset=utf8&id=<id>&accesskey=<accesskey>
 *      → content 为 Base64 编码的 KRC/LRC 文本；KRC 需转 LRC 才能进入现有 lyric 字段。
 *
 * 互审核定：accesskey 只活 7200s，绝不能和 12h 的最终歌词缓存共用 TTL；
 * 独立缓存 ≤7000s（留 200s 余量），KRC→LRC 转换须保住逐字时间戳到 lxlyric。
 */
import { request } from './musicAccount/http'

const SEARCH_API = 'https://lyrics.kugou.com/v1/search'
const DOWNLOAD_API = 'https://lyrics.kugou.com/download'
const UA = 'Android9-AndroidPhone-22009-46-0-HistoryUploadProtocol-wifi'
/** accesskey 有效期 7200s，独立短缓存留 200s 余量 */
const ACCESSKEY_TTL_MS = 7000 * 1000

type AccessKey = { id: string; accesskey: string; exp: number }
const accessKeyCache = new Map<string, AccessKey>()

function b64decode(text: string): string {
  try { return Buffer.from(String(text || ''), 'base64').toString('utf8') } catch { return '' }
}

/**
 * KRC（酷狗逐字歌词）→ LRC + 逐字 lxlyric。
 * KRC 行格式：[offset,duration](ts,word)(ts,word)...；保留原时间戳映射到 lxlyric，
 * 主体 lyric 输出标准 [mm:ss.xx] 行，确保客户端无逐字支持时也能正常显示。
 */
export function krcToLrc(krc: string): { lyric: string; lxlyric: string } {
  const lines: string[] = []
  const rich: string[] = []
  const tagRe = /^\[(\d+),(\d+)\](.*)$/
  for (const raw of String(krc || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const m = tagRe.exec(line)
    if (!m) {
    if (!/^\[(?:ti|ar|al|by|offset|length|re|ve):/i.test(line) && !/^\[offset,\d+\](?:ti|ar|al|by|length|re|ve):/i.test(line)) lines.push(line)
      continue
    }
    const startMs = Number(m[1]) || 0
    const toTime = (ms: number): string => {
      const min = Math.floor(ms / 60000)
      const sec = Math.floor((ms % 60000) / 1000)
      const cs = Math.floor((ms % 1000) / 10)
      return `[${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}]`
    }
    let words = ''
    const wordRe = /\((\d+),(\d+),(\d+)\)([^(]*)/g
    let wm: RegExpExecArray | null
    while ((wm = wordRe.exec(m[3]))) words += wm[4]
    lines.push(`${toTime(startMs)}${words}`)
    rich.push(`${toTime(startMs)}${m[3]}`)
  }
  return { lyric: lines.join('\n'), lxlyric: rich.join('\n') }
}

async function fetchAccessKey(params: Record<string, string>): Promise<AccessKey | null> {
  const qs = new URLSearchParams({ ver: '1', man: '1', client: 'mobi', ...params }).toString()
  const resp = await request(`${SEARCH_API}?${qs}`, { headers: { 'User-Agent': UA }, timeout: 8000 })
  const b: any = resp?.body || {}
  const c = Array.isArray(b?.candidates) ? b.candidates[0] : null
  if (!c?.id || !c?.accesskey) return null
  return { id: String(c.id), accesskey: String(c.accesskey), exp: Date.now() + ACCESSKEY_TTL_MS }
}

/** 只读取酷狗歌词；返回 null 表示没有可用歌词，调用方继续走其它兜底 */
export async function fetchKugouLyric(
  hash: string,
  opts: { albumAudioId?: string | number; durationSec?: number; keyword?: string } = {},
): Promise<{ lyric: string; lxlyric?: string; tlyric?: string; rlyric?: string } | null> {
  const h = String(hash || '').trim().toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(h)) return null
  const key = h
  let ak: AccessKey | null | undefined = accessKeyCache.get(key)
  if (!ak || ak.exp <= Date.now()) {
    const params: Record<string, string> = { hash: h }
    if (opts.albumAudioId) params.album_audio_id = String(opts.albumAudioId)
    if (opts.durationSec && Number.isFinite(opts.durationSec)) params.duration = String(Math.floor(opts.durationSec))
    if (opts.keyword) params.keyword = opts.keyword
    ak = await fetchAccessKey(params)
    if (ak) accessKeyCache.set(key, ak)
  }
  if (!ak) return null

  for (const fmt of ['krc', 'lrc']) {
    const qs = new URLSearchParams({ ver: '1', client: 'mobi', fmt, charset: 'utf8', id: ak.id, accesskey: ak.accesskey }).toString()
    try {
      const resp = await request(`${DOWNLOAD_API}?${qs}`, { headers: { 'User-Agent': UA }, timeout: 8000 })
      const b: any = resp?.body || {}
      const content = b64decode(b?.content)
      if (!content.trim()) continue
      if (fmt === 'krc') {
        const { lyric, lxlyric } = krcToLrc(content)
        if (lyric.trim()) return { lyric, lxlyric: lxlyric || undefined }
      } else {
        return { lyric: content }
      }
    } catch {
      // accesskey 失效时清掉，下次重新 search
      accessKeyCache.delete(key)
      return null
    }
  }
  return null
}
