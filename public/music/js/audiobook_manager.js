/**
 * 有声书栏目管理器（2026-12）。
 * 复用后端 /api/music/audiobook/* 聚合层；播放走播放器现有 updatePlaylist（取链复用 /api/music/url）。
 * 骨架参照 songlist_manager.js：IIFE 挂 window.AudiobookManager。
 */
(function () {
    'use strict'
    const API_BASE = '/api/music/audiobook'
    const SOURCE_LABELS = { kw: '酷我', bili: 'B站', wy: '网易云', mg: '咪咕', qq: 'QQ音乐', tingreader: 'Ting Reader', gateway: 'zues-ting' }
    // 平台会员文案：权限提示用，与后端 payLabel 对齐
    const PAY_LABELS = { kw: '酷我听书 VIP', wy: '网易云黑胶 VIP', mg: '咪咕会员', qq: 'QQ 听书会员 / 绿钻', tx: 'QQ 听书会员 / 绿钻' }
    const payLabelOf = (src, fallback) => fallback || PAY_LABELS[src] || '平台会员'
    // 动态源标签（/sources 同步过来，含网关子源 gateway:fanqie 等插件名）
    const sourceLabels = Object.assign({}, SOURCE_LABELS)
    const GATEWAY_LABEL = { fanqie: '番茄听书', qtfm: '蜻蜓FM', lrts: '懒人听书', lizhi: '荔枝FM', bookan: '博看听书', ximalaya: '喜马拉雅' }
    const sourceLabelOf = (src) => {
        const s = String(src || '')
        if (sourceLabels[s]) return sourceLabels[s]
        if (SOURCE_LABELS[s]) return SOURCE_LABELS[s]
        if (s.startsWith('gateway:')) return GATEWAY_LABEL[s.slice(8)] || s.slice(8)
        return ''
    }
    // 网关子源（gateway:fanqie 等）与裸 gateway 一样原生升序
    const isGatewaySrc = (src) => src === 'gateway' || String(src || '').startsWith('gateway:')
    // 统一默认封面（内嵌 SVG，无需额外文件）：封面缺失/加载失败时兜底（深色书卷风）
    const DEFAULT_COVER = 'data:image/svg+xml;utf8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400"><defs><linear' +
        'Gradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1b2a4a"/><stop offset="0.' +
        '55" stop-color="#243b6b"/><stop offset="1" stop-color="#3a2b5f"/></linearGradient><radialGradient id' +
        '="glow" cx="0.5" cy="0.42" r="0.6"><stop offset="0" stop-color="#ffd98a" stop-opacity="0.35"/><stop ' +
        'offset="1" stop-color="#ffd98a" stop-opacity="0"/></radialGradient><linearGradient id="gold" x1="0" ' +
        'y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe9b0"/><stop offset="0.5" stop-color="#f5c76a"/' +
        '><stop offset="1" stop-color="#d99a3c"/></linearGradient><linearGradient id="page" x1="0" y1="0" x2=' +
        '"0" y2="1"><stop offset="0" stop-color="#fffaf0"/><stop offset="1" stop-color="#f0e2c4"/></linearGra' +
        'dient></defs><rect width="400" height="400" fill="url(#bg)"/><rect width="400" height="400" fill="ur' +
        'l(#glow)"/><rect x="14" y="14" width="372" height="372" rx="20" fill="none" stroke="#f5c76a" stroke-' +
        'opacity="0.35" stroke-width="2"/><g fill="none" stroke="url(#gold)" stroke-linecap="round"><path d="' +
        'M150 128 a50 50 0 0 1 100 0" stroke-width="5" opacity="0.9"/><path d="M132 128 a68 68 0 0 1 136 0" s' +
        'troke-width="4" opacity="0.6"/><path d="M114 128 a86 86 0 0 1 172 0" stroke-width="3" opacity="0.35"' +
        '/></g><g><path d="M200 180 C170 163 130 165 96 181 L96 273 C130 257 170 257 200 275 Z" fill="url(#pa' +
        'ge)"/><path d="M200 180 C230 163 270 165 304 181 L304 273 C270 257 230 257 200 275 Z" fill="url(#pag' +
        'e)"/><path d="M200 180 L200 275" stroke="#d9b878" stroke-width="3"/><path d="M200 180 C170 163 130 1' +
        '65 96 181 L96 273 C130 257 170 257 200 275 Z" fill="none" stroke="#c99a4e" stroke-width="2"/><path d' +
        '="M200 180 C230 163 270 165 304 181 L304 273 C270 257 230 257 200 275 Z" fill="none" stroke="#c99a4e' +
        '" stroke-width="2"/><g stroke="#cdb68a" stroke-width="3" stroke-linecap="round" opacity="0.8"><path ' +
        'd="M112 201 h68"/><path d="M112 215 h60"/><path d="M112 229 h68"/><path d="M112 243 h48"/><path d="M' +
        '220 201 h68"/><path d="M228 215 h60"/><path d="M220 229 h68"/><path d="M228 243 h48"/></g></g><path ' +
        'd="M286 181 l0 70 l14 -12 l14 12 l0 -74 Z" fill="#e05a4a"/><text x="200" y="332" font-size="42" font' +
        '-family="sans-serif" font-weight="bold" fill="url(#gold)" text-anchor="middle" letter-spacing="8">有声' +
        '书</text><text x="200" y="360" font-size="14" font-family="sans-serif" fill="#cbb7e6" text-anchor="mi' +
        'ddle" letter-spacing="3" opacity="0.8">AUDIOBOOK</text></svg>'
    )
    // 封面加载失败兜底：裸外链先切同源白名单代理（C12），再失败切统一默认封面；
    // Ting Reader 不套默认图（用户自行去 Ting Reader 重新匹配/上传封面）
    function onCoverError(el, source) {
        if (!el) return
        if (source === 'tingreader') {
            el.onerror = null
            el.style.display = 'none'
            const ph = el.nextElementSibling
            if (ph) ph.style.display = 'flex'
            return
        }
        const raw = el.getAttribute('data-ab-cover') || el.src
        if (raw && /^https?:\/\//i.test(raw) && !el.dataset.abProxyTried) {
            el.dataset.abProxyTried = '1'
            el.onerror = function () { onCoverError(el, source) }
            el.src = '/api/music/audiobook/cover?u=' + encodeURIComponent(raw)
            return
        }
        if (el.src !== DEFAULT_COVER) { el.onerror = null; el.src = DEFAULT_COVER }
    }

    const state = {
        source: 'all',
        category: '', // 关键词分类；''=推荐（走 /recommend），与 viewMode 正交
        viewMode: 'recommend', // 'recommend' | 'keyword' | 'catalog'（真实分类树）
        wyBranch: 'book',      // 网易云双树：'book' 听书真实分类 | 'podcast' 播客分类
        kwBranch: 'book',      // 酷我双树：'book' 听书真实分类 | 'podcast' 播客分类
        nasId: '',
        nasList: [],
        books: [],
        detail: null,
        chapters: [],
        chapterOrder: 'asc', // asc=第一集在前，desc=最新在前
        page: 1,
        allPage: 1,
        total: 0,
        loadingMore: false,
        bookPage: 1,
        bookAllPage: 1,
        bookQuery: '',
        progress: null, // 服务端断点续播：{ chapterId:{position,duration,...} } + 最近章节
        series: null,   // Ting Reader 合集数据 {groups, orphans}
        sourceLabels: null,      // 能力位：源 id -> {account, anonymous, member}（只布尔，不带凭据）
        lockedSources: [],       // 未设账号且必须登录的源：不进主下拉，在折叠区留入口
        catalog: null,           // 真实分类树（/catalog）
        catalogPlatform: '',     // 当前选中的平台 source
        catalogNode: null,       // 当前选中的分类节点（或 null=平台下全部分类）
        catalogExpanded: false,  // 分类卡片是否展开全部组矩阵（默认收起）
        catalogGroup: '',        // 收起态下当前展开的一级组名（'' = 全部）
    }

    const $ = (id) => document.getElementById(id)
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
    const toast = (type, msg) => { if (typeof window.showToast === 'function') window.showToast(type, msg) }

    function currentSource() {
        const sel = $('ab-source-select')
        return sel ? sel.value : state.source
    }

    async function api(path, options) {
        const init = Object.assign({}, options || {}, { headers: authHeaders((options && options.headers) || {}) })
        const res = await fetch(API_BASE + path, init)
        if (!res.ok) {
            let detail = ''
            try { detail = (await res.json()).error || '' } catch (_) {}
            throw new Error(detail || `请求失败 ${res.status}`)
        }
        return res.json()
    }

    // 断点续播进度：未登录时后端返回 401，静默降级为不保存。带用户鉴权头（与 app.js 其他请求一致）
    function authHeaders(extra) {
        const auth = (typeof window.getUserAuthHeaders === 'function') ? window.getUserAuthHeaders() : {}
        return Object.assign({}, auth, extra || {})
    }

    async function apiProgress(payload) {
        const res = await fetch(API_BASE + '/progress', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(payload),
            credentials: 'same-origin',
        })
        if (!res.ok) return null
        return res.json().catch(() => null)
    }

    // 拉取管理员配置的 Ting Reader NAS 列表（需登录；脱敏视图不含密码）
    async function loadNasList() {
        try {
            const res = await fetch(`${API_BASE}/tingreader/nas`, { headers: authHeaders(), credentials: 'same-origin' })
            if (!res.ok) { state.nasList = []; return [] }
            const data = await res.json()
            state.nasList = (data && data.nas) || []
        } catch (_) { state.nasList = [] }
        const sel = $('ab-nas-select')
        if (sel) {
            sel.innerHTML = state.nasList.map((n) => `<option value="${esc(n.id)}">${esc(n.name || n.id)}</option>`).join('')
            if (state.nasList.length && !state.nasList.some((n) => n.id === state.nasId)) state.nasId = state.nasList[0].id
            sel.value = state.nasId
        }
        return state.nasList
    }

    function nasParam() {
        return currentSource() === 'tingreader' && state.nasId ? `&nasId=${encodeURIComponent(state.nasId)}` : ''
    }

    // 取链失败后在会话内回填该章状态（不重打上游、不改后端）
    // 章节 songInfo 无歌手、名多为「第X集」，跨书换源极易命中别书；上游失败就标单章不可用
    function markChapterFailed(meta, reason, code) {
        if (!meta || !meta.source || !meta.bookId || !meta.chapterId) return
        const bk = state.detail && state.detail.source === meta.source && String(state.detail.id) === String(meta.bookId)
            ? { chapters: state.chapters } : null
        const list = bk && bk.chapters
        if (!Array.isArray(list)) return
        const ch = list.find((c) => String(c.id) === String(meta.chapterId))
        if (!ch) return
        if (code === 'VIP_REQUIRED') {
            ch.permission = 'vip'
            ch.needPay = true
            ch.payLabel = ch.payLabel || payLabelOf(meta.source, null)
        } else {
            ch.permission = 'unavailable'
        }
        ch.failReason = String(reason || '').slice(0, 200)
        console.warn('[有声书] 单章取链失败，已回填状态:', meta.chapterId, ch.failReason, code || '')
        if (typeof renderChapters === 'function') renderChapters()
    }

    // 播放器 timeupdate 节流调用；上报当前章播放秒数（仅登录用户，后端鉴权）
    // G7-06：duration 可能是高码率短试听的流时长（388KB 片段 ≈ 24s），而 /detail 声明时长缺失。
    // 直接把流时长当分母上报，播到 95% 会被后端判「已播完」并清零断点。
    // 这里带 declaredSec（/detail 声明时长）和 isPreview，供后端做分母校正 / 门禁。
    function reportProgress(meta, position, duration, opts) {
        if (!meta || !meta.source || !meta.bookId || !meta.chapterId) return
        const declaredSec = opts && Number(opts.declaredSec) > 0 ? Math.floor(Number(opts.declaredSec)) : 0
        const isPreview = !!(opts && opts.isPreview)
        void apiProgress({
            source: meta.source, bookId: meta.bookId, title: meta.bookTitle,
            chapterId: meta.chapterId, chapterTitle: meta.chapterTitle,
            position: Math.floor(position), duration: Math.floor(duration),
            declaredSec,
            isPreview,
        })
    }

    let recommendLoaded = false
    const REC_CACHE_KEY = 'ab_recommend_all'
    // C5：缓存 key 含当前音源/NAS，避免切源或切 NAS 后命中旧书墙
    const recCacheKey = (category, nasId) => {
        const src = state.source || 'all'
        const nas = src === 'tingreader' ? (nasId || state.nasId || '') : ''
        const base = category ? `ab_recommend_cat_${category}` : REC_CACHE_KEY
        return `${base}_${src}${nas ? '_' + nas : ''}`
    }
    // 与后端 recommendCache / seriesCache 的 TTL 对齐（30 分钟）：书墙数据本就不常变，
    // 5 分钟太短会让「进有声书」频繁退化成等一轮上游（bili 那条尤其慢，实测 1~6s）。
    const REC_CACHE_TTL = 30 * 60 * 1000

    // 缓存放 localStorage 而不是 sessionStorage：sessionStorage 关标签页就丢，
    // 用户隔一会儿重新打开要重新等一遍。书墙数据 ~100KB，占 localStorage 无压力。
    function readRecCache(category, nasId) {
        try {
            const raw = localStorage.getItem(recCacheKey(category || '', nasId))
            if (!raw) return null
            const c = JSON.parse(raw)
            if (!c || Date.now() - c.at > REC_CACHE_TTL) return null
            return c.groups
        } catch (_) { return null }
    }
    function writeRecCache(groups, category, nasId) {
        try { localStorage.setItem(recCacheKey(category || '', nasId), JSON.stringify({ at: Date.now(), groups })) } catch (_) {}
    }

    /** 把四组推荐渲染成「网络 / 我的书库」两区书墙，返回 {flat, html}；flat 供 openDetail 按索引取书 */
    function renderAllGroups(groups, seriesData) {
        groups = groups || {}
        // C10：展示层按标题+来源去重（保留首个来源标签），不改上游
        const seenBooks = new Set()
        const dedupeBooks = (arr) => (arr || []).filter((b) => {
            const k = `${String(b.title || '').trim().toLowerCase()}|${b.sourceLabel || b.source || ''}`
            if (seenBooks.has(k)) return false
            seenBooks.add(k)
            return true
        })
        const interleave = (srcArr) => {
            const queues = srcArr.map((s) => dedupeBooks(groups[s]))
            const out = []
            let remaining = queues.reduce((n, q) => n + q.length, 0)
            while (remaining > 0) {
                for (const q of queues) {
                    if (q.length) { out.push(q.shift()); remaining-- }
                }
            }
            return out
        }
        const flat = []
        let html = ''
        // 网络区源：基础三家 + 网关子源（gateway:fanqie / gateway:qtfm …，由 /sources 填充）
        const onlineSources = Object.keys(groups).filter((s) => s !== 'tingreader')
        const online = interleave(onlineSources.length ? onlineSources : ['kw', 'bili', 'wy', 'gateway'])
        if (online.length) {
            html += `<div class="col-span-full flex items-center gap-2 mt-2 mb-1"><i class="fas fa-globe text-sky-400"></i><span class="text-sm font-semibold t-text-main">网络有声书</span><span class="text-xs t-text-muted">${online.length} 本</span></div>`
            for (const b of online) { html += bookCard(b, flat.length); flat.push(b) }
        }
        // Ting 区：有合集数据就按合集折叠分组，否则退回平铺（缓存秒显时用）
        if (seriesData && (seriesData.groups || []).length) {
            html += renderSeriesSection(seriesData, flat)
        } else {
            const ting = interleave(['tingreader'])
            if (ting.length) {
                html += `<div class="col-span-full flex items-center gap-2 mt-5 mb-1"><i class="fas fa-server text-emerald-400"></i><span class="text-sm font-semibold t-text-main">我的书库 · Ting Reader</span><span class="text-xs t-text-muted">${ting.length} 本</span></div>`
                for (const b of ting) { html += bookCard(b, flat.length); flat.push(b) }
            }
        }
        return { flat, html }
    }

    /** Ting Reader 区：按合集折叠渲染，每组头部带整组连播按钮；孤儿书放最后一组 */
    function renderSeriesSection(seriesData, flat) {
        const groups = seriesData.groups || []
        const orphans = seriesData.orphans || []
        const totalBooks = groups.reduce((n, g) => n + (g.books || []).length, 0) + orphans.length
        const NONEMPTY = groups.filter((g) => (g.books || []).length > 0)
        let html = `<div class="col-span-full flex items-center gap-2 mt-5 mb-1"><i class="fas fa-server text-emerald-400"></i><span class="text-sm font-semibold t-text-main">我的书库 · Ting Reader</span><span class="text-xs t-text-muted">${NONEMPTY.length} 个合集 · ${totalBooks} 本</span></div>`
        for (const g of NONEMPTY) {
            const title = g.title
            const books = g.books || []
            const badge = g.sourceLabel || ''
            const head = `<summary class="cursor-pointer flex items-center gap-2 py-2 px-1 hover:t-bg-main rounded">
                <i class="fas fa-chevron-right text-xs t-text-muted"></i>
                <span class="text-sm font-medium t-text-main">${esc(title)}</span>
                <span class="text-xs t-text-muted">${books.length} 本</span>
                ${badge ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-600/20 text-emerald-400">${esc(badge)}</span>` : ''}
                <button type="button" class="ml-auto text-[11px] px-2 py-1 rounded bg-emerald-600/80 text-white hover:bg-emerald-500" onclick="event.preventDefault();event.stopPropagation();window.AudiobookManager.playSeries('${esc(g.id)}')"><i class="fas fa-play mr-1"></i>连播整个合集</button>
            </summary>`
            const cards = books.map((b) => { const h = bookCard(b, flat.length); flat.push(b); return h }).join('')
            html += `<details class="col-span-full border-b border-white/5 pb-2 mb-1">${head}<div class="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-3 pt-2">${cards}</div></details>`
        }
        if (orphans.length) {
            const head = `<summary class="cursor-pointer flex items-center gap-2 py-2 px-1 hover:t-bg-main rounded">
                <i class="fas fa-chevron-right text-xs t-text-muted"></i>
                <span class="text-sm font-medium t-text-main">其他书籍（未分组）</span>
                <span class="text-xs t-text-muted">${orphans.length} 本</span>
            </summary>`
            const cards = orphans.map((b) => { const h = bookCard(b, flat.length); flat.push(b); return h }).join('')
            html += `<details class="col-span-full border-b border-white/5 pb-2 mb-1">${head}<div class="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-3 pt-2">${cards}</div></details>`
        }
        return html
    }

    /** 拉 Ting Reader 合集数据，用「网络区 + 合集折叠 Ting 区」重渲染书墙 */
    async function loadTingSeries(groups) {
        const grid = $('ab-book-grid')
        try {
            const data = await api('/tingreader/series')
            state.series = data
            const r = renderAllGroups(groups, data)
            state.books = r.flat
            if (grid) grid.innerHTML = r.html
        } catch (e) {
            // 合集接口失败不影响网络区：退回原平铺渲染（已在 loadRecommend 做过，这里保留现状）
            console.warn('Ting Reader 合集加载失败，沿用平铺书墙', e)
        }
    }

    async function init() {
        // 首屏并行：loadSources 只填下拉与能力位、loadRecommend 拉书墙、loadCatalog 预热分类树（SWR 命中秒显），
        // 三者无数据依赖；原先 await loadSources() → await loadRecommend() 串行会拖慢「加载中…」。
        loadSources()
        state.source = currentSource()
        renderCategories()
        loadCatalog()
        initAbCatalogScroll()
        await loadRecommend()
    }

    let abCatalogScrollRaf = 0
    function initAbCatalogScroll() {
        const list = $('ab-book-list')
        if (!list || list.dataset.abScrollBound === '1') return
        list.dataset.abScrollBound = '1'
        list.addEventListener('scroll', () => {
            if (abCatalogScrollRaf) return
            abCatalogScrollRaf = requestAnimationFrame(() => {
                abCatalogScrollRaf = 0
                const cat = $('ab-catalog')
                const mini = $('ab-catalog-mini')
                const label = $('ab-catalog-mini-label')
                if (!cat || !mini) return
                const collapsed = list.scrollTop > 35
                cat.classList.toggle('hidden', collapsed)
                cat.classList.toggle('flex', !collapsed)
                mini.classList.toggle('hidden', !collapsed)
                mini.classList.toggle('flex', collapsed)
                if (label && collapsed) label.textContent = state.catalogNode ? `当前分类：${state.catalogNode.name}` : '分类浏览'
            })
        }, { passive: true })
    }

    function expandAbCatalog() {
        const list = $('ab-book-list')
        const cat = $('ab-catalog')
        const mini = $('ab-catalog-mini')
        if (cat) { cat.classList.remove('hidden'); cat.classList.add('flex') }
        if (mini) { mini.classList.add('hidden'); mini.classList.remove('flex') }
        if (list) list.scrollTo({ top: 0, behavior: 'smooth' })
    }

    // 分类条：全部=通用四分类 + 真实分类入口；B站=10 个常用推荐分类 + 下方 5 组分类卡片（分组矩阵与酷我/QQ 一致）；
    // 其余单源=平台 App 原生分类树（平板抓包；网易云含听书与播客双树）
    const CATEGORY_TABS = ['', '有声小说', '评书', '儿童', '相声']
    const BILI_CATEGORY_TABS = ['', '广播剧', '评书', '相声', '悬疑', '玄幻仙侠', '科幻', '名著悦读', '儿童故事', '民间故事', '鬼故事']
    const CATALOG_TREE_KEY = 'ab_catalog_tree_v2'
    const CATALOG_SHELF_PREFIX = 'ab_catalog_shelf_'
    const CATALOG_CACHE_TTL = 30 * 60 * 1000
    function readAbCache(key) {
        try { const v = JSON.parse(localStorage.getItem(key) || 'null'); if (v && Date.now() - v.at < CATALOG_CACHE_TTL) return v.data } catch (_) {}
        return null
    }
    function writeAbCache(key, data) {
        try {
            if (Array.isArray(data) ? !data.length : !data) return
            localStorage.setItem(key, JSON.stringify({ at: Date.now(), data }))
        } catch (_) {}
    }

    function renderCategories() {
        const box = $('ab-categories')
        const catBox = $('ab-catalog')
        if (!box) return
        // B 方案：Ting Reader 是个人 NAS 书库，不套公共四分类；分类条整体隐藏
        const hide = currentSource() === 'tingreader'
        box.classList.toggle('hidden', hide)
        const curSrc = currentSource()
        const isAll = curSrc === 'all'
        const isBili = curSrc === 'bili'
        // 单源分类（酷我/咪咕/QQ音乐/网易云/B站）：源下拉已锁定平台，分类卡片常驻、平台按钮行隐藏
        const nativePlatform = isAll || curSrc === 'gateway' || String(curSrc).startsWith('gateway:') ? '' : curSrc
        const showCatalog = nativePlatform !== '' || (isAll && state.viewMode === 'catalog')
        if (nativePlatform) state.catalogPlatform = nativePlatform
        if (catBox) {
            catBox.classList.toggle('hidden', hide || !showCatalog)
            catBox.classList.toggle('flex', !hide && showCatalog)
        }
        if (showCatalog && !hide) {
            // B站同时保留一行精简推荐分类胶囊（10 个常用分类 + 热门），完整 5 组题材走下方分类卡片分组矩阵
            if (isBili) {
                const tabs = BILI_CATEGORY_TABS
                box.innerHTML = tabs.map((c) => {
                    const label = c === '' ? '热门' : c
                    const active = state.viewMode === 'keyword' && state.category === c
                    return `<button type="button" onclick="window.AudiobookManager.selectCategory('${esc(c)}')"
                        class="flex-shrink-0 px-3 py-1.5 rounded-lg text-xs md:text-sm whitespace-nowrap transition-colors ${active ? 'bg-emerald-500 text-white' : 't-bg-main t-text-muted hover:t-bg-page'}">${esc(label)}</button>`
                }).join('')
            } else {
                box.innerHTML = ''
            }
            renderCatalogTree()
            return
        }
        if (hide) return
        const tabs = CATEGORY_TABS
        box.innerHTML = tabs.map((c) => {
            const label = c === '' ? '热门' : c
            const active = state.viewMode === 'keyword' && state.category === c
            return `<button onclick="window.AudiobookManager.selectCategory('${esc(c)}')"
                class="flex-shrink-0 px-3 py-1.5 rounded-lg text-xs md:text-sm whitespace-nowrap transition-colors ${active ? 'bg-emerald-500 text-white' : 't-bg-main t-text-muted hover:t-bg-page'}">${esc(label)}</button>`
        }).join('') + (isAll ? `<button onclick="window.AudiobookManager.selectCategory('@catalog')"
            class="flex-shrink-0 px-3 py-1.5 rounded-lg text-xs md:text-sm whitespace-nowrap transition-colors ${state.viewMode === 'catalog' ? 'bg-blue-500 text-white' : 't-bg-page t-text-muted hover:t-bg-main'}">真实分类</button>` : '')
    }

    // 分类展平（纯函数便于契约测试）：
    // 1) 只按「分类 id」去重，绝不按名称删不同 id 的真实分类；
    // 2) 按钮名与组名相同也保留（组名只是文字导航，按钮才是真实分类入口）；
    // 3) 有 children 的父节点作分组名；无 children 的叶子若带 group 字段按 group 归组（QQ），
    //    完全无 group 的平级标签归入 '' 组（B站已由后端下发 group 字段归入 5 组，不再走 '' 平铺）；
    // 4) 同一 id 跨组重复挂载时优先放在非「热门推荐」的具体业务组（如「广播剧」）。
    function catalogNodesOf(platform) {
        const nodes = (platform && platform.nodes) || []
        const parentCandidates = []
        const loose = []
        for (const n of nodes) {
            if (!n) continue
            if (n.children && n.children.length) {
                const gn = n.name || '其他'
                for (const c of n.children) {
                    if (c && c.id) parentCandidates.push({ gn, item: c })
                }
            } else if (n.id) {
                loose.push(n)
            }
        }
        // 先排非「热门推荐」候选，保证同 id 优先落到具体业务组，同时保持其余相对顺序稳定
        const orderedCandidates = [
            ...parentCandidates.filter((x) => x.gn !== '热门推荐'),
            ...parentCandidates.filter((x) => x.gn === '热门推荐'),
        ]
        const byGroup = new Map()
        const order = []
        const seenIds = new Set()
        const ensureGroup = (gn) => {
            if (!byGroup.has(gn)) { byGroup.set(gn, []); order.push(gn) }
        }
        for (const { gn, item } of orderedCandidates) {
            if (seenIds.has(item.id)) continue
            seenIds.add(item.id)
            ensureGroup(gn)
            byGroup.get(gn).push({ ...item, group: gn })
        }
        // 保留原始父分组出现顺序（上面按优先级入 Map 后 order 顺序可能变了，重排一次）
        const firstSeenGroupOrder = []
        for (const { gn } of parentCandidates) {
            if (!firstSeenGroupOrder.includes(gn) && byGroup.has(gn)) firstSeenGroupOrder.push(gn)
        }
        const looseHasGroup = loose.some((n) => !!n.group)
        const looseOrder = []
        if (looseHasGroup) {
            for (const n of loose) {
                const gn = n.group || '其他'
                if (!looseOrder.includes(gn)) looseOrder.push(gn)
            }
        }
        const finalOrder = [...firstSeenGroupOrder]
        for (const gn of looseOrder) if (!finalOrder.includes(gn)) finalOrder.push(gn)
        for (const n of loose) {
            if (!n || !n.id || seenIds.has(n.id)) continue
            seenIds.add(n.id)
            const gn = looseHasGroup ? (n.group || '其他') : ''
            ensureGroup(gn)
            byGroup.get(gn).push({ ...n, group: gn })
        }
        // order 仅保留有效分组；无组名的 '' 组若有（B站）放在最前或最后不影响（每组独立渲染）
        const groups = [...new Set([...finalOrder, ...order])].filter((g) => (byGroup.get(g) || []).length > 0)
        if (byGroup.has('') && !groups.includes('')) groups.push('')
        const groupObjs = groups.map((name) => ({ name, items: byGroup.get(name) || [] }))
        return { groups, groupObjs, byGroup, all: groupObjs.reduce((acc, g) => acc.concat(g.items), []) }
    }

    function shortCatalogRankName(name) {
        const s = String(name || '').trim()
        const m = s.match(/^([^：:]{2,6})[：:](.+)$/)
        if (m) return m[1].trim()
        return s.replace(/^免费/, '')
    }

    const CATALOG_TAG_ACTIVE = 'background-color:#10b981;color:#ffffff;border-color:#10b981;font-weight:500;'
    const CATALOG_TAG_IDLE = ''
    const CATALOG_RESET_ACTIVE = 'background-color:#059669;color:#ffffff;border-color:#059669;font-weight:500;'
    const CATALOG_RESET_IDLE = 'background-color:rgba(16,185,129,0.10);color:#10b981;border-color:rgba(16,185,129,0.35);'

    function catalogTagHtml(id, label, activeId, title, isReset) {
        const style = isReset ? (activeId ? CATALOG_RESET_ACTIVE : CATALOG_RESET_IDLE) : (activeId ? CATALOG_TAG_ACTIVE : CATALOG_TAG_IDLE)
        const cls = isReset ? '' : (activeId ? '' : 't-bg-main t-text-main')
        return `<button type="button" onclick="window.AudiobookManager.selectCatalogNode('${esc(id)}')"
            class="flex-shrink-0 px-3 rounded-md text-[13px] whitespace-nowrap border t-border-main transition-colors ${cls}"
            style="height:30px;line-height:28px;max-width:100%;overflow:hidden;text-overflow:ellipsis;${style}"
            title="${esc(title || label)}">${esc(label)}</button>`
    }

    function toggleCatalogExpanded() {
        state.catalogExpanded = !state.catalogExpanded
        if (state.catalogExpanded) state.catalogGroup = ''
        renderCatalogTree()
    }

    function selectCatalogGroup(name) {
        if (!name) {
            state.catalogGroup = ''
            state.catalogExpanded = true
        } else {
            const collapsing = state.catalogGroup === name && !state.catalogExpanded
            state.catalogGroup = collapsing ? '' : name
            state.catalogExpanded = false
        }
        renderCatalogTree()
    }

    function renderCatalogTree() {
        const hBox = $('ab-catalog-head')
        const pBox = $('ab-catalog-platforms')
        const nBox = $('ab-catalog-nodes')
        if (!nBox) return
        if (hBox) hBox.innerHTML = ''
        const platforms = (state.catalog || []).filter((p) => (p.nodes || []).length)
        if (!platforms.length) {
            if (pBox) pBox.innerHTML = '<span class="text-xs t-text-muted">分类加载中…</span>'
            nBox.innerHTML = ''
            return
        }
        const isAll = currentSource() === 'all'
        // 平台按钮行只在「全部 + 真实分类」跨源浏览时显示；选中单源时隐藏，避免两个平台选择器打架
        if (!isAll) {
            if (pBox) { pBox.innerHTML = ''; pBox.style.display = 'none' }
        } else {
            if (!state.catalogPlatform || !platforms.some((p) => p.source === state.catalogPlatform)) state.catalogPlatform = platforms[0].source
            if (pBox) {
                pBox.style.display = 'flex'
                pBox.innerHTML = platforms.map((p) => `<button type="button" onclick="window.AudiobookManager.selectCatalogPlatform('${esc(p.source)}')"
                    class="px-3 py-1.5 rounded-lg text-xs whitespace-nowrap border transition-colors ${state.catalogPlatform === p.source ? 'bg-emerald-500 text-white border-emerald-500' : 't-bg-main t-text-main t-border-main'}">${esc(p.name)}</button>`).join('')
            }
        }
        const curSrc = isAll ? state.catalogPlatform : currentSource()
        const cur = platforms.find((p) => p.source === curSrc)
        let nodes = cur ? cur.nodes : []
        const isWy = curSrc === 'wy'
        const isKw = curSrc === 'kw'
        const isBili = curSrc === 'bili'
        const isMg = curSrc === 'mg'
        const activeId = state.catalogNode ? state.catalogNode.id : ''

        // 卡片头：标题 + 网易云「听书 | 播客」分段切换 + 右侧展开/收起
        if (hBox) {
            let left = ''
            if (isBili) {
                left = `<span class="text-sm font-semibold t-text-main">题材分类</span>
                    <span class="text-xs t-text-muted">（B站按关键词与时长/分区筛选）</span>`
            } else if (isMg) {
                left = `<span class="text-sm font-semibold t-text-main">榜单精选</span>
                    <span class="text-xs t-text-muted">咪咕提供的是榜单/专题，非题材分类</span>`
            } else {
                let seg = ''
        const hasPodcastBranch = nodes.some((n) => n.branch === 'podcast')
                if ((isWy || isKw) && hasPodcastBranch) {
                    const bookCnt = nodes.filter((n) => n.branch === 'book' || !n.branch).length
                    const podCnt = nodes.filter((n) => n.branch === 'podcast').length
                    const branch = isWy ? state.wyBranch : state.kwBranch
                    const setter = isWy ? 'setWyBranch' : 'setKwBranch'
                    seg = `<div class="inline-flex items-center gap-1 rounded-lg p-0.5 t-bg-page" style="padding:2px">
                        <button type="button" onclick="window.AudiobookManager.${setter}('book')"
                            class="px-3 py-1 rounded-md text-xs transition-colors ${branch === 'book' ? 'bg-emerald-500 text-white font-semibold' : 't-text-muted'}">听书 <span class="opacity-75">${bookCnt}</span></button>
                        <button type="button" onclick="window.AudiobookManager.${setter}('podcast')"
                            class="px-3 py-1 rounded-md text-xs transition-colors ${branch === 'podcast' ? 'bg-emerald-500 text-white font-semibold' : 't-text-muted'}">播客 <span class="opacity-75">${podCnt}</span></button>
                    </div>`
                }
                left = `<span class="text-sm font-semibold t-text-main">分类浏览</span>${seg}`
            }
            // 方案 A：B站与酷我/QQ/网易云共用「展开全部 ▾ / 收起 ▴」入口
            const right = isMg
                ? `<button type="button" onclick="window.AudiobookManager.selectCatalogNode('')" class="px-2.5 py-1 rounded-md text-xs border t-border-main t-text-main">重置为推荐</button>`
                : `<button type="button" onclick="window.AudiobookManager.toggleCatalogExpanded()" class="flex-shrink-0 whitespace-nowrap px-2.5 py-1 rounded-md text-xs border t-border-main t-text-main">${state.catalogExpanded ? '收起 ▴' : '展开全部 ▾'}</button>`
            hBox.innerHTML = `<div class="flex items-center gap-3 flex-wrap min-w-0">${left}</div>${right}`
        }

        if (isWy) nodes = nodes.filter((n) => !n.branch || n.branch === state.wyBranch)
        if (isKw) nodes = nodes.filter((n) => !n.branch || n.branch === state.kwBranch)

        // 咪咕：榜单短名胶囊条（悬停看全称），无一级组行
        if (isMg) {
            nBox.innerHTML = `<div class="flex items-center gap-2 overflow-x-auto hide-scrollbar pt-1">
                ${catalogTagHtml('', '热门推荐', activeId === '', '', true)}
                ${nodes.filter((n) => n.name && !/^\(榜单 \d+\)$/.test(n.name.trim())).map((n) => catalogTagHtml(n.id, shortCatalogRankName(n.name), activeId === n.id, n.name, false)).join('')}
            </div>
            <div class="text-xs t-text-muted mt-2">提示：胶囊显示简短榜名，鼠标悬停可见完整标题。</div>`
            return
        }

        const { groupObjs } = catalogNodesOf({ nodes })

        // 方案 A：B站 / 网易云 / 酷我 / QQ音乐统一走「组名胶囊行 + 左侧组名 & 右侧按钮矩阵」
        const namedGroups = groupObjs.filter((g) => g.name)
        const showAllLabel = isBili ? '展开全部' : '全部'
        let html = `<div class="flex items-center gap-2 overflow-x-auto hide-scrollbar py-1.5">
            <button type="button" onclick="window.AudiobookManager.selectCatalogGroup('')"
                class="flex-shrink-0 whitespace-nowrap px-3.5 py-1 rounded-full text-[13px] border transition-colors ${state.catalogGroup === '' && state.catalogExpanded ? 'bg-emerald-500 text-white border-emerald-500 font-medium' : 't-bg-main t-text-main t-border-main'}" style="${state.catalogGroup === '' && state.catalogExpanded ? CATALOG_TAG_ACTIVE : ''}">${showAllLabel}</button>
            ${namedGroups.map((g) => {
                const on = state.catalogGroup === g.name && !state.catalogExpanded
                return `<button type="button" onclick="window.AudiobookManager.selectCatalogGroup('${esc(g.name)}')"
                    class="flex-shrink-0 whitespace-nowrap px-3.5 py-1 rounded-full text-[13px] border transition-colors t-text-main ${on ? '' : 't-bg-main t-border-main'}" style="${on ? CATALOG_TAG_ACTIVE : 'border-color:rgba(107,114,128,0.25)'}">${esc(g.name)}</button>`
            }).join('')}
        </div>`

        let visibleGroups = []
        if (state.catalogExpanded) visibleGroups = state.catalogGroup ? namedGroups.filter((g) => g.name === state.catalogGroup) : namedGroups
        else if (state.catalogGroup) visibleGroups = namedGroups.filter((g) => g.name === state.catalogGroup)
        else if (state.catalogNode) visibleGroups = namedGroups.filter((g) => g.items.some((n) => n.id === activeId)).slice(0, 2)
        else if (isBili) visibleGroups = namedGroups
        else visibleGroups = namedGroups

        // G5-1：按 title+sourceLabel 去重（热门 176→164、qq:192 217→199），
        // 避免同一分类在不同组重复挂载导致双高亮；保留首个具体业务组条目。
        // 互审修正：key 带 group，允许「同名不同组」保留（如酷我两个「国学经典」），
        // 只消掉同一组内的重复挂载。
        const dedupVisibleGroups = []
        const seenTitleId = new Set()
        for (const g of visibleGroups) {
            const items = []
            for (const n of g.items) {
                const key = `${curSrc}|${g.name}|${n.name || ''}|${sourceLabelOf(curSrc)}`
                if (seenTitleId.has(key)) continue
                seenTitleId.add(key)
                items.push(n)
            }
            if (items.length) dedupVisibleGroups.push({ ...g, items })
        }
        visibleGroups = dedupVisibleGroups

        if (visibleGroups.length) {
            html += `<div class="pt-2 border-t t-border-main" style="display:flex;flex-direction:column;gap:10px">
                <div class="flex items-center gap-3 flex-wrap">
                    ${catalogTagHtml('', '全部分类', activeId === '', '重置为平台推荐书墙', true)}
                    ${state.catalogNode ? `<span class="text-xs t-text-muted truncate min-w-0">当前已选：<b class="text-emerald-500">${esc(state.catalogNode.name)}</b></span>` : ''}
                </div>`
            for (const g of visibleGroups) {
                html += `<div class="grid items-start gap-3" style="grid-template-columns:84px minmax(0,1fr)">
                    <div class="text-xs font-semibold t-text-muted truncate min-w-0" style="line-height:30px" title="${esc(g.name)}">${esc(g.name)}</div>
                    <div class="flex flex-wrap gap-2 min-w-0">${g.items.map((n) => catalogTagHtml(n.id, n.name, activeId === n.id, `${g.name} · ${n.name}`, false)).join('')}</div>
                </div>`
            }
            html += `</div>`
        }
        nBox.innerHTML = html
    }

    async function loadCatalog() {
        // stale-while-revalidate：先用本地缓存秒显树，再异步拉新覆盖
        const cached = readAbCache(CATALOG_TREE_KEY)
        if (cached && !state.catalog) { state.catalog = cached; renderCatalogTree() }
        try {
            const data = await api('/catalog')
            if (data?.platforms?.length) {
                state.catalog = data.platforms
                writeAbCache(CATALOG_TREE_KEY, data.platforms)
            }
        } catch (_) {}
        renderCatalogTree()
    }

    function currentCatalogNode() {
        const platforms = (state.catalog || []).filter((p) => (p.nodes || []).length)
        const curSrc = currentSource() === 'all' ? state.catalogPlatform : currentSource()
        const cur = platforms.find((p) => p.source === curSrc) || platforms[0]
        if (!cur) return null
        const native = !['all', 'bili', 'tingreader', 'gateway'].includes(currentSource()) && !String(currentSource()).startsWith('gateway:')
        // 单源原生分类：未选节点时显示该平台热门推荐，不静默落首节点；全部分类视图同理
        return { platform: cur, node: state.catalogNode || null, native }
    }

    function renderCatalogShelves(shelves) {
        const grid = $('ab-book-grid')
        const empty = $('ab-empty')
        const flat = []
        let html = ''
        // C10：分类书单跨 shelf 展示层去重（按 id + 标题/来源），保留首个来源标签
        const seen = new Set()
        for (const s of (shelves || [])) {
            const books = (s.books || []).filter((b) => {
                const k = `${b.id}|${String(b.title || '').trim().toLowerCase()}|${b.sourceLabel || b.source || ''}`
                if (seen.has(k)) return false
                seen.add(k)
                return true
            })
            if (!books.length) continue
            html += `<div class="col-span-full flex items-center gap-2 mt-3 mb-1"><span class="text-sm font-semibold t-text-main">${esc(s.title)}</span><span class="text-xs t-text-muted">${books.length} 本</span></div>`
            for (const b of books) { html += bookCard(b, flat.length); flat.push(b) }
        }
        state.books = flat
        state.bookAllPage = 1
        recommendLoaded = true
        if (flat.length) {
            if (grid) grid.innerHTML = html
            if (empty) { empty.classList.add('hidden'); empty.classList.remove('flex') }
        } else {
            const label = state.catalogNode ? state.catalogNode.name : '当前'
            if (grid) grid.innerHTML = `<div class="col-span-full py-12 px-6 rounded-xl border border-dashed t-border-main text-center">
                <div class="text-3xl mb-2 opacity-50">📚</div>
                <div class="text-sm t-text-main mb-1">「${esc(label)}」分类下暂无书籍</div>
                <div class="text-xs t-text-muted">可点击上方「全部分类」或换个分类看看</div>
            </div>`
            if (empty) { empty.classList.add('hidden'); empty.classList.remove('flex') }
        }
    }

    async function selectCatalogPlatform(source) {
        if (state.catalogPlatform === source && state.catalogNode !== undefined) return
        state.catalogPlatform = source
        state.catalogNode = null
        state.wyBranch = 'book'
        state.kwBranch = 'book'
        state.catalogGroup = ''
        state.catalogExpanded = false
        renderCatalogTree()
        await loadCatalogShelf()
    }

    function setWyBranch(branch) {
        if (branch !== 'book' && branch !== 'podcast') return
        state.wyBranch = branch
        state.catalogNode = null
        state.catalogGroup = ''
        state.catalogExpanded = false
        renderCatalogTree()
        loadCatalogShelf()
    }

    function setKwBranch(branch) {
        if (branch !== 'book' && branch !== 'podcast') return
        state.kwBranch = branch
        state.catalogNode = null
        state.catalogGroup = ''
        state.catalogExpanded = false
        renderCatalogTree()
        loadCatalogShelf()
    }

    async function selectCatalogNode(nodeId) {
        const platforms = (state.catalog || []).filter((p) => (p.nodes || []).length)
        const curSrc = currentSource() === 'all' ? state.catalogPlatform : currentSource()
        const cur = platforms.find((p) => p.source === curSrc)
        const nodes = cur ? (cur.nodes || []).filter((n) =>
            (curSrc !== 'wy' || n.branch === state.wyBranch) &&
            (curSrc !== 'kw' || !nodesHasBranch(cur.nodes) || !n.branch || n.branch === state.kwBranch)) : []
        const { all } = catalogNodesOf({ nodes })
        state.catalogNode = nodeId ? (all.find((n) => n.id === nodeId) || null) : null
        if (!state.catalogNode) { state.catalogGroup = ''; state.catalogExpanded = false }
        renderCatalogTree()
        await loadCatalogShelf()
    }

    function nodesHasBranch(list) {
        return (list || []).some((n) => n.branch === 'podcast')
    }

    async function loadCatalogShelf() {
        const grid = $('ab-book-grid')
        const empty = $('ab-empty')
        if (empty) { empty.classList.add('hidden'); empty.classList.remove('flex') }
        const sel = currentCatalogNode()
        // G8-6：「全部分类」= 当前平台的推荐书墙，不再静默落首节点
        if (!sel || !sel.node) {
            state.viewMode = 'recommend'
            state.category = ''
            const shown = await loadRecommend()
            if (sel && sel.native && state.source !== 'bili' && shown) {
                const only = shown[sel.platform.source]
                if (only && only.length) renderCatalogShelves([{ title: `${sourceLabelOf(sel.platform.source) || sel.platform.name}热门推荐`, books: only }])
            }
            return
        }
        const key = CATALOG_SHELF_PREFIX + sel.platform.source + '_' + sel.node.id
        const cached = readAbCache(key)
        if (cached && cached.length) renderCatalogShelves(cached)
        else if (grid) grid.innerHTML = '<div class="col-span-full p-8 text-center t-text-muted">加载中…</div>'
        try {
            const data = await api(`/catalog/shelf?source=${encodeURIComponent(sel.platform.source)}&node=${encodeURIComponent(sel.node.id)}`)
            if (data?.shelves?.length) writeAbCache(key, data.shelves)
            renderCatalogShelves(data?.shelves || [])
        } catch (e) {
            if (!cached && grid) grid.innerHTML = `<div class="col-span-full p-8 text-center text-red-500">分类书单加载失败：${esc(e.message || e)}</div>`
        }
    }

    async function selectCategory(category) {
        const isBili = currentSource() === 'bili'
        const tabs = isBili ? BILI_CATEGORY_TABS : CATEGORY_TABS
        if (category === '@catalog') {
            if (!isBili && currentSource() !== 'all') return
            state.viewMode = 'catalog'
            state.category = '' // 关键：@catalog 不是关键词分类，清空以免 /category-recommend 400
            state.catalogNode = null
            closeDetail()
            const searchInput = $('ab-search-input')
            if (searchInput) searchInput.value = ''
            const nasSel = $('ab-nas-select')
            if (state.source !== 'tingreader' && nasSel) nasSel.classList.add('hidden')
            await loadCatalog()
            renderCategories()
            await loadCatalogShelf()
            return
        }
        if (!tabs.includes(category)) return
        state.viewMode = 'keyword'
        state.category = category
        closeDetail()
        const searchInput = $('ab-search-input')
        if (searchInput) searchInput.value = ''
        renderCategories()
        const nasSel = $('ab-nas-select')
        if (state.source !== 'tingreader' && nasSel) nasSel.classList.add('hidden')
        await loadRecommend()
    }

    // 动态来源下拉：/sources 会给基础源 + 网关 /sources 展开的 gateway:<plugin>（番茄听书/蜻蜓FM…）
    async function loadSources() {
        const sel = $('ab-source-select')
        if (!sel) return
        try {
            const data = await api('/sources')
            const list = (data && data.sources) || []
            state.sourceCaps = (data && data.capabilities) || {}
            if (!list.length) return
            // 按账号状态分组：匿名可用(A类)照常显示；必须登录(B类)不进主下拉，
            // 但在账号页保留可见条目与一键登录入口（不静默消失）。
            const isLocked = (s) => {
                const cap = state.sourceCaps[s] || state.sourceCaps[s === 'qq' ? 'tx' : s]
                return !!(cap && cap.account === false && cap.anonymous === false)
            }
            const visible = list.filter((s) => !isLocked(s))
            state.lockedSources = list.filter(isLocked)
            const lockedNote = $('ab-account-locked')
            if (lockedNote && lockedNote.dataset.lockKind !== 'expired' && lockedNote.dataset.lockKind !== 'bind') {
                if (state.lockedSources.length) {
                    lockedNote.classList.remove('hidden')
                    lockedNote.textContent = `${state.lockedSources.length} 个有声书源需要绑定平台账号后使用`
                } else {
                    lockedNote.classList.add('hidden')
                }
            }
            // 下拉里不放网关代号：zues-ting·番茄听书 对用户没意义，直接显示插件名（番茄听书/荔枝FM…），
            // 与酷我、B站平级；代号只留在 URL 的 source 参数里（gateway:fanqie）。
            const cur = sel.value
            const opts = ['<option value="all">全部</option>']
            const extraVals = []
            for (const s of visible) {
                if (s === 'gateway') continue // 裸 gateway 由下面的子源替代；拿不到插件列表时才显示
                const isGw = typeof s === 'string' && s.startsWith('gateway:')
                const label = isGw ? (GATEWAY_LABEL[s.slice(8)] || s.slice(8)) : sourceLabelOf(s)
                if (isGw) extraVals.push(s)
                opts.push(`<option value="${esc(s)}">${esc(label || s)}</option>`)
            }
            if (!extraVals.length && visible.includes('gateway')) {
                // 网关不可达/无子源：保留原来的 zues-ting 选项
                opts.push('<option value="gateway">zues-ting</option>')
            }
            sel.innerHTML = opts.join('')
            if (cur) sel.value = [...sel.options].some((o) => o.value === cur) ? cur : 'all'
        } catch (_) { /* 保留 HTML 里的静态选项 */ }
    }

    async function loadRecommend() {
        const grid = $('ab-book-grid')
        const empty = $('ab-empty')
        if (empty) { empty.classList.add('hidden'); empty.classList.remove('flex') }
        state.bookQuery = ''
        // 分类视图（关键词搜索）：调 /category-recommend，结构同 groups，按源过滤后渲染
        // 切分类时直接显示加载中、等新数据一次渲染，不做缓存秒显——否则会先闪旧内容再跳成新内容。
        // 缓存仍保留：接口失败时兜底，且缓存只按 category 存完整 groups（全部/单源共用），
        // 命中时仅当该源有数据才用，避免旧缓存把空书墙钉住。
        // B 方案：Ting Reader 不走分类条，分类视图只服务公共源，不带 nasId。
        if (state.viewMode === 'keyword' && state.category) {
            const shownOf = (groups) => state.source === 'all' ? groups
                : Object.keys(groups).filter((s) => s === state.source || s.startsWith(state.source + ':')).reduce((o, s) => (o[s] = groups[s], o), {})
            const cached = readRecCache(state.category)
            if (grid) grid.innerHTML = '<div class="col-span-full p-8 text-center t-text-muted">加载中…</div>'
            try {
                const url = `/category-recommend?category=${encodeURIComponent(state.category)}${state.source === 'bili' ? '&source=bili' : ''}`
                const groups = (await api(url)).groups || {}
                writeRecCache(groups, state.category)
                const r = renderAllGroups(shownOf(groups))
                state.books = r.flat
                state.bookAllPage = 1
                recommendLoaded = true
                if (grid) grid.innerHTML = r.html
                if (empty && !r.flat.length) { grid.innerHTML = ''; empty.classList.remove('hidden'); empty.classList.add('flex') }
                return
            } catch (e) {
                const r = cached ? renderAllGroups(shownOf(cached)) : null
                if (r && r.flat.length) {
                    state.books = r.flat
                    state.bookAllPage = 1
                    recommendLoaded = true
                    if (grid) grid.innerHTML = r.html
                } else if (grid) {
                    grid.innerHTML = '<div class="col-span-full p-8 text-center t-text-muted">分类加载失败，试试搜索书名</div>'
                }
                return
            }
        }
        // Ting Reader 单源视图：直接列出整个 NAS 书库（分页）
        if (state.source === 'tingreader') {
            if (grid) grid.innerHTML = '<div class="col-span-full p-8 text-center t-text-muted">请先在上方选择 Ting Reader NAS 或稍候…</div>'
            if (!state.nasId) return
            state.bookPage = 1
            await loadBookPage(1, false)
            return
        }
        // 「全部」视图：先用上次缓存秒显，再后台拉新数据覆盖（刷新不再白等）
        if (state.source === 'all') {
            const cached = readRecCache('')
            if (cached) {
                const r = renderAllGroups(cached)
                state.books = r.flat
                recommendLoaded = true
                if (grid) grid.innerHTML = r.html
            }
        }
        if (!recommendLoaded && grid) grid.innerHTML = '<div class="col-span-full p-8 text-center t-text-muted">加载中…</div>'
        try {
            // all=两区融合（网络 / TingReader）；单源=只看这一家
            const recommendSource = state.source === 'all' ? 'all' : state.source
            const data = await api(`/recommend?source=${recommendSource}`)
            let flat = []
            let html = ''
            if (state.source === 'all') {
                const groups = data.groups || {}
                writeRecCache(groups, '') // 存一份，下次刷新可秒显
                const r = renderAllGroups(groups)
                flat = r.flat
                html = r.html
            } else {
                flat = (data.list || []).slice()
                html = flat.map((b, i) => bookCard(b, i)).join('')
            }
            state.books = flat
            state.bookAllPage = 1
            recommendLoaded = true
            if (grid) grid.innerHTML = html
            if (empty && !flat.length) {
                grid.innerHTML = ''
                empty.classList.remove('hidden'); empty.classList.add('flex')
            }
            // 「全部」视图：网络区秒显后，异步把 Ting 区换成合集折叠分组
            if (state.source === 'all') loadTingSeries(data.groups || {})
            return { source: recommendSource, list: flat }
        } catch (e) {
            if (grid) grid.innerHTML = '<div class="col-span-full p-8 text-center t-text-muted">推荐加载失败，试试搜索书名</div>'
            return null
        }
    }

    /** 拉取书库某一页并渲染；append=false 覆盖，true 追加。listType='library'|'search'  */
    async function loadBookPage(page, append, query) {
        const grid = $('ab-book-grid')
        const empty = $('ab-empty')
        const q = query === undefined ? state.bookQuery : query
        try {
            const data = await api(`/search?source=tingreader&name=${encodeURIComponent(q || '')}&page=${page}${nasParam()}`)
            const books = data.list || []
            state.bookAllPage = data.allPage || 1
            state.bookPage = page
            if (append) state.books = state.books.concat(books)
            else state.books = books.slice()
            let html = state.books.map((b, i) => bookCard(b, i)).join('')
            if (page < state.bookAllPage) {
                html += `<div class="col-span-full p-4 text-center"><button onclick="window.AudiobookManager.loadMoreBooks()" class="px-4 py-2 text-sm t-bg-main border t-border-main rounded-lg t-text-main hover:t-bg-page"><i class="fas fa-chevron-down mr-1"></i>加载更多（已显示 ${state.books.length} / ${data.total || '?'} 本）</button></div>`
            } else if (state.books.length) {
                html += `<div class="col-span-full p-4 text-center text-xs t-text-muted">已显示全部 ${state.books.length} 本</div>`
            }
            if (grid) grid.innerHTML = html
            if (empty) {
                if (state.books.length) { empty.classList.add('hidden'); empty.classList.remove('flex') }
                else { empty.classList.remove('hidden'); empty.classList.add('flex') }
            }
        } catch (e) {
            if (!append && grid) grid.innerHTML = `<div class="col-span-full p-8 text-center t-text-muted">加载书库失败：${esc(e.message || e)}</div>`
            toast('error', '加载失败：' + (e.message || e))
        }
    }

    async function loadMoreBooks() {
        if (state.bookPage >= state.bookAllPage) return
        await loadBookPage(state.bookPage + 1, true)
    }

    async function changeSource() {
        state.source = currentSource()
        closeDetail()
        const searchInput = $('ab-search-input')
        if (searchInput) searchInput.value = ''
        // 切源统一回「热门」：@catalog 是平台独立树，不属于任何单个音源；
        state.viewMode = 'recommend'
        state.category = ''
        state.catalogPlatform = ''
        state.catalogNode = null
        state.wyBranch = 'book'
        state.kwBranch = 'book'
        state.catalogGroup = ''
        state.catalogExpanded = false
        renderCategories()
        const nativePlatform = !['all', 'tingreader', 'gateway'].includes(state.source) && !String(state.source).startsWith('gateway:')
        if (nativePlatform) {
            await loadCatalog()
            if (state.source === 'bili') {
                // B站未选具体题材标签时仍展示原热门推荐；选了标签后走 loadCatalogShelf → biliShelf
                renderCategories()
                loadRecommend()
            } else {
                await loadCatalogShelf()
            }
            return
        }
        const nasSel = $('ab-nas-select')
        if (state.source === 'tingreader') {
            if (nasSel) nasSel.classList.remove('hidden')
            const list = await loadNasList()
            if (!list.length) {
                toast('warning', '还没有配置 Ting Reader NAS，请先在后台管理添加')
            }
        } else {
            if (nasSel) nasSel.classList.add('hidden')
        }
        loadRecommend()
    }

    function changeNas() {
        const sel = $('ab-nas-select')
        state.nasId = sel ? sel.value : ''
        closeDetail()
        const searchInput = $('ab-search-input')
        if (searchInput) searchInput.value = ''
        // G7-01：切 NAS 清掉上一台书库的搜索词与页码，避免把旧查询带到新 NAS
        state.bookQuery = ''
        state.bookPage = 1
        loadRecommend()
    }

    async function search() {
        const input = $('ab-search-input')
        const name = input ? input.value.trim() : ''
        const source = currentSource()
        state.source = source
        // 搜索与分类互斥：搜索走全文，清空分类高亮
        if (state.viewMode !== 'recommend' || state.category) { state.viewMode = 'recommend'; state.category = ''; renderCategories() }
        // Ting Reader 走书库分页（空词=全部）；搜索词仅作过滤，不再是关键词推荐
        if (source === 'tingreader') {
            state.bookQuery = name
            state.bookPage = 1
            if (!state.nasId) { toast('warning', '请先选择 Ting Reader NAS'); return }
            await loadBookPage(1, false, name)
            return
        }
        if (source === 'all') {
            toast('info', '想在全部里搜索，请先选一个具体来源（酷我/B站/网易云/Ting Reader/番茄听书/蜻蜓FM）')
            return
        }
        if (!name) { loadRecommend(); return }
        const grid = $('ab-book-grid')
        const empty = $('ab-empty')
        try {
            const data = await api(`/search?source=${encodeURIComponent(source)}&name=${encodeURIComponent(name)}&page=1`)
            state.books = data.list || []
            state.bookAllPage = 1
            if (grid) {
                grid.innerHTML = state.books.map((b, i) => bookCard(b, i)).join('')
            }
            if (empty) {
                if (state.books.length) { empty.classList.add('hidden'); empty.classList.remove('flex') }
                else { empty.classList.remove('hidden'); empty.classList.add('flex') }
            }
        } catch (e) {
            toast('error', '有声书搜索失败：' + (e.message || e))
        }
    }

    function formatTotalDurationShort(book) {
        if (book.durationText) return book.durationText
        let sec = Number(book.totalDurationSec || 0)
        if (!sec && book.source === 'bili') sec = chapterSecText(book.duration)
        if (!sec || sec < 60) return ''
        if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))}分钟`
        const h = sec / 3600
        return `${(Number.isInteger(h) || h >= 10) ? Math.round(h) : h.toFixed(1).replace(/\.0$/, '')}小时`
    }

    function chapterSecText(raw) {
        const parts = String(raw || '').split(':').map(Number)
        if (!parts.length || parts.some((n) => !Number.isFinite(n))) return 0
        return parts.reduce((acc, n) => acc * 60 + n, 0)
    }

    function bookBadgeText(book) {
        // 只有核实的真实集数才显示「N集」，不再把搜索阶段假 1 集显示出来；未知集数改显总时长（如「78小时」）
        const n = Number(book.chaptersCount || 0)
        if (n > 1 || (n === 1 && book.chaptersKnown !== false && book.source !== 'bili')) return `${n}集`
        return formatTotalDurationShort(book)
    }

    function bookCard(book, index) {
        const isTing = book.source === 'tingreader'
        const coverHtml = isTing
            // Ting Reader：失败显示耳机占位，不套默认封面（用户自行去 Ting Reader 重新匹配/上传）
            ? `<img src="${esc(book.cover)}" class="w-full aspect-square object-cover rounded-lg t-bg-main" loading="lazy" onerror="window.AudiobookManager.onCoverError(this,'tingreader')">`
              + `<div class="w-full aspect-square rounded-lg t-bg-main items-center justify-center" style="display:none;position:absolute;inset:0"><i class="fas fa-headphones-alt text-3xl t-text-muted opacity-40"></i></div>`
            // 网络书：失败切统一默认封面
            : `<img src="${esc(book.cover || DEFAULT_COVER)}" data-ab-cover="${esc(book.cover || '')}" class="w-full aspect-square object-cover rounded-lg t-bg-main" loading="lazy" onerror="window.AudiobookManager.onCoverError(this,'${esc(book.source)}')">`
        const cover = coverHtml
        const label = book.sourceLabel || sourceLabelOf(book.source)
        const labelHtml = label
            ? `<span class="absolute top-1 left-1 bg-emerald-600/85 text-white text-[10px] px-1.5 py-0.5 rounded max-w-[70%] truncate">${esc(label)}</span>`
            : ''
        // C1：只做「同书多版本/同源」角标，不自动合并搜索结果
        const versionHtml = book.versions && book.versions > 1
            ? `<span class="absolute top-1 right-1 bg-sky-600/85 text-white text-[10px] px-1.5 py-0.5 rounded" title="存在多个版本/同源书">多版本</span>`
            : ''
        const badge = bookBadgeText(book)
        return `
            <div class="cursor-pointer group" data-ab-book-id="${esc(book.id || '')}" onclick="window.AudiobookManager.openDetail(${index})">
                <div class="relative">${cover}
                    ${labelHtml}
                    ${versionHtml}
                    ${badge ? `<span data-ab-badge-for="${esc(book.id || '')}" class="absolute bottom-1 right-1 bg-black/60 text-white text-[10px] px-1.5 py-0.5 rounded">${esc(badge)}</span>` : ''}
                </div>
                                <p class="mt-1.5 text-xs md:text-sm font-medium line-clamp-2 min-h-[2.5rem] leading-snug group-hover:text-emerald-500" title="${esc(book.title)}">${esc(book.title)}</p>
                <p class="text-[11px] t-text-muted truncate min-w-0" title="${esc(book.author || sourceLabelOf(book.source))}">${esc(book.author || sourceLabelOf(book.source))}</p>
            </div>`
    }

    async function openDetail(index) {
        const book = state.books[index]
        if (!book) return
        const panel = $('ab-detail-panel')
        if (panel) panel.classList.remove('hidden')
        $('ab-detail-title').textContent = book.title || ''
        $('ab-detail-author').textContent = book.author || sourceLabelOf(book.source)
        $('ab-detail-author').title = book.author || sourceLabelOf(book.source)
        const initCount = Number(book.chaptersCount || 0) > 1 ? `共 ${book.chaptersCount} 集` : (formatTotalDurationShort(book) || '')
        $('ab-detail-count').textContent = initCount
        const offlineBtn = $('ab-offline-cache')
        if (offlineBtn) offlineBtn.classList.toggle('hidden', !offlineAllowed(book.source) || OFFLINE_SINGLE_ONLY.has(book.source))
        const cover = $('ab-detail-cover')
        if (cover) {
            cover.onerror = function () { onCoverError(this, book.source) }
            cover.setAttribute('data-ab-cover', book.cover || '')
            cover.src = book.cover || (book.source === 'tingreader' ? '' : DEFAULT_COVER)
            cover.style.display = ''
        }
        const listEl = $('ab-chapter-list')
        if (listEl) listEl.innerHTML = '<div class="p-8 text-center t-text-muted">加载章节中…</div>'
        const slowTimer = setTimeout(() => {
            if (listEl) listEl.innerHTML = '<div class="p-8 text-center t-text-muted"><i class="fas fa-spinner fa-spin mr-2"></i>目录较长，正在拉取，最长约 180s…</div>'
        }, 3000)
        try {
            const data = await api(`/detail?source=${encodeURIComponent(book.source)}&id=${encodeURIComponent(book.id)}&page=1${nasParam()}`)
            clearTimeout(slowTimer)
            state.detail = data.book || book
            state.chapters = data.chapters || []
            state.chapterOrder = 'asc'
            state.page = 1
            state.allPage = data.allPage || 1
            state.total = data.total || state.chapters.length
            const sortLabel = $('ab-sort-label')
            if (sortLabel) sortLabel.textContent = '正序'
            const hasPay = state.chapters.some((c) => chapterPermission(c) === 'vip')
            const payNote = $('ab-detail-paynote')
            if (payNote) {
                payNote.classList.toggle('hidden', !hasPay)
                if (hasPay) payNote.textContent = `本源部分章节需 ${payLabelOf(state.chapters[0]?.source || book.source)}，点击锁定章节可前往账号页绑定；平台看广告权益需在各平台 App 内领取，不支持代领有声书会员`
            }
            const realTotal = Number(data.book?.chaptersCount || data.total || state.chapters.length || 0)
            if (realTotal > 1 || book.source !== 'bili') {
                $('ab-detail-count').textContent = realTotal ? `共 ${realTotal} 集` : ''
            } else {
                $('ab-detail-count').textContent = data.book?.durationText || formatTotalDurationShort(book) || ''
            }
            // 把详情核实到的真实集数回填到已展示卡片角标（替换原时长占位）
            const detailCount = Number(data.book?.chaptersCount || data.total || 0)
            if (detailCount > 1) {
                book.chaptersCount = detailCount
                book.chaptersKnown = true
                document.querySelectorAll(`[data-ab-badge-for="${String(book.id || '').replace(/["\\]/g, '')}"]`).forEach((el) => { el.textContent = `${detailCount}集` })
            }
            await loadProgress()
            await refreshOfflineChapters()
            renderChapters()
        } catch (e) {
            if (listEl) listEl.innerHTML = `<div class="p-8 text-center text-red-500">加载失败：${esc(e.message || e)}</div>`
        }
    }

    // 拉取本书进度；未登录(401)时降级：不显示续播角标
    async function loadProgress() {
        state.progress = null
        const book = state.detail
        if (!book) return
        try {
            const res = await fetch(`${API_BASE}/progress?source=${encodeURIComponent(book.source)}&bookId=${encodeURIComponent(book.id)}`, { headers: authHeaders(), credentials: 'same-origin' })
            if (res.status === 401) { state.loggedIn = false; return }
            state.loggedIn = true
            if (res.ok) {
                const data = await res.json()
                state.progress = data && data.book ? data.book : null
            }
        } catch (_) { /* 进度加载失败不影响阅读 */ }
        renderContinueButton()
    }

    // 播放页独立打开时用当前曲目信息补拉进度（未登录静默降级）
    async function ensureProgress(meta) {
        if (!meta || !meta.source || !meta.bookId) return
        if (!state.detail || String(state.detail.id) !== String(meta.bookId)) {
            state.detail = { source: meta.source, id: String(meta.bookId), title: meta.bookTitle || '' }
        }
        await loadProgress()
    }

    function fmtSeconds(sec) {
        sec = Math.max(0, Math.floor(sec || 0))
        const m = Math.floor(sec / 60), s = sec % 60
        return `${m}:${String(s).padStart(2, '0')}`
    }

    // 「继续播放：〈上次章名〉」主按钮（Ting Reader 风格）
    function renderContinueButton() {
        const btn = $('ab-continue-btn')
        if (!btn) return
        const p = state.progress
        if (!p || !p.chapterId || !(p.position > 0) || !(p.duration > 0)) {
            btn.classList.add('hidden')
            return
        }
        // 只在已加载章节里找；分页未加载到的章节暂时不显示按钮
        const idx = state.chapters.findIndex((c) => String(c.id) === String(p.chapterId))
        if (idx < 0) { btn.classList.add('hidden'); return }
        btn.innerHTML = `<i class="fas fa-play-circle mr-1"></i>继续播放：${esc(p.chapterTitle || '上次章节')}（${fmtSeconds(p.position)}）`
        btn.classList.remove('hidden')
    }

    function orderedIndices() {
        const idx = state.chapters.map((_, i) => i)
        // kw 上游原生「最新在前」倒序；bili / wy / tingreader / gateway 原生升序（最早在前）。
        // bili 实测（2026-12-16）：
        //   多P  video  → player/pagelist 的 page 字段 1,2,3…（正序）
        //   合集 season → seasons_archives_list 按合集内手动序（多为正序）
        //   系列 series → x/series/archives 已改 sort=asc（最早在前）
        // 所以以前把 bili 归到「上游倒序」是错的：asc 时会 reverse 成「最后一集在前」。
        // 统一规则：asc=第一集在前，desc=最新在前。
        // G8-7：章序按当前详情的真实来源判断，@catalog 下 state.source='all' 不再误反转
        const ascending = state.chapterOrder === 'asc'
        const src = (state.detail && state.detail.source) || state.source
        // 数组当前排列：bili/wy/tingreader/gateway 是升序，kw 是降序；要让展示顺序 == 目标顺序，必要时整体反转
        const needsReverse = (isGatewaySrc(src) || src === 'bili' || src === 'wy' || src === 'tingreader') ? !ascending : ascending
        return needsReverse ? idx.reverse() : idx
    }

    /** 统一章节权限：兼容旧的 needPay / permission 两种字段 */
    function chapterPermission(c) {
        if (!c) return 'free'
        if (c.permission === 'vip' || c.permission === 'preview' || c.permission === 'unavailable') return c.permission
        if (c.needPay) return 'vip'
        return 'free'
    }

    function payLabelOfChapter(c) {
        const src = c && c.source ? c.source : (state.detail && state.detail.source) || state.source || ''
        return payLabelOf(src, c && c.payLabel)
    }

    /** B11 尾巴：3 分钟低频刷新能力位（只读布尔，不打上游），确保重登/失效后提示更新 */
    let lastCapsAt = 0
    async function refreshCapabilitiesThrottled(force) {
        if (!force && Date.now() - lastCapsAt < 3 * 60 * 1000) return
        lastCapsAt = Date.now()
        try {
            const data = await api('/sources')
            if (data && data.capabilities) {
                state.sourceCaps = data.capabilities
                renderSources && renderSources()
            }
        } catch (_) {}
    }

    /** 会员受限提示：先判账号失效（需重登），再判会员/权益不足；不承诺会员覆盖单购专辑 */
    function payNotice(c) {
        const cap = state.sourceCaps && (state.sourceCaps[c.source] || state.sourceCaps[state.detail?.source] || state.sourceCaps[state.source])
        const expired = cap && cap.expired
        const healthStatus = cap && cap.account ? (cap.health === true && !expired) : null
        const bound = cap && cap.account && cap.member
        const msg = expired || healthStatus === false
            ? `平台账号登录态已失效，请重新导入/扫码后再试「${payLabelOfChapter(c)}」权益`
            : bound
                ? `该章节需「${payLabelOfChapter(c)}」或单独购买，当前账号权益可能不含本专辑`
                : `该章节需「${payLabelOfChapter(c)}」，可在平台账号页绑定会员账号后播放`
        // 酷我 cyp 账（听书会员 30 分钟 × 50 次/天）已按业务域接入按需领取：
        // 提示按「按需·听书(cyp)」开关动态显示，不再无条件说「不支持代领」。
        const kwCypTip = (c.source === 'kw' || state.detail?.source === 'kw' || state.source === 'kw')
            ? '；可在「平台账号 → 免费畅听 · 酷我」开启「按需·听书(cyp)」，听书章节权益不足时自动领取 30 分钟'
            : '；平台看广告权益需在各平台 App 内领取，不支持代领有声书会员'
        toast('warning', msg + kwCypTip)
        // B11 尾巴：低频节流刷新能力位，避免重登/失效后一直用旧状态
        refreshCapabilitiesThrottled()
        const btn = $('ab-account-locked')
        if (btn) {
            btn.classList.remove('hidden')
            btn.dataset.lockKind = (expired || healthStatus === false) ? 'expired' : 'bind'
            btn.textContent = (expired || healthStatus === false) ? '去平台账号页重登' : '去平台账号页绑定'
        }
    }

    function renderChapters() {
        const listEl = $('ab-chapter-list')
        if (!listEl) return
        if (!state.chapters.length) { listEl.innerHTML = '<div class="p-8 text-center t-text-muted">暂无章节</div>'; return }
        const indices = orderedIndices()
        let html = indices.map((idx, i) => {
            const c = state.chapters[idx]
            const perm = chapterPermission(c)
            const pay = perm !== 'free'
            const chProg = state.progress && state.progress.chapters && state.progress.chapters[String(c.id)]
            let badge = ''
            // G8-7：优先用 /detail 声明时长作分母；流时长常为 0 或与实际章节不符，避免误标「已播完」
            const declaredSec = durationToSec(c.durationSec || c.duration)
            const denom = declaredSec > 0 ? declaredSec : (chProg && chProg.duration > 0 ? chProg.duration : 0)
            if (chProg && denom > 0 && chProg.position > 0) {
                const pct = Math.min(100, Math.round(chProg.position / denom * 100))
                badge = pct >= 95
                    ? '<span class="text-[10px] text-emerald-500 ml-1">已播完</span>'
                    : `<span class="text-[10px] text-emerald-500 ml-1">${pct}% · ${fmtSeconds(chProg.position)}</span>`
            }
            const label = perm === 'vip' ? `需${payLabelOfChapter(c)}` : perm === 'preview' ? '试听片段' : '暂不可用'
            const offlineBadge = state.offlineChapters && state.offlineChapters.has(String(c.id))
                ? '<span class="text-[10px] text-emerald-500 ml-1" title="已离线缓存到服务器">已缓存</span>' : ''
            const offlineBtn = (!pay && state.detail && offlineAllowed(state.detail.source))
                ? `<button type="button" onclick="event.preventDefault();event.stopPropagation();window.AudiobookManager.cacheOfflineChapter(${idx})" title="离线缓存本集" class="px-1.5 text-xs text-sky-500 hover:text-sky-400"><i class="fas fa-download"></i></button>` : ''
            return `
            <div class="flex items-center gap-3 px-2 py-2.5 border-b t-border-main ${pay ? 'opacity-60' : 'cursor-pointer hover:t-bg-main'}"
                 ${pay ? '' : `onclick="window.AudiobookManager.playChapter(${idx})"`}>
                <span class="w-6 flex-shrink-0 text-center t-text-muted text-xs">${pay ? '<i class="fas fa-lock"></i>' : i + 1}</span>
                <span class="flex-1 min-w-0 text-sm truncate" title="${esc(c.title)}">${esc(c.title)}</span>
                <span class="inline-flex flex-shrink-0 items-center whitespace-nowrap">${badge}${offlineBadge}</span>
                ${c.duration ? `<span class="text-xs t-text-muted flex-shrink-0 whitespace-nowrap">${esc(c.duration)}</span>` : ''}
                ${offlineBtn}
                ${pay ? `<span class="text-[11px] text-amber-500 flex-shrink-0 whitespace-nowrap" title="${esc(label)}">${esc(perm === 'vip' ? '需会员' : perm === 'preview' ? '试听' : '暂不可用')}</span>` : '<i class="fas fa-play text-xs t-text-muted ml-1 flex-shrink-0"></i>'}
            </div>`
        }).join('')
        // 网易云大部头默认只取第一页，底部提供「加载更多」逐页追加（天然低频、不触发上游限流）
        if (state.page < state.allPage) {
            html += `<div class="p-4 text-center">
                <button onclick="window.AudiobookManager.loadMore()"
                    class="px-4 py-2 text-sm t-bg-main border t-border-main rounded-lg t-text-main hover:t-bg-page">
                    <i class="fas fa-chevron-down mr-1"></i>加载更多（已显示 ${state.chapters.length} / ${state.total} 集）
                </button></div>`
        } else if (state.total > state.chapters.length) {
            html += `<div class="p-4 text-center text-xs t-text-muted">已显示全部 ${state.chapters.length} 集</div>`
        }
        listEl.innerHTML = html
    }

    async function loadMore() {
        if (state.loadingMore || state.page >= state.allPage) return
        const book = state.detail
        if (!book) return
        const next = state.page + 1
        state.loadingMore = true
        const listEl = $('ab-chapter-list')
        const btn = listEl && listEl.querySelector('button')
        if (btn) btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i>加载中…'
        try {
            const data = await api(`/detail?source=${encodeURIComponent(book.source)}&id=${encodeURIComponent(book.id)}&page=${next}${nasParam()}`)
            const more = data.chapters || []
            if (more.length) state.chapters = state.chapters.concat(more)
            state.page = next
            state.allPage = data.allPage || state.allPage
            state.total = data.total || state.total
            renderChapters()
            renderContinueButton()
        } catch (e) {
            toast('error', '加载更多失败：' + (e.message || e))
            renderChapters()
        } finally {
            state.loadingMore = false
        }
    }

    function toggleOrder() {
        state.chapterOrder = state.chapterOrder === 'asc' ? 'desc' : 'asc'
        const label = $('ab-sort-label')
        if (label) label.textContent = state.chapterOrder === 'asc' ? '正序' : '倒序'
        const btn = $('ab-sort-order')
        if (btn) btn.title = state.chapterOrder === 'asc' ? '当前：第一集在前，点击改为最新在前' : '当前：最新在前，点击改为第一集在前'
        renderChapters()
        const listEl = $('ab-chapter-list')
        if (listEl) listEl.scrollTop = 0
    }

    /** 构造整本书可播章节列表（按展示顺序），每项带 _abProgress；返回 {list, indexOf(chapterIdx)} */
    function buildPlayableChapters() {
        const book = state.detail || {}
        const gwSrc = String(book.source || state.source)
        const isGw = gwSrc === 'gateway' || gwSrc.startsWith('gateway:')
        const list = orderedIndices().map((i) => state.chapters[i]).filter((c) => chapterPermission(c) === 'free').map((c) => ({
            ...c.songInfo,
            source: c.source || state.source,
            // C7/C8：仅增诊断字段；Ting _abProgress.chapterId 保留裸 UUID 与老进度文件一致，
            // 取链用 _tingChapterId+_tingNasId，进度键已含 nasId 隔离，不做统一迁移。
            _abProgress: {
                source: book.source || state.source,
                bookId: String(book.id || ''),
                bookTitle: book.title || '',
                chapterId: String(c.id || ''),
                chapterTitle: c.title || '',
                cover: book.cover || '',
                nasId: state.nasId || c.songInfo?.nasId || '',
                ...(isGw ? { plugin: gwSrc.startsWith('gateway:') ? gwSrc.slice(8) : 'gateway', sourceLabel: book.sourceLabel || sourceLabelOf(gwSrc) } : {}),
            },
        }))
        return list
    }

    function playChapter(index, resumeAt) {
        const chapter = state.chapters[index]
        if (!chapter) return
        const perm = chapterPermission(chapter)
        if (perm === 'vip') { payNotice(chapter); return }
        if (perm === 'unavailable') { toast('warning', '该章节暂不可用，请试试其他有声书源'); return }
        // 点单集 = 整本书入列表、从这集开始播（符合听书习惯：点第3集就从第3集一路听下去）。
        // 用 _abProgress.chapterId 定位该集在可播列表中的位置作为 startIndex，前后集都能切。
        const list = buildPlayableChapters()
        if (!list.length) { toast('error', '没有可播放的章节'); return }
        const targetId = String(chapter.id || '')
        let startIndex = list.findIndex((s) => String(s._abProgress && s._abProgress.chapterId) === targetId)
        if (startIndex < 0) startIndex = 0
        const song = list[startIndex]
        // 断点续播：命中上次秒数则随本次 updatePlaylist 一并交给播放器的 loadedmetadata 定位逻辑
        if (typeof resumeAt === 'number' && resumeAt > 0) {
            window._resumeInfo = { time: resumeAt, song }
        }
        if (typeof window.updatePlaylist === 'function') {
            window.updatePlaylist(list, startIndex, 'audiobook', true)
        } else {
            toast('error', '播放器未就绪')
        }
    }

    // 「继续播放」主按钮：定位到上次章节并续播到上次秒数，无二次确认
    function continuePlay() {
        const p = state.progress
        if (!p || !p.chapterId) { toast('warning', '暂无续播记录'); return }
        const idx = state.chapters.findIndex((c) => String(c.id) === String(p.chapterId))
        if (idx < 0) { toast('warning', '上次章节尚未加载，请点「加载更多」后再试'); return }
        const ch = state.chapters[idx]
        if (chapterPermission(ch) === 'vip') { payNotice(ch); return }
        if (chapterPermission(ch) === 'unavailable') { toast('warning', '上次章节暂不可用，请试试其他有声书源'); return }
        playChapter(idx, p.position || 0)
    }

    function playAll() {
        const playable = buildPlayableChapters()
        if (!playable.length) { toast('warning', '没有可播放的免费章节'); return }
        if (typeof window.updatePlaylist === 'function') {
            window.updatePlaylist(playable, 0, 'audiobook', true)
            toast('success', `开始连播 ${playable.length} 集`)
        }
    }

    /** 合集整组连播：一次拉齐合集内所有书的所有章节，按合集书序+章序入队 */
    async function playSeries(seriesId) {
        if (!seriesId) return
        toast('info', '正在加载合集章节…')
        try {
            const data = await api(`/tingreader/series/chapters?id=${encodeURIComponent(seriesId)}`)
            let list = data.list || []
            if (!list.length) { toast('warning', '该合集没有可播放的章节'); return }
            // 正序=合集书序+上游章序；倒序=整体反转（与单书 toggleOrder 语义一致）
            if (state.chapterOrder === 'desc') list = list.slice().reverse()
            // 按 nasId:chapterId 去重兜底，避免 updatePlaylist 的 id 去重误伤跨书章节
            const seen = new Set()
            list = list.filter((s) => {
                const key = `${s.nasId || ''}:${s._abProgress && s._abProgress.chapterId || s.id || ''}`
                if (seen.has(key)) return false
                seen.add(key); return true
            })
            if (typeof window.updatePlaylist === 'function') {
                const books = data.books || []
                window.updatePlaylist(list, 0, 'audiobook', true)
                toast('success', `连播《${books[0]?.title || '合集'}》等 ${books.length} 本，共 ${list.length} 集`)
            } else {
                toast('error', '播放器未就绪')
            }
        } catch (e) {
            toast('error', '合集连播失败：' + (e.message || e))
        }
    }

    function closeDetail() {
        const panel = $('ab-detail-panel')
        if (panel) panel.classList.add('hidden')
        state.detail = null
        state.chapters = []
        state.progress = null
        const btn = $('ab-continue-btn')
        if (btn) btn.classList.add('hidden')
    }

    // 从播放页「选集」直达：按 source+id 打开章节列表（无搜索结果时也能回）
    async function openDetailById(source, id, nasId) {
        const book = { source: source || state.source, id: String(id || '') }
        if (nasId) {
            state.nasId = String(nasId)
            state.source = source || state.source
            // G7-01：同步音源与 NAS 下拉框，避免播放页选集后前端状态与下拉不一致
            const srcSel = $('ab-source-select')
            if (srcSel) srcSel.value = state.source
            const nasSel = $('ab-nas-select')
            if (nasSel) nasSel.value = state.nasId
            state.bookQuery = ''
            state.bookPage = 1
        }
        const panel = $('ab-detail-panel')
        if (panel) panel.classList.remove('hidden')
        const titleEl = $('ab-detail-title')
        if (titleEl) titleEl.textContent = ''
        const cover = $('ab-detail-cover')
        if (cover) cover.style.display = 'none'
        const listEl = $('ab-chapter-list')
        if (listEl) listEl.innerHTML = '<div class="p-8 text-center t-text-muted">加载章节中…</div>'
        const slowTimer = setTimeout(() => {
            if (listEl) listEl.innerHTML = '<div class="p-8 text-center t-text-muted"><i class="fas fa-spinner fa-spin mr-2"></i>目录较长，正在拉取，最长约 180s…</div>'
        }, 3000)
        try {
            const data = await api(`/detail?source=${encodeURIComponent(book.source)}&id=${encodeURIComponent(book.id)}&page=1${nasParam()}`)
            clearTimeout(slowTimer)
            state.detail = data.book || book
            state.chapters = data.chapters || []
            state.chapterOrder = 'asc'
            state.page = 1
            state.allPage = data.allPage || 1
            state.total = data.total || state.chapters.length
            const t = $('ab-detail-title')
            if (t) t.textContent = (data.book && data.book.title) || (window.currentPlayingSong && window.currentPlayingSong._abProgress && window.currentPlayingSong._abProgress.bookTitle) || ''
            const a = $('ab-detail-author')
            if (a) a.textContent = (data.book && data.book.author) || sourceLabelOf(book.source) || ''
            const cnt = $('ab-detail-count')
            if (cnt) cnt.textContent = `共 ${data.total || state.chapters.length} 集`
            const c = $('ab-detail-cover')
            if (c && data.book && data.book.cover) { c.onerror = function () { onCoverError(this, book.source) }; c.setAttribute('data-ab-cover', data.book.cover); c.src = data.book.cover; c.style.display = '' }
            const sortLabel = $('ab-sort-label')
            if (sortLabel) sortLabel.textContent = '正序'
            const hasPay = state.chapters.some((ch) => chapterPermission(ch) === 'vip')
            const payNote = $('ab-detail-paynote')
            if (payNote) {
                payNote.classList.toggle('hidden', !hasPay)
                if (hasPay) payNote.textContent = `本源部分章节需 ${payLabelOf(state.chapters[0]?.source || book.source)}，点击锁定章节可前往账号页绑定；平台看广告权益需在各平台 App 内领取，不支持代领有声书会员`
            }
            const offlineBtn = $('ab-offline-cache')
            if (offlineBtn) offlineBtn.classList.toggle('hidden', !offlineAllowed(book.source) || OFFLINE_SINGLE_ONLY.has(book.source))
            await loadProgress()
            await refreshOfflineChapters()
            renderChapters()
        } catch (e) {
            if (listEl) listEl.innerHTML = `<div class="p-8 text-center text-red-500">加载失败：${esc(e.message || e)}</div>`
        }
    }

    // ---------------- 服务端离线缓存（仅 B站小批量，独立 audiobook/ 目录）----------------
    const OFFLINE_SUPPORTED = new Set(['bili', 'kw', 'mg'])
    const OFFLINE_SINGLE_ONLY = new Set(['wy', 'qq'])
    const GW_OFFLINE_ALLOWED = new Set(['fanqie', 'qtfm', 'bookan', 'lizhi'])
    function offlineAllowed(src) {
        return OFFLINE_SUPPORTED.has(src) || OFFLINE_SINGLE_ONLY.has(src) ||
            (String(src || '').startsWith('gateway:') && GW_OFFLINE_ALLOWED.has(String(src).slice(8)))
    }
    function offlineBatchAllowed(src) {
        return OFFLINE_SUPPORTED.has(src) ||
            (String(src || '').startsWith('gateway:') && GW_OFFLINE_ALLOWED.has(String(src).slice(8)))
    }
    function durationToSec(raw) {
        if (typeof raw === 'number') return raw
        const parts = String(raw || '').split(':').map(Number)
        return parts.every(Number.isFinite) ? parts.reduce((a, b) => a * 60 + b, 0) : 0
    }
    async function refreshOfflineChapters() {
        if (!state.detail || !offlineAllowed(state.detail.source)) { state.offlineChapters = new Set(); return }
        try {
            const data = await api(`/offline/chapters?source=${encodeURIComponent(state.detail.source)}&bookId=${encodeURIComponent(state.detail.id)}`)
            state.offlineChapters = new Set(((data && data.chapters) || []).map(c => String(c.chapterId)))
        } catch (_) { state.offlineChapters = new Set() }
    }
    function offlineMaxPerEnqueue(src) {
        if (src === 'bili' || src === 'kw') return 20
        if (src === 'mg' || String(src || '').startsWith('gateway:')) return 10
        return 1
    }
    async function enqueueOffline(chapters, label) {
        const src = state.detail && state.detail.source
        if (!state.detail || !offlineAllowed(src)) {
            toast('info', '当前来源暂未开放离线缓存（目前支持 B站 / 酷我 / 咪咕 / 番茄 / 蜻蜓 / 博看 / 荔枝；网易云 / QQ 仅单集手动）')
            return
        }
        if (OFFLINE_SINGLE_ONLY.has(src) && chapters.length > 1) {
            toast('warning', '网易云 / QQ 仅支持单集手动离线缓存')
            return
        }
        const eligible = chapters.filter(c => chapterPermission(c) === 'free')
        if (!eligible.length) { toast('warning', '没有可缓存的免费章节'); return }
        const paidSkipped = chapters.length - eligible.length
        const body = {
            source: state.detail.source,
            bookId: state.detail.id,
            bookTitle: state.detail.title || '',
            author: state.detail.author || '',
            cover: state.detail.cover || '',
            chapters: eligible.map((c, i) => ({
                id: String(c.id), title: c.title, order: Number(c.order) > 0 ? Number(c.order) : i + 1,
                durationSec: durationToSec(c.durationSec || c.duration),
                permission: 'free', songInfo: c.songInfo || c,
            })),
        }
        const dur = body.chapters.reduce((a, c) => a + c.durationSec, 0)
        const estMB = Math.round((dur * 24000 + body.chapters.length * 2 * 1024 * 1024) / 1024 / 1024)
        // 单集免确认；批量保留确认（防误触写 NAS），并汇总需用户注意的异常
        if (body.chapters.length > 1 &&
            !confirm(`离线缓存 ${body.chapters.length} 集（${label || ''}）到服务器独立有声书目录？\n预计占用约 ${estMB} MB${paidSkipped ? `，跳过 ${paidSkipped} 集付费/试听` : ''}，按 ${sourceLabelOf(state.detail.source) || state.detail.source} 限速串行下载。`)) return
        try {
            const data = await api('/offline/enqueue', { method: 'POST', body: JSON.stringify(body) })
            const n = (data && data.queued && data.queued.length) || 0
            const skip = (data && data.skipped && data.skipped.length) || 0
            const truncated = (data && data.truncated) || 0
            // 常规成功只写日志/抽屉状态，异常才汇总提示一次
            console.log('[有声书离线] 入队结果', n, '跳过', skip, '截断', truncated)
            const notes = []
            if (data && data.paidSkipped) notes.push(`付费/试听跳过 ${data.paidSkipped} 集`)
            if (skip) notes.push(`已缓存跳过 ${skip} 集`)
            if (truncated) notes.push(`超出单次上限截断 ${truncated} 集`)
            if (notes.length) toast('info', notes.join('；'))
            if (window.AudiobookOfflineManager) window.AudiobookOfflineManager.refresh()
            await refreshOfflineChapters()
            renderChapters()
        } catch (e) {
            let msg = '离线缓存入队失败：' + (e.message || e)
            if (e.message && e.message.includes('空间不足')) msg += '（请到下载管理抽屉清理旧缓存）'
            toast('warning', msg)
        }
    }
    function openOfflineCache() {
        const src = state.detail && state.detail.source
        if (!state.detail || !offlineAllowed(src)) {
            toast('info', '当前来源暂未开放离线缓存（目前支持 B站 / 酷我 / 咪咕 / 番茄 / 蜻蜓 / 博看 / 荔枝；网易云 / QQ 仅单集手动）')
            return
        }
        if (OFFLINE_SINGLE_ONLY.has(src)) {
            toast('info', '网易云 / QQ 仅支持单集手动离线缓存：请点章节行右侧下载图标逐集缓存，避免账号限流与付费误缓存')
            return
        }
        // 按当前展示顺序（含倒序/分页）传入全部已加载免费章，不再 slice(0,20)
        const ordered = orderedIndices().map(i => state.chapters[i])
        const free = ordered.filter(c => chapterPermission(c) === 'free').map((c, i) => ({
            ...c, durationSec: durationToSec(c.durationSec || c.duration), displayNo: i + 1,
        }))
        if (!free.length) { toast('warning', '本书没有可离线缓存的免费章节'); return }
        if (window.AudiobookOfflinePanel) {
            window.AudiobookOfflinePanel.open({
                book: state.detail, chapters: free,
                cachedIds: state.offlineChapters || new Set(),
                maxPerEnqueue: offlineMaxPerEnqueue(src),
                initialIndices: free.slice(0, offlineMaxPerEnqueue(src)).map((_, i) => i),
                onConfirm: chosen => enqueueOffline(chosen, '选集'),
            })
        } else {
            enqueueOffline(free.slice(0, offlineMaxPerEnqueue(src)), '前若干集')
        }
    }
    async function cacheOfflineChapter(idx) {
        const c = state.chapters[idx]
        if (c) await enqueueOffline([c], '单集')
    }

    window.AudiobookManager = {
        init, changeSource, changeNas, search, selectCategory, renderCategories, selectCatalogPlatform, selectCatalogNode, setWyBranch, setKwBranch, toggleCatalogExpanded, selectCatalogGroup, expandAbCatalog, catalogNodesOf, openDetail, closeDetail, playChapter, playAll, playSeries, toggleOrder, loadMore, loadMoreBooks,
        continuePlay, reportProgress, markChapterFailed, openDetailById, getState: () => state, ensureProgress, onCoverError,
        openOfflineCache, cacheOfflineChapter,
    }
})()
