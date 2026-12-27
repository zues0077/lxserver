/**
 * 播放层听歌时长上报（wy 网易云 + kglite 酷狗概念版）。
 *
 * 和「自动听歌刷等级」（neteaseListening.ts）的区别：
 *   - 自动听歌是定时任务，自己挑歌、自己拉流、自己等待，为了刷等级；
 *   - 这里是用户自己正常听歌，播放器在前端累计真实已播秒数后回调上报，
 *     让平台账号把「用户确实听了这首歌」记进账号行为记录（和官方 App 一致）。
 *
 * 各平台的上报通道：
 *   - wy：账号 Cookie 发 weblog（startplay + play 双事件），见 neteaseListening.reportNeteasePlay；
 *   - kglite：概念版 App 协议 /playhistory/youth/v1/upload_songs，mxid = MixSongID = album_audio_id，
 *     见 resolvers/kglite.reportLitePlay。kglite 账号默认关（用户 2026-12-23 拍板）。
 *   - mg：咪咕畅听点亮 /user/record/api/listen-freely/report/v1.0（V005 签名），见 miguListenFreelyReport。
 *     只在咪咕畅听模式内触发，按场景 sceneId 累计点亮；默认关。
 *   - tx：QQ 音乐，成对发 ListeningMusicReport（richFlag.listening）+ ReportPlayRecentlyInfo（最近播放），
 *     凭证用独立的 App 会话（appSession：QQ 扫码后靠 p_skey 自动 mint code 换 159 位 musickey，也兼容手工 token），
 *     与网页取链 Cookie 完全解耦，见 qqListeningReport.ts。
 *     默认关（需先在面板扫码或导入 App 凭证再开启）；微信登录号平台硬拒（405 wx login）会自动关闭该号上报。
 *   - kw：酷我音乐，明文 GET integralapi.kuwo.cn 的 duration/report（每日听歌领金币听歌时长），
 *     按 60s 分片，见 resolvers/kuwoReport.ts。默认关。
 *
 * 判定口径（用户 2026-12-23 定稿）：
 *   - 只有「账号取链」成功的播放才报：/api/music/url 返回 sourceId === 'account:<source>'；
 *     extra:<source>（汽水/B站服务端通道）、local-cache、extra-switch:、probe-switch: 一律不算。
 *   - 退回自定义音源的播放不报 —— 账号没被用到，平台侧也没有对应的播放行为可记。
 *
 * 隔离要求（互审结论）：
 *   - 独立账本（每平台一本），绝不写入 netease-listening-ledger.json，
 *     否则会占满自动听歌任务的每日首数配额（want = dailyTarget - state.played）。
 *   - 独立限流：同账号最小间隔、同账号同歌冷却、单账号每日上限、连续失败熔断。
 *   - 日志只写 账号名 + itemId/mxid + 秒数 + 返回码，绝不写 Cookie / token。
 */
import fs from 'node:fs'
import path from 'node:path'
import { getMusicAccountDataDir, getCookies } from './store'
import { isUserAllowed } from './permission'
import { reportNeteasePlay } from './neteaseListening'
import { reportLitePlay, lookupAlbumAudioId } from './resolvers/kglite'
import { reportKugouStdPlay } from './resolvers/kugouStd'
import { reportKuwoListening } from './resolvers/kuwoReport'
import { reportMiguListenFreely } from './miguListenFreelyReport'
import { MIGU_LISTEN_MODEL_IDS } from '../discover/miguListenFreely'
import { reportQqListening } from './qqListeningReport'

// ---------------- 配置 ----------------

/** 已接通播放上报的平台白名单：设置页只允许对它们开关 */
export const PLAYBACK_REPORT_SOURCES = ['wy', 'kglite', 'mg', 'tx', 'kg', 'kw']

/** 各平台默认开关：wy 默认开（用户 2026-12-23 拍板），kglite / mg / tx / kg / kw 默认关（要手点才开；tx/kg 还需先导入对应 App 凭证） */
const DEFAULT_SOURCES: Record<string, boolean> = { wy: true, kglite: false, mg: false, tx: false, kg: false, kw: false }

/** 规整「分平台开关」写入：只认白名单内的平台、只认布尔值，合并进现有配置（没提到的平台保持原值） */
export function mergePlaybackReportSources(patch: any, prev: any): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  // 已存在的键原样保留（连手写在 config.js 里的 kglite:false 也留着，
  // 免得面板保存一次就把它抹掉——白名单只管「哪些平台能从面板写」）
  if (prev && typeof prev === 'object' && !Array.isArray(prev)) {
    for (const [k, v] of Object.entries(prev as Record<string, any>)) {
      out[String(k)] = v !== false
    }
  }
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    for (const [k, v] of Object.entries(patch as Record<string, any>)) {
      if (!PLAYBACK_REPORT_SOURCES.includes(String(k))) continue
      if (typeof v !== 'boolean') continue
      out[String(k)] = v
    }
  }
  return out
}

export interface PlaybackReportConfig {
  /** 总开关（默认开） */
  enabled: boolean
  /** 按平台开关：只含已接通上报的平台（wy / kglite） */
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
  const sources: Record<string, boolean> = { ...DEFAULT_SOURCES }
  if (rawSources && typeof rawSources === 'object' && !Array.isArray(rawSources)) {
    for (const [k, v] of Object.entries(rawSources as Record<string, any>)) {
      sources[String(k)] = v !== false
    }
  }
  return {
    // 用户 2026-12-23 拍板：默认开（wy 默认报，kglite 默认关）
    enabled: c['musicAccount.playbackReport.enabled'] !== false,
    sources,
    minSeconds: num('musicAccount.playbackReport.minSeconds', 30, 5, 600),
    minIntervalSeconds: num('musicAccount.playbackReport.minIntervalSeconds', 3, 0, 600),
    sameSongCooldownMinutes: num('musicAccount.playbackReport.sameSongCooldownMinutes', 30, 0, 24 * 60),
    dailyLimit: num('musicAccount.playbackReport.dailyLimit', 200, 1, 5000),
  }
}

// ---------------- 独立账本 ----------------

/**
 * 按平台各用一本账：网易云沿用既有文件名（不破坏已上线的账本与测试），概念版另起一本。
 * 绝不复用 netease-listening-ledger.json —— 那本记的是自动听歌任务的每日配额。
 */
const LEDGER_FILES: Record<string, string> = {
  wy: 'netease-playback-report-ledger.json',
  kglite: 'kglite-playback-report-ledger.json',
  mg: 'migu-playback-report-ledger.json',
  tx: 'qq-playback-report-ledger.json',
  kg: 'kugou-playback-report-ledger.json',
  kw: 'kuwo-playback-report-ledger.json',
}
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
function ledgerPath(source: string): string {
  return path.join(getMusicAccountDataDir(), LEDGER_FILES[source] || `playback-report-ledger-${source}.json`)
}
function readLedger(source: string): ReportLedgerFile {
  try {
    const file = ledgerPath(source)
    if (!fs.existsSync(file)) return { ...EMPTY, days: {} }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    if (!parsed || typeof parsed !== 'object' || !parsed.days) return { ...EMPTY, days: {} }
    return { version: 1, days: parsed.days }
  } catch {
    return { ...EMPTY, days: {} }
  }
}
function writeLedger(source: string, data: ReportLedgerFile): void {
  try {
    const file = ledgerPath(source)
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

function todayEntry(source: string, id: string): ReportAccountEntry | null {
  const day = readLedger(source).days[dayKey()]
  return day?.accounts?.find(a => a.id === id) || null
}

function recordReported(source: string, id: string, label: string, songId: string): void {
  const data = readLedger(source)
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
  writeLedger(source, data)
}

// ---------------- 限流 / 熔断（进程内） ----------------

/** 进程内状态一律按 `平台|账号` 作键：wy 与 kglite 的账号 id 各自生成，不能只按 id */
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
  /** 酷狗概念版专用：混音 id（= MixSongID = album_audio_id），upload_songs 的 mxid 就是它 */
  albumAudioId?: string | number
  /** 咪咕畅听专用：场景 modelId（如 701000 默认模式），上报 listen-freely/report 点亮场景 */
  sceneId?: string
  /** QQ 音乐专用：显式 songmid（前端 song.songmid 与数字 songId 同时传时消歧） */
  songmid?: string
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
  // 白名单：只有显式开了的平台才上报（默认 wy 开、kglite 关，面板可手点）
  if (cfg.sources[source] !== true) return refuse('source_off')
  // 只认账号取链：sourceId 必须原样是 account:<source>
  if (String(input.sourceId || '') !== `account:${source}`) return refuse('not_account_channel')
  // 账号通道开关：总开关关掉后不该再往平台发
  if (config()['musicAccount.enabled'] !== true) return refuse('account_channel_off')

  const rawSongId = String(input.songId || '').trim()
  const songId = rawSongId.replace(/^wy_/, '')
  if (source === 'wy' && !/^\d+$/.test(songId)) return refuse('bad_song_id')
  // 酷狗概念版：songId 是 32 位 hash（前端 kglite_<hash> / kg_<hash>），真正的上报 id 是 mxid
  // 酷狗标准版 kg：songId 可能是数字 mxid 或 32 位 hash，上报 id 统一是 mxid
  // 酷我 kw：songId 是数字 rid（时长上报按账号累计，rid 仅用于去重/日志）
  let mxid = Math.floor(Number(input.albumAudioId) || 0)
  const liteHash = source === 'kglite' ? normalizeKgliteHash(rawSongId) : ''
  const stdHash = source === 'kg' ? normalizeKgliteHash(rawSongId) : ''
  if (source === 'kglite') {
    if (!mxid && /^\d+$/.test(songId)) mxid = Number(songId)
    if (!mxid && !liteHash) return refuse('bad_song_id')
  }
  if (source === 'kg') {
    if (!mxid && /^\d+$/.test(songId)) mxid = Number(songId)
    if (!mxid && !stdHash) return refuse('bad_song_id')
  }
  if (source === 'kw') {
    if (!/^\d+$/.test(songId)) return refuse('bad_song_id')
  }
  // 咪咕畅听：按场景 modelId 上报点亮，去重键用 sceneId，不依赖歌曲 id
  let sceneId = ''
  if (source === 'mg') {
    sceneId = String(input.sceneId || '701000').trim() || '701000'
    if (!MIGU_LISTEN_MODEL_IDS.has(sceneId)) return refuse('bad_scene_id')
  }
  // QQ 音乐：songId 传数字 id 或 14 位 songmid（或去前缀 tx_ 后的 mid），去重键用它
  if (source === 'tx') {
    const txKey = String(input.songmid || rawSongId.replace(/^tx_/, '')).trim()
    if (!/^\d+$/.test(txKey) && !/^[A-Za-z0-9]{10,20}$/.test(txKey)) return refuse('bad_song_id')
  }
  // 去重/冷却键：wy 用歌曲 id；kglite/kg 优先用 mxid（拿不到才退回 hash）；mg 用场景 id；tx 用 songId/mid
  const dedupeKey = source === 'mg'
    ? `scene${sceneId}`
    : ((source === 'kglite' || source === 'kg') ? (mxid ? `mx${mxid}` : `h${stdHash || liteHash}`) : (source === 'tx' ? songId.replace(/^tx_/, '') || songId : songId))
  if (!dedupeKey) return refuse('bad_song_id')

  const sec = clampReportSeconds(input.playedSeconds, input.durationSec, cfg.minSeconds)
  if (!sec.ok) return refuse('too_short', sec.seconds)

  if (!isUserAllowed(input.username)) return refuse('not_allowed')

  const acct = pickPrimaryAccount(source)
  if (!acct) return refuse('no_account')
  const acctKey = `${source}|${acct.id}`

  const now = Date.now()
  const cool = cooldownUntil.get(acctKey) || 0
  if (now < cool) return refuse('cooldown', sec.seconds)

  const sameKey = `${acctKey}|${dedupeKey}`
  const memSongAt = lastSongAt.get(sameKey) || 0
  const ledSongAt = Number(todayEntry(source, acct.id)?.songAt?.[dedupeKey] || 0)
  const songAt = Math.max(memSongAt, ledSongAt)
  // 咪咕畅听按场景累计点亮（同一场景需多次上报才点亮），不做 30 分钟同歌冷却，由最小间隔约束频率
  if (source !== 'mg' && cfg.sameSongCooldownMinutes > 0 && songAt && now - songAt < cfg.sameSongCooldownMinutes * 60_000) {
    return refuse('same_song_cooldown', sec.seconds, true)
  }

  const entry = todayEntry(source, acct.id)
  if (entry && entry.count >= cfg.dailyLimit) return refuse('daily_limit', sec.seconds)

  const lastAt = lastReportAt.get(acctKey) || 0
  const minGapSec = source === 'mg' ? Math.max(cfg.minIntervalSeconds, 20) : cfg.minIntervalSeconds
  if (minGapSec > 0 && lastAt && now - lastAt < minGapSec * 1000) {
    return refuse('rate_limited', sec.seconds)
  }

  const playlistId = String(input.playlistId || '0') || '0'

  return await enqueue(acctKey, async () => {
    // 入队后再看一眼冷却（排队期间可能别的请求刚报过同一首）
    const qNow = Date.now()
    const qSong = Math.max(lastSongAt.get(sameKey) || 0, Number(todayEntry(source, acct.id)?.songAt?.[dedupeKey] || 0))
    if (source !== 'mg' && cfg.sameSongCooldownMinutes > 0 && qSong && qNow - qSong < cfg.sameSongCooldownMinutes * 60_000) {
      return refuse('same_song_cooldown', sec.seconds, true)
    }
    lastReportAt.set(acctKey, qNow)
    try {
      if (source === 'tx') {
        const r = await reportQqListening({ songId: rawSongId, songmid: input.songmid, playedSeconds: sec.seconds })
        if (r.ok) {
          lastSongAt.set(sameKey, Date.now())
          failCount.set(acctKey, 0)
          recordReported(source, acct.id, acct.label, dedupeKey)
          console.log(`[平台账号] QQ播放上报｜${acct.label}（${acct.id}）｜歌 ${dedupeKey}｜${sec.seconds}s：成功（听歌行为+最近播放成对已发）`)
          return { accepted: true, reported: true, seconds: sec.seconds, deduped: false }
        }
        // 未导入 App 凭证 / 微信登录已禁用：不计入熔断失败次数，直接回绝原因供前端提示
        if (r.reason === 'no_app_session' || r.reason === 'app_session_disabled' || r.reason === 'wx_login_disabled' || r.reason === 'track_meta_failed') {
          return refuse(r.reason, sec.seconds)
        }
        const fails = (failCount.get(acctKey) || 0) + 1
        failCount.set(acctKey, fails)
        if (fails >= FAIL_THRESHOLD) {
          cooldownUntil.set(acctKey, Date.now() + FAIL_COOLDOWN_MS)
          failCount.set(acctKey, 0)
        }
        console.log(`[平台账号] QQ播放上报｜${acct.label}（${acct.id}）｜歌 ${dedupeKey}｜${sec.seconds}s：失败（reason=${r.reason}）`)
        return refuse('upstream_failed', sec.seconds)
      }
      if (source === 'mg') {
        const r = await reportMiguListenFreely(acct.cookie, sec.seconds, sceneId, acct.uid)
        if (r.ok) {
          lastSongAt.set(sameKey, Date.now())
          failCount.set(acctKey, 0)
          recordReported(source, acct.id, acct.label, dedupeKey)
          console.log(`[平台账号] 畅听上报｜${acct.label}（${acct.id}）｜场景 ${sceneId}｜${sec.seconds}s：成功（lightStatus=${r.lightStatus || '-'}）`)
          return { accepted: true, reported: true, seconds: sec.seconds, deduped: false }
        }
        const fails = (failCount.get(acctKey) || 0) + 1
        failCount.set(acctKey, fails)
        if (fails >= FAIL_THRESHOLD) {
          cooldownUntil.set(acctKey, Date.now() + FAIL_COOLDOWN_MS)
          failCount.set(acctKey, 0)
        }
        console.log(`[平台账号] 畅听上报｜${acct.label}（${acct.id}）｜场景 ${sceneId}｜${sec.seconds}s：失败（status=${r.status} code=${r.code || '-'}）`)
        return refuse('upstream_failed', sec.seconds)
      }
      if (source === 'kw') {
        const r = await reportKuwoListening(acct.cookie, sec.seconds)
        if (r.ok) {
          lastSongAt.set(sameKey, Date.now())
          failCount.set(acctKey, 0)
          recordReported(source, acct.id, acct.label, dedupeKey)
          console.log(`[平台账号] 酷我听歌上报｜${acct.label}（${acct.id}）｜歌 ${dedupeKey}｜${sec.seconds}s：成功（${r.chunks || 1} 片）`)
          return { accepted: true, reported: true, seconds: sec.seconds, deduped: false }
        }
        if (r.reason === 'no_app_session') return refuse('no_app_session', sec.seconds)
        const fails = (failCount.get(acctKey) || 0) + 1
        failCount.set(acctKey, fails)
        if (fails >= FAIL_THRESHOLD) {
          cooldownUntil.set(acctKey, Date.now() + FAIL_COOLDOWN_MS)
          failCount.set(acctKey, 0)
        }
        console.log(`[平台账号] 酷我听歌上报｜${acct.label}（${acct.id}）｜歌 ${dedupeKey}｜${sec.seconds}s：失败（reason=${r.reason}）`)
        return refuse('upstream_failed', sec.seconds)
      }
      if (source === 'kg') {
        // mxid 缺失时按 hash 现查（老歌单/其它入口来的歌没有 albumAudioId）
        if (!mxid && stdHash) mxid = await lookupAlbumAudioId(stdHash, acct.cookie)
        if (!mxid) {
          console.log(`[平台账号] 酷狗标准版播放上报｜${acct.label}（${acct.id}）｜歌 ${dedupeKey}｜${sec.seconds}s：失败（查不到 mxid）`)
          return refuse('missing_mxid', sec.seconds)
        }
        const r = await reportKugouStdPlay(acct.cookie, mxid, { playedSeconds: sec.seconds })
        if (r.ok) {
          lastSongAt.set(`${acctKey}|mx${mxid}`, Date.now())
          lastSongAt.set(sameKey, Date.now())
          failCount.set(acctKey, 0)
          recordReported(source, acct.id, acct.label, `mx${mxid}`)
          console.log(`[平台账号] 酷狗标准版播放上报｜${acct.label}（${acct.id}）｜mxid ${mxid}｜${sec.seconds}s：成功`)
          return { accepted: true, reported: true, seconds: sec.seconds, deduped: false }
        }
        if (r.reason === 'no_app_token') return refuse('no_app_token', sec.seconds)
        const fails = (failCount.get(acctKey) || 0) + 1
        failCount.set(acctKey, fails)
        if (fails >= FAIL_THRESHOLD) {
          cooldownUntil.set(acctKey, Date.now() + FAIL_COOLDOWN_MS)
          failCount.set(acctKey, 0)
        }
        console.log(`[平台账号] 酷狗标准版播放上报｜${acct.label}（${acct.id}）｜mxid ${mxid}｜${sec.seconds}s：失败（status=${r.status ?? '-'} error_code=${r.errorCode ?? '-'}）`)
        return refuse('upstream_failed', sec.seconds)
      }
      if (source === 'kglite') {
        // mxid 缺失时按 hash 现查（老歌单/其它入口来的歌没有 albumAudioId）
        if (!mxid && liteHash) mxid = await lookupAlbumAudioId(liteHash, acct.cookie)
        if (!mxid) {
          console.log(`[平台账号] 播放上报｜${acct.label}（${acct.id}）｜歌 ${dedupeKey}｜${sec.seconds}s：失败（查不到 mxid）`)
          return refuse('missing_mxid', sec.seconds)
        }
        lastSongAt.set(`${acctKey}|mx${mxid}`, Date.now())
        lastSongAt.set(sameKey, Date.now())
        const r = await reportLitePlay(acct.cookie, mxid, { playedSeconds: sec.seconds })
        if (r.ok) {
          failCount.set(acctKey, 0)
          recordReported(source, acct.id, acct.label, `mx${mxid}`)
          console.log(`[平台账号] 播放上报｜${acct.label}（${acct.id}）｜mxid ${mxid}｜${sec.seconds}s：成功${r.bp ? `（bp=${r.bp}）` : ''}`)
          return { accepted: true, reported: true, seconds: sec.seconds, deduped: false }
        }
        const fails = (failCount.get(acctKey) || 0) + 1
        failCount.set(acctKey, fails)
        if (fails >= FAIL_THRESHOLD) {
          cooldownUntil.set(acctKey, Date.now() + FAIL_COOLDOWN_MS)
          failCount.set(acctKey, 0)
        }
        console.log(`[平台账号] 播放上报｜${acct.label}（${acct.id}）｜mxid ${mxid}｜${sec.seconds}s：失败（status=${r.status ?? '-'} error_code=${r.errorCode ?? '-'}）`)
        return refuse('upstream_failed', sec.seconds)
      }
      const r = await reportNeteasePlay(acct.cookie, songId, playlistId, sec.seconds)
      if (r.ok) {
        lastSongAt.set(sameKey, Date.now())
        failCount.set(acctKey, 0)
        recordReported(source, acct.id, acct.label, dedupeKey)
        console.log(`[平台账号] 播放上报｜${acct.label}（${acct.id}）｜歌 ${songId}｜${sec.seconds}s：成功`)
        return { accepted: true, reported: true, seconds: sec.seconds, deduped: false }
      }
      const fails = (failCount.get(acctKey) || 0) + 1
      failCount.set(acctKey, fails)
      if (fails >= FAIL_THRESHOLD) {
        cooldownUntil.set(acctKey, Date.now() + FAIL_COOLDOWN_MS)
        failCount.set(acctKey, 0)
      }
      console.log(`[平台账号] 播放上报｜${acct.label}（${acct.id}）｜歌 ${songId}｜${sec.seconds}s：失败（start=${r.startCode ?? '-'} play=${r.playCode ?? '-'}）`)
      return refuse('upstream_failed', sec.seconds)
    } catch (e: any) {
      const fails = (failCount.get(acctKey) || 0) + 1
      failCount.set(acctKey, fails)
      if (fails >= FAIL_THRESHOLD) {
        cooldownUntil.set(acctKey, Date.now() + FAIL_COOLDOWN_MS)
        failCount.set(acctKey, 0)
      }
      console.log(`[平台账号] 播放上报｜${acct.label}（${acct.id}）｜歌 ${dedupeKey}｜${sec.seconds}s：异常（${e?.message || e}）`)
      return refuse('upstream_failed', sec.seconds)
    }
  })
}

/** kglite 歌曲 id → hash：`kglite_<hash>` / `kg_<hash>` / 裸 32 位 hex，统一小写；不是 hash 返回空串 */
function normalizeKgliteHash(raw: any): string {
  const s = String(raw || '').trim().toLowerCase().replace(/^(?:kglite|kg)_/, '')
  return /^[0-9a-f]{32}$/.test(s) ? s : ''
}

/** 取该平台的主账号（播放上报只认主账号，和取链一致） */
function pickPrimaryAccount(source: string): { id: string; label: string; cookie: string; uid?: string } | null {
  try {
    const list = getCookies(source)
    const hit = list.find(a => a.primary) || list[0]
    if (!hit || !hit.cookie) return null
    return { id: hit.id, label: hit.label, cookie: hit.cookie, ...(hit.uid ? { uid: hit.uid } : {}) }
  } catch {
    return null
  }
}

/** 供面板/诊断查看当天上报计数（只读，不发请求）；按平台分组 */
export function getPlaybackReportSummary(): {
  today: { date: string; accounts: Array<{ id: string; label: string; count: number }> } | null
  bySource: Record<string, { date: string; accounts: Array<{ id: string; label: string; count: number }> } | null>
} {
  const bySource: Record<string, { date: string; accounts: Array<{ id: string; label: string; count: number }> } | null> = {}
  for (const src of PLAYBACK_REPORT_SOURCES) {
    const day = readLedger(src).days[dayKey()]
    bySource[src] = day
      ? {
          date: day.date,
          accounts: (day.accounts || []).map(a => ({ id: a.id, label: a.label, count: a.count || 0 })),
        }
      : null
  }
  return { today: bySource.wy || null, bySource }
}
