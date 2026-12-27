/**
 * 酷我音乐（kw）—— 每日听歌领金币时长上报（integralapi.kuwo.cn）。
 *
 * 抓包与 246 生产账号实测结论（2026-12-27）：
 *   - 入口 GET https://integralapi.kuwo.cn/api/v1/online/sign/new/playEntryV1
 *     返回「每日听歌领金币」任务清单（listenList，duration 为当天已累计秒数）。
 *   - 上报 GET https://integralapi.kuwo.cn/api/v1/online/sign/v1/earningSignIn/duration/report
 *     参数 duration=<秒数>；回包 code=200 且 data.code=0 表示计入，
 *     data.code=-1（如单次 179s）表示超限被拒，必须分片上报。
 *   - 身份来自 kw Cookie 的 userid / websid（App 侧 loginUid / loginSid），
 *     映射到 integralapi.kuwo.cn 的 Host 与 encvCookies 头。
 *   - 与播放历史（ar.i.kuwo.cn/US_NEW/kuwo/play/count，q 参数加密）不同，
 *     这条是明文 JSON、可直接服务端复现的听歌时长通道。
 */

import { request } from '../http'

const HOST = 'integralapi.kuwo.cn'
const BASE = `https://${HOST}`
const UA = 'Dalvik/2.1.0 (Linux; U; Android 9; sp1099x Build/PPR1.180610.011)'
const SOURCE = 'kwplayer_ar_12.2.8.0_18.apk'
const PROD = 'kwplayer_ar_12.2.8.0'
const Q36 = 'afddb5cf86276f8803831aaa10001ff1ac16'

/** 原生抓包里 duration=60 正常、179 被 data.code=-1 拒绝；保守按 60s 分片 */
const MAX_CHUNK_SECONDS = 60

function parseCookie(cookie: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of String(cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return out
}

function buildParams(kv: Record<string, string>): Record<string, string> {
  const uid = kv['userid'] || kv['uid'] || kv['loginUid'] || ''
  const sid = kv['websid'] || kv['sid'] || kv['loginSid'] || ''
  return {
    source: SOURCE,
    loginUid: uid,
    loginSid: sid,
    sid,
    prod: PROD,
    platform: 'ar',
    uid: kv['h5Uuid'] || sid,
    corp: 'kuwo',
    q36: Q36,
    approval: 'false',
    vipver: '12.2.8.0',
    newver: '3',
    allpay: '1',
    notrace: '0',
    oaid: '',
    vipMode: '0',
    apiVer: '59',
  }
}

async function callKuwo(
  path: string,
  params: Record<string, string>,
  cookie: string,
  kv: Record<string, string>,
  extra: Record<string, string> = {},
): Promise<any> {
  const qs = new URLSearchParams({ ...params, ...extra }).toString()
  const resp = await request(`${BASE}${path}?${qs}`, {
    headers: {
      Host: HOST,
      'User-Agent': UA,
      Accept: '*/*',
      Connection: 'Close',
      'Accept-Encoding': 'gzip',
      encvCookies: kv['sid'] || '-',
      Cookie: cookie,
    },
    timeout: 12000,
  })
  const b: any = resp?.body || {}
  if (typeof b === 'string') {
    try { return JSON.parse(b) } catch { return {} }
  }
  return b
}

/** 只读查询当天「每日听歌领金币」累计秒数；拿不到可信结果返回 null */
export async function getKuwoListeningDuration(cookie: string): Promise<number | null> {
  const kv = parseCookie(cookie)
  if (!kv['userid'] || !kv['websid']) return null
  try {
    const b = await callKuwo('/api/v1/online/sign/new/playEntryV1', buildParams(kv), cookie, kv)
    if (Number(b?.code) !== 200) return null
    const d = Number(b?.data?.duration)
    if (!Number.isFinite(d) || d < 0) return null
    return d
  } catch {
    return null
  }
}

/** 把真实已播秒数分片报给酷我「每日听歌领金币」；全部片成功才返回 ok */
export async function reportKuwoListening(
  cookie: string,
  playedSeconds: number,
): Promise<{ ok: boolean; reason?: string; duration?: number; chunks?: number }> {
  const kv = parseCookie(cookie)
  const uid = kv['userid'] || kv['uid'] || kv['loginUid'] || ''
  const sid = kv['websid'] || kv['sid'] || kv['loginSid'] || ''
  if (!uid || !sid) return { ok: false, reason: 'no_app_session' }

  let left = Math.floor(Number(playedSeconds) || 0)
  if (left <= 0) return { ok: false, reason: 'too_short' }
  const params = buildParams(kv)
  let chunks = 0
  while (left > 0) {
    const step = Math.min(MAX_CHUNK_SECONDS, left)
    const b = await callKuwo('/api/v1/online/sign/v1/earningSignIn/duration/report', params, cookie, kv, { duration: String(step) })
    chunks++
    if (Number(b?.code) !== 200 || Number(b?.data?.code) !== 0) {
      return { ok: false, reason: 'upstream_rejected', chunks }
    }
    left -= step
  }
  return { ok: true, duration: Math.floor(Number(playedSeconds)), chunks }
}
