/**
 * 咪咕有声书（长音频）匿名通道（2026-12-23）。
 * 实测链路（大陆 IP 全通，境外 IP 返 440001，无需账号/Cookie）：
 *   1. 搜索：GET https://app.c.nf.migu.cn/bmw/search/long-audio/v1.0?pageNo=1&text=<词>
 *      → data.items[].longAudio.{albumId,title,singer,imgItems,totalCount}
 *   2. 章节：GET https://app.c.nf.migu.cn/MIGUM3.0/resource/album/song/v2.0?albumId=<id>&pageNo=<n>
 *      → data.songList[]（每页 50，data.totalCount 总集数）
 *   3. 取链（2026-12-26 更新）：旧接口 download-url/by-songid 已被上游废弃（统一返 870001 内部错误），
 *      改用官方试听策略接口 GET /MIGUM3.0/strategy/pc/listen/v1.0?songId=<songId>&resourceType=2&toneFlag=PQ
 *      （请求头 channel=014X031）→ data.url（明文 mp3，直链短时效，取链时现算）。
 * 参考：Domdkw/miguMusic-api-enhanced src/modules/search_long.ts / album_song.ts。
 */
import type { Audiobook, AudiobookChapter, AudiobookDetail } from './index'

const MIGU_API = 'https://app.c.nf.migu.cn'
const MIGU_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 9) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
  channel: '0146931',
  version: '8.8.0',
}
const PAGE_SIZE = 50

async function miguJson(path: string): Promise<any> {
  const resp = await fetch(`${MIGU_API}${path}`, { headers: MIGU_HEADERS, signal: AbortSignal.timeout(12000) })
  if (!resp.ok) throw new Error(`咪咕有声书请求失败 ${resp.status}`)
  return resp.json()
}

function pickCover(imgItems: any[]): string {
  if (!Array.isArray(imgItems)) return ''
  const large = imgItems.find((i) => i.imgSizeType === '03') || imgItems.find((i) => i.imgSizeType === '02') || imgItems[0]
  return String(large?.img || '')
}

export async function searchMigu(keyword: string, page = 1): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  const data = await miguJson(`/bmw/search/long-audio/v1.0?pageNo=${page}&text=${encodeURIComponent(keyword)}`)
  const items = (data?.data?.items || []).map((it: any) => it.longAudio).filter(Boolean)
  const list: Audiobook[] = items.map((a: any) => ({
    id: String(a.albumId || ''),
    title: String(a.title || ''),
    author: String(a.singer || ''),
    cover: pickCover(a.imgItems),
    chaptersCount: Number(a.totalCount) || 0,
    source: 'mg',
    description: a.summary ? String(a.summary) : undefined,
  }))
  return { list, total: list.length, allPage: 1 }
}

export async function detailMigu(bookId: string, page = 1): Promise<AudiobookDetail> {
  const data = await miguJson(`/MIGUM3.0/resource/album/song/v2.0?albumId=${encodeURIComponent(bookId)}&pageNo=${page}`)
  const songList: any[] = data?.data?.songList || []
  const total = Number(data?.data?.totalCount) || songList.length
  const chapters: AudiobookChapter[] = songList.map((s: any, i: number) => ({
    id: String(s.songId || s.contentId || i),
    title: String(s.songName || `第${i + 1}集`),
    duration: s.duration ? `${Math.floor(Number(s.duration) / 60)}:${String(Number(s.duration) % 60).padStart(2, '0')}` : '',
    source: 'mg',
    songInfo: {
      id: String(s.songId || ''),
      name: String(s.songName || ''),
      source: 'mg',
      songId: String(s.songId || ''),
      contentId: String(s.contentId || ''),
      // 长音频章节走专用取链接口，不用音乐取链；服务端按此标记现算明文 mp3
      _mgAudiobook: true,
      _mgAudiobookSongId: String(s.songId || ''),
    },
    permission: 'free',
  }))
  const first = songList[0] || {}
  const book: Audiobook = {
    id: String(bookId),
    title: String(first.album || ''),
    author: String(first.singerList?.[0]?.name || ''),
    cover: first.img3 ? `https://d.musicapp.migu.cn${first.img3}` : (first.img2 ? `https://d.musicapp.migu.cn${first.img2}` : ''),
    chaptersCount: total,
    source: 'mg',
  }
  return { book, chapters, total, allPage: Math.max(1, Math.ceil(total / PAGE_SIZE)) }
}

/** 取明文 mp3 直链（短时效，不缓存，播放时现算），仅依赖服务端 detail 生成的 songId。 */
export async function miguAudiobookUrl(songId: string): Promise<string> {
  const id = String(songId || '').trim()
  if (!id) throw new Error('咪咕有声书取链缺少 songId')
  const data = await miguJsonWithHeaders(
    `/MIGUM3.0/strategy/pc/listen/v1.0?songId=${encodeURIComponent(id)}&resourceType=2&toneFlag=PQ`,
    { channel: '014X031' }
  )
  const url = String(data?.data?.url || '')
  if (!url.startsWith('http')) {
    throw new Error(`咪咕有声书取链失败（${data?.info || data?.message || data?.code || '空'}）`)
  }
  return url
}

async function miguJsonWithHeaders(path: string, extraHeaders: Record<string, string>): Promise<any> {
  const resp = await fetch(`${MIGU_API}${path}`, {
    headers: { ...MIGU_HEADERS, ...extraHeaders },
    signal: AbortSignal.timeout(12000),
  })
  if (!resp.ok) throw new Error(`请求失败 ${resp.status}`)
  return resp.json()
}
