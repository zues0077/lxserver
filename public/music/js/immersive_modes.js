/**
 * 沉浸歌词多模式注册 + 伪律动引擎（纯原生，不碰 Web Audio / 原生播放）
 *
 * 设计要点：
 * - 5 种模式共用 immersive_lyric.js 的「歌词槽位 + 逐字三态」渲染内核，
 *   每种模式只是一套布局规则（CSS 类）+ 窗口行数 + 背景/律动开关。
 * - 手机端不建 AudioContext（保原生后台播放与音调），改用「伪律动」：
 *   照 Folia useThemeParkPreviewClock 的做法，6 路不同频率/相位的 sin + 节拍包络
 *   合成 bass/mid/vocal 等能量，喂给背景与光晕做呼吸。视觉在动，但不与真实音乐同步。
 * - 模式选择存 window.settings.immersiveVisual，随账号设置一起持久化/多端同步。
 */
(function () {
    'use strict';

    // ── 模式注册表 ────────────────────────────────────────────────
    // 新增模式只需在这里加一条 + 配套 CSS .im-mode-<id> + index.html 下拉选项，
    // 无需改渲染内核（详见 docs/archive/immersive-mode-extension-guide.md）。
    // 每个模式字段：
    //   id     模式唯一键，决定 CSS 类 .im-mode-<id>，必须与 index.html 的 option value 一致
    //   label  中文名（设置下拉/排障用），保持简短
    //   rows   舞台同时可见行数 { desktop, mobile }；决定槽位数，跨断点会重建
    //   bg     是否显示几何漂浮背景 canvas（纯排版模式设 false 更省电）
    //   beat   是否驱动频段律动（false 时 CSS 变量停在默认值，静止类模式设 false）
    //   desc   设置里的模式说明，意象简化版请在文案里标注
    // 各模式元数据见下方 MODES（当前 8 种：5 种基础 + 3 种精选扩展）
    const MODES = {
        flow:  { id: 'flow',  label: '流光', rows: { desktop: 7, mobile: 5 }, bg: true,  beat: true,  desc: '逐字点亮，经典沉浸' },
        cloud: { id: 'cloud', label: '云阶', rows: { desktop: 7, mobile: 5 }, bg: true,  beat: true,  desc: '逐行向右下错落阶梯' },
        tilt:  { id: 'tilt',  label: '倾诉', rows: { desktop: 2, mobile: 2 }, bg: true,  beat: false, desc: '主行水平、副行倾斜' },
        fume:  { id: 'fume',  label: '浮名', rows: { desktop: 5, mobile: 3 }, bg: true,  beat: true,  desc: '大字超界，文章式排版' },
        still: { id: 'still', label: '静止', rows: { desktop: 3, mobile: 3 }, bg: false, beat: false, desc: '三行静态，省电低占用' },
        sonnet:{ id: 'sonnet',label: '商籁', rows: { desktop: 1, mobile: 1 }, bg: false, beat: true,  desc: '单行海报，巨字聚焦（意象简化版）' },
        lumiere:{id: 'lumiere',label:'绘光', rows: { desktop: 5, mobile: 3 }, bg: false, beat: true,  desc: '丁达尔光柱，随低频呼吸（意象简化版）' },
        cadenza:{id: 'cadenza',label:'心象', rows: { desktop: 3, mobile: 3 }, bg: false, beat: true,  desc: '焦点字放大，柔光散景（意象简化版）' },
    };
    const DEFAULT = 'flow';

    function getModeId() {
        const v = window.settings && window.settings.immersiveVisual;
        return MODES[v] ? v : DEFAULT;
    }
    function getMode() { return MODES[getModeId()] || MODES[DEFAULT]; }
    function rows(narrow) {
        const m = getMode();
        return narrow ? m.rows.mobile : m.rows.desktop;
    }

    // ── 伪律动：无音频合成 bands（0~255），不建 AudioContext ──
    const BPM = 120;
    const BEAT_MS = 60000 / BPM;

    /**
     * 取当前时刻的合成频段能量。
     * 6 路不同频率/相位的 sin 模拟 bass~treble，节拍用每拍衰减包络。
     * 与真实音乐不同步（BPM 猜错会错拍），但视觉上「像在跟音乐动」。
     */
    function getBands(now) {
        const t = (now || Date.now()) / 1000;
        const wave = (freq, phase) => 0.5 + 0.5 * Math.sin(t * freq + phase);
        const bass   = wave(2.0, 0.0);
        const lowMid = wave(1.3, 1.1);
        const mid    = wave(2.7, 2.3);
        const vocal  = wave(3.3, 0.7);
        const treble = wave(4.1, 3.9);
        // 每拍一个快速衰减的脉冲：0(刚打拍) → 1(拍尾)，翻转成 1→0
        const phase = ((now || Date.now()) % BEAT_MS) / BEAT_MS;
        const beat = Math.pow(1 - phase, 3);
        const power = 0.4 + 0.35 * bass + 0.25 * beat;
        return {
            bass: bass * 210,
            lowMid: lowMid * 190,
            mid: mid * 180,
            vocal: vocal * 190,
            treble: treble * 170,
            beat: beat,
            power: power * 255,
        };
    }

    window.__immersiveModes = {
        MODES, getModeId, getMode, rows, getBands, DEFAULT,
    };
})();
