/**
 * zues-ting 有声书网关 adapter（2026-12-15）。
 *
 * 连接自建的插件化有声书网关（zues-ting，部署在 246:17960）：
 *   - 搜索 GET /search?source=lrts&q=&page=
 *   - 章节 GET /chapters?book_id=<source:bookId>
 *   - 取链 GET /audio?chapter_id=<复合章节ID>（返回腾讯CDN直链）
 * 网关用 Basic Auth；地址/账号从环境变量读，绝不信任客户端传来的地址（防 SSRF/凭证泄露）。
 */
import http from 'node:http'
import https from 'node:https'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36'

/** 网关配置：服务端环境变量，前端/请求不可覆盖 */
export function gatewayConfig() {
  const baseUrl = (process.env.AUDIOBOOK_GATEWAY_URL || '').replace(/\/$/, '')
  const user = process.env.AUDIOBOOK_GATEWAY_USER || ''
  const pass = process.env.AUDIOBOOK_GATEWAY_PASS || ''
  return { baseUrl, user, pass, enabled: !!baseUrl }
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
        method: 'GET', headers, rejectUnauthorized: false, timeout: timeoutMs,
      }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(Buffer.from(c)))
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

export async function gatewaySearch(source: string, keyword: string, page = 1) {
  const q = `/search?source=${encodeURIComponent(source)}&q=${encodeURIComponent(keyword)}&page=${page}`
  const r = await gwRequest(q, 20000)
  if (r.status !== 200 || !r.body) throw new Error('网关搜索失败: HTTP ' + r.status + ' ' + (r.body?.error || ''))
  return r.body
}

export async function gatewayChapters(bookId: string) {
  const q = `/chapters?book_id=${encodeURIComponent(bookId)}`
  // 网关要逐页向上游拉目录（实测 320 集约 30 页、每页间隔 220ms），12s 默认超时会超时
  const r = await gwRequest(q, 120000)
  if (r.status !== 200 || !r.body) throw new Error('网关章节失败: HTTP ' + r.status + ' ' + (r.body?.error || ''))
  return r.body
}

/** 取链：返回网关给的直链（现取现用，不缓存） */
export async function gatewayAudio(chapterId: string): Promise<{ url: string; headers?: any }> {
  const q = `/audio?chapter_id=${encodeURIComponent(chapterId)}`
  const r = await gwRequest(q, 20000)
  if (r.status !== 200 || !r.body?.url) throw new Error('网关取链失败: HTTP ' + r.status + ' ' + (r.body?.error || ''))
  return { url: r.body.url, headers: r.body.headers }
}
