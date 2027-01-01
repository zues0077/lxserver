/**
 * 酷我音乐（kw）—— 「免费畅听时长」协议层（三本账）
 *
 * 抓包 + 协议实测结论（2026-12-28，账号 186****7266 / loginUid 481289879）：
 *
 * 酷我的「看广告免费听」不是一套账，而是**三家各自记账、互不影响**：
 *
 *   1) freemium        写 /openapi/v1/user/freemium/h5/switches?reqId=<uuid>
 *                      单次 +30 分钟，每日 99 次（第 100 次 code:-1「当日免费次数已用完」）
 *                      读 /openapi/v1/user/freemium/info（remainCount 是总池 999999，不是日限）
 *   2) freeMode cyp    写 /openapi/v1/user/freeMode/h5/switches?loginUid=&srcType=cyp&apiv=1
 *                      单次 +30 分钟，每日 50 次（dayLimit/dayRemain/dayUseTotal）
 *   3) freeMode music  同上但 srcType=music&apiv=3
 *                      单次 30 分钟（2027-01-01 用户在 App 端核对 + info singleTime=1800 确认），
 *                      每日 20 次；但无签第一发实测给 86400（整天）、
 *                      之后再打 singleTime 恒 0 仍扣次数 —— 发放逻辑不稳，默认不用
 *
 * ⚠️ 必须记住的实测事实：
 *   - **h5 写入口无签可写**：不需要 kw_sign、不需要 Cookie、不需要 loginSid / q36 / appuid。
 *     实测最小参数 = query 里 `loginUid` + body `{loginUid, status}` 即可。
 *   - 非 h5 的 `freemium/switches` / `freeMode/switches` 无签一律 403 `code:-1002 miss sign or
 *     timestamp param`（App 真机那条路还额外要广告 adToken），所以**只用 h5 入口**。
 *   - `mediumLowStage/mediumLowKey` 只是 freemium 的用户分层文案字段，**不改单次时长、不改日限**。
 *   - `remainCount`（freemium）与 `dayRemain`（freeMode）是两种东西：前者是总池，后者才是日限余量。
 */

import crypto from 'node:crypto'
import { request, withTimeout, parseCookie } from '../http'

const BASE = 'https://wapi.kuwo.cn/openapi/v1/user'
const UA = 'Dalvik/2.1.0 (Linux; U; Android 10; MI 8 Build/QKQ1.190828.002)'

/** 可用的账本（lane）：freemium 是默认，另两本是 freeMode 的 cyp / music 两套 */
export type KuwoFreeLane = 'freemium' | 'cyp' | 'music'

/** 单次领取的归因结果：exhausted 是「今天领满了」，不是故障 */
export type KuwoFreeReason = 'exhausted' | 'unexpected' | 'http' | 'network' | 'no_uid'

export interface KuwoFreemiumInfo {
  ok: boolean
  /** status=1 表示免费畅听生效中 */
  status: number
  /** 免费时长到期时间（毫秒）；0 = 没有 */
  endTime: number
  /** 总池剩余（999999 起，不是日限） */
  remainCount: number
  /** 累计开通分钟数 */
  monthOpenTotal: number
  singleTime: number
  code?: number
  reason?: KuwoFreeReason
}

export interface KuwoFreeModeInfo {
  ok: boolean
  status: number
  endTime: number
  singleTime: number
  dayLimit: number
  dayRemain: number
  dayUseTotal: number
  useCount: number
  monthOpenTotal: number
  stageKey?: string
  code?: number
  reason?: KuwoFreeReason
}

export interface KuwoFreeClaimResult {
  ok: boolean
  /** 本次到账的分钟数（0 表示这次没给时长） */
  gainedMinutes: number
  singleTime: number
  endTime: number
  dayRemain?: number
  code?: number
  msg?: string
  reason?: KuwoFreeReason
}

/** Cookie 里能取到的酷我 uid（freemium 走 userid，freeMode 走 loginUid，字段名一致即可） */
export function parseUid(cookie: string): string {
  const kv = parseCookie(cookie)
  const uid = kv['userid'] || kv['user_id'] || kv['loginUid'] || kv['uid'] || ''
  return /^\d+$/.test(uid) ? uid : ''
}

function num(v: any, def = 0): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : def
}

function classify(code: number, msg: string): KuwoFreeReason | undefined {
  const text = String(msg || '')
  if (code === 200) return undefined
  if (code === -1 || /次数已用完|已用完|上限/.test(text)) return 'exhausted'
  if (code === -1002 || /miss sign/.test(text)) return 'unexpected'
  return 'unexpected'
}

async function getJson(url: string, label: string): Promise<{ statusCode: number; body: any }> {
  const res = await withTimeout(request(url, {
    headers: { 'User-Agent': UA, Accept: '*/*' },
    timeout: 12000,
  }), 13000, label)
  let body: any = res.body
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch { body = {} }
  }
  return { statusCode: res.statusCode, body: body || {} }
}

async function postJson(url: string, payload: any, label: string): Promise<{ statusCode: number; body: any }> {
  const res = await withTimeout(request(url, {
    method: 'post',
    headers: {
      'User-Agent': UA,
      Accept: '*/*',
      'Content-Type': 'application/json',
    },
    json: payload,
    timeout: 12000,
  }), 13000, label)
  let body: any = res.body
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch { body = {} }
  }
  return { statusCode: res.statusCode, body: body || {} }
}

// ---------------- 读 ----------------

/** 读 freemium 账（30 分钟 × 99 次那套） */
export async function probeFreemium(uid: string): Promise<KuwoFreemiumInfo> {
  const empty: KuwoFreemiumInfo = { ok: false, status: 0, endTime: 0, remainCount: 0, monthOpenTotal: 0, singleTime: 0, reason: 'no_uid' }
  if (!uid) return empty
  try {
    const qs = new URLSearchParams({
      uid,
      loginUid: uid,
      apiversion: '59',
      version: '12.2.8.0',
      apiv: '1',
      srcType: 'cyp',
    }).toString()
    const { statusCode, body } = await getJson(`${BASE}/freemium/info?${qs}`, '酷我 freemium/info')
    const d = body?.data || {}
    const code = num(body?.code, -1)
    if (statusCode !== 200 || code !== 200) {
      return { ...empty, ok: false, code, reason: statusCode !== 200 ? 'http' : 'unexpected' }
    }
    return {
      ok: true,
      code,
      status: num(d.status),
      endTime: num(d.endTime),
      remainCount: num(d.remainCount),
      monthOpenTotal: num(d.monthOpenTotal),
      singleTime: num(d.singleTime),
    }
  } catch {
    return { ...empty, ok: false, reason: 'network' }
  }
}

/** 读 freeMode 账（cyp = 30 分钟 × 50 次，music = 30 分钟 × 20 次） */
export async function probeFreeMode(uid: string, lane: 'cyp' | 'music'): Promise<KuwoFreeModeInfo> {
  const empty: KuwoFreeModeInfo = {
    ok: false, status: 0, endTime: 0, singleTime: 0,
    dayLimit: 0, dayRemain: 0, dayUseTotal: 0, useCount: 0, monthOpenTotal: 0,
  }
  if (!uid) return { ...empty, reason: 'no_uid' }
  try {
    const qs = new URLSearchParams({
      loginUid: uid,
      srcType: lane,
      apiv: lane === 'music' ? '3' : '1',
    }).toString()
    const { statusCode, body } = await getJson(`${BASE}/freeMode/info?${qs}`, `酷我 freeMode/${lane} info`)
    const d = body?.data || {}
    const code = num(body?.code, -1)
    if (statusCode !== 200 || code !== 200) {
      return { ...empty, code, reason: statusCode !== 200 ? 'http' : 'unexpected' }
    }
    return {
      ok: true,
      code,
      status: num(d.status),
      endTime: num(d.endTime),
      singleTime: num(d.singleTime),
      dayLimit: num(d.dayLimit),
      dayRemain: num(d.dayRemain),
      dayUseTotal: num(d.dayUseTotal),
      useCount: num(d.useCount),
      monthOpenTotal: num(d.monthOpenTotal),
      stageKey: d.stageKey ? String(d.stageKey) : undefined,
    }
  } catch {
    return { ...empty, reason: 'network' }
  }
}

// ---------------- 写 ----------------

/** 领一次 freemium（30 分钟） */
export async function claimFreemium(uid: string): Promise<KuwoFreeClaimResult> {
  if (!uid) return { ok: false, gainedMinutes: 0, singleTime: 0, endTime: 0, reason: 'no_uid' }
  try {
    const qs = new URLSearchParams({ reqId: crypto.randomUUID().replace(/-/g, '') }).toString()
    const { statusCode, body } = await postJson(
      `${BASE}/freemium/h5/switches?${qs}`,
      { loginUid: num(uid), status: 1 },
      '酷我 freemium 领取',
    )
    const code = num(body?.code, -1)
    const msg = String(body?.msg || '')
    if (statusCode !== 200) {
      return { ok: false, gainedMinutes: 0, singleTime: 0, endTime: 0, code, msg, reason: 'http' }
    }
    if (code !== 200) {
      return { ok: false, gainedMinutes: 0, singleTime: 0, endTime: 0, code, msg, reason: classify(code, msg) || 'unexpected' }
    }
    const d = body?.data || {}
    return {
      ok: true,
      code,
      msg,
      gainedMinutes: num(d.singleTime),
      singleTime: num(d.singleTime),
      endTime: num(d.endTime),
      dayRemain: d.dayRemain !== undefined ? num(d.dayRemain) : undefined,
    }
  } catch {
    return { ok: false, gainedMinutes: 0, singleTime: 0, endTime: 0, reason: 'network' }
  }
}

/** 领一次 freeMode（cyp / music 均 30 分钟） */
export async function claimFreeMode(uid: string, lane: 'cyp' | 'music'): Promise<KuwoFreeClaimResult> {
  if (!uid) return { ok: false, gainedMinutes: 0, singleTime: 0, endTime: 0, reason: 'no_uid' }
  try {
    const qs = new URLSearchParams({
      loginUid: uid,
      srcType: lane,
      apiv: lane === 'music' ? '3' : '1',
    }).toString()
    const { statusCode, body } = await postJson(
      `${BASE}/freeMode/h5/switches?${qs}`,
      { loginUid: num(uid), status: 1 },
      `酷我 freeMode/${lane} 领取`,
    )
    const code = num(body?.code, -1)
    const msg = String(body?.msg || '')
    if (statusCode !== 200) {
      return { ok: false, gainedMinutes: 0, singleTime: 0, endTime: 0, code, msg, reason: 'http' }
    }
    if (code !== 200) {
      return { ok: false, gainedMinutes: 0, singleTime: 0, endTime: 0, code, msg, reason: classify(code, msg) || 'unexpected' }
    }
    const d = body?.data || {}
    return {
      ok: true,
      code,
      msg,
      gainedMinutes: num(d.singleTime),
      singleTime: num(d.singleTime),
      endTime: num(d.endTime),
      dayRemain: d.dayRemain !== undefined ? num(d.dayRemain) : undefined,
    }
  } catch {
    return { ok: false, gainedMinutes: 0, singleTime: 0, endTime: 0, reason: 'network' }
  }
}

/** 按 lane 统一读 / 写，编排层不必自己分叉 */
export async function probeLane(uid: string, lane: KuwoFreeLane): Promise<{
  ok: boolean
  endTime: number
  singleTime: number
  dayRemain?: number
  dayLimit?: number
  reason?: KuwoFreeReason
}> {
  if (lane === 'freemium') {
    const r = await probeFreemium(uid)
    return { ok: r.ok, endTime: r.endTime, singleTime: r.singleTime, reason: r.reason }
  }
  const r = await probeFreeMode(uid, lane)
  return { ok: r.ok, endTime: r.endTime, singleTime: r.singleTime, dayRemain: r.dayRemain, dayLimit: r.dayLimit, reason: r.reason }
}

export async function claimLane(uid: string, lane: KuwoFreeLane): Promise<KuwoFreeClaimResult> {
  return lane === 'freemium' ? claimFreemium(uid) : claimFreeMode(uid, lane)
}
