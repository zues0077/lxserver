/**
 * 沉浸海报歌词模式（借鉴 Folia「歌词即舞台」观感，纯原生实现）
 *
 * 设计要点：
 * - 完全独立：不修改常规滚动列表，不碰 app.js 的逐字动画，随时可切回。
 * - 数据复用：歌词行取 window.currentLyricLines，当前行取 window.currentLyricIndex
 *   （二者已由主播放器按歌词 offset 算好），播放时间取 #audio-player.currentTime。
 * - 逐字算法与主列表 startWordProgressUpdate 保持一致（同样以 audio.currentTime 为基准），
 *   因此歌词微调 offset 的行为与常规列表一致。
 * - 只在沉浸模式开启时跑一个轻量 rAF（歌词 + 几何背景合并为单循环，统一节流）；关闭即停，零常驻开销。
 * - 桌面且页面已有真频谱图时，只读现有 analyser 驱动律动；手机/无图回退伪律动，行为与改动前一致。
 */
(function () {
    'use strict';

    const LAYER_ID = 'immersive-lyric-layer';
    const STAGE_ID = 'immersive-stage';
    const GEO_ID = 'immersive-geo-canvas';
    const AUDIO_ID = 'audio-player';
    const STORE_KEY = 'lx_immersive_lyric';

    // 多模式：模式注册表由 immersive_modes.js 提供（须在其后加载）
    const modes = () => window.__immersiveModes;
    const curMode = () => (modes && modes().getMode()) || { id: 'flow', bg: true, beat: true };

    /** 本帧频段：桌面有真频谱图 -> 只读采样；手机/无图/注入缺失 -> 伪律动。
     *  注：采样器内部有 40ms 节流，未到采样点时返回缓存，不会因单循环每帧调用而超频。 */
    function getBandsForFrame(now) {
        const spec = window.__immersiveSpectrum;
        if (spec && typeof spec.sample === 'function') {
            try {
                const real = spec.sample(now);
                if (real) return real;
            } catch (e) { /* 频谱异常回退伪律动 */ }
        }
        return modes ? modes().getBands(now) : null;
    }

    let on = false;
    let raf = null;
    let lastLinesRef = null;
    let lastSongKey = '';
    let chorusSet = new Set(); // 当前歌曲的副歌行索引集合（换歌时重算）
    let lineEls = [];
    let accent = '#fbbf24';
    let lastBeatWrite = 0;   // CSS 变量写入节流（~33ms）
    let curBands = null;     // 本帧频谱：真频谱优先，否则伪律动

    // 几何漂浮背景
    let geoCtx = null;
    let geoW = 0, geoH = 0;
    let shapes = [];

    const $ = (id) => document.getElementById(id);
    const layer = () => $(LAYER_ID);
    const stage = () => $(STAGE_ID);
    const audio = () => $(AUDIO_ID);

    function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

    function readAccent() {
        try {
            const cs = getComputedStyle(document.documentElement);
            const c = (cs.getPropertyValue('--c-400') || '').trim() || (cs.getPropertyValue('--c-500') || '').trim();
            if (c) accent = c;
        } catch (e) { /* keep fallback */ }
        const st = stage();
        if (st) st.style.setProperty('--im-accent', accent);
    }

    // ── 歌词舞台渲染 ──────────────────────────────────────────
    // 同时可见的歌词槽位数：桌面 7 行、手机 5 行（窄屏少放两行更透气）
    const isNarrow = () => window.innerWidth <= 768;
    let WINDOW = 5;
    let CENTER = 2;
    function recomputeWindow() {
        WINDOW = modes ? modes().rows(isNarrow()) : (isNarrow() ? 5 : 7);
        CENTER = Math.floor(WINDOW / 2);
    }

    /** 用行时间做种子的稳定伪随机（照 Folia：sin(seed+i+k)*10000 取小数），
        同一句歌词每次渲染姿态一致，只有播放进度改变动画状态。 */
    function seeded(seed, i, k) {
        const x = Math.sin(seed + i + k * 7.3) * 10000;
        return x - Math.floor(x);
    }

    /** 建立固定槽位 DOM，内容在 updateStage 里按播放进度填充。
        每个槽位是一行；行内每个词是独立的可动画单元。 */
    function buildStage() {
        const st = stage();
        if (!st) return;
        recomputeWindow();
        // 模式 class 驱动 CSS 布局；切换模式时只改 class，内核槽位复用
        st.className = 'immersive-stage im-mode-' + curMode().id;
        st.innerHTML = '';
        lineEls = [];
        const spread = isNarrow() ? 2.2 : 5.5; // 行级错落幅度
        for (let s = 0; s < WINDOW; s++) {
            const row = document.createElement('div');
            row.className = 'im-line';
            const jitter = (s - CENTER) * spread + (((s * 7) % 5) - 2) * (isNarrow() ? 0.3 : 1);
            row.style.setProperty('--im-x', jitter + '%');
            st.appendChild(row);
            lineEls.push({ el: row, words: null, line: null, lineIndex: -2, wordEls: [] });
        }
    }

    /** 把一句歌词填进槽位：逐词生成「光晕层 + 正文层」双层结构，
        并为每个词写入固定随机姿态（位置/旋转/基础缩放）。 */
    function fillSlot(slot, line, idx) {
        if (slot.lineIndex === idx) return;
        slot.lineIndex = idx;
        slot.line = line;
        const el = slot.el;
        el.innerHTML = '';
        el.classList.remove('im-plain');
        slot.words = null;
        slot.wordEls = [];
        if (!line) { el.textContent = ''; return; }

        const words = line.words;
        if (!words || !words.length) {
            el.classList.add('im-plain');
            el.textContent = line.text || '';
            return;
        }
        const seed = (line.time || 0) / 1000;
        const narrow = isNarrow();
        // 关键：判断歌词是「逐字」还是「词组」。
        // 逐字歌词（每 word 仅 1 字）若施加词级错落，每个字都会歪斜散开→挤成一团，
        // 这正是 Folia 与我们的观感分水岭：Folia 的错落以「词/词组」为单位，逐字时字是整齐排列的。
        const perChar = words.every(w => [...(w.text || '')].length <= 1);
        const wordScale = perChar ? 0 : 1; // 逐字歌词取消词级错落/旋转，排成整齐一行
        const spread = narrow ? 8 : 22;   // 词级错落 px（Folia normal≈20）
        const rotate = narrow ? 3 : 6;    // 词级旋转 deg（Folia normal≈5）
        const burst = (narrow ? 40 : 100) * (perChar ? 0 : 1); // 逐字不做大位移弹入
        const frag = document.createDocumentFragment();
        words.forEach((w, i) => {
            const word = document.createElement('span');
            word.className = 'im-word' + (perChar ? ' im-char' : '');
            word.dataset.state = 'waiting';
            // 缓存字级时间（对齐常规列表 dataset.start/duration 的读法），供 updateStage 每帧算连续进度
            word.dataset.start = String(w.startTime || 0);
            word.dataset.duration = String(Math.max(1, w.duration || 200));
            // 逐字扫光进度初值：0%（0~100 连续，只驱动颜色/发光，绝不进 transform）
            word.style.setProperty('--word-progress', '0%');
            // 固定随机姿态：同一句不重新洗牌
            const dx = (seeded(seed, i, 1) - 0.5) * spread * 2 * wordScale;
            const dy = (seeded(seed, i, 2) - 0.5) * spread * 1.2 * wordScale;
            const rot = (seeded(seed, i, 3) - 0.5) * rotate * 2 * wordScale;
            const base = perChar ? 1 : (1.1 + seeded(seed, i, 4) * 0.2); // 词组随机缩放；逐字统一，靠 active 放大区分
            // waiting 弹入起点：在原错落基础上放大位移，方向沿用同一随机量的正负
            const dx2 = (seeded(seed, i, 5) - 0.5) * burst * 2;
            const dy2 = (seeded(seed, i, 6) - 0.5) * burst;
            word.style.setProperty('--wx', dx.toFixed(1) + 'px');
            word.style.setProperty('--wy', dy.toFixed(1) + 'px');
            word.style.setProperty('--wr', rot.toFixed(1) + 'deg');
            word.style.setProperty('--ws', base.toFixed(3));
            word.style.setProperty('--wx2', dx2.toFixed(1) + 'px');
            word.style.setProperty('--wy2', dy2.toFixed(1) + 'px');
            // 双层：光晕层（逐字发光，绝对定位叠在正文字上）+ 正文层
            const glow = document.createElement('span');
            glow.className = 'im-word-glow';
            glow.setAttribute('aria-hidden', 'true');
            glow.textContent = w.text;
            const body = document.createElement('span');
            body.className = 'im-word-body';
            body.textContent = w.text;
            word.appendChild(glow);
            word.appendChild(body);
            frag.appendChild(word);
            slot.wordEls.push(word);
        });
        el.appendChild(frag);
        slot.words = words;
    }

    function songKey() {
        const s = window.currentPlayingSong || {};
        return (s.source || '') + '|' + (s.songmid || s.id || '') + '|' + (s.name || '');
    }

    /** 每帧：根据当前行号取窗口填入槽位，并更新每个词的三态（waiting/active/passed） */
    function updateStage() {
        const lines = window.currentLyricLines || [];
        const sk = songKey();
        if (lines !== lastLinesRef || sk !== lastSongKey) {
            lastLinesRef = lines;
            lastSongKey = sk;
            // 副歌检测：纯文本连续重复块，换歌时重算一次（切歌天然重置）
            const chorus = window.__immersiveChorus;
            chorusSet = (chorus && typeof chorus.detectChorusLines === 'function')
                ? chorus.detectChorusLines(lines) : new Set();
            readAccent();
            buildStage();
        }

        const idx = (typeof window.currentLyricIndex === 'number') ? window.currentLyricIndex : -1;
        const a = audio();
        const curMs = a ? a.currentTime * 1000 : 0;

        // 前奏/间奏/尾奏时主播放器给的是 -1（还没有「正在唱的那句」）。
        // 若照搬 -1，7 行全都没有 is-current，整屏只剩灰暗小字，观感像「没歌词」。
        // 这里把 -1 视为「停在第一句之前」，用 0 当视觉锚点，让第一句按当前行呈现。
        // 但若已播过第一句（如间奏/尾奏），点第一句会造成「跳回开头」的错觉，
        // 此时改点最后一句，保持画面停在已唱到的位置。
        let visIdx;
        if (idx >= 0) {
            visIdx = idx;
        } else if (lines.length) {
            const firstTime = lines[0].time || 0;
            visIdx = curMs < firstTime ? 0 : lines.length - 1;
        } else {
            visIdx = -1;
        }

        let start = visIdx - CENTER;
        if (start < 0) start = 0;
        if (lines.length && start > lines.length - WINDOW) start = Math.max(0, lines.length - WINDOW);

        for (let s = 0; s < WINDOW; s++) {
            const slot = lineEls[s];
            if (!slot) continue;
            const li = start + s;
            const line = (li >= 0 && li < lines.length) ? lines[li] : null;
            fillSlot(slot, line, li < 0 || li >= lines.length ? -2 - s : li);

            const el = slot.el;
            const d = Math.abs(li - visIdx);
            // 视觉高亮用 visIdx（前奏时把第一句点亮），逐字动画仍只认真实 idx，
            // 否则前奏里第一句会提前发光，像是已经唱到了。
            const isCur = li === visIdx && visIdx >= 0;
            el.classList.toggle('is-current', isCur);
            el.classList.toggle('is-near', d === 1 && !isCur);
            el.classList.toggle('is-far', d >= 3);
            // 副歌行标记：只加 class + 行级开关，视觉增强全在 CSS（守逐字零位移铁律）
            const isChorus = li >= 0 && chorusSet.has(li);
            el.classList.toggle('is-chorus', isChorus);
            el.style.setProperty('--im-chorus', isChorus ? '1' : '0');
            el.style.setProperty('--im-level', String(Math.min(d, 4)));

            // 只有当前行做逐词三态动画；其他行整行淡出即可（省性能）。
            // word.startTime 是相对本行起始的毫秒偏移（与常规列表 dataset.start 一致），
            // 所以先算 relativeTime = 当前播放毫秒 - 本行起始毫秒。
            if (isCur && slot.words && idx >= 0) {
                const lineTime = (line && line.time) || 0;
                slot.words.forEach((w, wi) => {
                    const we = slot.wordEls[wi];
                    if (!we) return;
                    const ws = w.startTime || 0;
                    const dur = Math.max(1, w.duration || 200);
                    const rel = curMs - lineTime;
                    const lookahead = 150;                    // 固定 150ms 提前预热（对齐 Folia 0.15s）
                    const tail = Math.max(180, dur * 0.4);     // 唱完后的余辉，收窄避免相邻词同亮
                    let state = 'waiting';
                    if (rel >= ws - lookahead && rel <= ws + dur + tail) state = 'active';
                    else if (rel > ws + dur + tail) state = 'passed';
                    if (we.dataset.state !== state) we.dataset.state = state;
                    // 逐字扫光：连续进度 0~100%，对齐常规列表 startWordProgressUpdate 的算法。
                    // 规则：未到 start=0%，唱完=100%，中间线性填充。只驱动颜色/发光，不碰位移。
                    const progress = clamp((rel - ws) / dur, 0, 1);
                    const wp = (progress * 100).toFixed(1) + '%';
                    if (we.dataset.wp !== wp) { // 脏检查：0.1% 精度内不变就不写 style
                        we.dataset.wp = wp;
                        we.style.setProperty('--word-progress', wp);
                    }
                    // --im-pulse 保留给真频谱联动（光晕强度叠加），前 20% 快速点亮后驻留。
                    const pulse = progress <= 0.2 ? progress / 0.2 : 1;
                    we.style.setProperty('--im-pulse', state === 'active' ? pulse.toFixed(3) : '0');
                });
            } else if (slot.wordEls.length) {
                // 非当前行：清掉 active 态，避免残留发光；扫光进度归位——
                // 位于当前行之前=已唱完(100%)，之后=未唱(0%)；快进跳过时也靠这里清掉中间值残留。
                const done = li < visIdx;
                const wp = done ? '100.0%' : '0.0%';
                for (const we of slot.wordEls) {
                    if (we.dataset.state === 'active') we.dataset.state = 'passed';
                    if (we.dataset.wp !== wp) {
                        we.dataset.wp = wp;
                        we.style.setProperty('--word-progress', wp);
                    }
                }
            }
        }
    }

    // 单循环：歌词 + 几何背景合并到一条 rAF，统一节流、共用同一帧频段快照，避免双循环各算一次
    function drawGeoFrame() {
        geoCtx.clearRect(0, 0, geoW, geoH);
        const bass = curBands ? curBands.bass / 255 : 0;
        for (const s of shapes) {
            s.x += s.vx; s.y += s.vy; s.rot += s.vr;
            if (s.x < -0.1) s.x = 1.1; if (s.x > 1.1) s.x = -0.1;
            if (s.y < -0.1) s.y = 1.1; if (s.y > 1.1) s.y = -0.1;
            drawShape(geoCtx, s, bass);
        }
    }

    function frameLoop(now) {
        if (!on) return;
        // [批次5] 页面切后台时真正停掉 rAF（不再调度下一帧），省电省 CPU。
        // 歌词时钟取 audio.currentTime（连续量），隐藏期间音频照常推进；
        // 回来时 visibilitychange 直接重启循环，读到的 currentTime 已自然前进，
        // 扫光/当前行/副歌（chorusSet 未清）天然恢复，无需补时或重置。
        if (document.hidden) { raf = null; return; }
        const l = layer();
        const detail = $('view-player-detail');
        // 详情页被关闭（隐藏）时暂停渲染，但不销毁状态，重开可恢复
        if (l && !l.classList.contains('hidden') && detail && !detail.classList.contains('hidden')) {
            updateStage();
            // 每帧只取一次频段快照，歌词光晕与几何背景共用（真频谱采样器内部已按 40ms 节流）。
            // 手机/无图/注入缺失时回退伪律动，静止等 beat=false 模式不取频段（bass=0）。
            curBands = (curMode().beat && modes) ? getBandsForFrame(now) : null;
            // 写 CSS 变量单独按 ~30fps 节流，避免每帧 style 写入。
            if (curBands && now - lastBeatWrite > 33) {
                lastBeatWrite = now;
                const st = stage();
                if (st) {
                    st.style.setProperty('--im-bass', (curBands.bass / 255).toFixed(3));
                    st.style.setProperty('--im-lowmid', (curBands.lowMid / 255).toFixed(3));
                    st.style.setProperty('--im-mid', (curBands.mid / 255).toFixed(3));
                    st.style.setProperty('--im-vocal', (curBands.vocal / 255).toFixed(3));
                    st.style.setProperty('--im-treble', (curBands.treble / 255).toFixed(3));
                    st.style.setProperty('--im-power', ((curBands.power || 0) / 255).toFixed(3));
                    st.style.setProperty('--im-beat', curBands.beat.toFixed(3));
                }
            }
            if (geoCtx) drawGeoFrame();
        }
        raf = requestAnimationFrame(frameLoop);
    }

    // ── 几何漂浮背景 ──────────────────────────────────────────
    function initGeo() {
        const cv = $(GEO_ID);
        if (!cv) return;
        geoCtx = cv.getContext('2d');
        resizeGeo();
        const types = ['circle', 'triangle', 'square', 'cross', 'line', 'star'];
        shapes = [];
        for (let i = 0; i < 11; i++) {
            shapes.push({
                type: types[i % types.length],
                x: Math.random(), y: Math.random(),
                size: 18 + Math.random() * 46,
                rot: Math.random() * Math.PI * 2,
                vr: (Math.random() - 0.5) * 0.006,
                vx: (Math.random() - 0.5) * 0.00022,
                vy: (Math.random() - 0.5) * 0.00022,
                alpha: 0.05 + Math.random() * 0.10,
            });
        }
    }

    function resizeGeo() {
        const cv = $(GEO_ID);
        if (!cv || !geoCtx) return;
        const r = cv.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        geoW = Math.max(1, r.width); geoH = Math.max(1, r.height);
        cv.width = Math.round(geoW * dpr);
        cv.height = Math.round(geoH * dpr);
        geoCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function drawShape(ctx, s, bass) {
        const x = s.x * geoW, y = s.y * geoH;
        const sz = s.size * (1 + (bass || 0) * 0.12);
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(s.rot);
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = accent;
        ctx.globalAlpha = s.alpha * (1 + (bass || 0) * 0.3);
        ctx.beginPath();
        switch (s.type) {
            case 'circle':
                ctx.arc(0, 0, sz, 0, Math.PI * 2);
                break;
            case 'triangle':
                ctx.moveTo(0, -sz); ctx.lineTo(sz * 0.87, sz * 0.5); ctx.lineTo(-sz * 0.87, sz * 0.5); ctx.closePath();
                break;
            case 'square':
                ctx.rect(-sz * 0.7, -sz * 0.7, sz * 1.4, sz * 1.4);
                break;
            case 'cross':
                ctx.moveTo(-sz, 0); ctx.lineTo(sz, 0); ctx.moveTo(0, -sz); ctx.lineTo(0, sz);
                break;
            case 'line':
                ctx.moveTo(-sz * 1.3, 0); ctx.lineTo(sz * 1.3, 0);
                break;
            case 'star':
                for (let k = 0; k < 5; k++) {
                    const a1 = (k * 4 * Math.PI) / 5 - Math.PI / 2;
                    const px = Math.cos(a1) * sz, py = Math.sin(a1) * sz;
                    if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
                }
                ctx.closePath();
                break;
        }
        ctx.stroke();
        ctx.restore();
    }

    // ── 模式外观：控制背景 canvas 显隐与舞台 class ──────────────
    function applyModeChrome() {
        const cv = $(GEO_ID);
        if (cv) cv.style.display = curMode().bg ? '' : 'none';
        const st = stage();
        if (st) st.className = 'immersive-stage im-mode-' + curMode().id;
    }

    // 设置里切换效果时即时生效：改模式 class + 重建槽位（行数可能变）
    function applyVisual() {
        lastLinesRef = null;
        buildStage();
        applyModeChrome();
        resizeGeo();
    }

    // ── 开关 ──────────────────────────────────────────────────
    function start() {
        const l = layer();
        if (!l) return;
        readAccent();
        lastLinesRef = null; lastSongKey = '';
        buildStage();
        l.classList.remove('hidden');
        initGeo();
        resizeGeo();
        applyModeChrome();
        const btn = $('btn-immersive');
        if (btn) {
            btn.classList.add('im-active');
            const label = btn.querySelector('span');
            if (label) label.textContent = '退出沉浸';
        }
        on = true;
        cancelAnimationFrame(raf);
        curBands = null; lastBeatWrite = 0;
        frameLoop();
    }

    function stop() {
        on = false;
        cancelAnimationFrame(raf); raf = null;
        curBands = null;
        const l = layer();
        if (l) l.classList.add('hidden');
        const btn = $('btn-immersive');
        if (btn) {
            btn.classList.remove('im-active');
            const label = btn.querySelector('span');
            if (label) label.textContent = '沉浸';
        }
        if (geoCtx) geoCtx.clearRect(0, 0, geoW, geoH);
    }

    window.toggleImmersiveMode = function () {
        if (on) {
            stop();
            try { localStorage.setItem(STORE_KEY, '0'); } catch (e) { }
        } else {
            start();
            try { localStorage.setItem(STORE_KEY, '1'); } catch (e) { }
        }
    };

    // 详情页打开时，若用户上次停在沉浸模式，自动恢复
    window.addEventListener('lx:player-detail-opened', function () {
        let pref = '0';
        try { pref = localStorage.getItem(STORE_KEY) || '0'; } catch (e) { }
        if (pref === '1' && !on) setTimeout(start, 60);
    });

    // [批次5] 页面切后台停绘省电；回到前台恢复。歌词时钟取 audio.currentTime，
    // 隐藏期间自然推进，回来无需补时；副歌/槽位状态都保留，直接续上。
    document.addEventListener('visibilitychange', function () {
        if (!on) return;
        if (document.hidden) {
            if (raf !== null) { cancelAnimationFrame(raf); raf = null; }
        } else if (raf === null) {
            raf = requestAnimationFrame(frameLoop);
        }
    });

    window.addEventListener('resize', function () {
        if (!on) return;
        resizeGeo();
        // 跨越手机/桌面断点时重建槽位（行数由当前模式决定，如 flow 5↔7、fume 3↔5）
        if (modes && modes().rows(isNarrow()) !== WINDOW) { lastLinesRef = null; buildStage(); }
    });

    // 主题色变化时即时刷新发光色：手动切主题会改根元素 data-theme 并清掉封面色的
    // inline 覆盖，封面取色会写根元素 style 的 --c-*；两种路径都在这里被捕获。
    // 仅沉浸开启时响应，且用 rAF 合并同一帧内的多次属性变化，避免重复计算。
    if (typeof MutationObserver !== 'undefined') {
        let accentRefreshQueued = false;
        const observer = new MutationObserver(function () {
            if (!on || accentRefreshQueued) return;
            accentRefreshQueued = true;
            requestAnimationFrame(function () {
                accentRefreshQueued = false;
                if (on) readAccent();
            });
        });
        observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['style', 'data-theme', 'class'],
        });
    }

    // 移动端歌词区点按：显示微调控件几秒再隐藏（桌面靠 :hover 已够）
    window.showLyricOffsetCtl = function (ev) {
        if (ev) ev.stopPropagation();
        const coarse = window.matchMedia && window.matchMedia('(hover: none)').matches;
        if (!coarse) return; // 桌面交给 :hover
        const ctl = $('lyric-offset-ctl');
        if (!ctl) return;
        ctl.classList.add('show-touch');
        clearTimeout(ctl._hideTimer);
        ctl._hideTimer = setTimeout(() => ctl.classList.remove('show-touch'), 3500);
    };

    // 暴露给排障用
    window.__immersiveLyric = {
        start, stop, isOn: () => on,
        rebuild: () => { lastLinesRef = null; buildStage(); applyModeChrome(); },
        applyVisual,
    };
})();
