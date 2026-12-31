/**
 * 咪咕 AI豆 H5 通道（V005 native 签名器不可用时的降级路径，2026-12-30）。
 *
 * 与 V005 的区别：
 *   - 无需 V005 签名 / ce / 设备指纹，只靠 pacmtoken Cookie + activityId/channel 头；
 *   - 路径与 SDK 通道一致（/act-jbzx/song-task/v2.0、/act-xyhlhythree-public/prize-and-status、
 *     /act-jbzx/member/redeem），但走 H5 头口径，免 native 子进程；
 *   - 仅用于 V005 硬错误降级（签名器缺失、native 输出异常、V005 请求解析失败），
 *     正常路径仍优先 V005（已对拍 18/18 命中）。
 */
import { request, withTimeout, parseCookie } from './http'
import { pickPacmToken } from '../discover/miguListenFreely'
import { pickPacmTokenFromHeaders } from './resolvers/migu'

const BASE = 'https://app.c.nf.migu.cn'
const SONG_TASK_PATH = '/act-jbzx/song-task/v2.0'
const PRIZE_STATUS_PATH = '/act-xyhlhythree-public/prize-and-status'
const REDEEM_PATH = '/act-jbzx/member/redeem'
const TIMEOUT = 10000
const UA = 'Mozilla/5.0 (Linux; U; Android 9; zh-cn; sp1099x Build/PPR1.180610.011) AppleWebKit/533.1 (KHTML, like Gecko) Version/5.0 Mobile Safari/533.1'

function h5Headers(cookie: string, isPost: boolean): Record<string, string> {
  return {
    'User-Agent': UA,
    Cookie: cookie,
    activityId: 'MAC_KF_CBH_JBZX',
    channel: '0146921',
    'location-data': '30.6698676660,104.1229614820',
    Referer: 'https://h5.nf.migu.cn',
    ...(isPost ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
  }
}

function tokenOf(cookie: string): string {
  return pickPacmToken(cookie) || parseCookie(cookie).token || ''
}

export async function callH5(cookie: string, method: 'get' | 'post', path: string, extra?: {
  /** JSON 字符串 body；缺省 post 走 form 口径（x-www-form-urlencoded） */
  jsonBody?: string
}): Promise<{
  statusCode: number
  body: any
  newPacmtoken?: string
}> {
  const res = await withTimeout(request(BASE + path, {
    method,
    timeout: TIMEOUT,
    headers: extra?.jsonBody
      ? { ...h5Headers(cookie, true), 'Content-Type': 'application/json' }
      : h5Headers(cookie, method === 'post'),
    ...(extra?.jsonBody ? { body: extra.jsonBody } : {}),
  }), TIMEOUT, `咪咕 AI豆 H5 ${path}`)
  const newToken = pickPacmTokenFromHeaders(res?.headers)
  console.log(`[平台账号][咪咕][AI豆] H5 降级 ${method} ${path} status=${res?.statusCode} code=${res?.body?.code} info=${res?.body?.info} hasToken=${!!tokenOf(cookie)} 续票=${!!newToken}`)
  return { statusCode: res?.statusCode ?? 0, body: res?.body || {}, newPacmtoken: newToken || undefined }
}
