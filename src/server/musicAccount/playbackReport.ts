/**
 * 播放层听歌时长上报（一期：仅网易云 wy）。
 *
 * 和「自动听歌刷等级」（neteaseListening.ts）的区别：
 *   - 自动听歌是定时任务，自己挑歌、自己拉流、自己等待，为了刷等级；
 *   - 这里是用户自己正常听歌，播放器在前端累计真实已播秒数后回调上报，
 *     让平台账号把「用户确实听了这首歌」记进账号行为记录（和官方 App 一致）。
 *
 * 判定口径（用户 2026-12-23 定稿）：
 *   - 只有「账号取链」成功的播放才报：/api/music/url 返回 sourceId === 'account:<source>'；
 *     extra:<source>（汽水/B站服务端通道）、local-cache、extra-switch:、probe-switch: 一律不算。
 *   - 退回自定义音源的播放不报 —— 账号没被用到，平台侧也没有对应的播放行为可记。
 *
 * 隔离要求（互审结论）：
 *   - 独立账本 netease-playback-report-ledger.json，绝不写入 netease-listening-ledger.json，
 *     否则会占满自动听歌任务的每日首数配额（want = dailyTarget - state.played）。
 *   - 独立限流：同账号最小间隔、同账号同歌冷却、单账号每日上限、连续失败熔断。
 *   - 日志只写 账号名 + itemId + songId + 秒数 + 返回 code，绝不写 Cookie / token。
 */
import fs from 'node:fs'
import path from 'node:path'
import { getMusicAccountDataDir, getCookies } from './store'
import { isUserAllowed } from './permission'
import { reportNeteasePlay } from './neteaseListening'

// ---------------- 配置 ----------------

export interface PlaybackReportConfig {
  /** 总开关（默认开） */
  enabled: boolean
  /** 按平台开关：一期只有 wy */
  sources: Record<string, boolean>
  /** 至少播满多少秒才上报（前端也读这个值当阈值，不硬编码） */
  minSeconds: number
  /** 同账号两次上报的最小间隔（秒） */
  minIntervalSeconds: number
  /** 同账号同一首歌的冷却（分钟） */
  sameSongCooldownMinutes: number
  /** 单账号每日上报上限（次） */
  dailyLimit: number
}

function config(): any {
  return global.lx?.config || {}
}
function num(key: string, def: number, min: number, max: number): number {
  const v = Number(config()[key])
  if (!Number.isFinite(v)) return def
  return Math.min(max, Math.max(min, Math.floor(v)))
}

export function getPlaybackReportConfig(): PlaybackReportConfig {
  const c = config()
  const rawSources = c['musicAccount.playbackReport.sources']
  const sources: Record<string, boolean> = { wy: true }
  if (rawSources && typeof rawSources === 'object' && !Array.isArray(rawSources)) {
    for (const [k, v] of Object.entries(rawSources as Record<string, any>)) {
      sources[String(k)] = v !== false
    }
  }
  return {
    // 用户 2026-12-23 拍板：默认开（一期只对 wy 生效）
    enabled: c['musicAccount.playbackReport.enabled'] !== false,
    sources,
    minSeconds: num('musicAccount.playbackReport.minSeconds', 30, 5, 600),
    minIntervalSeconds: num('musicAccount.playbackReport.minIntervalSeconds', 3, 0, 600),
    sameSongCooldownMinutes: num('musicAccount.playbackReport.sameSongCooldownMinutes', 30, 0, 24 * 60),
    dailyLimit: num('musicAccount.playbackReport.dailyLimit', 200, 1, 5000),
  }
}

// ---------------- 独立账本 ----------------

const LEDGER_FILE = 'netease-playback-report-ledger.json'
const KEEP_DAYS = 14

interface ReportAccountEntry {
  id: string
  label: string
  /** 当天成功上报的次数 */
  count: number
  /** 当天最近一次成功上报的时刻（毫秒） */
  updatedAt: number
  /** 当天各首歌最近一次成功上报的时刻：songId -> 毫秒（同歌冷却跨重启仍生效） */
  songAt: Record<string, number>
}
interface ReportDay {
  date: string
  accounts: ReportAccountEntry[]
  updatedAt: number
}
interface ReportLedgerFile {
  version: number
  days: Record<string, ReportDay>
}
const EMPTY: ReportLedgerFile = { version: 1, days: {} }

function dayKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function ledgerPath(): string {
  return path.join(getMusicAccountDataDir(), LEDGER_FILE)
}
function readLedger(): ReportLedgerFile {
  try {
    if (!fs.existsSync(ledgerPath())) return { ...EMPTY, days: {} }
    const parsed = JSON.parse(fs.readFileSync(ledgerPath(), 'utf-8'))
    if (!parsed || typeof parsed !== 'object' || !parsed.days) return { ...EMPTY, days: {} }
    return { version: 1, days: parsed.days }
  } catch {
    return { ...EMPTY, days: {} }
  }
}
function writeLedger(data: ReportLedgerFile): void {
  try {
    const file = ledgerPath()
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (e: any) {
    console.log(`[平台账号] 播放上报账本写入失败（忽略）：${e?.message || e}`)
  }
}
function pruneLedger(data: ReportLedgerFile): void {
  const keys = Object.keys(data.days).sort()
  if (keys.length <= KEEP_DAYS) return
  for (const k of keys.slice(0, keys.length - KEEP_DAYS)) delete data.days[k]
}

function todayEntry(id: string): ReportAccountEntry | null {
  const day = readLedger().days[dayKey()]
  return day?.accounts?.find(a => a.id === id) || null
}

function recordReported(id: string, label: string, songId: string): void {
  const data = readLedger()
  const key = dayKey()
  const day: ReportDay = data.days[key] || { date: key, accounts: [], updatedAt: 0 }
  let e = day.accounts.find(a => a.id === id)
  if (!e) {
    e = { id, label, count: 0, updatedAt: 0, songAt: {} }
    day.accounts.push(e)
  }
  e.label = label
  e.count += 1
  e.updatedAt = Date.now()
  if (!e.songAt || typeof e.songAt !== 'object') e.songAt = {}
  e.songAt[songId] = Date.now()
  day.updatedAt = Date.now()
  data.days[key] = day
  pruneLedger(data)
  writeLedger(data)
}

// ---------------- 限流 / 熔断（进程内） ----------------

const lastReportAt = new Map<string, number>()
const lastSongAt = new Map<string, number>()
const failCount = new Map<string, number>()
const cooldownUntil = new Map<string, number>()

const FAIL_THRESHOLD = 3
const FAIL_COOLDOWN_MS = 10 * 60 * 1000

/** 同账号的上报串行执行：两条 weblog 背靠背发更容易被风控 */
const queues = new Map<string, Promise<any>>()
function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) || Promise.resolve()
  const next = prev.then(task, task)
  queues.set(key, next.catch(() => { /* 队列不断链 */ }))
  return next
}

// ---------------- 上报入口 ----------------

export interface PlaybackReportInput {
  source?: string
  sourceId?: string
  songId?: string
  playedSeconds?: number
  durationSec?: number
  playlistId?: string
  playId?: string
  /** 已通过鉴权的用户名（路由层传入）；空表示未认证，由路由层拦截 */
  username?: string | null
}

export interface PlaybackReportResult {
  /** 是否被受理（通过全部校验并成功上报） */
  accepted: boolean
  /** 是否真的发出去且平台返回成功 */
  reported: boolean
  /** 实际用于上报的秒数 */
  seconds: number
  /** 是否因去重（同歌冷却）跳过 */
  deduped: boolean
  /** 未受理/未上报的原因代码 */
  reason?: string
}

function refuse(reason: string, seconds = 0, deduped = false): PlaybackReportResult {
  return { accepted: false, reported: false, seconds, deduped, reason }
}

/** 秒数上界夹取：≥minSeconds 才够格；≤durationSec；再夹到 600 秒（平台侧合理单次时长） */
export function clampReportSeconds(playedSeconds: any, durationSec: any, minSeconds = 30): { ok: boolean; seconds: number } {
  const raw = Number(playedSeconds)
  if (!Number.isFinite(raw)) return { ok: false, seconds: 0 }
  let seconds = Math.floor(raw)
  if (seconds < minSeconds) return { ok: false, seconds: Math.max(0, seconds) }
  const dur = Number(durationSec)
  if (Number.isFinite(dur) && dur > 0) {
    // 播放器上报的秒数不该超过实际音频长度（留 5 秒容差给缓存/延迟）
    seconds = Math.min(seconds, Math.ceil(dur) + 5)
  }
  seconds = Math.min(600, seconds)
  if (seconds < minSeconds) return { ok: false, seconds }
  return { ok: true, seconds }
}

export async function reportPlayback(input: PlaybackReportInput): Promise<PlaybackReportResult> {
  const cfg = getPlaybackReportConfig()
  if (!cfg.enabled) return refuse('switch_off')
  const source = String(input.source || '').trim().toLowerCase()
  if (!source) return refuse('source_off')
  // 白名单：只有显式开了的平台才上报（一期配置里只有 wy: true）
  if (cfg.sources[source] !== true) return refuse('source_off')
  // 只认账号取链：sourceId 必须原样是 account:<source>
  if (String(input.sourceId || '') !== `account:${source}`) return refuse('not_account_channel')
  // 账号通道开关：总开关关掉后不该再往平台发
  if (config()['musicAccount.enabled'] !== true) return refuse('account_channel_off')

  const songId = String(input.songId || '').replace(/^wy_/, '').trim()
  if (source === 'wy' && !/^\d+$/.test(songId)) return refuse('bad_song_id')

  const sec = clampReportSeconds(input.playedSeconds, input.durationSec, cfg.minSeconds)
  if (!sec.ok) return refuse('too_short', sec.seconds)

  if (!isUserAllowed(input.username)) return refuse('not_allowed')

  const acct = pickPrimaryAccount(source)
  if (!acct) return refuse('no_account')

  const now = Date.now()
  const cool = cooldownUntil.get(acct.id) || 0
  if (now < cool) return refuse('cooldown', sec.seconds)

  const sameKey = `${acct.id}|${songId}`
  const memSongAt = lastSongAt.get(sameKey) || 0
  const ledSongAt = Number(todayEntry(acct.id)?.songAt?.[songId] || 0)
  const songAt = Math.max(memSongAt, ledSongAt)
  if (cfg.sameSongCooldownMinutes > 0 && songAt && now - songAt < cfg.sameSongCooldownMinutes * 60_000) {
    return refuse('same_song_cooldown', sec.seconds, true)
  }

  const entry = todayEntry(acct.id)
  if (entry && entry.count >= cfg.dailyLimit) return refuse('daily_limit', sec.seconds)

  const lastAt = lastReportAt.get(acct.id) || 0
  if (cfg.minIntervalSeconds > 0 && lastAt && now - lastAt < cfg.minIntervalSeconds * 1000) {
    return refuse('rate_limited', sec.seconds)
  }

  const playlistId = String(input.playlistId || '0') || '0'

  return await enqueue(acct.id, async () => {
    // 入队后再看一眼冷却（排队期间可能别的请求刚报过同一首）
    const qNow = Date.now()
    const qSong = Math.max(lastSongAt.get(sameKey) || 0, Number(todayEntry(acct.id)?.songAt?.[songId] || 0))
    if (cfg.sameSongCooldownMinutes > 0 && qSong && qNow - qSong < cfg.sameSongCooldownMinutes * 60_000) {
      return refuse('same_song_cooldown', sec.seconds, true)
    }
    lastReportAt.set(acct.id, qNow)
    try {
      const r = await reportNeteasePlay(acct.cookie, songId, playlistId, sec.seconds)
      if (r.ok) {
        lastSongAt.set(sameKey, Date.now())
        failCount.set(acct.id, 0)
        recordReported(acct.id, acct.label, songId)
        console.log(`[平台账号] 播放上报｜${acct.label}（${acct.id}）｜歌 ${songId}｜${sec.seconds}s：成功`)
        return { accepted: true, reported: true, seconds: sec.seconds, deduped: false }
      }
      const fails = (failCount.get(acct.id) || 0) + 1
      failCount.set(acct.id, fails)
      if (fails >= FAIL_THRESHOLD) {
        cooldownUntil.set(acct.id, Date.now() + FAIL_COOLDOWN_MS)
        failCount.set(acct.id, 0)
      }
      console.log(`[平台账号] 播放上报｜${acct.label}（${acct.id}）｜歌 ${songId}｜${sec.seconds}s：失败（start=${r.startCode ?? '-'} play=${r.playCode ?? '-'}）`)
      return refuse('upstream_failed', sec.seconds)
    } catch (e: any) {
      const fails = (failCount.get(acct.id) || 0) + 1
      failCount.set(acct.id, fails)
      if (fails >= FAIL_THRESHOLD) {
        cooldownUntil.set(acct.id, Date.now() + FAIL_COOLDOWN_MS)
        failCount.set(acct.id, 0)
      }
      console.log(`[平台账号] 播放上报｜${acct.label}（${acct.id}）｜歌 ${songId}｜${sec.seconds}s：异常（${e?.message || e}）`)
      return refuse('upstream_failed', sec.seconds)
    }
  })
}

/** 取该平台的主账号（播放上报只认主账号，和取链一致） */
function pickPrimaryAccount(source: string): { id: string; label: string; cookie: string } | null {
  try {
    const list = getCookies(source)
    const hit = list.find(a => a.primary) || list[0]
    if (!hit || !hit.cookie) return null
    return { id: hit.id, label: hit.label, cookie: hit.cookie }
  } catch {
    return null
  }
}

/** 供面板/诊断查看当天上报计数（只读，不发请求） */
export function getPlaybackReportSummary(): { today: { date: string; accounts: Array<{ id: string; label: string; count: number }> } | null } {
  const day = readLedger().days[dayKey()]
  if (!day) return { today: null }
  return {
    today: {
      date: day.date,
      accounts: (day.accounts || []).map(a => ({ id: a.id, label: a.label, count: a.count || 0 })),
    },
  }
}
