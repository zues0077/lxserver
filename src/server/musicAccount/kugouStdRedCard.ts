/**
 * 酷狗标准版（kg）福利红卡「看视频必领 1 天会员」纯协议领取（taskid=2238 / gift_id=3518）。
 *
 * 实测依据：2027-01-02 测试号 1542743011 真到账豪华 VIP 1 天（vip_type=6），协议见
 * 资料存档 02b_酷狗标准版/kg_redcard_2238.py 与《酷狗福利红卡1天豪华VIP_纯协议全程实录与结论》。
 *
 * 设计（已批准计划）：
 *   三道闸：①本地账本幂等 → ②服务端 task/info 状态闸（权威）→ ③兑换硬闸（exchange_status==1 && is_ok==1，
 *   coins 取服务端 extra_gift.coins 原值）。任何一道命中「已领」即跳过，零写请求。
 *   失败四分型：①已领（静默）②凭据失效（needsRelogin + notify ticket，不重试）
 *              ③风控（立即当日整线熔断 + notify risk）④瞬时未知（重试 1 次/30s，连续 2 账号失败整线停）。
 *   总原则：协议失败绝不降级去做广告任务；submit status=1 但进度不前进 → stalled 停手不重试。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import * as store from './store'
import { notify } from './notify'

const SALT = 'OIlwieks28dk2k092lksi2UIkp' // 标准版 URL 签名盐（appid=1005，勿与概念版混用）
const TASK_ID = 2238
const TICKET_SALT = 't6us8yan^mEtWj7P' // submit 防重放盐（逆向自 dex Ll32/a;->g）
const PAGE_SOURCE = '46' // homeTabHippy
const UA = 'Android14-AndroidPhone-22029-46-0-FW'
const KEEP_DAYS = 14
const LEDGER_FILE = 'kugou-std-redcard-ledger.json'
const CREDENTIAL_CODES = [20017, 20008, 20006]

export interface KugouStdRedCardConfig {
  enabled: boolean
  startHour: number
  jitterMaxSeconds: number
  accountGapMinSeconds: number
  accountGapMaxSeconds: number
  submitIntervalSec: number
}

type RcType = 'credential' | 'risk' | 'semantic' | 'transient'

interface RcError extends Error {
  rcType?: RcType
  rcExtra?: unknown
}

interface Kv {
  [k: string]: string | undefined
  __cookie?: string
}

function config(): any { return (global as any).lx && (global as any).lx.config || {} }
function num(key: string, def: number, min: number, max: number): number {
  const v = Number(config()[key])
  if (!Number.isFinite(v)) return def
  return Math.min(max, Math.max(min, Math.floor(v)))
}

export function getKugouStdRedCardConfig(): KugouStdRedCardConfig {
  const raw = config()['musicAccount.kg.redCard.enabled']
  return {
    enabled: raw === undefined ? true : raw === true, // 默认开（计划定案）
    startHour: num('musicAccount.kg.redCard.startHour', 9, 0, 23), // 错开签到 8:05 / h5Claim 8:00
    jitterMaxSeconds: num('musicAccount.kg.redCard.jitterMaxSeconds', 1800, 0, 3600),
    accountGapMinSeconds: num('musicAccount.kg.redCard.accountGapMinSeconds', 60, 5, 3600),
    accountGapMaxSeconds: num('musicAccount.kg.redCard.accountGapMaxSeconds', 600, 5, 7200),
    submitIntervalSec: num('musicAccount.kg.redCard.submitIntervalSec', 4, 3, 60),
  }
}

function redCardLog(event: string, fields: Record<string, unknown> = {}): void {
  console.log(`[任务][酷狗标准版][red_card_2238] ${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}`)
}
function dayKey(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)) }
function randInt(min: number, max: number): number { return Math.floor(Math.random() * (max - min + 1)) + min }
function md5(s: string): string { return crypto.createHash('md5').update(s, 'utf8').digest('hex') }
function rcFail(type: RcType, msg: string, extra?: unknown): RcError {
  const e = new Error(msg) as RcError
  e.rcType = type
  e.rcExtra = extra
  return e
}

// ---------------- 协议层（移植自 kg_redcard_2238.py，已实测） ----------------
function parseCookie(str: string): Kv {
  const kv: Kv = {}
  for (const seg of String(str || '').split(';')) {
    const i = seg.indexOf('=')
    if (i > 0) kv[seg.slice(0, i).trim()] = seg.slice(i + 1).trim()
  }
  return kv
}

function signedParams(kv: Kv, extra: Record<string, string> | null, bodyStr?: string): Record<string, string> {
  const p: Record<string, string> = Object.assign({
    appid: '1005',
    clientver: '22029',
    dfid: kv.dfid || '-',
    mid: kv.mid || '-',
    uuid: kv.KUGOU_API_GUID || kv.uuid || '-',
    clienttime: String(Math.floor(Date.now() / 1000)),
    token: kv.token || kv.t || '',
    userid: kv.userid || '',
  }, extra || {})
  const qs = Object.keys(p).sort().map(k => `${k}=${p[k]}`).join('')
  p.signature = md5(SALT + qs + (bodyStr || '') + SALT)
  return p
}

function buildQuery(p: Record<string, string>): string {
  return Object.keys(p).map(k => `${encodeURIComponent(k)}=${encodeURIComponent(p[k])}`).join('&')
}

function baseHeaders(kv: Kv): Record<string, string> {
  return {
    'User-Agent': UA,
    'kg-thash': '5d816a0',
    'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
    'Cookie': '',
    'mid': kv.mid || '-',
    'dfid': kv.dfid || '-',
  }
}

async function httpJson(url: string, kv: Kv, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; json: any; text: string }> {
  const h: Record<string, string> = Object.assign(baseHeaders(kv), headers)
  h.Cookie = kv.__cookie || ''
  let res: Response
  try {
    res = await fetch(url, { method, headers: h, body, signal: AbortSignal.timeout(20000) })
  } catch (e: any) {
    throw rcFail('transient', `网络异常: ${e?.message || e}`)
  }
  const text = await res.text()
  if (res.status === 403 || res.status === 429) throw rcFail('risk', `HTTP ${res.status}（风控拦截）`)
  if (res.status >= 500) throw rcFail('transient', `HTTP ${res.status}`)
  let json: any = null
  try { json = JSON.parse(text) } catch { /* 非 JSON 走下面分类 */ }
  if (!json) throw rcFail(/check_risk|riskcontrol|captcha|verify_risk/i.test(text) ? 'risk' : 'transient', `非 JSON 响应 HTTP ${res.status}: ${text.slice(0, 120)}`)
  return { status: res.status, json, text }
}

/** 业务响应四分型：ok / credential / risk / semantic / transient */
function classifyJson(j: any): 'ok' | RcType {
  if (!j) return 'transient'
  if (Number(j.status) === 1) return 'ok'
  const code = Number(j.error_code ?? j.errcode ?? j.code ?? 0)
  const msg = String(j.error || j.message || j.msg || '')
  if (CREDENTIAL_CODES.includes(code) || /未登录|登录失效|请先登录|token失效|token invalid/i.test(msg)) return 'credential'
  if (/风控|安全验证|验证码|check_risk|riskcontrol/i.test(msg)) return 'risk'
  if (code === 20010) return 'semantic' // 已踩过的坑：coins 参数语义变更
  return 'transient'
}

function shortResp(r: { json: any }): string {
  return JSON.stringify(r.json || {}).slice(0, 300)
}

async function getTaskState(kv: Kv): Promise<any> {
  const p = signedParams(kv, {
    taskid: String(TASK_ID), framework: 'hp', appver: '1073',
    target_ver: '3', page_source: PAGE_SOURCE, source: PAGE_SOURCE,
  })
  const r = await httpJson(`https://mstc.kugou.com/musicsymbol/v1/task/info?${buildQuery(p)}`, kv)
  const t = classifyJson(r.json)
  if (t !== 'ok') throw rcFail(t, `task/info 失败: ${shortResp(r)}`)
  return (r.json.data && r.json.data.state) || {}
}

async function submitOnce(kv: Kv): Promise<{ status: number; json: any; text: string }> {
  const ct = Math.floor(Date.now() / 1000)
  const kugouId = kv.KugooID || kv.userid
  const ticket = md5(`${kugouId}${TASK_ID}${ct}${TICKET_SALT}`)
  const bodyObj = { taskid: TASK_ID, show_coins: 1000, user_label: '{}', ticket, framework: 'hp', appver: '1073' }
  const body = JSON.stringify(bodyObj)
  const p = signedParams(kv, { vip_user_type: '0', support_more_count: '1', from: 'client', source: PAGE_SOURCE }, body)
  return httpJson(`https://mstc.kugou.com/musicsymbol/v1/task/submit?${buildQuery(p)}`, kv, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body,
  })
}

async function exchangeGift(kv: Kv, giftId: number, coins: number): Promise<{ status: number; json: any; text: string }> {
  const body = JSON.stringify({ gift_id: giftId, coins, ad_claim: 1, taskid: TASK_ID })
  const p = signedParams(kv, { source: PAGE_SOURCE }, body)
  return httpJson(`https://mstc.kugou.com/musicsymbol/v1/gift/excharge?${buildQuery(p)}`, kv, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body,
  })
}

async function fetchVip(kv: Kv): Promise<any> {
  const p = signedParams(kv, {
    clientappid: '1005', clienttoken: kv.token || kv.t || '', kugouid: kv.userid || '',
    infotype: '2', level_flag: '1', tone_flag: '1', tone_packet: '1',
    nameplate_flag: '1', fancy_flag: '1',
  })
  const r = await httpJson(`https://vip.kugou.com/user/vipinfoV2?${buildQuery(p)}`, kv, {
    headers: { 'KG-TID': '524' },
  })
  const t = classifyJson(r.json)
  if (t !== 'ok') throw rcFail(t, `vipinfoV2 失败: ${shortResp(r)}`)
  return (r.json.data || {})
}

// ---------------- 本地账本（幂等闸①） ----------------
function ledgerPath(): string { return path.join(store.getMusicAccountDataDir(), LEDGER_FILE) }
function readLedger(): { version: number; days: Record<string, { date?: string; entries?: any[]; updatedAt?: number }> } {
  try {
    const p = JSON.parse(fs.readFileSync(ledgerPath(), 'utf-8'))
    return p && p.days ? p : { version: 1, days: {} }
  } catch {
    return { version: 1, days: {} }
  }
}
function appendEntry(itemId: string, entry: Record<string, unknown>): void {
  const data = readLedger()
  const key = dayKey()
  const day: { date?: string; entries?: any[]; updatedAt?: number } = data.days[key] || { date: key, entries: [], updatedAt: 0 }
  day.entries = Array.isArray(day.entries) ? day.entries : []
  day.entries.push(Object.assign({ itemId, at: Date.now() }, entry))
  day.updatedAt = Date.now()
  data.days[key] = day
  const keys = Object.keys(data.days).sort()
  for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_DAYS))) delete data.days[k]
  try {
    const tmp = `${ledgerPath()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, ledgerPath())
  } catch (e: any) {
    redCardLog('ledger_write_fail', { error: e?.message || String(e) })
  }
}
function todayEntries(): any[] { return readLedger().days[dayKey()]?.entries || [] }
function ledgerClaimedToday(itemId: string): boolean {
  return todayEntries().some(e => e.itemId === itemId && (e.result === 'already' || e.result === 'claimed' || e.result === 'already_after_submit'))
}

// ---------------- 熔断（模块内独立实现，按日重置；不改现有文件） ----------------
// ③风控类 → 立即当日整线停（最高优先级）；④连续 2 账号瞬时失败 → 当日停；连续 2 账号凭据失效 → 当日停。
const breaker = { day: '', risk: false, transientFails: 0, credentialFails: 0, reason: '' }
function breakerResetIfNeeded(): void {
  const k = dayKey()
  if (breaker.day !== k) {
    breaker.day = k
    breaker.risk = false
    breaker.transientFails = 0
    breaker.credentialFails = 0
    breaker.reason = ''
  }
}
function breakerBlocked(): boolean {
  breakerResetIfNeeded()
  return breaker.risk || breaker.transientFails >= 2 || breaker.credentialFails >= 2
}
function breakerTrip(kind: 'risk' | 'transient' | 'credential', reason: string): void {
  breakerResetIfNeeded()
  if (kind === 'risk') {
    breaker.risk = true
    breaker.reason = reason
    console.warn(`[平台账号][风控] 酷狗红卡线触发风控，当日整线停手：${reason}`)
    notify('risk', '酷狗红卡线当日停手', `检测到风控信号（${reason.slice(0, 150)}），<br>当日红卡领取已全部停手，次日自动恢复。`)
  } else if (kind === 'transient') {
    breaker.transientFails++
    breaker.reason = reason
    if (breaker.transientFails >= 2) {
      console.warn(`[平台账号][风控] 酷狗红卡线连续 ${breaker.transientFails} 个账号瞬时失败，当日停手：${reason}`)
      notify('risk', '酷狗红卡线当日停手', `连续 ${breaker.transientFails} 个账号瞬时/未知失败（${reason.slice(0, 150)}），<br>疑似服务端变更，当日停手，次日自动恢复。`)
    }
  } else if (kind === 'credential') {
    breaker.credentialFails++
    breaker.reason = reason
    if (breaker.credentialFails >= 2) {
      console.warn(`[平台账号] 酷狗红卡线连续 ${breaker.credentialFails} 个账号凭据失效，当日停手`)
      notify('risk', '酷狗红卡线当日停手', `连续 ${breaker.credentialFails} 个账号 token 失效，当日停手防 hammering，次日自动恢复；请重新扫码登录。`)
    }
  }
}
function breakerRecordSuccess(): void {
  breakerResetIfNeeded()
  breaker.transientFails = 0
  breaker.credentialFails = 0
}

// ---------------- 单账号领取编排（三道闸 + 四类分型） ----------------
async function claimForAccount(itemId: string, cookie: string, source: string): Promise<any> {
  const cfg = getKugouStdRedCardConfig()
  const kv = parseCookie(cookie)
  kv.__cookie = cookie
  if (!kv.userid || !kv.token) {
    breakerTrip('credential', `账号 ${itemId} cookie 缺 userid/token`)
    appendEntry(itemId, { source, result: 'credential', reason: 'cookie 缺 userid/token' })
    notify('ticket', '酷狗红卡账号需重新登录', `账号 ${itemId} 的 cookie 缺少 userid/token，<br>请在面板重新扫码登录。`)
    return { itemId, ok: false, result: 'credential', message: 'cookie 缺 userid/token' }
  }
  // 闸①：本地账本
  if (ledgerClaimedToday(itemId)) {
    redCardLog('skip_ledger', { itemId })
    return { itemId, ok: true, result: 'already', message: '账本记录今日已领' }
  }
  // 闸②：服务端状态（权威，只读 task/info）
  let st: any
  try {
    st = await getTaskState(kv)
  } catch (e: any) {
    return await classifyFailure(itemId, source, e, 'task/info')
  }
  const awards = st.awards || []
  if (awards.length < 5) {
    appendEntry(itemId, { source, result: 'failed', stage: 'query', reason: 'awards 不足 5 档' })
    breakerTrip('transient', `账号 ${itemId} task/info awards 不足 5 档（服务端结构变更）`)
    return { itemId, ok: false, result: 'failed', message: 'awards 不足 5 档' }
  }
  const eg = awards[4].extra_gift || {}
  if (eg.exchange_status === 2 || (eg.today_exchange_count || 0) >= 1) {
    // 今日已领：只读核实 VIP 后静默记账，零写请求
    let vip: any = {}
    try { vip = await fetchVip(kv) } catch { /* 核实失败不影响 already 判定 */ }
    appendEntry(itemId, { source, result: 'already', done_count: st.done_count, vip_end_time: vip.vip_end_time })
    breakerRecordSuccess()
    redCardLog('skip_already', { itemId, done_count: st.done_count, vip_end_time: vip.vip_end_time })
    return { itemId, ok: true, result: 'already', done_count: st.done_count, is_vip: vip.is_vip, vip_end_time: vip.vip_end_time }
  }
  // 半程兼容：5 档全满且解锁待兑换 → 跳过 submit 直接补兑换；done_count 1~4 → 只补剩余档
  let done = st.done_count || 0
  while (done < 5) {
    await sleep(cfg.submitIntervalSec * 1000 + randInt(0, 1500)) // 4s+抖动，串行
    let sub: { json: any }
    try {
      sub = await submitOnce(kv)
    } catch (e: any) {
      return await classifyFailure(itemId, source, e, 'submit')
    }
    const t = classifyJson(sub.json)
    if (t === 'risk' || t === 'credential') {
      await classifyFailure(itemId, source, rcFail(t, `submit: ${shortResp(sub)}`), 'submit')
      return { itemId, ok: false, result: t, message: `submit ${t}` }
    }
    if (t !== 'ok') {
      // 业务拒绝：可能已完成/参数变更，转入兑换检查分支由下方重读兜底；先记原始响应
      redCardLog('submit_non_ok', { itemId, resp: shortResp(sub) })
      appendEntry(itemId, { source, result: 'failed', stage: 'submit', reason: shortResp(sub) })
      breakerTrip('transient', `账号 ${itemId} submit 被拒: ${shortResp(sub)}`)
      return { itemId, ok: false, result: 'failed', message: `submit 被拒: ${shortResp(sub)}` }
    }
    const newState = sub.json.data && sub.json.data.state
    const nextDone = newState?.done_count
    if (typeof nextDone === 'number' && nextDone > done) {
      done = nextDone
    } else {
      // status=1 但进度不前进 → stalled：服务端行为变了，停手不重试
      appendEntry(itemId, { source, result: 'stalled', stage: 'submit', done_count: done })
      breakerTrip('transient', `账号 ${itemId} submit 进度停滞（status=1 但 done_count 不变）`)
      redCardLog('stalled', { itemId, done_count: done })
      return { itemId, ok: false, result: 'stalled', message: 'submit 进度停滞，已停手' }
    }
  }
  // 兑换前重读（权威 coins / exchange_status）
  await sleep(1000)
  try {
    st = await getTaskState(kv)
  } catch (e: any) {
    return await classifyFailure(itemId, source, e, 'requery')
  }
  const eg2 = (st.awards || [])[4]?.extra_gift || {}
  if (eg2.exchange_status === 2) {
    let vip: any = {}
    try { vip = await fetchVip(kv) } catch { /* 忽略 */ }
    appendEntry(itemId, { source, result: 'already_after_submit', vip_end_time: vip.vip_end_time })
    breakerRecordSuccess()
    return { itemId, ok: true, result: 'already_after_submit', vip_end_time: vip.vip_end_time }
  }
  // 闸③：兑换硬闸（防误扣；coins 取服务端原值，绝不硬编码）
  if (eg2.exchange_status !== 1 || eg2.is_ok !== 1) {
    appendEntry(itemId, { source, result: 'failed', stage: 'pre_exchange_check', extra_gift: eg2 })
    breakerTrip('transient', `账号 ${itemId} 兑换前置条件不满足（exchange_status=${eg2.exchange_status}, is_ok=${eg2.is_ok}）`)
    return { itemId, ok: false, result: 'failed', message: '兑换前置条件不满足，已停手' }
  }
  let ex: { json: any }
  try {
    ex = await exchangeGift(kv, eg2.gift_id, eg2.coins)
  } catch (e: any) {
    return await classifyFailure(itemId, source, e, 'excharge')
  }
  if (classifyJson(ex.json) !== 'ok') {
    const code = Number(ex.json?.error_code ?? ex.json?.errcode ?? 0)
    appendEntry(itemId, { source, result: 'failed', stage: 'excharge', resp: shortResp(ex) })
    if (code === 20010) {
      // 我们踩过的坑：coins 语义变更 → 单独告警为服务端语义变更，需人工看
      notify('risk', '酷狗红卡兑换参数语义变更', `excharge 返回 20010 参数错误 - coins（账号 ${itemId}），<br>疑似服务端 coins 语义再次变更，当日该账号已停手，请人工核查。`)
      breaker.risk = true
      breaker.reason = 'excharge 20010 coins 语义变更'
    } else {
      breakerTrip('transient', `账号 ${itemId} excharge 失败: ${shortResp(ex)}`)
    }
    return { itemId, ok: false, result: 'failed', message: `excharge 失败: ${shortResp(ex)}` }
  }
  // 到账核实（只读 vipinfoV2；查不到只告警，绝不重试兑换）
  await sleep(1000)
  let vip: any
  try {
    vip = await fetchVip(kv)
  } catch (e: any) {
    appendEntry(itemId, { source, result: 'unverified', order_no: ex.json?.data?.order_no, reason: e?.message || String(e) })
    notify('risk', '酷狗红卡已兑换但核实失败', `账号 ${itemId} 兑换成功（order_no=${ex.json?.data?.order_no}），但 vipinfoV2 核实失败：${(e?.message || e).slice(0, 150)}<br>不会重试兑换，请人工确认会员是否到账。`)
    return { itemId, ok: true, result: 'unverified', order_no: ex.json?.data?.order_no, message: '兑换成功但核实失败' }
  }
  if (vip.is_vip !== 1) {
    appendEntry(itemId, { source, result: 'unverified', order_no: ex.json?.data?.order_no, is_vip: vip.is_vip })
    notify('risk', '酷狗红卡已兑换但未查到会员', `账号 ${itemId} 兑换成功（order_no=${ex.json?.data?.order_no}），vipinfoV2 返回 is_vip=${vip.is_vip}，<br>不会重试兑换，请人工核查。`)
    return { itemId, ok: true, result: 'unverified', order_no: ex.json?.data?.order_no, is_vip: vip.is_vip }
  }
  appendEntry(itemId, {
    source, result: 'claimed', order_no: ex.json?.data?.order_no,
    vip_type: vip.vip_type, vip_begin_time: vip.vip_begin_time, vip_end_time: vip.vip_end_time,
  })
  breakerRecordSuccess()
  redCardLog('claimed', { itemId, order_no: ex.json?.data?.order_no, vip_end_time: vip.vip_end_time })
  return {
    itemId, ok: true, result: 'claimed', order_no: ex.json?.data?.order_no,
    is_vip: vip.is_vip, vip_type: vip.vip_type,
    vip_begin_time: vip.vip_begin_time, vip_end_time: vip.vip_end_time,
  }
}

/** 失败四分型统一入口：②凭据 ③风控 ④瞬时（重试 1 次/30s） */
async function classifyFailure(itemId: string, source: string, err: RcError, stage: string): Promise<any> {
  const type: RcType = err?.rcType || 'transient'
  const msg = err?.message || String(err)
  if (type === 'credential') {
    appendEntry(itemId, { source, result: 'credential', stage, reason: msg })
    breakerTrip('credential', `账号 ${itemId} ${stage}: ${msg}`)
    notify('ticket', '酷狗红卡账号需重新登录', `账号 ${itemId} 在 ${stage} 时 token 失效，<br>已跳过该账号，请重新扫码登录。`)
    return { itemId, ok: false, result: 'credential', message: msg }
  }
  if (type === 'risk') {
    appendEntry(itemId, { source, result: 'risk', stage, reason: msg })
    breakerTrip('risk', `账号 ${itemId} ${stage}: ${msg}`) // 立即当日整线停
    return { itemId, ok: false, result: 'risk', message: msg }
  }
  if (type === 'semantic') {
    appendEntry(itemId, { source, result: 'failed', stage, reason: msg })
    breakerTrip('transient', `账号 ${itemId} ${stage}: ${msg}`)
    return { itemId, ok: false, result: 'failed', message: msg }
  }
  // transient：重试 1 次（30s 后）
  redCardLog('transient_retry', { itemId, stage, reason: msg })
  await sleep(30_000)
  try {
    // 重试仅限只读阶段（task/info/requery/vipinfoV2）；写阶段不重试
    if (stage === 'task/info' || stage === 'requery') {
      const kv = parseCookie(store.getCookieOf('kg', itemId) || '')
      await getTaskState(kv)
      breakerRecordSuccess()
      return { itemId, ok: true, result: 'recovered', message: '重试成功' }
    }
  } catch (e2: any) {
    appendEntry(itemId, { source, result: 'failed', stage, reason: e2?.message || String(e2) })
    breakerTrip('transient', `账号 ${itemId} ${stage} 重试仍失败: ${e2?.message || e2}`)
    return { itemId, ok: false, result: 'failed', message: `${msg}（重试仍失败）` }
  }
  appendEntry(itemId, { source, result: 'failed', stage, reason: msg })
  breakerTrip('transient', `账号 ${itemId} ${stage}: ${msg}`)
  return { itemId, ok: false, result: 'failed', message: msg }
}

// ---------------- 多账号编排（串行 + 账号间随机错峰） ----------------
let inflight = false
export async function claimKugouStdRedCardOnce(opts: { source?: string; itemId?: string } = {}): Promise<any> {
  const cfg = getKugouStdRedCardConfig()
  const source = opts.source || 'manual'
  redCardLog('entry', { source, enabled: cfg.enabled, itemId: opts.itemId || '-' })
  if (!cfg.enabled && source !== 'manual') return { ok: false, message: '总开关未开' }
  if (!store.hasAccount('kg')) return { ok: false, message: '未配置酷狗标准版账号' }
  if (inflight) return { ok: false, message: '红卡领取进行中' }
  if (breakerBlocked()) return { ok: false, message: `当日红卡线已熔断（${breaker.reason}），跳过` }
  inflight = true
  try {
    // 手动指定单账号（面板「立即领取」按钮）
    if (opts.itemId) {
      const cookie = store.getCookieOf('kg', opts.itemId)
      if (!cookie) return { ok: false, message: `账号 ${opts.itemId} 不存在或无 cookie` }
      const r = await claimForAccount(opts.itemId, cookie, source)
      return { ok: r.ok, message: r.message || r.result, results: [r] }
    }
    const list = store.getCookies('kg')
    if (!list.length) return { ok: false, message: '酷狗标准版无可解密账号' }
    const results: any[] = []
    for (let i = 0; i < list.length; i++) {
      if (breakerBlocked()) {
        redCardLog('round_break', { reason: breaker.reason, done: results.length, total: list.length })
        break
      }
      const acc: any = list[i]
      const r = await claimForAccount(acc.id, acc.cookie, source)
      results.push(r)
      if (i < list.length - 1) {
        const gap = randInt(cfg.accountGapMinSeconds, cfg.accountGapMaxSeconds) * 1000
        redCardLog('account_gap', { seconds: Math.round(gap / 1000), next: list[i + 1].id })
        await sleep(gap)
      }
    }
    const okCount = results.filter(r => r.ok).length
    redCardLog('round_done', { source, total: list.length, ok: okCount, breaker: breaker.reason || '-' })
    return { ok: okCount > 0, message: `完成 ${results.length}/${list.length}，成功 ${okCount}`, results }
  } finally {
    inflight = false
  }
}

export async function runKugouStdRedCardRound(): Promise<any> {
  return claimKugouStdRedCardOnce({ source: 'schedule' })
}

// ---------------- 定时轮（形状对齐 kugouStdH5Claim.scheduleNext） ----------------
let nextTimer: (NodeJS.Timeout & { _kgStdRedCardAt?: number }) | null = null
function msUntilHour(hour: number, now = new Date()): number {
  const t = new Date(now)
  t.setHours(hour, 0, 0, 0)
  if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1)
  return t.getTime() - now.getTime()
}

export function scheduleNextKugouStdRedCard(): void {
  if (nextTimer) {
    clearTimeout(nextTimer)
    nextTimer = null
  }
  const cfg = getKugouStdRedCardConfig()
  if (!cfg.enabled) {
    console.log('[平台账号] 酷狗标准版红卡 2238 自动任务已关闭')
    return
  }
  const delay = msUntilHour(cfg.startHour) + Math.floor(Math.random() * cfg.jitterMaxSeconds) * 1000
  const timer = setTimeout(() => {
    nextTimer = null
    void runKugouStdRedCardRound()
      .catch(e => redCardLog('round_error', { error: e?.message || String(e) }))
      .finally(() => {
        nextTimer = setTimeout(() => scheduleNextKugouStdRedCard(), 30 * 60_000)
        if (nextTimer && typeof nextTimer.unref === 'function') nextTimer.unref()
      })
  }, delay) as NodeJS.Timeout & { _kgStdRedCardAt?: number }
  timer._kgStdRedCardAt = Date.now() + delay
  nextTimer = timer
  if (typeof timer.unref === 'function') timer.unref()
  redCardLog('scheduled', { startHour: cfg.startHour, delayMinutes: Math.round(delay / 60000) })
}

export function rescheduleKugouStdRedCard(): void { scheduleNextKugouStdRedCard() }

/** 只读状态：本地账本 + 熔断 + 逐号只读 task/info 核实；全程零写请求、不写账本 */
export async function getKugouStdRedCardState(): Promise<any> {
  const cfg = getKugouStdRedCardConfig()
  breakerResetIfNeeded()
  const entries = todayEntries()
  const accounts: any[] = []
  if (store.hasAccount('kg')) {
    for (const acc of store.getCookies('kg') as any[]) {
      const row: any = {
        itemId: acc.id, label: acc.label, primary: acc.primary,
        claimedToday: ledgerClaimedToday(acc.id),
        task: null, vip: null, error: null,
      }
      try {
        const kv = parseCookie(acc.cookie)
        kv.__cookie = acc.cookie
        const st = await getTaskState(kv)
        const eg = ((st.awards || [])[4] || {}).extra_gift || {}
        row.task = { done_count: st.done_count, exchange_status: eg.exchange_status, today_exchange_count: eg.today_exchange_count }
        try {
          const vip = await fetchVip(kv)
          row.vip = { is_vip: vip.is_vip, vip_type: vip.vip_type, vip_end_time: vip.vip_end_time }
        } catch (e: any) {
          row.vip = { error: e?.message || String(e) }
        }
      } catch (e: any) {
        row.error = e?.message || String(e)
      }
      accounts.push(row)
    }
  }
  return {
    config: cfg,
    breaker: { tripped: breakerBlocked(), risk: breaker.risk, transientFails: breaker.transientFails, credentialFails: breaker.credentialFails, reason: breaker.reason },
    today: { count: entries.length, entries: entries.slice(-20).reverse() },
    accounts,
  }
}
