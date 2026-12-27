/**
 * zues-ting 有声书网关 adapter（2026-12-15）。
 *
 * 连接自建的插件化有声书网关（zues-ting，部署在自建服务器上）：
 *   - 搜索 GET /search?source=lrts&q=&page=
 *   - 章节 GET /chapters?book_id=<source:bookId>
 *   - 取链 GET /audio?chapter_id=<复合章节ID>（返回腾讯CDN直链）
 * 网关用 Basic Auth；地址/账号从环境变量读，绝不信任客户端传来的地址（防 SSRF/凭证泄露）。
 */
import http from 'node:http'
import https from 'node:https'
import { getPlainConfig } from '../gatewayConfigStore'
import { validateSearchBody, validateChaptersBody, validateAudioBody } from './gatewayContract'
import * as abThrottle from './throttle'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36'
/** G6-1：默认校验证书；仅显式设 0/false 才放松（自建自签环境逃生舱） */
const TLS_VERIFY = !/^(0|false|no)$/i.test(String(process.env.AUDIOBOOK_GATEWAY_TLS_VERIFY ?? 'true'))
/** G6-1：网关响应体 10MB 上限，防异常大包打爆内存 */
const GATEWAY_MAX_BODY = 10 * 1024 * 1024

/**
 * 网关配置：后台「平台账号」页保存的值优先，未配置时回退容器环境变量（兼容既有部署）。
 * 前端/请求不可覆盖，防 SSRF/凭证泄露。
 */
export function gatewayConfig() {
  const cfg = getPlainConfig()
  return { baseUrl: cfg.baseUrl, user: cfg.user, pass: cfg.pass, enabled: !!cfg.baseUrl }
}

interface GwResult { status: number; body: any }

function gwRequest(pathAndQuery: string, timeoutMs = 12000): Promise<GwResult> {
  const cfg = gatewayConfig()
  if (!cfg.baseUrl) return Promise.reject(new Error('未配置 AUDIOBOOK_GATEWAY_URL'))
  return new Promise((resolve, reject) => {
    try {
      const url = new URL(pathAndQuery, cfg.baseUrl + '/')
      const mod = url.protocol === 'https:' ? https : http
      const headers: Record<string, string> = { 'User-Agent': UA, Accept: 'application/json' }
      if (cfg.user || cfg.pass) {
        headers.Authorization = 'Basic ' + Buffer.from(`${cfg.user}:${cfg.pass}`).toString('base64')
      }
      const req = mod.request(url, {
        method: 'GET', headers, rejectUnauthorized: TLS_VERIFY, timeout: timeoutMs,
      }, (res) => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (c: Buffer) => {
          total += c.length
          if (total > GATEWAY_MAX_BODY) {
            req.destroy(new Error('网关响应超过 10MB 上限'))
            return
          }
          chunks.push(Buffer.from(c))
        })
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8')
          let body: any = null
          try { body = JSON.parse(raw) } catch { body = null }
          resolve({ status: res.statusCode || 0, body })
        })
      })
      req.on('timeout', () => req.destroy(new Error('网关请求超时')))
      req.on('error', reject)
      req.end()
    } catch (e) { reject(e) }
  })
}

export interface GatewaySource { id: string; name: string }

/** 后台「测试连接」用：健康检查 + 数一下来源数。复用 gwRequest，天然走后台优先配置。 */
export async function testGatewayConnection(): Promise<{ ok: boolean; message: string; sources: number }> {
  const cfg = gatewayConfig()
  if (!cfg.baseUrl) return { ok: false, message: '未配置网关地址', sources: 0 }
  try {
    const h = await gwRequest('/healthz', 8000)
    if (h.status !== 200) return { ok: false, message: `健康检查失败：HTTP ${h.status}`, sources: 0 }
    let sources = 0
    try {
      const s = await gwRequest('/sources', 8000)
      if (s.status === 200 && Array.isArray(s.body?.sources)) sources = s.body.sources.length
    } catch { /* 来源数拿不到不影响连通结论 */ }
    return { ok: true, message: '连接正常', sources }
  } catch (e: any) {
    return { ok: false, message: e?.message || String(e), sources: 0 }
  }
}

// 网关插件列表（/sources）：5 分钟缓存，供 lxserver 发现 tomato/qtfm 等子源
let gwSourcesCache: { at: number; list: GatewaySource[] } | null = null
/** 后台改了网关地址/账号后调用，避免沿用旧地址的来源缓存 */
export function invalidateGatewayCache(): void { gwSourcesCache = null }
export async function gatewaySources(): Promise<GatewaySource[]> {
  if (gwSourcesCache && Date.now() - gwSourcesCache.at < 5 * 60 * 1000) return gwSourcesCache.list
  // C13 尾巴：网关抖动时 45s 短负缓存，避免整页并发重试白打上游
  const neg = abThrottle.checkNegative('gw-sources', 'gateway')
  if (neg.blocked) throw new Error(`网关音源列表暂不可用（${Math.ceil(neg.retryAfterMs / 1000)}s 后重试）`)
  try {
    const r = await gwRequest('/sources', 8000)
    if (r.status !== 200 || !r.body) throw new Error('网关音源列表失败: HTTP ' + r.status + ' ' + (r.body?.error || ''))
    const list: GatewaySource[] = (r.body.sources || [])
      .filter((s: any) => s && s.id)
      .map((s: any) => ({ id: String(s.id), name: String(s.name || s.id) }))
    gwSourcesCache = { at: Date.now(), list }
    abThrottle.clearFailure('gw-sources', 'gateway')
    return list
  } catch (e) {
    abThrottle.recordFailure('gw-sources', 'gateway', '', String((e as any)?.message || e))
    throw e
  }
}

export async function gatewaySearch(source: string, keyword: string, page = 1) {
  const q = `/search?source=${encodeURIComponent(source)}&q=${encodeURIComponent(keyword)}&page=${Math.max(1, Number(page) || 1)}`
  const r = await gwRequest(q, 20000)
  if (r.status !== 200 || !r.body) throw new Error('网关搜索失败: HTTP ' + r.status + ' ' + (r.body?.error || ''))
  const { issues } = validateSearchBody(r.body)
  for (const issue of issues) console.warn(`[网关契约] ${issue.code}: ${issue.detail}`)
  return r.body
}

export async function gatewayChapters(bookId: string, timeoutMs = 120000) {
  const q = `/chapters?book_id=${encodeURIComponent(bookId)}`
  // 网关要逐页向上游拉目录（实测 320 集约 30 页、每页间隔 220ms），12s 默认超时会超时
  const r = await gwRequest(q, timeoutMs)
  if (r.status !== 200 || !r.body) throw new Error('网关章节失败: HTTP ' + r.status + ' ' + (r.body?.error || ''))
  const { issues } = validateChaptersBody(r.body)
  for (const issue of issues) console.warn(`[网关契约] ${issue.code}: ${issue.detail}`)
  return r.body
}

/** 取链：返回网关给的直链（现取现用，不缓存） */
export async function gatewayAudio(chapterId: string): Promise<{ url: string; headers?: any }> {
  const q = `/audio?chapter_id=${encodeURIComponent(chapterId)}`
  const r = await gwRequest(q, 20000)
  if (r.status !== 200 || !r.body) throw new Error('网关取链失败: HTTP ' + r.status + ' ' + (r.body?.error || ''))
  const { url, headers, issues } = validateAudioBody(r.body)
  for (const issue of issues) console.warn(`[网关契约] ${issue.code}: ${issue.detail}`)
  // 网关本地流（/audio/stream?...，如番茄解密缓存）或上游 UA 代理（/audio/proxy?...，如荔枝 CDN 只认 okhttp UA）：
  // 浏览器访问不到网关 / 不能带自定义 UA，统一包装成 lxserver 同源代理地址
  return { url: normalizeAudioUrl(String(r.body.proxyUrl || url)), headers }
}

/**
 * 把网关返回的 url 归一成浏览器可访问地址：
 * - http(s):// 直链：原样返回
 * - /audio/stream?...（网关本地解密缓存流）：包装成 lxserver 代理端点，保留签名参数
 * - /audio/proxy?...（网关带插件 headers 回源的上游代理）：包装成 lxserver 代理端点
 * 其它未知协议/路径显式拒绝，防开放代理/SSRF。
 */
export function normalizeAudioUrl(rawUrl: string): string {
  const url = String(rawUrl || '')
  if (!url) return url
  if (/^https?:\/\//i.test(url) || url.startsWith('/api/music/')) return url
  if (url.startsWith('/audio/stream')) return `/api/music/audiobook/gateway/local-audio?u=${encodeURIComponent(url)}`
  if (url.startsWith('/audio/proxy')) return `/api/music/audiobook/gateway/proxy-audio?u=${encodeURIComponent(url)}`
  throw new Error('网关返回了不允许的音频地址')
}

// 封面域名白名单（与网关 src/cover.js 一致）：番茄 HEIC 封面 Chrome 不解码、部分图床有防盗链，
// 统一改写成 lxserver 同源代理 /api/music/audiobook/gateway/cover?u=<原URL>，由它转网关 /cover 转码/缓存。
// 域名清单单独导出，供 tingreader 封面路由复用（同一批已登记封面域，见 tingreader.ts checkTingCoverPath）。
export const GATEWAY_COVER_DOMAINS = ['fqnovelpic.com', 'qtfm.cn', 'lrts.me', 'gzlzfm.com', 'bookan.com.cn']
export const GATEWAY_COVER_HOSTS = new RegExp(
  `(^|\\.)(${GATEWAY_COVER_DOMAINS.map(d => d.replace(/\./g, '\\.')).join('|')})$`,
  'i',
)

export function normalizeCoverUrl(rawUrl: string): string {
  const url = String(rawUrl || '')
  if (!/^https?:\/\//i.test(url)) return url
  try {
    if (GATEWAY_COVER_HOSTS.test(new URL(url).hostname)) {
      return `/api/music/audiobook/gateway/cover?u=${encodeURIComponent(url)}`
    }
  } catch {}
  return url
}

/** 代理网关 /cover（HEIC→JPEG + 缓存）：只允许白名单域名，透传状态与 Content-Type */
export function proxyGatewayCover(req: any, res: any, rawUrl: string, timeoutMs = 30000) {
  const cfg = gatewayConfig()
  if (!cfg.baseUrl) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '未配置 AUDIOBOOK_GATEWAY_URL' })); return }
  let target: URL
  let orig: URL
  try {
    orig = new URL(rawUrl)
    if (orig.protocol !== 'http:' && orig.protocol !== 'https:') throw new Error('bad protocol')
    if (!GATEWAY_COVER_HOSTS.test(orig.hostname)) throw new Error('host not allowed')
    target = new URL('/cover?u=' + encodeURIComponent(rawUrl), cfg.baseUrl + '/')
    if (target.origin !== new URL(cfg.baseUrl).origin) throw new Error('origin mismatch')
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: '非法的封面地址' }))
    return
  }
  const headers: Record<string, string> = { 'User-Agent': UA, Accept: 'image/*,*/*;q=0.8' }
  if (cfg.user || cfg.pass) headers.Authorization = 'Basic ' + Buffer.from(`${cfg.user}:${cfg.pass}`).toString('base64')
  const mod = target.protocol === 'https:' ? https : http
  const up = mod.request(target, { method: 'GET', headers, rejectUnauthorized: false, timeout: timeoutMs }, (upRes: any) => {
    const outHeaders: Record<string, any> = {}
    for (const k of ['content-type', 'content-length', 'cache-control', 'etag']) {
      if (upRes.headers[k]) outHeaders[k] = upRes.headers[k]
    }
    if (!outHeaders['cache-control'] && upRes.statusCode === 200) outHeaders['cache-control'] = 'public, max-age=86400'
    res.writeHead(upRes.statusCode || 502, outHeaders)
    upRes.pipe(res)
  })
  up.on('timeout', () => up.destroy(new Error('网关封面超时')))
  up.on('error', (e: any) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: `网关封面失败: ${e?.message || e}` }))
    } else { try { res.end() } catch {} }
  })
  req.on('close', () => { try { up.destroy() } catch {} })
  up.end()
}

/** 代理网关本地流（/audio/stream?...）：透传 Range，返回 206/200；只允许代理网关的 /audio/stream 路径（防开放代理） */
export function proxyGatewayLocalAudio(req: any, res: any, upstreamPath: string, timeoutMs = 180000) {
  return proxyGatewayAudioStream(req, res, upstreamPath, /^\/audio\/stream(\?|$)/, '/audio/stream', timeoutMs)
}

/** 代理网关上游音频代理（/audio/proxy?...，如荔枝 FM 的 CDN 只认特定 UA，由网关带 headers 回源）：透传 Range，返回 206/200 */
export function proxyGatewayProxyAudio(req: any, res: any, upstreamPath: string, timeoutMs = 180000) {
  return proxyGatewayAudioStream(req, res, upstreamPath, /^\/audio\/proxy(\?|$)/, '/audio/proxy', timeoutMs)
}

function proxyGatewayAudioStream(req: any, res: any, upstreamPath: string, allowRe: RegExp, allowLabel: string, timeoutMs: number) {
  const cfg = gatewayConfig()
  if (!cfg.baseUrl) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '未配置 AUDIOBOOK_GATEWAY_URL' })); return }
  if (!upstreamPath || !allowRe.test(upstreamPath)) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: `只允许代理网关 ${allowLabel}` }))
    return
  }
  let target: URL
  try {
    target = new URL(upstreamPath, cfg.baseUrl + '/')
    if (target.origin !== new URL(cfg.baseUrl).origin) throw new Error('origin mismatch')
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: '非法目标' }))
    return
  }
  const headers: Record<string, string> = { 'User-Agent': UA, Accept: '*/*' }
  if (cfg.user || cfg.pass) headers.Authorization = 'Basic ' + Buffer.from(`${cfg.user}:${cfg.pass}`).toString('base64')
  if (req.headers?.range) headers.Range = String(req.headers.range)
  const mod = target.protocol === 'https:' ? https : http
  const up = mod.request(target, { method: 'GET', headers, rejectUnauthorized: false, timeout: timeoutMs }, (upRes: any) => {
    const outHeaders: Record<string, any> = {}
    for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'etag']) {
      if (upRes.headers[k]) outHeaders[k] = upRes.headers[k]
    }
    res.writeHead(upRes.statusCode || 502, outHeaders)
    upRes.pipe(res)
  })
  up.on('timeout', () => up.destroy(new Error('网关音频流超时')))
  up.on('error', (e: any) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: `网关音频流失败: ${e?.message || e}` }))
    } else { try { res.end() } catch {} }
  })
  req.on('close', () => { try { up.destroy() } catch {} })
  up.end()
}
