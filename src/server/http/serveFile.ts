import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'

// 移植上游 src/server/http/serveFile.ts：规范的 Range/416/HEAD/断连销毁。
// 本地流（自定义目录）用它替代各自为政的简易 pipe，避免拖动/切歌时被误判断流。

export const parseByteRange = (header: string, size: number): { start: number; end: number } | null => {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!match || (!match[1] && !match[2]) || size <= 0) return null
  const suffix = !match[1]
  const first = Number(suffix ? match[2] : match[1])
  const last = match[2] && !suffix ? Number(match[2]) : size - 1
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || (suffix && first === 0)) return null
  const start = suffix ? Math.max(0, size - first) : first
  const end = suffix ? size - 1 : Math.min(last, size - 1)
  return start < size && start <= end ? { start, end } : null
}

export const serveFile = (req: IncomingMessage, res: ServerResponse, filename: string, contentType: string) => {
  let stat: fs.Stats
  try { stat = fs.statSync(filename) } catch { res.writeHead(404); res.end(); return }
  if (!stat.isFile()) { res.writeHead(404); res.end(); return }
  const headers: Record<string, string | number> = { 'Content-Type': contentType, 'Accept-Ranges': 'bytes' }
  // Range 对 HEAD 无意义：只报告完整表示，不开流。
  const range = req.method !== 'HEAD' && req.headers.range ? parseByteRange(req.headers.range, stat.size) : undefined
  if (range === null) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}`, 'Content-Length': 0 })
    res.end()
    return
  }
  headers['Content-Length'] = range ? range.end - range.start + 1 : stat.size
  if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`
  res.writeHead(range ? 206 : 200, headers)
  if (req.method === 'HEAD' || stat.size === 0) { res.end(); return }
  const stream = fs.createReadStream(filename, range || undefined)
  const cleanup = () => stream.destroy()
  res.once('close', cleanup)
  stream.once('close', () => res.removeListener('close', cleanup))
  stream.once('error', () => res.destroy())
  stream.pipe(res)
}
