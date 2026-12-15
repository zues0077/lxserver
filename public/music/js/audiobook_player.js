/**
 * 有声书专属播放页（2026-12）。
 * 参考 Ting Reader：大封面 + 章名 + 进度 + ±15 秒 + 倍速 + 定时 + 选集 + 小爱。
 * 只读取播放器/有声书管理器状态，播放/暂停等 transport 仍复用底部播放栏。
 */
(function () {
    'use strict'
    const $ = (id) => document.getElementById(id)
    const RATES = [1, 1.25, 1.5, 2, 3, 0.75, 0.5]
    let viewOpen = false
    let dragging = false

    function song() {
        const s = window.currentPlayingSong
        const ab = s && s._abProgress
        const scope = window.currentPlayingScope
        // scope 尚未导出时，仅靠 _abProgress 判定（老浏览器路径）；导出后双重判定
        if (!ab) return null
        if (scope && scope !== 'audiobook') return null
        return s
    }

    function isAudiobookSong() {
        return !!song()
    }

    function audioEl() {
        return $('audio-player')
    }

    function fmtTime(sec) {
        const s = Math.max(0, Math.floor(sec || 0))
        return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
    }

    function setImg(el, src) {
        if (!el) return
        if (src && !src.includes('logo.svg')) {
            el.classList.remove('is-placeholder')
            el.src = src
        } else {
            el.src = '/music/assets/logo.svg'
            el.classList.add('is-placeholder')
        }
    }

    function managerState() {
        const m = window.AudiobookManager
        return m && typeof m.getState === 'function' ? m.getState() : null
    }

    function renderMeta() {
        const s = song()
        if (!s) return
        const ab = s._abProgress
        const st = managerState()
        const detail = st && st.detail
        const cover = (detail && detail.cover) || (ab && ab.cover) || (typeof getImgUrl === 'function' ? getImgUrl(s) : '')
        setImg($('abp-cover'), cover)
        setImg($('abp-bg-cover'), cover)
        const chapter = $('abp-chapter-title')
        if (chapter) chapter.textContent = ab.chapterTitle || s.name || ''
        const book = $('abp-book-title')
        if (book) book.textContent = ab.bookTitle || (detail && detail.title) || ''
        renderResumeBadge()
    }

    function renderResumeBadge() {
        const el = $('abp-resume-badge')
        if (!el) return
        const s = song()
        const ab = s && s._abProgress
        const st = managerState()
        const p = st && st.progress && ab && st.progress.chapters[String(ab.chapterId)]
        if (!p || !(p.position > 0)) {
            el.classList.add('hidden')
            el.textContent = ''
            return
        }
        const pct = p.duration > 0 ? Math.round((p.position / p.duration) * 100) : 0
        el.textContent = pct >= 95 ? `已播完 · ${fmtTime(p.position)}` : `上次听到 ${fmtTime(p.position)} · 已播 ${pct}%`
        el.classList.remove('hidden')
    }

    function renderProgress() {
        if (!viewOpen || dragging) return
        const audio = audioEl()
        if (!audio) return
        const cur = audio.currentTime
        const dur = audio.duration
        const c = $('abp-time-current'), t = $('abp-time-total'), bar = $('abp-progress-bar')
        if (c) c.textContent = fmtTime(cur)
        if (t) t.textContent = Number.isFinite(dur) && dur > 0 ? fmtTime(dur) : '00:00'
        if (bar) bar.style.width = (Number.isFinite(dur) && dur > 0 ? Math.max(0, Math.min(1, cur / dur)) * 100 : 0) + '%'
    }

    // 所有跳转入口收口于此：duration 未就绪时不动，目标 clamp 到 [0, duration]
    function seekTo(time) {
        if (!Number.isFinite(time)) return
        const audio = audioEl()
        if (!audio) return
        let target = time
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
            target = Math.max(0, Math.min(audio.duration, target))
        } else {
            target = Math.max(0, target)
        }
        // 小爱投送态下本地 audio 是暂停的，进度条由 XiaoAi ticker 控制
        if (window.XiaoAi && typeof window.XiaoAi.shouldRoute === 'function' && window.XiaoAi.shouldRoute()) {
            if (typeof window.XiaoAi.seek === 'function') window.XiaoAi.seek(target)
            renderProgress()
            return
        }
        // iOS：未加载数据时写 currentTime 可能被忽略/卡住，等 canplay 再试一次
        if (audio.readyState < 1 && Number.isFinite(audio.duration) === false) {
            audio.addEventListener('canplay', () => { try { audio.currentTime = target } catch (_) {} }, { once: true })
            return
        }
        try {
            audio.currentTime = target
        } catch (_) {}
        renderProgress()
    }

    function skip(delta) {
        const audio = audioEl()
        if (!audio) return
        if (window.XiaoAi && typeof window.XiaoAi.durationMs === 'function') {
            const ms = window.XiaoAi.durationMs()
            if (Number.isFinite(ms) && ms > 0 && typeof window.XiaoAi.seek === 'function') {
                window.XiaoAi.seek(Math.max(0, ms / 1000 + delta))
                return
            }
        }
        seekTo(audio.currentTime + delta)
    }

    function cycleRate() {
        const audio = audioEl()
        const cur = audio ? Number(audio.playbackRate) || 1 : 1
        const idx = RATES.findIndex((r) => Math.abs(r - cur) < 0.01)
        const next = RATES[(idx + 1) % RATES.length]
        if (typeof window.setPlaybackRate === 'function') window.setPlaybackRate(next)
        else if (audio) audio.playbackRate = next
        renderRate()
    }

    function renderRate() {
        const el = $('abp-rate-btn')
        const audio = audioEl()
        if (!el || !audio) return
        const rate = Number(audio.playbackRate) || 1
        el.textContent = (rate === 1 ? '1.0' : String(rate)) + 'x'
        el.classList.toggle('text-emerald-500', rate !== 1)
    }

    function openSleepTimer() {
        if (typeof window.openSleepTimerModal === 'function') window.openSleepTimerModal()
    }

    function renderTimer() {
        const badge = $('abp-timer-badge')
        if (!badge) return
        const el = $('sleep-timer-countdown')
        const text = el && !el.classList.contains('hidden') ? el.textContent.trim() : ''
        if (text) {
            badge.textContent = text
            badge.classList.remove('hidden')
        } else {
            badge.classList.add('hidden')
        }
    }

    function renderXiaoAi() {
        const btn = $('abp-xiaoai-btn')
        if (!btn) return
        const x = window.XiaoAi
        const active = !!(x && typeof x.shouldRoute === 'function' && x.shouldRoute())
        btn.classList.toggle('text-emerald-600', active)
        btn.classList.toggle('border-emerald-500', active)
        btn.classList.toggle('text-gray-500', !active)
        btn.classList.toggle('border-gray-300', !active)
        btn.title = active ? '正在投送小爱音箱，点击切回本机' : '投送到小爱音箱'
        const icon = btn.querySelector('i')
        if (icon) icon.className = active ? 'fa-solid fa-circle-stop text-lg' : 'fa-solid fa-tower-broadcast text-lg'
    }

    function render() {
        if (!viewOpen) return
        renderMeta()
        renderProgress()
        renderRate()
        renderTimer()
        renderXiaoAi()
    }

    function open(fromPopState) {
        const s = song()
        if (!s) return
        const ab = s._abProgress
        viewOpen = true
        const view = $('audiobook-player-page')
        if (view) {
            view.classList.remove('hidden')
            view.style.display = 'flex'
        }
        // 与歌词页互斥：歌词页开着时先无痕收起（不额外压历史）
        if (typeof window.toggleLyrics === 'function' && view && $('view-player-detail') && !$('view-player-detail').classList.contains('hidden')) {
            // 通过事件让脚本侧同步 isLyricViewOpen 标志
            window.dispatchEvent(new CustomEvent('lx:close-player-detail'))
        }
        if (!fromPopState && (!window.history.state || window.history.state.page !== 'audiobook-player')) {
            window.history.pushState({ page: 'audiobook-player' }, '')
        }
        render()
        // 角标：没打开过章节列表时主动拉一次进度（未登录静默降级）
        const m = window.AudiobookManager
        if (m && typeof m.ensureProgress === 'function' && ab && ab.source && ab.bookId) {
            m.ensureProgress(ab).then(renderResumeBadge).catch(() => {})
        }
    }

    function close(fromPopState) {
        viewOpen = false
        const view = $('audiobook-player-page')
        if (view) {
            view.classList.add('hidden')
            view.style.display = ''
        }
        if (!fromPopState) {
            const st = window.history.state
            if (st && st.page === 'audiobook-player') window.history.back()
            else if (window.history.replaceState) window.history.replaceState({}, '')
        }
    }

    // 返回键：只有播放页可见且栈顶是它时才接管
    function handlePopState() {
        if (!viewOpen) return false
        const st = window.history.state
        // 回到有声书页之前的普通页面（state 不再是 audiobook-player）→ 关掉
        if (!st || st.page !== 'audiobook-player') {
            close(true)
            return true
        }
        // state 仍是 audiobook-player（例如前进回到本页）→ 重新显示
        if ($('audiobook-player-page') && $('audiobook-player-page').classList.contains('hidden')) {
            viewOpen = true
            $('audiobook-player-page').classList.remove('hidden')
            render()
        }
        return true
    }

    function goToChapters() {
        const s = song()
        close(true)
        if (!s) return
        const ab = s._abProgress
        if (typeof window.switchTab === 'function') window.switchTab('audiobook')
        const m = window.AudiobookManager
        if (!m) return
        // 还原来源下拉与 NAS，选集才不会切到别的平台
        const srcSel = document.getElementById('ab-source-select')
        if (srcSel) {
            // 动态下拉里有该源才切（gateway:fanqie 等由 /sources 填充）；否则保持现状
            const want = ab.source || 'kw'
            if ([...srcSel.options].some((o) => o.value === want)) srcSel.value = want
            if (m.changeSource) m.changeSource()
        }
        if (ab.source === 'tingreader' && ab.nasId && m.changeNas) {
            const nasSel = document.getElementById('ab-nas-select')
            if (nasSel) nasSel.value = ab.nasId
            m.changeNas()
        }
        if (typeof m.openDetailById === 'function') {
            m.openDetailById(ab.source, ab.bookId, ab.nasId)
        }
    }

    // 进度条：按下只更新显示，松手才真正 seek，避免拖动过程中反复 seek
    function bindProgress() {
        const c = $('abp-progress-container')
        if (!c) return
        const pctFromEvent = (e) => {
            const rect = c.getBoundingClientRect()
            const x = (e.touches && e.touches[0] ? e.touches[0].clientX : e.clientX) - rect.left
            return Math.max(0, Math.min(1, x / rect.width))
        }
        const preview = (e) => {
            const audio = audioEl()
            if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return
            const pct = pctFromEvent(e)
            const cur = $('abp-time-current'), bar = $('abp-progress-bar')
            if (cur) cur.textContent = fmtTime(pct * audio.duration)
            if (bar) bar.style.width = (pct * 100) + '%'
        }
        const commit = (e) => {
            if (!dragging) return
            dragging = false
            const audio = audioEl()
            if (audio && Number.isFinite(audio.duration) && audio.duration > 0) {
                seekTo(pctFromEvent(e) * audio.duration)
            }
        }
        c.addEventListener('mousedown', (e) => { dragging = true; preview(e); e.preventDefault() })
        c.addEventListener('touchstart', (e) => { dragging = true; preview(e); e.preventDefault() }, { passive: false })
        document.addEventListener('mousemove', (e) => { if (dragging && viewOpen) preview(e) })
        document.addEventListener('touchmove', (e) => { if (dragging && viewOpen) preview(e) }, { passive: true })
        document.addEventListener('mouseup', (e) => { if (dragging && viewOpen) commit(e) })
        document.addEventListener('touchend', (e) => { if (dragging && viewOpen) commit(e) })
    }

    function init() {
        bindProgress()
        const audio = audioEl()
        if (audio) {
            audio.addEventListener('timeupdate', () => { renderProgress(); renderTimer() })
            audio.addEventListener('seeked', renderProgress)
            audio.addEventListener('loadedmetadata', () => { renderProgress(); renderRate() })
        }
        window.addEventListener('lx:player-info-updated', () => { if (viewOpen) renderMeta() })
        window.addEventListener('lx:close-player-detail', () => {
            const view = $('view-player-detail')
            if (view && !view.classList.contains('hidden') && typeof window.toggleLyrics === 'function') {
                window.toggleLyrics(true)
            }
        })
        window.addEventListener('lx:xiaoai-state-changed', renderXiaoAi)
        window.addEventListener('lx:sleep-timer-tick', renderTimer)
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init)
    } else {
        init()
    }

    window.AudiobookPlayer = {
        isAudiobookSong, open, close, handlePopState, goToChapters,
        skip, seekTo, cycleRate, openSleepTimer,
    }
})()
