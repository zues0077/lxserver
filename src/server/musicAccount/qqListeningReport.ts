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
import * as store from './store'
import type { QqAppSessionPayload } from './store'

const APP_COMM = { ct: 11, cv: 21000708, platform: 'yqq.json' }
const OAUTH_APP_COMM = { g_tk: 5381, platform: 'qqmusic', ct: 19, cv: 21000708, format: 'json' }
// 统一缓存 48h（KEY_CACHE_TTL_MS 兼容保留给外部引用，内部缓存上限均用 QR_KEY_CACHE_TTL_MS）
const KEY_CACHE_TTL_MS = 48 * 60 * 60 * 1000
/** App musickey 寿命为 3 天（keyExpiresIn=259200）：缓存 48 小时，留足 24 小时安全余量，减少换票频次 */
const QR_KEY_CACHE_TTL_MS = 48 * 60 * 60 * 1000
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
 * 用持久化 OAuth Cookie（含 p_skey）向 graph.qq.com 静默 mint 一次性 code。
 * 返回 code 与合并了 Set-Cookie 轮换后的最新 oauthCookie。
 */
async function mintOAuthCode(oauthCookie: string): Promise<{ code: string; cookie: string }> {
  const ckMap = parseCookieMap(oauthCookie)
  const pSkey = ckMap.p_skey || ''
  if (!pSkey) return { code: '', cookie: oauthCookie }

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
  return { code, cookie: mergeCookieString(oauthCookie, ar.headers?.['set-cookie']) }
}

/**
 * 扫码免平板主通道：p_skey mint code → QQLogin（comm.ct:19）换 159 位 App musickey。
 * 实测 p_skey 可反复 mint code 无需用户确认；ct:19 换出的票可多把并存、互不顶号。
 */
async function exchangeViaOAuthCookie(itemId: string, sess: QqAppSessionPayload): Promise<CachedKey | null> {
  const { code, cookie: mergedCookie } = await mintOAuthCode(String(sess.oauthCookie || ''))
  if (!code) {
    console.log(`[QQ上报] p_skey 换 OAuth code 失败（账号 ${itemId}，可能 p_skey 已过期需重扫）`)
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
  return { musickey: mk, musicuin, expiresAt: Date.now() + QR_KEY_CACHE_TTL_MS }
}

// 注意：绝不能用 p_skey 调 QQLogin(ct:24, platform:yqq) 去「续网页取链票」！
// 2026-12-27 实测：ct:24 与扫码建立的网页 OAuth 会话互斥，调用后会把原扫码会话顶下线，
// 导致同一份 oauthCookie 里的 p_skey 立即失效（mint code 报 error=100070，网页票也失效）。
// 扫码原生下发的网页 qm_keyst 本身寿命很长（实测 6 天+ 仍在线，且取链时 http.ts 会自动写回 Set-Cookie 轮换），
// 因此：网页票 = 扫码原生 Cookie；p_skey 只用于 QQLogin(ct:19) 换 159 位 App 上报票，两者互不干扰。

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
  // App musickey 实际寿命 keyExpiresIn=259200s（3 天），refresh_token 实测可复用换票，缓存 48h 最稳
  const cap = Date.now() + QR_KEY_CACHE_TTL_MS
  const expiresAt = expiredAtMs > Date.now() + 15 * 60_000 ? Math.min(expiredAtMs - 10 * 60_000, cap) : cap
  return { musickey: mk, musicuin, expiresAt }
}

async function doExchange(itemId: string, sess: QqAppSessionPayload): Promise<CachedKey | null> {
  // 主通道：access_token + refresh_token（loginType:2）实测可反复换出 159 位票、不依赖短命的 p_skey；
  // p_skey（约 1~2 天有效）退居兜底，失效不再拖累上报。
  const kToken = await exchangeViaAppToken(itemId, sess)
  if (kToken) return kToken
  if (sess.oauthCookie) return exchangeViaOAuthCookie(itemId, sess)
  return null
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

// ---------------- 统一 QQ 扫码绑定 + p_skey 定时保活（取链网页票与 App 上报票同源） ----------------

/** 取链网页票与 App 上报票的统一刷新间隔（默认 24 小时，远小于票寿命且避免高频打扰上游） */
const QQ_CRED_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000
const QQ_CRED_REFRESH_CHECK_MS = 30 * 60 * 1000
let qqCredRefreshTimer: ReturnType<typeof setTimeout> | null = null
const qqCredRefreshLastRun = new Map<string, number>()

/**
 * 普通「QQ 扫码」成功落库后调用：把本次扫码拿到的完整 OAuth Cookie（p_skey）同时绑定为
 * 该账号的 App 上报凭证（appSession.oauthCookie），并预换取 159 位 App musickey 写入缓存。
 * 幂等：同号重扫只更新对应条目的 appSession，不动刚落库的网页 Cookie。
 */
export async function bindQqOAuthToAppSession(input: {
  qrState: any
  webCookie: string
  itemId?: string
  forceRefreshNow?: boolean
}): Promise<{ ok: boolean; musickeyLength?: number }> {
  const jarMap: Record<string, string> = typeof input.qrState?.jar?.toMap === 'function' ? input.qrState.jar.toMap() : {}
  const mergedMap: Record<string, string> = { ...jarMap, ...parseCookieMap(input.webCookie || '') }
  const oauthCookie = Object.entries(mergedMap).filter(([, v]) => String(v || '').trim() !== '').map(([k, v]) => `${k}=${v}`).join('; ')
  const ckMap = parseCookieMap(oauthCookie)
  const musicid = String(ckMap.musicid || ckMap.pt2gguin || ckMap.uin || '').replace(/^o/, '')
  const openid = String(ckMap.psrf_qqopenid || ckMap.openid || input.qrState?.openid || '')
  if (!musicid || !ckMap.p_skey) {
    console.log('[QQ上报] 扫码完成但未找到 p_skey / musicid，仅保留取链 Cookie')
    return { ok: false }
  }
  const prevSess = store.getQqAppSession(input.itemId)?.session

  const sess: QqAppSessionPayload = {
    // QQConnectLogin 部分版本不回 openid 字段：允许沿用旧值或先以 musicid 占位（绑定流程后续换票不依赖它）
    openid: openid || prevSess?.openid || `qq_${musicid}`,
    access_token: String(ckMap.psrf_qqaccess_token || ckMap.access_token || prevSess?.access_token || 'qr_bound'),
    refresh_token: String(ckMap.psrf_qqrefresh_token || ckMap.refresh_token || prevSess?.refresh_token || 'qr_bound'),
    musicid,
    oauthCookie,
    // 节流起点设在扫码绑定时刻，避免几分钟后保活定时器又重复换一把 App 票
    lastRefreshAt: Date.now(),
  }
  const saved = store.saveQqAppSession(sess, input.itemId)
  if (!saved.success || !saved.itemId) {
    console.log(`[QQ上报] 绑定扫码 OAuth 凭证到 appSession 失败：${saved.error || ''}`)
    return { ok: false }
  }

  const k = await exchangeViaOAuthCookie(saved.itemId, sess)
  if (k && k.musickey.length >= 120) {
    keyCache.set(saved.itemId, k)
    loginFailCount.delete(saved.itemId)
    loginCircuitUntil.delete(saved.itemId)
    console.log(`[QQ上报] 统一扫码已同时备好 App 上报票（账号 ${saved.itemId}，musicid=${musicid}，keyLen=${k.musickey.length}）`)
    return { ok: true, musickeyLength: k.musickey.length }
  }
  console.log(`[QQ上报] OAuth 凭证已保存，本次预换 App musickey 暂未成功，将在上报时自动重试（账号 ${saved.itemId}）`)
  return { ok: false }
}

/** 手动或定时触发：用 p_skey 刷新 App 上报 159 位 musickey 并预热缓存（force=true 忽略 24h 节流，绝不动网页 Cookie） */
export async function runQqCredentialRefresh(opts: { force?: boolean; itemId?: string } = {}): Promise<{
  checked: number
  refreshed: number
  failed: number
}> {
  const list = store.listQqAppSessions().filter(x => !!x.session.oauthCookie && !x.session.disabled)
  let refreshed = 0
  let failed = 0
  let checked = 0
  for (const item of list) {
    if (opts.itemId && item.itemId !== opts.itemId) continue
    const lastAt = Math.max(Number(item.session.lastRefreshAt || 0), qqCredRefreshLastRun.get(item.itemId) || 0)
    if (!opts.force && lastAt && Date.now() - lastAt < QQ_CRED_REFRESH_INTERVAL_MS) continue

    checked += 1
    try {
      const appKey = await exchangeViaOAuthCookie(item.itemId, item.session)
      if (appKey && appKey.musickey.length >= 120) {
        keyCache.set(item.itemId, appKey)
        loginFailCount.set(item.itemId, 0)
        loginCircuitUntil.delete(item.itemId)
        qqCredRefreshLastRun.set(item.itemId, Date.now())
        const latestSess = store.getQqAppSession(item.itemId)?.session
        if (latestSess) store.saveQqAppSession({ ...latestSess, lastRefreshAt: Date.now() }, item.itemId)
        refreshed += 1
        console.log(`[QQ上报] 账号 ${item.itemId}（musicid=${item.session.musicid}）App 上报票已由 p_skey 自动续期成功（网页取链 Cookie 未改动）`)
      } else {
        failed += 1
        console.log(`[QQ上报] 账号 ${item.itemId} 自动续期 App 上报票失败（p_skey 可能已过期，请重新点 QQ 扫码）`)
      }
    } catch (e: any) {
      failed += 1
      console.log(`[QQ上报] 自动续期异常（账号 ${item.itemId}）：${e?.message || e}`)
    }
  }
  return { checked, refreshed, failed }
}

/** 服务启动时调用：每 30 分钟检查一次哪些账号距上次刷新满 24 小时，启动 3 分钟后先跑一次 */
export function startQqCredentialKeepalive(): void {
  if (qqCredRefreshTimer) return
  const tick = () => {
    qqCredRefreshTimer = setTimeout(tick, QQ_CRED_REFRESH_CHECK_MS)
    if (typeof qqCredRefreshTimer.unref === 'function') qqCredRefreshTimer.unref()
    void runQqCredentialRefresh().catch(e => console.log(`[QQ上报] 定时保活心跳出错（忽略）：${e?.message || e}`))
  }
  qqCredRefreshTimer = setTimeout(tick, 3 * 60_000)
  if (typeof qqCredRefreshTimer.unref === 'function') qqCredRefreshTimer.unref()
  console.log(`[QQ上报] 已排程 QQ App 上报票自动续期：有 oauthCookie 的账号每 24 小时由 p_skey 换 App 上报票（每 30 分钟检查一次到期，不改动网页取链 Cookie）`)
}
