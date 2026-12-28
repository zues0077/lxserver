/**
 * 酷狗标准版（kg）—— 免费听时长「免」资格/到期只读监控。
 *
 * 真机 22.0.0 / clientver=22009 抓包交叉互核（2026-12-28，归档 02b_酷狗标准版）：
 *   - POST https://gateway.kugou.com/ads.gateway/v5/task_video/qualification
 *     查询 can_show / number / used_times / seconds / auth_left_seconds / auth_expired_time
 *   - POST https://gateway.kugou.com/freemode/free/identity/v1/qua
 *     查询 assets[].expired_at（免费时长到期时间）
 *   - 签名与 playhistory 完全同口径：md5(SALT + sorted(k=v) + body原文 + SALT)
 *     SALT = OIlwieks28dk2k092lksi2UIkp
 *   - 真发奖端点 ads.service/v1/freemode/check_in（duration=7200）签名尚未对拍通过，
 *     本模块严格只读，绝不发任何领取请求。
 */

import crypto from 'crypto'
import { request } from '../http'

const SIGN_SALT = 'OIlwieks28dk2k092lksi2UIkp'
const APP_ID = 1005
const CLIENT_VER = 22009
const GATEWAY = 'https://gateway.kugou.com'
const QUAL_UA = 'Android9-AndroidPhone-22009-46-0-ting-RewardAd-wifi'
const IDENTITY_UA = 'Android9-AndroidPhone-22009-46-0-VIPInfoIndependFragment#958959317/229606446/661004247/574976954-freemode-wifi'

const QUAL_TASKS = [
  'HomePageIconRedDot', 'pushtips', 'playPagePendant', 'playPageIcon', 'HomepageBanner',
  'CountdownTips', 'playPageDownloadtask', 'playPageRemaintask', 'DetailPageVideotask',
  'DetailPageViewtask', 'startupDialog', 'Surprisetask', 'Limitedtask', 'Specialtask',
  'DetailPageVIPsong', 'NewUserAllDayTask', 'ReleadDialog', 'ReleadDialogSurprisetask',
  'TreasureBoxTask', 'DetailPageLowThresholdTask', 'DetailPageFreeTask', 'Growthfree',
  'DetailPageProcessBar', 'homepageIcon', 'DetailPageDownloadtask', 'DetailPageRemaintask',
  'SevenDayCheckIn', 'Freehomepage', 'AlldayNormal', 'AlldayNormal2', 'AlldayFinish',
  'TreasureTaskBasic', 'DetailPageTreasure',
]
const QUAL_EXTRA_TASKS = [
  'DownloadIncentive', 'ClickIncentive', 'LandingPageIncentive',
  'LandingPageIncentiveZD', 'autoOpenBonus', 'LandingPageBuy', 'LandingPageDP',
]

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

async function kgPost(
  path: string,
  params: Record<string, string | number>,
  bodyStr: string,
  ua: string,
  creds: { token: string; userid: string; mid: string; dfid: string },
): Promise<any> {
  const digest = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('')
  const signature = md5(`${SIGN_SALT}${digest}${bodyStr}${SIGN_SALT}`)
  const qs = Object.keys(params).map(k => `${k}=${params[k]}`).join('&') + `&signature=${signature}`
  const resp = await request(`${GATEWAY}${path}?${qs}`, {
    method: 'post',
    headers: {
      'User-Agent': ua,
      'Content-Type': 'application/json; charset=utf-8',
      'KG-RC': '1',
      'KG-FAKE': creds.userid,
      'KG-FAKE-TYPE': '0,0',
      'KG-FAKE-SUBTYPE': '0,0,0',
      'KG-RF': 'FE794C74E911D139FA19BBC8C84DEBD6',
      'KG-RFB': '0',
    },
    body: bodyStr,
    timeout: 15000,
  })
  return resp.body || {}
}

export interface KugouStdFreeModeState {
  configured: boolean
  qualification?: {
    ok: boolean
    canShow?: number
    number?: number
    usedTimes?: number
    seconds?: number
    authLeftSeconds?: number
    authExpiredTime?: number
    authMode?: number
    extraSeconds?: number
    steppedDuration?: number[]
    errorCode?: number
    message?: string
  }
  identity?: {
    ok: boolean
    expiredAt?: number
    errorCode?: number
    message?: string
  }
}

/** 只读查询酷狗标准版「免」免费听资格（不发任何领取请求） */
export async function probeKugouStdFreeMode(cookie: string): Promise<KugouStdFreeModeState> {
  const c = extractCreds(cookie)
  if (!c.token || !c.userid || !c.mid) return { configured: false }
  const clienttime = Math.floor(Date.now() / 1000)
  const baseParams: Record<string, string | number> = {
    appid: APP_ID,
    clientver: CLIENT_VER,
    clienttime,
    dfid: c.dfid,
    mid: c.mid,
    uuid: '-',
    kugouid: c.userid,
    clienttoken: c.token,
    token: c.token,
    q36: 'afddb5cf86276f8803831aaa10001ff1ac16',
  }
  const qualBody = JSON.stringify({
    tasks_id: QUAL_TASKS,
    extra_tasks_id: QUAL_EXTRA_TASKS,
    plat: 0,
    ability: 511,
  })
  const identityBody = '{}'

  const [qual, identity] = await Promise.all([
    kgPost('/ads.gateway/v5/task_video/qualification', baseParams, qualBody, QUAL_UA, c),
    kgPost('/freemode/free/identity/v1/qua', { ...baseParams, clienttime: String(clienttime) }, identityBody, IDENTITY_UA, c),
  ])

  const qd = qual?.data || {}
  const id = identity?.data || {}
  const qOk = Number(qual?.status) === 1 && Number(qual?.error_code ?? qual?.errcode) === 0
  const iOk = Number(identity?.status ?? identity?.errcode) === 1 && Number(identity?.error_code ?? identity?.errcode) === 0
  return {
    configured: true,
    qualification: {
      ok: qOk,
      canShow: qd.can_show,
      number: qd.number,
      usedTimes: qd.used_times,
      seconds: qd.seconds,
      authLeftSeconds: qd.auth_left_seconds,
      authExpiredTime: qd.auth_expired_time,
      authMode: qd.auth_mode,
      extraSeconds: qd.extra_seconds,
      steppedDuration: Array.isArray(qd.stepped_duration) ? qd.stepped_duration : undefined,
      errorCode: Number(qual?.error_code ?? qual?.errcode),
      message: String(qual?.data?.message || qual?.error || ''),
    },
    identity: {
      ok: iOk,
      expiredAt: Array.isArray(id.assets) && id.assets[0] ? Number(id.assets[0].expired_at) : undefined,
      errorCode: Number(identity?.error_code ?? identity?.errcode),
      message: String(identity?.errmsg || identity?.error || ''),
    },
  }
}
