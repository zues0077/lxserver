/**
 * 喜好电台 + 首次喜好向导 (Preference Radio)
 *
 * 首次打开播放器时弹一个简单向导：勾选喜欢的音乐方向（曲风/场景），可多选、可跳过。
 * 之后把这些喜好当关键词去搜真实歌单、取歌，混成候选池随机播放（后端 /api/music/preference/radio）。
 *
 * 不修改现有播放队列/模式逻辑：拿到候选池后调用 app.js 已有的 window.updatePlaylist()
 * 与 window.setPlayMode('random') 接入。入口与弹层由本模块动态注入，index.html 只需加一个 script 标签。
 */
window.PreferenceRadio = (function () {
    'use strict';

    const ONBOARDED_KEY = 'lx_radio_onboarded';
    const TAGS_KEY = 'lx_radio_tags';
    let optionsCache = null;

    function getStoredTags() {
        try {
            const raw = localStorage.getItem(TAGS_KEY);
            const arr = raw ? JSON.parse(raw) : [];
            return Array.isArray(arr) ? arr : [];
        } catch (e) { return []; }
    }

    function isOnboarded() {
        return localStorage.getItem(ONBOARDED_KEY) === '1';
    }

    function markOnboarded(tags) {
        localStorage.setItem(ONBOARDED_KEY, '1');
        if (Array.isArray(tags)) localStorage.setItem(TAGS_KEY, JSON.stringify(tags));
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

    /** 按选中的喜好拉取候选池并接入播放器 */
    async function playByTags(tags, notify) {
        const chosen = Array.isArray(tags) ? tags.filter(Boolean) : [];
        if (!chosen.length) return false;
        if (notify && typeof window.showToast === 'function') {
            window.showToast('info', '正在按你的喜好生成电台…');
        }
        try {
            const res = await fetch('/api/music/preference/radio?tags=' + encodeURIComponent(chosen.join(',')));
            const data = await res.json();
            const list = Array.isArray(data.list) ? data.list : [];
            if (!list.length) return false;
            if (typeof window.updatePlaylist === 'function') {
                // 参数：列表、起始索引、scope、是否加入默认列表（false = 不污染默认列表）
                window.updatePlaylist(list, 0, 'preference_radio', false);
            } else {
                return false;
            }
            if (typeof window.setPlayMode === 'function') window.setPlayMode('random');
            return true;
        } catch (e) {
            console.error('[喜好电台] 生成失败', e);
            return false;
        }
    }

    /** 打开向导弹层 */
    async function openWizard(force) {
        const tags = await loadOptions();
        if (!tags.length) return; // 后端没返回选项就不打扰用户

        let selected = getStoredTags().slice();
        const overlay = document.getElementById('pref-radio-overlay') || createOverlay();
        const grid = overlay.querySelector('#pref-radio-grid');
        grid.innerHTML = '';
        tags.forEach(function (t) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'pref-radio-chip' + (selected.indexOf(t.id) >= 0 ? ' selected' : '');
            btn.textContent = t.name || t.id;
            btn.dataset.tag = t.id;
            btn.addEventListener('click', function () {
                const i = selected.indexOf(t.id);
                if (i >= 0) { selected.splice(i, 1); btn.classList.remove('selected'); }
                else { selected.push(t.id); btn.classList.add('selected'); }
            });
            grid.appendChild(btn);
        });

        const title = overlay.querySelector('#pref-radio-title');
        if (title) title.textContent = force ? '重新选择喜好' : '你喜欢听什么？';
        const hint = overlay.querySelector('#pref-radio-hint');
        if (hint) hint.textContent = '选几个你喜欢的曲风，之后会按你的喜好随机播放。可随时在侧栏重设。';

        overlay.classList.remove('hidden');
        // 保存
        overlay.querySelector('#pref-radio-save').onclick = async function () {
            if (!selected.length) {
                if (typeof window.showToast === 'function') window.showToast('info', '至少选一个喜好');
                return;
            }
            markOnboarded(selected);
            overlay.classList.add('hidden');
            await playByTags(selected, true);
        };
        // 跳过：标记完成、用热歌兜底（传兜底词让后端回退热歌随机，而非空数组）
        overlay.querySelector('#pref-radio-skip').onclick = async function () {
            markOnboarded([]);
            overlay.classList.add('hidden');
            await playByTags(['热歌'], false);
        };
    }

    function createOverlay() {
        const wrap = document.createElement('div');
        wrap.id = 'pref-radio-overlay';
        wrap.className = 'hidden fixed inset-0 z-[9500] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm';
        wrap.innerHTML =
            '<div class="w-full max-w-lg rounded-2xl bg-white dark:bg-gray-900 shadow-2xl border border-gray-200 dark:border-gray-700 p-6">' +
            '  <h2 id="pref-radio-title" class="text-xl font-bold mb-1 t-text-main">你喜欢听什么？</h2>' +
            '  <p id="pref-radio-hint" class="text-sm t-text-muted mb-4">选几个你喜欢的曲风，之后会按你的喜好随机播放。</p>' +
            '  <div id="pref-radio-grid" class="flex flex-wrap gap-2 mb-6"></div>' +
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

    /** 在侧栏动态插入「喜好电台」入口（放在「排行榜」之后） */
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
            const stored = getStoredTags();
            if (stored.length) {
                playByTags(stored, true); // 已有喜好：直接按喜好播放
            } else {
                openWizard(true); // 没喜好：打开向导
            }
        });
        li.querySelector('#tab-pref-radio-reset').addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            openWizard(true); // 随时重设喜好
        });
    }

    function init() {
        injectMenu();
        // 首次打开：没做过向导就弹一次（延后 1s，避免与其它启动弹层争抢）
        if (!isOnboarded()) {
            setTimeout(function () { openWizard(false); }, 1000);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    return { openWizard: openWizard, playByTags: playByTags, isOnboarded: isOnboarded };
})();
