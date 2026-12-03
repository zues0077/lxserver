/**
 * 多平台版本弹窗 + MV 入口（A2 + A3，合并分支）。
 *
 * 设计原则（用户明确要求：做出我们自己的优势，不一味照搬上游五平台方案）：
 *  - A2 不做上游的实体合并（entity_merge）/PagedMusicSearch 大重构——那会破坏我们的
 *    songmid/id/hash 不变式、流式渲染、缓存与换源链路。我们做的是「版本弹窗」：
 *    点一下实时走服务端八源聚合搜索（kw/kg/tx/wy/mg/kglite/soda/bili），列出同曲各平台版本，
 *    一键切换播放。覆盖我们全部音源，比上游只认五平台更全。
 *  - A3 不做 895 行 mvService 和 Plyr vendor（前端体积考量）——MV 按钮直达各平台官方 MV 搜索页，
 *    bili 源直达 B 站（MV 天然载体，我们的差异化优势）。
 *
 * 对外只暴露 window.openVersionsModal(index) / window.openMvSearch(index) 两个函数，
 * 供 app.js 的搜索结果卡片 Actions 列调用。
 */
(function () {
    'use strict';

    const MV_SEARCH = {
        wy: name => `https://music.163.com/#/search/m/?s=${encodeURIComponent(name + ' MV')}`,
        tx: name => `https://y.qq.com/n/ryqq/search?w=${encodeURIComponent(name)}`,
        kg: name => `https://www.kugou.com/yy/html/search.html#searchType=song&searchKeyWord=${encodeURIComponent(name)}`,
        kw: name => `https://www.kuwo.cn/search/list?key=${encodeURIComponent(name)}`,
        mg: name => `https://music.migu.cn/v3/search?keyword=${encodeURIComponent(name)}`,
        bili: name => `https://search.bilibili.com/all?keyword=${encodeURIComponent(name + ' MV')}`,
        soda: name => `https://www.douyin.com/search/${encodeURIComponent(name + ' MV')}`,
        kglite: name => `https://www.kugou.com/yy/html/search.html#searchType=song&searchKeyWord=${encodeURIComponent(name)}`,
    };

    function currentSong(index) {
        const list = window.viewingPlaylist || [];
        return list[Number(index)] || null;
    }

    function toast(type, msg) {
        try { if (typeof window.showToast === 'function') window.showToast(type, msg); }
        catch (e) { console.log('[版本/MV]', msg); }
    }

    /** A3：打开该曲所在平台的官方 MV 搜索页（bili 直达 B 站） */
    window.openMvSearch = function (index) {
        const song = currentSong(index);
        if (!song) return;
        const name = String(song.name || '').trim();
        if (!name) return;
        const build = MV_SEARCH[song.source] || MV_SEARCH.wy;
        try { window.open(build(name), '_blank', 'noopener,noreferrer'); }
        catch (e) { toast('warning', '无法打开 MV 页面'); }
    };

    function normName(s) { return String(s || '').toLowerCase().replace(/\s+/g, '').replace(/[（(].*?[)）]/g, ''); }

    /** A2：实时八源聚合搜索 → 筛同曲 → 弹窗选版本 → 一键播放 */
    window.openVersionsModal = async function (index) {
        const song = currentSong(index);
        if (!song || !song.name) return;
        toast('info', '正在查找各平台版本…');
        let versions = [];
        try {
            const qs = new URLSearchParams({ name: song.name, source: 'all', type: 'song', maxItems: '300' });
            const res = await fetch(`/api/music/search?${qs.toString()}`);
            const data = await res.json();
            const list = Array.isArray(data.list) ? data.list : [];
            const targetName = normName(song.name);
            const targetSinger = normName(song.singer);
            versions = list.filter(item => {
                if (!item || !item.source || item.source === song.source) return false;
                if (normName(item.name) !== targetName) return false;
                // 歌手对得上（或部分重叠）才算同曲，避免同名不同歌
                const singer = normName(item.singer);
                return !targetSinger || !singer || singer.includes(targetSinger.slice(0, 2)) || targetSinger.includes(singer.slice(0, 2));
            });
        } catch (e) {
            console.error('[版本弹窗] 聚合搜索失败', e);
        }

        const overlay = document.createElement('div');
        overlay.className = 'fixed inset-0 z-[100] flex items-center justify-center bg-black/60';
        const rows = versions.length
            ? versions.map((v, i) => {
                const q = JSON.stringify(v).replace(/"/g, '&quot;');
                return `<button data-i="${i}" class="mv-ver-row w-full flex items-center gap-3 px-3 py-2 rounded-lg hover:t-bg-main text-left">
                    <span class="text-xs font-bold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-500">${v.source || '?'}</span>
                    <span class="flex-1 min-w-0 truncate t-text-main text-sm">${String(v.name || '')}</span>
                    <span class="text-xs t-text-muted truncate max-w-[120px]">${String(v.singer || '')}</span>
                    <i class="fas fa-play text-emerald-500"></i>
                </button>`;
            }).join('')
            : '<div class="py-6 text-center t-text-muted text-sm">暂未找到其它平台的同曲版本</div>';
        overlay.innerHTML =
            `<div class="t-bg-panel rounded-2xl shadow-2xl w-[92vw] max-w-lg p-5">
                <div class="flex items-center justify-between mb-3">
                    <h3 class="text-base font-bold t-text-main"><i class="fas fa-layer-group text-emerald-500 mr-2"></i>选择版本 · ${String(song.name || '')}</h3>
                    <button id="mv-ver-close" class="t-text-muted hover:text-red-500"><i class="fas fa-times"></i></button>
                </div>
                <div class="max-h-[60vh] overflow-y-auto space-y-1">${rows}</div>
                <p class="text-[11px] t-text-muted mt-3">来自我们支持的全部音源，点选即切换到该版本播放</p>
            </div>`;
        document.body.appendChild(overlay);
        const close = () => { document.removeEventListener('keydown', onKey); overlay.remove(); };
        const onKey = e => { if (e.key === 'Escape') close(); };
        overlay.querySelector('#mv-ver-close').addEventListener('click', close);
        overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
        document.addEventListener('keydown', onKey);
        overlay.querySelectorAll('.mv-ver-row').forEach(btn => {
            btn.addEventListener('click', () => {
                const v = versions[Number(btn.getAttribute('data-i'))];
                if (!v) return;
                close();
                // 小爱目标：选版本后直接重新投送到音箱（force 跳过投送去重，确保新音源真的下发）
                if (window.XiaoAi && typeof window.XiaoAi.shouldRoute === 'function' && window.XiaoAi.shouldRoute()) {
                    window.XiaoAi.playSong({ ...v }, 0, v.quality || undefined, undefined, 'version_switch', true);
                    toast('success', `已切换到 ${v.source || ''} 版本并投送到小爱`);
                    return;
                }
                // 本机目标：复用我们现有的播放链路，把该版本作为单曲播放（保留 source）
                if (typeof window.updatePlaylist === 'function') {
                    window.updatePlaylist([{ ...v }], 0, 'network_versions', false);
                    toast('success', `已切换到 ${v.source || ''} 版本`);
                } else {
                    toast('warning', '播放器未就绪');
                }
            });
        });
    };
})();
