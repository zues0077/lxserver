/**
 * 酷狗标准版（kg）—— 扫码登录（App token）
 *
 * 与概念版（qrLogin/kugou.ts）不能共用：标准版走 appid=1005 / clientver=22009 / plat=1，
 * 签名盐 OIlwieks28dk2k092lksi2UIkp；概念版那套（1001/3116 + NVPh5oo...）打标准版会 20006。
 * 二维码内容由 /v2/qrcode 的 qrcode_img 解码确认：
 *   https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=1005&qrcode=<key>
 * 手机酷狗扫一扫 + 确认后，/v2/get_userinfo_qrcode 返回 status=4 与 token/userid，
 * 由 qrLogin/index.ts 自动 persistLoginCookie 落库，无需人工合并 Cookie。
 */

import * as crypto from 'node:crypto'
import { request } from '../http'
import { qrDataUrl } from './util'
import type { QrCreateResult, QrCheckResult } from './types'

const SIGN_KEY = 'OIlwieks28dk2k092lksi2UIkp'
const APP_ID = '1005'
const CLIENT_VER = '22009'
const QR_API = 'https://login-user.kugou.com/v2/qrcode'
const CHECK_API = 'https://login-user.kugou.com/v2/get_userinfo_qrcode'
const UA = 'Android9-AndroidPhone-22009-46-0-HistoryUploadProtocol-wifi'
const QRCODE_TXT = 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=1005'

export const TTL_SEC = 300
export const POLL_INTERVAL_MS = 2000

function md5(text: string): string {
  return crypto.createHash('md5').update(text, 'utf-8').digest('hex')
}

function sign(params: Record<string, string>): string {
  const pairs = Object.keys(params).map(k => `${k}=${params[k]}`).sort()
  return md5(SIGN_KEY + pairs.join('') + SIGN_KEY)
}

function deviceMid(guid: string): string {
  return BigInt(`0x${md5(guid)}`).toString(10)
}

function buildQuery(params: Record<string, string>): string {
  const qs = new URLSearchParams(params).toString()
  return `${qs}&signature=${sign(params)}`
}

function headers(mid: string, clienttime: string): Record<string, string> {
  return {
    'User-Agent': UA,
    dfid: '-',
    clienttime,
    mid,
    'kg-tid': '27',
  }
}

export async function create(): Promise<QrCreateResult> {
  const guid = crypto.randomUUID()
  const mid = deviceMid(guid)
  const clienttime = String(Math.floor(Date.now() / 1000))
  const params: Record<string, string> = {
    dfid: '-',
    mid,
    uuid: '-',
    appid: APP_ID,
    clientver: CLIENT_VER,
    clienttime,
    plat: '1',
    type: '1',
    qrcode_txt: QRCODE_TXT,
  }

  const resp = await request<any>(`${QR_API}?${buildQuery(params)}`, {
    headers: headers(mid, clienttime),
    timeout: 12000,
  })
  const body: any = resp.body || {}
  const key = String(body?.data?.qrcode || '').trim()
  if (!key) {
    throw new Error(`酷狗标准版二维码获取失败（status=${body?.status ?? '-'}，error=${(body?.error_code ?? body?.error) || '未知'}）`)
  }

  return {
    state: { key, guid, mid },
    image: await qrDataUrl(`${QRCODE_TXT}&qrcode=${encodeURIComponent(key)}`),
    hint: '打开酷狗音乐 App → 我的 → 扫一扫，扫码后点「确认登录」',
  }
}

export async function check(state: any): Promise<QrCheckResult> {
  const key = String(state?.key || '')
  if (!key) return { status: 'failed', message: '登录会话已失效，请刷新二维码' }

  const mid = String(state?.mid || '')
  const clienttime = String(Math.floor(Date.now() / 1000))
  const params: Record<string, string> = {
    dfid: '-',
    mid,
    uuid: '-',
    appid: APP_ID,
    clientver: CLIENT_VER,
    clienttime,
    plat: '1',
    type: '1',
    qrcode: key,
  }

  const resp = await request<any>(`${CHECK_API}?${buildQuery(params)}`, {
    headers: headers(mid, clienttime),
    timeout: 12000,
  })
  const body: any = resp.body || {}
  const data: any = body.data || {}
  const st = Number(data.status)

  if (st === 4) {
    const token = String(data.token || '').trim()
    const userId = String(data.userid ?? '').trim()
    if (!token || !userId || userId === '0') {
      return { status: 'failed', message: '酷狗返回登录成功，但没有拿到 token，请重试' }
    }
    const cookie = [
      `token=${token}`,
      `t=${token}`,
      `userid=${userId}`,
      `KugooID=${userId}`,
      `mid=${mid}`,
      'dfid=-',
      `KUGOU_API_GUID=${String(state?.guid || '')}`,
      `KUGOU_API_MID=${mid}`,
    ].join('; ')
    return { status: 'success', message: '登录成功', cookie }
  }
  if (st === 2 || st === 3) return { status: 'scanned', message: '已扫码，请在手机上确认登录' }
  if (st === -1 || st === 5 || st === 6) return { status: 'expired', message: '二维码已过期，请刷新' }
  if (st === 0 || st === 1) return { status: 'waiting', message: '等待扫码' }
  return { status: 'failed', message: String(body.error || `酷狗返回异常状态（status=${st}）`) }
}
