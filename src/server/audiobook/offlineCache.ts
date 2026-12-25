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
/** 连续无字节到达超过 90s 判停滞；按 pkt 重置，慢速 trickle 不会误杀 */
const STALL_TIMEOUT = 90000

/** 音频魔数识别：同时用于拒 HTML/JSON 错误页与校正扩展名/MIME */
function detectAudioMagic(buf: Buffer): { ext: string; mime: string } | null {
  if (buf.length < 12) return null
  const head = buf.toString('ascii', 0, 12)
  if (/^\s*(<!doctype|<html|<\?xml|\{|\[)/i.test(head)) return null
  if (buf.subarray(0, 3).toString('ascii') === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) {
    return { ext: '.mp3', mime: 'audio/mpeg' }
  }
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return { ext: '.m4a', mime: 'audio/mp4' }
  if (buf.subarray(0, 4).toString('ascii') === 'fLaC') return { ext: '.flac', mime: 'audio/flac' }
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') return { ext: '.ogg', mime: 'audio/ogg' }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE') {
    return { ext: '.wav', mime: 'audio/wav' }
  }
  // 未知魔数：放行但按原扩展名，不硬拒（避免罕见容器误杀）
  return { ext: '', mime: '' }
}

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
    let lastByteAt = Date.now()
    let stallTimer: ReturnType<typeof setInterval> | null = null

    const cleanupTmp = () => {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch {}
    }
    const done = (err?: Error, sizeBytes = 0, filename = target) => {
      if (settled) return
      settled = true
      if (stallTimer) { clearInterval(stallTimer); stallTimer = null }
      try { req?.destroy() } catch {}
      if (err) { cleanupTmp(); reject(err) }
      else resolve({ filename, sizeBytes })
    }
    stallTimer = setInterval(() => {
      if (Date.now() - lastByteAt > STALL_TIMEOUT) done(new Error('有声书章节下载停滞'))
    }, 5000)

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
        lastByteAt = Date.now()
        const ctype = String(res.headers['content-type'] || '').toLowerCase()
        if (/text\/html|application\/json|application\/xml/i.test(ctype)) {
          res.resume()
          return done(new Error(`有声书章节返回非音频类型: ${ctype}`))
        }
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
        let magic: { ext: string; mime: string } | null = null
        const fileStream = fs.createWriteStream(tmp)
        res.on('data', (chunk: Buffer) => {
          received += chunk.length
          lastByteAt = Date.now()
          if (!magic) magic = detectAudioMagic(Buffer.from(chunk.subarray(0, 32)))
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
        res.on('aborted', () => done(new Error('有声书章节传输中断')))
        fileStream.on('error', (e) => done(e))
        res.pipe(fileStream)
        fileStream.on('finish', () => {
          fileStream.close(() => {
            try {
              const size = fs.statSync(tmp).size
              // 轻量完整性护栏：拒绝 HTML/JSON 错误页、0 字节、提前 EOF 半截文件；
              // 不调用同步 ffmpeg 解码抽检（spawnSync 最坏 30s 阻塞整个事件循环）
              if (magic && !magic.ext && !magic.mime) return done(new Error('下载内容不是音频（疑似错误页）'))
              if (size <= 0 || size < 4096) return done(new Error('下载的音频为空或过短'))
              if (total > 0 && received !== total) return done(new Error(`音频下载不完整 (${received}/${total})`))
              if (total <= 0 && !(res as any).complete) return done(new Error('音频流未正常结束'))
              const finalExt = magic?.ext || path.extname(target) || '.m4a'
              const finalTarget = finalExt === path.extname(target) ? target : target.replace(/\.[a-z0-9]+$/i, finalExt)
              if (fs.existsSync(finalTarget)) fs.unlinkSync(finalTarget)
              fs.renameSync(tmp, finalTarget)
              onProgress?.({ progress: 1, total: size, received: size, speed: 0 })
              done(undefined, size, finalTarget)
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
