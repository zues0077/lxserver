/**
 * 有声书栏目纯内存可观测统计（G9-1）。
 *
 * 只读、零上游请求、不落盘、不记凭据；对外暴露 /api/music/audiobook/stats
 * 与 /health.audiobookStats，便于 120 实测回归时对比热态耗时与缓存命中率。
 */
const MAX_ROUTES = 40
const MAX_SOURCES = 40

interface RouteStat {
  total: number
  ok: number
  fail: number
  lastDurationMs: number
  durations: number[]
}

const state = {
  total: 0,
  ok: 0,
  fail: 0,
  byRoute: {} as Record<string, RouteStat>,
  bySource: {} as Record<string, number>,
  cacheHit: 0,
  cacheMiss: 0,
  emptyOk: 0,
  previewDetected: 0,
  urlFailByReason: {} as Record<string, number>,
  lastUpdatedAt: 0,
}

function routeStat(route: string): RouteStat {
  let r = state.byRoute[route]
  if (!r) {
    r = { total: 0, ok: 0, fail: 0, lastDurationMs: 0, durations: [] }
    state.byRoute[route] = r
    const keys = Object.keys(state.byRoute)
    if (keys.length > MAX_ROUTES) delete state.byRoute[keys[0]]
  }
  return r
}

export function recordRequest(route: string, durationMs: number, ok: boolean, source?: string, opts?: { empty?: boolean }): void {
  const ms = Math.max(0, Math.round(durationMs))
  state.total++
  if (ok) state.ok++; else state.fail++
  const r = routeStat(route)
  r.total++
  if (ok) r.ok++; else r.fail++
  r.lastDurationMs = ms
  r.durations.push(ms)
  if (r.durations.length > 60) r.durations.shift()
  if (source) {
    const s = String(source).slice(0, 60)
    state.bySource[s] = (state.bySource[s] || 0) + 1
    const keys = Object.keys(state.bySource)
    if (keys.length > MAX_SOURCES) delete state.bySource[keys[0]]
  }
  if (ok && opts?.empty) state.emptyOk++
  state.lastUpdatedAt = Date.now()
}

export function recordCache(hit: boolean): void {
  if (hit) state.cacheHit++
  else state.cacheMiss++
  state.lastUpdatedAt = Date.now()
}

export function recordPreview(): void {
  state.previewDetected++
  state.lastUpdatedAt = Date.now()
}

export function recordUrlFail(reason: string): void {
  const r = String(reason || 'UNKNOWN').slice(0, 40)
  state.urlFailByReason[r] = (state.urlFailByReason[r] || 0) + 1
  state.lastUpdatedAt = Date.now()
}

function p95(arr: number[]): number {
  if (!arr.length) return 0
  const sorted = [...arr].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
}

export function getStats(): Record<string, any> {
  const byRoute: Record<string, any> = {}
  for (const [k, v] of Object.entries(state.byRoute)) {
    byRoute[k] = {
      total: v.total, ok: v.ok, fail: v.fail,
      lastDurationMs: v.lastDurationMs,
      p95DurationMs: p95(v.durations),
    }
  }
  return {
    requests: {
      total: state.total, ok: state.ok, fail: state.fail,
      byRoute, bySource: { ...state.bySource },
      cacheHit: state.cacheHit, cacheMiss: state.cacheMiss, emptyOk: state.emptyOk,
    },
    previewDetected: state.previewDetected,
    urlFailByReason: { ...state.urlFailByReason },
    lastUpdatedAt: state.lastUpdatedAt,
  }
}
