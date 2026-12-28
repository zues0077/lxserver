/**
 * 咪咕音乐 AI豆兑换（2026-12-28 真机 8.11.2 + 容器内 V005 native 逐字节对拍）。
 *
 * 实证链路（app.c.nf.migu.cn，V005 签名，单斜杠 path）：
 *   GET  /act-jbzx/song-task/v2.0        → aiBeanNum + 7 档听歌赚豆任务
 *   POST /act-xyhlhythree-public/prize-and-status → newGift / score
 *   POST /act-jbzx/member/redeem         → 空 body，兑「咪咕音乐1天天籁体验会员」
 *
 * 关键口径：
 *   - sign = mgSignV005(<url path>, ce, timestamp, '')，path 必须单斜杠，
 *     实测 '/act-jbzx/member/redeem' 命中 D52452530C824316AC9E69E2D1EC496E。
 *   - ce 明文 `uid=<userId>&ip=<ip>&msisdn=<phone>&deviceId=<deviceId>` 按
 *     ccTWaprX2aWmTIgA 周期字节加后大写 hex；上游按 ce 里的 uid 归集，
 *     故必须走 resolveMiguReportUid 实时查当前登录态的真实 uid。
 *   - token 请求头是咪咕登录态票据（真机 1228 兑换抓包非空）；
 *     没有时从 Cookie 的 pacmtoken 兜底，避免无票裸打。
 */
import { request, withTimeout, parseCookie } from './http'
import { buildMiguCe, resolveMiguReportUid } from './miguListenFreelyReport'
import { mgSignV005 } from './miguSignV005'
import { pickPacmToken } from '../discover/miguListenFreely'
import { pickPacmTokenFromHeaders } from './resolvers/migu'

const BASE = 'https://app.c.nf.migu.cn'
const SONG_TASK_PATH = '/act-jbzx/song-task/v2.0'
const PRIZE_STATUS_PATH = '/act-xyhlhythree-public/prize-and-status'
const REDEEM_PATH = '/act-jbzx/member/redeem'
const TIMEOUT = 10000
const UA = 'Mozilla/5.0 (Linux; U; Android 9; zh-cn; sp1099x Build/PPR1.180610.011) AppleWebKit/533.1 (KHTML, like Gecko) Version/5.0 Mobile Safari/533.1'

/** 真机抓包里的固定头部口径（与 listen-freely/report 同族） */
function appHeaders(ce: string, timestamp: string, sign: string, token: string, isPost: boolean): Record<string, string> {
  return {
    'User-Agent': UA,
    'mgm-user-agent': 'sp1099x',
    channel: '0147151',
    language: 'Chinese',
    ua: 'Android_migu',
    mode: 'android',
    appId: 'music',
    brand: 'sp1099x',
    recommendstatus: '1',
    version: '8.11.2',
    'mgm-network-type': '04',
    'mgm-network-operators': '01',
    'mgm-network-standard': '01',
    platform: 'sp1099x',
    userlevel: '0',
    osVersion: 'Android 9',
    pkgName: 'cmccwm.mobilemusic',
    verify: 'verify',
    logId: timestamp,
    os: 'Android',
    buildId: '20261218165304',
    randomsessionkey: '000000',
    ce,
    signversion: 'V005',
    timestamp,
    sign,
    token,
    ...(isPost ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
  }
}

/** 从 Cookie 里拼真机同族的 ce 明文（deviceId 沿用 listen-freely/report 的取值口径） */
function cePlainOf(cookie: string, uid: string): string {
  const map = parseCookie(cookie)
  const deviceId = map['migu-device-uuid'] || map.cookieId || map['mgAppH5CookieId'] || '17c201edcad082b3'
  const ip = map.ip || map.client_ip || '192.168.1.177'
  const msisdn = map.msisdn || map.phone || '18698096390'
  return `uid=${uid}&ip=${ip}&msisdn=${msisdn}&deviceId=${deviceId}`
}

function tokenOf(cookie: string): string {
  return pickPacmToken(cookie) || parseCookie(cookie).token || ''
}

export interface MiguAiBeanTask {
  id: string
  name: string
  num: number
  needTime: number
  showTime: number
  status: number
}

export interface MiguAiBeanState {
  ok: boolean
  songTime: number
  aiBeanNum: number
  currentTaskId: string
  allCompleted: boolean
  tasks: MiguAiBeanTask[]
  uid: string
  newPacmtoken?: string
  error?: string
}

async function callV005(cookie: string, method: 'get' | 'post', path: string, accountUid?: string): Promise<any> {
  const uid = await resolveMiguReportUid(cookie, accountUid)
  if (!uid) throw new Error('未解析到咪咕 uid，无法调用 AI豆接口')
  const ce = buildMiguCe(cePlainOf(cookie, uid))
  const timestamp = String(Date.now())
  const sign = mgSignV005(path, ce, timestamp, '')
  const res = await withTimeout(request(BASE + path, {
    method,
    timeout: TIMEOUT,
    headers: {
      ...appHeaders(ce, timestamp, sign, tokenOf(cookie), method === 'post'),
      Cookie: cookie,
    },
  }), TIMEOUT, `咪咕 AI豆 ${path}`)
  const newToken = pickPacmTokenFromHeaders(res?.headers)
  return { statusCode: res?.statusCode ?? 0, body: res?.body || {}, uid, newPacmtoken: newToken }
}

/** 读听歌赚 AI豆任务表（aiBeanNum 是当前攒下的豆数） */
export async function fetchMiguAiBeanTasks(cookie: string, accountUid?: string): Promise<MiguAiBeanState> {
  try {
    const res = await callV005(cookie, 'get', SONG_TASK_PATH, accountUid)
    const body = res.body
    if (res.statusCode !== 200 || String(body?.code ?? '') !== '000000') {
      return {
        ok: false, songTime: 0, aiBeanNum: 0, currentTaskId: '', allCompleted: false,
        tasks: [], uid: res.uid, error: `song-task 返回异常 status=${res.statusCode} code=${body?.code} info=${body?.info}`,
      }
    }
    const d = body.data || {}
    return {
      ok: true,
      songTime: Number(d.songTime || 0),
      aiBeanNum: Number(d.aiBeanNum || 0),
      currentTaskId: String(d.currentTaskId || ''),
      allCompleted: !!d.allCompleted,
      tasks: Array.isArray(d.tasks) ? d.tasks.map((t: any) => ({
        id: String(t?.id || ''),
        name: String(t?.name || ''),
        num: Number(t?.num || 0),
        needTime: Number(t?.needTime || 0),
        showTime: Number(t?.showTime || 0),
        status: Number(t?.status || 0),
      })) : [],
      uid: res.uid,
      newPacmtoken: res.newPacmtoken || undefined,
    }
  } catch (e: any) {
    return { ok: false, songTime: 0, aiBeanNum: 0, currentTaskId: '', allCompleted: false, tasks: [], uid: '', error: e?.message || String(e) }
  }
}

/** 读弹窗奖励状态（newGift=true 表示可兑今日会员） */
export async function fetchMiguPrizeStatus(cookie: string, accountUid?: string): Promise<any> {
  const res = await callV005(cookie, 'post', PRIZE_STATUS_PATH, accountUid)
  return { ...res.body, uid: res.uid, newPacmtoken: res.newPacmtoken || undefined }
}

export interface MiguAiBeanRedeemResult {
  ok: boolean
  skipped?: 'no_account' | 'no_uid' | 'below_threshold' | 'already_redeemed' | 'busy'
  prizeName?: string
  prizeId?: string
  prizeLogId?: string
  aiBeanNum?: number
  uid?: string
  error?: string
}

let redeemInflight = false

/** 用 AI豆兑换 1 天天籁体验会员（空 body，真签名已对拍） */
export async function redeemMiguAiBean(opts: {
  cookie: string
  accountUid?: string
  minBeans?: number
  skipStatusCheck?: boolean
}): Promise<MiguAiBeanRedeemResult> {
  if (redeemInflight) return { ok: false, skipped: 'busy', error: '兑换进行中' }
  redeemInflight = true
  try {
    const uid = await resolveMiguReportUid(opts.cookie, opts.accountUid)
    if (!uid) return { ok: false, skipped: 'no_uid', error: '未解析到咪咕 uid' }
    if (!opts.skipStatusCheck) {
      const task = await fetchMiguAiBeanTasks(opts.cookie, uid)
      if (!task.ok) return { ok: false, aiBeanNum: 0, uid, error: task.error || '任务表读取失败' }
      const threshold = Number.isFinite(opts.minBeans) ? Math.max(0, Number(opts.minBeans)) : 5
      if (task.aiBeanNum < threshold) {
        return { ok: false, skipped: 'below_threshold', aiBeanNum: task.aiBeanNum, uid, error: `当前 ${task.aiBeanNum} 豆，未达阈值 ${threshold}` }
      }
      const status = await fetchMiguPrizeStatus(opts.cookie, uid)
      if (status?.data?.newGift === false) {
        return { ok: false, skipped: 'already_redeemed', aiBeanNum: task.aiBeanNum, uid, error: '今日会员已兑换' }
      }
    }
    const res = await callV005(opts.cookie, 'post', REDEEM_PATH, uid)
    const body = res.body
    if (res.statusCode !== 200 || String(body?.code ?? '') !== '000000') {
      return { ok: false, aiBeanNum: undefined, uid, error: `redeem 返回异常 status=${res.statusCode} code=${body?.code} info=${body?.info}` }
    }
    const d = body.data || {}
    return {
      ok: true,
      prizeName: String(d.prizeName || ''),
      prizeId: String(d.prizeId || ''),
      prizeLogId: String(d.prizeLogId || ''),
      uid,
    }
  } finally {
    redeemInflight = false
  }
}
