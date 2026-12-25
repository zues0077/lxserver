import * as dns from 'dns'
import * as net from 'net'
import http from 'http'
import { getProxyAgent } from '../modules/utils/proxy.js'
import { encodeRequestUrl } from '../utils/urlEncode'
import { checkLiteralTarget, classifyAddress, createGuardedLookup } from './requestGuard'

/**
 * 封面图片代理与缓存（图片显示核心实现）
 *
 * 崩溃防护（本模块核心目标之一）：
 * - handleGetCoverArt / proxyCoverImage 全链路 try/catch，fetch 异常不会冒泡到事件循环导致 worker 崩溃。
 * - 缓存带容量上限（COVER_CACHE_MAX），避免长期运行 Buffer 堆积引发 OOM 崩溃。
 *
 * - 内存缓存：按图片 URL 缓存抓取到的字节。客户端刷新时会并发重抓几十张 QQ 封面，
 *   若每次都回源易被图片 CDN 限流导致大量 204（封面空白）。缓存后刷新直接命中，规避限流。
 * - 并发信号量：QQ 图片 CDN 对服务端并发抓取限流极严（12 并发约 9 张失败）。
 *   限制同时回源数量，让封面排队抓取，绝大多数能成功；失败再重试。
 * - 失败重试 + 过期降级：降低空白封面概率，回源彻底失败时仍返回过期缓存而非消失。
 */

const coverImageCache = new Map<string, { ts: number, buf: Buffer, ct: string }>()
const COVER_CACHE_TTL = 7 * 24 * 60 * 60 * 1000
const COVER_CACHE_MAX = 3000
/**
 * 内存封面上限按**字节**再兜一层。
 *
 * 只按条数（3000）限制是不够的：一条封面可能是 3KB 的小图，也可能是 600KB 的原图，
 * 3000 条最坏能占到 1.5GB —— 小内存盒子（NAS）上就是一次 OOM。
 * 真实占用按实际字节算，超出就按插入顺序淘汰最旧的条目。
 */
const COVER_CACHE_MAX_BYTES = 96 * 1024 * 1024
let coverCacheBytes = 0

/** 计算需要淘汰多少字节（纯函数，便于单测） */
export const coverCacheEvictCount = (
    sizes: Array<{ key: string; bytes: number }>,
    totalBytes: number,
    maxBytes: number,
): number => {
    if (totalBytes <= maxBytes) return 0
    let over = totalBytes - maxBytes
    let n = 0
    for (const item of sizes) {
        if (over <= 0) break
        over -= item.bytes
        n++
    }
    return n
}

function coverCacheSet(key: string, val: { ts: number, buf: Buffer, ct: string }) {
    const prev = coverImageCache.get(key)
    if (prev) coverCacheBytes -= prev.buf.length
    coverImageCache.set(key, val)
    coverCacheBytes += val.buf.length
    // 容量上限：超出时淘汰最旧条目，避免长期运行 Buffer 堆积导致 OOM 崩溃
    while (coverImageCache.size > COVER_CACHE_MAX) {
        const oldest = coverImageCache.keys().next().value
        if (oldest === undefined) break
        const drop = coverImageCache.get(oldest)
        coverImageCache.delete(oldest)
        if (drop) coverCacheBytes -= drop.buf.length
    }
    if (coverCacheBytes > COVER_CACHE_MAX_BYTES) {
        const evict = coverCacheEvictCount(
            [...coverImageCache.entries()].map(([k, v]) => ({ key: k, bytes: v.buf.length })),
            coverCacheBytes,
            COVER_CACHE_MAX_BYTES,
        )
        let n = evict
        for (const k of coverImageCache.keys()) {
            if (n-- <= 0) break
            const drop = coverImageCache.get(k)
            coverImageCache.delete(k)
            if (drop) coverCacheBytes -= drop.buf.length
        }
    }
}

// 并发信号量：限制同时回源抓取数量
const coverSem = { active: 0, max: 2, waiters: [] as Array<() => void> }
function coverAcquire(): Promise<void> {
    return new Promise<void>((resolve) => {
        if (coverSem.active < coverSem.max) {
            coverSem.active++
            resolve()
        } else {
            coverSem.waiters.push(resolve)
        }
    })
}
function coverRelease() {
    coverSem.active = Math.max(0, coverSem.active - 1)
    const next = coverSem.waiters.shift()
    if (next) {
        coverSem.active++
        next()
    }
}

/**
 * 尽力而为地按请求尺寸改写上游图片 URL（OpenSubsonic coverArtScaling）。
 *
 * 服务端没有 sharp（生产镜像 `npm install --omit=dev` 不会装它），无法真正缩放字节；
 * 但腾讯/网易的图片尺寸本来就编码在 URL 里，改写它就能拿到对应尺寸的图。
 * 无法识别的域名原样返回——客户端仍能正常显示，只是图更大。
 */
function applyImageSize(url: string, size: number): string {
    if (!url || !/^https?:\/\//.test(url) || !(size > 0)) return url
    const s = Math.max(16, Math.min(Math.floor(size), 1500))
    // 腾讯：.../T002R800x800M000<mid>.jpg
    if (/y\.gtimg\.cn\/.*\/T\d{3}R\d+x\d+M/.test(url)) {
        return url.replace(/(T\d{3}R)\d+x\d+(M)/, `$1${s}x${s}$2`)
    }
    // 网易：追加或替换 ?param=WxH
    if (/music\.126\.net/.test(url)) {
        const param = `${s}y${s}`
        if (/[?&]param=/.test(url)) return url.replace(/([?&]param=)[^&]*/, `$1${param}`)
        return url + (url.includes('?') ? '&' : '?') + `param=${param}`
    }
    return url
}

/**
 * 封面回源地址护栏（SSRF）。
 *
 * 背景：封面 URL 来自上游音乐接口（以及 subsonic 客户端传来的 coverArt 直链），
 * 服务端此前不做任何校验就去抓：`http://127.0.0.1:<port>/`、`http://<LAN_HOST>:9527/health`、
 * 云环境 `169.254.169.254` 都能被当成「封面」拉回来。复用的是自定义源出站护栏
 * （requestGuard.ts）的判定表，内网/保留网段口径与它保持一致。
 *
 * 三道关卡：
 *  1. 协议白名单：只放 http/https，`file://`、`gopher://` 之类一律拒；
 *  2. IP 字面量：Node 对字面量地址**不解析**（lookup 不会被调用），必须在请求前判；
 *  3. 域名解析结果：解析到内网同样拒（DNS rebinding 的常规形态）。
 * 重定向由本模块自己逐跳跟：每跳先过 resolveGuard，needle 路径还挂 guardedCoverLookup
 * 在建连当刻按解析结果再判一次。不能交给 needle 的 follow_max 自动跟跳——
 * Node 对 302 到 IP 字面量不会触发 lookup，那一跳会直接打进内网。
 */
const resolveGuard = async (rawUrl: string): Promise<{ ok: true, target?: URL } | { ok: false, reason: string }> => {
    let target: URL
    try {
        target = new URL(String(rawUrl))
    } catch {
        return { ok: false, reason: '非法 URL' }
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        return { ok: false, reason: `不支持的协议 ${target.protocol}` }
    }
    const literal = checkLiteralTarget(target.href)
    if (!literal.ok) return { ok: false, reason: `目标地址属于内网保留网段（${literal.reason}）` }
    const host = target.hostname.replace(/^\[|\]$/g, '')
    if (!host || net.isIP(host)) return { ok: true, target }
    let list: Array<{ address: string }>
    try {
        list = await dns.promises.lookup(host, { all: true })
    } catch {
        return { ok: false, reason: `域名解析失败 ${host}` }
    }
    for (const item of list) {
        const hit = classifyAddress(item.address)
        if (hit) return { ok: false, reason: `域名 ${host} 解析到内网/保留地址 ${item.address}（${hit}）` }
    }
    return { ok: true, target }
}

export const resolveCoverGuard = resolveGuard

/** needle 透传给 http.request 的 lookup：每次实际建连都按解析结果拦一次 */
const guardedCoverLookup = createGuardedLookup(() => true, '封面代理')

/** 重定向上限：needle 与原生 fetch 两条路径共用 */
const COVER_MAX_REDIRECTS = 3

/**
 * 代理并返回一张封面图片。
 * - 命中新鲜缓存直接返回（X-Cache: HIT）
 * - 否则经信号量限流回源抓取，失败重试 3 次
 * - 全部失败且有过期缓存则降级返回（X-Cache: STALE），否则返回 204
 * @param size 期望边长（px），>0 时对可识别的图片源改写尺寸
 */
export async function proxyCoverImage(res: http.ServerResponse, picUrl: string, size?: number) {
    // 尺寸作用在最终 URL 上，并按改写后的 URL 缓存（不同尺寸各自缓存一份）
    const finalUrl = size && size > 0 ? applyImageSize(picUrl, size) : picUrl
    const now = Date.now()
    const cached = coverImageCache.get(finalUrl)
    // 命中新鲜缓存直接返回，避免重复回源被图片 CDN 限流
    if (cached && now - cached.ts < COVER_CACHE_TTL) {
        res.writeHead(200, {
            'Content-Type': cached.ct,
            'Cache-Control': 'public, max-age=1800',
            'X-Cache': 'HIT',
        })
        return res.end(cached.buf)
    }

    // 回源前先判地址：内网/保留地址直接当「取不到」，不写缓存、不重试（重试只会重复被拒）
    const guard = await resolveGuard(finalUrl)
    if (!guard.ok) {
        console.warn('[封面代理] 已拦截非法封面地址:', finalUrl, guard.reason)
        if (cached) {
            if (res.destroyed || res.writableEnded) return
            res.writeHead(200, {
                'Content-Type': cached.ct,
                'Cache-Control': 'public, max-age=300',
                'X-Cache': 'STALE',
            })
            return res.end(cached.buf)
        }
        if (!res.headersSent && !res.destroyed) {
            res.writeHead(204)
            res.end()
        }
        return
    }

    // 封面代理属于「应用」类出站请求，走独立的 app 代理开关
    const appAgent = await getProxyAgent(picUrl, 'app')

    const doFetch = async (fetchUrl: string): Promise<{ buf: Buffer, ct: string } | null> => {
        if (res.destroyed || res.writableEnded) return null
        await coverAcquire()
        try {
            if (res.destroyed || res.writableEnded) return null

            // 开启 app 代理时改用 needle：原生 fetch 无法指定 agent。
            // follow_max: -1 关掉 needle 自动跟跳（0 仍会跟一跳），重定向自己逐跳 resolveGuard，
            // 否则 302 到 IP 字面量时 Node 不触发 lookup，会直接打进内网。
            if (appAgent) {
                const needle = (await import('needle')).default
                let currentUrl = fetchUrl
                let r: any = null
                for (let hop = 0; ; hop++) {
                    const hopGuard = await resolveGuard(currentUrl)
                    if (!hopGuard.ok) {
                        console.warn('[封面代理] 已拦截非法封面地址:', currentUrl, hopGuard.reason)
                        return null
                    }
                    r = await needle('get', encodeRequestUrl(currentUrl), null, {
                        agent: appAgent,
                        // 建连当刻按解析结果再拦一次（域名场景防 DNS rebinding）
                        lookup: guardedCoverLookup,
                        response_timeout: 20000,
                        follow_max: -1,
                        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' },
                    } as any)
                    const status: number = r?.statusCode || 0
                    const location = r?.headers?.location || ''
                    if (![301, 302, 303, 307, 308].includes(status) || !location) break
                    if (hop === COVER_MAX_REDIRECTS) return null
                    try {
                        currentUrl = new URL(location, currentUrl).toString()
                    } catch {
                        return null
                    }
                }
                const status: number = r?.statusCode || 0
                if (status < 200 || status >= 300) return null
                const buf = Buffer.isBuffer(r?.body) ? r.body : Buffer.from(r?.raw || [])
                if (buf.length === 0) return null
                const upstreamCt: string = r?.headers?.['content-type'] || ''
                const ct = upstreamCt.startsWith('image/') ? upstreamCt.split(';')[0].trim() : 'image/jpeg'
                return { buf, ct }
            }

            // 原生 fetch 不能指定 lookup，改为手工跟跳：每跳的目标地址都先过 resolveGuard
            // （尺寸回退时 doFetch 会用原始 picUrl 再取一次，那条路不经过上面那次预检，所以这里也判）
            const firstGuard = await resolveGuard(fetchUrl)
            if (!firstGuard.ok) {
                console.warn('[封面代理] 已拦截非法封面地址:', fetchUrl, firstGuard.reason)
                return null
            }
            let currentUrl = fetchUrl
            let imgResp: Response | null = null
            for (let hop = 0; hop <= COVER_MAX_REDIRECTS; hop++) {
                const controller = new AbortController()
                const timer = setTimeout(() => controller.abort(), 20000)
                try {
                    imgResp = await fetch(currentUrl, {
                        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' },
                        redirect: 'manual',
                        signal: controller.signal,
                    })
                } finally {
                    clearTimeout(timer)
                }
                const location = imgResp.headers.get('location') || ''
                if (![301, 302, 303, 307, 308].includes(imgResp.status) || !location) break
                // 3xx 的 body 不用，主动释放，避免连接被占住
                try { await imgResp.body?.cancel() } catch { /* 忽略 */ }
                if (hop === COVER_MAX_REDIRECTS) return null
                try {
                    currentUrl = new URL(location, currentUrl).toString()
                } catch {
                    return null
                }
                // 重定向后的最终地址再校验一次（302 到内网是这条链路最容易被利用的绕法）
                const hopGuard = await resolveGuard(currentUrl)
                if (!hopGuard.ok) {
                    console.warn('[封面代理] 已拦截重定向目标:', currentUrl, hopGuard.reason)
                    return null
                }
            }
            if (!imgResp || !imgResp.ok) return null
            const buf = Buffer.from(await imgResp.arrayBuffer())
            if (buf.length === 0) return null
            // 读取上游真实的 Content-Type，兼容 jpeg、png、webp 等格式
            const upstreamCt = imgResp.headers.get('content-type')
            const ct = (upstreamCt && upstreamCt.startsWith('image/')) ? upstreamCt.split(';')[0].trim() : 'image/jpeg'
            return { buf, ct }
        } catch (e) {
            console.error('[封面代理] 代理请求失败:', fetchUrl, (e as Error)?.message)
            return null
        } finally {
            coverRelease()
        }
    }

    // 失败重试两次（限流常有短暂性），降低空白封面概率
    let result: { buf: Buffer, ct: string } | null = null
    for (let attempt = 0; attempt < 3 && !result; attempt++) {
        if (res.destroyed || res.writableEnded) return
        if (attempt > 0) await new Promise(r => setTimeout(r, 800 * attempt))
        result = await doFetch(finalUrl)
    }

    // [回退] 改写尺寸后的 URL 未必被上游支持（实测腾讯对过小尺寸会返回空），
    // 此时改用原始 URL 再取一次，避免客户端要小图反而拿到空白封面
    if (!result && finalUrl !== picUrl) {
        for (let attempt = 0; attempt < 2 && !result; attempt++) {
            if (res.destroyed || res.writableEnded) return
            if (attempt > 0) await new Promise(r => setTimeout(r, 800 * attempt))
            result = await doFetch(picUrl)
        }
    }

    if (result) {
        coverCacheSet(finalUrl, { ts: Date.now(), buf: result.buf, ct: result.ct })
        if (res.destroyed || res.writableEnded) return
        res.writeHead(200, {
            'Content-Type': result.ct,
            'Cache-Control': 'public, max-age=1800',
        })
        return res.end(result.buf)
    }

    // 回源彻底失败：若有过期缓存，降级返回避免封面彻底消失
    if (cached) {
        if (res.destroyed || res.writableEnded) return
        res.writeHead(200, {
            'Content-Type': cached.ct,
            'Cache-Control': 'public, max-age=300',
            'X-Cache': 'STALE',
        })
        return res.end(cached.buf)
    }

    if (!res.headersSent && !res.destroyed) {
        res.writeHead(204)
        res.end()
    }
}
