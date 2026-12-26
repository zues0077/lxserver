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
  dailyTarget: number
  playSeconds: number
  gapMinSeconds: number
  gapMaxSeconds: number
  playlistId: string
  checkWaitSeconds: number
  accountOverrides: Record<string, { listeningEnabled?: boolean; benefitsEnabled?: boolean; dailyTarget?: number }>
}

export function getNeteaseListeningConfig(): NeteaseListeningConfig {
  const c = config()
  let lo = num('musicAccount.netease.listeningGapMinSeconds', 30, 5, 3600)
  let hi = num('musicAccount.netease.listeningGapMaxSeconds', 90, 5, 3600)
  if (lo > hi) [lo, hi] = [hi, lo]
  return {
    enabled: c['musicAccount.netease.listeningEnabled'] === true,
    startHour: num('musicAccount.netease.listeningStartHour', 9, 0, 23),
    dailyTarget: num('musicAccount.netease.listeningDailyTarget', 20, 1, 100),
    playSeconds: num('musicAccount.netease.listeningPlaySeconds', 129, 30, 600),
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

/** weblog 双事件：startplay → 最近播放；play → 周榜/等级 */
export async function reportWeblog(songId: string, sourceId: string, seconds: number, cookie: string): Promise<{ startplay: Resp; play: Resp }> {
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

/** 从歌单取歌曲 id（weapi /weapi/playlist/detail）
 *  实测该接口返回 `{ result: {...}, code: 200 }`，歌单在 result 下且只有 tracks[].id（没有 trackIds）；
 *  新版接口可能返回 `{ playlist: {...} }` 带 trackIds，两种都兼容。 */
async function playlistTrackIds(playlistId: string, cookie: string): Promise<string[]> {
  const r: any = await weapiPost('/playlist/detail', { id: playlistId, csrf_token: '' }, cookie)
  const pl = r?.result || r?.playlist || {}
  const raw: any[] = Array.isArray(pl.trackIds) && pl.trackIds.length
    ? pl.trackIds
    : (Array.isArray(pl.tracks) ? pl.tracks : [])
  const ids = raw.map((t: any) => String(t?.id ?? '')).filter((s: string) => /^\d+$/.test(s))
  return Array.from(new Set(ids))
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
async function playOne(songId: string, sourceId: string, cookie: string, playSeconds: number): Promise<ListeningSongResult> {
  // 取链复用生产 resolver（会员/降级编排），失败（无版权）换歌
  let resolved
  try {
    resolved = await resolveNetease({ id: songId, songmid: songId }, '128k', cookie)
  } catch (e: any) {
    return { songId, ok: false, reason: `取链异常：${e?.message || e}` }
  }
  if (!resolved.ok || !resolved.url) return { songId, ok: false, reason: resolved.error || '无可用链接' }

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
    opts.onProgress?.(`${acct.label}：正在播放第 ${played + 1} 首（目标 ${totalWanted} 首，每首约 ${cfg.playSeconds}s）`)
    const r = await playOne(songId, cfg.playlistId, cookie, cfg.playSeconds)
    songs.push(r)
    // 逐首结果落日志：之前只在内存返回值里，跑完即丢，用户翻日志看不到到底哪首成功。
    // 只记 songId 与成功/失败原因，绝不写 cookie。
    console.log(`[平台账号] 网易听歌｜${acct.label}｜歌 ${songId}：${r.ok ? '成功' : `失败（${r.reason || '未知原因'}）`}`)
    if (r.ok) {
      markPlayed(acct.id, acct.label, songId)
      played++
    }
    // 每首之间随机间隔（防风控）
    await sleep(pickGapSeconds(cfg.gapMinSeconds, cfg.gapMaxSeconds) * 1000)
  }
  return { id: acct.id, label: acct.label, played, songs }
}

/** 跑一轮所有 wy 账号的自动听歌（供单测与后台驱动复用） */
export async function runNeteaseListening(opts: { force?: boolean; maxSongsPerAccount?: number; onProgress?: (msg: string) => void } = {}): Promise<{
  startedAt: number
  halted?: string
  accounts: NeteaseListeningAccountResult[]
}> {
  const startedAt = Date.now()
  const cfg = getNeteaseListeningConfig()
  if (!cfg.enabled && !opts.force) return { startedAt, halted: '网易云自动听歌已关闭', accounts: [] }
  const list = store.getCookies('wy').sort((a, b) => Number(b.primary) - Number(a.primary))
  if (!list.length) return { startedAt, halted: '未配置网易云账号', accounts: [] }

  const accounts: NeteaseListeningAccountResult[] = []
  for (let i = 0; i < list.length; i++) {
    const acct = list[i]
    const override = getNeteaseAccountOverride(acct.id)
    if (override.listeningEnabled === false) {
      console.log(`[平台账号] 网易听歌｜${acct.label}：该账号已单独停用自动听歌，本轮跳过`)
      accounts.push({ id: acct.id, label: acct.label, skipped: true, reason: '该账号已单独停用', played: 0, songs: [] })
      continue
    }
    try {
      console.log(`[平台账号] 网易听歌｜${acct.label}：开始（目标 ${override.dailyTarget ?? cfg.dailyTarget} 首，每首 ${cfg.playSeconds}s）`)
      const r = await runAccountListening(acct, cfg, { maxSongs: opts.maxSongsPerAccount, onProgress: opts.onProgress })
      accounts.push(r)
    } catch (e: any) {
      console.log(`[平台账号] 网易听歌｜${acct.label}：异常 ${e?.message || e}`)
      accounts.push({ id: acct.id, label: acct.label, skipped: true, reason: `异常：${e?.message || e}`, played: 0, songs: [] })
    }
  }
  console.log(`[平台账号] 网易听歌本轮结束：${accounts.reduce((s, a) => s + a.played, 0)} 首`)
  return { startedAt, accounts }
}

// ---------------- 后台异步执行（手动/定时共用互斥运行器 + 前端轮询进度） ----------------
// 背景：手动接口旧实现同步等整轮跑完才回 HTTP（20+30 首 ≈ 3 小时），必被浏览器/反代掐断或遇重启丢进度；
// 账本按首落盘（markPlayed），任何中断后重新启动都只补当日剩余首数，天然断点续跑、不重复。
let listeningRunning = false
let listeningStartedAt = 0
let listeningFinishedAt = 0
let listeningCurrent = ''
let listeningHalted = ''
let listeningLastSummary = ''
let listeningRunKind: '' | 'manual' | 'scheduled' = ''
let listeningBatchTimer: NodeJS.Timeout | null = null
const BATCH_SIZE = 8 // 定时首批/每批每号最多首数：8 首 × (129s+间隔60s) ≈ 25 分钟，避免一批连跑数小时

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
  void runNeteaseListening({
    force,
    maxSongsPerAccount,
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
      // 定时批次还有剩余首数时安排下一批续跑（手动整轮已一次跑完，无需再排）
      if (kind === 'scheduled') {
        if (listeningBatchTimer) { clearTimeout(listeningBatchTimer); listeningBatchTimer = null }
        if (getNeteaseListeningConfig().enabled && hasRemainingToday()) {
          const delayMs = (45 + Math.floor(Math.random() * 31)) * 60 * 1000 // 45~75 分钟后错峰续跑下一批
          listeningBatchTimer = setTimeout(() => {
            listeningBatchTimer = null
            if (!listeningRunning && getNeteaseListeningConfig().enabled && hasRemainingToday()) {
              startBackgroundListening('scheduled', BATCH_SIZE, false)
            }
          }, delayMs)
          if (typeof listeningBatchTimer.unref === 'function') listeningBatchTimer.unref()
          console.log(`[平台账号] 网易自动听歌：本批结束仍有剩余首数，将在 ${Math.round(delayMs / 60000)} 分钟后自动续跑下一批（断点按账本续算）`)
        }
      }
    })
}

/** 手动「立即跑一轮」：后台跑完今日各账号剩余目标（断点续算），立即返回不阻塞 HTTP */
export function startNeteaseListeningManual(): { started: boolean; running: boolean; message: string } {
  if (listeningRunning) {
    return { started: false, running: true, message: listeningCurrent || '上一轮自动听歌还在进行中，完成后再点' }
  }
  // 若定时批次已排了续跑定时器，手动直接接棒跑完剩余，清掉续跑定时器避免重复
  if (listeningBatchTimer) { clearTimeout(listeningBatchTimer); listeningBatchTimer = null }
  startBackgroundListening('manual', undefined, true)
  return { started: true, running: true, message: '已在后台执行自动听歌（按各账号目标补足今日剩余首数，不受页面关闭影响），进度会实时更新在卡片上' }
}

// ---------------- 调度（每天到点先跑首批，之后分批错峰续跑直至达到各账号目标） ----------------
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
  const at = nextDailyAt(cfg.startHour)
  listeningNextRunAt = at
  const delay = Math.max(1000, at - Date.now())
  const timer = setTimeout(() => {
    listeningTimer = null
    listeningNextRunAt = 0
    // 到点后台分批跑：首批最多每号 BATCH_SIZE 首，剩余首数自动错峰续批直至达标
    if (!listeningRunning) startBackgroundListening('scheduled', BATCH_SIZE, false)
    scheduleNeteaseListening()
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()
  listeningTimer = timer
  const when = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  console.log(`[平台账号] 网易自动听歌已排程：每天 ${pad(cfg.startHour)}:00 开始分批跑（默认每批每号最多 ${BATCH_SIZE} 首，未完成自动错峰续批），下次 ${when.getMonth() + 1}/${when.getDate()} ${pad(when.getHours())}:${pad(when.getMinutes())}`)
}
/** 启动 */
export function startNeteaseListening(): void { scheduleNeteaseListening() }
/** 配置改动后重排，不必重启 */
export function rescheduleNeteaseListening(): void {
  if (listeningTimer) { clearTimeout(listeningTimer); listeningTimer = null }
  listeningNextRunAt = 0
  scheduleNeteaseListening()
}
