/**
 * folia-beat.js — lxserver 侧 Folia 嵌入桥的轻量节拍检测（独立模块，纯函数，不碰 Web Audio）
 *
 * 只读 folia-bridge.js 已经算好的 bass/lowMid 频段，用「能量超过近期均值+N个标准差 + 上升沿 + 去抖」
 * 判一拍。不新建 AudioContext、不碰音频元素、不影响原生后台播放。
 *
 * 为什么不用固定倍数阈值：共享 analyser 的 smoothingTimeConstant=0.85 会把低频能量压到 ±8% 左右，
 * 固定 1.18× 均值对真歌几乎永不触发。改用相对离散度的峰检测（mean+K·sd），并用较长窗口
 * 覆盖秒级包络，抒情/动感两类真歌都能给出合理节拍密度；去抖防连击、上升沿防在下降沿误触发。
 */
(function (root, factory) {
    var api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.FoliaBeat = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    var HISTORY = 30;           // 近期窗口帧数；@60fps ≈ 0.5s，覆盖秒级包络内的局部峰
    var SD_MULT = 0.5;          // 阈值 = 近期均值 + 0.5×标准差（对 ±8% 平滑信号仍可触发）
    var MIN_ENERGY = 8;         // 静音/底噪不判拍
    var MIN_RISE = 2.0;         // 上升速率下限（每帧能量增量）：节拍是陡升，缓慢起伏不算。
                                // 真歌 smoothing=0.85 下缓慢正弦每帧仅涨 ~0.7，鼓点阶跃每帧涨 10~18，
                                // 用速率而非幅度区分「陡峭节拍」和「平滑包络」，避免平稳段误触发。
    var DEBOUNCE_MS = 240;      // 约 250 BPM 上限；真歌节拍间隔通常 >=300ms
    var PULSE_DECAY_MS = 260;   // beat 脉冲衰减到 0 的时间

    function createBeatDetector() {
        var history = [];
        var sum = 0;
        var sumSq = 0;
        var prevEnergy = 0;
        var lastBeatAt = -Infinity;
        var pulse = 0;
        var lastPulseAt = null;

        function detect(energy, now) {
            if (typeof now !== 'number' || !isFinite(now)) now = Date.now();
            energy = typeof energy === 'number' && isFinite(energy) ? energy : 0;
            var n = history.length;
            var mean = n ? sum / n : energy;
            var variance = n ? Math.max(0, sumSq / n - mean * mean) : 0;
            var threshold = n ? mean + SD_MULT * Math.sqrt(variance) : MIN_ENERGY;
            var rising = energy > prevEnergy + MIN_RISE;

            // 历史不足时（如 reset 后）用 MIN_ENERGY 作保底阈值，让首帧高能量能判拍；
            // 历史充足后用 mean+K·sd 自适应阈值 + 陡峭度（MIN_RISE）双重判据。
            var isBeat = (n === 0 ? energy >= MIN_ENERGY : (energy >= MIN_ENERGY && energy > threshold))
                && rising
                && (now - lastBeatAt) >= DEBOUNCE_MS;

            var startedBeat = false;
            if (isBeat) {
                lastBeatAt = now;
                pulse = 1;
                startedBeat = true;
            }
            history.push(energy);
            sum += energy;
            sumSq += energy * energy;
            if (history.length > HISTORY) {
                var old = history.shift();
                sum -= old;
                sumSq -= old * old;
            }
            prevEnergy = energy;

            // 新判出的那一拍从满脉冲 1 开始，不在同一帧衰减。
            if (!startedBeat && lastPulseAt !== null) {
                var decay = (now - lastPulseAt) / PULSE_DECAY_MS;
                if (decay > 0) pulse = Math.max(0, pulse - decay);
            }
            lastPulseAt = now;
            return isBeat;
        }

        return {
            detect: detect,
            getPulse: function () { return pulse; },
            reset: function () {
                history = []; sum = 0; sumSq = 0; prevEnergy = 0;
                lastBeatAt = -Infinity; pulse = 0; lastPulseAt = null;
            },
        };
    }

    return { createBeatDetector: createBeatDetector };
});
