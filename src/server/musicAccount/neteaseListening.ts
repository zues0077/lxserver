/**
 * 网易云音乐 —— 自动听歌刷等级（实验性，默认关闭）
 *
 * 用平台账号里已有的 wy Cookie，模拟真实网页播放：取链 → 分片拉流 → 真实等待 →
 * weblog 双事件上报（startplay + play），让周榜 playCount 与等级 nowPlayCount +1。
 *
 * 链路来自已实测的 PoC（6/6 播放全部 +1），关键认知：
 *   - 上报域名 clientlog.music.163.com + EAPI + cookie 注入 os=osx（决定性变量）
 *   - startplay 与 play 分两次请求；play 带 time/end=playend/sourceId
 *   - 复查需等 ≥45s（服务端 18~40s 延迟）；time 必须与实际等待一致
 *   - 取链 itemCode=404 是无版权歌，换下一首；设备指纹字段补齐后扫码/F12 cookie 都能计数
 *
 * 设计原则（与概念版自动领会员、每日签到一致）：
 *   - 默认关、显式开：刷等级有风控风险，不默认跑；
 *   - 每天每账号限首数、歌单去重、随机间隔、作息窗；
 *   - 账本落盘防重复（按 账号+日期 记已播 songId），容器重启不会重复刷；
 *   - cookie 明文绝不写日志。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { weapi, eapi } from '@/modules/utils/musicSdk/wy/utils/crypto.js'
import { request, withTimeout } from './http'
import * as store from './store'
import { getMusicAccountDataDir } from './store'
import { resolve as resolveNetease } from './resolvers/netease'

const REFERER = 'https://music.163.com/'
const ORIGIN = 'https://music.163.com'
// 网易通道统一 UA（Mac Chrome 124，与 resolver / benefits 一致）
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const MUSIC_BASE = 'https://music.163.com'
const CLIENTLOG_BASE = 'https://clientlog.music.163.com'
const WEBLOG_SIGN_PATH = '/api/feedback/weblog' // 签名 uri（带 /api），真实 URL 去掉 /api → /eapi/feedback/weblog

function config(): any {
  return global.lx?.config || {}
}
function num(key: string, def: number, min: number, max: number): number {
  const v = Number(config()[key])
  if (!Number.isFinite(v)) return def
  return Math.min(max, Math.max(min, Math.floor(v)))
}
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export interface NeteaseListeningConfig {
  enabled: boolean
  startHour: number
  startJitterMaxSeconds: number
  dailyTarget: number
  /** 每首等待时长区间（秒，默认 60~90 随机），向后兼容旧的固定 playSeconds */
  playMinSeconds: number
  playMaxSeconds: number
  playSeconds: number
  gapMinSeconds: number
  gapMaxSeconds: number
  playlistId: string
  checkWaitSeconds: number
  accountOverrides: Record<string, { listeningEnabled?: boolean; benefitsEnabled?: boolean; dailyTarget?: number }>
}

export function getNeteaseListeningConfig(): NeteaseListeningConfig {
  const c = config()
  let lo = num('musicAccount.netease.listeningGapMinSeconds', 10, 5, 3600)
  let hi = num('musicAccount.netease.listeningGapMaxSeconds', 20, 5, 3600)
  if (lo > hi) [lo, hi] = [hi, lo]
  let pLo = num('musicAccount.netease.listeningPlayMinSeconds', 60, 30, 600)
  let pHi = num('musicAccount.netease.listeningPlayMaxSeconds', 90, 30, 600)
  if (pLo > pHi) [pLo, pHi] = [pHi, pLo]
  return {
    enabled: c['musicAccount.netease.listeningEnabled'] === true,
    startHour: num('musicAccount.netease.listeningStartHour', 9, 0, 23),
    startJitterMaxSeconds: num('musicAccount.netease.listeningStartJitterMaxSeconds', 1800, 0, 3600),
    dailyTarget: num('musicAccount.netease.listeningDailyTarget', 20, 1, 100),
    playMinSeconds: pLo,
    playMaxSeconds: pHi,
    playSeconds: Math.round((pLo + pHi) / 2),
    gapMinSeconds: lo,
    gapMaxSeconds: hi,
    playlistId: String(c['musicAccount.netease.listeningPlaylistId'] || '3988682'),
    checkWaitSeconds: num('musicAccount.netease.listeningCheckWaitSeconds', 45, 10, 180),
    accountOverrides: (() => {
      const raw = c['musicAccount.netease.accountOverrides']
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
      const out: Record<string, { listeningEnabled?: boolean; benefitsEnabled?: boolean; dailyTarget?: number }> = {}
      for (const [id, o] of Object.entries(raw as Record<string, any>)) {
        if (!o || typeof o !== 'object' || Array.isArray(o)) continue
        const v: { listeningEnabled?: boolean; benefitsEnabled?: boolean; dailyTarget?: number } = {}
        if (typeof o.listeningEnabled === 'boolean') v.listeningEnabled = o.listeningEnabled
        if (typeof o.benefitsEnabled === 'boolean') v.benefitsEnabled = o.benefitsEnabled
        if (typeof o.dailyTarget === 'number' && Number.isFinite(o.dailyTarget)) v.dailyTarget = Math.min(100, Math.max(1, Math.floor(o.dailyTarget)))
        if (Object.keys(v).length) out[id] = v
      }
      return out
    })(),
  }
}

/** 单账号差异化覆盖：按账号 id 取 listeningEnabled / dailyTarget，未设走全局 */
export function getNeteaseAccountOverride(id: string): {
  listeningEnabled?: boolean
  benefitsEnabled?: boolean
  dailyTarget?: number
} {
  return getNeteaseListeningConfig().accountOverrides[id] || {}
}

function pickGapSeconds(min: number, max: number): number {
  if (max <= min) return min
  return min + Math.floor(Math.random() * (max - min + 1))
}
function dayKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// ---------------- 账本 ----------------
const LEDGER_FILE = 'netease-listening-ledger.json'
const KEEP_DAYS = 14
interface ListeningAccountEntry {
  id: string
  label: string
  songIds: string[]
  played: number
  updatedAt: number
}
interface ListeningLedgerFile {
  version: number
  days: Record<string, { date: string; accounts: ListeningAccountEntry[]; updatedAt: number }>
}
const EMPTY: ListeningLedgerFile = { version: 1, days: {} }
function ledgerPath(): string {
  return path.join(getMusicAccountDataDir(), LEDGER_FILE)
}
function readLedger(): ListeningLedgerFile {
  try {
    if (!fs.existsSync(ledgerPath())) return { ...EMPTY, days: {} }
    const parsed = JSON.parse(fs.readFileSync(ledgerPath(), 'utf-8'))
    if (!parsed || typeof parsed !== 'object' || !parsed.days) return { ...EMPTY, days: {} }
    return { version: 1, days: parsed.days }
  } catch { return { ...EMPTY, days: {} } }
}
function writeLedger(data: ListeningLedgerFile): void {
  try {
    const file = ledgerPath()
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (e: any) {
    console.log(`[平台账号] 网易听歌账本写入失败（忽略）：${e?.message || e}`)
  }
}
function pruneLedger(data: ListeningLedgerFile): void {
  const keys = Object.keys(data.days).sort()
  if (keys.length <= KEEP_DAYS) return
  for (const k of keys.slice(0, keys.length - KEEP_DAYS)) delete data.days[k]
}
function accountState(id: string): { songIds: string[]; played: number } {
  const day = readLedger().days[dayKey()]
  const e = day?.accounts?.find(a => a.id === id)
  return { songIds: e?.songIds || [], played: e?.played || 0 }
}

/** 账号悬停提示用的账本视图（只读，不产生任何请求/写入；口径同概念版 getKugouLiteClaimReport） */
export interface NeteaseListeningReport {
  dailyTarget: number
  accountTargets: Record<string, number>
  today: { date: string; accounts: Array<{ id: string; label: string; played: number; target?: number }> } | null
  yesterday: { date: string; accounts: Array<{ id: string; label: string; played: number; target?: number }> } | null
}
export function getNeteaseListeningReport(): NeteaseListeningReport {
  const data = readLedger()
  const now = new Date()
  const todayK = dayKey(now)
  const yesterdayK = dayKey(new Date(now.getTime() - 24 * 60 * 60 * 1000))
  const cfg = getNeteaseListeningConfig()
  const targetFor = (id: string) => getNeteaseAccountOverride(id).dailyTarget ?? cfg.dailyTarget
  const view = (key: string) => {
    const d = data.days[key]
    if (!d) return null
    return {
      date: d.date,
      accounts: (d.accounts || []).map(a => ({ id: a.id, label: a.label, played: a.played || 0, target: targetFor(a.id) })),
    }
  }
  return {
    dailyTarget: cfg.dailyTarget,
    accountTargets: Object.fromEntries(store.getCookies('wy').map(a => [a.id, targetFor(a.id)])),
    today: view(todayK),
    yesterday: view(yesterdayK),
  }
}
function markPlayed(id: string, label: string, songId: string): void {
  const data = readLedger()
  const key = dayKey()
  const day = data.days[key] || { date: key, accounts: [], updatedAt: 0 }
  let e = day.accounts.find(a => a.id === id)
  if (!e) { e = { id, label, songIds: [], played: 0, updatedAt: 0 }; day.accounts.push(e) }
  if (!e.songIds.includes(songId)) e.songIds.push(songId)
  e.played = e.songIds.length
  e.label = label
  e.updatedAt = Date.now()
  day.updatedAt = Date.now()
  data.days[key] = day
  pruneLedger(data)
  writeLedger(data)
}

// ---------------- 设备字段补齐（从 PoC 搬入） ----------------
// 仓库的 cookie 轮换只更新已存在字段，不会新增这些；扫码 5 字段补齐后才能稳定计数。
const DEVICE_FILE = 'netease-listening-devices.json'
function deviceStorePath(): string { return path.join(getMusicAccountDataDir(), DEVICE_FILE) }
function readDeviceStore(): Record<string, any> {
  try {
    if (!fs.existsSync(deviceStorePath())) return {}
    return JSON.parse(fs.readFileSync(deviceStorePath(), 'utf-8'))
  } catch { return {} }
}
function writeDeviceStore(obj: Record<string, any>): void {
  try { fs.writeFileSync(deviceStorePath(), JSON.stringify(obj, null, 2), { mode: 0o600 }) } catch { /* 忽略 */ }
}
function genHex(len: number): string {
  const chars = '0123456789ABCDEF'
  let s = ''
  for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * 16)]
  return s
}
function genWNMCID(): string {
  const a = 'abcdefghijklmnopqrstuvwxyz'
  let pre = ''
  for (let i = 0; i < 6; i++) pre += a[Math.floor(Math.random() * 26)]
  return `${pre}.${Date.now()}.01.0`
}
function accountKey(raw: string): string {
  const m = /(?:^|;\s*)__csrf=([^;]+)/.exec(String(raw || ''))
  if (m) return 'csrf_' + m[1].slice(0, 16)
  const mu = /(?:^|;\s*)MUSIC_U=([^;]+)/.exec(String(raw || ''))
  return mu ? 'mu_' + crypto.createHash('sha256').update(mu[1]).digest('hex').slice(0, 16) : 'anon'
}
/** 只补缺失的设备字段；F12 完整 cookie 已有则一个字不改 */
function ensureCookieIdentity(rawCookie: string): string {
  let c = String(rawCookie || '').trim()
  const has = (name: string) => new RegExp('(^|;\\s*)' + name + '=').test(c)
  const need = ['WNMCID', 'WEVNSM', '_ntes_nuid', '_ntes_nnid', '_iuqxldmzr_', 'ntes_kaola_ad', '__remember_me', 'deviceId']
    .filter(n => !has(n))
  if (!need.length) return c
  const key = accountKey(rawCookie)
  const all = readDeviceStore()
  let d = all[key]
  if (!d) {
    const nuid = crypto.randomBytes(16).toString('hex')
    d = { deviceId: genHex(52), WNMCID: genWNMCID(), _ntes_nuid: nuid, _ntes_nnid: `${nuid},${Date.now()}` }
    all[key] = d
    writeDeviceStore(all)
  }
  const add = (name: string, val: string) => { if (!has(name)) c += `; ${name}=${val}` }
  add('WNMCID', d.WNMCID)
  add('WEVNSM', '1.0.0')
  add('_ntes_nuid', d._ntes_nuid)
  add('_ntes_nnid', d._ntes_nnid)
  add('_iuqxldmzr_', '33')
  add('ntes_kaola_ad', '1')
  add('__remember_me', 'true')
  add('deviceId', d.deviceId)
  return c.replace(/^;\s*/, '')
}

// ---------------- 满级自动停（按账号等级 level≥10，fail-open + 24h 缓存） ----------------
// 依据 chaunsin scrobble.go:101-114「满级则不再执行」；level10 为社区共识，无官方明文。
// 查询用只读 weapi /user/level（PoC wy-play-poc.js:300 已验证返回 data.level），
// 复用 weapiPost 保持 UA/协议一致；任何异常一律放行（fail-open），避免因接口抖动误停功能。
const LEVEL_FILE = 'netease-listening-levels.json'
const LEVEL_TTL_MS = 24 * 60 * 60 * 1000
function levelStorePath(): string { return path.join(getMusicAccountDataDir(), LEVEL_FILE) }
function readLevelStore(): Record<string, { level: number; at: number }> {
  try {
    if (!fs.existsSync(levelStorePath())) return {}
    return JSON.parse(fs.readFileSync(levelStorePath(), 'utf-8'))
  } catch { return {} }
}
function writeLevelStore(obj: Record<string, any>): void {
  try { fs.writeFileSync(levelStorePath(), JSON.stringify(obj, null, 2), { mode: 0o600 }) } catch { /* 忽略 */ }
}
/** 查账号等级，返回 null 表示未知（调用方按未命中放行） */
export async function fetchUserLevel(cookie: string, cacheKey: string): Promise<number | null> {
  const cached = readLevelStore()[cacheKey]
  if (cached && Number.isFinite(cached.level) && Date.now() - Number(cached.at) < LEVEL_TTL_MS) {
    return cached.level
  }
  try {
    const r: any = await weapiPost('/user/level', {}, cookie)
    const lvl = Number(r?.data?.level)
    if (!Number.isFinite(lvl) || lvl < 0) return null
    const all = readLevelStore()
    all[cacheKey] = { level: lvl, at: Date.now() }
    writeLevelStore(all)
    return lvl
  } catch {
    return null
  }
}

// ---------------- 请求封装 ----------------
interface Resp { code?: number; [k: string]: any }
function cookieJar(cookieRaw: string): Record<string, string> {
  const jar: Record<string, string> = {}
  for (const part of String(cookieRaw || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) jar[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return jar
}

/** weapi POST（取歌单详情、查基线） */
async function weapiPost(apiPath: string, payload: any, cookie: string): Promise<Resp> {
  const jar = cookieJar(cookie)
  const { params, encSecKey } = weapi({ ...payload, csrf_token: jar.__csrf || '' })
  const form = new URLSearchParams({ params, encSecKey }).toString()
  const res = await withTimeout(request<Resp>(MUSIC_BASE + '/weapi' + apiPath, {
    method: 'post',
    headers: {
      'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded',
      Origin: ORIGIN, Referer: REFERER, Cookie: cookie,
    },
    form,
  }), 15000, `网易听歌 weapi ${apiPath}`)
  return res.body || {}
}

/**
 * EAPI POST（weblog 上报）：data 必须带 header 参与签名；cookie 逐字段 encodeURIComponent。
 * 签名路径 /api/feedback/weblog → 真实 URL /eapi/feedback/weblog。
 */
async function eapiPost(apiPath: string, data: any, cookieRaw: string): Promise<Resp> {
  const jar = cookieJar(cookieRaw)
  const requestId = `${Date.now()}_${String(Math.floor(Math.random() * 1000)).padStart(4, '0')}`
  const header: Record<string, any> = {
    osver: jar.osver || '15.5',
    deviceId: jar.deviceId || '',
    os: 'osx',
    appver: jar.appver || '3.1.10.5100',
    versioncode: '140',
    buildver: String(Date.now()).substr(0, 10),
    resolution: '1920x1080',
    __csrf: jar.__csrf || '',
    channel: jar.channel || 'netease',
    requestId,
  }
  if (jar.MUSIC_U) header.MUSIC_U = jar.MUSIC_U
  const cookieHeader = Object.keys(header).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(header[k])).join('; ')
  const { params } = eapi(apiPath, { ...data, header })
  const form = new URLSearchParams({ params }).toString()
  const urlPath = '/eapi' + apiPath.replace(/^\/api/, '')
  const res = await withTimeout(request<Resp>(CLIENTLOG_BASE + urlPath, {
    method: 'post',
    headers: {
      'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded',
      Origin: ORIGIN, Referer: REFERER, Cookie: cookieHeader,
    },
    form,
  }), 15000, `网易听歌 eapi ${apiPath}`)
  return res.body || {}
}

/** weblog 双事件：startplay → 最近播放；play → 周榜/等级。
 *  多账号错峰并行时，通过全局串行队列保证：同一首歌的 startplay/play 紧挨着不被别的号插队，
 *  且任意两号之间的上报请求至少间隔 5 秒（防同 IP 同时发请求的风控关联）。 */
let weblogQueue: Promise<unknown> = Promise.resolve()
let lastWeblogAt = 0
function runSerializedWeblog(cookie: string, build: () => Promise<{ startplay: Resp; play: Resp }>): Promise<{ startplay: Resp; play: Resp }> {
  const task = weblogQueue.then(async () => {
    const waitMs = Math.max(0, lastWeblogAt + 5000 + Math.floor(Math.random() * 2000) - Date.now())
    if (waitMs > 0) await sleep(waitMs)
    const r = await build()
    lastWeblogAt = Date.now()
    return r
  })
  weblogQueue = task.catch(() => undefined)
  return task
}

export async function reportWeblog(songId: string, sourceId: string, seconds: number, cookie: string): Promise<{ startplay: Resp; play: Resp }> {
  return runSerializedWeblog(cookie, async () => {
    const startplay = {
      logs: JSON.stringify([{ action: 'startplay', json: { id: songId, type: 'song', mainsite: '1', mainsiteWeb: '1', content: `id=${sourceId}` } }]),
    }
    const play = {
      logs: JSON.stringify([{ action: 'play', json: {
        type: 'song', wifi: 0, download: 0, id: songId, time: seconds, end: 'playend',
        source: 'list', sourceId, mainsite: '1', mainsiteWeb: '1', content: `id=${sourceId}`,
      } }]),
    }
    const r1 = await eapiPost(WEBLOG_SIGN_PATH, startplay, cookie)
    await sleep(300)
    const r2 = await eapiPost(WEBLOG_SIGN_PATH, play, cookie)
    return { startplay: r1, play: r2 }
  })
}

/**
 * 播放层听歌时长上报：对外的单曲上报入口。
 *
 * 与自动听歌任务（runAccountListening）共用同一条 weblog 通道（startplay + play），
 * 但由「用户正常播放」触发、走独立账本与独立限流，不占自动听歌的每日首数配额。
 * 先补设备指纹字段再发，否则扫码/F12 Cookie 计数不稳定（设备字段补齐是已实测的必要条件）。
 */
export async function reportNeteasePlay(
  cookieRaw: string,
  songId: string,
  playlistId: string,
  seconds: number,
): Promise<{ ok: boolean; startCode?: number; playCode?: number }> {
  const cookie = ensureCookieIdentity(cookieRaw)
  const report = await reportWeblog(songId, playlistId, seconds, cookie)
  const ok = report.play?.code === 200 && report.startplay?.code === 200
  return { ok, startCode: report.startplay?.code, playCode: report.play?.code }
}

/** 从歌单取歌曲 id（weapi /weapi/v6/playlist/detail）
 *  2026-12-31 实测：老接口 /weapi/playlist/detail 对部分账号只返回前 20 首（trackCount=20，
 *  加 limit/n 参数也无效，疑似接口降级），导致播完 20 首后 candidates 永远为空、补跑轮空转；
 *  v6 接口返回完整 trackIds（579 首）。两种返回结构都兼容。 */
async function playlistTrackIds(playlistId: string, cookie: string): Promise<string[]> {
  const r: any = await weapiPost('/v6/playlist/detail', { id: playlistId, csrf_token: '' }, cookie)
  const pl = r?.playlist || r?.result || {}
  const raw: any[] = Array.isArray(pl.trackIds) && pl.trackIds.length
    ? pl.trackIds
    : (Array.isArray(pl.tracks) ? pl.tracks : [])
  const ids = raw.map((t: any) => String(t?.id ?? '')).filter((s: string) => /^\d+$/.test(s))
  const unique = Array.from(new Set(ids))
  if (unique.length && unique.length < 30) {
    console.log(`[平台账号] 网易听歌｜歌单 ${playlistId} 仅取到 ${unique.length} 首（trackCount=${pl.trackCount ?? '?'}），若与实际不符请检查接口返回`)
  }
  return unique
}

/** 分片拉流（制造真实流量），累计到 targetKB 或文件末尾 */
async function streamChunks(url: string, chunkKB = 256, targetKB = 1800): Promise<{ bytes: number; chunks: number }> {
  const chunk = chunkKB * 1024
  const target = targetKB * 1024
  let total = 0
  let idx = 0
  while (total < target) {
    const start = idx * chunk
    const end = start + chunk - 1
    let res
    try {
      res = await withTimeout(request<Buffer>(url, {
        method: 'get',
        headers: { Range: `bytes=${start}-${end}`, 'User-Agent': UA },
        raw: true,
      }), 30000, '网易听歌拉流')
    } catch { break }
    const buf: any = res.body
    const len = Buffer.isBuffer(buf) ? buf.length : (typeof buf === 'string' ? Buffer.byteLength(buf) : 0)
    if (!len) break
    total += len
    idx++
    if (len < chunk) break
    await sleep(300)
  }
  return { bytes: total, chunks: idx }
}

// ---------------- 单曲播放与一轮执行 ----------------
export interface ListeningSongResult {
  songId: string
  ok: boolean
  /** 取链阶段就失败（无版权/无链接），未产生播放与上报，不需要空等歌曲间隔 */
  noCopyright?: boolean
  reason?: string
  via?: string
  streamedKB?: number
  weblog?: string
}
export interface NeteaseListeningAccountResult {
  id: string
  label: string
  skipped?: boolean
  reason?: string
  played: number
  songs: ListeningSongResult[]
}

/** 播放一首歌：取链 → 分片拉流 → 真实等待 → 双事件上报 */
let lastResolveAt = 0
let resolveQueue: Promise<unknown> = Promise.resolve()
async function resolveSerialized(songId: string, cookie: string) {
  const task = resolveQueue.then(async () => {
    const waitMs = Math.max(0, lastResolveAt + 6000 - Date.now())
    if (waitMs > 0) await sleep(waitMs)
    lastResolveAt = Date.now()
    return resolveNetease({ id: songId, songmid: songId }, '128k', cookie)
  })
  resolveQueue = task.catch(() => undefined)
  return task
}

async function playOne(songId: string, sourceId: string, cookie: string, playSeconds: number): Promise<ListeningSongResult> {
  // 取链复用生产 resolver（会员/降级编排），失败（无版权）换歌；多号取链请求全局错开 ≥6 秒
  let resolved
  try {
    resolved = await resolveSerialized(songId, cookie)
  } catch (e: any) {
    return { songId, ok: false, reason: `取链异常：${e?.message || e}` }
  }
  if (!resolved.ok || !resolved.url) return { songId, ok: false, reason: resolved.error || '无可用链接', noCopyright: true }

  const stream = await streamChunks(resolved.url)
  // 真实等待，让上报的 time 与实际一致（ncmm#64 关键结论）
  await sleep(Math.max(0, playSeconds - Math.floor(stream.chunks * 0.3)) * 1000)
  const report = await reportWeblog(songId, sourceId, playSeconds, cookie)
  const weblogOk = report.play?.code === 200 && report.startplay?.code === 200
  return {
    songId, ok: weblogOk,
    reason: weblogOk ? undefined : `上报未成功：start=${report.startplay?.code} play=${report.play?.code}`,
    via: resolved.via,
    streamedKB: Math.round(stream.bytes / 1024),
    weblog: weblogOk ? 'success' : 'failed',
  }
}

/** 跑一个 wy 账号的自动听歌（可选 maxSongs 限制本轮最多播几首，供定时分批续跑） */
async function runAccountListening(
  acct: { id: string; label: string; cookie: string },
  cfg: NeteaseListeningConfig,
  opts: { maxSongs?: number; onProgress?: (msg: string) => void } = {},
): Promise<NeteaseListeningAccountResult> {
  const state = accountState(acct.id)
  const override = getNeteaseAccountOverride(acct.id)
  const dailyTarget = override.dailyTarget ?? cfg.dailyTarget
  let want = Math.max(0, dailyTarget - state.played)
  if (want <= 0) {
    return { id: acct.id, label: acct.label, skipped: true, reason: `今日已达目标首数（${state.played}/${dailyTarget}）`, played: state.played, songs: [] }
  }
  if (typeof opts.maxSongs === 'number' && opts.maxSongs > 0) want = Math.min(want, opts.maxSongs)
  // 满级自动停：按账号各自 level 判定，主号满级不影响小号；查询失败放行
  const level = await fetchUserLevel(acct.cookie, accountKey(acct.cookie))
  if (level !== null && level >= 10) {
    console.log(`[平台账号] 网易听歌｜${acct.label}：账号已满级（level ${level}），本轮跳过`)
    return { id: acct.id, label: acct.label, skipped: true, reason: '账号已满级', played: state.played, songs: [] }
  }
  const cookie = ensureCookieIdentity(acct.cookie)
  const allIds = await playlistTrackIds(cfg.playlistId, cookie)
  if (!allIds.length) {
    return { id: acct.id, label: acct.label, skipped: true, reason: '歌单取歌失败或歌单为空', played: state.played, songs: [] }
  }
  // 去掉今天已播过的，随机打乱（避免固定顺序像脚本），最多试 3×want 首以抵消无版权歌
  const candidates = allIds.filter(id => !state.songIds.includes(id))
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[candidates[i], candidates[j]] = [candidates[j], candidates[i]]
  }
  const songs: ListeningSongResult[] = []
  let played = state.played
  const totalWanted = Math.min(dailyTarget, state.played + want)
  for (const songId of candidates.slice(0, want * 3)) {
    if (played >= totalWanted) break
    const playSec = pickGapSeconds(cfg.playMinSeconds, cfg.playMaxSeconds)
    opts.onProgress?.(`${acct.label}：正在播放第 ${played + 1} 首（目标 ${totalWanted} 首，本首约 ${playSec}s）`)
    const r = await playOne(songId, cfg.playlistId, cookie, playSec)
    songs.push(r)
    if (r.ok) {
      console.log(`[平台账号] 网易听歌｜${acct.label}｜歌 ${songId}（${playSec}s）：成功`)
      markPlayed(acct.id, acct.label, songId)
      played++
    } else if (r.noCopyright) {
      console.log(`[平台账号] 网易听歌｜${acct.label}｜歌 ${songId}：无版权/无可用链接，直接换下一首（不计间隔）`)
      continue
    } else {
      console.log(`[平台账号] 网易听歌｜${acct.label}｜歌 ${songId}（${playSec}s）：失败（${r.reason || '未知原因'}）`)
    }
    // 每首之间随机间隔（默认 10~20 秒）
    await sleep(pickGapSeconds(cfg.gapMinSeconds, cfg.gapMaxSeconds) * 1000)
  }
  return { id: acct.id, label: acct.label, played, songs }
}

/**
 * 跑一轮所有 wy 账号的自动听歌（供单测与后台驱动复用）。
 * 多账号采用「错峰启动」而非同一秒并发：主号立即开始，后续账号随机晚 staggerMin~staggerMax 分钟再开始，
 * 模拟家人/前后脚打开 App 听歌；同时上报请求受全局 5s 间隔队列保护。
 */
export async function runNeteaseListening(opts: { force?: boolean; maxSongsPerAccount?: number; staggerMinMinutes?: number; staggerMaxMinutes?: number; onProgress?: (msg: string) => void } = {}): Promise<{
  startedAt: number
  halted?: string
  accounts: NeteaseListeningAccountResult[]
}> {
  const startedAt = Date.now()
  const cfg = getNeteaseListeningConfig()
  if (!cfg.enabled && !opts.force) return { startedAt, halted: '网易云自动听歌已关闭', accounts: [] }
  const list = store.getCookies('wy').sort((a, b) => Number(b.primary) - Number(a.primary))
  if (!list.length) return { startedAt, halted: '未配置网易云账号', accounts: [] }

  const active = list.filter(acct => getNeteaseAccountOverride(acct.id).listeningEnabled !== false)
  const skipped = list.filter(acct => getNeteaseAccountOverride(acct.id).listeningEnabled === false)
  for (const acct of skipped) {
    console.log(`[平台账号] 网易听歌｜${acct.label}：该账号已单独停用自动听歌，本轮跳过`)
  }

  let runningCount = 0
  const results = await Promise.all([
    ...active.map(async (acct, idx) => {
      const override = getNeteaseAccountOverride(acct.id)
      // 第 1 个号立即跑；第 2 个号随机晚 staggerMin~staggerMax 分钟开始（默认 8~15 分钟），第 3 个起再各加 3~6 分钟
      const baseMin = opts.staggerMinMinutes ?? 8
      const baseMax = opts.staggerMaxMinutes ?? 15
      const delayMin = idx === 0 ? 0 : (baseMin + Math.floor(Math.random() * Math.max(1, baseMax - baseMin + 1))) + (idx - 1) * (3 + Math.floor(Math.random() * 4))
      if (delayMin > 0) {
        console.log(`[平台账号] 网易听歌｜${acct.label}：错峰启动，${delayMin} 分钟后开始（避免同 IP 多号同时请求）`)
        opts.onProgress?.(`${acct.label}：错峰等待中（约 ${delayMin} 分钟后开始，主号播放中）`)
        await sleep(delayMin * 60_000)
      }
      runningCount++
      try {
        console.log(`[平台账号] 网易听歌｜${acct.label}：开始（目标 ${override.dailyTarget ?? cfg.dailyTarget} 首，每首 ${cfg.playMinSeconds}~${cfg.playMaxSeconds}s，间隔 ${cfg.gapMinSeconds}~${cfg.gapMaxSeconds}s）`)
        const r = await runAccountListening(acct, cfg, { maxSongs: opts.maxSongsPerAccount, onProgress: opts.onProgress })
        runningCount--
        return r
      } catch (e: any) {
        runningCount--
        console.log(`[平台账号] 网易听歌｜${acct.label}：异常 ${e?.message || e}`)
        return { id: acct.id, label: acct.label, skipped: true, reason: `异常：${e?.message || e}`, played: 0, songs: [] as ListeningSongResult[] }
      }
    }),
  ])
  const accounts: NeteaseListeningAccountResult[] = [
    ...results,
    ...skipped.map(acct => ({ id: acct.id, label: acct.label, skipped: true, reason: '该账号已单独停用', played: accountState(acct.id).played, songs: [] as ListeningSongResult[] })),
  ]
  // 按原始顺序排列返回
  const order = new Map(list.map((a, i) => [a.id, i]))
  accounts.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
  console.log(`[平台账号] 网易听歌本轮结束：新增成功 ${accounts.reduce((s, a) => s + (a.songs || []).filter(x => x.ok).length, 0)} 首；按账号明细：${accounts.map(a => `${a.label}=新增${(a.songs || []).filter(x => x.ok).length}首${a.skipped ? `(${a.reason || '跳过'})` : ''}`).join(' ｜ ')}`)
  return { startedAt, accounts }
}

// ---------------- 后台异步执行（手动/定时共用互斥运行器 + 前端轮询进度） ----------------
// 设计（2026-12-27 重构）：
//   - 不再切「每批 8 首 + 睡 45~75 分钟」的碎批次，到点后按设定节奏连续听完全日配额（1 小时左右），像正常人集中听歌；
//   - 账本按首落盘（markPlayed），容器重启/中断后 5~10 分钟自动检查当日欠账并补跑剩余首数，不再整天烂尾。
let listeningRunning = false
let listeningStartedAt = 0
let listeningFinishedAt = 0
let listeningCurrent = ''
let listeningHalted = ''
let listeningLastSummary = ''
let listeningRunKind: '' | 'manual' | 'scheduled' = ''
let listeningRetryTimer: NodeJS.Timeout | null = null
let listeningRetryCount = 0

function scheduleRemainingCatchup(reason: string, delayMinRange: [number, number] = [20, 35]): void {
  if (listeningRetryTimer) { clearTimeout(listeningRetryTimer); listeningRetryTimer = null }
  if (!getNeteaseListeningConfig().enabled || !hasRemainingToday()) return
  if (listeningRetryCount >= 5) {
    console.log(`[平台账号] 网易自动听歌：${reason}，但今日自动补跑已达上限（5 次），留待明日或手动补跑`)
    return
  }
  const [lo, hi] = delayMinRange
  const delayMin = lo + Math.floor(Math.random() * (hi - lo + 1))
  listeningRetryCount++
  listeningRetryTimer = setTimeout(() => {
    listeningRetryTimer = null
    if (!listeningRunning && getNeteaseListeningConfig().enabled && hasRemainingToday()) {
      console.log(`[平台账号] 网易自动听歌：执行补跑（${reason}，第 ${listeningRetryCount} 次补跑）`)
      startBackgroundListening('scheduled', undefined, false)
    }
  }, delayMin * 60_000)
  if (typeof listeningRetryTimer.unref === 'function') listeningRetryTimer.unref()
  console.log(`[平台账号] 网易自动听歌：今日仍有欠账（${reason}），将在 ${delayMin} 分钟后自动补跑剩余首数`)
}

/** 服务启动时调用：若今日已过开始时间且未跑满当日目标（比如重启打断过），5~10 分钟后自动补跑 */
export function scheduleNeteaseListeningStartupCatchup(): void {
  const cfg = getNeteaseListeningConfig()
  if (!cfg.enabled) return
  const now = new Date()
  if (now.getHours() < cfg.startHour) return
  if (!hasRemainingToday()) return
  scheduleRemainingCatchup('检测到今日未达目标（可能是服务重启打断）', [5, 10])
}

export function getNeteaseListeningManualState() {
  return {
    running: listeningRunning,
    kind: listeningRunKind || undefined,
    startedAt: listeningStartedAt,
    finishedAt: listeningFinishedAt,
    current: listeningCurrent,
    halted: listeningHalted || undefined,
    lastSummary: listeningLastSummary || undefined,
    report: getNeteaseListeningReport(),
  }
}

function remainingForToday(acctId: string): number {
  const st = accountState(acctId)
  const target = getNeteaseAccountOverride(acctId).dailyTarget ?? getNeteaseListeningConfig().dailyTarget
  return Math.max(0, target - st.played)
}

function hasRemainingToday(): boolean {
  return store.getCookies('wy').some(a => {
    if (getNeteaseAccountOverride(a.id).listeningEnabled === false) return false
    return remainingForToday(a.id) > 0
  })
}

function startBackgroundListening(kind: 'manual' | 'scheduled', maxSongsPerAccount?: number, force = false) {
  listeningRunning = true
  listeningRunKind = kind
  listeningStartedAt = Date.now()
  listeningFinishedAt = 0
  listeningHalted = ''
  listeningLastSummary = ''
  listeningCurrent = '准备执行…'
  const isManual = kind === 'manual'
  void runNeteaseListening({
    force,
    maxSongsPerAccount,
    // 定时/补跑第 2 号错峰 8~15 分钟；手动点「立即跑一轮」小号错峰缩短到 2~5 分钟方便观察
    staggerMinMinutes: isManual ? 2 : 8,
    staggerMaxMinutes: isManual ? 5 : 15,
    onProgress: msg => { listeningCurrent = msg },
  })
    .then(r => {
      if (r.halted) {
        listeningHalted = r.halted
        listeningLastSummary = r.halted
        return
      }
      listeningLastSummary = r.accounts.map(a => {
        if (a.skipped) return `${a.label}：跳过（${a.reason || '—'}，今日 ${a.played} 首）`
        const target = getNeteaseAccountOverride(a.id).dailyTarget ?? getNeteaseListeningConfig().dailyTarget
        return `${a.label}：今日 ${a.played}/${target} 首（本轮 +${(a.songs || []).filter(s => s.ok).length} 首）`
      }).join('；')
    })
    .catch((e: any) => {
      listeningHalted = `出错：${e?.message || e}`
      listeningLastSummary = listeningHalted
    })
    .finally(() => {
      listeningCurrent = ''
      listeningRunning = false
      listeningFinishedAt = Date.now()
      listeningRunKind = ''
      // 若本轮跑完仍未达标（比如歌单无版权歌较多），安排一次错峰补跑；已达标则不排任何多余定时器
      scheduleRemainingCatchup('上一轮后仍有剩余首数', [20, 35])
    })
}

/** 手动「立即跑一轮」：后台跑完今日各账号剩余目标（断点续算），立即返回不阻塞 HTTP */
export function startNeteaseListeningManual(): { started: boolean; running: boolean; message: string } {
  if (listeningRunning) {
    return { started: false, running: true, message: listeningCurrent || '上一轮自动听歌还在进行中，完成后再点' }
  }
  if (listeningRetryTimer) { clearTimeout(listeningRetryTimer); listeningRetryTimer = null }
  listeningRetryCount = 0
  startBackgroundListening('manual', undefined, true)
  return { started: true, running: true, message: '已在后台执行自动听歌（按各账号目标补足今日剩余首数，不受页面关闭影响），进度会实时更新在卡片上' }
}

// ---------------- 调度（每天到点一轮跑完；服务重启后若欠账自动补跑） ----------------
let listeningTimer: NodeJS.Timeout | null = null
let listeningNextRunAt = 0
function nextDailyAt(startHour: number, now = Date.now()): number {
  const d = new Date(now)
  const at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), startHour, 0, 0, 0).getTime()
  return at > now ? at : at + 24 * 60 * 60 * 1000
}
function scheduleNeteaseListening(): void {
  if (listeningTimer) return
  const cfg = getNeteaseListeningConfig()
  if (!cfg.enabled) {
    listeningNextRunAt = 0
    console.log('[平台账号] 网易自动听歌处于关闭状态（后台开启后自动排程，无需重启）')
    return
  }
  const at = nextDailyAt(cfg.startHour) + Math.floor(Math.random() * cfg.startJitterMaxSeconds) * 1000
  listeningNextRunAt = at
  const delay = Math.max(1000, at - Date.now())
  const timer = setTimeout(() => {
    listeningTimer = null
    listeningNextRunAt = 0
    listeningRetryCount = 0
    // 到点后台跑完整当日目标（各账号错峰启动），不再切 8 首小批长睡
    if (!listeningRunning) startBackgroundListening('scheduled', undefined, false)
    scheduleNeteaseListening()
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()
  listeningTimer = timer
  const when = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  console.log(`[任务][网易云][listening] ${JSON.stringify({ event: 'scheduled', startHour: cfg.startHour, jitterMaxSeconds: cfg.startJitterMaxSeconds, nextRun: when.toLocaleString('zh-CN', { hour12: false }), dailyTarget: cfg.dailyTarget })}`)
}
/** 启动 */
export function startNeteaseListening(): void {
  scheduleNeteaseListening()
  scheduleNeteaseListeningStartupCatchup()
}
/** 配置改动后重排，不必重启 */
export function rescheduleNeteaseListening(): void {
  if (listeningTimer) { clearTimeout(listeningTimer); listeningTimer = null }
  if (listeningRetryTimer) { clearTimeout(listeningRetryTimer); listeningRetryTimer = null }
  listeningNextRunAt = 0
  listeningRetryCount = 0
  scheduleNeteaseListening()
  // 若今天已过开始时间且还有欠账（例如刚打开开关），8~15 分钟内自动补跑
  scheduleNeteaseListeningStartupCatchup()
}
