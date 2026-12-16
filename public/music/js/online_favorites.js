/**
 * 在线收藏（2026-12 第一期）
 *
 * 歌单页的「在线收藏」入口：用当前登录用户 + 后台配置的平台账号，拉 wy / tx 个人歌单。
 * - 未登录 / 该源没有可用账号：整块隐藏（按钮不在界面上显示，不灰掉不报错）。
 * - 列表里的 id 直接交给 SongListManager.openDetail(id, source)：wy 的 id、tx 的 tid
 *   都能被现有 /api/music/songList/detail 打开，取链复用 /api/music/url。
 * - 后端：src/server/onlineFavorites.ts（tx 走 fcg_user_created_diss，不写死「默认收藏」）。
 */
(function () {
    'use strict';
    const API_BASE = '/api/music/onlineFavorites';
    const SOURCE_LABEL = { wy: '网易云音乐', tx: 'QQ音乐' };
    const state = {
        sources: { wy: false, tx: false },
        active: '',
        list: [],
        loading: false,
    };

    const $ = (id) => document.getElementById(id);
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const toast = (type, msg) => { if (typeof window.showToast === 'function') window.showToast(type, msg); };

    function authHeaders() {
        return typeof window.getUserAuthHeaders === 'function' ? window.getUserAuthHeaders() : {};
    }

    function availableSources() {
        return ['wy', 'tx'].filter((s) => state.sources[s]);
    }

    function syncEntryUI() {
        const btn = $('songlist-online-fav-btn');
        if (!btn) return;
        const list = availableSources();
        const show = list.length > 0;
        btn.classList.toggle('hidden', !show);
        btn.classList.toggle('inline-flex', show);
    }

    async function refresh() {
        try {
            if (typeof window.isUserLoggedIn === 'function' && !window.isUserLoggedIn()) {
                state.sources = { wy: false, tx: false };
                syncEntryUI();
                return;
            }
            const res = await fetch(`${API_BASE}/status`, { headers: authHeaders(), credentials: 'same-origin' });
            if (!res.ok) {
                state.sources = { wy: false, tx: false };
                syncEntryUI();
                return;
            }
            const data = await res.json();
            const src = data && data.sources ? data.sources : {};
            state.sources = { wy: !!src.wy, tx: !!src.tx };
        } catch (e) {
            state.sources = { wy: false, tx: false };
        }
        syncEntryUI();
    }

    function renderTabs() {
        const wrap = $('online-fav-tabs');
        if (!wrap) return;
        const list = availableSources();
        wrap.innerHTML = list.map((s) => `
            <button onclick="window.OnlineFavorites.selectSource('${s}')"
                class="px-3 py-1.5 rounded-lg text-sm font-medium transition-all ${state.active === s ? 'active-option' : 't-text-muted hover:t-bg-main'}">${SOURCE_LABEL[s] || s}</button>
        `).join('');
    }

    function renderList() {
        const box = $('online-fav-list');
        if (!box) return;
        if (state.loading) {
            box.innerHTML = '<div class="py-16 text-center t-text-muted"><i class="fas fa-spinner fa-spin text-3xl text-emerald-500"></i><p class="mt-3 text-sm">正在拉取个人歌单...</p></div>';
            return;
        }
        if (!state.list.length) {
            box.innerHTML = '<div class="py-16 text-center t-text-muted text-sm">该平台账号下没有可展示的个人歌单</div>';
            return;
        }
        box.innerHTML = state.list.map((item) => `
            <div class="flex items-center gap-3 p-2.5 rounded-xl hover:t-bg-main cursor-pointer group transition-colors"
                 onclick="window.OnlineFavorites.open('${esc(item.id)}', '${esc(item.source)}')">
                <img src="${esc(item.cover || '/music/assets/logo.svg')}" onerror="this.src='/music/assets/logo.svg'"
                     class="w-12 h-12 rounded-lg object-cover flex-shrink-0 bg-black/10">
                <div class="flex-1 min-w-0">
                    <div class="text-sm font-bold t-text-main truncate group-hover:text-emerald-500">${esc(item.name || '未命名歌单')}</div>
                    <div class="text-xs t-text-muted mt-0.5 truncate">
                        ${item.trackCount ? `<i class="fas fa-music text-[10px] mr-1"></i>${item.trackCount} 首` : ''}
                        ${item.subscribed ? '<span class="ml-2 text-emerald-500">收藏</span>' : ''}
                    </div>
                </div>
                <i class="fas fa-chevron-right text-xs text-gray-300 group-hover:translate-x-0.5 transition-transform"></i>
            </div>
        `).join('');
    }

    async function loadSource(source) {
        state.active = source;
        state.loading = true;
        state.list = [];
        renderTabs();
        renderList();
        try {
            const res = await fetch(`${API_BASE}/list?source=${encodeURIComponent(source)}`, { headers: authHeaders(), credentials: 'same-origin' });
            if (res.status === 401) {
                // 登录态失效：整块收起来，不让用户看一堆报错
                close();
                await refresh();
                return;
            }
            const data = await res.json();
            if (data && data.available === false) {
                state.sources[source] = false;
                syncEntryUI();
                renderTabs();
                state.list = [];
            } else if (data && data.success === false) {
                throw new Error(data.message || '获取在线收藏失败');
            } else {
                state.list = Array.isArray(data.list) ? data.list : [];
            }
        } catch (e) {
            state.list = [];
            toast('error', e.message || '获取在线收藏失败');
        }
        state.loading = false;
        renderList();
    }

    function openModal() {
        const modal = $('online-fav-modal');
        const content = $('online-fav-modal-content');
        if (!modal) return;
        const list = availableSources();
        if (!list.length) return;
        modal.classList.remove('hidden');
        modal.classList.add('flex');
        setTimeout(() => {
            content.classList.remove('scale-95', 'opacity-0');
            content.classList.add('scale-100', 'opacity-100');
        }, 10);
        loadSource(list[0]);
    }

    function close() {
        const modal = $('online-fav-modal');
        const content = $('online-fav-modal-content');
        if (!modal) return;
        content.classList.remove('scale-100', 'opacity-100');
        content.classList.add('scale-95', 'opacity-0');
        setTimeout(() => {
            modal.classList.remove('flex');
            modal.classList.add('hidden');
        }, 250);
    }

    function openDetail(id, source) {
        close();
        if (window.SongListManager && typeof window.SongListManager.openDetail === 'function') {
            window.SongListManager.openDetail(id, source);
            // 确保切到歌单页（在线收藏入口本来就在歌单页，这里兜底）
            if (typeof window.switchTab === 'function') {
                const view = $('view-songlist');
                if (view && view.classList.contains('hidden')) window.switchTab('songlist');
            }
        }
    }

    window.OnlineFavorites = {
        refresh,
        openModal,
        close,
        selectSource: loadSource,
        open: openDetail,
    };

    // 登录/退出后刷新入口显隐（app.js 的 updateUserUI 会派发 lx-auth-changed）
    window.addEventListener('lx-auth-changed', () => {
        setTimeout(() => { refresh(); }, 200);
    });
    document.addEventListener('DOMContentLoaded', () => { refresh(); });
})();
