// 网易云电台/有声书（dj）—— 2026-12 有声书栏目新增。
// 网易云 app「听书专区」没有独立 API，复用电台体系；有声书 = 电台分类 cateId=10001。
// 链路：搜索电台(type=1009) → 节目列表(/api/dj/program/byradio，需登录 cookie) → 节目 mainSong 走现有 /api/music/url 取链。
// 合规：只取免费节目（fee=0）；付费节目标 needPay=true、只展示不取链，不绕过。

import { httpFetch } from '../../request'
import { eapiRequest } from './utils/index'
import { weapi } from './utils/crypto'

// 节目列表：weapi POST /weapi/dj/program/byradio。
// cookie 由 server 路由层从 musicAccount.getCookie('wy') 注入（账号优先）。
function programByRid(rid, page, limit, cookie) {
  // asc:true = 最早在前（第1集先出），分页page=1即全书开头；前端加载更多往后翻即顺序。
  const form = weapi({ radioId: rid, limit, offset: limit * (page - 1), asc: true })
  const headers = {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/60.0.3112.90 Safari/537.36',
    origin: 'https://music.163.com',
    Referer: 'https://music.163.com/',
  }
  if (cookie) headers.Cookie = cookie
  return httpFetch('https://music.163.com/weapi/dj/program/byradio', {
    method: 'post',
    headers,
    form,
  })
}

export default {
  // 电台搜索：复用 cloudsearch type=1009，匿名可用。
  searchRadio(str, page = 1, limit = 20) {
    const req = eapiRequest('/api/cloudsearch/pc', {
      s: str,
      type: 1009, // 电台
      limit,
      total: page === 1,
      offset: limit * (page - 1),
    })
    return req.promise.then(({ body }) => {
      const list = (body?.result?.djRadios || body?.result?.radios || []).map((it) => ({
        id: String(it.id ?? ''),
        name: it.name || '',
        picUrl: it.picUrl || it.coverUrl || '',
        artistName: it.dj?.nickname || it.brandInfo || '',
        size: Number(it.programCount) || 0,
        description: it.desc || '',
        source: 'wy',
      }))
      const total = Number(body?.result?.djRadioCount || body?.result?.radioCount) || list.length
      return { list, total, allPage: Math.ceil(total / limit) || 1 }
    })
  },

  // 节目列表（= 书的章节）。cookie 账号优先；付费节目标 needPay。
  // 单页取（limit 条），allPage 返回总页数交给前端「加载更多」逐页翻，避免大部头一次翻太多触发限流。
  getPrograms(rid, page = 1, limit = 100, cookie = '') {
    return programByRid(rid, page, limit, cookie).promise.then(({ body }) => {
      const programs = body?.programs || body?.data?.programs || []
      const list = programs.map((p) => {
        const mainSong = p.mainSong || {}
        // fee: 0=免费；1/4/8 等视为付费/受限，只展示不取链
        const fee = Number(p.fee ?? mainSong.fee ?? 0)
        const rawDur = Number(mainSong.duration || p.duration) || 0
        // 网易云电台部分节目时长是毫秒（如 860107 实为 860 秒），超过 1 天(86400s)的按毫秒换算
        const durSec = rawDur > 86400 ? Math.round(rawDur / 1000) : rawDur
        return {
          id: String(p.id ?? ''),
          name: p.name || mainSong.name || '',
          duration: durSec,
          interval: durSec,
          needPay: fee > 0,
          songInfo: {
            source: 'wy',
            id: String(mainSong.id || p.id || ''),
            songmid: String(mainSong.id || p.id || ''),
            name: p.name || mainSong.name || '',
            meta: {},
          },
        }
      })
      const total = Number(body?.count || body?.programCount || list.length) || list.length
      return { list, total, allPage: Math.ceil(total / limit) || 1, name: '', singer: '', picUrl: '' }
    })
  },
}
