/**
 * 喜好电台 + 首次喜好向导 (Preference Radio) — 阶段2
 *
 * 首次打开弹向导：选曲风标签 + 选/填艺人种子（可跳过）。之后把这些当关键词搜真实歌单、
 * 取歌，混成候选池随机播放。阶段2增强：
 *   - 多端同步：登录用户把 {tags, artists} 存服务端 preferenceProfile.json，换设备自动取回；未登录纯本地。
 *   - 艺人种子：内置一批艺人卡片 + 自定义输入，艺人名字当关键词走同一条歌单链路。
 *   - 反馈调权：生成池时过滤 dislike、收藏歌手加权、会话内跳过的歌手降权。
 *
 * 不改动现有队列/模式逻辑：拿到池后调 window.updatePlaylist() + window.setPlayMode('random')。
 */
window.PreferenceRadio = (function () {
    'use strict';

    const ONBOARDED_KEY = 'lx_radio_onboarded';
    const TAGS_KEY = 'lx_radio_tags';
    const ARTISTS_KEY = 'lx_radio_artists';
    const PROFILE_API = '/api/user/preference-profile';

    // 内置艺人种子（华语+欧美，头像用现有 singerCover 占位机制；失效自动兜底）
    const BUILTIN_ARTISTS = [
        '周杰伦', '林俊杰', '邓紫棋', '陈奕迅', '薛之谦', '毛不易',
        '五月天', 'Beyond', 'Taylor Swift', 'Ed Sheeran', 'Billie Eilish',
        '周深', '张杰', '李荣浩', '许嵩', '王力宏', '张学友', '刘德华',
    ];

    let optionsCache = null;
    // 反馈调权只保留两种可可靠生效的：收藏歌手加权、dislike 强过滤。
    // 原"跳过降权"因 app.js 没有可区分「跳过 vs 自然播完」的切歌事件，硬接会误伤自然播完的歌，故不实现。

    function isLoggedIn() {
        try {
            const h = (typeof window.getUserAuthHeaders === 'function') ? window.getUserAuthHeaders() : {};
            // 兼容两种认证：新 token 与旧密码头（verifyUserAuth 两种都接受）
            return !!(h['x-user-token'] || h['x-user-password'] || localStorage.getItem('lx_user_token') || localStorage.getItem('lx_user_password'));
        } catch (e) { return false; }
    }

    function getStoredTags() {
        try { const a = JSON.parse(localStorage.getItem(TAGS_KEY) || '[]'); return Array.isArray(a) ? a : []; }
        catch (e) { return []; }
    }
    function getStoredArtists() {
        try { const a = JSON.parse(localStorage.getItem(ARTISTS_KEY) || '[]'); return Array.isArray(a) ? a : []; }
        catch (e) { return []; }
    }
    function saveLocal(tags, artists) {
        localStorage.setItem(ONBOARDED_KEY, '1');
        localStorage.setItem(TAGS_KEY, JSON.stringify(tags || []));
        localStorage.setItem(ARTISTS_KEY, JSON.stringify(artists || []));
    }
    function isOnboarded() { return localStorage.getItem(ONBOARDED_KEY) === '1'; }

    /** 登录后从服务端拉取画像覆盖本地（以服务端为准）；失败静默，继续用本地 */
    async function syncFromServer() {
        if (!isLoggedIn()) return;
        try {
            const headers = (typeof window.getUserAuthHeaders === 'function') ? window.getUserAuthHeaders() : {};
            const res = await fetch(PROFILE_API, { headers });
            if (!res.ok) return;
            const p = await res.json();
            if (p && Array.isArray(p.tags) && (p.tags.length || (p.artists || []).length)) {
                const tags = p.tags.map(String);
                const artists = (p.artists || []).map(function (a) { return typeof a === 'string' ? a : a.name; }).filter(Boolean);
                saveLocal(tags, artists);
            }
        } catch (e) { /* 离线/失败不影响本地体验 */ }
    }

    /** 登录后把本地画像上传服务端；未登录直接跳过 */
    async function syncToServer(tags, artists) {
        if (!isLoggedIn()) return;
        try {
            const headers = Object.assign({ 'Content-Type': 'application/json' },
                (typeof window.getUserAuthHeaders === 'function') ? window.getUserAuthHeaders() : {});
            await fetch(PROFILE_API, {
                method: 'POST', headers,
                body: JSON.stringify({ version: 1, tags: tags || [], artists: (artists || []).map(function (n) { return { name: n }; }) }),
            });
        } catch (e) { /* 上传失败不影响本机播放 */ }
    }

    async function loadOptions() {
        if (optionsCache) return optionsCache;
        try {
            const res = await fetch('/api/music/preference/tags');
            const data = await res.json();
            optionsCache = Array.isArray(data.tags) ? data.tags : [];
        } catch (e) { optionsCache = []; }
        return optionsCache;
    }

    /** 取当前用户的收藏歌手集合（用于加权） */
    async function getLovedSingers() {
        const set = new Set();
        try {
            if (!window.ListStore || typeof window.ListStore.get !== 'function') return set;
            const data = await window.ListStore.get();
            const love = (data && data.loveList) || [];
            love.forEach(function (s) {
                const singer = s && (s.singer || (s.meta && s.meta.singer));
                if (typeof singer === 'string' && singer) set.add(singer);
                else if (Array.isArray(singer)) singer.forEach(function (x) { if (x && x.name) set.add(x.name); });
            });
        } catch (e) { /* 拿不到收藏就不加权 */ }
        return set;
    }

    /** 反馈调权：dislike 强过滤 + 收藏歌手加权 + 会话跳过降权；返回新数组 */
    async function applyFeedback(list) {
        let out = list;
        // 1) dislike 强过滤（立即可见）
        try {
            if (window.DislikeManager && typeof window.DislikeManager.isDisliked === 'function') {
                out = out.filter(function (s) { return !window.DislikeManager.isDisliked(s); });
            }
        } catch (e) { /* 过滤失败就用原列表 */ }
        // 2) 收藏歌手加权（收藏歌手的歌排前面，作为首曲优先）
        try {
            const loved = await getLovedSingers();
            const weight = function (s) {
                const singer = (s && s.singer) || '';
                return loved.has(singer) ? 1 : 0;
            };
            out = out.slice().map(function (s, i) { return { s: s, i: i, w: weight(s) }; })
                .sort(function (a, b) { return (b.w - a.w) || (a.i - b.i); })
                .map(function (x) { return x.s; });
        } catch (e) { /* 加权失败保持原顺序 */ }
        return out;
    }

    /** 按曲风+艺人拉取候选池并接入播放器 */
    async function playByProfile(tags, artists, notify) {
        const t = (Array.isArray(tags) ? tags : []).filter(Boolean);
        const a = (Array.isArray(artists) ? artists : []).filter(Boolean);
        if (!t.length && !a.length) return false;
        if (notify && typeof window.showToast === 'function') {
            window.showToast('info', '正在按你的喜好生成电台…');
        }
        try {
            const qs = new URLSearchParams();
            qs.set('tags', t.join(','));
            if (a.length) qs.set('artists', a.join(','));
            const res = await fetch('/api/music/preference/radio?' + qs.toString());
            const data = await res.json();
            let list = Array.isArray(data.list) ? data.list : [];
            list = await applyFeedback(list);
            if (!list.length) return false;
            if (typeof window.updatePlaylist === 'function') {
                window.updatePlaylist(list, 0, 'preference_radio', false);
            } else { return false; }
            if (typeof window.setPlayMode === 'function') window.setPlayMode('random');
            return true;
        } catch (e) {
            console.error('[喜好电台] 生成失败', e);
            return false;
        }
    }

    // 兼容阶段1 的调用签名：playByTags(tags, notify)
    function playByTags(tags, notify) { return playByProfile(tags, [], notify); }

    /** 渲染艺人卡片区（内置名单 + 自定义输入） */
    function renderArtistArea(overlay, selectedArtists) {
        const wrap = overlay.querySelector('#pref-radio-artists');
        if (!wrap) return;
        wrap.innerHTML = '';
        const label = document.createElement('div');
        label.className = 'text-sm t-text-muted mb-2';
        label.textContent = '喜欢的艺人（可选，点选或自己填）';
        wrap.appendChild(label);
        const grid = document.createElement('div');
        grid.className = 'flex flex-wrap gap-2 mb-2';
        BUILTIN_ARTISTS.forEach(function (name) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'pref-radio-chip' + (selectedArtists.indexOf(name) >= 0 ? ' selected' : '');
            btn.textContent = name;
            btn.dataset.artist = name;
            btn.addEventListener('click', function () {
                const i = selectedArtists.indexOf(name);
                if (i >= 0) { selectedArtists.splice(i, 1); btn.classList.remove('selected'); }
                else { selectedArtists.push(name); btn.classList.add('selected'); }
            });
            grid.appendChild(btn);
        });
        wrap.appendChild(grid);
        const row = document.createElement('div');
        row.className = 'flex gap-2';
        const input = document.createElement('input');
        input.type = 'text';
        input.id = 'pref-radio-artist-input';
        input.placeholder = '输入其他艺人名字，回车添加';
        input.className = 'flex-1 px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-transparent text-sm t-text-main';
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.textContent = '添加';
        addBtn.className = 'px-3 py-2 rounded-lg text-sm bg-emerald-500 text-white';
        function addCustom() {
            // 英文逗号是后端关键词分隔符，艺人名里不允许出现；中文逗号保留
            const v = (input.value || '').trim().replace(/,/g, '');
            if (!v) return;
            // 若内置名单里已有同名艺人，直接把那个卡片设为选中，避免重复 chip / 状态不一致
            const existing = Array.from(grid.querySelectorAll('[data-artist]')).find(function (c) { return c.dataset.artist === v; });
            if (existing) {
                if (selectedArtists.indexOf(v) < 0) { selectedArtists.push(v); existing.classList.add('selected'); }
            } else if (selectedArtists.indexOf(v) < 0) {
                selectedArtists.push(v);
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'pref-radio-chip selected';
                chip.textContent = v;
                chip.dataset.artist = v;
                chip.addEventListener('click', function () {
                    const i = selectedArtists.indexOf(v);
                    if (i >= 0) { selectedArtists.splice(i, 1); chip.classList.remove('selected'); }
                    else { selectedArtists.push(v); chip.classList.add('selected'); } // 可重新点回
                });
                grid.appendChild(chip);
            }
            input.value = '';
        }
        addBtn.addEventListener('click', addCustom);
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addCustom(); } });
        row.appendChild(input);
        row.appendChild(addBtn);
        wrap.appendChild(row);
    }

    /** 打开向导弹层 */
    async function openWizard(force) {
        const tags = await loadOptions();
        if (!tags.length) return;

        let selectedTags = getStoredTags().slice();
        let selectedArtists = getStoredArtists().slice();
        const overlay = document.getElementById('pref-radio-overlay') || createOverlay();
        const grid = overlay.querySelector('#pref-radio-grid');
        grid.innerHTML = '';
        tags.forEach(function (t) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'pref-radio-chip' + (selectedTags.indexOf(t.id) >= 0 ? ' selected' : '');
            btn.textContent = t.name || t.id;
            btn.dataset.tag = t.id;
            btn.addEventListener('click', function () {
                const i = selectedTags.indexOf(t.id);
                if (i >= 0) { selectedTags.splice(i, 1); btn.classList.remove('selected'); }
                else { selectedTags.push(t.id); btn.classList.add('selected'); }
            });
            grid.appendChild(btn);
        });
        renderArtistArea(overlay, selectedArtists);

        const title = overlay.querySelector('#pref-radio-title');
        if (title) title.textContent = force ? '重新选择喜好' : '你喜欢听什么？';

        overlay.classList.remove('hidden');
        overlay.querySelector('#pref-radio-save').onclick = async function () {
            if (!selectedTags.length && !selectedArtists.length) {
                if (typeof window.showToast === 'function') window.showToast('info', '至少选一个曲风或艺人');
                return;
            }
            saveLocal(selectedTags, selectedArtists);
            await syncToServer(selectedTags, selectedArtists);
            overlay.classList.add('hidden');
            await playByProfile(selectedTags, selectedArtists, true);
        };
        overlay.querySelector('#pref-radio-skip').onclick = async function () {
            saveLocal([], []);
            overlay.classList.add('hidden');
            await playByProfile(['热歌'], [], false); // 热歌兜底
        };
    }

    function createOverlay() {
        const wrap = document.createElement('div');
        wrap.id = 'pref-radio-overlay';
        wrap.className = 'hidden fixed inset-0 z-[9500] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm';
        wrap.innerHTML =
            '<div class="w-full max-w-2xl rounded-2xl bg-white dark:bg-gray-900 shadow-2xl border border-gray-200 dark:border-gray-700 p-6 max-h-[90vh] overflow-y-auto">' +
            '  <h2 id="pref-radio-title" class="text-xl font-bold mb-1 t-text-main">你喜欢听什么？</h2>' +
            '  <p class="text-sm t-text-muted mb-3">选几个喜欢的曲风和艺人，之后会按你的喜好随机播放。可随时在侧栏重设。</p>' +
            '  <div class="text-sm t-text-muted mb-2">曲风 / 场景</div>' +
            '  <div id="pref-radio-grid" class="flex flex-wrap gap-2 mb-5"></div>' +
            '  <div id="pref-radio-artists" class="mb-6"></div>' +
            '  <div class="flex justify-end gap-3">' +
            '    <button id="pref-radio-skip" class="px-4 py-2 rounded-lg text-sm t-text-muted hover:t-bg-main">跳过</button>' +
            '    <button id="pref-radio-save" class="px-5 py-2 rounded-lg text-sm bg-emerald-500 text-white hover:bg-emerald-600">开始播放</button>' +
            '  </div>' +
            '</div>';
        document.body.appendChild(wrap);
        const style = document.createElement('style');
        style.textContent =
            '.pref-radio-chip{padding:8px 16px;border-radius:9999px;border:1px solid #d1d5db;' +
            'font-size:14px;background:transparent;cursor:pointer;transition:all .15s}' +
            '.dark .pref-radio-chip{border-color:#4b5563;color:#e5e7eb}' +
            '.pref-radio-chip.selected{background:#10b981;border-color:#10b981;color:#fff}';
        document.head.appendChild(style);
        return wrap;
    }

    /** 在侧栏动态插入「喜好电台」入口 */
    function injectMenu() {
        if (document.getElementById('tab-pref-radio')) return;
        const anchor = document.getElementById('tab-leaderboard');
        if (!anchor || !anchor.parentElement) return;
        const li = document.createElement('li');
        li.className = 'pref-radio-li';
        li.innerHTML =
            '<div class="flex items-center pr-3">' +
            '<a href="#" id="tab-pref-radio" ' +
            'class="flex-1 flex items-center px-6 py-3 t-text-muted hover:t-bg-main transition-colors duration-200">' +
            '<i class="fas fa-magic w-6 text-center"></i>' +
            '<span class="ml-3 font-medium">喜好电台</span></a>' +
            '<button id="tab-pref-radio-reset" title="重新选择喜好" ' +
            'class="pref-radio-reset text-xs t-text-muted hover:text-emerald-500 px-1">' +
            '<i class="fas fa-rotate"></i></button>' +
            '</div>';
        anchor.parentElement.insertAdjacentElement('afterend', li);
        li.querySelector('#tab-pref-radio').addEventListener('click', function (e) {
            e.preventDefault();
            const t = getStoredTags(), a = getStoredArtists();
            if (t.length || a.length) playByProfile(t, a, true);
            else openWizard(true);
        });
        li.querySelector('#tab-pref-radio-reset').addEventListener('click', function (e) {
            e.preventDefault(); e.stopPropagation(); openWizard(true);
        });
    }

    function init() {
        injectMenu();
        // 登录用户先尝试从服务端取回画像，再决定是否弹向导
        if (isLoggedIn()) {
            syncFromServer().then(function () {
                if (!isOnboarded()) setTimeout(function () { openWizard(false); }, 1000);
            });
        } else if (!isOnboarded()) {
            setTimeout(function () { openWizard(false); }, 1000);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    return {
        openWizard: openWizard,
        playByTags: playByTags,
        playByProfile: playByProfile,
        isOnboarded: isOnboarded,
        applyFeedback: applyFeedback,
        BUILTIN_ARTISTS: BUILTIN_ARTISTS,
    };
})();
