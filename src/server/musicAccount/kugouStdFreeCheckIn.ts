/**
 * 酷狗标准版（kg）—— 签到领 2 小时免费听自动任务。
 *
 * 与酷我/咪咕同口径：默认关、账本落盘、详细日志、多号错峰；
 * 唯一闸门：先读 qualification / identity 看是否还有免费时长且今日已签到次数未用完，
 * 有就停；确需领取才发一次 check_in（新盐 NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt 已对拍）。
 */
import fs from 'node:fs'
import path from 'node:path'
import * as store from './store'
import { getMusicAccountDataDir } from './store'
import { probeKugouStdFreeMode, claimKugouStdFreeCheckIn, type KugouStdCheckInResult } from './resolvers/kugouStdFreeMode'

export interface KugouStdCheckInConfig {
  enabled: boolean
  /** 仅当剩余免费听时长 ≤ 这个小时数才签到（0 = 不限；类似概念版 minRemainHours） */
  minRemainHours: number
  /** 自动路径两次领取最短间隔（秒） */
  minGapSeconds: number
  /** 每天几点起跑（0-23） */
  startHour: number
  /** 多账号随机错峰区间（秒） */
  accountGapMinSeconds: number
  accountGapMaxSeconds: number
  /** 每天起跑随机偏移上限（秒）：0=整点；默认 1200=0~20min */
  startJitterMaxSeconds: number
}

function config(): any { return (global as any).lx?.config || {} }
function num(key: string, def: number, min: number, max: number): number {
  const v = Number(config()[key])
  if (!Number.isFinite(v)) return def
  return Math.min(max, Math.max(min, Math.floor(v)))
}

/** 结构化任务日志（单行 JSON） */
function kgTaskLog(event: string, fields: Record<string, unknown> = {}): void {
  console.log(`[任务][酷狗标准版][check_in] ${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}`)
}

export function getKugouStdCheckInConfig(): KugouStdCheckInConfig {
  return {
    enabled: config()['musicAccount.kg.checkIn.enabled'] === true,
    minRemainHours: num('musicAccount.kg.checkIn.minRemainHours', 20, 0, 720),
    minGapSeconds: num('musicAccount.kg.checkIn.minGapSeconds', 300, 30, 3600),
    startHour: num('musicAccount.kg.checkIn.startHour', 8, 0, 23),
    accountGapMinSeconds: num('musicAccount.kg.checkIn.accountGapMinSeconds', 60, 5, 3600),
    accountGapMaxSeconds: num('musicAccount.kg.checkIn.accountGapMaxSeconds', 600, 5, 3600),
    startJitterMaxSeconds: num('musicAccount.kg.checkIn.startJitterMaxSeconds', 1200, 0, 3600),
  }
}

const LEDGER_FILE = 'kugou-std-check-in-ledger.json'
const KEEP_DAYS = 14

export interface KugouStdCheckInEntry {
  at: number
  source: 'manual' | 'schedule'
  ok: boolean
  duration?: number
  alreadyCheckedIn?: boolean
  errorCode?: number
  reason?: string
}

function dayKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function ledgerPath(): string { return path.join(getMusicAccountDataDir(), LEDGER_FILE) }
function readLedger(): any {
  try {
    const p = JSON.parse(fs.readFileSync(ledgerPath(), 'utf-8'))
    return p?.days ? p : { version: 1, days: {} }
  } catch { return { version: 1, days: {} } }
}
function appendEntry(entry: KugouStdCheckInEntry): void {
  const data = readLedger()
  const key = dayKey()
  const day = data.days[key] || { date: key, entries: [], updatedAt: 0 }
  day.entries = Array.isArray(day.entries) ? day.entries : []
  day.entries.push(entry)
  day.updatedAt = Date.now()
  data.days[key] = day
  const keys = Object.keys(data.days).sort()
  for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_DAYS))) delete data.days[k]
  try {
    const tmp = `${ledgerPath()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, ledgerPath())
  } catch (e: any) { console.log(`[平台账号] 酷狗标准版签到账本写入失败（忽略）：${e?.message || e}`) }
}
function todayEntries(): KugouStdCheckInEntry[] { return readLedger().days[dayKey()]?.entries || [] }

export interface KugouStdCheckInState {
  config: KugouStdCheckInConfig
  probe: any
  today: { count: number; okCount: number; entries: KugouStdCheckInEntry[] }
}

export async function getKugouStdCheckInState(): Promise<KugouStdCheckInState> {
  const cfg = getKugouStdCheckInConfig()
  let probe: any = null
  console.log(`[平台账号][酷狗标准版][签到] 读状态入口 enabled=${cfg.enabled} hasAccount=${store.hasAccount('kg')}`)
  if (store.hasAccount('kg')) {
    try {
      probe = await probeKugouStdFreeMode(store.getCookie('kg'))
      const q = probe?.qualification || {}
      const id = probe?.identity || {}
      console.log(
        `[平台账号][酷狗标准版][签到] 资格查询 ok=${q.ok} canShow=${q.canShow} 今日已用=${q.usedTimes}/${q.number} `
        + `单次=${q.seconds}s 阶梯=${Array.isArray(q.steppedDuration) ? q.steppedDuration.length : 0}档 剩余=${q.authLeftSeconds}s `
        + `到期=${id.expiredAt ? new Date(id.expiredAt * 1000).toLocaleString('zh-CN', { hour12: false }) : '-'} error=${q.errorCode}/${id.errorCode}`,
      )
    } catch (e: any) {
      probe = { configured: true, error: e?.message || String(e) }
      console.log(`[平台账号][酷狗标准版][签到] 资格查询异常 ${e?.message || e}`)
    }
  }
  const entries = todayEntries()
  const okCount = entries.filter(e => e.ok).length
  const nextAt = nextTimer ? ((nextTimer as any)._kgStdCheckInAt || null) : null
  console.log(`[平台账号][酷狗标准版][签到] 今日账本 记录=${entries.length} 成功=${okCount} 下次排程=${nextAt ? new Date(nextAt).toLocaleString('zh-CN', { hour12: false }) : '待排程'}`)
  return { config: cfg, probe, today: { count: entries.length, okCount, entries: entries.slice(-20).reverse() } }
}

let inflight = false

export async function claimKugouStdCheckInOnce(opts: { source: 'manual' | 'schedule' }): Promise<KugouStdCheckInResult> {
  const cfg = getKugouStdCheckInConfig()
  console.log(`[平台账号] 酷狗标准版签到｜入口 source=${opts.source} enabled=${cfg.enabled} minRemainHours=${cfg.minRemainHours} minGap=${cfg.minGapSeconds}s`)
  if (!cfg.enabled && opts.source !== 'manual') return { ok: false, message: '总开关未开' }
  if (!store.hasAccount('kg')) return { ok: false, message: '未配置酷狗标准版 App token' }
  if (inflight) return { ok: false, message: '签到进行中' }
  if (opts.source === 'schedule') {
    const last = [...todayEntries()].reverse().find(e => e.source === 'schedule')
    if (last && Date.now() - last.at < cfg.minGapSeconds * 1000) return { ok: false, message: `距上次自动签到不足 ${cfg.minGapSeconds} 秒` }
  }
  inflight = true
  try {
    if (cfg.minRemainHours > 0 && opts.source === 'schedule') {
      const probe = await probeKugouStdFreeMode(store.getCookie('kg'))
      const leftHours = Number(probe?.qualification?.authLeftSeconds || 0) / 3600
      // 双口径日志：资格剩余（闸门口径）与 assets type:1 到期时间（观察口径，暂不参与闸门）
      const assetsType1 = (probe as any)?.assets?.find((a: any) => Number(a?.type) === 1)
      const assetHours = assetsType1?.expired_at ? Math.max(0, (Number(assetsType1.expired_at) - Date.now() / 1000) / 3600) : null
      kgTaskLog('gate_probe', {
        authLeftHours: Number(leftHours.toFixed(2)), assetExpireHours: assetHours === null ? '-' : Number(assetHours.toFixed(2)),
        thresholdHours: cfg.minRemainHours,
      })
      if (leftHours > cfg.minRemainHours) {
        kgTaskLog('gate_skip', { skipped: 'has_permission', authLeftHours: Number(leftHours.toFixed(2)), thresholdHours: cfg.minRemainHours })
        return { ok: false, message: `剩余 ${leftHours.toFixed(1)} 小时，未到签到窗口（≤${cfg.minRemainHours}小时）` }
      }
    }
    kgTaskLog('claim_request', { source: opts.source, salt: 'NVPh…', endpoint: '/ads.service/v1/freemode/check_in' })
    const result = await claimKugouStdFreeCheckIn(store.getCookie('kg'))
    appendEntry({
      at: Date.now(), source: opts.source, ok: result.ok,
      duration: result.duration, alreadyCheckedIn: result.alreadyCheckedIn,
      errorCode: result.errorCode, reason: result.message,
    })
    kgTaskLog('claim_result', { source: opts.source, ok: result.ok, duration: result.duration ?? '-', alreadyCheckedIn: result.alreadyCheckedIn ?? false, errorCode: result.errorCode ?? '-', message: result.message || '-' })
    return result
  } catch (e: any) {
    const msg = e?.message || String(e)
    appendEntry({ at: Date.now(), source: opts.source, ok: false, reason: msg })
    console.log(`[平台账号] 酷狗标准版签到｜异常 ${msg}`)
    return { ok: false, message: msg }
  } finally { inflight = false }
}

let nextTimer: ReturnType<typeof setTimeout> | null = null
function msUntilHour(hour: number, now: Date = new Date()): number {
  const t = new Date(now); t.setHours(hour, 0, 0, 0)
  if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1)
  return t.getTime() - now.getTime()
}
export async function runKugouStdCheckInRound(): Promise<{ accounts: Array<{ id: string; result: KugouStdCheckInResult }> }> {
  const cfg = getKugouStdCheckInConfig()
  const items = store.getCookies('kg')
  const out: Array<{ id: string; result: KugouStdCheckInResult }> = []
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx]
    if (idx > 0 && cfg.accountGapMaxSeconds > cfg.accountGapMinSeconds) {
      const gap = Math.floor(cfg.accountGapMinSeconds + Math.random() * (cfg.accountGapMaxSeconds - cfg.accountGapMinSeconds))
      await new Promise(r => setTimeout(r, gap * 1000))
    }
    console.log(`[平台账号][酷狗标准版][签到] 定时轮 第${idx + 1}/${items.length}个账号 id=${it.id} label=${it.label}`)
    const result = await claimKugouStdCheckInOnce({ source: 'schedule' })
    out.push({ id: it.id, result })
  }
  return { accounts: out }
}
export function scheduleNextKugouStdCheckIn(): void {
  if (nextTimer) { clearTimeout(nextTimer); nextTimer = null }
  const cfg = getKugouStdCheckInConfig()
  if (!cfg.enabled) { console.log('[平台账号] 酷狗标准版签到自动任务已关闭'); return }
  const delay = msUntilHour(cfg.startHour) + Math.floor(Math.random() * cfg.startJitterMaxSeconds) * 1000
  const timer = setTimeout(() => {
    nextTimer = null
    const t0 = Date.now()
    kgTaskLog('round_start', { startHour: cfg.startHour, jitterMaxSeconds: cfg.startJitterMaxSeconds, minRemainHours: cfg.minRemainHours })
    void runKugouStdCheckInRound()
      .then(r => kgTaskLog('round_summary', {
        elapsedMs: Date.now() - t0,
        results: r.accounts.map(a => ({ itemId: a.id, ok: a.result.ok, message: a.result.message || '-' })),
      }))
      .catch(e => kgTaskLog('round_error', { error: e?.message || String(e) }))
      .finally(() => { nextTimer = setTimeout(() => scheduleNextKugouStdCheckIn(), 30 * 60_000); if (nextTimer && typeof nextTimer.unref === 'function') nextTimer.unref() })
  }, delay)
  ;(timer as any)._kgStdCheckInAt = Date.now() + delay
  nextTimer = timer
  if (typeof timer.unref === 'function') timer.unref()
  kgTaskLog('scheduled', { startHour: cfg.startHour, jitterMaxSeconds: cfg.startJitterMaxSeconds, minRemainHours: cfg.minRemainHours })
}
export function rescheduleKugouStdCheckIn(): void { scheduleNextKugouStdCheckIn() }
