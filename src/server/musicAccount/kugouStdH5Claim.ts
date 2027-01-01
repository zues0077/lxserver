/**
 * 酷狗标准版（kg）—— 免听积分档位领奖（freemode H5 battle_pass_level）编排层。
 *
 * 与签到（check_in，2h）互补：签到之外，battle_pass 积分档位还能领 10 分钟 / 1 小时等免费听时长，
 * 这是「上限突破 2h」的那条路。协议签名见 resolvers/kugouStdH5Act.ts。
 *
 * 规则（对齐酷我/咪咕口径）：
 *   - 先只读 h5_act_list 取积分与各档 receive_status；
 *   - 只领「receive_status=0 且 have_points >= 该档 level_config.point」的档位，未达积分绝不打写接口；
 *   - 每领到一档立刻落账本；同账号同档当日只领一次（幂等靠账本 + 平台侧）；
 *   - 默认关：总开关 `musicAccount.kg.h5Claim.enabled` 未开时不跑任何自动路径，只保留手动入口。
 */
import fs from 'node:fs'
import path from 'node:path'
import * as store from './store'
import { getMusicAccountDataDir } from './store'
import { fetchKugouH5ActList, claimKugouH5ActLevel, type KugouH5ActList, type KugouH5ClaimResult } from './resolvers/kugouStdH5Act'
import { pickClaimableLevels } from './kugouStdH5ActPick'
import { notify } from './notify'

export { pickClaimableLevels }

export interface KugouH5ClaimConfig {
  enabled: boolean
  /** 两次自动领取最短间隔（秒） */
  minGapSeconds: number
  /** 单次调用最多连领几档（防止一口气把 6 档全打一遍） */
  maxLevelsPerRun: number
}

function config(): any { return (global as any).lx?.config || {} }
function num(key: string, def: number, min: number, max: number): number {
  const v = Number(config()[key])
  if (!Number.isFinite(v)) return def
  return Math.min(max, Math.max(min, Math.floor(v)))
}

export function getKugouH5ClaimConfig(): KugouH5ClaimConfig {
  return {
    enabled: config()['musicAccount.kg.h5Claim.enabled'] === true,
    minGapSeconds: num('musicAccount.kg.h5Claim.minGapSeconds', 300, 30, 3600),
    maxLevelsPerRun: num('musicAccount.kg.h5Claim.maxLevelsPerRun', 6, 1, 12),
  }
}

function h5TaskLog(event: string, fields: Record<string, unknown> = {}): void {
  console.log(`[任务][酷狗标准版][h5_act_claim] ${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}`)
}

// ---------------- 酷狗线熔断（2027-01-01 接入）----------------
// 连续失败 N 次 → 当日停手（进程内内存态，跨日自然失效）。风控码由调用侧
// 通过 riskObserve('kg', …) 登记（RISK_CODES 注册 kg 后自动生效）。
const KG_FAIL_LIMIT = 3
let kgFailCount = 0
let kgFailDay = ''
let kgFailLastReason = ''

export function kgClaimLineBlocked(): boolean {
  if (kgFailDay !== dayKey()) { kgFailDay = dayKey(); kgFailCount = 0 }
  return kgFailCount >= KG_FAIL_LIMIT
}

function kgRecordFailure(reason: string): void {
  if (kgFailDay !== dayKey()) { kgFailDay = dayKey(); kgFailCount = 0 }
  kgFailCount++
  kgFailLastReason = reason
  if (kgFailCount === KG_FAIL_LIMIT) {
    console.warn(`[平台账号][风控] 酷狗 h5 领奖线连续 ${kgFailCount} 次失败（${reason}），当日停手`)
    notify('risk', '酷狗领奖线当日停手',
      `酷狗标准版 h5 领奖连续 ${kgFailCount} 次失败（${reason.slice(0, 150)}），<br>当日自动领奖已停手，次日自动恢复。`)
  }
}

function kgRecordSuccess(): void {
  kgFailCount = 0
}

const LEDGER_FILE = 'kugou-std-h5-claim-ledger.json'
const KEEP_DAYS = 14

export interface KugouH5ClaimEntry {
  at: number
  source: 'manual' | 'ondemand' | 'schedule'
  ok: boolean
  level?: number
  rewardId?: number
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
function appendEntry(entry: KugouH5ClaimEntry): void {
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
  } catch (e: any) { console.log(`[平台账号] 酷狗标准版 h5 领奖账本写入失败（忽略）：${e?.message || e}`) }
}
function todayEntries(): KugouH5ClaimEntry[] { return readLedger().days[dayKey()]?.entries || [] }

/** 从 h5_act_list 结果挑出「现在就能领」的档位（未达积分的绝不挑） */

export interface KugouH5ClaimOnceResult {
  ok: boolean
  /** 只读快照：积分、等级、可领档位 */
  points?: number
  pickable?: number[]
  claimed?: Array<{ level: number; rewardId?: number; orderId?: string }>
  message?: string
}

let inflight = false

export async function claimKugouH5ActOnce(opts: { source: 'manual' | 'ondemand' | 'schedule' }): Promise<KugouH5ClaimOnceResult> {
  const cfg = getKugouH5ClaimConfig()
  console.log(`[平台账号] 酷狗标准版 h5 领奖｜入口 source=${opts.source} enabled=${cfg.enabled}`)
  if (!cfg.enabled && opts.source !== 'manual') return { ok: false, message: '总开关未开' }
  if (!store.hasAccount('kg')) return { ok: false, message: '未配置酷狗标准版 App token' }
  if (inflight) return { ok: false, message: '领奖进行中' }
  inflight = true
  try {
    if (opts.source === 'schedule') {
      const last = [...todayEntries()].reverse().find(e => e.source === 'schedule')
      if (last && Date.now() - last.at < cfg.minGapSeconds * 1000) {
        return { ok: false, message: `距上次自动领奖不足 ${cfg.minGapSeconds} 秒` }
      }
    }
    const cookie = store.getCookie('kg')
    if (kgClaimLineBlocked()) {
      h5TaskLog('claim_blocked', { reason: 'line_breaker', fails: kgFailCount, lastReason: kgFailLastReason })
      return { ok: false, message: `领奖线当日已熔断（连续失败 ${kgFailCount} 次：${kgFailLastReason}），跳过` }
    }
    const list = await fetchKugouH5ActList(cookie)
    h5TaskLog('list', {
      ok: list.ok, points: list.havePoints ?? '-', areaId: list.areaId || '-',
      boxes: (list.commonBox || []).map(b => `${b.level}:${b.receiveStatus}`).join(',') || '-',
      errorCode: list.errorCode ?? '-', message: list.message || '-',
    })
    if (!list.ok) {
      kgRecordFailure(list.message || `h5_act_list 失败（${list.errorCode}）`)
      return { ok: false, message: list.message || `h5_act_list 失败（${list.errorCode}）` }
    }
    kgRecordSuccess()
    const pickable = pickClaimableLevels(list).slice(0, cfg.maxLevelsPerRun)
    if (!pickable.length) {
      h5TaskLog('claim_skip', { skipped: 'no_claimable_level', points: list.havePoints ?? 0, source: opts.source })
      return { ok: false, points: list.havePoints, pickable: [], message: `当前 ${list.havePoints ?? 0} 分，无可领档位（需达档位积分且未领）` }
    }
    const claimed: Array<{ level: number; rewardId?: number; orderId?: string }> = []
    let lastResult: KugouH5ClaimResult | null = null
    for (const level of pickable) {
      const res = await claimKugouH5ActLevel(cookie, level)
      lastResult = res
      appendEntry({ at: Date.now(), source: opts.source, ok: res.ok, level, rewardId: res.rewardId, errorCode: res.errorCode, reason: res.message })
      if (res.ok) { claimed.push({ level, rewardId: res.rewardId, orderId: res.orderId }); kgRecordSuccess() }
      // 平台拒绝（无权限等）说明该档现在领不了：计数失败并停手不空打
      else { kgRecordFailure(res.message || `level=${level} 领取失败（${res.errorCode}）`); break }
    }
    return {
      ok: claimed.length > 0,
      points: list.havePoints,
      pickable,
      claimed,
      message: claimed.length ? `领到 ${claimed.length} 档` : (lastResult?.message || '未领到'),
    }
  } catch (e: any) {
    const msg = e?.message || String(e)
    appendEntry({ at: Date.now(), source: opts.source, ok: false, reason: msg })
    console.log(`[平台账号] 酷狗标准版 h5 领奖｜异常 ${msg}`)
    return { ok: false, message: msg }
  } finally { inflight = false }
}

export interface KugouH5ClaimState {
  config: KugouH5ClaimConfig
  list: KugouH5ActList | null
  pickable: number[]
  /** battle_pass_task 明细透出（执行器回读听歌计次用） */
  tasks?: Array<{ taskType: number; points: number; totalCount: number; doneCount: number }>
  today: { count: number; okCount: number; entries: KugouH5ClaimEntry[] }
}

let nextTimer: ReturnType<typeof setTimeout> | null = null
function msUntilHour(hour: number, now: Date = new Date()): number {
  const t = new Date(now); t.setHours(hour, 0, 0, 0)
  if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1)
  return t.getTime() - now.getTime()
}

/** 定时轮（默认关：总开关未开不排程）。一次只处理主账号，多号靠 store.getCookies 顺带轮询。 */
export async function runKugouH5ClaimRound(): Promise<{ ok: boolean; result: KugouH5ClaimOnceResult }> {
  const result = await claimKugouH5ActOnce({ source: 'schedule' })
  return { ok: result.ok, result }
}

export function scheduleNextKugouH5Claim(): void {
  if (nextTimer) { clearTimeout(nextTimer); nextTimer = null }
  const cfg = getKugouH5ClaimConfig()
  if (!cfg.enabled) { console.log('[平台账号] 酷狗标准版 h5 领奖自动任务已关闭'); return }
  const delay = msUntilHour(8) + Math.floor(Math.random() * 1200) * 1000
  const timer = setTimeout(() => {
    nextTimer = null
    void runKugouH5ClaimRound()
      .catch(e => h5TaskLog('round_error', { error: e?.message || String(e) }))
      .finally(() => { nextTimer = setTimeout(() => scheduleNextKugouH5Claim(), 30 * 60_000); if (nextTimer && typeof nextTimer.unref === 'function') nextTimer.unref() })
  }, delay)
  ;(timer as any)._kgStdH5ClaimAt = Date.now() + delay
  nextTimer = timer
  if (typeof timer.unref === 'function') timer.unref()
  h5TaskLog('scheduled', { startHour: 8 })
}
export function rescheduleKugouStdH5Claim(): void { scheduleNextKugouH5Claim() }

/** 只读状态：读 h5_act_list + 账本，不发任何领取请求 */
export async function getKugouH5ClaimState(): Promise<KugouH5ClaimState> {
  const cfg = getKugouH5ClaimConfig()
  let list: KugouH5ActList | null = null
  if (store.hasAccount('kg')) {
    try { list = await fetchKugouH5ActList(store.getCookie('kg')) } catch (e: any) {
      list = { ok: false, message: e?.message || String(e) }
    }
  }
  const entries = todayEntries()
  const nextAt = nextTimer ? ((nextTimer as any)._kgStdH5ClaimAt || null) : null
  console.log(`[平台账号][酷狗标准版][h5领奖] 今日账本 记录=${entries.length} 成功=${entries.filter(e => e.ok).length} 下次排程=${nextAt ? new Date(nextAt).toLocaleString('zh-CN', { hour12: false }) : '待排程'}`)
  return {
    config: cfg,
    list,
    pickable: list ? pickClaimableLevels(list).slice(0, cfg.maxLevelsPerRun) : [],
    tasks: list?.tasks,
    today: { count: entries.length, okCount: entries.filter(e => e.ok).length, entries: entries.slice(-20).reverse() },
  }
}
