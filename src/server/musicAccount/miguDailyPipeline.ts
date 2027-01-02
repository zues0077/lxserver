/**
 * 咪咕每日任务流水线（2027-01-02 定案）——统一大脑。
 *
 * 每日顺序（北京时间）：
 *   1. 凌晨主阶段（默认 00:20~01:00 随机起跑）：
 *      国风听歌补缺口 → claimAllClaimable()（国风 10 豆 + 普通已达成档位豆一起领）
 *      → 国风视频补缺口 → claimAllClaimable()
 *      → 浏览社区(qsq) + 评论歌曲(comment)（各自独立开关/可单独设窗口）→ claimAllClaimable()
 *   2. 早上联动链（签到两件套窗口默认 07:30~08:30）：
 *      签到 → claimAllClaimable() → 缺口补足（紧跟签到，无独立窗口；普通满 7 档则 0 秒不播）
 *      → claimAllClaimable() → +5~15min 自动兑换检查（余额/时效规则不变）
 *      兜底：签到开关关但缺口补足开关开 → 默认 08:30 自触发。
 *   3. 固定硬窗不变：午间打卡 12:00~13:00、晚安打卡 22:00~23:00（dailyTask.ts 负责）。
 *   4. 晚间轻补领（默认 20:30~21:00，纯 HTTP 可关）。
 *
 * 职责分工：
 *   - lxserver（本模块）：缺口计算、claimAllClaimable()、风控闸门、排程、串行状态机、调青龙派单与接收回调。
 *   - 青龙（mg_pipe_worker.py）：持有设备租约锁在 R5S 上播国风歌单/视频 X 秒，完成后回调 /pipe/callback。
 *   - 本模块派单后不阻塞定时器（长任务后台异步推进），同一时刻全局只允许一条播放任务在设备上执行。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as store from './store'
import { getMusicAccountDataDir } from './store'
import { request, withTimeout } from './http'
import { mergePacmToken } from './resolvers/migu'
import { riskAccountGate, riskLineGate } from './riskGuard'
import { notify } from './notify.js'
import { fetchMiguAiBeanTasks, fetchMiguAiBeanBalance, claimMiguTierRewards, phoneFromLabel } from './miguAiBean'
import { claimMiguAiBean, runMiguDailySigns } from './miguAiBeanSchedule'
import { runMgProtocolDailyKind, claimMiguGfTask, queryMiguGfTasks, markGfProtocolReject, getGfProtocolRejectToday } from './dailyTask'

const LEDGER_FILE = 'migu-pipeline-ledger.json'
const TIMEOUT = 15000
/** 普通听歌满额兜底毫秒（当任务表为空/读取异常时使用；正常取 tasks 最大 needTime，实测 SONG_7=1785000ms） */
const DEFAULT_SONG_NEED_MS = 1785000
const GF_DEFAULT_NEED_MS = 1200000
/** 国风协议领奖 200011 冷却：同账号+kind 同一满额状态下 30 分钟内不重复打端点（非放弃，冷却后或满额进展时继续自动试） */
const GF_REJECT_COOLDOWN_MS = 30 * 60_000
const gfRejectState = new Map<string, { until: number; fullTime: number; code: string }>()
function gfRejectKey(itemId: string, kind: string): string { return `${bjDayKey()}|${itemId}|${kind}` }
function gfRejectCooldownActive(itemId: string, kind: string, st: { time: number }): boolean {
  const v = gfRejectState.get(gfRejectKey(itemId, kind))
  return !!(v && Date.now() < v.until && v.fullTime === st.time)
}
function gfRejectMark(itemId: string, kind: string, st: { time: number }, code: string): void {
  gfRejectState.set(gfRejectKey(itemId, kind), { until: Date.now() + GF_REJECT_COOLDOWN_MS, fullTime: st.time, code })
}
function gfRejectClear(itemId: string, kind: string): void {
  gfRejectState.delete(gfRejectKey(itemId, kind))
}

function config(): any { return (global as any).lx?.config || {} }

export interface MiguPipeConfig {
  enabled: boolean
  nightMainEnabled: boolean
  nightMainWindowStart: string
  nightMainWindowEnd: string
  gfSongEnabled: boolean
  gfVideoEnabled: boolean
  gfVideoWindowStart: string
  gfVideoWindowEnd: string
  qsqEnabled: boolean
  commentEnabled: boolean
  dailyWindowStart: string
  dailyWindowEnd: string
  dailyFollowNightMain: boolean
  signEnabled: boolean
  signWindowStart: string
  signWindowEnd: string
  morningCatchupEnabled: boolean
  morningCatchupFallbackTime: string
  songCatchupEnabled: boolean
  redeemEnabled: boolean
  eveningClaimEnabled: boolean
  eveningClaimWindowStart: string
  eveningClaimWindowEnd: string
  /** 青龙对接 */
  qlBase: string
  qlUsername: string
  qlPassword: string
  qlToken: string
  androidUserMap: string
}

export function getMiguPipeConfig(): MiguPipeConfig {
  const c = config()
  const bool = (k: string, def: boolean) => c[k] === undefined ? def : c[k] === true
  const str = (k: string, def: string) => typeof c[k] === 'string' && c[k].trim() ? c[k].trim() : def
  return {
    enabled: bool('musicAccount.mg.pipe.enabled', true),
    nightMainEnabled: bool('musicAccount.mg.pipe.nightMainEnabled', true),
    nightMainWindowStart: str('musicAccount.mg.pipe.nightMainWindowStart', '00:20'),
    nightMainWindowEnd: str('musicAccount.mg.pipe.nightMainWindowEnd', '01:00'),
    gfSongEnabled: bool('musicAccount.mg.pipe.gfSongEnabled', true),
    gfVideoEnabled: bool('musicAccount.mg.pipe.gfVideoEnabled', true),
    gfVideoWindowStart: str('musicAccount.mg.pipe.gfVideoWindowStart', ''),
    gfVideoWindowEnd: str('musicAccount.mg.pipe.gfVideoWindowEnd', ''),
    qsqEnabled: bool('musicAccount.mg.pipe.qsqEnabled', true),
    commentEnabled: bool('musicAccount.mg.pipe.commentEnabled', true),
    dailyWindowStart: str('musicAccount.mg.pipe.dailyWindowStart', ''),
    dailyWindowEnd: str('musicAccount.mg.pipe.dailyWindowEnd', ''),
    dailyFollowNightMain: c['musicAccount.mg.pipe.dailyWindowStart'] === undefined || c['musicAccount.mg.pipe.dailyWindowStart'] === '',
    signEnabled: bool('musicAccount.mg.pipe.signEnabled', true),
    signWindowStart: str('musicAccount.mg.pipe.signWindowStart', '07:30'),
    signWindowEnd: str('musicAccount.mg.pipe.signWindowEnd', '08:30'),
    morningCatchupEnabled: bool('musicAccount.mg.pipe.morningCatchupEnabled', true),
    morningCatchupFallbackTime: str('musicAccount.mg.pipe.morningCatchupFallbackTime', '08:30'),
    songCatchupEnabled: bool('musicAccount.mg.pipe.songCatchupEnabled', true),
    redeemEnabled: bool('musicAccount.mg.pipe.redeemEnabled', true),
    eveningClaimEnabled: bool('musicAccount.mg.pipe.eveningClaimEnabled', true),
    eveningClaimWindowStart: str('musicAccount.mg.pipe.eveningClaimWindowStart', '20:30'),
    eveningClaimWindowEnd: str('musicAccount.mg.pipe.eveningClaimWindowEnd', '21:00'),
    qlBase: str('musicAccount.mg.pipe.qlBase', 'http://192.168.1.246:8200'),
    qlUsername: str('musicAccount.mg.pipe.qlUsername', 'admin'),
    qlPassword: str('musicAccount.mg.pipe.qlPassword', ''),
    qlToken: str('musicAccount.mg.pipe.qlToken', ''),
    androidUserMap: str('musicAccount.mg.pipe.androidUserMap', 'a8c6cadcb:0,a115f2b5c:10'),
  }
}

// ───────────────────────── 北京时间工具 ─────────────────────────
function bjDayKey(now: number = Date.now()): string {
  const d = new Date(now + 8 * 3600_000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}
function bjMidnight(now: number = Date.now()): number {
  return Math.floor((now + 8 * 3600_000) / 86400_000) * 86400_000 - 8 * 3600_000
}
function hhmmMin(s: string): number {
  const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return NaN
  const h = Number(m[1]), mm = Number(m[2])
  return h >= 0 && h <= 23 && mm >= 0 && mm <= 59 ? h * 60 + mm : NaN
}
function validWin(s: string): boolean { return Number.isFinite(hhmmMin(s)) }

/** 计算下一个落在 [start,end] 北京时间窗口内的随机时刻；若 now 已在窗口内则立即（或 1 分钟后）触发 */
export function nextWindowOccur(start: string, end: string, now: number = Date.now()): number {
  const s = validWin(start) ? hhmmMin(start) : 0
  let e = validWin(end) ? hhmmMin(end) : s + 40
  if (e < s) e = s
  const mid = bjMidnight(now)
  const dayStart = mid + s * 60_000
  const dayEnd = mid + e * 60_000
  if (now >= dayStart - 60_000 && now <= dayEnd) {
    // 当前已在窗口内（比如刚开机/刚改配置），1~2 分钟内触发而不是推到明天
    return now + 60_000 + Math.floor(Math.random() * 60_000)
  }
  if (dayEnd > now) {
    return dayStart + Math.floor(Math.random() * (dayEnd - dayStart + 1))
  }
  return dayStart + 86400_000 + Math.floor(Math.random() * Math.max(1, dayEnd - dayStart))
}

// ───────────────────────── 运行账本（防同一天重跑，支持手动/半阶段追踪） ─────────────────────────
interface PipeLedgerEntry { at: number; kind: string; itemId?: string; ok: boolean; detail?: string }
interface PipeLedger { version: number; days: Record<string, PipeLedgerEntry[]> }
function ledgerPath(): string { return path.join(getMusicAccountDataDir(), LEDGER_FILE) }
function readLedger(): PipeLedger {
  try {
    const d = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'))
    if (d && d.days) return d
  } catch { /* 首次 */ }
  return { version: 1, days: {} }
}
function writeLedger(l: PipeLedger): void {
  try {
    fs.writeFileSync(ledgerPath() + '.tmp', JSON.stringify(l, null, 2))
    fs.renameSync(ledgerPath() + '.tmp', ledgerPath())
  } catch { /* 忽略 */ }
}
function logStep(kind: string, ok: boolean, detail: string, itemId?: string): void {
  const l = readLedger()
  const day = bjDayKey()
  l.days[day] = l.days[day] || []
  l.days[day].push({ at: Date.now(), kind, itemId, ok, detail: detail.slice(0, 400) })
  const days = Object.keys(l.days).sort()
  while (days.length > 14) delete l.days[days.shift()!]
  writeLedger(l)
}
function hasStepToday(kind: string, itemId?: string): boolean {
  const list = readLedger().days[bjDayKey()] || []
  return list.some(e => e.kind === kind && e.ok && (itemId === undefined || e.itemId === itemId))
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const rand = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1))

// ───────────────────────── 账号映射与设备进度查询 ─────────────────────────
function parseUserMap(raw: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const part of String(raw || '').split(',')) {
    const [k, v] = part.trim().split(':')
    if (k && v !== undefined && /^\d+$/.test(v.trim())) out[k.trim()] = Number(v.trim())
  }
  return out
}
/** 默认用户顺序映射：u0=主账号，u10=其余按列表顺序；显式 androidUserMap 优先 */
export function resolveAndroidUser(itemId: string, index: number, items: Array<{ id: string; primary?: boolean }>, cfg: MiguPipeConfig): number {
  const explicit = parseUserMap(cfg.androidUserMap)
  if (explicit[itemId] !== undefined) return explicit[itemId]
  const prim = items.find(i => i.primary)
  if (prim && prim.id === itemId) return 0
  if (index === 0) return 0
  return 10
}

export interface MgAccountGaps {
  itemId: string
  label?: string
  ok: boolean
  error?: string
  songTimeMs: number
  songNeedMs: number
  songAllDone: boolean
  gfSongTimeMs: number
  gfSongNeedMs: number
  gfVideoTimeMs: number
  gfVideoNeedMs: number
  gfSongClaimed: boolean
  gfVideoClaimed: boolean
}

/** 只读拉取单账号的歌单/国风实时进度与缺口 */
export async function fetchMiguAccountGaps(itemId: string): Promise<MgAccountGaps> {
  const item = store.getCookies('mg').find(i => i.id === itemId)
  const cookie = store.getCookieOf('mg', itemId)
  const base: MgAccountGaps = {
    itemId, label: item?.label || itemId, ok: false,
    songTimeMs: 0, songNeedMs: DEFAULT_SONG_NEED_MS, songAllDone: false,
    gfSongTimeMs: 0, gfSongNeedMs: GF_DEFAULT_NEED_MS, gfVideoTimeMs: 0, gfVideoNeedMs: GF_DEFAULT_NEED_MS,
    gfSongClaimed: false, gfVideoClaimed: false,
  }
  if (!cookie) return { ...base, error: '无 Cookie' }
  try {
    const task = await fetchMiguAiBeanTasks(cookie, undefined, phoneFromLabel(item?.label))
    if (task.newPacmtoken) {
      try {
        const next = mergePacmToken(cookie, task.newPacmtoken)
        if (next !== cookie) store.refreshCookie('mg', next, itemId)
      } catch { /* 忽略续票写回异常 */ }
    }
    if (task.ok) {
      const maxNeed = task.tasks.reduce((m, t) => Math.max(m, Number(t.needTime) || 0), 0) || DEFAULT_SONG_NEED_MS
      base.songTimeMs = task.songTime
      base.songNeedMs = task.allCompleted ? 0 : Math.max(0, maxNeed - task.songTime)
      base.songAllDone = !!task.allCompleted
      base.ok = true
    } else {
      base.error = task.error || 'song-task 读取失败'
    }
    // 国风查询用最新 cookie（可能刚续票）
    const freshCookie = store.getCookieOf('mg', itemId) || cookie
    const gf = await queryMiguGfTasks(freshCookie)
    const s = gf['gfdd-song']
    const v = gf['gfdd-video']
    if (s) {
      base.gfSongTimeMs = s.time
      base.gfSongNeedMs = s.rceiveTime > 0 ? 0 : Math.max(0, (s.needTime || GF_DEFAULT_NEED_MS) - s.time)
      base.gfSongClaimed = s.rceiveTime > 0
    }
    if (v) {
      base.gfVideoTimeMs = v.time
      base.gfVideoNeedMs = v.rceiveTime > 0 ? 0 : Math.max(0, (v.needTime || GF_DEFAULT_NEED_MS) - v.time)
      base.gfVideoClaimed = v.rceiveTime > 0
    }
  } catch (e: any) {
    base.error = e?.message || String(e)
  }
  return base
}

// ───────────────────────── 铁律：收尾全领 claimAllClaimable() ─────────────────────────
export interface ClaimAllResult {
  itemId: string
  label?: string
  skipped?: string
  tierClaimed: number
  gfClaimed: string[]
  details: string[]
}

/** 把一个账号当前所有能领的豆全部领掉（普通 7 档 status==1 全领 + 国风已满未领全领） */
export async function claimAllClaimable(itemId: string, opts: { source?: 'schedule' | 'manual'; tag?: string } = {}): Promise<ClaimAllResult> {
  const item = store.getCookies('mg').find(i => i.id === itemId)
  const label = item?.label || itemId
  const out: ClaimAllResult = { itemId, label, tierClaimed: 0, gfClaimed: [], details: [] }
  const cookie = store.getCookieOf('mg', itemId)
  if (!cookie) return { ...out, skipped: 'no_account' }
  const acctGate = riskAccountGate('mg', itemId)
  if (acctGate.blocked) return { ...out, skipped: 'risk_blocked', details: [acctGate.reason || '账号风控闸拦截'] }

  // 1. 普通档位豆全领（复用 claimMiguTierRewards：自带 status==1 过滤、续票、1~3s 档位间隔）
  const lineTier = riskLineGate('mg', itemId, 'receive-task-rewards')
  if (!lineTier.blocked) {
    try {
      const r = await claimMiguTierRewards({ cookie, itemId, msisdnHint: phoneFromLabel(item?.label) })
      out.tierClaimed = r.claimed || 0
      out.details.push(`档位豆 claimed=${r.claimed} (${(r.items || []).map(i => `${i.name}:${i.ok ? 'ok' : i.code}`).join(',') || r.skipped || '-'})`)
      if (r.newPacmtoken) {
        try {
          const next = mergePacmToken(cookie, r.newPacmtoken)
          if (next !== cookie) store.refreshCookie('mg', next, itemId)
        } catch { /* 忽略 */ }
      }
    } catch (e: any) {
      out.details.push(`档位豆异常 ${e?.message || e}`)
    }
  } else {
    out.details.push(`档位豆风控跳过 ${lineTier.reason}`)
  }
  await sleep(rand(3000, 8000))

  // 2. 国风任务全领（以实时 query-tasks 的 time/rceiveTime 为准，gfClaim 内再过 inner-task-report 风控闸）
  try {
    const freshCookie = store.getCookieOf('mg', itemId) || cookie
    const gf = await queryMiguGfTasks(freshCookie)
    for (const k of ['gfdd-song', 'gfdd-video'] as const) {
      const st = gf[k]
      if (st && st.time >= (st.needTime || GF_DEFAULT_NEED_MS) && st.rceiveTime === 0) {
        // 200011 = 已领过（重复领奖被拒）：当日登记后直接跳过，不再打端点
        if (getGfProtocolRejectToday(itemId)[k]) {
          out.details.push(`${k}: 已领过（200011 重复领奖拒绝），当日不再重试`)
          continue
        }
        if (gfRejectCooldownActive(itemId, k, st)) {
          out.details.push(`${k}: 领取冷却中（稍后自动重试）`)
          continue
        }
        const r = await claimMiguGfTask(k, itemId, opts.source || 'schedule')
        if (r.code === '200011') {
          gfRejectMark(itemId, k, st, r.code)
          markGfProtocolReject(itemId, k, r.code)
          out.details.push(`${k}: 已领过（200011 重复领奖拒绝），当日不再重试`)
        } else {
          if (r.ok && r.code !== 'not_full') gfRejectClear(itemId, k)
          out.details.push(`${k}: ok=${r.ok} ${r.code || ''} ${r.detail || ''}`)
          if (r.ok) out.gfClaimed.push(k)
        }
        await sleep(rand(3000, 8000))
      } else if (st) {
        if (st.rceiveTime > 0) gfRejectClear(itemId, k)
        out.details.push(`${k}: 未满足领取条件 time=${st.time} rceiveTime=${st.rceiveTime}`)
      }
    }
  } catch (e: any) {
    out.details.push(`国风查询异常 ${e?.message || e}`)
  }
  logStep('claimAll', out.tierClaimed > 0 || out.gfClaimed.length > 0 || out.details.length > 0, out.details.join(' | '), itemId)
  console.log(`[任务][咪咕][pipeline] ${JSON.stringify({ event: 'claimAll', tag: opts.tag || '', itemId, label, tierClaimed: out.tierClaimed, gfClaimed: out.gfClaimed, details: out.details })}`)
  return out
}

// ───────────────────────── 青龙对接（派单播放任务） ─────────────────────────
let qlJwtCache: { token: string; expMs: number } | null = null

async function qlHttp(method: string, pathName: string, body?: any, retryAuth: boolean = true): Promise<{ code: number; data?: any; message?: string }> {
  const cfg = getMiguPipeConfig()
  let token = qlJwtCache && Date.now() < qlJwtCache.expMs - 60_000 ? qlJwtCache.token : ''
  if (!token && cfg.qlToken) token = cfg.qlToken
  if (!token && cfg.qlPassword) {
    const lr = await withTimeout(request(cfg.qlBase.replace(/\/$/, '') + '/api/user/login', {
      method: 'post', timeout: 10000,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: cfg.qlUsername, password: cfg.qlPassword }),
    }), 10000, '青龙登录')
    const lbody: any = lr?.body || {}
    token = String(lbody?.data?.token || '')
    if (token) {
      let expMs = Date.now() + 7 * 86400_000
      try {
        const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8'))
        if (payload.exp) expMs = Number(payload.exp) * 1000
      } catch { /* 忽略解析失败 */ }
      qlJwtCache = { token, expMs }
    }
  }
  if (!token) throw new Error('未配置青龙 JWT/密码，无法派发设备任务')
  const res = await withTimeout(request(cfg.qlBase.replace(/\/$/, '') + pathName, {
    method: method.toLowerCase() as any, timeout: TIMEOUT,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), TIMEOUT, '青龙API ' + pathName)
  const code = Number(res?.body?.code ?? res?.statusCode ?? 500)
  if (code === 401 && retryAuth && cfg.qlPassword) {
    qlJwtCache = null
    return qlHttp(method, pathName, body, false)
  }
  return { code, data: res?.body?.data, message: res?.body?.message }
}

export interface QlPlayJob {
  itemId: string
  androidUser: number
  mode: 'gf-song' | 'gf-video' | 'both-song'
  seconds: number
  label: string
}

let playChain: Promise<void> = Promise.resolve()
let activePlayJob: { label: string; startedAt: number; token: string } | null = null

export function isPipePlaying(): boolean { return activePlayJob !== null }

/** 串行派发一个青龙播放任务，并等待回调（超时保护）；跑完立即 claimAllClaimable 全领 */
function enqueuePlayJob(job: QlPlayJob): Promise<{ ok: boolean; detail: string }> {
  const run = playChain.then(() => executePlayJob(job))
  playChain = run.then(() => undefined, () => undefined)
  return run
}

async function executePlayJob(job: QlPlayJob): Promise<{ ok: boolean; detail: string }> {
  const cfg = getMiguPipeConfig()
  // 风控熔断检查：账号已熔断就不派设备任务
  const acctGate = riskAccountGate('mg', job.itemId)
  if (acctGate.blocked) {
    logStep('play', false, `账号风控闸拦截未派发：${acctGate.reason}`, job.itemId)
    return { ok: false, detail: acctGate.reason || '账号风控熔断中，未派发设备任务' }
  }
  if (job.seconds <= 0) {
    logStep('play', true, `缺口为 0，无需播放（${job.label}）`, job.itemId)
    return { ok: true, detail: '缺口为 0，跳过播放' }
  }
  if (!cfg.qlPassword && !cfg.qlToken) {
    return { ok: false, detail: '未配置青龙密码/Token，无法派单（仅跳过设备播放）' }
  }
  const token = `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
  const callbackUrl = `http://192.168.1.246:17950/api/music/accounts/mg/pipe/callback`
  // 派单方式：更新固定环境变量 MIGU_PIPE_JOB_JSON（PUT /api/envs 单对象），运行常驻禁用的 worker cron。
  // 先确保环境变量存在并写入本次任务 JSON
  const envListRes = await qlHttp('get', '/api/envs')
  const envList: any[] = Array.isArray(envListRes.data) ? envListRes.data : (envListRes.data?.data || [])
  const existEnv = envList.find(e => e.name === 'MIGU_PIPE_JOB_JSON')
  const jobJson = JSON.stringify({ ...job, token })
  if (existEnv) {
    const r = await qlHttp('put', '/api/envs', { id: Number(existEnv.id), name: 'MIGU_PIPE_JOB_JSON', value: jobJson, remarks: 'migu pipeline transient job' })
    if (r.code !== 200) throw new Error(`更新 MIGU_PIPE_JOB_JSON 失败 code=${r.code}`)
  } else {
    const r = await qlHttp('post', '/api/envs', [{ name: 'MIGU_PIPE_JOB_JSON', value: jobJson, remarks: 'migu pipeline transient job' }])
    if (r.code !== 200) throw new Error(`创建 MIGU_PIPE_JOB_JSON 失败 code=${r.code}`)
  }

  // 常驻禁用的 worker cron（手动 run 时青龙仍会加载全部非禁用 env 到环境变量，MIGU_PIPE_JOB_JSON 随之注入）
  const cronsRes = await qlHttp('get', '/api/crons')
  const list: any[] = Array.isArray(cronsRes.data) ? cronsRes.data : (cronsRes.data?.data || [])
  const cron = list.find(c => c.name === '咪咕流水线_设备播放worker')
  const inlineCmd = 'task migu_pipe_worker.py'
  let tmpId: number
  if (!cron) {
    const created = await qlHttp('post', '/api/crons', { name: '咪咕流水线_设备播放worker', command: inlineCmd, schedule: '0 4 * * *' })
    tmpId = Number(created.data?.id)
  } else {
    tmpId = Number(cron.id)
  }
  if (!tmpId) throw new Error('青龙创建/查找 worker cron 失败')
  await qlHttp('put', '/api/crons/disable', [tmpId])

  activePlayJob = { label: job.label, startedAt: Date.now(), token }
  logStep('dispatch', true, `${job.label} 派单 ${job.seconds}s (androidUser=${job.androidUser})`, job.itemId)
  try {
    const runRes = await qlHttp('put', '/api/crons/run', [tmpId])
    if (runRes.code !== 200) throw new Error(`青龙 run 失败 code=${runRes.code} ${runRes.message || ''}`)
    // 等待回调（执行秒数 + 15min 恢复/冷启余量），worker 回调写入 pipeCallbacks[token]
    const maxWaitMs = (job.seconds + 15 * 60) * 1000
    const t0 = Date.now()
    while (Date.now() - t0 < maxWaitMs) {
      await sleep(10_000)
      const cb = pipeCallbacks[token]
      if (cb) {
        delete pipeCallbacks[token]
        const ok = !!cb.ok
        logStep('play', ok, `${job.label} 完成: ${cb.detail || ''} (耗时 ${Math.round((Date.now() - t0) / 1000)}s)`, job.itemId)
        // 铁律：播放任务一结束，立即全领所有能领的豆
        const claimRes = await claimAllClaimable(job.itemId, { tag: job.label + '后全领' })
        return { ok, detail: `${cb.detail || ''}；全领: 档位豆+${claimRes.tierClaimed} 国风[${claimRes.gfClaimed.join(',')}]` }
      }
      // 账号若已被风控熔断，可提前中止等待（设备端任务有自身最大时长保护）
      const gate = riskAccountGate('mg', job.itemId)
      if (gate.blocked) {
        return { ok: false, detail: `等待期间触发风控熔断：${gate.reason}` }
      }
    }
    logStep('play', false, `${job.label} 等待回调超时`, job.itemId)
    try { notify('device', '咪咕流水线播放超时', `${job.label} 超过最大等待时间未收到青龙回调，请检查 R5S 状态`) } catch { /* 忽略 */ }
    return { ok: false, detail: '等待设备回调超时' }
  } finally {
    activePlayJob = null
  }
}

const pipeCallbacks: Record<string, { ok: boolean; detail: string; at: number }> = {}

/** 接收青龙 worker 完成回调（server.ts 路由调用；callback 同时立即触发一次全领的兜底由 executePlayJob 负责） */
export function reportPipeCallback(body: { token?: string; ok?: boolean; detail?: string; itemId?: string }): { ok: boolean } {
  const token = String(body?.token || '')
  if (!token) return { ok: false }
  pipeCallbacks[token] = { ok: !!body.ok, detail: String(body.detail || '').slice(0, 500), at: Date.now() }
  return { ok: true }
}

// ───────────────────────── 业务阶段函数（可单阶段手动触发） ─────────────────────────

/** 单账号缺口补足：国风缺口 + 普通 songTime 缺口；返回播了多少秒 */
export async function runGapFillForAccount(itemId: string, opts: { includeSong?: boolean; tag?: string; maxRounds?: number } = {}): Promise<{ detail: string }> {
  const includeSong = opts.includeSong !== false
  const maxRounds = Math.min(3, Math.max(1, Number(opts.maxRounds) || 3))
  const items = store.getCookies('mg')
  const idx = Math.max(0, items.findIndex(i => i.id === itemId))
  const user = resolveAndroidUser(itemId, idx, items, getMiguPipeConfig())
  const notes: string[] = []
  let gaps = await fetchMiguAccountGaps(itemId)
  if (!gaps.ok) return { detail: `进度读取失败：${gaps.error || '-'}` }

  for (let round = 1; round <= maxRounds; round++) {
    const tag = `${opts.tag || '缺口补足'}${round > 1 ? `·补第${round}轮` : ''}`
    const before = gaps
    // 第一步：国风听歌缺口
    const gfSongSec = Math.ceil(before.gfSongNeedMs / 1000)
    if (gfSongSec > 0) {
      const r = await enqueuePlayJob({ itemId, androidUser: user, mode: 'gf-song', seconds: gfSongSec, label: `国风听歌补缺口${Math.round(gfSongSec / 60)}分(${tag})` })
      notes.push(r.detail)
    } else {
      notes.push(`国风听歌已达标/已领(gf.time=${before.gfSongTimeMs})无需播放`)
    }

    // 第二步：普通 songTime 缺口（重读账本，国风 20 分钟可能已经喂满普通 7 档）
    if (includeSong) {
      gaps = await fetchMiguAccountGaps(itemId)
      const songSec = Math.ceil(gaps.songNeedMs / 1000)
      if (songSec > 0) {
        const r = await enqueuePlayJob({ itemId, androidUser: user, mode: 'gf-song', seconds: songSec, label: `普通听歌缺口补足${Math.round(songSec / 60)}分(${tag})` })
        notes.push(r.detail)
      } else {
        notes.push(`普通7档已满(songTime=${gaps.songTimeMs}ms) 0秒跳过补播`)
      }
    }
    // 第三步：国风视频缺口兜底（凌晨因熔断/异常未跑成时早上顺手补齐）
    const cfg0 = getMiguPipeConfig()
    if (cfg0.gfVideoEnabled && includeSong) {
      gaps = await fetchMiguAccountGaps(itemId)
      const vSec = Math.ceil(gaps.gfVideoNeedMs / 1000)
      if (vSec > 0 && !gaps.gfVideoClaimed) {
        const r = await enqueuePlayJob({ itemId, androidUser: user, mode: 'gf-video', seconds: vSec, label: `国风视频缺口补足${Math.round(vSec / 60)}分(${tag})` })
        notes.push(r.detail)
      }
    }
    // 回读校验：对比本轮起跑缺口与当前缺口，判断是否发生计次折损
    await claimAllClaimable(itemId, { tag: tag + '收尾全领' })
    const after = await fetchMiguAccountGaps(itemId)
    if (!after.ok) {
      notes.push('回读任务表失败，停止补轮')
      break
    }
    gaps = after
    const remaining = Math.ceil((gaps.songNeedMs + gaps.gfSongNeedMs + (cfg0.gfVideoEnabled && includeSong && !gaps.gfVideoClaimed ? gaps.gfVideoNeedMs : 0)) / 1000)
    if (remaining <= 0) {
      notes.push(`回读校验通过：全部缺口已清（songTime=${gaps.songTimeMs}ms）`)
      break
    }
    // 若本轮仅派 0 秒（无需播放却仍有缺口，多为领奖/权限或接口口径异常），重派不会改善，直接停
    const dispatched = notes.some(n => n.includes('派单') || n.includes('完成:'))
    if (!dispatched || round >= maxRounds) {
      if (remaining > 0) {
        logStep('gapFillIncomplete', false, `补满${round}轮后仍余 ${remaining}s（songNeed=${gaps.songNeedMs}ms gfSongNeed=${gaps.gfSongNeedMs}ms gfVideoNeed=${gaps.gfVideoNeedMs}ms）`, itemId)
        notes.push(`回读校验：${round}轮后仍余 ${remaining}s，已留痕停手防空转`)
      }
      break
    }
    // 计次折损/结算延迟：等待 5~8 分钟让平台结算，再派下一轮
    const waitMs = rand(5 * 60_000, 8 * 60_000)
    logStep('gapFillRecheck', true, `第${round}轮回读仍余 ${remaining}s（songTime=${gaps.songTimeMs}ms），${Math.round(waitMs / 60000)}分后补第${round + 1}轮`, itemId)
    notes.push(`回读校验余 ${remaining}s，${Math.round(waitMs / 60000)}分后补下一轮`)
    await sleep(waitMs)
    gaps = await fetchMiguAccountGaps(itemId)
    if (!gaps.ok) break
  }
  return { detail: notes.join('；') }
}

/** 国风视频缺口补足（可单独触发；受窗口开关约束由调用方判断） */
export async function runGfVideoForAccounts(): Promise<void> {
  const cfg = getMiguPipeConfig()
  const items = store.getCookies('mg')
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (!cfg.gfVideoEnabled) break
    const gaps = await fetchMiguAccountGaps(item.id)
    const sec = Math.ceil(gaps.gfVideoNeedMs / 1000)
    const user = resolveAndroidUser(item.id, i, items, cfg)
    if (sec > 0) {
      await enqueuePlayJob({ itemId: item.id, androidUser: user, mode: 'gf-video', seconds: sec, label: `国风视频补缺口${Math.round(sec / 60)}分` })
    } else {
      logStep('gf-video', true, `国风视频无需播放（time=${gaps.gfVideoTimeMs}, 已领=${gaps.gfVideoClaimed}）`, item.id)
      await claimAllClaimable(item.id, { tag: '国风视频已达标补领' })
    }
    await sleep(rand(60_000, 120_000))
  }
}

/** 凌晨主阶段（顺序：国风听歌→全领→国风视频→全领→qsq/comment→全领；全部账号严格串行） */
export async function runNightMain(opts: { source?: 'schedule' | 'manual'; ignoreWindow?: boolean; _retry?: number } = {}): Promise<{ summary: string[] }> {
  const cfg = getMiguPipeConfig()
  if (!cfg.enabled && opts.source !== 'manual') return { summary: ['流水线总开关已关'] }
  if (!cfg.nightMainEnabled && opts.source !== 'manual') return { summary: ['凌晨主阶段开关已关'] }
  const items = store.getCookies('mg')
  const summary: string[] = []
  // 熔断顺延：起跑遇账号风控熔断（例如熔断到 01:16 而窗口 00:30），30 分钟后自动重试（限 04:00 前且最多 6 次）
  if (opts.source !== 'manual' && (opts._retry || 0) < 6 && items.length > 0 && riskAccountGate('mg', items[0].id).blocked) {
    const bjHour = new Date(Date.now() + 8 * 3600_000).getUTCHours()
    if (bjHour < 4) {
      logStep('nightMainDefer', true, '起跑时账号风控熔断未解除，30 分钟后自动重试')
      const t = setTimeout(() => {
        void runNightMain({ source: 'schedule', _retry: (opts._retry || 0) + 1 }).catch(e => console.log('[任务][咪咕][pipeline] 熔断后补跑异常:', e?.message || e))
      }, 30 * 60_000)
      if (typeof t.unref === 'function') t.unref()
      return { summary: ['起跑时风控熔断中，已排 30 分钟后自动重试'] }
    }
  }

  // 协议类任务（qsq/comment）单独窗口处理：仅当未启用独立窗口（dailyFollowNightMain）时才在凌晨主阶段内做
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (cfg.gfSongEnabled) {
      const gaps = await fetchMiguAccountGaps(item.id)
      const sec = Math.ceil(gaps.gfSongNeedMs / 1000)
      const user = resolveAndroidUser(item.id, i, items, cfg)
      if (sec > 0) {
        const r = await enqueuePlayJob({ itemId: item.id, androidUser: user, mode: 'gf-song', seconds: sec, label: '凌晨国风听歌' })
        summary.push(`${item.label || item.id} 听歌: ${r.detail}`)
      } else {
        await claimAllClaimable(item.id, { tag: '凌晨国风听歌已达标' })
        summary.push(`${item.label || item.id} 国风听歌缺口 0，已全领`)
      }
    }
    // 国风视频：若单独设置了 gfVideoWindowStart 则交给独立定时器跑，否则跟随凌晨主阶段
    const videoStandalone = !!cfg.gfVideoWindowStart
    if (cfg.gfVideoEnabled && !videoStandalone) {
      await sleep(rand(60_000, 120_000))
      const gaps = await fetchMiguAccountGaps(item.id)
      const sec = Math.ceil(gaps.gfVideoNeedMs / 1000)
      const user = resolveAndroidUser(item.id, i, items, cfg)
      if (sec > 0) {
        const r = await enqueuePlayJob({ itemId: item.id, androidUser: user, mode: 'gf-video', seconds: sec, label: '凌晨国风视频' })
        summary.push(`${item.label || item.id} 视频: ${r.detail}`)
      } else {
        await claimAllClaimable(item.id, { tag: '凌晨国风视频已达标' })
        summary.push(`${item.label || item.id} 国风视频缺口 0，已全领`)
      }
    }
    if (cfg.dailyFollowNightMain) {
      await runDailyKindsForItem(item.id, item.label, cfg, summary)
    }
    if (i < items.length - 1) await sleep(rand(60_000, 120_000))
    if (curRiskActive()) break
  }
  logStep('nightMain', true, summary.join(' | ') || '无执行项')
  return { summary }
}

function curRiskActive(): boolean {
  // 平台级熔断粗查：若主账号已熔断则后续账号大概率连坐，保守中止本阶段后续设备播放
  const items = store.getCookies('mg')
  return items.length > 0 && !!riskAccountGate('mg', items[0].id).blocked
}

async function runDailyKindsForItem(itemId: string, label: string | undefined, cfg: MiguPipeConfig, summary: string[]): Promise<void> {
  if (cfg.qsqEnabled) {
    const r = await runMgProtocolDailyKind('qsq', itemId, { source: 'schedule' })
    summary.push(`${label || itemId} 浏览社区: ok=${r.ok} ${r.skipped || ''} ${r.detail || ''}`)
    await sleep(rand(30_000, 120_000))
  }
  if (cfg.commentEnabled) {
    const r = await runMgProtocolDailyKind('comment', itemId, { source: 'schedule' })
    summary.push(`${label || itemId} 评论: ok=${r.ok} ${r.skipped || ''} ${r.detail || ''}`)
  }
  await claimAllClaimable(itemId, { tag: '日常协议任务后全领' })
}

export async function runStandaloneDailyKinds(): Promise<{ summary: string[] }> {
  const cfg = getMiguPipeConfig()
  const summary: string[] = []
  for (const item of store.getCookies('mg')) {
    await runDailyKindsForItem(item.id, item.label, cfg, summary)
    await sleep(rand(60_000, 120_000))
  }
  logStep('dailyKinds', true, summary.join(' | '))
  return { summary }
}

/** 早上联动链：签到 → 全领 → 缺口补足 → 全领 → +5~15min 自动兑换 */
export async function runMorningChain(opts: { source?: 'schedule' | 'manual'; _retry?: number } = {}): Promise<{ summary: string[] }> {
  const cfg = getMiguPipeConfig()
  const summary: string[] = []
  const source = opts.source || 'schedule'
  if (!cfg.enabled && source !== 'manual') return { summary: ['流水线总开关已关'] }
  const mItems = store.getCookies('mg')
  if (source !== 'manual' && (opts._retry || 0) < 2 && mItems.length > 0 && riskAccountGate('mg', mItems[0].id).blocked) {
    const t = setTimeout(() => {
      void runMorningChain({ source: 'schedule', _retry: (opts._retry || 0) + 1 }).catch(e => console.log('[任务][咪咕][pipeline] 早上链补跑异常:', e?.message || e))
    }, 30 * 60_000)
    if (typeof t.unref === 'function') t.unref()
    logStep('morningDefer', true, '签到时风控熔断未解除，30 分钟后自动重试')
    return { summary: ['风控熔断中，已排 30 分钟后重试'] }
  }

  if (cfg.signEnabled || source === 'manual') {
    const signs = await runMiguDailySigns({ source: source === 'manual' ? 'manual' : 'schedule' })
    summary.push(`签到: ${signs.map(s => `${s.itemId}:${s.results.map(r => r.ok ? 'ok' : 'fail').join('/')}`).join(',')}`)
    // 签到完立即全领所有账号
    for (const item of store.getCookies('mg')) {
      await claimAllClaimable(item.id, { tag: '签到后全领' })
    }
  }
  if (cfg.morningCatchupEnabled) {
    const items = store.getCookies('mg')
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      try {
        const r = await runGapFillForAccount(item.id, { includeSong: cfg.songCatchupEnabled, tag: '早上缺口补足' })
        summary.push(`${item.label || item.id} 早上补差: ${r.detail}`)
      } catch (e: any) {
        logStep('morningCatchupError', false, `${item.label || item.id} 补差异常：${e?.message || e}`, item.id)
        summary.push(`${item.label || item.id} 早上补差异常: ${e?.message || e}`)
      }
      if (i < items.length - 1) await sleep(rand(60_000, 120_000))
    }
    logStep('morningCatchup', true, summary.join(' | '))
  }
  // +5~15min 自动兑换检查（规则不变）
  if (cfg.redeemEnabled && config()['musicAccount.mg.aiBean.enabled'] === true) {
    const delay = rand(5, 15) * 60_000
    logStep('redeemScheduled', true, `已排 ${Math.round(delay / 60000)} 分钟后自动兑换检查`)
    const t = setTimeout(() => {
      void claimMiguAiBean({ source: 'schedule' })
        .then(r => logStep('redeem', !!r.ok, `自动兑换 ok=${r.ok} ${r.prizeName || ''} ${r.skipped || r.error || ''}`))
        .catch(e => logStep('redeem', false, e?.message || String(e)))
    }, delay)
    if (typeof t.unref === 'function') t.unref()
    summary.push(`已排 ${Math.round(delay / 60000)} 分钟后自动兑换`)
  }
  logStep('morningChain', true, summary.join(' | ') || '早上链完成')
  return { summary }
}

/** 晚间轻补领（纯 HTTP 扫一遍所有账号全领） */
export async function runEveningClaim(): Promise<{ results: ClaimAllResult[] }> {
  const out: ClaimAllResult[] = []
  for (const item of store.getCookies('mg')) {
    out.push(await claimAllClaimable(item.id, { tag: '晚间轻补领' }))
    await sleep(rand(10_000, 25_000))
  }
  logStep('eveningClaim', true, out.map(o => `${o.label}:档+${o.tierClaimed},国风${o.gfClaimed.length}`).join(';'))
  return { results: out }
}

// ───────────────────────── 调度器（改配置/保存后立即重排） ─────────────────────────
let timers: Record<string, ReturnType<typeof setTimeout>> = {}
let scheduledTimes: Record<string, number | null> = {}

function scheduleSlot(key: string, at: number, fn: () => Promise<any>, label: string): void {
  if (timers[key]) { clearTimeout(timers[key]); delete timers[key] }
  const delay = Math.max(1000, at - Date.now())
  scheduledTimes[key] = at
  const t = setTimeout(() => {
    delete timers[key]
    void fn().catch(e => {
      console.log(`[任务][咪咕][pipeline] ${label} 执行异常: ${e?.message || e}`)
      try { notify('dailyFail', `咪咕流水线${label}异常`, String(e?.message || e)) } catch { /* 忽略 */ }
    }).finally(() => scheduleNextMiguPipe())
  }, delay)
  if (typeof t.unref === 'function') t.unref()
  timers[key] = t
}

export function scheduleNextMiguPipe(): void {
  for (const k of Object.keys(timers)) { clearTimeout(timers[k]); delete timers[k] }
  scheduledTimes = {}
  const cfg = getMiguPipeConfig()
  if (!cfg.enabled) {
    console.log('[任务][咪咕][pipeline] 每日流水线已关闭')
    return
  }
  const now = Date.now()

  // 1. 凌晨主阶段
  if (cfg.nightMainEnabled) {
    scheduleSlot('nightMain', nextWindowOccur(cfg.nightMainWindowStart, cfg.nightMainWindowEnd, now),
      () => runNightMain({ source: 'schedule' }), '凌晨主阶段')
  }
  // 2. 国风视频独立窗口（填了窗口才独立排，否则跟随凌晨主阶段）
  if (cfg.gfVideoEnabled && cfg.gfVideoWindowStart) {
    scheduleSlot('gfVideo', nextWindowOccur(cfg.gfVideoWindowStart, cfg.gfVideoWindowEnd || cfg.gfVideoWindowStart, now),
      () => runGfVideoForAccounts(), '国风视频独立窗口')
  }
  // 3. 浏览社区 + 评论独立窗口（设置了窗口则脱离凌晨主阶段独立跑）
  if ((cfg.qsqEnabled || cfg.commentEnabled) && cfg.dailyWindowStart) {
    scheduleSlot('dailyKinds', nextWindowOccur(cfg.dailyWindowStart, cfg.dailyWindowEnd || cfg.dailyWindowStart, now),
      () => runStandaloneDailyKinds(), '浏览与评论独立窗口')
  }
  // 4. 早上签到 → 联动链
  if (cfg.signEnabled) {
    scheduleSlot('morningSign', nextWindowOccur(cfg.signWindowStart, cfg.signWindowEnd, now),
      () => runMorningChain({ source: 'schedule' }), '早上签到与联动链')
  } else if (cfg.morningCatchupEnabled) {
    // 签到关、缺口补足开 → 兜底时点自触发
    scheduleSlot('morningCatchupOnly', nextWindowOccur(cfg.morningCatchupFallbackTime, cfg.morningCatchupFallbackTime, now),
      () => runMorningChain({ source: 'schedule' }), '早上缺口补足（兜底时点）')
  }
  // 5. 晚间轻补领
  if (cfg.eveningClaimEnabled) {
    scheduleSlot('eveningClaim', nextWindowOccur(cfg.eveningClaimWindowStart, cfg.eveningClaimWindowEnd, now),
      () => runEveningClaim(), '晚间轻补领')
  }
  // 6. 重启自愈：启动/重排时若早间窗口已过且当日早上链未成功执行（热补丁重启打断了早间场），
  //    延迟 5~10 分钟补跑一次；hasStepToday('morningChain') 作幂等闸，避免与正常轮重复。
  if (cfg.enabled && (cfg.signEnabled || cfg.morningCatchupEnabled)) {
    const windowEnd = [cfg.signWindowEnd || cfg.signWindowStart, cfg.morningCatchupFallbackTime]
      .filter(Boolean)
      .map(s => {
        const hhmm = String(s).match(/^(\d{1,2}):(\d{2})$/)
        if (!hhmm) return 0
        const bj = new Date(now + 8 * 3600_000)
        bj.setUTCHours(Number(hhmm[1]), Number(hhmm[2]), 0, 0)
        return bj.getTime() - 8 * 3600_000
      })
      .reduce((a, b) => Math.max(a, b), 0)
    if (windowEnd && now > windowEnd && !hasStepToday('morningChain') && !hasStepToday('morningSelfHealArmed')) {
      const delay = rand(5 * 60_000, 10 * 60_000)
      logStep('morningSelfHealArmed', true, `早间窗已过（${new Date(windowEnd + 8 * 3600_000).toISOString().slice(11, 16)}BJ）且当日无早上链成功记录，${Math.round(delay / 60000)}分后自动补跑（当日仅排一次，后续重启不再推迟）`)
      const t = setTimeout(() => {
        void runMorningChain({ source: 'schedule' }).catch(e => console.log('[任务][咪咕][pipeline] 早间自愈补跑异常:', e?.message || e))
      }, delay)
      if (typeof t.unref === 'function') t.unref()
    }
  }
  // 7. 状态驱动欠账自愈：窗过且当日欠账才补，不盲目触发写接口
  //    7a) 凌晨主阶段失败自愈：窗过 + 当日无 nightMain 成功 → 补一次（限 1 次/日）
  if (cfg.nightMainEnabled) {
    const windowEnd = hhmmMin(cfg.nightMainWindowEnd || cfg.nightMainWindowStart)
    if (windowEnd && now > windowEnd && !hasStepToday('nightMain') && !hasStepToday('nightMainSelfHealArmed')) {
      const delay = rand(5 * 60_000, 10 * 60_000)
      logStep('nightMainSelfHealArmed', true, `凌晨主阶段窗已过且当日无成功记录，${Math.round(delay / 60000)}分后自动补跑（当日仅排一次）`)
      const t = setTimeout(() => {
        void runNightMain({ source: 'schedule' }).catch(e => console.log('[任务][咪咕][pipeline] 凌晨主阶段自愈补跑异常:', e?.message || e))
      }, delay)
      if (typeof t.unref === 'function') t.unref()
    }
  }
  //    7b) qsq/comment 欠账自愈：查当日 dailyTask 账本，有未完成才补；账本幂等 + armed 防重启反复推迟
  if ((cfg.qsqEnabled || cfg.commentEnabled) && cfg.dailyWindowStart === '') {
    try {
      const dtLedger = JSON.parse(fs.readFileSync(path.join(getMusicAccountDataDir(), 'migu-dailytask-ledger.json'), 'utf8'))
      const done: any[] = (dtLedger.days && dtLedger.days[bjDayKey()]) || []
      const accounts = store.getCookies('mg')
      const neededKinds = [cfg.qsqEnabled ? 'qsq' : null, cfg.commentEnabled ? 'comment' : null].filter(Boolean) as string[]
      const missing = accounts.some(it => neededKinds.some(k => !done.some((e: any) => e.ok && e.kind === k && e.itemId === it.id)))
      if (missing && !hasStepToday('dailyKindsSelfHealArmed')) {
        const windowEnd = hhmmMin(cfg.nightMainWindowEnd || cfg.nightMainWindowStart)
        if (windowEnd && now > windowEnd) {
          const delay = rand(5 * 60_000, 10 * 60_000)
          logStep('dailyKindsSelfHealArmed', true, `当日 qsq/comment 账本有未完成，${Math.round(delay / 60000)}分后自动补跑（状态驱动、账本幂等）`)
          const t = setTimeout(() => {
            void runStandaloneDailyKinds().catch(e => console.log('[任务][咪咕][pipeline] 日常协议任务自愈补跑异常:', e?.message || e))
          }, delay)
          if (typeof t.unref === 'function') t.unref()
        }
      }
    } catch (e: any) {
      console.log('[任务][咪咕][pipeline] 日常协议欠账检查异常:', e?.message || e)
    }
  }
  console.log(`[任务][咪咕][pipeline] 已排程 ${JSON.stringify(Object.fromEntries(Object.entries(scheduledTimes).map(([k, v]) => [k, v ? new Date(v + 8 * 3600_000).toISOString().slice(11, 16) + 'BJ' : null])))}`)
}

export function rescheduleMiguPipe(): void { scheduleNextMiguPipe() }

export function getMiguPipeAccounts(): string[] {
  return store.getCookies('mg').map(i => i.id)
}

/** 给面板/状态接口看的摘要（只读） */
export function getMiguPipeStatus() {
  const cfg = getMiguPipeConfig()
  return {
    config: {
      enabled: cfg.enabled,
      nightMainEnabled: cfg.nightMainEnabled, nightMainWindowStart: cfg.nightMainWindowStart, nightMainWindowEnd: cfg.nightMainWindowEnd,
      gfSongEnabled: cfg.gfSongEnabled, gfVideoEnabled: cfg.gfVideoEnabled, gfVideoWindowStart: cfg.gfVideoWindowStart, gfVideoWindowEnd: cfg.gfVideoWindowEnd,
      qsqEnabled: cfg.qsqEnabled, commentEnabled: cfg.commentEnabled, dailyWindowStart: cfg.dailyWindowStart, dailyWindowEnd: cfg.dailyWindowEnd,
      signEnabled: cfg.signEnabled, signWindowStart: cfg.signWindowStart, signWindowEnd: cfg.signWindowEnd,
      morningCatchupEnabled: cfg.morningCatchupEnabled, morningCatchupFallbackTime: cfg.morningCatchupFallbackTime, songCatchupEnabled: cfg.songCatchupEnabled,
      redeemEnabled: cfg.redeemEnabled, eveningClaimEnabled: cfg.eveningClaimEnabled, eveningClaimWindowStart: cfg.eveningClaimWindowStart, eveningClaimWindowEnd: cfg.eveningClaimWindowEnd,
    },
    schedule: Object.entries(scheduledTimes).map(([k, at]) => ({ key: k, at, bjTime: at ? new Date(at + 8 * 3600_000).toISOString().slice(11, 19) : null })),
    activeJob: activePlayJob ? { label: activePlayJob.label, startedAt: activePlayJob.startedAt, elapsedSec: Math.round((Date.now() - activePlayJob.startedAt) / 1000) } : null,
    todaySteps: (readLedger().days[bjDayKey()] || []).slice(-30).reverse(),
  }
}

/** 手动运行指定步骤（面板测试按钮调用） */
export async function runMiguPipeManual(action: string, opts: { itemId?: string } = {}): Promise<any> {
  switch (action) {
    case 'nightMain': return runNightMain({ source: 'manual' })
    case 'morningChain': return runMorningChain({ source: 'manual' })
    case 'catchup': {
      const items = store.getCookies('mg').filter(i => !opts.itemId || i.id === opts.itemId)
      const out: string[] = []
      for (const it of items) out.push((await runGapFillForAccount(it.id, { includeSong: getMiguPipeConfig().songCatchupEnabled, tag: '手动缺口补足' })).detail)
      return { summary: out }
    }
    case 'video': await runGfVideoForAccounts(); return { summary: ['国风视频处理完成'] }
    case 'dailyKinds': return await runStandaloneDailyKinds()
    case 'claimAll': {
      const items = store.getCookies('mg').filter(i => !opts.itemId || i.id === opts.itemId)
      const out: ClaimAllResult[] = []
      for (const it of items) out.push(await claimAllClaimable(it.id, { source: 'manual', tag: '手动全领' }))
      return { results: out }
    }
    default: throw new Error(`未知手动动作 ${action}`)
  }
}
