/**
 * 有声书章节独立下载器（不写 fileCache 三目录）。
 *
 * 落盘路径由 offlineIndex.chapterFilePath 决定，.part 临时文件 + 原子 rename；
 * 复用 buildStreamHeaders 保持 B站 originUrl / 抖音零 Referer 不变量；
 * 不触发 fileCache 的 judgeAudiobookMismatch（歌曲防投毒守卫），也不写任何 *_index.json。
 */
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { buildStreamHeaders } from '../utils/streamHeaders'
import { extFromUrl } from '../musicAccount/http'
import * as offlineIndex from './offlineIndex'

/** 网关同源代理返回 /api/music/... 相对地址；离线下载器需解析成同源绝对 URL 才能 get */
function resolveAbsoluteUrl(rawUrl: string, baseHost = '127.0.0.1'): string {
  const url = String(rawUrl || '')
  if (/^https?:\/\//i.test(url)) return url
  if (url.startsWith('/')) {
    const port = Number(process.env.PORT) || 9527
    return `http://${baseHost}:${port}${url}`
  }
  return url
}

const MAX_REDIRECTS = 10
const REQUEST_TIMEOUT = 30000

export interface SaveChapterOptions {
  username: string
  meta: offlineIndex.OfflineChapterMeta
  url: string
  signal?: AbortSignal
  /** 由策略表注入的非 Referer 额外头（如必要 UA/Cookie），不含凭据持久化 */
  extraHeaders?: Record<string, string>
  onProgress?: (payload: { progress: number; total: number; received: number; speed: number }) => void
}

export async function saveChapter(opts: SaveChapterOptions): Promise<{ filename: string; sizeBytes: number }> {
  const { username, meta, url, signal, extraHeaders, onProgress } = opts
  const target = offlineIndex.chapterFilePath(username, meta, extFromUrl(url) || '.m4a')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.part`
  const originUrl = resolveAbsoluteUrl(url)

  return await new Promise<{ filename: string; sizeBytes: number }>((resolve, reject) => {
    let req: http.ClientRequest | null = null
    let settled = false
    let redirectCount = 0
    const startedAt = Date.now()
    let lastReportAt = 0

    const cleanupTmp = () => {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch {}
    }
    const done = (err?: Error, sizeBytes = 0) => {
      if (settled) return
      settled = true
      try { req?.destroy() } catch {}
      if (err) { cleanupTmp(); reject(err) }
      else resolve({ filename: target, sizeBytes })
    }

    const abortHandler = () => {
      if (signal) signal.removeEventListener('abort', abortHandler)
      done(new Error('Aborted'))
    }
    if (signal) {
      if (signal.aborted) return done(new Error('Aborted'))
      signal.addEventListener('abort', abortHandler, { once: true })
    }

    const downloadFrom = (currentUrl: string) => {
      if (signal?.aborted) return done(new Error('Aborted'))
      let parsed: URL
      try { parsed = new URL(currentUrl) } catch { return done(new Error('非法音频地址')) }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return done(new Error('不支持的音频协议'))
      const mod = parsed.protocol === 'https:' ? https : http
      const headers = buildStreamHeaders(currentUrl, extraHeaders || {}, originUrl)
      req = mod.get(currentUrl, { headers, timeout: REQUEST_TIMEOUT }, (res) => {
        const status = res.statusCode || 0
        if ([301, 302, 303, 307, 308].includes(status)) {
          res.resume()
          const loc = res.headers.location
          if (!loc || redirectCount >= MAX_REDIRECTS) return done(new Error(`重定向异常 (${status})`))
          redirectCount++
          let next = ''
          try { next = new URL(loc, currentUrl).toString() } catch { return done(new Error('重定向地址非法')) }
          console.log(`[有声书离线] 重定向 ${status} -> ${next.split('?')[0]} (${redirectCount}/${MAX_REDIRECTS})`)
          return downloadFrom(next)
        }
        if (status !== 200) {
          res.resume()
          return done(new Error(`有声书章节下载失败: HTTP ${status}`))
        }
        const total = Number(res.headers['content-length'] || 0) || 0
        let received = 0
        const fileStream = fs.createWriteStream(tmp)
        res.on('data', (chunk: Buffer) => {
          received += chunk.length
          const now = Date.now()
          if (onProgress && now - lastReportAt >= 250) {
            lastReportAt = now
            const elapsedSec = Math.max(0.001, (now - startedAt) / 1000)
            onProgress({
              progress: total > 0 ? Math.min(1, received / total) : 0,
              total, received,
              speed: Math.round(received / elapsedSec),
            })
          }
        })
        res.on('error', (e) => done(e))
        fileStream.on('error', (e) => done(e))
        res.pipe(fileStream)
        fileStream.on('finish', () => {
          fileStream.close(() => {
            try {
              const size = fs.statSync(tmp).size
              if (size <= 0) return done(new Error('下载的音频为空'))
              if (fs.existsSync(target)) fs.unlinkSync(target)
              fs.renameSync(tmp, target)
              onProgress?.({ progress: 1, total: size, received: size, speed: 0 })
              done(undefined, size)
            } catch (e: any) {
              done(e instanceof Error ? e : new Error(String(e)))
            }
          })
        })
      })
      req.on('timeout', () => done(new Error('有声书章节下载超时')))
      req.on('error', (e) => done(e))
      req.end()
    }

    downloadFrom(originUrl)
  }).finally(() => {})
}
