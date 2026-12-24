import { spawn } from 'node:child_process'

// 有声书轻量试听后验：只对 http(s) 绝对直链做 ffprobe 时长探测，
// 复用 remoteStreamGate 的 0.85 比例 + 10min URL 缓存 + single-flight，
// 跳过 ffmpeg 头尾解码，异步不阻塞首帧，失败静默放行（宁可漏杀不误杀整集）。
const FFPROBE_BIN = process.env.FFPROBE_PATH || 'ffprobe'
const TTL_MS = 10 * 60 * 1000
const MAX_CACHE = 500
const cache = new Map<string, { at: number; sec: number }>()
const inflight = new Map<string, Promise<number>>()

export function parseDurationSeconds(raw: unknown): number {
  const n = Number(raw)
  if (Number.isFinite(n) && n > 0) return n
  if (typeof raw === 'string' && /^\d+:\d+(:\d+)?$/.test(raw)) {
    const p = raw.split(':').map(Number)
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]
  }
  return 0
}

function probeUrlDuration(url: string): Promise<number> {
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const finish = (v: number) => { if (!done) { done = true; resolve(v) } }
    const timer = setTimeout(() => { try { child.kill() } catch (_) {} finish(0) }, 5000)
    timer.unref?.()
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(FFPROBE_BIN, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', url], { stdio: ['ignore', 'pipe', 'ignore'] })
    } catch (_) { clearTimeout(timer); return resolve(0) }
    child.stdout?.on('data', (d: Buffer) => { out += d.toString() })
    child.on('error', () => { clearTimeout(timer); finish(0) })
    child.on('close', () => { clearTimeout(timer); finish(parseDurationSeconds(out.trim())) })
  })
}

export async function probeDurationCached(url: string): Promise<number> {
  const hit = cache.get(url)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.sec
  const running = inflight.get(url)
  if (running) return running
  const p = probeUrlDuration(url).then((sec) => {
    if (cache.size >= MAX_CACHE) {
      const cutoff = Date.now() - TTL_MS
      for (const [k, v] of cache) if (v.at <= cutoff) cache.delete(k)
      if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value!)
    }
    cache.set(url, { at: Date.now(), sec })
    inflight.delete(url)
    return sec
  }).catch(() => { inflight.delete(url); return 0 })
  inflight.set(url, p)
  return p
}

/**
 * 判断是否为短试听片段：
 * - 声明时长 >=60s 且 流时长 < min(0.85*声明, 声明-30) 且 流时长 <=180s → preview
 * - 无声明时长时，仅当 URL 命中付费/试听特征且流时长 <=90s → preview
 * - declaredSec=0 时另设固定上限 180s（不臆测整集时长）：仅用 ffprobe 实测流时长判定，
 *   让时长缺失的网关章节仍能识别短试听（如 30/60s 片段），超过上限或探测失败一律放行。
 */
export const PREVIEW_NO_DECLARED_MAX_SEC = 180

export async function judgePreview(url: string, declaredSec: number, urlHasPaySignal: boolean): Promise<{ isPreview: boolean; previewDurationSec: number; streamDurationSec: number }> {
  const sec = await probeDurationCached(url)
  const declared = Number(declaredSec) || 0
  if (!sec) return { isPreview: false, previewDurationSec: 0, streamDurationSec: 0 }
  if (declared >= 60) {
    const threshold = Math.min(declared * 0.85, declared - 30)
    if (sec < threshold && sec <= 180) {
      return { isPreview: true, previewDurationSec: Math.round(sec), streamDurationSec: Math.round(sec) }
    }
    return { isPreview: false, previewDurationSec: 0, streamDurationSec: Math.round(sec) }
  }
  if (urlHasPaySignal && sec <= 90) {
    return { isPreview: true, previewDurationSec: Math.round(sec), streamDurationSec: Math.round(sec) }
  }
  if (declared === 0 && sec <= PREVIEW_NO_DECLARED_MAX_SEC) {
    return { isPreview: true, previewDurationSec: Math.round(sec), streamDurationSec: Math.round(sec) }
  }
  return { isPreview: false, previewDurationSec: 0, streamDurationSec: Math.round(sec) }
}
