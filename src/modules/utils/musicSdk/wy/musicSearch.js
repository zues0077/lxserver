// import { httpFetch } from '../../request'
// import { weapi } from './utils/crypto'
import { formatPlayTime } from '../../index'
// import musicDetailApi from './musicDetail'
import { eapiRequest } from './utils/index'
import { buildQualitys } from './quality'

export default {
  // 每页条数：2026-10-09 实测（关键词「周杰伦」第 1 页）。请求 20/25/30/50 都只返回 20 条，
  // 网易这个接口按 20 固定分页，请求更大的值不会多给。深页 20/页 时第 13 页起整页与已见重复，
  // 14 页共 260 条原始结果里只有约 156 条是新条目，所以取回后要按 id 去重。
  limit: 20,
  total: 0,
  page: 0,
  allPage: 1,
  musicSearch(str, page, limit) {
    // 2026-12-14：原 /api/search/song/list/page 端点已失效——对任何关键词都返回
    // code=400「搜索结果空，请稍后重试」（连「周杰伦」也失败），重试 3 次抛 try max num。
    // 换回项目注释里保留的标准端点 /api/cloudsearch/pc（type=1 单曲），实测 code=200 正常返回。
    const searchRequest = eapiRequest('/api/cloudsearch/pc', {
      s: str,
      type: 1, // 1: 单曲, 10: 专辑, 100: 歌手, 1000: 歌单, 1002: 用户, 1004: MV, 1006: 歌词, 1009: 电台, 1014: 视频
      limit,
      total: page == 1,
      offset: limit * (page - 1),
    })
    return searchRequest.promise.then(({ body }) => body)
  },
  getSinger(singers) {
    let arr = []
    singers.forEach(singer => {
      arr.push(singer.name)
    })
    return arr.join('、')
  },
  handleResult(rawList) {
    // console.log(rawList)
    if (!rawList) return []
    return rawList.map(raw => {
      // /api/cloudsearch/pc 直接给 simpleSongData 同级结构；旧端点 /api/search/song/list/page
      // 曾包一层 baseInfo.simpleSongData。兼容两种，避免历史缓存/回退路径解析失败。
      const item = raw.baseInfo?.simpleSongData || raw
      const { types, _types } = buildQualitys(item, item.privilege)

      return {
        singer: this.getSinger(item.ar),
        // 歌手 id：前端点作者名可以直接进歌手主页（老接口的 ar 数组里就带 id）
        artistId: Array.isArray(item.ar) && item.ar[0]?.id != null ? String(item.ar[0].id) : undefined,
        artistName: item.ar?.[0]?.name || undefined,
        name: item.name,
        albumName: item.al.name,
        albumId: item.al.id,
        source: 'wy',
        interval: formatPlayTime(item.dt / 1000),
        songmid: item.id,
        img: item.al.picUrl,
        lrc: null,
        types,
        _types,
        typeUrl: {},
      }
    })
  },
  search(str, page = 1, limit, retryNum = 0) {
    if (++retryNum > 3) return Promise.reject(new Error('try max num'))
    if (limit == null) limit = this.limit
    return this.musicSearch(str, page, limit).then(result => {
      // console.log(result)
      if (!result || result.code !== 200) return this.search(str, page, limit, retryNum)
      // /api/cloudsearch/pc 返回 { result: { songs, songCount } }；
      // 旧端点为 { data: { resources, totalCount } }。兼容两者。
      const rawSongs = (result.result && result.result.songs) || (result.data && result.data.resources) || []
      let list = this.handleResult(rawSongs)
      // console.log(list)

      if (list == null) return this.search(str, page, limit, retryNum)

      this.total = (result.result && result.result.songCount) || (result.data && result.data.totalCount) || 0
      this.page = page
      // allPage/limit 按本次请求真正用的每页条数算，不能用 this.limit（默认值 30 会把页数少算约 1/3）
      this.allPage = Math.ceil(this.total / limit)

      return {
        list,
        allPage: this.allPage,
        limit,
        total: this.total,
        source: 'wy',
      }
      // return result.data
    })
  },
}
