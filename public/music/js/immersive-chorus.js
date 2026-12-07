/**
 * 沉浸模式 · 副歌检测（纯文本，零依赖，不碰 Web Audio）
 *
 * 原理：找「连续 K 行组成的序列」在整首歌里重复出现 >= minRepeat 次，
 * 把这些行标为副歌。相比单行频次，连续块能抵抗「副歌后完整重复主歌」的干扰
 * （副歌块重复次数更多，主歌块只重复一次），误标率显著更低。
 *
 * 准则：宁可漏标（副歌只出现一次）也不误标——误标代价远大于漏标。
 * 归一化只去标点/空白/常见语气词，不做模糊匹配（首版精确优先）。
 * 无外部依赖、无副作用；结果可缓存，切歌时由调用方重算。
 */
(function () {
    'use strict';

    const K = 3;           // 连续块长度
    const MIN_REPEAT = 2;  // 序列出现次数下限
    const MIN_LINES = K * 2; // 少于 6 行无法形成两组不重叠的重复块，安全退化为不标

    /** 归一化：去标点/空白/语气词，保留中文与字母数字，小写化 */
    function normalize(text) {
        return String(text || '')
            .replace(/[\s，。！？、；：""''（）()!?,.~·…—\-]/g, '')
            .replace(/[呢啊哦吧呀嘛]/g, '')
            .toLowerCase();
    }

    /**
     * 检测副歌行。
     * @param {Array<{time:number,text:string}>} lines 歌词行数组（来自 window.currentLyricLines）
     * @returns {Set<number>} 副歌行索引集合；短歌词/无词/纯音乐返回空 Set
     */
    function detectChorusLines(lines) {
        const result = new Set();
        if (!Array.isArray(lines) || lines.length < MIN_LINES) return result;

        // 归一化文本；空行用不可能匹配的哨兵，避免把空行算进重复块
        const norm = lines.map(l => normalize(l && l.text) || '\u0000EMPTY_' + Math.random());

        // 统计每个连续 K 行序列出现的起始位置
        const seqPositions = new Map();
        for (let i = 0; i + K <= norm.length; i++) {
            const key = norm.slice(i, i + K).join('|');
            let pos = seqPositions.get(key);
            if (!pos) { pos = []; seqPositions.set(key, pos); }
            pos.push(i);
        }

        // 只保留重复次数达到最大值 MAX 的块：副歌重复次数通常 >= 主歌，
        // 若主歌也重复 >=2 次但次数更少，这一过滤能避免误标主歌。
        let maxCount = 0;
        seqPositions.forEach(pos => { if (pos.length >= MIN_REPEAT && pos.length > maxCount) maxCount = pos.length; });
        if (maxCount < MIN_REPEAT) return result; // 没有任何重复块

        // 重复块覆盖到的所有行
        seqPositions.forEach(pos => {
            if (pos.length !== maxCount) return;
            pos.forEach(start => {
                for (let k = 0; k < K; k++) result.add(start + k);
            });
        });

        // 护栏：若被标行占比过高，说明整首歌大段雷同、重复信号没有区分度
        //（例如两段完全相同的段落，主歌副歌无法区分）。按「宁漏勿误」准则整体放弃标记。
        if (result.size > norm.length * 0.7) return new Set();
        return result;
    }

    window.__immersiveChorus = { detectChorusLines, normalize, K, MIN_REPEAT, MIN_LINES };
})();
