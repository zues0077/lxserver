/**
 * QQ 音乐听歌上报（B 组）—— 与取链完全解耦的 App 会话上报
 *
 * 口径与边界（2026-12-27 实测验证）：
 * 1. 成对发送（B1）：官方切歌同时发 `ListeningMusicReport`（music.richFlag.listening）+
 *    `ReportPlayRecentlyInfo`（music.musicasset.PlayRecentlyWrite）。
 *    - `ListeningMusicReport` 记听歌行为，QQ 号纯 JSON 返回 code:0, errmsg:"ok..."。
 *    - `ReportPlayRecentlyInfo` 更新「最近播放列表」：必须 type:2、非空字符串 id、非空 auxillaryID，
 *      否则假返回 ret:0, timeList:[] 而不写入。这里用歌曲详情里的真实歌手 id 作为 auxillaryID。
 * 2. 凭证解耦（B2）：
 *    - 取链继续用账号上的网页 `cookie`（qm_keyst），本模块绝不读写取链 Cookie；
 *    - App 凭证 `appSession` 加密存在 store 的 `appSessionEnc` 字段，支持两种来源：
 *      ① QQ 扫码（推荐，免平板）：存完整 OAuth Cookie（oauthCookie，含长期 p_skey），服务端自动向 graph.qq.com
 *         mint 一次性 code 再调 `QQConnectLogin.LoginServer.QQLogin`（comm.ct:19）换出 159 位 App musickey。
 *         实测 p_skey 可反复 mint code 无需重新扫码，ct:19 换出的票可多把并存互不顶号、标称寿命 3 天；
 *      ② 手工导入长期 token（备用）：走 `music.login.LoginServer.Login`（loginType:2）换票（AT 过期后平台不自动续，仅短期窗口可用）。
 *    - 扫码通道换出的 App musickey 内存缓存 24 小时，其余缓存 4 小时，并发单飞复用同一请求；
 *    - 连续失败 3 次熔断 10 分钟（与 playbackReport 的冷却独立，双保险）；任何异常只记脱敏日志，绝不影响取链；
 *    - 一旦返回 `code:405 / errmsg:"wx login"`，判定该号为微信登录（服务端硬拒时长上报），
 *      立即在 store 里把该号 appSession 标记为 disabled（自动关闭该号上报），后续不再重试，直到重新导入有效 QQ 号凭证。
 * 3. 边界（C 组，明确不做）：
 *    - 微信登录账号的听歌时长/勋章上报（平台硬拒 405 wx login）；
 *    - 不把 `ReportPlayRecentlyInfo` 当作「听歌时长」：它只写最近播放历史，时长/勋章数据来自 `ListeningMusicReport`
 *      （所属 `music.richFlag.listening`，具体涨的是听歌报告时长、勋章进度还是绿钻任务，需在 App「我的→听歌报告/勋章」页面观察确认）。
 *
 * 注：App token 首次导入走 `importQqAppSession`（导入时立即调 Login 实测换票，假 token 直接拒收）。
 * 扫码自动换 App token（openmobile m_authorize）实测被 APK 签名校验拦截（error=100010），不采用。
 */

import * as crypto from 'node:crypto'
import { musicuPost, QQ_APP_UA, QQ_WEB_UA } from './qqMusicu'
import { request } from './http'
import { readSetCookies } from './qrLogin/util'
import { createQQ, checkQQ, TTL_SEC as QQ_QR_TTL_SEC, POLL_INTERVAL_MS as QQ_QR_POLL_INTERVAL_MS } from './qrLogin/qq'
import * as store from './store'
import type { QqAppSessionPayload } from './store'

const APP_COMM = { ct: 11, cv: 21000708, platform: 'yqq.json' }
const OAUTH_APP_COMM = { g_tk: 5381, platform: 'qqmusic', ct: 19, cv: 21000708, format: 'json' }
const KEY_CACHE_TTL_MS = 4 * 60 * 60 * 1000
/** 扫码通道（QQLogin ct:19）换出的 App musickey 寿命 3 天（keyExpiresIn=259200），缓存 24 小时滚动重换 */
const QR_KEY_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const FAIL_THRESHOLD = 3
const CIRCUIT_COOLDOWN_MS = 10 * 60 * 1000

interface CachedKey {
  musickey: string
  musicuin: string
  expiresAt: number
}
const keyCache = new Map<string, CachedKey>()
const inflightLogin = new Map<string, Promise<CachedKey | null>>()
const loginFailCount = new Map<string, number>()
const loginCircuitUntil = new Map<string, number>()

interface TrackMeta {
  songId: string
  songmid: string
  singerId: string
}
const trackCache = new Map<string, { meta: TrackMeta; at: number }>()
const TRACK_CACHE_TTL_MS = 24 * 60 * 60 * 1000

export interface QqReportOutcome {
  ok: boolean
  reason?: string
  listeningCode?: number
  recentRet?: number
}

function isWxLoginErr(code: number, message?: string): boolean {
  return code === 405 || /wx\s*login/i.test(String(message || ''))
}

/** App musickey → 上报用 Cookie */
export function buildAppCookie(musickey: string, musicuin: string): string {
  const uin = String(musicuin || '0').replace(/^o/, '')
  return `musickey=${musickey}; musicuin=${uin}; uin=${uin}; authst=${musickey}; qm_keyst=${musickey}; tmeLoginType=2`
}

/** 把 Set-Cookie 里的字段合并回 oauthCookie 字符串（同名覆盖，保留 p_skey 等轮换后的值） */
function mergeCookieString(base: string, setCookieHeaders: any): string {
  const map: Record<string, string> = {}
  for (const part of String(base || '').split(';')) {
    const s = part.trim()
    const i = s.indexOf('=')
    if (i > 0) map[s.slice(0, i).trim()] = s.slice(i + 1).trim()
  }
  const updates = readSetCookies({ 'set-cookie': setCookieHeaders })
  for (const [k, v] of Object.entries(updates)) {
    if (v) map[k] = v
  }
  return Object.entries(map).map(([k, v]) => `${k}=${v}`).join('; ')
}

function parseCookieMap(cookie: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of String(cookie || '').split(';')) {
    const s = part.trim()
    const i = s.indexOf('=')
    if (i > 0) out[s.slice(0, i).trim()] = s.slice(i + 1).trim()
  }
  return out
}

function gtk33(text: string): number {
  let h = 5381
  for (let i = 0; i < text.length; i++) {
    h += (h << 5) + text.charCodeAt(i)
    h &= 0x7fffffff
  }
  return h
}

/**
 * 扫码免平板主通道：用持久化的 OAuth Cookie（含长期 p_skey）向 graph.qq.com 静默 mint 一次性 code，
 * 再调 QQConnectLogin.LoginServer.QQLogin（comm.ct:19）直接换出 159 位 App musickey。
 * 实测（2026-12-27）：p_skey 可反复 mint code 无需用户确认；ct:19 连续换出的多把 159 位票互不顶号、同时有效。
 */
async function exchangeViaOAuthCookie(itemId: string, sess: QqAppSessionPayload): Promise<CachedKey | null> {
  const oauthCookie = String(sess.oauthCookie || '')
  const ckMap = parseCookieMap(oauthCookie)
  const pSkey = ckMap.p_skey || ''
  const pUin = ckMap.p_uin || ckMap.uin || ckMap.pt2gguin || ''
  if (!pSkey) return null

  const form = new URLSearchParams({
    response_type: 'code',
    client_id: '100497308',
    redirect_uri: `https://y.qq.com/portal/wx_redirect.html?login_type=1&surl=${encodeURIComponent('https://y.qq.com/')}`,
    scope: 'get_user_info,get_app_friends',
    state: 'state',
    switch: '',
    from_ptlogin: '1',
    src: '1',
    update_auth: '1',
    openapi: '1010_1030',
    g_tk: String(gtk33(pSkey)),
    auth_time: String(Date.now()),
    ui: crypto.randomUUID(),
  })

  const ar = await request('https://graph.qq.com/oauth2.0/authorize', {
    method: 'post',
    body: form.toString(),
    followMax: 0,
    timeout: 12000,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': QQ_WEB_UA,
      Cookie: oauthCookie,
      Referer: 'https://graph.qq.com/oauth2.0/login_jump',
    },
  })
  const loc = String(ar.headers?.location || '')
  const code = (loc.match(/[?&#]code=([^&]+)/) || [])[1] || ''
  const mergedCookie = mergeCookieString(oauthCookie, ar.headers?.['set-cookie'])
  if (!code) {
    console.log(`[QQ上报] p_skey 换 OAuth code 失败（账号 ${itemId}，HTTP ${ar.statusCode}，可能 p_skey 已过期需重扫）`)
    return null
  }

  const r = await musicuPost<any>('QQConnectLogin.LoginServer', 'QQLogin', { code }, {
    comm: OAUTH_APP_COMM,
    cookie: mergedCookie,
    ua: QQ_WEB_UA,
    timeoutMs: 12000,
  })
  const d: any = r.data || {}
  const mk = String(d.musickey || '')
  const musicuin = String(d.musicid || d.str_musicid || sess.musicid).replace(/^o/, '')
  if (!r.ok || mk.length < 120) {
    console.log(`[QQ上报] QQLogin(ct:19) 换 App musickey 失败（账号 ${itemId}，code=${r.reqCode || r.code}）`)
    return null
  }

  // p_skey 若被轮换则一并写回，保证下次静默换 code 仍可用；取链 Cookie 完全不动
  const next: QqAppSessionPayload = {
    ...sess,
    oauthCookie: mergedCookie,
    access_token: d.access_token ? String(d.access_token) : sess.access_token,
    refresh_token: d.refresh_token ? String(d.refresh_token) : sess.refresh_token,
    musicid: musicuin || sess.musicid,
  }
  if (next.oauthCookie !== sess.oauthCookie || next.access_token !== sess.access_token || next.refresh_token !== sess.refresh_token) {
    store.saveQqAppSession(next, itemId)
  }
  // keyExpiresIn 通常 259200 秒（3 天），这里统一按 24 小时缓存滚动换（远小于票寿命，且换新不顶旧票）
  return { musickey: mk, musicuin, expiresAt: Date.now() + QR_KEY_CACHE_TTL_MS }
}

/** 用长期 token 调 LoginServer.Login 换 App musickey（loginType:2 必传，漏传回 104400） */
async function exchangeViaAppToken(itemId: string, sess: QqAppSessionPayload): Promise<CachedKey | null> {
  const musicuin = String(sess.musicid).replace(/^o/, '')
  const r = await musicuPost<any>('music.login.LoginServer', 'Login', {
    openid: sess.openid,
    access_token: sess.access_token,
    refresh_token: sess.refresh_token,
    expired_in: 0,
    musicid: Number(musicuin),
    loginType: 2,
  }, {
    comm: { ...APP_COMM, uin: musicuin },
    ua: QQ_APP_UA,
    timeoutMs: 12000,
  })

  if (!r.ok || !r.data?.musickey) {
    console.log(`[QQ上报] 换 App musickey 失败（账号 ${itemId}，code=${r.reqCode || r.code}）：${r.message || '无 musickey'}`)
    return null
  }
  const mk = String(r.data.musickey)

  // 若平台轮换了 access_token / refresh_token，安全写回 appSession（不动取链 Cookie）
  const nextAt: QqAppSessionPayload = {
    ...sess,
    access_token: r.data.access_token ? String(r.data.access_token) : sess.access_token,
    refresh_token: r.data.refresh_token ? String(r.data.refresh_token) : sess.refresh_token,
  }
  if (nextAt.access_token !== sess.access_token || nextAt.refresh_token !== sess.refresh_token) {
    store.saveQqAppSession(nextAt, itemId)
  }

  const expiredAtMs = Number(r.data.expired_at || 0) > 1e11
    ? Number(r.data.expired_at)
    : Number(r.data.expired_at || 0) > 0 ? Number(r.data.expired_at) * 1000 : 0
  const cap = Date.now() + KEY_CACHE_TTL_MS
  const expiresAt = expiredAtMs > Date.now() + 15 * 60_000 ? Math.min(expiredAtMs - 10 * 60_000, cap) : cap
  return { musickey: mk, musicuin, expiresAt }
}

async function doExchange(itemId: string, sess: QqAppSessionPayload): Promise<CachedKey | null> {
  if (sess.oauthCookie) {
    const k = await exchangeViaOAuthCookie(itemId, sess)
    if (k) return k
    // p_skey 失效等极端情况下，若 token 仍新鲜则兜底试一次（随后缓存期会再次重试 oauthCookie）
  }
  return exchangeViaAppToken(itemId, sess)
}

/** 拿该账号可用的 App musickey（命中缓存直接返回，否则单飞换取并记熔断） */
async function getAppMusicKey(entry: { itemId: string; session: QqAppSessionPayload }): Promise<{ key?: CachedKey; reason?: string }> {
  const { itemId, session } = entry
  if (session.disabled) return { reason: 'app_session_disabled' }

  const until = loginCircuitUntil.get(itemId) || 0
  if (Date.now() < until) return { reason: 'circuit_open' }

  const cached = keyCache.get(itemId)
  if (cached && cached.expiresAt > Date.now() + 60_000) return { key: cached }

  if (inflightLogin.has(itemId)) {
    const k = await inflightLogin.get(itemId)!
    return k ? { key: k } : { reason: 'login_failed' }
  }
  const p = doExchange(itemId, session)
  inflightLogin.set(itemId, p)
  try {
    const k = await p
    if (!k) {
      const fails = (loginFailCount.get(itemId) || 0) + 1
      loginFailCount.set(itemId, fails)
      if (fails >= FAIL_THRESHOLD) {
        loginCircuitUntil.set(itemId, Date.now() + CIRCUIT_COOLDOWN_MS)
        loginFailCount.set(itemId, 0)
        console.log(`[QQ上报] 账号 ${itemId} 连续 ${FAIL_THRESHOLD} 次换 key 失败，熔断 ${CIRCUIT_COOLDOWN_MS / 60000} 分钟（不影响取链）`)
      }
      return { reason: 'login_failed' }
    }
    keyCache.set(itemId, k)
    loginFailCount.set(itemId, 0)
    loginCircuitUntil.delete(itemId)
    return { key: k }
  } catch (e: any) {
    console.log(`[QQ上报] 换 key 异常（账号 ${itemId}）：${e?.message || e}`)
    return { reason: 'login_exception' }
  } finally {
    inflightLogin.delete(itemId)
  }
}

/** 从数字 id / songmid 补齐 ListeningMusicReport 与最近播放需要的 songId / songmid / singerId（auxillaryID） */
async function resolveTrackMeta(songIdOrMid: string, explicitMid?: string): Promise<TrackMeta | null> {
  const raw = String(songIdOrMid || '').trim()
  const midIn = String(explicitMid || '').trim()
  const cacheKey = `${raw}|${midIn}`
  const hit = trackCache.get(cacheKey)
  if (hit && Date.now() - hit.at < TRACK_CACHE_TTL_MS) return hit.meta

  const numeric = /^\d+$/.test(raw) ? raw : ''
  const effectiveMid = midIn || (raw && !/^\d+$/.test(raw) ? raw : '')

  // 若两个值都齐了但还没有歌手 id，仍查一次详情以拿到非空真实 auxillaryID
  const r = await musicuPost<any>('music.pf_song_detail_svr', 'get_song_detail_yqq', {
    song_type: 0,
    ...(numeric ? { song_id: Number(numeric) } : { song_mid: effectiveMid }),
  }, { timeoutMs: 10000 })

  let meta: TrackMeta | null = null
  const track = r.data?.track_info
  if (r.ok && track && track.id) {
    meta = {
      songId: String(track.id),
      songmid: String(track.mid || effectiveMid || ''),
      singerId: String(track.singer?.[0]?.id || ''),
    }
  } else if (numeric && midIn) {
    // 详情查询临时网络异常时的保守兜底：songId 与显式 songmid 都已知才允许继续
    meta = { songId: numeric, songmid: midIn, singerId: '' }
  }
  if (!meta || !meta.songId || !meta.songmid) return null
  // auxillaryID 不能空串（空串会假成功不写入）：拿不到歌手 id 时退回歌曲数字 id 兜底
  if (!meta.singerId) meta.singerId = meta.songId
  trackCache.set(cacheKey, { meta, at: Date.now() })
  if (trackCache.size > 2000) {
    const firstKey = trackCache.keys().next().value
    if (firstKey) trackCache.delete(firstKey)
  }
  return meta
}

/** 选出用于上报的 appSession：优先主账号有 session 的，或匹配 primary tx 取链账号 */
function pickAppSessionEntry(): { itemId: string; session: QqAppSessionPayload } | null {
  const list = store.listQqAppSessions()
  if (!list.length) return null
  const active = list.find(x => x.primary && !x.session.disabled) || list.find(x => !x.session.disabled) || list[0]
  return { itemId: active.itemId, session: active.session }
}

/** 上报一次听歌（由 playbackReport 限流/冷却/账本通过后调用；内部永不抛异常影响主流程） */
export async function reportQqListening(input: {
  songId: string
  songmid?: string
  playedSeconds: number
}): Promise<QqReportOutcome> {
  try {
    const entry = pickAppSessionEntry()
    if (!entry) return { ok: false, reason: 'no_app_session' }

    const meta = await resolveTrackMeta(input.songId, input.songmid)
    if (!meta) return { ok: false, reason: 'track_meta_failed' }

    const { key, reason } = await getAppMusicKey(entry)
    if (!key) return { ok: false, reason: reason || 'no_app_key' }

    const cookie = buildAppCookie(key.musickey, key.musicuin)
    const uin = key.musicuin
    const nowSec = Math.floor(Date.now() / 1000)
    const ms = Math.floor(input.playedSeconds * 1000)

    // ① ListeningMusicReport：记听歌行为（richFlag.listening 域）
    const rListen = await musicuPost<any>('music.richFlag.listening', 'ListeningMusicReport', {
      songmid: meta.songmid,
      songtype: 1,
      pauseFlag: true,
      remainingTime: 0,
      songPlayTime: ms,
      songid: Number(meta.songId),
      speed: 1,
      icon2: 1126930698993664,
      playList: [Number(meta.songId)],
    }, { comm: { ...APP_COMM, uin }, cookie, ua: QQ_APP_UA, timeoutMs: 12000 })

    // 405 wx login：微信登录账号被服务端硬拒，自动关闭该号上报（绝不碰取链）
    if (!rListen.ok && isWxLoginErr(rListen.reqCode, rListen.message)) {
      store.disableQqAppSession(entry.itemId, '微信登录账号不支持服务端听歌上报（405 wx login），已自动关闭该号上报')
      keyCache.delete(entry.itemId)
      console.log(`[QQ上报] 检测到微信登录（405 wx login，账号 ${entry.itemId}），已自动关闭该号 QQ 上报`)
      return { ok: false, reason: 'wx_login_disabled', listeningCode: rListen.reqCode }
    }

    // ② ReportPlayRecentlyInfo：更新最近播放列表（id 为字符串、type:2、auxillaryID 非空，缺一即假成功）
    const rRecent = await musicuPost<any>('music.musicasset.PlayRecentlyWrite', 'ReportPlayRecentlyInfo', {
      data: [{
        id: meta.songId,
        type: 2,
        lastTime: nowSec,
        listenCnt: 1,
        auxillaryID: meta.singerId,
        auxillaryDict: {},
      }],
    }, { comm: { ...APP_COMM, uin }, cookie, ua: QQ_APP_UA, timeoutMs: 12000 })

    const recentTimeList = rRecent.data?.timeList
    const recentActuallyWritten = Array.isArray(recentTimeList) && recentTimeList.length > 0

    if (rListen.ok && rRecent.ok && recentActuallyWritten) {
      return { ok: true }
    }

    // 换出的 App key 若被平台提前作废（1000/104xxx 鉴权类），清缓存下次重换
    if (rListen.reqCode === 1000 || rListen.reqCode === 104400 || rRecent.reqCode === 1000) {
      keyCache.delete(entry.itemId)
    }
    console.log(
      `[QQ上报] 上报未完全成功（账号 ${entry.itemId}，歌 ${meta.songId}）：`
      + `Listening code=${rListen.reqCode} ok=${rListen.ok}，Recent ret=${rRecent.ret ?? '-'} 写入条数=${Array.isArray(recentTimeList) ? recentTimeList.length : 'N/A'}`,
    )
    return {
      ok: false,
      reason: !rListen.ok ? 'listening_failed' : 'recent_not_written',
      listeningCode: rListen.reqCode,
      recentRet: rRecent.ret,
    }
  } catch (e: any) {
    console.log(`[QQ上报] 上报异常（不影响取链）：${e?.message || e}`)
    return { ok: false, reason: 'exception' }
  }
}

/**
 * 导入首次 App 长期凭证（先通路线 B3）。
 * 导入时立刻调 LoginServer.Login 实测换票：假 token / 过期 token / 微信 token 域不符直接拒收，绝不入库。
 */
export async function importQqAppSession(raw: {
  openid?: string
  access_token?: string
  refresh_token?: string
  musicid?: string | number
  itemId?: string
}): Promise<{ success: boolean; error?: string; itemId?: string; musicid?: string; musickeyLength?: number }> {
  const openid = String(raw.openid || '').trim()
  const access_token = String(raw.access_token || '').trim()
  const refresh_token = String(raw.refresh_token || '').trim()
  const musicid = String(raw.musicid ?? '').trim().replace(/^o/, '')
  if (!openid || !access_token || !refresh_token || !/^\d+$/.test(musicid) || musicid.length > 15) {
    return { success: false, error: '请完整填写 openid、access_token、refresh_token，以及纯数字 QQ musicid（不能用微信超长 uin）' }
  }

  const sess: QqAppSessionPayload = { openid, access_token, refresh_token, musicid }
  const k = await doExchange('import-check', sess)
  if (!k) {
    return { success: false, error: 'App 凭证校验失败：LoginServer.Login 未换出 musickey（token 已过期或不属于 QQ App 域）' }
  }
  const saved = store.saveQqAppSession(sess, raw.itemId)
  if (!saved.success || !saved.itemId) return { success: false, error: saved.error || '写入账号存储失败' }

  // 导入成功 → 预置缓存、清除历史熔断与禁用状态（saveQqAppSession 已写未禁用的新 payload）
  keyCache.set(saved.itemId, k)
  loginFailCount.delete(saved.itemId)
  loginCircuitUntil.delete(saved.itemId)
  console.log(`[QQ上报] App 长期凭证导入成功：绑定到账号 ${saved.itemId}（musicid=${musicid}），取链 Cookie 未改动`)
  return { success: true, itemId: saved.itemId, musicid, musickeyLength: k.musickey.length }
}

export function clearQqAppSession(itemId?: string): { success: boolean } {
  const r = store.clearQqAppSession(itemId)
  if (itemId) keyCache.delete(itemId)
  else keyCache.clear()
  return r
}

/** 面板展示用的 QQ App 凭证与上报状态（脱敏，不发外部请求） */
export function getQqAppSessionStatus(): {
  imported: boolean
  accounts: Array<{ itemId: string; label: string; musicid: string; disabled: boolean; disabledReason: string | null; cachedKey: boolean; source: 'qr' | 'token' }>
} {
  const list = store.listQqAppSessions()
  return {
    imported: list.some(x => !x.session.disabled),
    accounts: list.map(x => ({
      itemId: x.itemId,
      label: x.label,
      musicid: x.session.musicid,
      disabled: x.session.disabled === true,
      disabledReason: x.session.disabledReason || null,
      cachedKey: (keyCache.get(x.itemId)?.expiresAt || 0) > Date.now(),
      source: x.session.oauthCookie ? 'qr' : 'token',
    })),
  }
}

// ---------------- QQ 扫码换 App 上报票（与取链扫码会话隔离，绝不写入取链 Cookie） ----------------

interface AppQrSession {
  id: string
  state: any
  createdAt: number
  expiresAt: number
  busy: boolean
  done: boolean
}
const appQrSessions = new Map<string, AppQrSession>()
const APP_QR_KEEP_MS = 15 * 60 * 1000

function sweepAppQrSessions(): void {
  const now = Date.now()
  for (const [id, s] of appQrSessions) {
    if (now - s.createdAt > APP_QR_KEEP_MS) appQrSessions.delete(id)
  }
}

export async function startQqAppQrLogin(): Promise<{
  ok: boolean
  sessionId?: string
  image?: string
  hint?: string
  pollIntervalMs?: number
  error?: string
}> {
  try {
    sweepAppQrSessions()
    const created = await createQQ()
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
    appQrSessions.set(id, {
      id,
      state: created.state,
      createdAt: Date.now(),
      expiresAt: Date.now() + QQ_QR_TTL_SEC * 1000,
      busy: false,
      done: false,
    })
    return {
      ok: true,
      sessionId: id,
      image: created.image,
      hint: `${created.hint}，确认「允许登录」后自动换取 App 上报票（不会改动网页取链 Cookie）`,
      pollIntervalMs: QQ_QR_POLL_INTERVAL_MS,
    }
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) }
  }
}

export async function pollQqAppQrLogin(sessionId: string): Promise<{ ok: boolean; status: string; message: string }> {
  const s = appQrSessions.get(sessionId)
  if (!s) return { ok: false, status: 'expired', message: '扫码会话不存在或已关闭，请重新生成二维码' }
  if (s.done) return { ok: true, status: 'success', message: 'QQ App 上报凭证已就绪' }
  if (Date.now() > s.expiresAt) return { ok: false, status: 'expired', message: '二维码已过期，请刷新' }
  if (s.busy) return { ok: true, status: 'waiting', message: '正在处理…' }

  s.busy = true
  try {
    const res = await checkQQ(s.state)
    if (res.status !== 'success') return { ok: res.status === 'scanned' || res.status === 'waiting', status: res.status, message: res.message || '' }

    s.done = true
    const jarMap: Record<string, string> = typeof s.state.jar?.toMap === 'function' ? s.state.jar.toMap() : {}
    // 合并 jar 中的 graph/ptlogin Cookie（p_skey / p_uin 等）与 QQLogin 返回的网页 Cookie
    const mergedMap: Record<string, string> = { ...jarMap, ...parseCookieMap(res.cookie || '') }
    const fullCookie = Object.entries(mergedMap).map(([k, v]) => `${k}=${v}`).join('; ')

    const ckMap = parseCookieMap(fullCookie)
    const musicid = String(ckMap.musicid || ckMap.pt2gguin || ckMap.uin || '').replace(/^o/, '')
    const openid = String(ckMap.psrf_qqopenid || ckMap.openid || '')
    if (!musicid || !openid || !ckMap.p_skey) {
      return { ok: false, status: 'failed', message: '扫码成功但未拿到完整 OAuth 凭证（缺 p_skey / musicid）' }
    }

    const tempSess: QqAppSessionPayload = {
      openid,
      access_token: String(ckMap.psrf_qqaccess_token || ''),
      refresh_token: String(ckMap.psrf_qqrefresh_token || ''),
      musicid,
      oauthCookie: fullCookie,
    }
    const k = await exchangeViaOAuthCookie('qr-import-check', tempSess)
    if (!k || k.musickey.length < 120) {
      return { ok: false, status: 'failed', message: '扫码成功但换 App 上报票（159 位 musickey）失败，请重试' }
    }

    // 优先匹配同 musicid 的已有账号，认领不到则挂到主账号；只写 appSessionEnc
    const list = store.listQqAppSessions()
    const sameAcc = store.getQqAppSession()
    const targetItemId = list.find(x => x.uid === musicid)?.itemId || sameAcc?.itemId || undefined
    const saved = store.saveQqAppSession(tempSess, targetItemId)
    if (!saved.success || !saved.itemId) return { ok: false, status: 'failed', message: saved.error || '写入 App 凭证失败' }

    keyCache.set(saved.itemId, k)
    loginFailCount.delete(saved.itemId)
    loginCircuitUntil.delete(saved.itemId)
    console.log(`[QQ上报] QQ 扫码换 App 凭证成功：绑定账号 ${saved.itemId}（musicid=${musicid}，keyLen=${k.musickey.length}），取链 Cookie 未改动`)
    return { ok: true, status: 'success', message: `扫码成功，已自动换取 App 上报票（musicid ${musicid}）` }
  } catch (e: any) {
    s.done = false
    return { ok: false, status: 'failed', message: e?.message || String(e) }
  } finally {
    s.busy = false
  }
}

export function closeQqAppQrLogin(sessionId: string): { success: boolean } {
  appQrSessions.delete(String(sessionId || ''))
  return { success: true }
}
