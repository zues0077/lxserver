/**
 * 酷狗标准版云历史读回（写后读对账，只读）
 *
 * 依据：POST https://gateway.kugou.com/playhistory/v1/get_songs
 *   - 与 upload_songs 同签名体系：md5(SALT + 排序"k=v"拼接 + body原文 + SALT)
 *   - body {"userid":...,"token":...,"type":1}，必须带 type=1，不能带 source_classify:"hardware"
 *   - 只读，不进主链、不改账本、不触发熔断；仅由 playbackReport 成功后低频抽验。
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

export interface KugouStdReadbackResult {
  ok: boolean
  status?: number
  errorCode?: number
  bp?: string
  count?: number
  mxids?: string[]
  reason?: string
}

/** 只读读回酷狗标准版云端播放历史，用于写后读抽验 */
export async function readbackKugouStdPlay(cookie: string, timeoutMs = 8000): Promise<KugouStdReadbackResult> {
  const c = extractCreds(cookie)
  if (!c.token || !c.userid || !c.mid) return { ok: false, reason: 'no_app_token' }
  const clienttime = Math.floor(Date.now() / 1000)
  const params: Record<string, string | number> = {
    appid: APP_ID,
    clientver: CLIENT_VER,
    clienttime,
    dfid: c.dfid,
    mid: c.mid,
    plat: 1,
    uuid: '-',
  }
  const bodyStr = JSON.stringify({ userid: Number(c.userid) || c.userid, token: c.token, type: 1 })
  const digest = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('')
  const signature = md5(`${SIGN_SALT}${digest}${bodyStr}${SIGN_SALT}`)
  const qs = Object.keys(params).map(k => `${k}=${params[k]}`).join('&') + `&signature=${signature}`

  const resp = await request(`${GATEWAY}/playhistory/v1/get_songs?${qs}`, {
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
    timeout: timeoutMs,
  })
  const b: any = resp.body || {}
  const status = Number(b.status)
  const errorCode = Number(b.error_code ?? b.errcode)
  const songs = Array.isArray(b?.data?.songs) ? b.data.songs : []
  const mxids = songs.map((s: any) => String(s?.mxid ?? '')).filter(Boolean)
  return {
    ok: status === 1 && errorCode === 0,
    status: Number.isFinite(status) ? status : undefined,
    errorCode: Number.isFinite(errorCode) ? errorCode : undefined,
    bp: b?.data?.bp ? String(b.data.bp) : undefined,
    count: mxids.length,
    mxids: mxids.slice(0, 12),
    reason: b?.error || b?.msg || '',
  }
}
