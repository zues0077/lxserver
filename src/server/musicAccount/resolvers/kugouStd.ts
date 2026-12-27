/**
 * 酷狗标准版（kg）—— 播放历史上报（听歌时长）
 *
 * 抓包与纯 Python 对拍结论（2026-12-27）：
 *   - 写入 POST https://gateway.kugou.com/playhistory/v1/upload_songs
 *   - 读回 POST https://gateway.kugou.com/playhistory/v1/get_songs
 *   - query: dfid / mid / uuid=- / appid=1005 / clientver=22009 / clienttime / plat=1
 *   - body 明文 JSON: { userid, token, songs:[{ mxid, ot, pc:1, op:1 }] }
 *   - 签名 md5(SALT + 排序"k=v"拼接 + body原文 + SALT)，SALT = OIlwieks28dk2k092lksi2UIkp
 *   - 凭据来自 kg 账号 Cookie 的 token / KugooID（扫码登录已写入），不是网页 t 令牌
 */

import crypto from 'crypto'
import { request } from '../http'

const SIGN_SALT = 'OIlwieks28dk2k092lksi2UIkp'
const APP_ID = 1005
const CLIENT_VER = 22009
const UPLOAD_UA = 'Android9-AndroidPhone-22009-46-0-HistoryUploadProtocol-wifi'
const GATEWAY = 'https://gateway.kugou.com'

function md5(s: string): string {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex')
}

function extractCreds(cookie: string): { token: string; userid: string; mid: string; dfid: string } {
  const raw: Record<string, string> = {}
  for (const part of String(cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const k = part.slice(0, i).trim()
    const v = part.slice(i + 1).trim()
    if (k) raw[k] = v
  }
  return {
    token: String(raw.token || '').trim(),
    userid: String(raw.userid || raw.KugooID || '').trim(),
    mid: String(raw.mid || raw.KUGOU_API_MID || '').trim(),
    dfid: String(raw.dfid || '-').trim() || '-',
  }
}

/** 用标准版 App token 上报一次真实听过；playbackReport 限流/冷却/账本通过后调用 */
export async function reportKugouStdPlay(
  cookie: string,
  mxid: number,
  opts: { playedSeconds?: number } = {},
): Promise<{ ok: boolean; status?: number; errorCode?: number; reason?: string }> {
  const c = extractCreds(cookie)
  if (!c.token || !c.userid || !c.mid) {
    return { ok: false, reason: 'no_app_token' }
  }
  const clienttime = Math.floor(Date.now() / 1000)
  const played = Math.max(1, Math.floor(Number(opts.playedSeconds) || 0))
  const params: Record<string, string | number> = {
    appid: APP_ID,
    clientver: CLIENT_VER,
    clienttime,
    dfid: c.dfid,
    mid: c.mid,
    plat: 1,
    uuid: '-',
  }
  const body: any = {
    userid: Number(c.userid) || c.userid,
    token: c.token,
    songs: [{ mxid, ot: clienttime - played, pc: 1, op: 1 }],
  }
  const bodyStr = JSON.stringify(body)
  const digest = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('')
  const signature = md5(`${SIGN_SALT}${digest}${bodyStr}${SIGN_SALT}`)
  const qs = Object.keys(params).map(k => `${k}=${params[k]}`).join('&') + `&signature=${signature}`

  const resp = await request(`${GATEWAY}/playhistory/v1/upload_songs?${qs}`, {
    method: 'post',
    headers: {
      'User-Agent': UPLOAD_UA,
      'Content-Type': 'application/json; charset=utf-8',
      'kg-tid': '27',
      dfid: c.dfid,
      mid: c.mid,
      clienttime: String(clienttime),
      Cookie: cookie,
    },
    body: bodyStr,
    timeout: 15000,
  })
  const b: any = resp.body || {}
  const status = Number(b.status)
  const errorCode = Number(b.error_code ?? b.errcode)
  return {
    ok: status === 1 && errorCode === 0,
    status: Number.isFinite(status) ? status : undefined,
    errorCode: Number.isFinite(errorCode) ? errorCode : undefined,
    reason: b?.data?.songs?.[0]?.code ? undefined : String(b.error || b.msg || ''),
  }
}
