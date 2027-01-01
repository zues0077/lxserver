/**
 * 酷我音乐（kw）—— 「免费畅听时长」编排层
 *
 * 设计定稿（2026-12-28，用户拍板三条）：
 *   1) **核心闸门只有一道：先读 info 看账号还有没有免费时长；有 → 停，没有 → 领一次再停。**
 *      两条路径都只走这道闸，所以它们天然不会重复领；定时路径在账号本来有时长时
 *      也会停在第一道读上。
 *   2) 领取次数**不设硬上限**（dailyMax=0 不限），手填 N 才到数拒；间隔只留
 *      minGapSeconds=60 防手滑连点 / 循环 bug，不拍「10 分钟」这类无依据的值。
 *   3) 两条路径都保留：ondemand（默认，取链发现非会员时触发）/ schedule（默认关，集中垫时长）；
 *      lane 默认 freemium（30 分钟 × 99 次，余量最大），cyp / music 须显式指定。
 *
 * 账本落盘（kuwo-free-mode-ledger.json）：容器重启后仍知道今天领过几次、上次什么时候领的。
 */
import fs from 'node:fs'
import path from 'node:path'
import * as store from './store'
import { getMusicAccountDataDir } from './store'
import {
  probeLane,
  claimLane,
  parseUid,
  type KuwoFreeLane,
  type KuwoFreeReason,
} from './resolvers/kuwoFreeMode'

// ---------------- 配置 ----------------

export interface KuwoFreeModeConfig {
  enabled: boolean
  lane: KuwoFreeLane
  /** 按需路径启用的账本：freemium=会员歌曲、cyp=听书/小说、music=歌曲广告账（默认关） */
  lanes: Record<KuwoFreeLane, boolean>
  mode: 'ondemand' | 'schedule' | 'both'
  /** 每日领取次数上限（按 lane 分别计）；0 = 不限 */
  dailyMax: number
  /** 两次领取之间的硬下限（秒）；只防连点，不做业务节流 */
  minGapSeconds: number
  /** 0 = 有就停（默认）；填 24 则定时路径补到覆盖 24 小时 */
  targetHours: number
  /** 定时路径每天几点起跑（0-23） */
  startHour: number
  /** 定时开始时间随机偏移上限（秒）：实际起跑 = startHour + rand(0..startJitterMaxSeconds)，0=不准偏移 */
  startJitterMaxSeconds: number
  /** 每次手动/定时对每本账连续领取的次数（第 2 次起跳过「有免费时长就停」闸，其余闸仍生效） */
  claimsPerRun: number
  /** 定时路径多账号之间的随机错峰下限（秒），参考概念版/网易云多号风控经验 */
  accountGapMinSeconds: number
  /** 定时路径多账号之间的随机错峰上限（秒） */
  accountGapMaxSeconds: number
  /** 权限时效闸：剩余免费时长 > 该小时数就跳过（0=仅保留 60 秒最小余量闸） */
  minRemainHours: number
  /** 领满模式：启用 lanes 逐账循环领到 dailyMax/平台拒绝（定时轮） */
  claimFull: boolean
}

/** 账本业务归类（按实测口径）：freemium/music=听歌畅听，cyp=听书畅听 */
export const KUWO_LANE_CATEGORY: Record<KuwoFreeLane, '听歌畅听' | '听书畅听'> = {
  freemium: '听歌畅听',
  music: '听歌畅听',
  cyp: '听书畅听',
}

function config(): any {
  return global.lx?.config || {}
}

function num(key: string, def: number, min: number, max: number): number {
  const v = Number(config()[key])
  if (!Number.isFinite(v)) return def
  return Math.min(max, Math.max(min, Math.floor(v)))
}

function readLane(): KuwoFreeLane {
  const raw = String(config()['musicAccount.kw.freeMode.lane'] || '').toLowerCase()
  if (raw === 'cyp' || raw === 'music') return raw
  return 'freemium'
}

function readMode(): 'ondemand' | 'schedule' | 'both' {
  const raw = String(config()['musicAccount.kw.freeMode.mode'] || '').toLowerCase()
  if (raw === 'schedule' || raw === 'both') return raw
  return 'ondemand'
}

function readLanes(): Record<KuwoFreeLane, boolean> {
  const raw = config()['musicAccount.kw.freeMode.lanes']
  // cyp 实测对 lxserver 接口取链无增益（2027-01-01 备号对照），默认关，只保留手动勾选
  const out: Record<KuwoFreeLane, boolean> = { freemium: true, cyp: false, music: false }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const lane of ['freemium', 'cyp', 'music'] as KuwoFreeLane[]) {
      if (typeof raw[lane] === 'boolean') out[lane] = raw[lane]
    }
  }
  return out
}

export function getKuwoFreeModeConfig(): KuwoFreeModeConfig {
  return {
    enabled: config()['musicAccount.kw.freeMode.enabled'] === true,
    lane: readLane(),
    lanes: readLanes(),
    mode: readMode(),
    // 0 = 不限（合法值，别用 || 兜底把 0 吃掉）
    dailyMax: num('musicAccount.kw.freeMode.dailyMax', 0, 0, 99),
    minGapSeconds: num('musicAccount.kw.freeMode.minGapSeconds', 60, 5, 3600),
    targetHours: num('musicAccount.kw.freeMode.targetHours', 0, 0, 720),
    startHour: num('musicAccount.kw.freeMode.startHour', 0, 0, 23),
    startJitterMaxSeconds: num('musicAccount.kw.freeMode.startJitterMaxSeconds', 1800, 0, 3600),
    claimsPerRun: num('musicAccount.kw.freeMode.claimsPerRun', 1, 1, 20),
    accountGapMinSeconds: num('musicAccount.kw.freeMode.accountGapMinSeconds', 60, 5, 3600),
    accountGapMaxSeconds: num('musicAccount.kw.freeMode.accountGapMaxSeconds', 600, 5, 3600),
    minRemainHours: num('musicAccount.kw.freeMode.minRemainHours', 20, 0, 720),
    claimFull: config()['musicAccount.kw.freeMode.claimFull'] === true,
  }
}

/** 结构化任务日志（单行 JSON） */
function kwTaskLog(event: string, fields: Record<string, unknown> = {}): void {
  console.log(`[任务][酷我][free_mode] ${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}`)
}

// ---------------- 账本 ----------------

const LEDGER_FILE = 'kuwo-free-mode-ledger.json'
/** 保留天数：够看一周趋势，也不会把文件养大 */
const KEEP_DAYS = 14

export interface KuwoFreeLedgerEntry {
  at: number
  /** 领取时的酷我 uid（区分主号/备号；旧账本条目无此字段，归为 unknown） */
  uid?: string
  itemId?: string
  lane: KuwoFreeLane
  source: 'manual' | 'ondemand' | 'schedule'
  ok: boolean
  /** 本次到账的分钟数 */
  gainedMinutes: number
  /** 领取后的免费时长到期时间（毫秒） */
  endTime: number
  dayRemain?: number
  reason?: string
}

interface KuwoFreeLedgerDay {
  date: string
  entries: KuwoFreeLedgerEntry[]
  updatedAt: number
}

interface KuwoFreeLedgerFile {
  version: number
  days: Record<string, KuwoFreeLedgerDay>
}

const EMPTY_LEDGER: KuwoFreeLedgerFile = { version: 1, days: {} }

/** 本地时区的 YYYY-MM-DD（不能用 toISOString，那是 UTC，凌晨 0~8 点会差一天） */
function dayKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function ledgerPath(): string {
  return path.join(getMusicAccountDataDir(), LEDGER_FILE)
}

function readLedger(): KuwoFreeLedgerFile {
  const file = ledgerPath()
  if (!fs.existsSync(file)) return { ...EMPTY_LEDGER, days: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    if (!parsed || typeof parsed !== 'object' || !parsed.days) return { ...EMPTY_LEDGER, days: {} }
    return { version: 1, days: parsed.days as Record<string, KuwoFreeLedgerDay> }
  } catch {
    // 账本损坏就当没有：它只是限频依据，不能因为它让领取路径抛错
    return { ...EMPTY_LEDGER, days: {} }
  }
}

function writeLedger(data: KuwoFreeLedgerFile): void {
  const file = ledgerPath()
  try {
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (e: any) {
    console.log(`[平台账号] 酷我畅听账本写入失败（忽略）：${e?.message || e}`)
  }
}

function pruneLedger(data: KuwoFreeLedgerFile): void {
  const keys = Object.keys(data.days).sort()
  if (keys.length <= KEEP_DAYS) return
  for (const k of keys.slice(0, keys.length - KEEP_DAYS)) delete data.days[k]
}

function todayEntries(lane?: KuwoFreeLane, uid?: string): KuwoFreeLedgerEntry[] {
  const all = readLedger().days[dayKey()]?.entries || []
  // 旧账本条目没有 uid 字段：归到主号，避免升级后主号今日次数被清零
  const primaryUid = uid ? parseUid(store.getCookie('kw')) : ''
  return all.filter(e => (!lane || e.lane === lane) && (
    !uid || e.uid === uid || (!e.uid && primaryUid && uid === primaryUid)
  ))
}

function appendEntry(entry: KuwoFreeLedgerEntry): void {
  const data = readLedger()
  const key = dayKey()
  const day = data.days[key] || { date: key, entries: [], updatedAt: 0 }
  day.entries = Array.isArray(day.entries) ? day.entries : []
  day.entries.push(entry)
  day.updatedAt = Date.now()
  data.days[key] = day
  pruneLedger(data)
  writeLedger(data)
}

// ---------------- 闸门 ----------------

/** 有免费时长就停的阈值：endTime 比现在晚这么多就视为「还有」 */
const HAS_TIME_MARGIN_MS = 60_000

export interface KuwoFreeClaimOutcome {
  ok: boolean
  /** 没领的原因：has_time=还有免费时长 / daily_max=今日到上限 / min_gap=间隔太短 / disabled / no_account / no_uid */
  skipped?: 'has_time' | 'has_permission' | 'daily_max' | 'min_gap' | 'disabled' | 'lane_disabled' | 'no_account' | 'no_uid' | 'busy'
  gainedMinutes?: number
  endTime?: number
  dayRemain?: number
  reason?: KuwoFreeReason | string
  error?: string
}

/** 按 uid+lane 加锁：歌曲(freemium) 与听书(cyp)、主号与备号同时触发时互不阻塞 */
const claimInflight = new Set<string>()

/**
 * 领一次（两条路径的唯一入口）。
 *
 * 顺序：总开关 → 账号 → 日上限/最小间隔（账本）→ 读 info 看还有没有时长 → 写 switches → 落账。
 * 「有免费时长就停」放在账本闸之后：先查便宜的本地账本，再打平台读接口。
 */
export async function claimKuwoFreeMode(opts: {
  source: 'manual' | 'ondemand' | 'schedule'
  itemId?: string
  /** 手动指定 lane（面板/接口用）；省略时读配置 */
  lane?: KuwoFreeLane
  /** 连领的第 2+ 次传 true：跳过「有免费时长就停」闸（权限时效闸与账本上限/间隔照走） */
  skipHasTimeGate?: boolean
  /** 连领的第 2+ 次传 false：保留权限时效闸，避免连领绕过 minRemainHours */
  hasPermissionGate?: boolean
}): Promise<KuwoFreeClaimOutcome> {
  const cfg = getKuwoFreeModeConfig()
  const lane = opts.lane || cfg.lane
  const t0 = Date.now()
  kwTaskLog('claim_enter', { source: opts.source, lane, category: KUWO_LANE_CATEGORY[lane], enabled: cfg.enabled, mode: cfg.mode, dailyMax: cfg.dailyMax, minRemainHours: cfg.minRemainHours })
  if (!cfg.enabled && opts.source !== 'manual') {
    console.log(`[平台账号] 酷我畅听｜跳过：总开关未开（source=${opts.source}）`)
    return { ok: false, skipped: 'disabled' }
  }
  if (opts.source !== 'manual' && cfg.lanes[lane] !== true) {
    console.log(`[平台账号] 酷我畅听｜跳过：lane=${lane} 未启用（按需账本开关）`)
    return { ok: false, skipped: 'lane_disabled' }
  }
  if (!store.hasAccount('kw')) return { ok: false, skipped: 'no_account' }
  const cookie = opts.itemId ? store.getCookieOf('kw', opts.itemId) : store.getCookie('kw')
  const uid = parseUid(cookie)
  if (!uid) return { ok: false, skipped: 'no_uid', error: '酷我账号 Cookie 里没有可用 uid' }
  const lockKey = `${uid}|${lane}`
  if (claimInflight.has(lockKey)) {
    console.log(`[平台账号] 酷我畅听｜跳过：uid=${uid} lane=${lane} 已有领取在进行中（busy）`)
    return { ok: false, skipped: 'busy' }
  }
  claimInflight.add(lockKey)
  try {
    // ① 本地账本闸（按 uid + lane 独立计次）：今天领过几次 / 上次什么时候领的（重启不丢）
    const today = todayEntries(lane, uid)
    if (cfg.dailyMax > 0 && today.length >= cfg.dailyMax) {
      console.log(`[平台账号] 酷我畅听｜跳过：lane=${lane} 今日已领 ${today.length} 次，达到上限 ${cfg.dailyMax}`)
      return { ok: false, skipped: 'daily_max', error: `lane=${lane} 今日已领 ${today.length} 次，达到上限 ${cfg.dailyMax}` }
    }
    const lastAt = today.length ? today[today.length - 1].at : 0
    if (lastAt && Date.now() - lastAt < cfg.minGapSeconds * 1000) {
      console.log(`[平台账号] 酷我畅听｜跳过：距上次领取 ${Math.round((Date.now() - lastAt) / 1000)}s，不足 ${cfg.minGapSeconds}s`)
      return { ok: false, skipped: 'min_gap', error: `距上次领取不足 ${cfg.minGapSeconds} 秒` }
    }

    // ② 平台侧读：还有没有免费时长（有就停）
    const before = await probeLane(uid, lane)
    console.log(`[平台账号] 酷我畅听｜读账 uid=${uid} lane=${lane} ok=${before.ok} endTime=${before.endTime ? new Date(before.endTime).toLocaleString('zh-CN', { hour12: false }) : 0} singleTime=${before.singleTime} dayRemain=${before.dayRemain ?? '-'} reason=${before.reason || '-'}`)
    if (!before.ok) {
      // 读不到就不动手：盲领可能把额度浪费在已经垫了很多天的情况下
      const fail: KuwoFreeLedgerEntry = {
        at: Date.now(), uid, itemId: opts.itemId, lane, source: opts.source, ok: false,
        gainedMinutes: 0, endTime: 0, reason: before.reason || 'probe_failed',
      }
      appendEntry(fail)
      console.log(`[平台账号] 酷我畅听｜读账失败，本轮跳过 reason=${before.reason || 'probe_failed'}`)
      return { ok: false, reason: before.reason || 'probe_failed', error: '免费时长状态读取失败，本轮跳过' }
    }
    // 权限时效闸：连领每次都过（与咪咕 aheadHours / 酷狗 minRemainHours 统一语义），不可被 skipHasTimeGate 绕过
    if (opts.hasPermissionGate !== false && cfg.minRemainHours > 0) {
      const remainHours = Math.max(0, (before.endTime - Date.now()) / 3600_000)
      if (remainHours > cfg.minRemainHours) {
        kwTaskLog('gate_skip', { lane, category: KUWO_LANE_CATEGORY[lane], skipped: 'has_permission', remainHours: Number(remainHours.toFixed(2)), thresholdHours: cfg.minRemainHours })
        return { ok: false, skipped: 'has_permission', endTime: before.endTime, error: `剩余 ${remainHours.toFixed(1)}h > 阈值 ${cfg.minRemainHours}h` }
      }
    }
    if (!opts.skipHasTimeGate && !shouldClaimByTime(before.endTime, Date.now())) {
      const leftMin = Math.round((before.endTime - Date.now()) / 60000)
      kwTaskLog('gate_skip', { lane, category: KUWO_LANE_CATEGORY[lane], skipped: 'has_time', remainMin: leftMin, reason: '剩余时长大于最小余量 60s' })
      return { ok: false, skipped: 'has_time', endTime: before.endTime }
    }

    // ③ 写 switches
    const res = await claimLane(uid, lane)
    console.log(`[平台账号] 酷我畅听｜领奖响应 lane=${lane} ok=${res.ok} code=${res.code ?? '-'} msg=${res.msg || '-'} gainedMinutes=${res.gainedMinutes} endTime=${res.endTime ? new Date(res.endTime).toLocaleString('zh-CN', { hour12: false }) : 0} dayRemain=${res.dayRemain ?? '-'} reason=${res.reason || '-'}`)
    const entry: KuwoFreeLedgerEntry = {
      at: Date.now(),
      uid,
      itemId: opts.itemId,
      lane,
      source: opts.source,
      ok: res.ok,
      gainedMinutes: res.gainedMinutes,
      endTime: res.endTime,
      dayRemain: res.dayRemain,
      reason: res.reason,
    }
    appendEntry(entry)
    if (!res.ok) {
      return { ok: false, gainedMinutes: 0, dayRemain: res.dayRemain, reason: res.reason, error: res.msg || res.reason }
    }
    kwTaskLog('claim_result', {
      lane, category: KUWO_LANE_CATEGORY[lane], source: opts.source, ok: res.ok,
      gainedMinutes: res.gainedMinutes, remainHours: res.endTime ? Number(((res.endTime - Date.now()) / 3600_000).toFixed(2)) : 0,
      dayRemain: res.dayRemain ?? '-', reason: res.reason || '-', elapsedMs: Date.now() - t0,
    })
    return {
      ok: true,
      gainedMinutes: res.gainedMinutes,
      endTime: res.endTime,
      dayRemain: res.dayRemain,
    }
  } finally {
    claimInflight.delete(lockKey)
  }
}

/**
 * 按需路径的挂钩点：按业务域选账本（歌曲 → freemium，听书 → cyp）。
 *
 * 只对酷我生效；没开开关 / 模式不含 ondemand / 对应 lane 未启用时静默跳过，绝不抛错打断取链链路。
 */
export function maybeClaimKuwoFreeModeOnDemand(id: string, lane?: KuwoFreeLane): void {
  if (id !== 'kw') return
  const cfg = getKuwoFreeModeConfig()
  const target = lane || cfg.lane
  console.log(`[平台账号] 酷我畅听｜按需入口 id=${id} lane=${target} enabled=${cfg.enabled} mode=${cfg.mode} laneEnabled=${cfg.lanes[target]}`)
  if (!cfg.enabled) {
    console.log(`[平台账号] 酷我畅听｜按需跳过：总开关未开`)
    return
  }
  if (cfg.mode !== 'ondemand' && cfg.mode !== 'both') {
    console.log(`[平台账号] 酷我畅听｜按需跳过：模式不含 ondemand（${cfg.mode}）`)
    return
  }
  if (cfg.lanes[target] !== true) {
    console.log(`[平台账号] 酷我畅听｜按需跳过：lane=${target} 未启用`)
    return
  }
  void claimKuwoFreeMode({ source: 'ondemand', lane: target }).catch((e: any) => {
    console.log(`[平台账号] 酷我畅听按需领取出错（忽略）：${e?.message || e}`)
  })
}

// ---------------- 手动批量路径（勾选账本 × 连领次数） ----------------

export interface KuwoFreeManualResult {
  lane: KuwoFreeLane
  outcomes: KuwoFreeClaimOutcome[]
}

/**
 * 手动「立即领取一次」的批量实现：按勾选账本（lanes 配置）逐本 × claimsPerRun 连领。
 *
 * - 每本账的第 1 次走完整闸（有免费时长就停）；第 2+ 次传 skipHasTimeGate，
 *   但账本上限/最短间隔照走，到 skipped 就停这本账的连领。
 * - 与定时轮共用 claimInflight 锁，同一 uid+lane 不会并发。
 */
export async function runKuwoFreeModeManual(opts: { itemId?: string } = {}): Promise<KuwoFreeManualResult[]> {
  const cfg = getKuwoFreeModeConfig()
  const lanes = (['freemium', 'cyp', 'music'] as KuwoFreeLane[]).filter(l => cfg.lanes[l] === true)
  console.log(`[平台账号] 酷我畅听｜手动批量入口 lanes=[${lanes.join(',')}] claimsPerRun=${cfg.claimsPerRun} itemId=${opts.itemId || '-'} minGap=${cfg.minGapSeconds}s`)
  const results: KuwoFreeManualResult[] = []
  for (const lane of lanes) {
    const outcomes: KuwoFreeClaimOutcome[] = []
    for (let i = 0; i < cfg.claimsPerRun; i++) {
      const outcome = await claimKuwoFreeMode({
        source: 'manual',
        itemId: opts.itemId,
        lane,
        skipHasTimeGate: i > 0,
      })
      outcomes.push(outcome)
      if (!outcome.ok) break
    }
    results.push({ lane, outcomes })
  }
  return results
}

// ---------------- 定时路径（默认关） ----------------

let scheduleTimer: ReturnType<typeof setTimeout> | null = null
let nextRunAt = 0
let roundRunning = false

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function pickGapSeconds(min: number, max: number): number {
  if (max <= min) return min
  return min + Math.floor(Math.random() * (max - min + 1))
}

function nextStartAt(startHour: number, jitterMaxSeconds: number, now = Date.now()): number {
  const hour = Math.min(23, Math.max(0, Math.floor(startHour)))
  const d = new Date(now)
  d.setHours(hour, 0, 0, 0)
  if (d.getTime() <= now) d.setDate(d.getDate() + 1)
  // 起跑时间随机偏移（仿概念版：固定整点连打同接口易被风控画像）
  const jitter = jitterMaxSeconds > 0 ? Math.floor(Math.random() * (Math.floor(jitterMaxSeconds) + 1)) : 0
  return d.getTime() + jitter * 1000
}

export interface KuwoFreeRoundAccountResult {
  itemId?: string
  label?: string
  outcome: KuwoFreeClaimOutcome
}

export interface KuwoFreeRoundReport {
  startedAt: number
  halted?: string
  accounts: KuwoFreeRoundAccountResult[]
}

let lastRound: KuwoFreeRoundReport | null = null

/**
 * 定时路径跑一轮：逐个酷我账号 × 每本勾选账本 × claimsPerRun 连领。
 *
 * targetHours=0：每本账连领 claimsPerRun 次（第 1 次走「有免费时长就停」闸，
 *   有时长则该账本轮空结束）；targetHours>0：补到「剩余 ≥ targetHours」为止，
 *   每次之间 300~420 秒随机（不一次刷满，避免 endTime 被预支到几个月后）。
 */
export async function runKuwoFreeModeRound(): Promise<KuwoFreeRoundReport> {
  const startedAt = Date.now()
  const cfg = getKuwoFreeModeConfig()
  const lanes = (['freemium', 'cyp', 'music'] as KuwoFreeLane[]).filter(l => cfg.lanes[l] === true)
  kwTaskLog('round_start', {
    enabled: cfg.enabled, mode: cfg.mode, lanes: lanes.map(l => ({ lane: l, category: KUWO_LANE_CATEGORY[l] })),
    claimsPerRun: cfg.claimsPerRun, targetHours: cfg.targetHours, claimFull: cfg.claimFull, minRemainHours: cfg.minRemainHours,
  })
  if (!cfg.enabled) return { startedAt, halted: '总开关未开', accounts: [] }
  if (cfg.mode !== 'schedule' && cfg.mode !== 'both') return { startedAt, halted: '模式不含定时路径', accounts: [] }
  if (!store.hasAccount('kw')) return { startedAt, halted: '尚未配置酷我账号', accounts: [] }
  if (roundRunning) return { startedAt, halted: '上一轮还在进行中', accounts: [] }
  if (!lanes.length) return { startedAt, halted: '未勾选任何账本', accounts: [] }
  roundRunning = true
  const accounts: KuwoFreeRoundAccountResult[] = []
  let handled = 0
  try {
    for (const item of store.listAccountItems('kw')) {
      if (!item.configured) continue
      // 多账号间随机错峰：同一 IP/设备短时间连打同接口容易被风控（概念版 60~600s、网易云 60~600s 同口径）
      if (handled > 0 && cfg.accountGapMaxSeconds > 0) {
        const gap = pickGapSeconds(cfg.accountGapMinSeconds, cfg.accountGapMaxSeconds)
        console.log(`[平台账号] 酷我畅听｜下一个账号等 ${gap} 秒（区间 ${cfg.accountGapMinSeconds}~${cfg.accountGapMaxSeconds} 秒随机）`)
        await sleep(gap * 1000)
      }
      handled++
      const cookie = store.getCookieOf('kw', item.id)
      const uid = parseUid(cookie)
      if (!uid) {
        accounts.push({ itemId: item.id, label: item.label, outcome: { ok: false, skipped: 'no_uid' } })
        continue
      }
      let outcome: KuwoFreeClaimOutcome = { ok: false, skipped: 'has_time' }
      const laneResults: Array<{ lane: KuwoFreeLane; category: string; claims: number; lastOutcome: KuwoFreeClaimOutcome }> = []
      for (const lane of lanes) {
        let claims = 0
        if (cfg.targetHours > 0) {
          // 补到模式：循环补到剩余 ≥ targetHours（沿用旧的循环补足逻辑）
          const maxRounds = 60
          for (let i = 0; i < maxRounds; i++) {
            const probed = await probeLane(uid, lane)
            const remain = probed.endTime ? probed.endTime - Date.now() : 0
            if (remain >= cfg.targetHours * 3600_000) break
            outcome = await claimKuwoFreeMode({ source: 'schedule', itemId: item.id, lane, skipHasTimeGate: i > 0 })
            if (!outcome.ok) break
            claims++
            await sleep(pickGapSeconds(300, 420) * 1000)
          }
        } else if (cfg.claimFull) {
          // 领满模式：逐账循环领到平台拒绝 / dailyMax，间隔 300~420s；受 minRemainHours 闸约束
          for (let i = 0; i < 120; i++) {
            outcome = await claimKuwoFreeMode({ source: 'schedule', itemId: item.id, lane, skipHasTimeGate: i > 0 })
            if (!outcome.ok) break
            claims++
            await sleep(pickGapSeconds(300, 420) * 1000)
          }
        } else {
          // 默认模式：每本账连领 claimsPerRun 次，第 2+ 次跳过「有免费时长就停」闸
          for (let i = 0; i < cfg.claimsPerRun; i++) {
            outcome = await claimKuwoFreeMode({ source: 'schedule', itemId: item.id, lane, skipHasTimeGate: i > 0 })
            if (!outcome.ok) break
            claims++
          }
        }
        laneResults.push({ lane, category: KUWO_LANE_CATEGORY[lane], claims, lastOutcome: outcome })
      }
      kwTaskLog('account_summary', {
        itemId: item.id, categorySong: laneResults.filter(x => x.category === '听歌畅听').map(x => ({ lane: x.lane, claims: x.claims, skipped: x.lastOutcome.skipped || '-' })),
        categoryAudioBook: laneResults.filter(x => x.category === '听书畅听').map(x => ({ lane: x.lane, claims: x.claims, skipped: x.lastOutcome.skipped || '-' })),
        elapsedMs: Date.now() - startedAt,
      })
      accounts.push({ itemId: item.id, label: item.label, outcome })
    }
    lastRound = { startedAt, accounts }
    return lastRound
  } finally {
    roundRunning = false
  }
}

export function scheduleNextKuwoFreeMode(): void {
  if (scheduleTimer) {
    clearTimeout(scheduleTimer)
    scheduleTimer = null
  }
  nextRunAt = 0
  const cfg = getKuwoFreeModeConfig()
  if (!cfg.enabled) return
  if (cfg.mode !== 'schedule' && cfg.mode !== 'both') return
  const at = nextStartAt(cfg.startHour, cfg.startJitterMaxSeconds)
  nextRunAt = at
  const delay = Math.max(1000, at - Date.now())
  const timer = setTimeout(() => {
    scheduleTimer = null
    void runKuwoFreeModeRound()
      .catch((e: any) => {
        console.log(`[平台账号] 酷我畅听定时轮出错（忽略）：${e?.message || e}`)
      })
      .finally(() => scheduleNextKuwoFreeMode())
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()
  scheduleTimer = timer
  console.log(`[平台账号] 酷我畅听定时路径下一次：${new Date(at).toLocaleString('zh-CN', { hour12: false })}${cfg.startJitterMaxSeconds > 0 ? `（含 0~${cfg.startJitterMaxSeconds}s 随机偏移）` : ''}`)
}

export function rescheduleKuwoFreeMode(): void {
  scheduleNextKuwoFreeMode()
}

// ---------------- 面板状态 ----------------

export interface KuwoFreeModeState {
  configured: boolean
  config: KuwoFreeModeConfig
  running: boolean
  nextRunAt: number
  /** 主号（store.getCookie('kw')）三本账状态，兼容旧面板 */
  lanes: Record<KuwoFreeLane, { ok: boolean; endTime: number; singleTime: number; dayLimit?: number; dayRemain?: number; dayUseTotal?: number; reason?: string }>
  today: { date: string; count: number; byLane: Record<KuwoFreeLane, number>; entries: KuwoFreeLedgerEntry[] }
  recommendation: { lane: KuwoFreeLane; reason: string }
  lastRound: KuwoFreeRoundReport | null
  /** 按 uid 拆开的各账号状态（每个 uid 独立探账 + 独立今日账本） */
  byUid?: Record<string, {
    uid: string
    lanes: KuwoFreeModeState['lanes']
    today: KuwoFreeModeState['today']
    recommendation: { lane: KuwoFreeLane; reason: string }
  }>
  /** itemId → uid 映射，供前端按行直接取对应 uid 的账 */
  itemUidMap?: Record<string, string>
}

function summaryOf(uid: string): NonNullable<KuwoFreeModeState['byUid']>[string] {
  const lanes = {} as KuwoFreeModeState['lanes']
  for (const lane of ['freemium', 'cyp', 'music'] as KuwoFreeLane[]) {
    if (!uid) {
      lanes[lane] = { ok: false, endTime: 0, singleTime: 0, reason: 'no_uid' }
      continue
    }
    lanes[lane] = { ok: false, endTime: 0, singleTime: 0, reason: 'probe_failed' }
  }
  return { uid, lanes, today: { date: dayKey(), count: 0, byLane: { freemium: 0, cyp: 0, music: 0 }, entries: [] }, recommendation: { lane: 'freemium', reason: '' } }
}

async function probeUidState(uid: string): Promise<NonNullable<KuwoFreeModeState['byUid']>[string]> {
  const st = summaryOf(uid)
  if (!uid) {
    for (const lane of ['freemium', 'cyp', 'music'] as KuwoFreeLane[]) st.lanes[lane] = { ok: false, endTime: 0, singleTime: 0, reason: 'no_uid' }
    return st
  }
  for (const lane of ['freemium', 'cyp', 'music'] as KuwoFreeLane[]) {
    st.lanes[lane] = await probeLane(uid, lane)
  }
  const today = todayEntries(undefined, uid)
  const byLane: Record<KuwoFreeLane, number> = { freemium: 0, cyp: 0, music: 0 }
  for (const e of today) {
    const lane = e.lane as KuwoFreeLane
    if (lane in byLane) byLane[lane] += 1
  }
  st.today = { date: dayKey(), count: today.length, byLane, entries: today.slice(-20) }
  st.recommendation = recommendKuwoLane(st.lanes, getKuwoFreeModeConfig())
  return st
}

/** 读三本账现状 + 生效配置 + 今日账本（供接口/面板直接用，只读；按 uid 拆） */
export async function getKuwoFreeModeState(): Promise<KuwoFreeModeState> {
  const cfg = getKuwoFreeModeConfig()
  const cookie = store.getCookie('kw')
  const primaryUid = parseUid(cookie) || ''
  const byUid: NonNullable<KuwoFreeModeState['byUid']> = {}
  const itemUidMap: Record<string, string> = {}
  const seen = new Set<string>()
  const items = typeof store.listAccountItems === 'function' ? store.listAccountItems('kw') : []
  for (const item of items) {
    const c = store.getCookieOf('kw', item.id)
    const uid = parseUid(c) || ''
    itemUidMap[item.id] = uid
    if (!uid || seen.has(uid)) continue
    seen.add(uid)
    byUid[uid] = await probeUidState(uid)
  }
  if (primaryUid && !seen.has(primaryUid)) {
    byUid[primaryUid] = await probeUidState(primaryUid)
  }
  const primary = (primaryUid && byUid[primaryUid]) || Object.values(byUid)[0] || summaryOf('')
  return {
    configured: Boolean(cookie) || items.length > 0,
    config: cfg,
    running: roundRunning,
    nextRunAt,
    lanes: primary.lanes,
    today: primary.today,
    recommendation: primary.recommendation,
    lastRound,
    byUid,
    itemUidMap,
  }
}

/** 推荐下次该领哪本账：有声书取链优先 cyp，歌曲优先 freemium；music 默认关、仅显式开启才参与 */
export function recommendKuwoLane(
  lanes: KuwoFreeModeState['lanes'],
  cfg: KuwoFreeModeConfig,
): { lane: KuwoFreeLane; reason: string } {
  const enabled = (lane: KuwoFreeLane): boolean => {
    if (lane === 'music') return cfg.lanes?.music === true
    return cfg.lanes?.[lane] !== false
  }
  const usable = (lane: KuwoFreeLane): boolean => {
    const v = lanes[lane]
    if (!v || !v.ok || !enabled(lane)) return false
    if (typeof v.dayLimit === 'number' && typeof v.dayRemain === 'number' && v.dayRemain <= 0) return false
    return true
  }
  const cypOk = usable('cyp')
  const freemiumOk = usable('freemium')
  const musicOk = usable('music')
  if (!cypOk && !freemiumOk && !musicOk) return { lane: 'freemium', reason: '当前无可领取账本（未登录或日限耗尽）' }
  // 有声书场景：cyp 是听书会员账，优先保住 cyp 余量
  if (cypOk) return { lane: 'cyp', reason: '有声书章节需 cyp 听书会员时长，优先保住 cyp 余量' }
  if (freemiumOk) return { lane: 'freemium', reason: 'cyp 不可用，退到 freemium 会员歌曲账' }
  return { lane: 'music', reason: '仅 music 广告账可用（发放不稳，慎用）' }
}

/** 给面板/状态接口用的账本摘要（只读，不发请求）：今日次数、最近明细、上一轮结果 */
export function getKuwoFreeModeReport(): {
  today: { date: string; count: number; byLane: Record<KuwoFreeLane, number>; entries: KuwoFreeLedgerEntry[] }
  byUid?: Record<string, { count: number; byLane: Record<KuwoFreeLane, number>; entries: KuwoFreeLedgerEntry[] }>
  /** itemId → uid 映射（供前端账号行气泡按 uid 找对应账本） */
  itemUidMap?: Record<string, string>
  lastRound: KuwoFreeRoundReport | null
} {
  const today = todayEntries()
  const byLane: Record<KuwoFreeLane, number> = { freemium: 0, cyp: 0, music: 0 }
  const perUid: Record<string, KuwoFreeLedgerEntry[]> = {}
  const itemUidMap = getKuwoItemUidMap()
  for (const e of today) {
    const lane = e.lane as KuwoFreeLane
    if (lane in byLane) byLane[lane] += 1
    // 旧账本没有 uid 的条目归到主号，避免按 uid 统计后主号账本被漏掉
    const key = e.uid || itemUidMap[store.listAccountItems('kw').find(i => i.primary)?.id || ''] || 'unknown'
    ;(perUid[key] = perUid[key] || []).push(e)
  }
  const byUid: Record<string, { count: number; byLane: Record<KuwoFreeLane, number>; entries: KuwoFreeLedgerEntry[] }> = {}
  for (const [uid, list] of Object.entries(perUid)) {
    const l: Record<KuwoFreeLane, number> = { freemium: 0, cyp: 0, music: 0 }
    for (const e of list) if (e.lane in l) l[e.lane] += 1
    byUid[uid] = { count: list.length, byLane: l, entries: list.slice(-20) }
  }
  return {
    today: { date: dayKey(), count: today.length, byLane, entries: today.slice(-20) },
    byUid,
    itemUidMap,
    lastRound,
  }
}

export function getKuwoItemUidMap(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const item of store.listAccountItems('kw')) {
    out[item.id] = parseUid(store.getCookieOf('kw', item.id)) || ''
  }
  return out
}

/** 给单测用：绕过网络直接判断闸门条件（导出纯函数，便于断言边界） */
export function shouldClaimByTime(endTime: number, now: number): boolean {
  return !(endTime && endTime > now + HAS_TIME_MARGIN_MS)
}
