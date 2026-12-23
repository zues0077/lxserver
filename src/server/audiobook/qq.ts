/**
 * QQ 音乐有声书（长音频）受限匿名通道（2026-12-23）。
 * 实测链路（u.y.qq.com/cgi-bin/musicu.fcg module CGI，匿名可请求）：
 *   1. 搜索：music.search.SearchCgiService.DoSearchForQQMusicDesktop
 *      → body.zhida.list[].custom_info.channel_type=10025 为有声书，album.id 为专辑 ID
 *   2. 章节：music.musichallAlbum.AlbumSongList.GetAlbumSongList
 *      → albumID 必须传整数；每条 songInfo 含 pay.price_track / file.size_try
 *   3. 取链：music.vkey.GetVkey.UrlGetVkey
 *      → guid 必须传字符串；免费章 M500*.mp3 / C400*.m4a 有 purl，
 *      付费章匿名恒 result=104003（需绿钻/有声书会员），走现有 /api/music/url 的 tx 账号通道。
 * 分类/榜单走 musics.fcg 私有加密，不接入；只做搜索 + 已知专辑详情 + 章节级权限提示。
 */
import type { Audiobook, AudiobookChapter, AudiobookDetail } from './index'

const MUSICU = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
const HEADERS = {
  'Content-Type': 'application/json',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  Referer: 'https://y.qq.com/',
}
const PAGE_SIZE = 100
const COMM = { cv: 4747474, ct: 24, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8', notice: 0, platform: 'yqq.json', needNewCode: 1, uin: 0 }

async function musicu(payload: any): Promise<any> {
  const resp = await fetch(MUSICU, { method: 'POST', headers: HEADERS, body: JSON.stringify(payload), signal: AbortSignal.timeout(12000) })
  if (!resp.ok) throw new Error(`QQ 有声书请求失败 ${resp.status}`)
  return resp.json()
}

/** 有声书直达卡片：channel_type=10025 + album.id；不把音乐专辑混进有声书 */
export async function searchQQ(keyword: string, page = 1): Promise<{ list: Audiobook[]; total: number; allPage: number }> {
  const data = await musicu({
    req: {
      module: 'music.search.SearchCgiService',
      method: 'DoSearchForQQMusicDesktop',
      param: { query: keyword, num_per_page: 10, page_num: page, search_type: 0 },
    },
  })
  const body = data?.req?.data?.body || {}
  const candidates: any[] = [
    ...(body.zhida?.list || []),
    ...(body.song?.list || []).map((s: any) => s.album || null),
    ...(body.album?.list || []),
  ]
  const list: Audiobook[] = []
  const seen = new Set<string>()
  for (const it of candidates) {
    if (!it) continue
    const ci = it.custom_info || {}
    // 长音频直达卡片：docid="31:<albumID>" 或顶层 id；mid 是专辑封面 mid，不是 albumID
    const docAlbum = String(it.docid || '').match(/^31:(\d+)$/)?.[1]
    const albumId = Number(docAlbum || it.id || ci.album_id || ci.albumID)
    if (!albumId || seen.has(String(albumId))) continue
    // 只认长音频标记或明确的集数，避免普通音乐专辑混进有声书栏目
    if (String(ci.channel_type) !== '10025' && !Number(ci.track_num)) continue
    seen.add(String(albumId))
    list.push({
      id: String(albumId),
      title: String(it.title || ci.title || it.name || ''),
      author: String(ci.singer_name || it.singer || ''),
      cover: String(it.pic || it.picUrl || ci.pic || ''),
      chaptersCount: Number(ci.track_num) || 0,
      source: 'qq',
      description: it.desciption || (ci.desc ? String(ci.desc) : undefined),
    })
  }
  return { list, total: list.length, allPage: 1 }
}

export async function detailQQ(bookId: string, page = 1): Promise<AudiobookDetail> {
  const albumID = Number(bookId)
  if (!Number.isInteger(albumID)) throw new Error('QQ 有声书专辑 ID 非法')
  const resp = await musicu({
    comm: COMM,
    req: {
      module: 'music.musichallAlbum.AlbumSongList',
      method: 'GetAlbumSongList',
      param: { albumID, begin: (page - 1) * PAGE_SIZE, num: PAGE_SIZE, order: 2 },
    },
  })
  const data = resp?.req?.data || {}
  const total = Number(data.totalNum) || 0
  const chapters: AudiobookChapter[] = (data.songList || []).map((it: any, i: number) => {
    const s = it.songInfo || {}
    const pay = s.pay || {}
    const file = s.file || {}
    const priceTrack = Number(pay.price_track) || 0
    const sizeTry = Number(file.size_try) || 0
    const timeFree = Number(file.time_free) || 0
    // price_track>0 或存在试听段 size_try>0 即会员/单购受限；free 仅指 price=0 且非试听
    const needPay = priceTrack > 0 || sizeTry > 0
    return {
      id: String(s.id || s.mid || i),
      title: String(s.name || `第${i + 1}集`),
      duration: s.interval ? `${Math.floor(Number(s.interval) / 60)}:${String(Number(s.interval) % 60).padStart(2, '0')}` : '',
      source: 'qq' as const,
      songInfo: {
        id: String(s.id || ''),
        name: String(s.name || ''),
        source: 'tx',
        songmid: String(s.mid || ''),
        strMediaMid: String(s.mid || ''),
        albumMid: String(data.albumMid || s.album?.mid || ''),
        albumName: String(s.album?.name || s.album?.title || ''),
        interval: Number(s.interval) || 0,
        _qqAudiobookAlbumId: albumID,
        _qqPriceTrack: priceTrack,
        _qqSizeTry: sizeTry,
        _qqTimeFree: timeFree,
      },
      needPay,
      permission: needPay ? 'vip' : 'free',
      payLabel: 'QQ 听书会员 / 绿钻',
    }
  })
  const firstSong = (data.songList || [])[0]?.songInfo || {}
  const book: Audiobook = {
    id: String(albumID),
    title: String(firstSong.album?.name || firstSong.album?.title || ''),
    author: Array.isArray(firstSong.singer) ? firstSong.singer.map((x: any) => x?.name || '').filter(Boolean).join('、') : '',
    cover: data.albumMid || firstSong.album?.mid ? `https://y.gtimg.cn/music/photo_new/T002R500x500M000${data.albumMid || firstSong.album?.mid}.jpg` : '',
    chaptersCount: total,
    source: 'qq',
  }
  return { book, chapters, total, allPage: Math.max(1, Math.ceil(total / PAGE_SIZE)) }
}
