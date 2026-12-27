/**
 * QQ 音乐 Cookie 类别判定（纯函数，无外部依赖，供取链/账号校验/上报共用）
 *
 * 两个互相独立的维度，千万别混为一谈：
 *   维度一「模块是否免 m1 签名」：UrlGetVkey、搜索、最近播放读写、ListeningMusicReport
 *     走 musicu.fcg 纯 JSON 都不验 m1；而用户信息类（GetUserInfo 等）要 m1，
 *     网页 Cookie 与纯 JSON App Cookie 都报 500003。
 *   维度二「Cookie 是网页级还是 App 级」：这是 key 本身的权限域与长度。
 *
 * ⚠️ 2026-12-27 实测更正：网页 qm_keyst / musickey 前缀同样以 `Q_H_L_` 开头！
 *   - 网页级：musickey / qm_keyst 长度约 95（< 120 位），取链 UrlGetVkey 正常，
 *     调 App 资产类接口（如 PlayRecentlyRead）回 `code:1000`（无权限）。通常没有 authst。
 *   - App 级：musickey 长度约 159（> 120 位），且 App 请求 Cookie 里 authst == musickey（长票）。
 *     可读最近播放、发 ListeningMusicReport 与 ReportPlayRecentlyInfo。
 *   因此区分两类 key 靠「长度（>120 为长票）+ authst 是否同为长票」，不能只看 Q_H_L_ 前缀。
 */

function parseKv(cookie: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of String(cookie || '').split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k) out[k] = v
  }
  return out
}

export type QqCookieKind = 'web' | 'app' | 'unknown'

export interface QqCookieClassify {
  kind: QqCookieKind
  /** 主 key 的前缀（最多 8 位）与长度，便于诊断 */
  keyPrefix: string
  keyLength: number
  label: string
}

const LONG_KEY_MIN_LEN = 120

export function classifyQqCookie(cookie: string): QqCookieClassify {
  const map = parseKv(cookie)
  const musicKey = String(map['musickey'] || '').trim()
  const qmKeyst = String(map['qm_keyst'] || '').trim()
  const authst = String(map['authst'] || '').trim()

  // App 长票优先：任一登录 key 长度 > 120，或 authst 是长票（authst 与 App musickey 一致）
  const candidates = [musicKey, qmKeyst, authst].filter(Boolean)
  const appKey = candidates.find(k => k.length > LONG_KEY_MIN_LEN)
  if (appKey) {
    return {
      kind: 'app',
      keyPrefix: appKey.slice(0, 8),
      keyLength: appKey.length,
      label: 'App 行为 Cookie（长票，约 159 位）',
    }
  }

  const webKey = qmKeyst || musicKey
  if (webKey && webKey.length > 0) {
    return {
      kind: 'web',
      keyPrefix: webKey.slice(0, 8),
      keyLength: webKey.length,
      label: '网页取链 Cookie（qm_keyst/musickey，约 95 位）',
    }
  }

  return { kind: 'unknown', keyPrefix: '', keyLength: 0, label: '未识别类型 Cookie（缺少有效 musickey/qm_keyst）' }
}
