/**
 * 电台栏目（网易云 djRadio）—— 2026-12 第一期
 *
 * 链路：分类 → 分类下热门电台 → 电台节目列表 → 节目 mainSong 走播放器现有 /api/music/url 取链。
 * 后端：src/server/wyRadio.ts（/api/music/radio/*），SDK：modules/utils/musicSdk/wy/djRadio.js。
 * 我的订阅：登录且后台配了网易云账号才显示（未登录 401 / 无账号 available:false → 整块隐藏）。
 * 骨架参照 audiobook_manager.js：IIFE 挂 window.RadioManager。
 */
(function () {
    'use strict'
    const API_BASE = '/api/music/radio'
    const DEFAULT_COVER = '/music/assets/logo.svg'

    const state = {
        categories: [],
        activeCategory: '',   // '' = 全部热门
        hotList: [],
        subedList: [],
        subedAvailable: false,
        loading: false,
        // 详情
        detail: null,         // { id, name, picUrl, desc, djName }
        programs: [],
        page: 1,
        allPage: 1,
        total: 0,
        loadingMore: false,
        // 搜索态
        searchMode: false,
        searchKeyword: '',
    }

    const $ = (id) => document.getElementById(id)
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
    const toast = (type, msg) => { if (typeof window.showToast === 'function') window.showToast(type, msg) }

    function authHeaders(extra) {
        const auth = (typeof window.getUserAuthHeaders === 'function') ? window.getUserAuthHeaders() : {}
        return Object.assign({}, auth, extra || {})
    }

    async function api(path) {
        const res = await fetch(API_BASE + path)
        const data = await res.json().catch(() => ({}))
        if (!res.ok || data.success === false) throw new Error(data.message || `请求失败 ${res.status}`)
        return data
    }

    function fmtCount(n) {
        n = Number(n) || 0
        if (n >= 1e8) return (n / 1e8).toFixed(1) + '亿'
        if (n >= 1e4) return (n / 1e4).toFixed(1) + '万'
        return String(n)
    }

    function fmtSeconds(sec) {
        sec = Math.max(0, Math.floor(sec || 0))
        const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60
        return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
    }

    // ---------- 渲染 ----------
    function radioCard(radio, index, prefix) {
        const sub = radio.programCount ? `${radio.programCount} 期` : ''
        return `
            <div class="cursor-pointer group" onclick="window.RadioManager.openRadio('${esc(radio.id)}')">
                <div class="relative">
                    <img src="${esc(radio.picUrl || DEFAULT_COVER)}" loading="lazy"
                        onerror="this.onerror=null;this.src='${DEFAULT_COVER}'"
                        class="w-full aspect-square object-cover rounded-lg t-bg-main">
                    ${radio.playCount ? `<span class="absolute bottom-1 right-1 bg-black/60 text-white text-[10px] px-1.5 py-0.5 rounded"><i class="fas fa-play text-[8px] mr-0.5"></i>${esc(fmtCount(radio.playCount))}</span>` : ''}
                </div>
                <p class="mt-1.5 text-xs md:text-sm font-medium line-clamp-2 group-hover:text-emerald-500">${esc(radio.name)}</p>
                <p class="text-[11px] t-text-muted truncate">${esc(radio.djName || sub)}</p>
            </div>`
    }

    function renderCategories() {
        const box = $('radio-categories')
        if (!box) return
        const items = [{ id: '', name: '热门' }].concat(state.categories || [])
        box.innerHTML = items.map((c) => `
            <button onclick="window.RadioManager.selectCategory('${esc(c.id)}')"
                class="flex-shrink-0 px-3 py-1.5 rounded-lg text-xs md:text-sm whitespace-nowrap transition-colors ${state.activeCategory === c.id ? 'bg-emerald-500 text-white' : 't-bg-main t-text-muted hover:t-bg-page'}">${esc(c.name)}</button>
        `).join('')
    }

    function renderSubed() {
        const section = $('radio-subed-section')
        const grid = $('radio-subed-grid')
        const count = $('radio-subed-count')
        if (!section || !grid) return
        const show = state.subedAvailable && state.subedList.length > 0 && !state.searchMode
        section.classList.toggle('hidden', !show)
        if (!show) return
        if (count) count.textContent = `(${state.subedList.length})`
        grid.innerHTML = state.subedList.map((r, i) => radioCard(r, i, 'subed')).join('')
    }

    function renderHot() {
        const grid = $('radio-hot-grid')
        const empty = $('radio-empty')
        const title = $('radio-hot-title')
        const count = $('radio-hot-count')
        if (!grid) return
        grid.innerHTML = state.hotList.map((r, i) => radioCard(r, i, 'hot')).join('')
        if (title) {
            title.textContent = state.searchMode
                ? `搜索「${state.searchKeyword}」`
                : (state.activeCategory ? (state.categories.find((c) => c.id === state.activeCategory)?.name || '热门电台') : '热门电台')
        }
        if (count) count.textContent = state.hotList.length ? `(${state.hotList.length})` : ''
        if (empty) {
            empty.classList.toggle('hidden', state.hotList.length > 0 || state.loading)
            empty.classList.toggle('flex', state.hotList.length === 0 && !state.loading)
        }
        if (state.loading) {
            grid.innerHTML = '<div class="col-span-full py-16 text-center t-text-muted"><i class="fas fa-spinner fa-spin text-3xl text-emerald-500"></i></div>'
        }
    }

    async function loadCategories() {
        try {
            const data = await api('/categories')
            state.categories = (data && data.list) || []
        } catch (e) {
            state.categories = []
        }
        renderCategories()
    }

    async function loadHot(categoryId) {
        state.activeCategory = categoryId || ''
        state.searchMode = false
        state.loading = true
        state.hotList = []
        renderCategories()
        renderSubed()
        renderHot()
        try {
            const q = state.activeCategory ? `?categoryId=${encodeURIComponent(state.activeCategory)}&limit=30` : '?limit=30'
            const data = await api('/hot' + q)
            state.hotList = (data && data.list) || []
        } catch (e) {
            toast('error', '加载电台失败：' + (e.message || e))
        }
        state.loading = false
        renderHot()
    }

    async function loadSubed() {
        state.subedAvailable = false
        state.subedList = []
        if (typeof window.isUserLoggedIn === 'function' && !window.isUserLoggedIn()) { renderSubed(); return }
        try {
            const res = await fetch(`${API_BASE}/subed`, { headers: authHeaders(), credentials: 'same-origin' })
            if (res.status === 401) { renderSubed(); return }
            const data = await res.json().catch(() => ({}))
            if (data && data.available !== false && Array.isArray(data.list) && data.list.length > 0) {
                state.subedAvailable = true
                state.subedList = data.list
            }
        } catch (_) { /* 订阅只是附加区块：失败就藏起来，不影响热门 */ }
        renderSubed()
    }

    async function search() {
        const input = $('radio-search-input')
        const kw = (input ? input.value : '').trim()
        if (!kw) { state.searchMode = false; state.searchKeyword = ''; loadHot(''); return }
        state.searchMode = true
        state.searchKeyword = kw
        state.loading = true
        state.hotList = []
        renderSubed()
        renderHot()
        try {
            const data = await api(`/search?text=${encodeURIComponent(kw)}&limit=30`)
            state.hotList = ((data && data.list) || []).map((r) => ({
                ...r,
                programCount: r.size || 0,
                djName: r.artistName || '',
                desc: r.description || '',
            }))
        } catch (e) {
            toast('error', '搜索电台失败：' + (e.message || e))
        }
        state.loading = false
        renderHot()
    }

    // ---------- 节目详情 ----------
    function showDetailPanel(show) {
        const panel = $('radio-detail-panel')
        const main = $('radio-main')
        const backBtn = $('radio-back-btn')
        const cats = $('radio-categories')
        const searchInput = $('radio-search-input')
        if (panel) {
            panel.classList.toggle('hidden', !show)
            panel.classList.toggle('flex', show)
        }
        if (main) main.classList.toggle('hidden', show)
        if (cats) cats.classList.toggle('hidden', show)
        if (searchInput) searchInput.disabled = !!show
        if (backBtn) backBtn.classList.toggle('hidden', !show)
    }

    function back() {
        showDetailPanel(false)
    }

    function renderPrograms() {
        const box = $('radio-program-list')
        if (!box) return
        if (!state.programs.length) {
            box.innerHTML = '<div class="py-14 text-center t-text-muted text-sm">该电台暂无节目</div>'
            return
        }
        let html = state.programs.map((p, i) => {
            const pay = !!p.needPay
            return `
            <div class="flex items-center gap-3 px-2 py-2.5 border-b t-border-main ${pay ? 'opacity-60' : 'cursor-pointer hover:t-bg-main'}"
                 ${pay ? '' : `onclick="window.RadioManager.playProgram(${i})"`}>
                <span class="w-6 text-center t-text-muted text-xs">${pay ? '<i class="fas fa-lock"></i>' : i + 1}</span>
                <span class="flex-1 min-w-0">
                    <span class="block text-sm truncate">${esc(p.name)}</span>
                    ${p.subtitle ? `<span class="block text-[11px] t-text-muted truncate">${esc(p.subtitle)}</span>` : ''}
                </span>
                ${p.duration ? `<span class="text-xs t-text-muted flex-shrink-0">${esc(fmtSeconds(p.duration))}</span>` : ''}
                ${pay ? '<span class="text-[11px] text-amber-500 ml-1 flex-shrink-0">需付费</span>' : '<i class="fas fa-play text-xs t-text-muted ml-1 flex-shrink-0"></i>'}
            </div>`
        }).join('')
        if (state.page < state.allPage) {
            html += `<div class="p-4 text-center">
                <button onclick="window.RadioManager.loadMore()"
                    class="px-4 py-2 text-sm t-bg-main border t-border-main rounded-lg t-text-main hover:t-bg-page">
                    <i class="fas fa-chevron-down mr-1"></i>加载更多（已显示 ${state.programs.length} / ${state.total} 期）
                </button></div>`
        } else {
            html += `<div class="p-4 text-center text-xs t-text-muted">已显示全部 ${state.programs.length} 期</div>`
        }
        box.innerHTML = html
    }

    async function openRadio(rid) {
        if (!rid) return
        // 先找现有数据里的电台信息（热门/订阅/搜索），没有就用占位信息
        const found = state.hotList.find((r) => String(r.id) === String(rid)) || state.subedList.find((r) => String(r.id) === String(rid))
        state.detail = found ? { ...found } : { id: String(rid), name: '', picUrl: '', desc: '', djName: '' }
        state.programs = []
        state.page = 1
        state.allPage = 1
        state.total = 0
        showDetailPanel(true)
        if ($('radio-detail-cover')) $('radio-detail-cover').src = state.detail.picUrl || DEFAULT_COVER
        if ($('radio-detail-name')) $('radio-detail-name').textContent = state.detail.name || '电台'
        if ($('radio-detail-meta')) $('radio-detail-meta').textContent = state.detail.djName || ''
        if ($('radio-detail-desc')) $('radio-detail-desc').textContent = state.detail.desc || ''
        const listEl = $('radio-program-list')
        if (listEl) listEl.innerHTML = '<div class="py-14 text-center t-text-muted"><i class="fas fa-spinner fa-spin text-2xl text-emerald-500"></i></div>'
        try {
            const data = await api(`/programs?id=${encodeURIComponent(rid)}&page=1&limit=50`)
            if (data.radio) {
                state.detail = Object.assign({}, state.detail, data.radio)
                if ($('radio-detail-cover')) $('radio-detail-cover').src = state.detail.picUrl || DEFAULT_COVER
                if ($('radio-detail-name')) $('radio-detail-name').textContent = state.detail.name || '电台'
                if ($('radio-detail-meta')) $('radio-detail-meta').textContent = [state.detail.djName, state.detail.category].filter(Boolean).join(' · ')
                if ($('radio-detail-desc')) $('radio-detail-desc').textContent = state.detail.desc || ''
            }
            state.programs = data.list || []
            state.page = 1
            state.allPage = data.allPage || 1
            state.total = data.total || state.programs.length
            renderPrograms()
        } catch (e) {
            if (listEl) listEl.innerHTML = `<div class="py-14 text-center text-red-500">加载失败：${esc(e.message || e)}</div>`
        }
    }

    async function loadMore() {
        const radio = state.detail
        if (!radio || state.loadingMore || state.page >= state.allPage) return
        state.loadingMore = true
        try {
            const next = state.page + 1
            const data = await api(`/programs?id=${encodeURIComponent(radio.id)}&page=${next}&limit=50`)
            const more = data.list || []
            if (more.length) state.programs = state.programs.concat(more)
            state.page = next
            state.allPage = data.allPage || state.allPage
            state.total = data.total || state.total
        } catch (e) {
            toast('error', '加载更多失败：' + (e.message || e))
        }
        state.loadingMore = false
        renderPrograms()
    }

    // ---------- 播放 ----------
    function toPlayable(p) {
        const info = p.songInfo || {}
        return {
            ...info,
            source: info.source || 'wy',
            id: info.id || p.id,
            songmid: info.songmid || info.id || p.id,
            name: p.name || info.name || '',
            singer: (state.detail && state.detail.djName) || '电台',
            album: (state.detail && state.detail.name) || '',
            duration: p.duration || 0,
        }
    }

    function playProgram(index) {
        const p = state.programs[index]
        if (!p) return
        if (p.needPay) { toast('warning', '该节目需单独付费，仅展示不播放'); return }
        const playable = state.programs.filter((x) => !x.needPay).map(toPlayable)
        if (!playable.length) { toast('error', '没有可播放的节目'); return }
        let startIndex = state.programs.filter((x) => !x.needPay).indexOf(p)
        if (startIndex < 0) startIndex = 0
        if (typeof window.updatePlaylist === 'function') {
            window.updatePlaylist(playable, startIndex, 'songlist', true)
        } else {
            toast('error', '播放器未就绪')
        }
    }

    function playAll() {
        const playable = state.programs.filter((x) => !x.needPay).map(toPlayable)
        if (!playable.length) { toast('warning', '没有可播放的节目'); return }
        if (typeof window.updatePlaylist === 'function') {
            window.updatePlaylist(playable, 0, 'songlist', true)
            toast('success', `开始连播 ${playable.length} 期`)
        }
    }

    // ---------- 初始化 ----------
    async function init() {
        renderCategories()
        showDetailPanel(false)
        state.loading = true
        renderHot()
        await Promise.all([loadCategories(), loadHot('')])
        // 订阅需登录：后拉不强求，失败就隐藏
        loadSubed()
    }

    window.RadioManager = {
        initialized: false,
        init,
        selectCategory: (id) => loadHot(id),
        search,
        openRadio,
        back,
        loadMore,
        playProgram,
        playAll,
    }
})()
