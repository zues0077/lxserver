/**
 * 有声书栏目管理器（2026-12）。
 * 复用后端 /api/music/audiobook/* 聚合层；播放走播放器现有 updatePlaylist（取链复用 /api/music/url）。
 * 骨架参照 songlist_manager.js：IIFE 挂 window.AudiobookManager。
 */
(function () {
    'use strict'
    const API_BASE = '/api/music/audiobook'
    const SOURCE_LABELS = { kw: '酷我', bili: 'B站', wy: '网易云' }

    const state = {
        source: 'kw',
        books: [],
        detail: null,
        chapters: [],
        chapterOrder: 'asc', // asc=第一集在前，desc=最新在前
        page: 1,
        allPage: 1,
        total: 0,
        loadingMore: false,
        progress: null, // 服务端断点续播：{ chapterId:{position,duration,...} } + 最近章节
        loggedIn: false,
    }

    const $ = (id) => document.getElementById(id)
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
    const toast = (type, msg) => { if (typeof window.showToast === 'function') window.showToast(type, msg) }

    function currentSource() {
        const sel = $('ab-source-select')
        return sel ? sel.value : state.source
    }

    async function api(path) {
        const res = await fetch(API_BASE + path)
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

    // 播放器 timeupdate 节流调用；上报当前章播放秒数（仅登录用户，后端鉴权）
    function reportProgress(meta, position, duration) {
        if (!meta || !meta.source || !meta.bookId || !meta.chapterId) return
        void apiProgress({
            source: meta.source, bookId: meta.bookId, title: meta.bookTitle,
            chapterId: meta.chapterId, chapterTitle: meta.chapterTitle,
            position: Math.floor(position), duration: Math.floor(duration),
        })
    }

    let recommendLoaded = false

    async function init() {
        state.source = currentSource()
        await loadRecommend()
    }

    async function loadRecommend() {
        const grid = $('ab-book-grid')
        const empty = $('ab-empty')
        if (empty) { empty.classList.add('hidden'); empty.classList.remove('flex') }
        if (grid) grid.innerHTML = '<div class="col-span-full p-8 text-center t-text-muted">加载推荐中…</div>'
        try {
            const data = await api(`/recommend?source=all`)
            const groups = data.groups || {}
            // 按平台分组展示，同时打平成 state.books 供 openDetail 按索引取书
            const flat = []
            let html = ''
            for (const src of ['kw', 'bili', 'wy']) {
                const books = groups[src] || []
                if (!books.length) continue
                html += `<div class="col-span-full flex items-center gap-2 mt-3 mb-1"><i class="fas fa-fire text-orange-500"></i><span class="text-sm font-semibold t-text-main">${SOURCE_LABELS[src]} · 热门推荐</span></div>`
                for (const b of books) {
                    flat.push(b)
                    html += bookCard(b, flat.length - 1)
                }
            }
            state.books = flat
            recommendLoaded = true
            if (grid) grid.innerHTML = html
            if (empty && !flat.length) {
                grid.innerHTML = ''
                empty.classList.remove('hidden'); empty.classList.add('flex')
            }
        } catch (e) {
            if (grid) grid.innerHTML = '<div class="col-span-full p-8 text-center t-text-muted">推荐加载失败，试试搜索书名</div>'
        }
    }

    function changeSource() {
        state.source = currentSource()
        closeDetail()
        loadRecommend()
    }

    async function search() {
        const input = $('ab-search-input')
        const name = input ? input.value.trim() : ''
        if (!name) { loadRecommend(); return }
        const source = currentSource()
        state.source = source
        const grid = $('ab-book-grid')
        const empty = $('ab-empty')
        try {
            const data = await api(`/search?source=${encodeURIComponent(source)}&name=${encodeURIComponent(name)}&page=1`)
            state.books = data.list || []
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

    function bookCard(book, index) {
        const cover = book.cover
            ? `<img src="${esc(book.cover)}" class="w-full aspect-square object-cover rounded-lg t-bg-main" loading="lazy" onerror="this.style.display='none'">`
            : `<div class="w-full aspect-square rounded-lg t-bg-main flex items-center justify-center"><i class="fas fa-headphones-alt text-3xl t-text-muted opacity-40"></i></div>`
        return `
            <div class="cursor-pointer group" onclick="window.AudiobookManager.openDetail(${index})">
                <div class="relative">${cover}
                    ${book.chaptersCount ? `<span class="absolute bottom-1 right-1 bg-black/60 text-white text-[10px] px-1.5 py-0.5 rounded">${book.chaptersCount}集</span>` : ''}
                </div>
                <p class="mt-1.5 text-xs md:text-sm font-medium line-clamp-2 group-hover:text-emerald-500">${esc(book.title)}</p>
                <p class="text-[11px] t-text-muted truncate">${esc(book.author || SOURCE_LABELS[book.source] || '')}</p>
            </div>`
    }

    async function openDetail(index) {
        const book = state.books[index]
        if (!book) return
        const panel = $('ab-detail-panel')
        if (panel) panel.classList.remove('hidden')
        $('ab-detail-title').textContent = book.title || ''
        $('ab-detail-author').textContent = book.author || SOURCE_LABELS[book.source] || ''
        $('ab-detail-count').textContent = book.chaptersCount ? `共 ${book.chaptersCount} 集` : ''
        const cover = $('ab-detail-cover')
        if (cover) { if (book.cover) cover.src = book.cover; else cover.style.display = 'none' }
        const listEl = $('ab-chapter-list')
        if (listEl) listEl.innerHTML = '<div class="p-8 text-center t-text-muted">加载章节中…</div>'
        try {
            const data = await api(`/detail?source=${encodeURIComponent(book.source)}&id=${encodeURIComponent(book.id)}&page=1`)
            state.detail = data.book || book
            state.chapters = data.chapters || []
            state.chapterOrder = 'asc'
            state.page = 1
            state.allPage = data.allPage || 1
            state.total = data.total || state.chapters.length
            const sortLabel = $('ab-sort-label')
            if (sortLabel) sortLabel.textContent = '正序'
            const hasPay = state.chapters.some((c) => c.needPay)
            const payNote = $('ab-detail-paynote')
            if (payNote) payNote.classList.toggle('hidden', !hasPay)
            $('ab-detail-count').textContent = `共 ${data.total || state.chapters.length} 集`
            await loadProgress()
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
        // kw/bili 上游原生「最新在前」倒序；wy 已改为 asc=true「最早在前」分页（加载更多本身就是顺序）。
        // 统一规则：asc=第一集在前，desc=最新在前。
        const ascending = state.chapterOrder === 'asc'
        // 数组当前排列：wy 是升序，kw/bili 是降序；要让展示顺序 == 目标顺序，必要时整体反转
        const needsReverse = ((state.detail && state.detail.source) || state.source) === 'wy' ? !ascending : ascending
        return needsReverse ? idx.reverse() : idx
    }

    function renderChapters() {
        const listEl = $('ab-chapter-list')
        if (!listEl) return
        if (!state.chapters.length) { listEl.innerHTML = '<div class="p-8 text-center t-text-muted">暂无章节</div>'; return }
        const indices = orderedIndices()
        let html = indices.map((idx, i) => {
            const c = state.chapters[idx]
            const pay = c.needPay
            const chProg = state.progress && state.progress.chapters && state.progress.chapters[String(c.id)]
            let badge = ''
            if (chProg && chProg.duration > 0 && chProg.position > 0) {
                const pct = Math.min(100, Math.round(chProg.position / chProg.duration * 100))
                badge = pct >= 95
                    ? '<span class="text-[10px] text-emerald-500 ml-1">已播完</span>'
                    : `<span class="text-[10px] text-emerald-500 ml-1">${pct}% · ${fmtSeconds(chProg.position)}</span>`
            }
            return `
            <div class="flex items-center gap-3 px-2 py-2.5 border-b t-border-main ${pay ? 'opacity-60' : 'cursor-pointer hover:t-bg-main'}"
                 ${pay ? '' : `onclick="window.AudiobookManager.playChapter(${idx})"`}>
                <span class="w-6 text-center t-text-muted text-xs">${pay ? '<i class="fas fa-lock"></i>' : i + 1}</span>
                <span class="flex-1 text-sm truncate">${esc(c.title)}${badge}</span>
                ${c.duration ? `<span class="text-xs t-text-muted">${esc(c.duration)}</span>` : ''}
                ${pay ? '<span class="text-[11px] text-amber-500 ml-1">需付费</span>' : '<i class="fas fa-play text-xs t-text-muted ml-1"></i>'}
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
            const data = await api(`/detail?source=${encodeURIComponent(book.source)}&id=${encodeURIComponent(book.id)}&page=${next}`)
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

    function playChapter(index, resumeAt) {
        const chapter = state.chapters[index]
        if (!chapter || chapter.needPay) {
            if (chapter && chapter.needPay) toast('warning', '该章节需单独付费，仅展示不播放')
            return
        }
        const song = { ...chapter.songInfo, source: chapter.source || state.source }
        const book = state.detail || {}
        song._abProgress = {
            source: book.source || state.source,
            bookId: String(book.id || ''),
            bookTitle: book.title || '',
            chapterId: String(chapter.id || ''),
            chapterTitle: chapter.title || '',
            cover: book.cover || '',
        }
        // 断点续播：命中上次秒数则随本次 updatePlaylist 一并交给播放器的 loadedmetadata 定位逻辑
        if (typeof resumeAt === 'number' && resumeAt > 0) {
            window._resumeInfo = { time: resumeAt, song }
        }
        if (typeof window.updatePlaylist === 'function') {
            window.updatePlaylist([song], 0, 'audiobook', true)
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
        if (ch.needPay) { toast('warning', '上次章节需单独付费'); return }
        playChapter(idx, p.position || 0)
    }

    function playAll() {
        const book = state.detail || {}
        const playable = orderedIndices().map((i) => state.chapters[i]).filter((c) => !c.needPay).map((c) => ({
            ...c.songInfo,
            source: c.source || state.source,
            _abProgress: {
                source: book.source || state.source,
                bookId: String(book.id || ''),
                bookTitle: book.title || '',
                chapterId: String(c.id || ''),
                chapterTitle: c.title || '',
                cover: book.cover || '',
            },
        }))
        if (!playable.length) { toast('warning', '没有可播放的免费章节'); return }
        if (typeof window.updatePlaylist === 'function') {
            window.updatePlaylist(playable, 0, 'audiobook', true)
            toast('success', `开始连播 ${playable.length} 集`)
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
    async function openDetailById(source, id) {
        const book = { source: source || state.source, id: String(id || '') }
        const panel = $('ab-detail-panel')
        if (panel) panel.classList.remove('hidden')
        const titleEl = $('ab-detail-title')
        if (titleEl) titleEl.textContent = ''
        const cover = $('ab-detail-cover')
        if (cover) cover.style.display = 'none'
        const listEl = $('ab-chapter-list')
        if (listEl) listEl.innerHTML = '<div class="p-8 text-center t-text-muted">加载章节中…</div>'
        try {
            const data = await api(`/detail?source=${encodeURIComponent(book.source)}&id=${encodeURIComponent(book.id)}&page=1`)
            state.detail = data.book || book
            state.chapters = data.chapters || []
            state.chapterOrder = 'asc'
            state.page = 1
            state.allPage = data.allPage || 1
            state.total = data.total || state.chapters.length
            const t = $('ab-detail-title')
            if (t) t.textContent = (data.book && data.book.title) || (window.currentPlayingSong && window.currentPlayingSong._abProgress && window.currentPlayingSong._abProgress.bookTitle) || ''
            const a = $('ab-detail-author')
            if (a) a.textContent = (data.book && data.book.author) || SOURCE_LABELS[book.source] || ''
            const cnt = $('ab-detail-count')
            if (cnt) cnt.textContent = `共 ${data.total || state.chapters.length} 集`
            const c = $('ab-detail-cover')
            if (c && data.book && data.book.cover) { c.src = data.book.cover; c.style.display = '' }
            const sortLabel = $('ab-sort-label')
            if (sortLabel) sortLabel.textContent = '正序'
            const payNote = $('ab-detail-paynote')
            if (payNote) payNote.classList.toggle('hidden', !state.chapters.some((ch) => ch.needPay))
            await loadProgress()
            renderChapters()
        } catch (e) {
            if (listEl) listEl.innerHTML = `<div class="p-8 text-center text-red-500">加载失败：${esc(e.message || e)}</div>`
        }
    }

    window.AudiobookManager = {
        init, changeSource, search, openDetail, closeDetail, playChapter, playAll, toggleOrder, loadMore,
        continuePlay, reportProgress, openDetailById, getState: () => state, ensureProgress,
    }
})()
