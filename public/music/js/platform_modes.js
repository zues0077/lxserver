/**
 * 平台模式（借用各平台云端推荐算法）—— 前端侧栏下拉。
 *
 * 与「随心听」严格分开：随心听是 lxserver 独有的跨全平台私人电台，
 * 本模块只收「借别家算法」的模式：汽水漫游（匿名）、网易云心动（wy 账号）、
 * 咪咕畅听（mg 账号）、QQ 个性电台（第二梯队，显隐占位）。
 *
 * 显隐按「模式」判断，数据来自 /api/music/modes/availability（只回布尔、不含 Cookie）。
 * 所有模式拿到列表后统一走 PreferenceRadio.applyFeedback（dislike 过滤 + 收藏歌手加权），
 * 再调 window.updatePlaylist + setPlayMode('order')，由本模块负责队列尾部自动续拉。
 */
window.PlatformModes = (function () {
    'use strict';

    const STORAGE_KEY = 'lx_platform_mode';
    // 汽水漫游偏好：原 qishui_roam.js 已不再引入（它的侧栏入口已并入本下拉），
    // 这里接手它的偏好存取（localStorage + 登录用户同步服务端），key 沿用旧的以免丢用户设置。
    const QISHUI_PREF_KEY = 'lx_qishui_roam_pref';
    const MODES = [
        { id: 'qishui_roam', name: '汽水漫游', desc: '熟悉 / 尝鲜 · 云端推荐流', icon: 'fas fa-compass', color: '#06b6d4' },
        { id: 'netease_heartbeat', name: '网易云心动', desc: '当前歌 + 红心 → 相似流', icon: 'fas fa-heart', color: '#ef4444' },
        { id: 'migu_listen_freely', name: '咪咕畅听', desc: '默认 / 新鲜 / 熟悉 + 场景', icon: 'fas fa-wand-magic-sparkles', color: '#6366f1' },
        { id: 'qq_radio', name: 'QQ 个性电台', desc: '猜你喜欢 · 云端连续流', icon: 'fas fa-broadcast-tower', color: '#f59e0b' },
    ];
    const MIGU_FIXED = ['默认模式', '新鲜模式', '熟悉模式'];
    // QQ 个性电台没有可选参数：from 位由每批轮转（0/1/2，实测各出不同一批），
    // 这里用一个固定占位 option，避免 start() 里 !option 的守卫拦下。
    const QQ_RADIO_OPTION = 'radio';
    const QQ_RADIO_FROM_MAX = 2;
    let qqRadioFrom = 0;
    const MIGU_SCENES = ['国风', '国风说唱', '听杰伦', '通勤', '专注', '运动', '助眠', 'KTV必点', '疗愈', '怀旧老歌', '快乐时光', '动感DJ', '粤语', '听相声'];
    const MIGU_MAP = {
        '默认模式': '701000', '新鲜模式': '701002', '熟悉模式': '701001',
        '国风': '701011', '国风说唱': '701074', '听杰伦': '701012', '通勤': '701006',
        '专注': '701005', '运动': '701003', '助眠': '701008', 'KTV必点': '701028',
        '疗愈': '701070', '怀旧老歌': '701027', '快乐时光': '701044', '动感DJ': '703019',
        '粤语': '701019', '听相声': '701067',
    };

    let availability = null;
    let availabilityHints = {};
    let active = null;         // { id, option, label }
    let menuEl = null;
    let subEl = null;
    let appendTimer = null;
    let appending = false;
    let seenKeys = new Set();

    function authHeaders() {
        try { return (typeof window.getUserAuthHeaders === 'function') ? window.getUserAuthHeaders() : {}; }
        catch (e) { return {}; }
    }
    function toast(type, msg) {
        try { if (typeof window.showToast === 'function') window.showToast(type, msg); }
        catch (e) { console.log('[平台模式]', msg); }
    }
    function getStoredMode() {
        try { const v = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); return v && typeof v === 'object' ? v : null; }
        catch (e) { return null; }
    }
    function setStoredMode(v) {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(v)); } catch (e) { }
    }
    function songKey(s) {
        return String((s && (s.source || '')) + '|' + (s && (s.songmid || s.id || s.meta && s.meta.songId || s.name || '')));
    }
    /** 任意来源的当前播放歌曲（跨源开网易云心动用）：返回 { id, name, singer } 或 null */
    function currentSongForSeed() {
        try {
            const s = window.currentPlayingSong;
            if (!s) return null;
            if (s.source === 'wy') {
                const id = Number(s.songId || s.meta?.songId || (typeof s.id === 'number' ? s.id : 0));
                if (id > 0) return { id, name: String(s.name || ''), singer: String(s.singer || '') };
            }
            const name = String(s.name || '').trim();
            if (!name) return null;
            return { id: 0, name, singer: String(s.singer || '').trim() };
        } catch (e) { return null; }
    }

    function getQishuiPref() {
        try { return localStorage.getItem(QISHUI_PREF_KEY) === 'fresh' ? 'fresh' : 'familiar'; }
        catch (e) { return 'familiar'; }
    }
    function setQishuiPref(p) {
        const v = p === 'fresh' ? 'fresh' : 'familiar';
        try { localStorage.setItem(QISHUI_PREF_KEY, v); } catch (e) { }
        try {
            const h = authHeaders();
            if (h && (h['x-user-token'] || h['x-user-password'])) {
                fetch('/api/music/qishui/roam/preference', {
                    method: 'POST',
                    headers: Object.assign({ 'Content-Type': 'application/json' }, h),
                    body: JSON.stringify({ preference: v }),
                }).catch(function () { });
            }
        } catch (e) { }
    }
    /** 登录用户从服务端取回汽水偏好（旧 qishui_roam.js 的 syncFromServer 职责） */
    function syncQishuiPrefFromServer() {
        try {
            fetch('/api/music/qishui/roam/profile', { headers: authHeaders() })
                .then(function (r) { return r.json(); })
                .then(function (d) {
                    if (d && d.profile && (d.profile.preference === 'fresh' || d.profile.preference === 'familiar')) {
                        try { localStorage.setItem(QISHUI_PREF_KEY, d.profile.preference); } catch (e) { }
                    }
                }).catch(function () { });
        } catch (e) { }
    }

    async function loadAvailability() {
        try {
            const res = await fetch('/api/music/modes/availability', { headers: authHeaders() });
            const data = await res.json();
            availability = data && data.modes ? data.modes : {};
            availabilityHints = data && data.hints ? data.hints : {};
        } catch (e) {
            // 失败时保守显隐：只留匿名可用的汽水漫游，避免 4 个模式全显示后点进去才报错
            availability = { qishui_roam: true, netease_heartbeat: false, migu_listen_freely: false, qq_radio: false };
            availabilityHints = {};
        }
        renderMenu();
    }

    function visibleModes() {
        const av = availability || {};
        return MODES.filter(m => av[m.id] !== false);
    }

    function renderMenu() {
        if (!menuEl) return;
        const vis = visibleModes();
        menuEl.innerHTML = vis.map(m =>
            '<div class="pm-item flex items-center gap-2.5 px-2.5 py-2 rounded-lg cursor-pointer transition-colors ' +
            (active && active.id === m.id ? 'bg-emerald-500/10 text-emerald-500' : 'hover:t-bg-main t-text-main') + '" data-mode="' + m.id + '">' +
            '<i class="' + m.icon + ' w-5 text-center" style="color:' + m.color + '"></i>' +
            '<span class="flex-1 min-w-0"><b class="block text-[13px] font-medium leading-tight">' + m.name + '</b>' +
            '<small class="block text-[10px] t-text-muted truncate">' + m.desc + '</small></span>' +
            '<i class="fas fa-chevron-right text-[10px] t-text-muted"></i></div>'
        ).join('');
        menuEl.querySelectorAll('.pm-item').forEach(el => {
            el.addEventListener('click', function (e) {
                e.stopPropagation();
                const mode = MODES.find(x => x.id === el.dataset.mode);
                if (mode) openSub(mode);
            });
        });
        if (!vis.length) {
            const unlocked = Object.keys(availabilityHints || {}).length;
            menuEl.innerHTML = '<div class="px-3 py-2 text-xs t-text-muted">' +
                (unlocked ? '登录并配置对应平台账号后解锁更多模式' : '暂无可用平台模式') + '</div>';
        }
    }

    function closeSub() {
        if (subEl) subEl.remove();
        subEl = null;
    }
    function closeAll() {
        if (menuEl) menuEl.classList.add('hidden');
        closeSub();
    }

    function openSub(mode) {
        closeSub();
        closeTastePanel();
        const wrap = document.createElement('div');
        wrap.id = 'pm-overlay';
        wrap.className = 'fixed inset-0 z-[110] hidden items-center justify-center bg-black/60';
        wrap.innerHTML =
            '<div class="t-bg-panel rounded-2xl shadow-2xl w-[92vw] max-w-md p-6 max-h-[85vh] overflow-auto">' +
            '<div class="flex items-center justify-between mb-3">' +
            '<h3 class="text-lg font-bold t-text-main"><i class="' + mode.icon + ' text-emerald-500 mr-2"></i>' + mode.name + '</h3>' +
            '<button class="pm-close t-text-muted hover:text-red-500"><i class="fas fa-times"></i></button></div>' +
            '<div class="pm-body"></div></div>';
        document.body.appendChild(wrap);
        subEl = wrap;
        wrap.querySelector('.pm-close').onclick = closeAll;
        wrap.addEventListener('click', function (e) { if (e.target === wrap) closeAll(); });
        const body = wrap.querySelector('.pm-body');

        if (mode.id === 'qishui_roam') {
            const pref = getQishuiPref();
            body.innerHTML =
                '<p class="text-xs t-text-muted mb-4">熟悉：常听的同类好歌；尝鲜：探索新风格。</p>' +
                '<div class="flex gap-2 mb-5">' +
                '<button data-v="familiar" class="pm-chip flex-1 py-2 rounded-lg border text-sm font-medium">熟悉</button>' +
                '<button data-v="fresh" class="pm-chip flex-1 py-2 rounded-lg border text-sm font-medium">尝鲜</button></div>' +
                '<button class="pm-play w-full py-2.5 rounded-lg bg-emerald-500 text-white font-bold hover:bg-emerald-600">' +
                '<i class="fas fa-play mr-1"></i>开始漫游</button>';
            let chosen = pref;
            const sync = () => body.querySelectorAll('.pm-chip').forEach(b => {
                const on = b.dataset.v === chosen;
                b.className = 'pm-chip flex-1 py-2 rounded-lg border text-sm font-medium ' +
                    (on ? 'border-emerald-500 bg-emerald-500/10 text-emerald-500' : 't-border-main t-text-muted');
            });
            body.querySelectorAll('.pm-chip').forEach(b => b.onclick = () => { chosen = b.dataset.v; sync(); });
            sync();
            body.querySelector('.pm-play').onclick = () => start(mode, chosen);
        } else if (mode.id === 'netease_heartbeat') {
            body.innerHTML =
                '<p class="text-xs t-text-muted mb-4">以<strong>当前正在听的歌</strong>为起点，结合你的红心画像持续推荐相似好歌。</p>' +
                '<div id="pm-wy-seed" class="text-xs px-3 py-2 rounded-lg t-bg-main t-text-muted mb-4"></div>' +
                '<button class="pm-play w-full py-2.5 rounded-lg bg-emerald-500 text-white font-bold hover:bg-emerald-600">' +
                '<i class="fas fa-heart mr-1"></i>开启心动模式</button>';
            const seed = currentSongForSeed();
            let hintText = '';
            if (seed && seed.id) {
                hintText = '当前种子歌曲 ID：' + seed.id + '（网易云 wy）';
            } else if (seed) {
                hintText = '当前歌：' + seed.name + (seed.singer ? ' · ' + seed.singer : '') +
                    '（网易搜同名曲当种子，搜不到按你的红心画像出流）';
            } else {
                hintText = '当前没有在播歌曲，将直接按你的网易云红心画像出流';
            }
            body.querySelector('#pm-wy-seed').textContent = hintText;
            // 任意源可开：wy 直接给 id；别的源给 歌名+歌手 让后端映射；无歌给空（后端 songId:0 纯画像）
            const option = seed ? (seed.id ? ('id:' + seed.id) : ('kw:' + seed.name + '\t' + seed.singer)) : 'kw:\t';
            body.querySelector('.pm-play').onclick = () => start(mode, option);
        } else if (mode.id === 'migu_listen_freely') {
            body.innerHTML =
                '<div class="text-xs t-text-muted font-semibold mb-2">固定模式</div>' +
                '<div class="flex flex-wrap gap-2 mb-4">' +
                MIGU_FIXED.map(n => '<button data-v="' + n + '" class="pm-chip px-3 py-1.5 rounded-full border text-xs">' + n + '</button>').join('') + '</div>' +
                '<div class="text-xs t-text-muted font-semibold mb-2">场景</div>' +
                '<div class="flex flex-wrap gap-2 mb-5">' +
                MIGU_SCENES.map(n => '<button data-v="' + n + '" class="pm-chip px-3 py-1.5 rounded-full border text-xs">' + n + '</button>').join('') + '</div>' +
                '<button class="pm-play w-full py-2.5 rounded-lg bg-emerald-500 text-white font-bold hover:bg-emerald-600">' +
                '<i class="fas fa-play mr-1"></i>开始畅听</button>';
            const stored = getStoredMode();
            let chosen = (stored && stored.id === mode.id && stored.option) ? stored.option : '默认模式';
            const sync = () => body.querySelectorAll('.pm-chip').forEach(b => {
                const on = b.dataset.v === chosen;
                b.className = 'pm-chip ' + (MIGU_FIXED.includes(b.dataset.v) ? 'px-3 py-1.5' : 'px-3 py-1.5') +
                    ' rounded-full border text-xs ' + (on ? 'border-emerald-500 bg-emerald-500/10 text-emerald-500' : 't-border-main t-text-muted');
            });
            body.querySelectorAll('.pm-chip').forEach(b => b.onclick = () => { chosen = b.dataset.v; sync(); });
            sync();
            body.querySelector('.pm-play').onclick = () => start(mode, chosen);
        } else if (mode.id === 'qq_radio') {
            body.innerHTML =
                '<p class="text-xs t-text-muted mb-4">QQ 音乐「猜你喜欢」个性电台：按你的听歌画像持续出歌，每次 5 首，队列尾部自动续。</p>' +
                '<button class="pm-play w-full py-2.5 rounded-lg bg-emerald-500 text-white font-bold hover:bg-emerald-600">' +
                '<i class="fas fa-broadcast-tower mr-1"></i>开启个性电台</button>';
            body.querySelector('.pm-play').onclick = () => start(mode, QQ_RADIO_OPTION);
        } else {
            body.innerHTML = '<p class="text-xs t-text-muted">该模式暂无可用操作。</p>';
        }
        wrap.classList.remove('hidden');
        wrap.classList.add('flex');
    }

    function closeTastePanel() {
        try { if (window.PreferenceRadio && window.PreferenceRadio.closePanel) window.PreferenceRadio.closePanel(); }
        catch (e) { }
    }

    async function fetchBatch(mode, option, append) {
        const headers = authHeaders();
        let url = '';
        if (mode.id === 'qishui_roam') {
            url = '/api/music/qishui/roam/feed?preference=' + (option === 'fresh' ? 'fresh' : 'familiar') + '&count=30';
        } else if (mode.id === 'netease_heartbeat') {
            // option 形态：'id:<网易云歌曲id>' 或 'kw:<歌名>\t<歌手>'（跨源种子，后端搜同名曲兜底）
            let hbUrl = '/api/music/modes/netease/heartbeat?count=10';
            const opt = String(option || '');
            if (opt.indexOf('id:') === 0) {
                hbUrl += '&id=' + encodeURIComponent(opt.slice(3));
            } else {
                const kw = opt.indexOf('kw:') === 0 ? opt.slice(3) : opt;
                const parts = kw.split('\t');
                if (parts[0]) hbUrl += '&name=' + encodeURIComponent(parts[0]);
                if (parts[1]) hbUrl += '&singer=' + encodeURIComponent(parts[1]);
            }
            url = hbUrl;
        } else if (mode.id === 'migu_listen_freely') {
            url = '/api/music/modes/migu/feed?modelId=' + encodeURIComponent(MIGU_MAP[option] || '701000');
        } else if (mode.id === 'qq_radio') {
            // 每批换 from 位（0/1/2 轮转），实测同一个 from 重复拉会撞同一批；
            // 首拉从 0 开始，续拉时轮转能持续出新歌。
            url = '/api/music/modes/qq/radio?from=' + qqRadioFrom + '&num=5';
            qqRadioFrom = (qqRadioFrom + 1) % (QQ_RADIO_FROM_MAX + 1);
        } else {
            return [];
        }
        const res = await fetch(url, { headers });
        let data = {};
        try { data = await res.json(); } catch (_) { throw new Error(mode.name + '返回异常'); }
        if (!res.ok || (data && data.success === false)) {
            throw new Error((data && data.message) || mode.name + '失败');
        }
        let list = Array.isArray(data.list) ? data.list : [];
        if (window.PreferenceRadio && typeof window.PreferenceRadio.applyFeedback === 'function') {
            list = await window.PreferenceRadio.applyFeedback(list);
        }
        if (append) {
            list = list.filter(s => !seenKeys.has(songKey(s)));
        }
        return list;
    }

    /** 把内部 option 转成给人看的标签（'id:123' → 歌名/按种子；'kw:x\ty' → 按歌名匹配；空 → 按红心画像） */
    function modeLabel(mode, option) {
        const opt = String(option || '');
        if (mode.id !== 'netease_heartbeat') return opt;
        if (opt.indexOf('id:') === 0) return '按当前网易云歌';
        if (opt.indexOf('kw:') === 0) {
            const kw = opt.slice(3).trim();
            return kw ? ('按《' + kw.split('\t')[0] + '》') : '按红心画像';
        }
        return '';
    }

    async function start(mode, option) {
        if (!option) { toast('warning', '请先选择一个' + mode.name + '选项'); return; }
        toast('info', '正在生成' + mode.name + '…');
        try {
            const list = await fetchBatch(mode, option, false);
            if (!list.length) { toast('warning', mode.name + '暂无可用曲目'); return; }
            seenKeys = new Set(list.map(songKey));
            const optLabel = mode.id === 'qq_radio' ? '' : modeLabel(mode, option);
            active = { id: mode.id, option, label: mode.name + (optLabel ? ' · ' + optLabel : '') };
            setStoredMode({ id: mode.id, option });
            if (mode.id === 'qishui_roam') {
                setQishuiPref(option === 'fresh' ? 'fresh' : 'familiar');
            }
            closeAll();
            updateTrigger();
            if (typeof window.updatePlaylist === 'function') {
                window.updatePlaylist(list, 0, 'platform_modes', false);
            } else { toast('warning', '播放器未就绪'); return; }
            if (typeof window.setPlayMode === 'function') window.setPlayMode('order');
            startAutoAppend();
            toast('success', '已开启 ' + active.label);
        } catch (e) {
            console.error('[平台模式] 启动失败', e);
            toast('warning', mode.name + '失败：' + (e && e.message ? e.message : '网络异常'));
        }
    }

    function updateTrigger() {
        const label = document.getElementById('pm-trigger-label');
        if (label) label.textContent = active ? active.label : '平台模式';
        const trig = document.getElementById('tab-platform-modes');
        if (trig) trig.classList.toggle('active', !!active);
    }

    /** 队列尾部续拉：每 6 秒检查一次，剩余 ≤3 首时补一批，失败静默不打断播放 */
    function startAutoAppend() {
        clearInterval(appendTimer);
        appendTimer = setInterval(async () => {
            if (!active || appending) return;
            // 用户切去听别的歌单/随心听就停手，不往别人的队列尾巴塞歌
            if (typeof window.currentPlayingScope === 'string' && window.currentPlayingScope !== 'platform_modes') {
                stopAutoAppend();
                return;
            }
            let remaining = -1;
            try {
                const q = window.currentPlaylist;
                const idx = window.currentIndex || 0;
                if (Array.isArray(q)) remaining = q.length - 1 - idx;
            } catch (e) { }
            if (remaining < 0 || remaining > 3) return; // 拿不到队列或还早，不折腾
            appending = true;
            try {
                const mode = MODES.find(m => m.id === active.id);
                const batch = await fetchBatch(mode, active.option, true);
                if (batch.length && typeof window.appendToPlaylist === 'function') {
                    window.appendToPlaylist(batch);
                    batch.forEach(s => seenKeys.add(songKey(s)));
                }
            } catch (e) { console.warn('[平台模式] 续拉失败', e); }
            finally { appending = false; }
        }, 6000);
    }
    function stopAutoAppend() { clearInterval(appendTimer); }

    function injectMenu() {
        if (document.getElementById('tab-platform-modes')) return;
        const anchor = document.getElementById('tab-pref-radio');
        if (!anchor || !anchor.parentElement) return;
        const li = document.createElement('li');
        li.className = 'pref-radio-li';
        li.innerHTML =
            '<div class="flex items-center pr-3">' +
            '<a href="#" id="tab-platform-modes" ' +
            'class="flex-1 flex items-center px-6 py-3 t-text-muted hover:t-bg-main transition-colors duration-200">' +
            '<i class="fas fa-layer-group w-6 text-center"></i>' +
            '<span id="pm-trigger-label" class="ml-3 font-medium">平台模式</span>' +
            '<i class="fas fa-chevron-down ml-auto text-[10px] opacity-60"></i></a></div>';
        anchor.parentElement.insertAdjacentElement('afterend', li);
        li.querySelector('#tab-platform-modes').addEventListener('click', function (e) {
            e.preventDefault();
            if (menuEl && !menuEl.classList.contains('hidden')) { closeAll(); return; }
            closeTastePanel();
            renderMenu();
            const trig = document.getElementById('tab-platform-modes');
            if (trig) {
                const rect = trig.getBoundingClientRect();
                menuEl.style.left = Math.min(rect.right + 6, window.innerWidth - 300) + 'px';
                menuEl.style.top = Math.min(rect.top, window.innerHeight - 320) + 'px';
            }
            menuEl.classList.remove('hidden');
        });
    }

    function init() {
        injectMenu();
        const wrap = document.createElement('div');
        wrap.id = 'pm-dropdown';
        wrap.className = 'fixed z-[105] w-72 p-2 rounded-xl shadow-2xl border t-bg-panel t-border-main hidden';
        wrap.style.left = '16px';
        wrap.style.top = '380px';
        document.body.appendChild(wrap);
        // 下拉定位：贴在「平台模式」侧栏入口旁边（必须在 injectMenu 之后量坐标）
        const trig = document.getElementById('tab-platform-modes');
        if (trig) {
            const rect = trig.getBoundingClientRect();
            wrap.style.left = Math.min(rect.right + 6, window.innerWidth - 300) + 'px';
            wrap.style.top = Math.min(rect.top, window.innerHeight - 320) + 'px';
        }
        menuEl = wrap;
        // 点击外部关闭（用 id 判断，避免 Tailwind 转义类名不稳定）
        document.addEventListener('click', function (e) {
            if (!e.target.closest('#pm-dropdown') && !e.target.closest('#tab-platform-modes') && !e.target.closest('#pm-overlay')) {
                closeAll();
            }
        });
        loadAvailability();
        syncQishuiPrefFromServer();
        // 恢复上次模式的选择（仅更新文案，不自动启动）
        const stored = getStoredMode();
        if (stored) {
            const m = MODES.find(x => x.id === stored.id);
            if (m) {
                const optLabel = m.id === 'qq_radio' ? '' : modeLabel(m, stored.option);
                active = { id: m.id, option: stored.option, label: m.name + (optLabel ? ' · ' + optLabel : '') };
            }
        }
        updateTrigger();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    return {
        loadAvailability,
        getActive: () => active,
        /** 当前激活的是咪咕畅听模式时返回其场景 modelId（701000 等），否则返回 '' */
        getActiveMiguModelId: () => (active && active.id === 'migu_listen_freely') ? (MIGU_MAP[active.option] || '701000') : '',
        stop: () => { stopAutoAppend(); active = null; setStoredMode(null); updateTrigger(); },
    };
})();
