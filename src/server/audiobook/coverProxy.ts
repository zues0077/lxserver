/**
 * 有声书封面同源代理兜底（C12）。
 *
 * 酷我 / QQ / 咪咕等有声书封面在 catalog.ts / detail 中常为裸外链，
 * 客户端直连可能触发防盗链 403 或 Mixed Content。本路由复用 A2 coverProxy
 * 的 SSRF 判定（resolveCoverGuard）与 A3 tingreader 的域名白名单
 * （TING_COVER_HOSTS），仅在白名单域名内回源，带平台 Referer/UA，
 * 限制 10MB 与 15s，杜绝开放代理与内网探测。
 */
import http from 'node:http'
import https from 'node:https'
import { resolveCoverGuard } from '../coverProxy'
import { TING_COVER_HOSTS } from './tingreader'

const MAX_COVER_BYTES = 10 * 1024 * 1024
const COVER_TIMEOUT = 15000
const REFERER_BY_HOST: Record<string, string> = {
  'kuwo.cn': 'https://www.kuwo.cn/',
  'gtimg.cn': 'https://y.qq.com/',
  'migu.cn': 'https://music.migu.cn/',
}

export function proxyAudiobookCover(req: any, res: any, rawUrl: string, timeoutMs = COVER_TIMEOUT): void {
  const url = String(rawUrl || '')
  const guard = async (): Promise<{ error?: number; msg?: string; status?: number; type?: string; buf?: Buffer }> => {
    const check = await resolveCoverGuard(url)
    if (!check.ok) return { error: 400, msg: check.reason || '非法封面地址' }
    const target = check.target!
    if (!TING_COVER_HOSTS.test(target.hostname)) return { error: 400, msg: '非法的封面域名' }
    const mod = target.protocol === 'https:' ? https : http
    let referer = ''
    for (const [domain, ref] of Object.entries(REFERER_BY_HOST)) {
      if (new RegExp(`(^|\\.)${domain.replace(/\./g, '\\.')}$`, 'i').test(target.hostname)) { referer = ref; break }
    }
    const headers: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
      ...(referer ? { Referer: referer } : {}),
    }
    return await new Promise<{ error?: number; msg?: string; status?: number; type?: string; buf?: Buffer }>((resolve) => {
      const up = mod.request(target, { method: 'GET', headers, timeout: timeoutMs }, (upRes) => {
        const status = upRes.statusCode || 502
        const ctype = String(upRes.headers['content-type'] || '')
        if (status !== 200 || !/^image\//i.test(ctype)) {
          upRes.resume()
          return resolve({ error: 502, msg: `封面回源失败 HTTP ${status} ${ctype}` })
        }
        const len = Number(upRes.headers['content-length'] || 0)
        if (len > MAX_COVER_BYTES) { upRes.destroy(); return resolve({ error: 413, msg: '封面过大' }) }
        const chunks: Buffer[] = []
        let bytes = 0
        upRes.on('data', (c: Buffer) => {
          bytes += c.length
          if (bytes > MAX_COVER_BYTES) { upRes.destroy(); return resolve({ error: 413, msg: '封面过大' }) }
          chunks.push(c)
        })
        upRes.on('end', () => resolve({ status: 200, type: ctype, buf: Buffer.concat(chunks) }))
        upRes.on('error', (e) => resolve({ error: 502, msg: e.message }))
      })
      up.on('timeout', () => up.destroy(new Error('封面回源超时')))
      up.on('error', (e) => resolve({ error: 502, msg: e.message }))
      up.end()
      req.on('close', () => { try { up.destroy() } catch {} })
    })
  }
  guard().then((r) => {
    if (r.error || !r.buf) {
      res.writeHead(r.error || 502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: r.msg || '封面代理失败' }))
      return
    }
    res.writeHead(200, { 'Content-Type': r.type || 'image/jpeg', 'Cache-Control': 'public, max-age=86400' })
    res.end(req.method === 'HEAD' ? undefined : r.buf)
  }).catch((e) => {
    if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: String(e?.message || e) })) }
  })
}
