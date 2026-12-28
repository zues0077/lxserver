/**
 * 播放层听歌时长上报（listen_report.js）
 *
 * 目标：用户正常听歌时，把「真的听了多久」如实报给服务端，由服务端用平台账号的
 * 凭证去告诉平台（wy 用 Cookie 发 weblog / kglite 用 Cookie 发 upload_songs / tx 用独立 App 长期凭证成对上报听歌行为与最近播放）。这样播放器里
 * 听过的歌也会像官方 App 一样进入账号的播放记录。
 *
 * 几条硬规则（与服务端 playbackReport.ts 的口径对齐）：
 *   1. 只上报「账号取链成功」的播放：/api/music/url 返回的 sourceId === 'account:<source>'。
 *      extra:（汽水/B站服务端通道）、local-cache、preview 等一律不报。
 *   2. 计时用墙钟（performance.now），只在真正在播放时累加；
 *      上传的秒数再与 audio 实际进度取小，避免拖动进度条把时长「刷」上去。
 *   3. 阈值（最短多少秒才算一次有效收听）由服务端 /api/music/config 下发，页面不写死。
 *   4. 次数去重由服务端负责（同账号同歌冷却 / 每日上限 / 最小间隔），前端不做 localStorage 账本。
 *   5. 上报时机：达到阈值后不立刻发，而是在暂停 / 播完 / 切歌 / 页面隐藏时把累计秒数发一次，
 *      否则一首 4 分钟的歌只会记 30 秒。
 *
 * 注意：app.js 里的 currentRecoveryState / audio / currentSourceType 是脚本级 let，
 * 不挂在 window 上，只能用裸标识符 + typeof 判空访问（它们与本文件共享同一全局词法环境）。
 */
(function () {
    'use strict';

    var REPORT_PATH = '/api/music/playback/report';
    var MIN_SECONDS_FALLBACK = 30; // 服务端配置读不到时的保守兜底；读不到配置时本文件不发任何请求
    var MAX_SECONDS_PER_REPORT = 600; // 与草稿口径一致：单次上报最多 600 秒

    var cfg = { enabled: false, minSeconds: MIN_SECONDS_FALLBACK, loaded: false, sources: {} };
    var session = null; // 当前这一「播放实例」的累计状态
    var sessionDisabled = false; // 服务端明确回绝（开关关/无权限/无账号）后，本页暂不再发
    var lastCfgAt = 0; // 最近一次读配置的时刻（节流：每 60 秒最多读一次）

    function nowMs() {
        return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    }

    function todayKey() {
        var d = new Date();
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    function readAudio() {
        try {
            if (typeof audio !== 'undefined' && audio) return audio;
        } catch (e) { /* 忽略 */ }
        return null;
    }

    function readRecoveryState() {
        try {
            if (typeof currentRecoveryState !== 'undefined' && currentRecoveryState) return currentRecoveryState;
        } catch (e) { /* 忽略 */ }
        return null;
    }

    function readSourceType() {
        try {
            if (typeof currentSourceType !== 'undefined') return String(currentSourceType || '');
        } catch (e) { /* 忽略 */ }
        return '';
    }

    function isXiaoAiRouting() {
        try {
            if (typeof isRoutingToXiaoAi === 'function' && isRoutingToXiaoAi()) return true;
        } catch (e) { /* 忽略 */ }
        return false;
    }

    /** 从当前播放上下文里抽出一次性的快照（歌 / 平台 / 取链来源 / 时长） */
    function snapshotContext() {
        var song = (typeof window !== 'undefined' && window.currentPlayingSong) || null;
        var rs = readRecoveryState();
        var source = '';
        if (song && song.source) source = String(song.source);
        if (!source) {
            try {
                if (typeof currentRecoveryState !== 'undefined' && currentRecoveryState && currentRecoveryState.currentSong && currentRecoveryState.currentSong.source) {
                    source = String(currentRecoveryState.currentSong.source);
                }
            } catch (e) { /* 忽略 */ }
        }
        var sourceId = rs && rs.currentApiSourceId ? String(rs.currentApiSourceId) : '';
        // 网易云的曲目 id 取数字部分：songmid / songId / meta.songmid 都可能是候选
        var rawId = '';
        if (song) {
            rawId = song.songmid || song.songId || (song.meta && (song.meta.songmid || song.meta.songId)) || '';
        }
        var songId = String(rawId || '').replace(/^(wy|kglite|kg)_/, '').trim();
        if (source === 'wy') {
            if (!/^\d+$/.test(songId)) songId = '';
        } else if (source === 'kglite') {
            // 概念版：hash 是 32 位 hex；song.hash / meta.hash 优先（songmid 有时是别的）
            var rawHash = (song && (song.hash || (song.meta && song.meta.hash) || song.songmid)) || rawId || '';
            rawHash = String(rawHash || '').replace(/^kglite_/, '').toLowerCase();
            songId = /^[0-9a-f]{32}$/.test(rawHash) ? rawHash : '';
        } else if (source === 'mg') {
            // 咪咕：上报 listen-freely/report 用场景 modelId，songId 留空（服务端对 mg 不校验 songId）
            songId = String((song && (song.songmid || song.meta && song.meta.songId)) || '').replace(/^mg_/, '').trim();
        } else if (source === 'tx') {
            // QQ 音乐：优先取 14 位 songmid（最稳），没有则退到数字 songId；服务端会查详情补齐 songId/auxillaryID
            var txMid = String((song && (song.songmid || (song.meta && song.meta.songmid))) || '').replace(/^tx_/, '').trim();
            songId = txMid || String(rawId || '').replace(/^tx_/, '').trim();
        } else if (source === 'kg') {
            // 酷狗标准版：数字 mxid 或 32 位 hash，服务端统一解析成 mxid
            var kgRaw = String((song && (song.songmid || song.songId || (song.meta && (song.meta.songmid || song.meta.songId)))) || '').replace(/^kg_/, '').trim();
            songId = /^\d+$/.test(kgRaw) ? kgRaw : (/^[0-9a-f]{32}$/.test(kgRaw.toLowerCase()) ? kgRaw.toLowerCase() : '');
        } else if (source === 'kw') {
            // 酷我：时长上报按账号累计，rid 仅用于去重/日志
            songId = String((song && (song.songmid || song.songId || (song.meta && (song.meta.songmid || song.meta.songId)))) || '').replace(/^kw_/, '').trim();
        } else {
            songId = '';
        }
        // 咪咕畅听场景 modelId：只在咪咕畅听模式激活时上报（普通咪咕播放不误刷畅听场景）
        var sceneId = '';
        if (source === 'mg') {
            try {
                if (typeof window !== 'undefined' && window.PlatformModes && typeof window.PlatformModes.getActiveMiguModelId === 'function') {
                    sceneId = String(window.PlatformModes.getActiveMiguModelId() || '');
                }
            } catch (e) { sceneId = ''; }
        }
        var songmid = '';
        if (source === 'tx' && song) {
            songmid = String(song.songmid || (song.meta && song.meta.songmid) || '').trim();
        }
        // 酷狗概念版：mxid = MixSongID = album_audio_id，upload_songs 的 songs[].mxid 就是它。
        // 老数据（歌单里没存过）拿不到时留 0，服务端会按 hash 现查一次。
        var albumAudioId = 0;
        if (source === 'kglite' && song) {
            albumAudioId = Number(song.albumAudioId || (song.meta && song.meta.albumAudioId) || song.MixSongID) || 0;
        }
        var a = readAudio();
        var durationSec = 0;
        if (a && Number.isFinite(a.duration) && a.duration > 0) durationSec = a.duration;
        else if (song && Number(song.interval)) durationSec = Number(song.interval);
        return {
            source: source,
            sourceId: sourceId,
            songId: songId,
            sceneId: sceneId,
            albumAudioId: albumAudioId,
            songmid: songmid,
            durationSec: durationSec,
            sourceType: readSourceType(),
        };
    }

    /** 是否够格上报：必须是账号取链 + 普通播放（不是试听/缓存/投送）+ 该平台的曲目 id 合法 */
    function isEligible(snap) {
        if (!cfg.enabled) return false;
        if (sessionDisabled) return false;
        if (!snap || (snap.source !== 'wy' && snap.source !== 'kglite' && snap.source !== 'mg' && snap.source !== 'tx' && snap.source !== 'kg' && snap.source !== 'kw')) return false;
        // 分平台开关：总闸开着也可能单独关掉某一家（面板里可手动开关）
        if (snap.source === 'mg' ? (!cfg.sources || cfg.sources.mg !== true) : (cfg.sources && cfg.sources[snap.source] === false)) return false;
        if (!snap.sourceId || snap.sourceId !== 'account:' + snap.source) return false;
        if (snap.source === 'mg') {
            // 咪咕畅听：必须在咪咕畅听模式内（sceneId 非空），songId 不做要求
            if (!snap.sceneId) return false;
        } else if (!snap.songId) return false;
        // kglite：没有 mxid 也允许发（服务端按 hash 现查）；但 hash 不合法就没法查
        if (snap.source === 'kglite' && !/^[0-9a-f]{32}$/.test(String(snap.songId || ''))) return false;
        // kw：rid 必须是数字
        if (snap.source === 'kw' && !/^\d+$/.test(String(snap.songId || ''))) return false;
        // 试听片段 / 本地回链（缓存）不算一次完整收听
        if (snap.sourceType && snap.sourceType !== 'normal') return false;
        if (isXiaoAiRouting()) return false;
        return true;
    }

    function sessionKey(snap) {
        return snap.source + '|' + snap.sourceId + '|' + snap.songId;
    }

    function newSession(snap) {
        return {
            key: sessionKey(snap),
            snap: snap,
            accMs: 0,
            runningSince: 0,
            maxTime: 0,
            reported: false,
            eligible: isEligible(snap),
        };
    }

    function resumeClock() {
        if (!session || session.runningSince) return;
        session.runningSince = nowMs();
    }

    function pauseClock() {
        if (!session || !session.runningSince) return;
        var dt = nowMs() - session.runningSince;
        if (dt > 0) session.accMs += dt;
        session.runningSince = 0;
    }

    function currentSeconds() {
        if (!session) return 0;
        var totalMs = session.accMs + (session.runningSince ? Math.max(0, nowMs() - session.runningSince) : 0);
        var wall = Math.floor(totalMs / 1000);
        var cap = wall;
        // 用 audio 实际进度做上界：拖动进度条不会让时长凭空变多
        if (session.maxTime > 0) cap = Math.min(wall, Math.ceil(session.maxTime));
        if (session.snap && session.snap.durationSec > 0) cap = Math.min(cap, Math.ceil(session.snap.durationSec));
        return Math.max(0, Math.min(MAX_SECONDS_PER_REPORT, cap));
    }

    /** 发一次上报（fire-and-forget；不阻塞播放） */
    function sendReport(snap, seconds) {
        if (sessionDisabled) return;
        var headers = { 'Content-Type': 'application/json' };
        try {
            var auth = (typeof getUserAuthHeaders === 'function') ? getUserAuthHeaders() : {};
            // 只带 token 头：未登录（无 x-user-token）就不发，避免触发 401 弹「登录失效」
            if (!auth || !auth['x-user-token']) return;
            Object.assign(headers, auth);
        } catch (e) {
            return;
        }
        var snap = snapshotContext();
        var category = (snap.source === 'kw' && (typeof currentSourceType !== 'undefined' && currentSourceType === 'audiobook'))
            ? 'audiobook' : 'song';
        var body = JSON.stringify({
            source: snap.source,
            sourceId: snap.sourceId,
            songId: snap.songId,
            sceneId: snap.sceneId || '',
            albumAudioId: snap.albumAudioId || 0,
            songmid: snap.songmid || '',
            playedSeconds: seconds,
            durationSec: snap.durationSec || 0,
            playlistId: '0',
            playId: snap.sourceId + '|' + snap.songId + '|' + todayKey(),
            category: category,
        });
        try {
            fetch(REPORT_PATH, { method: 'POST', headers: headers, body: body, credentials: 'same-origin' })
                .then(function (res) {
                    return res.json().catch(function () { return null; });
                })
                .then(function (json) {
                    var d = json && json.data;
                    if (!d) return;
                    // 明确被服务端回绝的几种情况：
                    //   - 总闸/平台开关关：面板里随时能再打开，所以不锁死本页，改为重读一次配置（节流）
                    //   - 无权限/无账号：短时间内改不了，本页后续不再发，省得每次都白打一遍
                    if (d.reason === 'switch_off' || d.reason === 'source_off') {
                        reloadConfigThrottled();
                    } else if (d.reason === 'account_channel_off'
                        || d.reason === 'not_allowed' || d.reason === 'no_account'
                        || d.reason === 'no_app_session' || d.reason === 'app_session_disabled'
                        || d.reason === 'wx_login_disabled') {
                        sessionDisabled = true;
                    }
                    if (d.reported) {
                        console.log('[播放上报] 已上报：' + (snap.songId || '') + ' ' + d.seconds + 's');
                    }
                })
                .catch(function () { /* 上报失败不影响播放 */ });
        } catch (e) { /* 忽略 */ }
    }

    /** 收尾当前播放实例：够格且达到阈值就把累计秒数报上去（每个实例只报一次） */
    function flush(reason) {
        if (!session) return;
        pauseClock();
        if (!session.eligible || session.reported) return;
        var sec = currentSeconds();
        if (sec < cfg.minSeconds) return;
        session.reported = true;
        sendReport(session.snap, sec);
    }

    /** 一次「playing」= 新的一轮播放开始：上下文变了就收尾旧的、开新的 */
    function onPlaying() {
        var snap = snapshotContext();
        var key = sessionKey(snap);
        if (session && session.key !== key) {
            flush('switch');
            session = newSession(snap);
        } else if (!session) {
            session = newSession(snap);
        } else {
            // 同一首继续播（暂停后恢复）：刷新一次快照里的时长等字段
            session.snap.durationSec = snap.durationSec || session.snap.durationSec;
        }
        resumeClock();
    }

    function onTimeUpdate() {
        if (!session) return;
        var a = readAudio();
        if (a && Number.isFinite(a.currentTime) && a.currentTime > session.maxTime) {
            session.maxTime = a.currentTime;
        }
    }

    function onPauseOrEnd() {
        flush('pause');
    }

    function bindAudioEvents() {
        var a = readAudio();
        if (!a || typeof a.addEventListener !== 'function') return;
        a.addEventListener('playing', onPlaying);
        a.addEventListener('timeupdate', onTimeUpdate);
        a.addEventListener('pause', onPauseOrEnd);
        a.addEventListener('waiting', function () { pauseClock(); });
        a.addEventListener('stalled', function () { pauseClock(); });
        a.addEventListener('ended', function () { flush('ended'); });
        a.addEventListener('emptied', function () { flush('switch'); });
    }

    function loadConfig() {
        lastCfgAt = Date.now();
        return fetch('/api/music/config', { credentials: 'same-origin' })
            .then(function (res) { return res.json(); })
            .then(function (json) {
                if (!json || typeof json !== 'object') return;
                cfg.enabled = json['playbackReport.enabled'] === true;
                var ms = Number(json['playbackReport.minSeconds']);
                cfg.minSeconds = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : MIN_SECONDS_FALLBACK;
                var srcs = json['playbackReport.sources'];
                cfg.sources = (srcs && typeof srcs === 'object') ? srcs : {};
                cfg.loaded = true;
            })
            .catch(function () { /* 配置读不到 → enabled 保持 false，本页不上报 */ });
    }

    /** 开关被服务端回绝后重读配置（60 秒内最多一次），这样面板里重新打开后页面不用刷新就能恢复上报 */
    function reloadConfigThrottled() {
        if (Date.now() - lastCfgAt < 60000) return;
        loadConfig();
    }

    // 切到后台/关页面时也要把当前这一次收尾（否则「边听边切走」的时长就丢了）
    document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden') flush('hidden');
    });
    window.addEventListener('pagehide', function () { flush('pagehide'); });

    window.ListenReport = {
        config: cfg,
        refresh: loadConfig,
        _flush: flush,
        _session: function () { return session; },
    };

    loadConfig();
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindAudioEvents);
    } else {
        bindAudioEvents();
    }
})();
