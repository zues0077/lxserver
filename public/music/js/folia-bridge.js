/**
 * folia-bridge.js — lxserver 侧 Folia 嵌入桥（独立功能，不改现有沉浸模式）
 *
 * 在详情页嵌一个 iframe 加载 fork 的 Folia `?embed=1` 页面，
 * 用 postMessage 把播放时钟、歌词原文、封面、频谱推给它。
 *
 * 铁律：
 * - 不碰 Web Audio 建图；只读 window._sharedAudioAnalyser（桌面有、手机为 null）。
 * - 手机端无 analyser → 不推频谱，Folia 走静态/低能量分支，原生后台播放不受影响。
 * - 与自研沉浸层互斥：开 Folia 时隐藏自研沉浸层，反之亦然。
 */
(function () {
    'use strict';

    var iframeId = 'folia-embed-frame';
    var layerId = 'folia-embed-layer';
    var EMBED_URL = '/folia/?embed=1'; // dist 静态托管路径；可在 window.FOLIA_EMBED_URL 覆盖
    var on = false;
    var rafId = null;
    var ready = false;
    var lastLyricKey = '';
    var lastSongKey = '';

    function $(id) { return document.getElementById(id); }

    function audio() { return $('audio-player'); }

    // 只读已有 analyser，绝不新建 AudioContext / createMediaElementSource。
    function analyser() {
        return (window.soundEffects && window.soundEffects.getAnalyser && window.soundEffects.getAnalyser())
            || window._sharedAudioAnalyser || null;
    }

    function song() { return window.currentPlayingSong || {}; }

    function coverUrl() {
        var s = song();
        var raw = s.coverUrl || s.img || s.picUrl || '';
        if (!raw) return null;
        // 相对地址补成绝对，iframe 同源时可直接用
        if (raw.charAt(0) === '/') return location.origin + raw;
        return raw;
    }

    function post(msg) {
        var f = $(iframeId);
        if (f && f.contentWindow) f.contentWindow.postMessage(msg, '*');
    }

    function pushSong(force) {
        var s = song();
        var key = (s.source || '') + '|' + (s.songmid || s.id || '') + '|' + (s.name || '');
        if (!force && key === lastSongKey) return;
        lastSongKey = key;
        post({
            type: 'folia:song',
            name: s.name || '',
            artist: s.singer || s.artist || '',
            coverUrl: coverUrl(),
        });
        // 换歌时一并推歌词原文
        lastLyricKey = '';
        pushLyric(true);
    }

    function pushLyric(force) {
        var raw = window.__lxRawLyrics || {};
        var content = raw.klyric || raw.lxlyric || raw.lrc || '';
        var key = String(content).length + '|' + String(content).slice(0, 80);
        if (!force && key === lastLyricKey) return;
        lastLyricKey = key;
        post({
            type: 'folia:lyric',
            content: content,
            format: raw.klyric || raw.lxlyric ? 'awlrc' : 'lrc',
            translation: raw.tlyric || '',
            romanization: raw.rlyric || '',
        });
    }

    var bandsBuf = null;
    var beatDetector = (window.FoliaBeat && window.FoliaBeat.createBeatDetector)
        ? window.FoliaBeat.createBeatDetector() : null;
    function pushAudio() {
        var an = analyser();
        if (!an || !an.getByteFrequencyData) {
            // 手机/未建图：显式推一帧降级信号，fork 走静态/低能量分支，首帧行为可预期。
            // 不建 AudioContext、不碰音频元素，原生后台播放完全不受影响。
            if (beatDetector) beatDetector.reset();
            post({
                type: 'folia:audio',
                bass: 0, lowMid: 0, mid: 0, vocal: 0, treble: 0,
                power: 0, beat: 0, degraded: true,
                spectrum: new Uint8Array(0),
            });
            return;
        }
        try {
            if (!bandsBuf || bandsBuf.length !== an.frequencyBinCount) {
                bandsBuf = new Uint8Array(an.frequencyBinCount);
            }
            an.getByteFrequencyData(bandsBuf);
            var n = bandsBuf.length;
            function avg(a, b) {
                var s = 0, c = 0;
                for (var i = a; i < b && i < n; i++) { s += bandsBuf[i]; c++; }
                return c ? s / c : 0;
            }
            var bass = avg(1, 5), lowMid = avg(6, 10), mid = avg(11, 40),
                vocal = avg(41, 85), treble = avg(86, Math.min(160, n));
            var power = avg(1, n);
            // 轻量节拍：能量（bass+lowMid）超过近期均值且处于上升沿，去抖后给一个衰减脉冲。
            // 不新建 AudioContext，完全复用上面这份频谱。
            var beat = 0;
            if (beatDetector) {
                beatDetector.detect((bass + lowMid) / 2, Date.now());
                beat = beatDetector.getPulse();
            }
            // 保留一份给 iframe（结构化克隆会复制 Uint8Array）
            post({
                type: 'folia:audio',
                bass: bass, lowMid: lowMid, mid: mid, vocal: vocal, treble: treble,
                power: power, beat: beat, degraded: false,
                spectrum: bandsBuf,
            });
        } catch (e) { /* 读频谱失败不影响播放 */ }
    }

    function tick() {
        if (!on) return;
        var a = audio();
        if (a) {
            var posMs = (a.currentTime || 0) * 1000;
            var durMs = (a.duration && isFinite(a.duration) ? a.duration : 0) * 1000;
            post({
                type: 'folia:clock',
                positionMs: posMs,
                durationMs: durMs,
                sampledAtMs: Date.now(),
                playing: !a.paused,
            });
        }
        pushSong(false);
        pushLyric(false);
        pushAudio();
        rafId = requestAnimationFrame(tick);
    }

    function ensureIframe() {
        var layer = $(layerId);
        if (!layer) return null;
        var f = $(iframeId);
        if (!f) {
            f = document.createElement('iframe');
            f.id = iframeId;
            f.className = 'absolute inset-0 w-full h-full border-0';
            f.setAttribute('allow', 'autoplay; fullscreen');
            f.title = 'Folia Visualizer';
            f.src = (window.FOLIA_EMBED_URL || EMBED_URL);
            layer.appendChild(f);
        }
        return f;
    }

    function start() {
        var layer = $(layerId);
        if (!layer) return;
        var f = ensureIframe();
        if (!f) return;
        ready = false;
        layer.classList.remove('hidden');
        // 与自研沉浸层互斥：若自研沉浸开着，关掉它
        var ownLayer = $('immersive-lyric-layer');
        if (ownLayer && !ownLayer.classList.contains('hidden') && window.__immersiveLyric && window.__immersiveLyric.isOn()) {
            window.__immersiveLyric.stop();
        }
        on = true;
        var btn = $('btn-folia');
        if (btn) btn.classList.add('im-active');
        lastSongKey = ''; lastLyricKey = '';
        if (rafId) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(tick);
    }

    function stop() {
        on = false;
        ready = false;
        if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
        var layer = $(layerId);
        if (layer) layer.classList.add('hidden');
        var btn = $('btn-folia');
        if (btn) btn.classList.remove('im-active');
    }

    window.toggleFoliaVisual = function () {
        if (on) stop(); else start();
        try { localStorage.setItem('foliaVisual', on ? '1' : '0'); } catch (e) { }
    };

    // iframe 就绪信号：收到后立刻补一帧 song/lyric，避免首帧空白
    window.addEventListener('message', function (e) {
        if (e.data && e.data.type === 'folia:ready' && on) {
            ready = true;
            lastSongKey = ''; lastLyricKey = '';
            pushSong(true);
        }
    });

    // 详情页打开时按偏好恢复
    window.addEventListener('lx:player-detail-opened', function () {
        var pref = '0';
        try { pref = localStorage.getItem('foliaVisual') || '0'; } catch (e) { }
        if (pref === '1' && !on) setTimeout(start, 80);
    });

    window.__foliaBridge = { start: start, stop: stop, isOn: function () { return on; } };
})();
