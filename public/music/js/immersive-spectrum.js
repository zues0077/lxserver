/**
 * 沉浸模式 · 桌面真频谱采样器（纯只读，不改音频输出图）
 *
 * 设计红线（P-1471 无声 bug）：
 * - 绝不调用 createMediaElementSource / createAnalyser / 任何 connect()，
 *   绝不改 analyser 的 fftSize / smoothingTimeConstant；
 * - 只复用现有可视化已经建好的 analyser（有图才取，无图返回 null），
 *   每 ~40ms 调一次 getByteFrequencyData，把 256 bins 折叠成 5 个频段 + beat；
 * - 手机端 / 无图 / 任一环节异常：一律返回 null，调用方回退伪律动，行为与改动前完全一致。
 */
(function () {
    'use strict';

    const SAMPLE_MS = 40;     // ~25Hz 采样，足够驱动背景呼吸，不压主线程
    const FFT = 512;          // 频率桶数 = 256（fftSize/2）
    const BEAT_DEBOUNCE = 250; // beat 上升沿去抖：两次击打至少隔 250ms
    const BEAT_THRESHOLD = 1.32; // 低频能量相对滑动均值的触发倍率

    let bins = null;          // 复用的 Uint8Array(256)，避免每帧分配
    let lastSample = 0;
    let bassAvg = 0;          // 低频能量滑动均值（自适应，适配不同响度）
    let beatOn = false;       // 上一次采样是否处于「击打」态，用于检测上升沿
    let lastBeatAt = 0;
    let beat = 0;             // 当前 beat 强度（0~1，采样间自然衰减）
    let cached = null;        // 上一次的频段结果，两次采样之间复用

    function isMobile() {
        // 与 sound-effects.js / visualizer.js 同口径，手机端保持原生后台播放，绝不碰 Web Audio。
        if (window.iOSBackgroundAudio && typeof window.iOSBackgroundAudio.isIOS === 'function' && window.iOSBackgroundAudio.isIOS()) return true;
        const ua = navigator.userAgent || '';
        return /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
    }

    /** 取「真的接进了播放图」的 analyser：
     *  优先用 soundEffects 的图（hasGraph 若可用则按其判定，否则看 getSourceNode 是否已接管 <audio>），
     *  否则退回 visualizer 自建的 _sharedAudioAnalyser（仅在已有 sourceNode 时）。
     *  三者都不满足即返回 null —— 此时根本没有频谱数据可取，必须回退伪律动。 */
    function getLiveAnalyser() {
        try {
            const se = window.soundEffects;
            const graphOk = se && typeof se.hasGraph === 'function'
                ? se.hasGraph()
                : !!(se && typeof se.getSourceNode === 'function' && se.getSourceNode());
            if (graphOk && se && typeof se.getAnalyser === 'function') {
                const a = se.getAnalyser();
                if (a && typeof a.getByteFrequencyData === 'function') return a;
            }
            if (window._sharedAudioSourceNode && window._sharedAudioAnalyser &&
                typeof window._sharedAudioAnalyser.getByteFrequencyData === 'function') {
                return window._sharedAudioAnalyser;
            }
        } catch (e) { /* 取图失败一律回退伪律动 */ }
        return null;
    }

    function band(data, from, to) {
        let sum = 0;
        for (let i = from; i < to; i++) sum += data[i];
        return sum / (to - from);
    }

    /**
     * 取当前频段（0~255）与 beat（0~1）。
     * @param {number} now performance.now() 时间戳
     * @returns {object|null} 桌面有真图时返回频谱数据，否则 null（调用方回退伪律动）
     */
    function sample(now) {
        if (isMobile()) return null;
        if (now - lastSample < SAMPLE_MS) return cached; // 节流区间内复用上次结果，不重复读 analyser
        lastSample = now;
        const analyser = getLiveAnalyser();
        if (!analyser) { cached = null; return null; }

        try {
            if (!bins || bins.length !== analyser.frequencyBinCount) bins = new Uint8Array(analyser.frequencyBinCount);
            analyser.getByteFrequencyData(bins);

            // fftSize=512 → 256 bins，采样率 44100/48000 → 每 bin 约 86/94Hz。
            // 人声集中在 300~3000Hz（bin 3~32），低频鼓点在 bin 1~6。
            const bass   = band(bins, 1, 6);
            const lowMid = band(bins, 6, 14);
            const mid    = band(bins, 14, 32);
            const vocal  = band(bins, 32, 64);
            const treble = band(bins, 64, 160);

            // beat：低频能量超过滑动均值 1.32 倍算一次「击打」，用上升沿 + 250ms 去抖，
            // 避免一次鼓点在相邻采样里连出好几个 pulse。
            bassAvg = bassAvg === 0 ? bass : bassAvg * 0.92 + bass * 0.08;
            const hot = bass > 18 && bass > bassAvg * BEAT_THRESHOLD;
            const rising = hot && !beatOn;
            if (rising && now - lastBeatAt >= BEAT_DEBOUNCE) {
                beat = 1;
                lastBeatAt = now;
            } else {
                beat *= 0.82; // 两次击打之间自然衰减
                if (beat < 0.01) beat = 0;
            }
            beatOn = hot;

            cached = {
                bass, lowMid, mid, vocal, treble, beat,
                power: (bass + mid + vocal) / 3,
                real: true,
            };
            return cached;
        } catch (e) {
            cached = null;
            return null; // 读频谱失败不影响播放与渲染
        }
    }

    window.__immersiveSpectrum = { sample, isMobile, getLiveAnalyser };
})();
