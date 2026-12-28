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
  /** 自动路径两次领取最短间隔（秒） */
  minGapSeconds: number
  /** 每天几点起跑（0-23） */
  startHour: number
  /** 多账号随机错峰区间（秒） */
  accountGapMinSeconds: number
  accountGapMaxSeconds: number
}

function config(): any { return (global as any).lx?.config || {} }
function num(key: string, def: number, min: number, max: number): number {
  const v = Number(config()[key])
  if (!Number.isFinite(v)) return def
  return Math.min(max, Math.max(min, Math.floor(v)))
}

export function getKugouStdCheckInConfig(): KugouStdCheckInConfig {
  return {
    enabled: config()['musicAccount.kg.checkIn.enabled'] === true,
    minGapSeconds: num('musicAccount.kg.checkIn.minGapSeconds', 300, 30, 3600),
    startHour: num('musicAccount.kg.checkIn.startHour', 8, 0, 23),
    accountGapMinSeconds: num('musicAccount.kg.checkIn.accountGapMinSeconds', 60, 5, 3600),
    accountGapMaxSeconds: num('musicAccount.kg.checkIn.accountGapMaxSeconds', 600, 5, 3600),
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
  if (store.hasAccount('kg')) {
    try { probe = await probeKugouStdFreeMode(store.getCookie('kg')) }
    catch (e: any) { probe = { configured: true, error: e?.message || String(e) } }
  }
  const entries = todayEntries()
  return { config: cfg, probe, today: { count: entries.length, okCount: entries.filter(e => e.ok).length, entries: entries.slice(-20).reverse() } }
}

let inflight = false

export async function claimKugouStdCheckInOnce(opts: { source: 'manual' | 'schedule' }): Promise<KugouStdCheckInResult> {
  const cfg = getKugouStdCheckInConfig()
  console.log(`[平台账号] 酷狗标准版签到｜入口 source=${opts.source} enabled=${cfg.enabled} minGap=${cfg.minGapSeconds}s`)
  if (!cfg.enabled && opts.source !== 'manual') return { ok: false, message: '总开关未开' }
  if (!store.hasAccount('kg')) return { ok: false, message: '未配置酷狗标准版 App token' }
  if (inflight) return { ok: false, message: '签到进行中' }
  if (opts.source === 'schedule') {
    const last = [...todayEntries()].reverse().find(e => e.source === 'schedule')
    if (last && Date.now() - last.at < cfg.minGapSeconds * 1000) return { ok: false, message: `距上次自动签到不足 ${cfg.minGapSeconds} 秒` }
  }
  inflight = true
  try {
    const result = await claimKugouStdFreeCheckIn(store.getCookie('kg'))
    appendEntry({
      at: Date.now(), source: opts.source, ok: result.ok,
      duration: result.duration, alreadyCheckedIn: result.alreadyCheckedIn,
      errorCode: result.errorCode, reason: result.message,
    })
    console.log(`[平台账号] 酷狗标准版签到｜${result.ok ? '成功' : '未领'} duration=${result.duration ?? '-'} already=${result.alreadyCheckedIn ?? false} code=${result.errorCode ?? '-'} msg=${result.message || '-'}`)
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
    const result = await claimKugouStdCheckInOnce({ source: 'schedule' })
    out.push({ id: it.id, result })
  }
  return { accounts: out }
}
export function scheduleNextKugouStdCheckIn(): void {
  if (nextTimer) { clearTimeout(nextTimer); nextTimer = null }
  const cfg = getKugouStdCheckInConfig()
  if (!cfg.enabled) { console.log('[平台账号] 酷狗标准版签到自动任务已关闭'); return }
  const delay = msUntilHour(cfg.startHour)
  const timer = setTimeout(() => {
    nextTimer = null
    void runKugouStdCheckInRound().catch(e => console.log(`[平台账号] 酷狗标准版签到轮次出错（忽略）：${e?.message || e}`))
      .finally(() => { nextTimer = setTimeout(() => scheduleNextKugouStdCheckIn(), 30 * 60_000); if (nextTimer && typeof nextTimer.unref === 'function') nextTimer.unref() })
  }, delay)
  ;(timer as any)._kgStdCheckInAt = Date.now() + delay
  nextTimer = timer
  if (typeof timer.unref === 'function') timer.unref()
  console.log(`[平台账号] 酷狗标准版签到已排程：每天 ${String(cfg.startHour).padStart(2, '0')}:00 起`)
}
export function rescheduleKugouStdCheckIn(): void { scheduleNextKugouStdCheckIn() }
