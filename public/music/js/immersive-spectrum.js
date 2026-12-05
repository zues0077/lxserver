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
    const BEAT_THRESHOLD = 1.08; // 低频能量相对滑动均值的触发倍率（smoothing=0.85 下真歌波动仅±8%，故取低倍率）
    const BEAT_MIN_RISE = 6; // 相邻采样低频绝对增量下限：鼓点陡升(增量10~19)过阈，缓慢包络(增量1~3)不过

    let bins = null;          // 复用的 Uint8Array(256)，避免每帧分配
    let lastSample = 0;
    let bassAvg = 0;          // 低频能量滑动均值（自适应，适配不同响度）
    let prevBass = 0;         // 上一采样的低频能量，用于算陡升比例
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
        if (to <= from) to = from + 1;
        let sum = 0;
        for (let i = from; i < to && i < data.length; i++) sum += data[i];
        return sum / (to - from);
    }

    /** 按 Hz 取频段起止 bin：不同 analyser 的 fftSize / 采样率可能不同（实测桌面为
     *  fftSize=1024 @48kHz→512 bins，并非计划里的 512→256），硬编码 bin 会错频，
     *  故用 binHz = sampleRate / fftSize 把 Hz 换算成 bin，保证各频段物理含义一致。 */
    function hzRange(analyser, lo, hi) {
        let rate = 44100;
        try { if (analyser.context && analyser.context.sampleRate) rate = analyser.context.sampleRate; } catch (e) { }
        const binHz = rate / (analyser.fftSize || 512);
        const loBin = Math.max(1, Math.floor(lo / binHz));
        const hiBin = Math.max(loBin + 1, Math.ceil(hi / binHz));
        return [loBin, hiBin];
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

            // 频段按 Hz 划分（人声 300~3000Hz，低频鼓点 40~250Hz），经 hzRange 换算成 bin，
            // 兼容 fftSize=512/1024 与 44.1k/48k 采样率，不依赖固定的 256 bins 假设。
            const R = (lo, hi) => hzRange(analyser, lo, hi);
            const bassR = R(40, 250), lowMidR = R(250, 500), midR = R(500, 2000),
                vocalR = R(2000, 4000), trebleR = R(4000, 10000);
            const bass   = band(bins, bassR[0], bassR[1]);
            const lowMid = band(bins, lowMidR[0], lowMidR[1]);
            const mid    = band(bins, midR[0], midR[1]);
            const vocal  = band(bins, vocalR[0], vocalR[1]);
            const treble = band(bins, trebleR[0], trebleR[1]);

            // beat：用「陡峭度 + 相对能量」双判据，而非固定 1.32× 均值——
            // 共享 analyser 的 smoothingTimeConstant=0.85 把低频能量压到 ±8%，固定倍率对真歌几乎永不触发。
            // 改为：能量明显高于滑动均值（相对离散）+ 相对上一采样的陡升比例 + 上升沿 + 去抖。
            bassAvg = bassAvg === 0 ? bass : bassAvg * 0.92 + bass * 0.08;
            const rise = bass - prevBass;                            // 相对上一采样的绝对增量
            const hot = bass > 18 && bass > bassAvg * BEAT_THRESHOLD && rise >= BEAT_MIN_RISE;
            const rising = hot && !beatOn;
            if (rising && now - lastBeatAt >= BEAT_DEBOUNCE) {
                beat = 1;
                lastBeatAt = now;
            } else {
                beat *= 0.82; // 两次击打之间自然衰减
                if (beat < 0.01) beat = 0;
            }
            beatOn = hot;
            prevBass = bass;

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
