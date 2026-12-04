import { httpFetch } from '../../request'
import { decodeName, formatPlayTime, sizeFormate } from '../../index'
import { formatSingerName } from '../utils'

// 风控空返回负缓存（生产日志：几乎每首 kg 歌都刷 250ms/600ms 重试 3 次，换来的多半还是空）。
// 只按 query 字符串缓存（空返回判定本来就限定 page===1），45 秒内同一 query 直接返回空，
// 不再打 3 次请求；末尾 10 秒放行一次真实请求探路，kg 恢复后能自愈，不会被钉死一整窗。
const EMPTY_RESULT_NEG_TTL_MS = 45000
const EMPTY_RESULT_PROBE_WINDOW_MS = 10000
const emptyResultNegativeCache = new Map()

export default {
  // 每页条数：2026-10-09 串行实测（关键词「周杰伦」，平台报 total=480）。kg 的墙是 page × pagesize ≤ 480，
  // 不是每页上限，所以每页越小、能拿回的总条数越多：
  //   200/页 → 2 页 400 条；100/页 → 4 页 400 条；50/页 → 9 页 450 条；30/页 → 16 页 480 条（取满）；
  //   20/页 → 22 页 440 条（第 22 页首条与上一页相同，已开始回绕，反而不如 30）。
  // 取 30：多花约 1.2 秒（2.9s → 4.1s）换 450 → 480 条。再撞 try max num 时由异常停止兜住。
  limit: 30,
  total: 0,
  page: 0,
  allPage: 1,
  // Legacy implementation retained for reference; inactive.
  // musicSearch(str, page, limit) {
  //     const searchRequest = httpFetch(`https://songsearch.kugou.com/song_search_v2?keyword=${encodeURIComponent(str)}&page=${page}&pagesize=${limit}&userid=0&clientver=&platform=WebFilter&filter=2&iscorrection=1&privilege_filter=0&area_code=1`)
  //     return searchRequest.promise.then(({ body }) => body)
  //   }
  musicSearch(str, page, limit) {
    const searchRequest = httpFetch(`http://songsearch.kugou.com/song_search_v2?platform=AndroidFilter&iscorrection=1&keyword=${encodeURIComponent(str)}&hifiquality=0&pagesize=${limit}&PrivilegeFilter=0&page=${page}`)
    return searchRequest.promise.then(({ body }) => body)
  },
  filterData(rawData) {
    const types = []
    const _types = {}
    if (rawData.FileSize !== 0) {
      let size = sizeFormate(rawData.FileSize)
      types.push({ type: '128k', size, hash: rawData.FileHash })
      _types['128k'] = {
        size,
        hash: rawData.FileHash,
      }
    }
    if (rawData.HQFileSize !== 0) {
      let size = sizeFormate(rawData.HQFileSize)
      types.push({ type: '320k', size, hash: rawData.HQFileHash })
      _types['320k'] = {
        size,
        hash: rawData.HQFileHash,
      }
    }
    if (rawData.SQFileSize !== 0) {
      let size = sizeFormate(rawData.SQFileSize)
      types.push({ type: 'flac', size, hash: rawData.SQFileHash })
      _types.flac = {
        size,
        hash: rawData.SQFileHash,
      }
    }
    if (rawData.ResFileSize !== 0) {
      let size = sizeFormate(rawData.ResFileSize)
      types.push({ type: 'flac24bit', size, hash: rawData.ResFileHash })
      _types.flac24bit = {
        size,
        hash: rawData.ResFileHash,
      }
    }
    return {
      singer: decodeName(formatSingerName(rawData.Singers, 'name')),
      // 歌手 id：点作者名 → 歌手主页（本仓库自有改动，保留）
      artistId: Array.isArray(rawData.Singers) && rawData.Singers[0]?.id != null ? String(rawData.Singers[0].id) : undefined,
      // 上游 v2.2.0：优先 OriSongName + Suffix，避免深页翻唱因歌手名较短挤到前列
      name: decodeName(rawData.OriSongName ? `${rawData.OriSongName}${rawData.Suffix ? ` ${rawData.Suffix}` : ''}` : rawData.SongName),
      albumName: decodeName(rawData.AlbumName),
      albumId: rawData.AlbumID,
      songmid: rawData.Audioid,
      albumAudioId: rawData.MixSongID,
      source: 'kg',
      interval: formatPlayTime(rawData.Duration),
      _interval: rawData.Duration,
      img: rawData.Image ? rawData.Image.replace('{size}', '1000') : (rawData.trans_param?.union_cover?.replace('{size}', '1000') || null),
      lrc: null,
      otherSource: null,
      hash: rawData.FileHash,
      types,
      _types,
      typeUrl: {},
    }
  },
  handleResult(rawData) {
    let ids = new Set()
    const list = []
    rawData.forEach(item => {
      const key = item.Audioid + item.FileHash
      if (ids.has(key)) return
      ids.add(key)
      list.push(this.filterData(item))
      for (const childItem of item.Grp) {
        const key = item.Audioid + item.FileHash
        if (ids.has(key)) continue
        ids.add(key)
        list.push(this.filterData(childItem))
      }
    })
    return list
  },
  search(str, page = 1, limit, retryNum = 0) {
    const negKey = String(str)
    if (Number(page) === 1 && retryNum === 0) {
      const expiresAt = emptyResultNegativeCache.get(negKey)
      if (expiresAt) {
        const now = Date.now()
        if (now >= expiresAt) {
          emptyResultNegativeCache.delete(negKey)
        } else if (expiresAt - now > EMPTY_RESULT_PROBE_WINDOW_MS) {
          // Summary 级：负缓存命中只留一条，避免每首歌刷 3 条 WARN
          console.info(`[kg搜索] 负缓存命中，跳过重试：${str}`)
          return Promise.resolve({ list: [], allPage: 0, limit: limit == null ? this.limit : limit, total: 0, source: 'kg' })
        }
        // 窗口末尾 10 秒：放行这一次真实请求作为探路，成功结果会清缓存自愈
      }
    }
    if (++retryNum > 3) return Promise.reject(new Error('try max num'))
    if (limit == null) limit = this.limit
    // http://newlyric.kuwo.cn/newlyric.lrc?62355680
    return this.musicSearch(str, page, limit).then(result => {
      if (!result || result.error_code !== 0) return this.search(str, page, limit, retryNum)
      let list = this.handleResult(result.data.lists)

      if (list == null) return this.search(str, page, limit, retryNum)

      // 风控假成功拦截：酷狗对部分 IP/UA 会秒回 error_code:0 + 空 lists（实测 30min 216 次探测 83% 空返回，
      // 其中 169 次 <100ms 秒回）。空数组不是 null，旧判定直接当正常结果返回，搜索层整段失效。
      // 实测空/成功是秒级窗口交替（同轮混合率 69%），紧邻退避重试即可恢复。
      // 首页空结果才重试（翻页时空页是正常回绕），退避 2 次：200~400 / 500~900ms 随机抖动，
      // 上限不超过原来的 250/600ms 量级，避免各并发请求踩着同一步调一起撞墙。
      if (list.length === 0 && Number(page) === 1 && retryNum <= 2) {
        const backoff = retryNum === 1
          ? 200 + Math.floor(Math.random() * 201)
          : 500 + Math.floor(Math.random() * 401)
        console.warn(`[kg搜索] 疑似风控空返回（第${retryNum}次），${backoff}ms 后重试：${str}`)
        return new Promise(resolve => setTimeout(resolve, backoff))
          .then(() => this.search(str, page, limit, retryNum))
      }

      if (list.length > 0 && Number(page) === 1) {
        // 成功探路结果：清掉负缓存，下次同 query 立刻走真实请求
        emptyResultNegativeCache.delete(negKey)
      } else if (list.length === 0 && Number(page) === 1 && retryNum === 3) {
        // 3 次都空：跨请求记住 45 秒；窗口末尾的探路每次刷新到期时间，
        // 最多钉住一个 TTL；kg 一旦恢复，探路拿到非空结果即在上一个分支自愈。
        emptyResultNegativeCache.set(negKey, Date.now() + EMPTY_RESULT_NEG_TTL_MS)
      }

      this.total = result.data.total
      this.page = page
      this.allPage = Math.ceil(this.total / limit)

      return Promise.resolve({
        list,
        allPage: this.allPage,
        limit,
        total: this.total,
        source: 'kg',
      })
    })
  },
}
