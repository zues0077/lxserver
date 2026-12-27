/**
 * 有声书短负缓存与最小间隔（G6-6/7/8）。
 *
 * 只做纯内存控频：分类树/书单/网关失败后 30~60s 内不重复打上游，
 * 避免一次上游抖动触发整页并发重试；同时给每个源设置最小请求间隔。
 * 成功结果不在此缓存（由各业务自身的 30min TTL 缓存负责），不影响失败自愈。
 */
const failures = new Map<string, { at: number; until: number; message: string }>()
const lastAt = new Map<string, number>()
const inflight = new Map<string, Promise<any>>()

const NEG_TTL_MS = 45 * 1000
const SOURCE_MIN_GAP_MS: Record<string, number> = {
  bili: 1500,
  'gateway:fanqie': 400,
  'gateway:qtfm': 400,
  'gateway:bookan': 400,
  'gateway:lizhi': 400,
  tingreader: 150,
}
const DEFAULT_GAP_MS = 300

export function failureKey(scope: string, source: string, key = ''): string {
  return `${scope}|${source}|${key}`
}

export function checkNegative(scope: string, source: string, key = ''): { blocked: boolean; message: string; retryAfterMs: number } {
  const k = failureKey(scope, source, key)
  const f = failures.get(k)
  if (!f || Date.now() >= f.until) {
    if (f) failures.delete(k)
    return { blocked: false, message: '', retryAfterMs: 0 }
  }
  return { blocked: true, message: f.message, retryAfterMs: Math.max(0, f.until - Date.now()) }
}

export function recordFailure(scope: string, source: string, key: string, message: string, ttlMs = NEG_TTL_MS): void {
  const k = failureKey(scope, source, key)
  failures.set(k, { at: Date.now(), until: Date.now() + ttlMs, message: String(message || '').slice(0, 200) })
  if (failures.size > 200) failures.delete(failures.keys().next().value!)
}

export function clearFailure(scope: string, source: string, key = ''): void {
  failures.delete(failureKey(scope, source, key))
}

export async function throttle(source: string, minGapMs?: number): Promise<void> {
  const gap = minGapMs ?? SOURCE_MIN_GAP_MS[source] ?? DEFAULT_GAP_MS
  const last = lastAt.get(source) || 0
  const wait = gap - (Date.now() - last)
  if (wait > 0) await new Promise(r => setTimeout(r, wait))
  lastAt.set(source, Date.now())
}

/** inflight 去重：同 key 并发只打一次上游 */
export async function dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const running = inflight.get(key)
  if (running) return running as Promise<T>
  const task = fn().finally(() => { inflight.delete(key) })
  inflight.set(key, task)
  return task
}
