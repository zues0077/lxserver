/**
 * 咪咕畅听点亮上报（POST https://app.c.nf.migu.cn//user/record/api/listen-freely/report/v1.0）。
 *
 * 实证（2026-12-24 平板 sp1099x 咪咕 8.11.2 抓包 + Unicorn 真机 native 18/18 命中 +
 *       服务端直连上游实测返回 code=000000、lightStatus 从 unlight 点亮为 light）：
 *
 * 1. URL 的 encodedPath 原样保留双斜杠：//user/record/api/listen-freely/report/v1.0
 *    （改成单斜杠签名 0/18 全不中）。
 * 2. sign 输入 = signUrl + ce + timestamp（无分隔符）的字节 + 原始请求体 JSON 字节。
 *    请求体字段顺序固定：{"listenDuration":"<秒>","sceneId":"<场景id>"}。
 * 3. aversionid 就是请求头 ce 原样密文（真实实现类 SDKManager$4 直接返回 header("ce")）。
 *    ce 生成算法：明文 `uid=<userId>&deviceId=<设备id>` 的每个字节加上密钥
 *    `ccTWaprX2aWmTIgA`（周期 16）对应字节 & 0xff，输出大写 hex。
 *    上游实测不校验 token，按 ce 里的 uid 归集点亮进度。
 * 4. sign = mg_sign(data, key) 的 32 位大写 hex，key 是 APK v2 签名证书 DER 的小写 hex
 *    （native mg_sign_end 只取 key 前 32 字节 `308202333082019ca00302010202044d`）。
 */
import { request, withTimeout, parseCookie } from './http'
import { pickUserIdFromBody } from './resolvers/migu'
import { MIGU_LISTEN_MODEL_IDS } from '../discover/miguListenFreely'
import { mgSignV005 } from './miguSignV005'

export const MIGU_REPORT_PATH = '//user/record/api/listen-freely/report/v1.0'
export const MIGU_REPORT_URL = 'https://app.c.nf.migu.cn' + MIGU_REPORT_PATH
export const MIGU_CE_KEY = 'ccTWaprX2aWmTIgA'
const REPORT_TIMEOUT = 10000
const UA = 'Mozilla/5.0 (Linux; U; Android 9; zh-cn; sp1099x Build/PPR1.180610.011) AppleWebKit/533.1 (KHTML, like Gecko) Version/5.0 Mobile Safari/533.1'

/** 生成咪咕 ce 请求头：逐字节加固定 key 后输出大写 hex */
export function buildMiguCe(plain: string): string {
  const b = Buffer.from(plain, 'utf8')
  const kb = Buffer.from(MIGU_CE_KEY, 'utf8')
  const out = Buffer.alloc(b.length)
  for (let i = 0; i < b.length; i++) out[i] = (b[i] + kb[i % kb.length]) & 0xff
  return out.toString('hex').toUpperCase()
}

/** 从 Cookie 解析出的字段里提取设备 id（没有时给默认固定值，上游不校验设备真伪） */
export function pickMiguDeviceId(cookie: string): string {
  const map = parseCookie(cookie)
  return map['migu-device-uuid'] || map.cookieId || map['mgAppH5CookieId'] || '17c201edcad082b3'
}

/** 进程内缓存 uid（按 cookie 串键），避免每次上报都查一次 queryUserInfo */
const uidCache = new Map<string, string>()

export function clearMiguReportUidCache(): void {
  uidCache.clear()
}

/**
 * 解析账号当前登录态的真实咪咕 userId（固定登录态口径，与网易云一致）。
 *
 * 优先用 pacmtoken 调 queryUserInfo 问平台「这份登录态是谁」，避免账号换号后
 * 仍按旧条目 uid 上报到别人账号；仅当登录态查询失败时才退回 Cookie 明文或账号条目 uid。
 * 真机 18 条 listen-freely/report 的 ce 里的 uid 与本接口返回的 userId 完全一致。
 */
export async function resolveMiguReportUid(cookie: string, accountUid?: string): Promise<string> {
  const cached = uidCache.get(cookie)
  if (cached) return cached
  const pacm = parseCookie(cookie).pacmtoken || ''
  if (pacm) {
    try {
      const res = await withTimeout(request('https://app.c.nf.migu.cn/pc/user/h5/queryUserInfo/v1.0', {
        method: 'get',
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
          Cookie: `pacmtoken=${pacm}`,
        },
        timeout: 8000,
      }), 8000, '咪咕用户信息')
      const liveUid = pickUserIdFromBody(res?.body)
      if (liveUid) {
        uidCache.set(cookie, liveUid)
        return liveUid
      }
    } catch {
      // 查询失败时退回 Cookie / 账号条目里的 uid，不阻断上报
    }
  }
  const map = parseCookie(cookie)
  const direct = map.mg_auth_uid || map.userid || map.userId || map.uid || ''
  const fallback = (accountUid && /^\d{6,32}$/.test(accountUid) ? accountUid : '') || (/^\d{6,32}$/.test(direct) ? direct : '')
  if (fallback) uidCache.set(cookie, fallback)
  return fallback
}

export interface MiguListenReportResult {
  ok: boolean
  status: number
  code?: string
  info?: string
  lightStatus?: string
  originalLightStatus?: string
  ce?: string
}

/**
 * 向咪咕上报一次畅听时长。
 * @param cookie 咪咕账号 Cookie（用于取设备 id / pacmtoken 查 uid）
 * @param listenSeconds 本次上报的畅听秒数（字符串化进 body）
 * @param sceneId 畅听场景 modelId（须在 MIGU_LISTEN_MODEL_IDS 白名单内，默认 701000）
 */
export async function reportMiguListenFreely(
  cookie: string,
  listenSeconds: number,
  sceneId = '701000',
  accountUid?: string,
): Promise<MiguListenReportResult> {
  const scene = String(sceneId || '701000').trim()
  if (!MIGU_LISTEN_MODEL_IDS.has(scene)) throw new Error(`咪咕畅听 sceneId 不合法: ${scene}`)
  const sec = Math.max(1, Math.min(600, Math.floor(Number(listenSeconds) || 0)))
  // 固定登录态：优先实时问平台当前 Cookie 属于谁，避免账号换号后按旧 uid 上报
  const uid = await resolveMiguReportUid(cookie, accountUid)
  if (!uid) return { ok: false, status: 0, info: '未解析到咪咕 uid' }

  const ce = buildMiguCe(`uid=${uid}&deviceId=${pickMiguDeviceId(cookie)}`)
  const timestamp = String(Date.now())
  // 注意：字段顺序固定 listenDuration 在前，sign 按原始字符串字节计算
  const body = JSON.stringify({ listenDuration: String(sec), sceneId: scene })
  const sign = mgSignV005(MIGU_REPORT_PATH, ce, timestamp, body)

  const res = await withTimeout(request(MIGU_REPORT_URL, {
    method: 'post',
    body,
    timeout: REPORT_TIMEOUT,
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/json;charset=utf-8',
      'mgm-user-agent': 'sp1099x',
      channel: '0147151',
      language: 'Chinese',
      ua: 'Android_migu',
      mode: 'android',
      appId: 'music',
      brand: 'sp1099x',
      recommendstatus: '1',
      version: '8.11.2',
      platform: 'sp1099x',
      os: 'Android',
      osVersion: 'Android 9',
      pkgName: 'cmccwm.mobilemusic',
      verify: 'verify',
      buildId: '20261218165304',
      reportVersion: '20261218165304',
      randomsessionkey: '000000',
      logId: timestamp,
      ce,
      signversion: 'V005',
      timestamp,
      sign,
    },
  }), REPORT_TIMEOUT, '咪咕畅听上报')

  const b: any = res?.body || {}
  return {
    ok: res?.statusCode === 200 && String(b.code ?? '') === '000000',
    status: res?.statusCode ?? 0,
    code: b.code !== undefined ? String(b.code) : undefined,
    info: b.info !== undefined ? String(b.info) : undefined,
    lightStatus: b.data?.lightStatus !== undefined ? String(b.data.lightStatus) : undefined,
    originalLightStatus: b.data?.originalLightStatus !== undefined ? String(b.data.originalLightStatus) : undefined,
    ce,
  }
}
