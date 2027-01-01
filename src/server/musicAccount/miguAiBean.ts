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
import { mgSignV005, mgSignRaw, MIGU_V005_KEY } from './miguSignV005'
import { pickPacmToken } from '../discover/miguListenFreely'
import { pickPacmTokenFromHeaders } from './resolvers/migu'
import { callH5 } from './miguAiBeanH5'

// V005_DEGRADE_MARK：native 签名器硬错误时自动降级到 H5 pacmtoken 通道
function isHardV005Error(e: any): boolean {
  const m = String(e?.message || e || '')
  return /native 签名器缺失|签名输出异常|签名器缺失|v005_native_cli|Python|ENOENT|spawn/i.test(m)
}

const BASE = 'https://app.c.nf.migu.cn'
const SONG_TASK_PATH = '/act-jbzx/song-task/v2.0'
const PRIZE_STATUS_PATH = '/act-xyhlhythree-public/prize-and-status'
const REDEEM_PATH = '/act-jbzx/member/redeem'
const TIER_REWARD_PATH = '/act-jbzx/receive-task-rewards/v2.0'
const IDENTITY_PATH = '/member/api/user/identity/v1.0?userId='
const IDENTITY_BASE = 'https://app.u.nf.migu.cn'
/** 账户 AI 豆总余额（H5 福利中心同款接口，Cookie: pacmtoken，返回 data.availableNum） */
const BALANCE_PATH = '/act-jbzx/ai-bean/query-available'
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

/** 从账号备注名里取完整手机号（只认 11 位大陆手机号，备注成「7266」这类尾号不认） */
export function phoneFromLabel(label?: string): string {
  const digits = String(label || '').replace(/[^\d]/g, '')
  return /^1\d{10}$/.test(digits) ? digits : ''
}

/** 从 Cookie 里拼真机同族的 ce 明文（deviceId 沿用 listen-freely/report 的取值口径） */
export function cePlainOf(cookie: string, uid: string, msisdnHint?: string): string {
  const map = parseCookie(cookie)
  const deviceId = map['migu-device-uuid'] || map.cookieId || map['mgAppH5CookieId'] || '17c201edcad082b3'
  const ip = map.ip || map.client_ip || '192.168.1.177'
  // 上游按 ce 里的手机号归集 AI豆账：手机号对不上（或写成别人的号）就静默返回空数据，
  // 所以必须用**这个账号自己的**完整手机号；拿不到就干脆不带 msisdn 字段（实测按登录票据归属），
  // 绝不能写死成主号手机号 —— 那会让备号永远读成主号的数据。
  const msisdn = phoneFromLabel(msisdnHint) || map.msisdn || map.phone || ''
  const head = `uid=${uid}&ip=${ip}`
  return msisdn ? `${head}&msisdn=${msisdn}&deviceId=${deviceId}` : `${head}&deviceId=${deviceId}`
}

/** 供单测使用的 ce 构造入口 */
export function buildMiguAiBeanCe(cookie: string, uid: string, msisdnHint?: string): string {
  return buildMiguCe(cePlainOf(cookie, uid, msisdnHint))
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
  /** 当日听歌档位已入账的豆数（song-task 口径，**不是**账户余额，0 点重置/领取后清零） */
  aiBeanNum: number
  /** 账户可用的 AI 豆总余额（query-available 的 availableNum，兑换闸门按这个判） */
  availableNum?: number
  currentTaskId: string
  allCompleted: boolean
  tasks: MiguAiBeanTask[]
  uid: string
  newPacmtoken?: string
  channel?: 'v005' | 'h5-pacmtoken'
  error?: string
}

async function callV005Raw(cookie: string, method: 'get' | 'post', path: string, accountUid?: string, msisdnHint?: string): Promise<any> {
  const uid = await resolveMiguReportUid(cookie, accountUid)
  if (!uid) throw new Error('未解析到咪咕 uid，无法调用 AI豆接口')
  const ce = buildMiguCe(cePlainOf(cookie, uid, msisdnHint))
  const timestamp = String(Date.now())
  const sign = mgSignV005(path, ce, timestamp, '')
  console.log(`[平台账号][咪咕][AI豆] V005 请求 ${method} ${path} uid=${uid} ce=${ce.slice(0, 16)}… ts=${timestamp} sign=${sign} hasToken=${!!tokenOf(cookie)}`)
  const res = await withTimeout(request(BASE + path, {
    method,
    timeout: TIMEOUT,
    headers: {
      ...appHeaders(ce, timestamp, sign, tokenOf(cookie), method === 'post'),
      Cookie: cookie,
    },
  }), TIMEOUT, `咪咕 AI豆 ${path}`)
  const newToken = pickPacmTokenFromHeaders(res?.headers)
  console.log(`[平台账号][咪咕][AI豆] V005 响应 ${method} ${path} status=${res?.statusCode} code=${res?.body?.code} info=${res?.body?.info} 续票=${!!newToken}`)
  return { statusCode: res?.statusCode ?? 0, body: res?.body || {}, uid, newPacmtoken: newToken }
}

/** V005 硬错误（签名器缺失/输出异常/解析失败）自动降级 H5 pacmtoken 通道 */
async function callV005(cookie: string, method: 'get' | 'post', path: string, accountUid?: string, msisdnHint?: string): Promise<any> {
  try {
    return { ...(await callV005Raw(cookie, method, path, accountUid, msisdnHint)), channel: 'v005' }
  } catch (e: any) {
    if (!isHardV005Error(e)) throw e
    console.log(`[平台账号][咪咕][AI豆] V005 硬错误，降级 H5 pacmtoken 通道：${e?.message || e}`)
    const h5 = await callH5(cookie, method, path)
    return { ...h5, uid: accountUid || '', channel: 'h5-pacmtoken' }
  }
}

/** 读听歌赚 AI豆任务表（aiBeanNum 是当前攒下的豆数） */
export async function fetchMiguAiBeanTasks(cookie: string, accountUid?: string, msisdnHint?: string): Promise<MiguAiBeanState> {
  try {
    const res = await callV005(cookie, 'get', SONG_TASK_PATH, accountUid, msisdnHint)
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
      channel: res.channel,
    }
  } catch (e: any) {
    return { ok: false, songTime: 0, aiBeanNum: 0, currentTaskId: '', allCompleted: false, tasks: [], uid: '', error: e?.message || String(e) }
  }
}

/** 读账户 AI 豆总余额（H5 福利中心同款：GET /act-jbzx/ai-bean/query-available → data.availableNum）
 *  兑换闸门必须用这个：song-task 的 aiBeanNum 只是当日档位进度，凌晨重置/领完即归零。 */
export async function fetchMiguAiBeanBalance(cookie: string): Promise<{
  ok: boolean
  availableNum: number | null
  error?: string
  newPacmtoken?: string
}> {
  try {
    const res = await callH5(cookie, 'get', BALANCE_PATH)
    const body = res.body || {}
    if (res.statusCode !== 200 || String(body?.code ?? '') !== '000000') {
      return { ok: false, availableNum: null, error: `query-available 返回异常 status=${res.statusCode} code=${body?.code} info=${body?.info}`, newPacmtoken: res.newPacmtoken }
    }
    const n = Number(body?.data?.availableNum)
    return { ok: true, availableNum: Number.isFinite(n) ? n : null, newPacmtoken: res.newPacmtoken }
  } catch (e: any) {
    return { ok: false, availableNum: null, error: e?.message || String(e) }
  }
}

/** 读弹窗奖励状态（newGift=true 表示可兑今日会员） */
export async function fetchMiguPrizeStatus(cookie: string, accountUid?: string, msisdnHint?: string): Promise<any> {
  const res = await callV005(cookie, 'post', PRIZE_STATUS_PATH, accountUid, msisdnHint)
  return { ...res.body, uid: res.uid, newPacmtoken: res.newPacmtoken || undefined, channel: res.channel }
}

/** 读咪咕会员身份到期时间（天籁体验会员）；用于「快到期才兑换」闸门 */
export async function fetchMiguMemberExpire(cookie: string, uid: string, ce: string, token: string): Promise<{
  ok: boolean
  expireTime: number | null
  serviceName: string
  error?: string
}> {
  const path = IDENTITY_PATH + uid
  const ts = String(Date.now())
  // 与 mgSignV005 同口径：signUrl + ce + timestamp + body 拼成字节再签名（原 Python 笔误 .encode 已修）
  const data = Buffer.from(path + ce + ts, 'utf8')
  const sign = mgSignRaw(data, MIGU_V005_KEY)
  const res = await withTimeout(request(IDENTITY_BASE + path, {
    method: 'get',
    timeout: TIMEOUT,
    headers: {
      ...appHeaders(ce, ts, sign, token, false),
      os: 'Android 9',
      Cookie: cookie,
    },
  }), TIMEOUT, '咪咕会员身份')
  const body: any = res?.body || {}
  const services: any[] = Array.isArray(body?.data?.userServices) ? body.data.userServices : []
  const hit = services.find(s => String(s?.serviceName || '').includes('天籁')) || services[0]
  const expireRaw = hit?.expireTime ? String(hit.expireTime) : ''
  // 格式 yyyyMMddHHmmss
  let expireTime: number | null = null
  if (/^\d{14}$/.test(expireRaw)) {
    expireTime = new Date(
      Number(expireRaw.slice(0, 4)), Number(expireRaw.slice(4, 6)) - 1, Number(expireRaw.slice(6, 8)),
      Number(expireRaw.slice(8, 10)), Number(expireRaw.slice(10, 12)), Number(expireRaw.slice(12, 14)),
    ).getTime()
  }
  console.log(`[平台账号][咪咕][AI豆] 会员身份查询 code=${body?.code} service=${hit?.serviceName || '-'} expireRaw=${expireRaw || '-'} expireTime=${expireTime ? new Date(expireTime).toLocaleString('zh-CN', { hour12: false }) : '-'}`)
  return {
    ok: String(body?.code ?? '') === '000000',
    expireTime,
    serviceName: String(hit?.serviceName || ''),
    error: body?.info ? String(body.info) : undefined,
  }
}

export interface MiguAiBeanRedeemResult {
  ok: boolean
  skipped?: 'no_account' | 'no_uid' | 'below_threshold' | 'already_redeemed' | 'has_member' | 'busy'
  prizeName?: string
  prizeId?: string
  prizeLogId?: string
  aiBeanNum?: number
  uid?: string
  channel?: 'v005' | 'h5-pacmtoken'
  error?: string
}

export interface MiguTierClaimItem {
  taskId: string
  name: string
  num: number
  ok: boolean
  code?: string
  detail?: string
}

export interface MiguTierClaimResult {
  ok: boolean
  itemId?: string
  claimed: number
  /** status=1（已达成未领）才领取；0=未达成，2=已领取过，都跳过 */
  skipped?: 'no_account' | 'none_reached'
  items: MiguTierClaimItem[]
  newPacmtoken?: string
  error?: string
}

/**
 * 领取听歌赚豆档位奖励（receive-task-rewards/v2.0，H5 SDK W 函数逐字对拍）。
 * 咪咕档位豆是两段式：挂机刷满档位（SONG_1~7，status=1 已达成未领）→ 奖励躺在任务盒，
 * 必须调本接口才入账。走 H5 头口径（activityId/channel/浏览器 UA），与 query-tasks 同族；
 * V005 通道无必要——纯活动接口，SDK 里就是 H5 发的。
 */
export async function claimMiguTierRewards(opts: {
  cookie: string
  itemId?: string
  msisdnHint?: string
}): Promise<MiguTierClaimResult> {
  const empty: MiguTierClaimResult = { ok: false, claimed: 0, items: [] }
  if (!opts.cookie) return { ...empty, skipped: 'no_account', error: '未配置咪咕账号 Cookie' }
  // 先读任务表：谁 status=1 才领谁；响应可能续票，统一带出
  const task = await fetchMiguAiBeanTasks(opts.cookie, undefined, opts.msisdnHint)
  if (!task.ok) return { ...empty, itemId: opts.itemId, error: `任务表读取失败 ${task.error || ''}` }
  if (task.newPacmtoken) empty.newPacmtoken = task.newPacmtoken
  const targets = task.tasks.filter(t => t.status === 1)
  if (!targets.length) {
    return { ...empty, ok: true, itemId: opts.itemId, skipped: 'none_reached', items: [] }
  }
  const items: MiguTierClaimItem[] = []
  let claimed = 0
  for (const t of targets) {
    try {
      const res = await callH5(opts.cookie, 'post', TIER_REWARD_PATH, { jsonBody: JSON.stringify({ taskId: t.id }) })
      const body: any = res?.body || {}
      const code = String(body.code ?? '')
      const ok = res?.statusCode === 200 && code === '000000'
      if (ok) claimed++
      items.push({ taskId: t.id, name: t.name, num: t.num, ok, code, detail: `status=${res?.statusCode} code=${code} info=${body.info ?? '-'}` })
      console.log(`[平台账号][咪咕][AI豆] 档位豆领取 ${t.id}(${t.name}) num=${t.num} ok=${ok} code=${code} info=${body.info ?? '-'}`)
    } catch (e: any) {
      const msg = e?.message || String(e)
      items.push({ taskId: t.id, name: t.name, num: t.num, ok: false, detail: msg })
      console.log(`[平台账号][咪咕][AI豆] 档位豆领取 ${t.id} 异常：${msg}`)
    }
    // 档位间小错峰（1-3s），7 档全领也只多十几秒
    await new Promise(r => setTimeout(r, 1000 + Math.floor(Math.random() * 2000)))
  }
  return { ok: claimed > 0 || items.every(i => i.ok), claimed, itemId: opts.itemId, items, newPacmtoken: empty.newPacmtoken }
}

let redeemInflight = false

/** 用 AI豆兑换 1 天天籁体验会员（空 body，真签名已对拍） */
export async function redeemMiguAiBean(opts: {
  cookie: string
  accountUid?: string
  /** 该账号自己的完整手机号（取不到时由 ce 省略 msisdn，按登录票据归属） */
  msisdnHint?: string
  minBeans?: number
  /** 会员剩余时长大于这个小时数就不兑换（默认 0 = 不检查，由编排层传 aheadHours） */
  aheadHours?: number
  skipStatusCheck?: boolean
}): Promise<MiguAiBeanRedeemResult> {
  if (redeemInflight) return { ok: false, skipped: 'busy', error: '兑换进行中' }
  redeemInflight = true
  try {
    const uid = await resolveMiguReportUid(opts.cookie, opts.accountUid)
    if (!uid) return { ok: false, skipped: 'no_uid', error: '未解析到咪咕 uid' }
    if (!opts.skipStatusCheck) {
      const task = await fetchMiguAiBeanTasks(opts.cookie, uid, opts.msisdnHint)
      if (!task.ok) {
        console.log(`[平台账号][咪咕][AI豆] 闸门拒绝：任务表读取失败 ${task.error || '-'}`)
        return { ok: false, aiBeanNum: 0, uid, error: task.error || '任务表读取失败' }
      }
      const threshold = Number.isFinite(opts.minBeans) ? Math.max(0, Number(opts.minBeans)) : 5
      // 闸门按账户总余额判（availableNum），不能用 song-task.aiBeanNum——那只是当日档位进度
      const bal = await fetchMiguAiBeanBalance(opts.cookie)
      const beans = bal.ok && bal.availableNum !== null ? bal.availableNum : null
      console.log(`[平台账号][咪咕][AI豆] 余额查询 ok=${bal.ok} availableNum=${beans ?? '-'} 当日进度aiBeanNum=${task.aiBeanNum} error=${bal.error || '-'}`)
      if (beans === null) {
        // 余额读不到时退回当日进度口径，宁可放过闸门也不误报「豆不足」
        console.log(`[平台账号][咪咕][AI豆] 余额接口失败，退回当日进度口径 aiBeanNum=${task.aiBeanNum}`)
      }
      const effBeans = beans === null ? task.aiBeanNum : beans
      if (effBeans < threshold) {
        console.log(`[平台账号][咪咕][AI豆] 闸门拒绝：豆数不足 availableNum=${effBeans} < minBeans=${threshold}`)
        return { ok: false, skipped: 'below_threshold', aiBeanNum: effBeans, uid, error: `当前 ${effBeans} 豆，未达阈值 ${threshold}` }
      }
      console.log(`[平台账号][咪咕][AI豆] 豆数闸通过 availableNum=${effBeans} >= minBeans=${threshold}，查询今日兑换状态`)
      const aheadHours = Number(opts.aheadHours || 0)
      if (aheadHours > 0) {
        const ce = buildMiguCe(cePlainOf(opts.cookie, uid, opts.msisdnHint))
        const identity = await fetchMiguMemberExpire(opts.cookie, uid, ce, tokenOf(opts.cookie))
        const remainMs = identity.expireTime ? identity.expireTime - Date.now() : 0
        const remainHours = remainMs / 3600_000
        if (identity.ok && remainHours > aheadHours) {
          console.log(`[平台账号][咪咕][AI豆] 闸门拒绝：会员仍有效 ${remainHours.toFixed(1)}h > 阈值 ${aheadHours}h，不浪费豆`)
          return { ok: false, skipped: 'has_member', aiBeanNum: task.aiBeanNum, uid, error: `会员剩余 ${remainHours.toFixed(1)} 小时，未到兑换窗口（≤${aheadHours}小时）` }
        }
      }
      const status = await fetchMiguPrizeStatus(opts.cookie, uid, opts.msisdnHint)
      console.log(`[平台账号][咪咕][AI豆] 今日兑换状态 newGift=${status?.data?.newGift} score=${status?.data?.score} code=${status?.code}`)
      if (status?.data?.newGift === false) {
        console.log('[平台账号][咪咕][AI豆] 闸门拒绝：今日会员已兑换')
        return { ok: false, skipped: 'already_redeemed', aiBeanNum: task.aiBeanNum, uid, error: '今日会员已兑换' }
      }
    }
    const res = await callV005(opts.cookie, 'post', REDEEM_PATH, uid, opts.msisdnHint)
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
      channel: res.channel,
    }
  } finally {
    redeemInflight = false
  }
}
