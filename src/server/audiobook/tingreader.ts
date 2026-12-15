/**
 * Ting Reader 有声书 adapter（2026-12）。
 *
 * 把 NAS 上的 Ting Reader（v2.0.8，Rust+React）书库接进有声书聚合层：
 *   - 登录换 JWT（7 天，按 nasId 缓存，401 自动重登重试）
 *   - 搜索 /api/books?search=、详情 /api/books/{id}/chapters
 *   - 音频直连 URL /api/stream/{chapterId}?token=...（浏览器直连，不经 lxserver 中转）
 *   - 封面 /api/proxy/cover（带 token）
 *
 * 地址由调用方按访问者网络解析好（内网/公网），本模块只认传入的 baseUrl。
 * 用 node:http(s) 直连，不走音乐平台代理；公网自签证书场景关闭证书校验。
 */
import http from 'node:http'
import https from 'node:https'

import * as accounts from '../tingreaderAccounts'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

interface HttpResult { status: number; body: any; raw: string }

function requestJson(baseUrl: string, apiPath: string, opts: {
  method?: string
  token?: string
  body?: any
  timeoutMs?: number
} = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    try {
      const url = new URL(apiPath, baseUrl)
      const mod = url.protocol === 'https:' ? https : http
      const payload = opts.body != null ? JSON.stringify(opts.body) : null
      const headers: Record<string, string> = { 'User-Agent': UA, Accept: 'application/json' }
      if (opts.token) headers.Authorization = `Bearer ${opts.token}`
      if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = String(Buffer.byteLength(payload)) }
      const req = mod.request(url, {
        method: opts.method || 'GET',
        headers,
        rejectUnauthorized: false, // 公网自签证书场景
        timeout: opts.timeoutMs || 10000, // 不可达的内网地址快速失败以便回退公网
      }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(Buffer.from(c)))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8')
          let body: any = null
          try { body = JSON.parse(raw) } catch { body = null }
          resolve({ status: res.statusCode || 0, body, raw })
        })
      })
      req.on('timeout', () => req.destroy(new Error('Ting Reader 请求超时')))
      req.on('error', (e) => reject(e))
      if (payload) req.write(payload)
      req.end()
    } catch (e) { reject(e) }
  })
}

/** 登录拿 JWT；exp 从 JWT payload 解析，失败按 7 天兜底 */
async function login(nas: accounts.TingNas, baseUrl: string): Promise<string> {
  const password = accounts.getPassword(nas)
  const r = await requestJson(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { username: nas.username, password },
  })
  if (r.status !== 200 || !r.body?.token) {
    throw new Error(`Ting Reader 登录失败 (${r.status}): ${r.body?.error || r.body?.message || '账号或密码错误'}`)
  }
  const token = String(r.body.token)
  let exp = Date.now() + 7 * 24 * 3600 * 1000
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf-8'))
    if (Number(payload.exp) > 0) exp = Number(payload.exp) * 1000
  } catch { /* 用兜底 */ }
  accounts.setToken(tokenKey(nas, baseUrl), token, exp)
  return token
}

/** token 缓存键必须带 baseUrl：同一 NAS 的内外网地址 JWT 密钥不同，token 不能串用 */
function tokenKey(nas: accounts.TingNas, baseUrl: string): string {
  return `${nas.id}@${baseUrl}`
}

/** 取有效 token：先缓存，失效则登录 */
async function ensureToken(nas: accounts.TingNas, baseUrl: string, force = false): Promise<string> {
  const key = tokenKey(nas, baseUrl)
  if (!force) {
    const cached = accounts.getCachedToken(key)
    if (cached) return cached
  }
  accounts.clearToken(key)
  return login(nas, baseUrl)
}

/** 单地址请求：带 401 自动重登重试一次 */
async function apiOne(nas: accounts.TingNas, baseUrl: string, apiPath: string, opts: any = {}): Promise<any> {
  let token = await ensureToken(nas, baseUrl)
  let r = await requestJson(baseUrl, apiPath, { ...opts, token })
  if (r.status === 401) {
    token = await ensureToken(nas, baseUrl, true)
    r = await requestJson(baseUrl, apiPath, { ...opts, token })
  }
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`Ting Reader 接口失败 ${apiPath} (${r.status}): ${r.body?.error || r.body?.message || r.raw?.slice(0, 120) || ''}`)
  }
  return r.body
}

/**
 * 带地址回退的请求：先试主地址（按访问者网络选的内网/公网），失败则自动换另一个地址。
 * 地址健康缓存：连不通的地址短期内直接跳过，避免每次刷新都白等超时。
 */
// 坏地址冷却：baseUrl -> 解冻时间戳
const deadUntil = new Map<string, number>()
const DEAD_COOLDOWN_MS = 10 * 60 * 1000 // 10 分钟后可再试一次（万一网络恢复了）
function isDead(baseUrl: string): boolean {
  const t = deadUntil.get(baseUrl)
  return !!t && t > Date.now()
}
function markDead(baseUrl: string): void { deadUntil.set(baseUrl, Date.now() + DEAD_COOLDOWN_MS) }
function markAlive(baseUrl: string): void { deadUntil.delete(baseUrl) }

async function api(nas: accounts.TingNas, baseUrl: string, apiPath: string, opts: any = {}): Promise<any> {
  const alts: string[] = [baseUrl]
  const other = baseUrl === nas.publicUrl ? nas.internalUrl : nas.publicUrl
  if (other && other !== baseUrl) alts.push(other)
  let lastErr: any = null
  for (const b of alts) {
    if (isDead(b)) continue // 已知连不通，直接跳过，不等超时
    try {
      const result = await apiOne(nas, b, apiPath, opts)
      markAlive(b) // 用通了就解除坏标记
      return result
    } catch (e: any) {
      const msg = String(e?.message || e)
      // 只有网络类错误（超时/连接失败）才标记坏地址；账号/接口错误不标记
      if (/超时|timeout|ECONN|ENOTFOUND|EHOSTUNREACH|ECONNREFUSED|EAI_AGAIN|socket hang/i.test(msg)) markDead(b)
      lastErr = e
    }
  }
  // 所有地址都坏：若全被冷却跳过，放宽一次，允许重试（避免永久不可用）
  if (!lastErr) {
    for (const b of alts) {
      try { return await apiOne(nas, b, apiPath, opts) } catch (e: any) { lastErr = e }
    }
  }
  throw lastErr || new Error('Ting Reader 所有地址均不可用')
}

export interface TingBook {
  id: string
  title: string
  author: string
  narrator: string
  cover: string
  chaptersCount: number
  description?: string
}

export interface TingChapter {
  id: string
  title: string
  durationSec: number
}

/** 搜索本地书库：/api/books?search= 直接返回数组 */
export async function searchBooks(nas: accounts.TingNas, baseUrl: string, keyword: string, page: number, pageSize = 20): Promise<{ list: TingBook[]; total: number; allPage: number }> {
  const offset = (page - 1) * pageSize
  // Ting Reader /api/books 无分页参数时返回全量；这里客户端切片模拟分页
  const data = await api(nas, baseUrl, `/api/books?search=${encodeURIComponent(keyword)}`)
  const all: any[] = Array.isArray(data) ? data : (data?.books || [])
  const total = all.length
  const slice = all.slice(offset, offset + pageSize)
  return {
    list: slice.map((b: any) => ({
      id: String(b.id ?? ''),
      title: String(b.title || ''),
      author: String(b.author || ''),
      narrator: String(b.narrator || ''),
      // 第三方封面多有防盗链，浏览器直连会空白；改走 lxserver 代理（服务端用 NAS 凭证绕防盗链）
      cover: b.cover_url ? `/api/music/audiobook/tingreader/cover?nasId=${encodeURIComponent(nas.id)}&path=${encodeURIComponent(String(b.cover_url))}` : '',
      chaptersCount: Number(b.chapter_count ?? b.chapters_count ?? 0) || 0,
      description: b.description ? String(b.description) : undefined,
    })),
    total,
    allPage: Math.max(1, Math.ceil(total / pageSize)),
  }
}

/** 章节列表：/api/books/{id}/chapters（分页拉取） */
export async function getChapters(nas: accounts.TingNas, baseUrl: string, bookId: string, page: number, pageSize = 100): Promise<{ chapters: TingChapter[]; total: number; allPage: number }> {
  const offset = (page - 1) * pageSize
  const data = await api(nas, baseUrl, `/api/books/${encodeURIComponent(bookId)}/chapters?offset=${offset}&limit=${pageSize}&order=asc`)
  const list: any[] = Array.isArray(data) ? data : (data?.chapters || [])
  const total = Number(data?.total) || list.length
  return {
    chapters: list.map((c: any) => ({
      id: String(c.id ?? ''),
      title: String(c.title || ''),
      durationSec: Number(c.duration) || 0,
    })),
    total,
    allPage: Math.max(1, Math.ceil(total / pageSize)),
  }
}

/** 书详情（封面/作者等）：/api/books/{id} */
export async function getBook(nas: accounts.TingNas, baseUrl: string, bookId: string): Promise<any> {
  return api(nas, baseUrl, `/api/books/${encodeURIComponent(bookId)}`)
}

// ---- 合集（series）-------------------------------------------------------
// Ting Reader 的合集接口带 /v1 前缀：GET /api/v1/series 返回数组，每项是
// { id, library_id, title, author, narrator, cover_url, description, books:[完整book] }。
// book 对象本身没有 series_id，归属只能反查 series.books。

export interface TingSeriesBook {
  id: string
  title: string
  author: string
  narrator: string
  cover: string
  description?: string
  chaptersCount: number
}

export interface TingSeries {
  id: string
  title: string
  author: string
  narrator: string
  cover: string
  description?: string
  books: TingSeriesBook[]
}

/** 把 Ting Reader 的 book 对象归一（封面走 lxserver 代理，绕防盗链） */
function normalizeTingBookObj(nas: accounts.TingNas, b: any): TingSeriesBook {
  return {
    id: String(b.id ?? ''),
    title: String(b.title || ''),
    author: String(b.author || ''),
    narrator: String(b.narrator || ''),
    cover: b.cover_url ? `/api/music/audiobook/tingreader/cover?nasId=${encodeURIComponent(nas.id)}&path=${encodeURIComponent(String(b.cover_url))}` : '',
    description: b.description ? String(b.description) : undefined,
    // series 内的 book 没有 chapter_count，留 0，点开/连播时再拉章节
    chaptersCount: Number(b.chapter_count ?? b.chapters_count ?? 0) || 0,
  }
}

/** GET /api/v1/series —— 全部合集（含 books 数组） */
export async function getSeriesList(nas: accounts.TingNas, baseUrl: string): Promise<TingSeries[]> {
  const data = await api(nas, baseUrl, '/api/v1/series')
  const arr: any[] = Array.isArray(data) ? data : (data?.series || [])
  return arr.map((s) => ({
    id: String(s.id ?? ''),
    title: String(s.title || ''),
    author: String(s.author || ''),
    narrator: String(s.narrator || ''),
    cover: s.cover_url ? `/api/music/audiobook/tingreader/cover?nasId=${encodeURIComponent(nas.id)}&path=${encodeURIComponent(String(s.cover_url))}` : '',
    description: s.description ? String(s.description) : undefined,
    books: (Array.isArray(s.books) ? s.books : []).map((b: any) => normalizeTingBookObj(nas, b)),
  }))
}

/** GET /api/v1/series/{id} —— 单个合集详情 */
export async function getSeries(nas: accounts.TingNas, baseUrl: string, seriesId: string): Promise<TingSeries | null> {
  const s = await api(nas, baseUrl, `/api/v1/series/${encodeURIComponent(seriesId)}`)
  if (!s || !s.id) return null
  return {
    id: String(s.id),
    title: String(s.title || ''),
    author: String(s.author || ''),
    narrator: String(s.narrator || ''),
    cover: s.cover_url ? `/api/music/audiobook/tingreader/cover?nasId=${encodeURIComponent(nas.id)}&path=${encodeURIComponent(String(s.cover_url))}` : '',
    description: s.description ? String(s.description) : undefined,
    books: (Array.isArray(s.books) ? s.books : []).map((b: any) => normalizeTingBookObj(nas, b)),
  }
}

/**
 * 拉一本书的全部章节：按 total 翻页，用 id 去重（正篇+番外 chapter_index 会重叠，
 * 上游同一章在不同 chapter_type 过滤下可能重复出现），以"本页不足 limit"提前结束。
 */
export async function getAllChapters(nas: accounts.TingNas, baseUrl: string, bookId: string, pageSize = 200): Promise<TingChapter[]> {
  const out: TingChapter[] = []
  const seen = new Set<string>()
  const first = await api(nas, baseUrl, `/api/books/${encodeURIComponent(bookId)}/chapters?offset=0&limit=${pageSize}&order=asc`)
  const list0: any[] = Array.isArray(first) ? first : (first?.chapters || [])
  const total = Number(first?.total) || list0.length
  const push = (arr: any[]) => {
    for (const c of arr) {
      const id = String(c.id ?? '')
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push({ id, title: String(c.title || ''), durationSec: Number(c.duration) || 0 })
    }
  }
  push(list0)
  // 计算还需几页；多取一页兜底（total 可能只算正篇）
  const pages = Math.ceil(total / pageSize) + 1
  for (let p = 1; p < pages; p++) {
    const data = await api(nas, baseUrl, `/api/books/${encodeURIComponent(bookId)}/chapters?offset=${p * pageSize}&limit=${pageSize}&order=asc`)
    const arr: any[] = Array.isArray(data) ? data : (data?.chapters || [])
    push(arr)
    if (arr.length < pageSize && p * pageSize >= total) break
  }
  return out
}

/** 生成音频直连 URL（带 token，浏览器直连） */
export async function streamUrl(nas: accounts.TingNas, baseUrl: string, chapterId: string, seekSec = 0): Promise<string> {
  const token = await ensureToken(nas, baseUrl)
  const u = `${baseUrl}/api/stream/${encodeURIComponent(chapterId)}?token=${encodeURIComponent(token)}`
  return seekSec > 0 ? `${u}&seek=${Math.floor(seekSec)}` : u
}

/** 封面代理 URL（带 token） */
export async function coverUrl(nas: accounts.TingNas, baseUrl: string, coverPath: string, bookId: string): Promise<string> {
  if (!coverPath) return ''
  const token = await ensureToken(nas, baseUrl)
  const lib = ''
  return `${baseUrl}/api/proxy/cover?path=${encodeURIComponent(coverPath)}&book_id=${encodeURIComponent(bookId)}${lib ? `&library_id=${encodeURIComponent(lib)}` : ''}&token=${encodeURIComponent(token)}`
}

/** 通用二进制请求（封面图），带 token，走地址回退 */
async function fetchBinary(nas: accounts.TingNas, baseUrl: string, apiPath: string, opts: any = {}): Promise<{ status: number; buffer: Buffer; contentType: string }> {
  const token = await ensureToken(nas, baseUrl)
  return new Promise((resolve, reject) => {
    try {
      const url = new URL(apiPath, baseUrl)
      const mod = url.protocol === 'https:' ? https : http
      const req = mod.request(url, {
        method: 'GET',
        headers: { 'User-Agent': UA, Authorization: `Bearer ${token}` },
        rejectUnauthorized: false,
        timeout: opts.timeoutMs || 15000,
      }, (res) => {
        if (res.statusCode === 401) { res.resume(); reject(new Error('cover 401')); return }
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(Buffer.from(c)))
        res.on('end', () => resolve({ status: res.statusCode || 0, buffer: Buffer.concat(chunks), contentType: String(res.headers['content-type'] || 'image/jpeg') }))
      })
      req.on('timeout', () => req.destroy(new Error('封面请求超时')))
      req.on('error', reject)
      req.end()
    } catch (e) { reject(e) }
  })
}

/** 服务端代理封面：用 NAS 凭证绕过第三方图床防盗链，返回图片 buffer */
export async function fetchCover(nas: accounts.TingNas, path: string): Promise<{ buffer: Buffer; contentType: string } | null> {
  // 内网优先：封面代理是从服务器去连 NAS，同机/同网段走内网最快最稳（公网入口下载第三方图可能超时）
  const alts = [nas.internalUrl, nas.publicUrl].filter(Boolean) as string[]
  for (const baseUrl of alts) {
    try {
      // 确保该地址有可用 token（401 时 ensureToken 内部不会重登，这里先取缓存或重登）
      let token = accounts.getCachedToken(tokenKey(nas, baseUrl))
      if (!token) { accounts.clearToken(tokenKey(nas, baseUrl)); token = await login(nas, baseUrl) }
      const proxyPath = `/api/proxy/cover?path=${encodeURIComponent(path)}&token=${encodeURIComponent(token)}`
      const r = await fetchBinary(nas, baseUrl, proxyPath)
      if (r.status === 200 && r.buffer.length > 0) return { buffer: r.buffer, contentType: r.contentType }
    } catch { /* 换下一个地址 */ }
  }
  return null
}

/** 连通性测试：health + 登录；返回哪条地址可用 */
export async function testConnection(nas: Pick<accounts.TingNas, 'username' | 'passwordEnc'>, baseUrl: string): Promise<{ ok: boolean; version?: string; message: string }> {
  try {
    const h = await requestJson(baseUrl, '/api/health')
    if (h.status !== 200) return { ok: false, message: `health 返回 ${h.status}` }
    const fake: accounts.TingNas = {
      id: 'test', name: '', internalUrl: baseUrl, publicUrl: '',
      username: nas.username, passwordEnc: nas.passwordEnc, addedAt: 0,
    }
    await login(fake, baseUrl)
    return { ok: true, version: h.body?.version, message: `连通正常${h.body?.version ? `（v${h.body.version}）` : ''}` }
  } catch (e: any) {
    return { ok: false, message: e?.message || '连通失败' }
  }
}
