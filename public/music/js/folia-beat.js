/**
 * folia-beat.js — lxserver 侧 Folia 嵌入桥的轻量节拍检测（独立模块，纯函数，不碰 Web Audio）
 *
 * 只读 folia-bridge.js 已经算好的 bass/lowMid 频段，用「能量超过近期均值 + 上升沿 + 去抖」
 * 判一拍。不新建 AudioContext、不碰音频元素、不影响原生后台播放。
 */
(function (root, factory) {
    var api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.FoliaBeat = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    var DEBOUNCE_MS = 220;      // 约 270 BPM 上限；快歌也不至于一拍连响两次
    var HISTORY = 43;           // 约 0.7s @60fps 的近期均值窗口
    var RISE_RATIO = 1.18;      // 超均值的比例，越低越灵敏
    var MIN_ENERGY = 8;         // 静音/底噪不判拍
    var PULSE_DECAY_MS = 260;   // beat 脉冲衰减到 0 的时间

    function createBeatDetector() {
        var history = [];
        var sum = 0;
        var prevEnergy = 0;
        var lastBeatAt = -Infinity;
        var pulse = 0;
        var lastPulseAt = null;

        function detect(energy, now) {
            if (typeof now !== 'number' || !isFinite(now)) now = Date.now();
            energy = typeof energy === 'number' && isFinite(energy) ? energy : 0;
            var mean = history.length ? sum / history.length : 0;
            var rising = energy > prevEnergy + 0.5;
            var isBeat = energy >= MIN_ENERGY && energy > mean * RISE_RATIO && rising
                && (now - lastBeatAt) >= DEBOUNCE_MS;

            var startedBeat = false;
            if (isBeat) {
                lastBeatAt = now;
                pulse = 1;
                startedBeat = true;
            }
            history.push(energy);
            sum += energy;
            if (history.length > HISTORY) sum -= history.shift();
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
                history = []; sum = 0; prevEnergy = 0;
                lastBeatAt = -Infinity; pulse = 0; lastPulseAt = null;
            },
        };
    }

    return { createBeatDetector: createBeatDetector };
});
