/**
 * zues-ting 网关契约校验（对照 Timbre SourceContract，向后兼容优先）。
 *
 * 原则（沿用 sourceContract.ts）：最小必检字段显式报错，别名兼容旧协议，
 * headers 白名单清洗 + CRLF 防护；不把凭据透传给浏览器或落盘。
 */
export interface ContractIssue { code: string; detail: string }

const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/
const ALLOWED_HEADERS = new Set([
  'user-agent', 'referer', 'origin', 'accept', 'accept-language', 'range',
  'cookie', 'authorization',
])
const FORBIDDEN_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'upgrade', 'expect', 'x-forwarded-for',
  'x-forwarded-host', 'x-forwarded-proto',
])

export function sanitizeAudioHeaders(raw: any): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  let count = 0
  let total = 0
  for (const [k, v] of Object.entries(raw)) {
    const name = String(k || '').trim()
    const value = String(v ?? '').trim()
    if (count >= 32 || total >= 8192) break
    if (!HEADER_NAME_RE.test(name)) continue
    const lower = name.toLowerCase()
    if (FORBIDDEN_HEADERS.has(lower)) continue
    if (lower.startsWith('x-') && !ALLOWED_HEADERS.has(lower) && !/^x-[a-z0-9-]{1,48}$/.test(lower)) continue
    if (!ALLOWED_HEADERS.has(lower) && !lower.startsWith('x-')) continue
    if (!value || value.length > 4096 || /[\r\n\0]/.test(value)) continue
    if (lower === 'referer' && !/^https?:\/\//i.test(value)) continue
    out[name] = value
    count++
    total += name.length + value.length
  }
  return out
}

export function validateSearchBody(body: any): { items: any[]; issues: ContractIssue[] } {
  const issues: ContractIssue[] = []
  if (!body || typeof body !== 'object') throw new Error('网关搜索返回的不是对象')
  const arr = Array.isArray(body.books) ? body.books : Array.isArray(body.items) ? body.items : null
  if (!arr) throw new Error('网关搜索缺少 books/items 数组')
  const items: any[] = []
  for (let i = 0; i < arr.length; i++) {
    const it = arr[i]
    if (!it || typeof it !== 'object') { issues.push({ code: 'SEARCH_ITEM_NOT_OBJECT', detail: `books[${i}] 不是对象` }); continue }
    const id = it.id ?? it.bookId
    const title = it.title ?? it.bookTitle
    if (!id || typeof id !== 'string' && typeof id !== 'number') { issues.push({ code: 'SEARCH_MISSING_ID', detail: `books[${i}] 缺少 id` }); continue }
    if (!title || typeof title !== 'string') { issues.push({ code: 'SEARCH_MISSING_TITLE', detail: `books[${i}] 缺少 title/bookTitle` }); continue }
    // 网关 ID 是不透明字符串（legado 协议用「hash:http://...」URL 作 id），仅拦截换行/回车/空字符/反斜杠与超长，不禁止正斜杠
    if (/[\\\r\n\0]/.test(String(id)) || String(id).length > 512) { issues.push({ code: 'SEARCH_BAD_ID', detail: `books[${i}] id 含非法字符或超长` }); continue }
    items.push(it)
  }
  return { items, issues }
}

export function validateChaptersBody(body: any): { chapters: any[]; nextCursor: string | null; issues: ContractIssue[] } {
  const issues: ContractIssue[] = []
  if (!body || typeof body !== 'object') throw new Error('网关章节返回的不是对象')
  const arr = Array.isArray(body.chapters) ? body.chapters : Array.isArray(body.items) ? body.items : null
  if (!arr) throw new Error('网关章节缺少 chapters/items 数组')
  const nextCursor = typeof body.nextCursor === 'string' && body.nextCursor.trim() ? body.nextCursor : null
  const chapters: any[] = []
  for (let i = 0; i < arr.length; i++) {
    const c = arr[i]
    if (!c || typeof c !== 'object') { issues.push({ code: 'CHAPTER_NOT_OBJECT', detail: `chapters[${i}] 不是对象` }); continue }
    const id = c.id ?? c.chapter_id ?? c.trackId
    const title = c.title ?? c.name
    if (!id || !title) { issues.push({ code: 'CHAPTER_MISSING_FIELD', detail: `chapters[${i}] 缺少 id/title` }); continue }
    const dur = Number(c.duration ?? c.durationSec ?? c.interval ?? c.audioDuration ?? c.times ?? 0)
    if (Number.isFinite(dur) && dur < 0) issues.push({ code: 'CHAPTER_NEGATIVE_DURATION', detail: `chapters[${i}] 时长为负` })
    // 试听/付费字段信号归一（对照 Timbre 契约与 F2 实测）：
    // 上游可能把试听标成 free，但 URL 带 /_preview_ 或标题含「片段/试听」；
    // 统一输出 _gwPreviewSignal / _gwPaySignal 供 detailGateway 映射 permission。
    if (/audiopay\/[^\s]*buy_key=|\/_preview_|\/trial|\/sample/i.test(decodeURIComponent(String(c.url || c.audioUrl || c.id || '')))) {
      c._gwPaySignal = true
    }
    if (/_preview_|\/trial|\/sample|试听|片段/i.test(decodeURIComponent(String(c.url || c.audioUrl || c.id || c.title || '')))) {
      c._gwPreviewSignal = true
    }
    chapters.push(c)
  }
  return { chapters, nextCursor, issues }
}

export function normalizeGwPermission(c: any): { permission: 'free' | 'vip' | 'preview' | 'unavailable'; needPay: boolean; sampleDuration: number; accessUnknown?: boolean } {
  // D10：网关宿主新增可选 access 字段，最高优先级；unknown 表示插件未给付费信号，
  // 仅作诊断标记（不把旧 free 展示改坏），离线/批量按非 free 收紧由策略保证。
  const access = String(c.access || '').toLowerCase()
  if (access === 'paid' || access === 'preview' || access === 'unavailable') {
    const previewRaw = Number(c.sampleDuration || c.previewDuration || c.tryDuration || 0)
    return {
      permission: access === 'paid' ? 'vip' : access,
      needPay: access === 'paid',
      sampleDuration: Number.isFinite(previewRaw) && previewRaw > 0 ? previewRaw : 0,
    }
  }
  const paidFlag = access === 'free' ? false : (c.free === false || c.isPaid === true || c.isPay === true || Number(c.price) > 0 ||
    String(c.accessPermission || '').toLowerCase() === 'vip' ||
    (c.isfree !== undefined && Number(c.isfree) === 0) || c._gwPaySignal === true ||
    /audiopay\/[^\s]*buy_key=|\/_preview_|\/trial|\/sample/i.test(decodeURIComponent(String(c.id || c.url || c.audioUrl || ''))))
  const previewRaw = Number(c.sampleDuration || c.previewDuration || c.tryDuration || 0)
  const previewFlag = c._gwPreviewSignal === true || c.isPreview === true || c.preview === true ||
    (Number.isFinite(previewRaw) && previewRaw > 0) ||
    /试听|片段/i.test(String(c.title || ''))
  return {
    permission: paidFlag ? 'vip' : previewFlag ? 'preview' : 'free',
    needPay: paidFlag,
    sampleDuration: Number.isFinite(previewRaw) && previewRaw > 0 ? previewRaw : 0,
    ...(access === 'unknown' ? { accessUnknown: true } : {}),
  }
}

export function validateAudioBody(body: any): { url: string; headers: Record<string, string>; issues: ContractIssue[] } {
  const issues: ContractIssue[] = []
  if (!body || typeof body !== 'object') throw new Error('网关取链返回的不是对象')
  const raw = String(body.url || body.audio_url || body.playUrl || '')
  if (!raw) throw new Error('网关取链未返回音频 URL')
  if (!/^https?:\/\//i.test(raw) && !/^\/audio\/(stream|proxy)(\?|$)/.test(raw)) {
    throw new Error('网关取链 URL 协议或路径不合法')
  }
  if (body.headers !== undefined && (!body.headers || typeof body.headers !== 'object' || Array.isArray(body.headers))) {
    issues.push({ code: 'AUDIO_BAD_HEADERS', detail: 'audio.headers 必须为对象，已忽略' })
  }
  return { url: raw, headers: sanitizeAudioHeaders(body.headers), issues }
}
