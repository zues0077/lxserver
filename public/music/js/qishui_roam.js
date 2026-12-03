/**
 * 汽水漫游（熟悉 / 尝鲜）— A1 前端
 * 复用我们已有的：侧栏 tab 注入范式（同 preference_radio）、dislike 过滤 + 收藏加权
 * （window.PreferenceRadio.applyFeedback）、播放器接入（window.updatePlaylist）。
 *
 * 我们的优势：漫游结果用我们独有的 dislike（含专辑维度/多歌手归一化）过滤，
 * 并接受汽水账号态与匿名态；上游只按 preference_mode 排序，没有反馈调权。
 */
window.QishuiRoam = (function () {
    'use strict';

    const PREF_KEY = 'lx_qishui_roam_pref';
    let preference = 'familiar';
    let overlay = null;
    let sceneList = null;

    function getPref() {
        try { const p = localStorage.getItem(PREF_KEY); return p === 'fresh' ? 'fresh' : 'familiar'; }
        catch (e) { return 'familiar'; }
    }
    function setPref(p) {
        preference = p === 'fresh' ? 'fresh' : 'familiar';
        try { localStorage.setItem(PREF_KEY, preference); } catch (e) { }
        // 登录用户同步到服务端（失败不影响本地）
        try {
            const h = (typeof window.getUserAuthHeaders === 'function') ? window.getUserAuthHeaders() : null;
            if (h && h['x-user-token']) {
                fetch('/api/music/qishui/roam/preference', {
                    method: 'POST',
                    headers: Object.assign({ 'Content-Type': 'application/json' }, h),
                    body: JSON.stringify({ preference }),
                }).catch(function () { });
            }
        } catch (e) { }
    }

    function authHeaders() {
        try { return (typeof window.getUserAuthHeaders === 'function') ? window.getUserAuthHeaders() : {}; }
        catch (e) { return {}; }
    }

    function toast(type, msg) {
        try { if (typeof window.showToast === 'function') window.showToast(type, msg); }
        catch (e) { console.log('[汽水漫游]', msg); }
    }

    /** 拉漫游曲目 → 复用 PreferenceRadio 的反馈调权 → 接入播放器 */
    async function playRoam(mode) {
        const pref = mode || preference;
        toast('info', '正在生成汽水漫游…');
        try {
            const qs = new URLSearchParams();
            qs.set('preference', pref);
            qs.set('count', '30');
            const res = await fetch('/api/music/qishui/roam/feed?' + qs.toString(), { headers: authHeaders() });
            const data = await res.json();
            let list = Array.isArray(data.list) ? data.list : [];
            // 我们的优势：dislike 强过滤 + 收藏歌手加权（上游没有这层）
            if (window.PreferenceRadio && typeof window.PreferenceRadio.applyFeedback === 'function') {
                list = await window.PreferenceRadio.applyFeedback(list);
            }
            if (!list.length) { toast('warning', '汽水漫游暂无可用曲目'); return false; }
            if (typeof window.updatePlaylist === 'function') {
                window.updatePlaylist(list, 0, 'qishui_roam', false);
            } else { toast('warning', '播放器未就绪'); return false; }
            if (typeof window.setPlayMode === 'function') window.setPlayMode('random');
            toast('success', pref === 'fresh' ? '已开始尝鲜漫游' : '已开始熟悉漫游');
            closeOverlay();
            return true;
        } catch (e) {
            console.error('[汽水漫游] 失败', e);
            toast('warning', '汽水漫游失败：' + (e && e.message ? e.message : '网络异常'));
            return false;
        }
    }

    function buildOverlay() {
        if (overlay) return overlay;
        overlay = document.createElement('div');
        overlay.id = 'qishui-roam-overlay';
        overlay.className = 'fixed inset-0 z-[100] hidden items-center justify-center bg-black/60';
        overlay.innerHTML =
            '<div class="t-bg-panel rounded-2xl shadow-2xl w-[92vw] max-w-md p-6">' +
            '<div class="flex items-center justify-between mb-4">' +
            '<h3 class="text-lg font-bold t-text-main"><i class="fas fa-wand-magic-sparkles text-emerald-500 mr-2"></i>汽水漫游</h3>' +
            '<button id="qishui-roam-close" class="t-text-muted hover:text-red-500"><i class="fas fa-times"></i></button>' +
            '</div>' +
            '<p class="text-xs t-text-muted mb-4">熟悉：为你常听的同类好歌；尝鲜：探索你可能喜欢的新风格。</p>' +
            '<div class="flex gap-2 mb-5">' +
            '<button data-mode="familiar" class="qishui-roam-mode flex-1 py-2 rounded-lg border text-sm font-medium"></button>' +
            '<button data-mode="fresh" class="qishui-roam-mode flex-1 py-2 rounded-lg border text-sm font-medium"></button>' +
            '</div>' +
            '<button id="qishui-roam-play" class="w-full py-2.5 rounded-lg bg-emerald-500 text-white font-bold hover:bg-emerald-600">' +
            '<i class="fas fa-play mr-1"></i>开始漫游</button>' +
            '</div>';
        document.body.appendChild(overlay);
        overlay.querySelector('#qishui-roam-close').addEventListener('click', closeOverlay);
        overlay.addEventListener('click', function (e) { if (e.target === overlay) closeOverlay(); });
        overlay.querySelectorAll('.qishui-roam-mode').forEach(function (btn) {
            btn.addEventListener('click', function () {
                setPref(btn.getAttribute('data-mode'));
                syncModeButtons();
            });
        });
        overlay.querySelector('#qishui-roam-play').addEventListener('click', function () { playRoam(preference); });
        return overlay;
    }

    function syncModeButtons() {
        if (!overlay) return;
        overlay.querySelectorAll('.qishui-roam-mode').forEach(function (btn) {
            const active = btn.getAttribute('data-mode') === preference;
            btn.className = 'qishui-roam-mode flex-1 py-2 rounded-lg border text-sm font-medium ' +
                (active ? 'border-emerald-500 bg-emerald-500/10 text-emerald-500' : 't-border-main t-text-muted');
            btn.innerHTML = (btn.getAttribute('data-mode') === 'familiar' ? '熟悉' : '尝鲜');
        });
    }

    function openOverlay() {
        preference = getPref();
        buildOverlay();
        syncModeButtons();
        overlay.classList.remove('hidden');
        overlay.classList.add('flex');
    }
    function closeOverlay() {
        if (!overlay) return;
        overlay.classList.add('hidden');
        overlay.classList.remove('flex');
    }

    function injectMenu() {
        if (document.getElementById('tab-qishui-roam')) return;
        const anchor = document.getElementById('tab-pref-radio');
        if (!anchor || !anchor.parentElement) return;
        const li = document.createElement('li');
        li.innerHTML =
            '<div class="flex items-center pr-3">' +
            '<a href="#" id="tab-qishui-roam" ' +
            'class="flex-1 flex items-center px-6 py-3 t-text-muted hover:t-bg-main transition-colors duration-200">' +
            '<i class="fas fa-compass w-6 text-center"></i>' +
            '<span class="ml-3 font-medium">汽水漫游</span></a>' +
            '</div>';
        anchor.parentElement.insertAdjacentElement('afterend', li);
        li.querySelector('#tab-qishui-roam').addEventListener('click', function (e) {
            e.preventDefault();
            openOverlay();
        });
    }

    // 登录用户从服务端取回偏好
    function syncFromServer() {
        try {
            fetch('/api/music/qishui/roam/profile', { headers: authHeaders() })
                .then(function (r) { return r.json(); })
                .then(function (d) {
                    if (d && d.profile && (d.profile.preference === 'fresh' || d.profile.preference === 'familiar')) {
                        preference = d.profile.preference;
                        try { localStorage.setItem(PREF_KEY, preference); } catch (e) { }
                    }
                }).catch(function () { });
        } catch (e) { }
    }

    function init() {
        injectMenu();
        syncFromServer();
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    return { playRoam, openOverlay, syncFromServer };
})();
