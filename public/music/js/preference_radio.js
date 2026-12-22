/**
 * 随心听 + 首次喜好向导 (Preference Radio) — 阶段2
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
    // 反馈调权：收藏歌手加权 + dislike 强过滤 + 会话跳过降权（3.2，见下方 skip 判定）。
    // 之前「跳过降权」做不下去，是因为没有「人工跳过 vs 自然播完」的区分信号；
    // 现在直接监听 <audio> 自身事件：ended=自然播完、error=解析失败自动顺延，
    // 两者都不算跳过；只有「既非 ended 也非 error 却换歌了、且没播到一半」才判为人工跳过。

    // ---- 3.2 会话跳过记录 / 续拉状态 ----
    const skippedSongKeys = new Map(); // songKey -> 次数
    const skippedSingers = new Map();  // 歌手名 -> 次数
    let audioEl = null;
    let skipWatchTimer = null;
    let naturalEndPending = false;
    let errorPending = false;
    let lastWatch = { song: null, currentTime: 0, duration: 0 };
    let activeProfile = { tags: [], artists: [] };
    let appendTimer = null;
    let appendRound = 0;
    let appending = false;
    let seenKeys = new Set();
    let lastAppendSongKey = '';
    let tasteCache = { artistsKey: '', tags: [] };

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

    /** 与后端 radioSongKey 同口径：source|id */
    function songKey(s) {
        const src = String((s && (s.source || (s.meta && s.meta.source))) || '');
        const id = String((s && (s.songmid != null ? s.songmid : (s.id != null ? s.id : (s.songId != null ? s.songId : (s.meta && s.meta.songId))))) || '');
        return id ? src + '|' + id : '';
    }

    function primarySinger(s) {
        const raw = (s && s.singer) || '';
        const str = Array.isArray(raw) ? raw.map(function (x) { return x && x.name ? x.name : x; }).filter(Boolean).join('、') : String(raw);
        return str.split(/[、,，\/]|\s*(?:feat\.?|ft\.?|featuring|&)\s*/i).map(function (x) { return x.trim(); }).filter(Boolean)[0] || '';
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
        // 3) 会话跳过降权（3.2）：跳过的歌沉底、跳过的歌手整体降权；只在本会话内存里，不落盘
        try {
            if (skippedSongKeys.size || skippedSingers.size) {
                const score = function (s) {
                    let w = 0;
                    const k = songKey(s);
                    if (k && skippedSongKeys.has(k)) w -= 2;
                    const singer = primarySinger(s);
                    if (singer && skippedSingers.has(singer)) w -= 1;
                    return w;
                };
                out = out.slice().map(function (s, i) { return { s: s, i: i, w: score(s) }; })
                    .sort(function (a, b) { return (b.w - a.w) || (a.i - b.i); })
                    .map(function (x) { return x.s; });
            }
        } catch (e) { /* 降权失败保持原顺序 */ }
        return out;
    }

    /** 累计把队列里「已播/已跳过」的 songKey 报给后端排除（3.2 续拉去重） */
    function collectExcludeKeys() {
        const keys = new Set();
        skippedSongKeys.forEach(function (_n, k) { if (k) keys.add(k); });
        try {
            const q = window.currentPlaylist;
            const idx = typeof window.currentIndex === 'number' ? window.currentIndex : 0;
            if (Array.isArray(q)) {
                for (let i = 0; i <= idx && i < q.length; i++) {
                    const k = songKey(q[i]);
                    if (k) keys.add(k);
                }
            }
        } catch (e) { }
        return Array.from(keys).slice(0, 500);
    }

    /** 取 3.3 红心反推出来的口味标签（登录用户才有红心列表；结果按艺人名单缓存） */
    async function getTasteTags() {
        try {
            const loved = Array.from(await getLovedSingers()).slice(0, 6);
            if (!loved.length) return [];
            const key = loved.join(',');
            if (tasteCache.artistsKey === key) return tasteCache.tags;
            const qs = new URLSearchParams();
            qs.set('artists', key);
            const res = await fetch('/api/music/preference/taste?' + qs.toString());
            const data = await res.json();
            const tags = (data && Array.isArray(data.list)) ? data.list.map(String).filter(Boolean) : [];
            tasteCache = { artistsKey: key, tags };
            return tags;
        } catch (e) { return []; }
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
            // 3.3 动态画像：把红心反推出来的口味标签并进本次画像（不影响用户存下的原始选择）
            let mergedTags = t.slice();
            try {
                const taste = await getTasteTags();
                if (taste.length) {
                    taste.forEach(function (x) { if (mergedTags.indexOf(x) < 0) mergedTags.push(x); });
                    mergedTags = mergedTags.slice(0, 16);
                }
            } catch (e) { /* 反推失败就用原始喜好 */ }
            const qs = new URLSearchParams();
            qs.set('tags', mergedTags.join(','));
            if (a.length) qs.set('artists', a.join(','));
            const res = await fetch('/api/music/preference/radio?' + qs.toString());
            const data = await res.json();
            let list = Array.isArray(data.list) ? data.list : [];
            list = await applyFeedback(list);
            if (!list.length) return false;
            activeProfile = { tags: mergedTags.slice(), artists: a.slice() };
            appendRound = 0;
            seenKeys = new Set(list.map(songKey).filter(Boolean));
            if (typeof window.updatePlaylist === 'function') {
                window.updatePlaylist(list, 0, 'preference_radio', false);
            } else { return false; }
            if (typeof window.setPlayMode === 'function') window.setPlayMode('random');
            startSkipWatch();
            startAutoAppend();
            return true;
        } catch (e) {
            console.error('[随心听] 生成失败', e);
            return false;
        }
    }

    /** 3.2 队列尾部续拉：剩余 ≤3 首时按画像换平台/页码再拉一批，排除已播/已跳过/已 dislike */
    function startAutoAppend() {
        if (appendTimer) clearInterval(appendTimer);
        appendTimer = setInterval(async function () {
            if (appending) return;
            // 用户切去听别的歌单/别的模式就停手，不往别人的队列尾巴塞歌
            if (typeof window.currentPlayingScope === 'string' && window.currentPlayingScope !== 'preference_radio') {
                stopAutoAppend();
                return;
            }
            if (!activeProfile.tags.length && !activeProfile.artists.length) return;
            let remaining = -1;
            try {
                const q = window.currentPlaylist;
                const idx = window.currentIndex || 0;
                if (Array.isArray(q)) remaining = q.length - 1 - idx;
            } catch (e) { }
            if (remaining < 0 || remaining > 3) return; // 拿不到队列或还早，不折腾
            const headKey = (function () { try { const q = window.currentPlaylist; return songKey(q[idx]) || ''; } catch (e) { return ''; } })();
            if (headKey && headKey === lastAppendSongKey) return; // 同一首歌不重复续拉
            appending = true;
            try {
                appendRound += 1;
                const exclude = collectExcludeKeys();
                const qs = new URLSearchParams();
                qs.set('tags', activeProfile.tags.join(','));
                if (activeProfile.artists.length) qs.set('artists', activeProfile.artists.join(','));
                qs.set('round', String(appendRound));
                if (exclude.length) qs.set('excludeKeys', exclude.join(','));
                const res = await fetch('/api/music/preference/more?' + qs.toString());
                const data = await res.json();
                let list = Array.isArray(data.list) ? data.list : [];
                list = list.filter(function (s) { const k = songKey(s); return k && !seenKeys.has(k); });
                list = await applyFeedback(list);
                if (list.length && typeof window.appendToPlaylist === 'function') {
                    window.appendToPlaylist(list);
                    list.forEach(function (s) { seenKeys.add(songKey(s)); });
                    lastAppendSongKey = headKey;
                } else {
                    lastAppendSongKey = headKey; // 空结果也记一笔，避免每 6 秒重复打同一请求
                }
            } catch (e) { console.warn('[随心听] 续拉失败', e); }
            finally { appending = false; }
        }, 6000);
    }

    function stopAutoAppend() { if (appendTimer) { clearInterval(appendTimer); appendTimer = null; } }

    /**
     * 3.2 切歌监听：区分「人工跳过」与「自然播完 / 出错自动顺延」。
     *   - audio 触发 ended  → 自然播完，不打跳过标记
     *   - audio 触发 error  → 解析失败，app.js 会自动 next，不算用户跳过
     *   - 其它情况下 currentPlayingSong 变了，且上一首实际播放时长 < 一半（或 < 20 秒）→ 判人工跳过
     */
    function startSkipWatch() {
        if (skipWatchTimer) return;
        try { audioEl = document.getElementById('audio-player'); } catch (e) { audioEl = null; }
        if (audioEl) {
            audioEl.addEventListener('ended', function () {
                naturalEndPending = true;
                // 单曲循环时 ended 后还是同一首（currentPlayingSong 不变，判定分支不会消费这个标记），
                // 3 秒后自动清掉，避免下次人工切歌被误判成「自然播完」
                setTimeout(function () { naturalEndPending = false; }, 3000);
            });
            audioEl.addEventListener('error', function () {
                errorPending = true;
                setTimeout(function () { errorPending = false; }, 3000);
            });
        }
        lastWatch = { song: window.currentPlayingSong || null, currentTime: 0, duration: 0 };
        skipWatchTimer = setInterval(function () {
            try {
                const cur = window.currentPlayingSong || null;
                const ct = audioEl ? Number(audioEl.currentTime) || 0 : 0;
                const dur = audioEl ? Number(audioEl.duration) || 0 : 0;
                if (cur && cur === lastWatch.song) {
                    lastWatch.currentTime = ct;
                    lastWatch.duration = dur;
                    return;
                }
                // 切歌发生了：先判定上一首是不是被人工跳过
                const prev = lastWatch.song;
                if (prev && !naturalEndPending && !errorPending) {
                    const played = lastWatch.currentTime;
                    const total = lastWatch.duration;
                    const shortLived = total > 0 ? played < total * 0.5 : played < 20;
                    if (shortLived) {
                        const k = songKey(prev);
                        if (k) skippedSongKeys.set(k, (skippedSongKeys.get(k) || 0) + 1);
                        const singer = primarySinger(prev);
                        if (singer) skippedSingers.set(singer, (skippedSingers.get(singer) || 0) + 1);
                    }
                }
                naturalEndPending = false;
                errorPending = false;
                lastWatch = { song: cur, currentTime: 0, duration: 0 };
            } catch (e) { }
        }, 1000);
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

        // 3.3 红心反推口味：拿收藏歌手的歌单口味词，作为「已自动识别」提示给用户看（异步，不阻塞向导）
        const tasteBox = overlay.querySelector('#pref-radio-taste');
        if (tasteBox) tasteBox.textContent = '';
        getTasteTags().then(function (taste) {
            if (!tasteBox) return;
            if (!taste.length) { tasteBox.textContent = '还没有红心歌曲 —— 收藏几首歌后，这里会自动识别你的口味。'; return; }
            tasteBox.textContent = '从你的红心歌曲识别出口味：' + taste.join(' · ') + '（已自动并入本次电台）';
        }).catch(function () { });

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
            '  <div id="pref-radio-taste" class="text-xs t-text-muted mb-4 min-h-[1rem]"></div>' +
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

    /** 在侧栏动态插入「随心听」入口 */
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
            '<span class="ml-3 font-medium">随心听</span></a>' +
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
        /** 关掉向导/弹层（平台模式打开时由 platform_modes 调用，避免两层弹窗叠一起） */
        closePanel: function () {
            const overlay = document.getElementById('pref-radio-overlay');
            if (overlay) overlay.classList.add('hidden');
        },
        /** 3.3 供外部读取当前红心反推出的口味标签（调试/展示用） */
        getTasteTags: getTasteTags,
        stopAutoAppend: stopAutoAppend,
    };
})();
