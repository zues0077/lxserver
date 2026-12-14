/**
 * 音频内容校验：判断「下载到/缓存里的音频」是不是用户点的那一首。
 *
 * 背景（1.5.26 实机复测）：音源对无效 ID 会返回一段「别的音频」或占位静音，
 * 服务端照收照落盘，之后每次点这首都命中脏缓存并返回成功——用户听到的是无关音频或静音。
 * 现场样本：`19s / 48kbps / 24kHz`（静音占位）、`3:53 / 320kbps`（串了别的歌）。
 *
 * 原则：只在「能可靠判定」时才拒绝。误杀正常音频会让用户点歌直接失败，
 * 比听到一段占位音更难解释，所以阈值一律取宽、判据一律要求「双重不匹配」。
 *
 * 这两个函数是纯函数、无副作用，抽到 utils 里便于单测（fileCache 依赖全局 config，难以单独加载）。
 */

/** 按「时长 / 码率 / 文件大小」判断音频是否明显不是这首歌 */
export const judgeAudioMismatch = (params: {
    expectedSec: number
    actualSec: number
    bitrate?: number
    sizeBytes?: number
    /** 曲名：用于「片段/铃声/自带秒数」豁免（与 judgePlaybackDuration 同口径） */
    name?: unknown
}): string | null => {
    const expected = Math.max(0, Number(params.expectedSec) || 0)
    const actual = Math.max(0, Number(params.actualSec) || 0)
    const bitrate = Number(params.bitrate) || 0
    const size = Number(params.sizeBytes) || 0
    const name = String(params.name ?? '')

    if (expected > 60 && actual > 0) {
        // 期望时长已知：沿用原有的试听片段判据
        if (actual < 60) return `音频过短 (${actual}s / 预期 ${expected}s)`
        if (actual < expected * 0.5) return `明显短于预期 (${actual}s / 预期 ${expected}s)`
        if (actual <= 90 && expected - actual > 45) return `疑似试听片段 (${actual}s / 预期 ${expected}s)`
        // 明显偏长（串成整张专辑/长混音）：只在差得离谱时拦，避免误杀正常的现场版/前奏差异
        if (actual - expected > Math.max(120, expected * 0.6)) return `时长与曲目严重不符 (${actual}s / 预期 ${expected}s)`
        return null
    }

    // 期望时长是短音频（铃声/儿歌/片段，<=60s）：判据换成相对比例，避免长曲阈值不适用后完全放行
    if (expected > 0 && expected <= 60 && actual > 0) {
        if (actual < expected * 0.5) return `明显短于预期 (${actual}s / 预期 ${expected}s)`
        // 源元数据本身 <30s 且曲名没有片段/铃声豁免（r66 定调：疑似占位残片元数据）：
        // expected 不可信，2×expected+60 的上限会反向误杀换源/直链拿到的正常长度好文件
        //（2026-11-06 实机：红昭愿 173s 完整版被「明显长于预期 (173s / 预期 28s)」拒缓存，
        // 之后每次重播都要重新解析 + 整首下载再丢弃）。上限只在元数据可信时生效：
        // expected>=30s，或曲名带片段/铃声豁免词（真铃声串成长混音仍要拦），
        // 或曲名自带与元数据吻合的秒数声明（「30秒铃声」请求 28s）。
        const metadataTrusted = originMetadataTrusted(name, expected)
        if (metadataTrusted && actual > expected * 2 + 60) return `明显长于预期 (${actual}s / 预期 ${expected}s)`
        return null
    }

    // 期望时长未知（调用方没给 interval，/play 的兜底路径常见）：
    // 原来整段校验被跳过，脏文件直接落盘。这里改用绝对阈值兜底——正常音乐不会 <30s 或 <64kbps。
    if (expected === 0 && actual > 0) {
        if (actual < 30) return `音频过短，疑似占位音 (${actual}s)`
        if (bitrate > 0 && bitrate < 64) return `码率过低，疑似静音占位 (${bitrate}kbps)`
    }
    if (actual === 0 && size > 0 && size < 300 * 1024) {
        return `音频无法解析且文件过小 (${size} bytes)`
    }
    return null
}

/**
 * 投送前的「时长是否可信」判据：识别**占位音频 / 被截断的残片**。
 *
 * 与 judgeAudioMismatch 的分工：那个判「这份音频是不是另一首歌」（用于拒绝落盘），
 * 这个判「这份音频是这首歌但明显不完整」（用于**换源重挑**，绝不拒绝播放）。
 *
 * 现场样本（2026-11-06 小爱压测，180 次投送）：`光年之外` 11.3s ×2、`南山南` 11.3s
 * （都来自同一音源）、`岁月神偷` 19.8s ×2、`你的答案 (Live）` 60.7s，而同曲在别处
 * 分别是 277s / 316s / 244s / 277s。关键指纹：**11311ms 在三首不同的歌上完全相同**、
 * 19752ms 在两首上相同 —— 这不是截断，是音源返回了固定长度的占位音频。
 *
 * 设计原则（宁漏不误杀）：
 *  - 曲名自带「片段/铃声/秒数」等标记时一律交白卷（unknown），不参与判定——
 *    `一万次悲伤 (54秒片段)` 实际 54.7s 是**真短音频**，被换掉反而是 bug。
 *  - 只在 actual 明显不到 expected 一半时才 suspect；阈值取宽，且必须 expected 已知。
 *  - expected 未知时只用 30s 绝对下限兜底（正常歌曲不会短于 30 秒）；
 *    expected 本身 <30s 且曲名无豁免同理（源声明即 20s 的「红昭愿 (DJ版)」）。
 *  - 返回 suspect 不代表「不播」，调用方应继续换源；换不到就投最长的那个。
 */
const PLAYBACK_SHORT_OK =
    /(片段|铃声|提示音|闹钟|起床|剪辑|试听|预告|彩蛋|demo|interlude|reprise|intro|outro|伴奏|纯音乐|instrumental|白噪音|雨声|asmr|lullaby|jingle)/i
/** 曲名里自己声明了秒数（「54秒片段」「30秒铃声」）→ 交给声明值判定，不走通用阈值 */
const PLAYBACK_DECLARED_SEC = /(\d{1,3})\s*(?:秒|s\b|sec)/i

/** 曲名自带秒数声明且与元数据吻合（「30秒铃声」元数据 28s）→ 元数据可信 */
const declaredSecMatches = (name: string, expectedSec: number): boolean => {
    const declared = name.match(PLAYBACK_DECLARED_SEC)
    if (!declared) return false
    const sec = Number(declared[1])
    return sec > 0 && Math.abs(sec - expectedSec) <= Math.max(10, sec * 0.2)
}
/** 正常歌曲的时长下限：低于此值且拿不到预期时长时，按占位音处理 */
export const PLAYBACK_MIN_PLAUSIBLE_SEC = 30

export interface PlaybackDurationVerdict {
    level: 'ok' | 'suspect' | 'unknown'
    reason?: string
}

export const judgePlaybackDuration = (params: {
    /** 请求方/音源声明的时长（秒），0 表示未知 */
    expectedSec?: number
    /** 实际探测到的音频时长（秒） */
    actualSec: number
    /** 曲名：用于「片段/铃声/自带秒数」豁免 */
    name?: unknown
}): PlaybackDurationVerdict => {
    const actual = Math.max(0, Math.round(Number(params.actualSec) || 0))
    const expected = Math.max(0, Math.round(Number(params.expectedSec) || 0))
    const name = String(params.name ?? '')

    // 探不到时长（部分容器头部解析不出）时不做任何判定
    if (actual <= 0) return { level: 'unknown' }

    // 曲名声明是片段/铃声/纯音乐：一律放行，避免把用户真想听的短音频换掉
    if (name && PLAYBACK_SHORT_OK.test(name)) return { level: 'unknown' }
    const declared = name.match(PLAYBACK_DECLARED_SEC)
    if (declared) {
        const sec = Number(declared[1])
        // 曲名说 54 秒、实际 54.7 秒 → 就是它，不许换
        if (sec > 0 && Math.abs(actual - sec) <= Math.max(10, sec * 0.2)) return { level: 'unknown' }
    }

    if (expected >= 90) {
        // 正常歌曲：不到一半即视为残片/占位（11s/19s/60s 对 240~340s 全部命中）
        if (actual < expected * 0.5) {
            return { level: 'suspect', reason: `只有 ${formatSec(actual)}，预期 ${formatSec(expected)}` }
        }
        return { level: 'ok' }
    }

    if (expected > 0) {
        // 元数据本身就不到 30s（现场样本：`红昭愿 (DJ版)` 源声明即 20s，实际 19.8s）——
        // 相对比例永远判不出来（actual≈expected），但正常歌曲不会短于 30 秒，
        // 曲名又没有片段/铃声豁免 → 按占位残片处理触发换源；全源都这样则投最长+提示，不拒绝播放
        if (expected < PLAYBACK_MIN_PLAUSIBLE_SEC && actual < PLAYBACK_MIN_PLAUSIBLE_SEC) {
            return { level: 'suspect', reason: `源元数据即 ${formatSec(expected)}，疑似占位残片` }
        }
        // 短音频（<=90s）：只按相对比例判，避免拿长曲阈值误杀儿歌
        if (actual < expected * 0.5) {
            return { level: 'suspect', reason: `只有 ${formatSec(actual)}，预期 ${formatSec(expected)}` }
        }
        return { level: 'ok' }
    }

    // 预期时长未知：只能用绝对下限兜底
    if (actual < PLAYBACK_MIN_PLAUSIBLE_SEC) {
        return { level: 'suspect', reason: `仅 ${actual}s，低于正常歌曲时长` }
    }
    return { level: 'unknown' }
}

/** 「mm:ss」/「hh:mm:ss」/ 纯秒数 → 秒；解析不出返回 0 */
export const parseIntervalSec = (value: unknown): number => {
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.round(value) : 0
    const text = String(value ?? '').trim()
    if (!text) return 0
    if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text))
    if (!/^\d{1,2}(:\d{1,2}){1,2}$/.test(text)) return 0
    let sec = 0
    for (const part of text.split(':')) sec = sec * 60 + Number(part)
    return sec > 0 ? sec : 0
}

const formatSec = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`

/**
 * 曲目名的「来源侧规范化」：只抹平大小写、空白与标点，**保留括号内容**。
 *
 * 不能复用 normalizeTag：它会把 `(Live)`、`(Remastered)` 整段剥掉，
 * 「父亲写的散文诗 (Live)」和「父亲写的散文诗」就会变成同一个名字，
 * 拿 live 版 5:18 的登记时长去否决 4:04 的专辑版，属于典型误杀。
 */
const normalizeOriginName = (value: unknown) => String(value || '')
    .toLowerCase()
    .replace(/[\s\-_/·,，.。!！?？'"“”‘’、:：;；&+()（）\[\]【】]/g, '')
    .trim()

const SINGER_PLACEHOLDERS = new Set(['', '无', '未知', '未知歌手', '暂无', '群星', 'unknown', 'n/a', 'na', 'null'])

/** 歌手是否同一人：允许「周杰伦」对上「周杰伦 Jay Chou」这类写法差异 */
const singerAlike = (a: string, b: string) => {
    if (!a || !b) return false
    if (a === b) return true
    if (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))) return true
    const setB = new Set(b.split(''))
    let hit = 0
    for (const ch of a.split('')) if (setB.has(ch)) hit++
    return hit / Math.max(1, Math.min(a.length, b.length)) >= 0.5
}

export interface OriginCandidate {
    name?: string
    singer?: string
    /** 音源登记的时长，形如 "04:04" */
    interval?: string | number
    songmid?: string | number
}

export interface OriginVerdict {
    verdict: 'ok' | 'suspect' | 'unknown'
    reason?: string
}

/**
 * 用「音源自己搜到的曲目」判断一份音频是不是用户点的那首。
 *
 * 为什么需要它（1.5.27 之后仍存在的两个盲区）：
 *  1. 源文件没有 ID3 标签时，judgeMetadataMismatch 无从比对；若长度又刚好接近（现场样本 3:53 vs 请求 4:04），
 *     judgeAudioMismatch 也不会触发——两条判据同时失效，脏缓存照样落盘。
 *  2. 存量脏缓存（1.5.27 之前写入）在命中路径上同样没有可用判据。
 *
 * 突破口：**音源拿到无效 ID 时走的是「按歌名模糊匹配兜底」**——它把请求歌名当关键词搜一遍，
 * 把搜到的那首歌的音频返回。实测 `这首歌一定不存在abcxyz / 查无此人` 的音源搜索结果 top1 是
 * 《世界上不存在的歌 - 陈奕迅》03:53，而当时落盘的音频正好是 233s(3:53)。也就是说
 * 「放的是谁的歌」音源自己知道，问一句就能拿到。
 *
 * 三态判据（越往后越保守，宁可 unknown 也不误杀）：
 *  - ok      ：源侧登记了「同名同歌手」的版本，其中任一版本时长与音频吻合
 *  - suspect ：① 同名同歌手版本的登记时长全都对不上；或 ② 源侧根本没有这个歌名，
 *              而音频时长正好等于它模糊匹配到的头部候选（±3s）且与请求时长已有明显偏差
 *  - unknown ：搜不到、信息不足、或只有「同名不同歌手」的候选（翻唱/译名差异太常见）
 */
/**
 * 请求方声明的时长是否可信：
 *  - expected >= 30s（正常歌曲登记范围）
 *  - 或曲名带片段/铃声豁免词（真铃声的短元数据是自描述的）
 *  - 或曲名自带与元数据吻合的秒数声明（「30秒铃声」声明 30s、元数据 28s）
 *
 * r66 定调：音源返回的 <30s 元数据本身疑似占位残片，不可作为判罪依据。
 */
const originMetadataTrusted = (requestName: unknown, expectedSec: number): boolean =>
    expectedSec >= PLAYBACK_MIN_PLAUSIBLE_SEC
    || PLAYBACK_SHORT_OK.test(String(requestName ?? ''))
    || declaredSecMatches(String(requestName ?? ''), expectedSec)

export const judgeOriginMismatch = (params: {
    requestName: unknown
    requestSinger?: unknown
    /** 请求方声明的时长（秒），0 表示未知 */
    expectedSec?: number
    /** 音频文件的真实时长（秒） */
    actualSec: number
    candidates: OriginCandidate[]
    /** 只看前 N 条候选做「别曲吻合」判断，默认 3 */
    topN?: number
}): OriginVerdict => {
    const reqName = normalizeOriginName(params.requestName)
    const reqSinger = normalizeOriginName(params.requestSinger)
    const expected = Math.max(0, Math.round(Number(params.expectedSec) || 0))
    const actual = Math.max(0, Math.round(Number(params.actualSec) || 0))
    const candidates = Array.isArray(params.candidates) ? params.candidates : []
    if (!reqName || actual <= 0 || !candidates.length) return { verdict: 'unknown' }

    // 阶段 A：源侧登记了同名同歌手的版本 → 拿它的时长当权威。
    // 同一首在源侧常有多个版本（海阔天空实测 03:59×2 + 05:26），只要有一个吻合就放行。
    const sameBoth = candidates.filter(item => {
        const candName = normalizeOriginName(item?.name)
        if (!candName || candName !== reqName) return false
        const candSinger = normalizeOriginName(item?.singer)
        if (!reqSinger || !candSinger || SINGER_PLACEHOLDERS.has(candSinger)) return true
        return singerAlike(reqSinger, candSinger)
    })
    if (sameBoth.length) {
        const registered = sameBoth.map(item => parseIntervalSec(item?.interval)).filter(sec => sec > 0)
        if (!registered.length) return { verdict: 'unknown' }
        const tolerance = (sec: number) => Math.max(15, Math.round(sec * 0.08))
        if (registered.some(sec => Math.abs(sec - actual) <= tolerance(sec))) return { verdict: 'ok' }
        const closest = registered.reduce((best, sec) => (
            Math.abs(sec - actual) < Math.abs(best - actual) ? sec : best
        ), registered[0])
        // 请求方元数据本身是占位残片（<30s 且无豁免，r66 定调）时，「同名同歌手版本登记时长
        // 全对不上」不足以定罪：曲库里往往只有原版/其他版本的登记时长，换源/救援拿到的
        // 同曲另一版本（实测 红昭愿 DJ阿布 2:53 vs 曲库登记 4:15/3:23）会被误判
        // 「不是同一版本」，好文件依旧进不了缓存（2026-11-06 实机 r69 复测确认，
        // 与 judgeAudioMismatch「明显长于预期」是同一类反向误杀）。降级 unknown 放行。
        // 约束：实际音频至少得是正常歌曲长度（>=30s），残片/占位音仍走 suspect。
        // 「无效 ID 返回别曲」的主防护不受影响——那种场景请求元数据正常（>=30s）。
        if (!originMetadataTrusted(params.requestName, expected) && actual >= PLAYBACK_MIN_PLAUSIBLE_SEC) {
            return { verdict: 'unknown' }
        }
        return {
            verdict: 'suspect',
            reason: `源侧登记的时长是 ${formatSec(closest)}，音频实际 ${formatSec(actual)}，不是同一版本`,
        }
    }

    // 阶段 B：源侧根本没有这个歌名 → 看音频是不是正好等于「它模糊匹配到的那首」。
    // 与请求歌名有包含关系的候选要排除：请求「不存在的歌」时 top1 是《世界上不存在的歌》，
    // 属于正常的相关结果，不能当成兜底证据。
    const head = candidates.slice(0, Math.max(1, params.topN ?? 3)).filter(item => {
        const candName = normalizeOriginName(item?.name)
        if (!candName || candName === reqName) return false
        return !candName.includes(reqName) && !reqName.includes(candName)
    })
    const drift = expected > 0 ? Math.abs(actual - expected) : Number.POSITIVE_INFINITY
    if (drift > 8) {
        for (const item of head) {
            const sec = parseIntervalSec(item?.interval)
            if (!sec || Math.abs(sec - actual) > 3) continue
            const shownSinger = item?.singer ? ` - ${String(item.singer).slice(0, 20)}` : ''
            return {
                verdict: 'suspect',
                reason: `音源按模糊匹配返回的其实是《${String(item?.name).slice(0, 40)}${shownSinger}》(${formatSec(sec)})，与请求的不是同一首`,
            }
        }
    }
    return { verdict: 'unknown' }
}

const normalizeTag = (value: unknown) => String(value || '')
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]|（[^）]*）|【[^】]*】/g, '')
    .replace(/(live|remix|remaster(ed)?|伴奏|纯音乐|cover|feat\.?.*|版)$/g, '')
    .replace(/[\s\-_/·,，.。!！?？'"“”‘’、:：;；&+]/g, '')
    .trim()

/**
 * 比对「源音频自带的标签」与「用户点的歌」是不是同一首。
 * 返回 null = 无法判断或匹配；返回字符串 = 不匹配原因。
 *
 * 这是唯一能识别「音源对无效 ID 返回另一首完整歌」的判据——那种音频时长看着正常、
 * 码率也正常（实测 3:53 / 320kbps），只靠时长/码率完全拦不住。
 *
 * 只在「双重不匹配」时才判定串歌：歌名和歌手都跟请求对不上。
 * 单边不匹配一律放行（换平台的曲名常带后缀、翻唱版歌手写法不同），避免误杀。
 * 源文件没有标签时返回 null（无从判断），保持旧行为。
 */
/**
 * [有声书/口播识别] 判断一条搜索结果是不是「有声小说/口播章节」而非歌曲。
 *
 * 背景（2026-12-10）：kw 曲库把有声小说里标题叫「一眼万年」的一集（8分48秒）
 * 当歌曲收录，用户点它就播出口播。落盘的时长校验拿音源自己声明的 08:48 当期望值，
 * 音频也是 528s → 判「匹配」放行，成了「合法落盘的假歌」，现有错歌检测都拦不住。
 *
 * 判据来自 600 条「一眼万年」kw 搜索真实样本验证：
 *   - 单纯按时长拦截会误伤 3 首真歌（林俊杰串烧/DJ串烧/抒情版）→ 不采用
 *   - 「专辑名小说特征词 OR 歌名章节号」抓全 27/27 条有声书，误伤 0/572 首歌
 * 所以只用内容特征（专辑名/歌名），不碰时长，避免误伤正常长曲。
 *
 * 2026-12 扩展（有声书栏目 / 搜索分离）：原判据只认网文词+第X章，漏检 7/13
 * 真实样本（评书/儿童故事/bili「一口气看完XX全集」/演播/讲故事）。扩展：
 *   - 强标记词（有声书/评书/演播/讲故事/喜马拉雅/懒人听书/番茄畅听…）命中即判；
 *   - 扩展章节号加「第N期」「第N讲」；
 *   - bili 长音频标题模式「一口气看完/全集/全N部」+ 有声书词。
 * 仍坚持「不碰时长」「单字词（小说/故事/三体）不单独判据」→ 守住零误伤底线。
 *
 * 纯函数、无副作用，供落盘层拦截与搜索层降权/分流共用。
 */
// 强标记：命中即可判为有声书（这些复合词极少出现在真实歌曲名/专辑名里）
const AUDIOBOOK_ALBUM_RE =
    /总裁|娇妻|少夫人|宠婚|豪门|逆袭|言情|宫斗|王妃|娘子|作妖|斗神|帝国|谋锦|养娃记|算计老婆|求归|祸水|小甜心|抢手|影帝|毒医|蛇蝎|快穿|虐恋|多播|AI专辑|番外|有声书|有声小说|听书|听小说|评书|讲故事|演播|播音|广播剧|喜马拉雅|懒人听书|番茄畅听|听友|单播|完结放心听|儿童故事|睡前故事|故事会|全\d+部|一口气看完/
// 章节号/集号：扩展「期」「讲」
const AUDIOBOOK_CHAPTER_RE =
    /第[一二三四五六七八九十百千万零\d]+[章节集回期讲]|番外|^351：/

export const looksLikeAudiobook = (params: {
    name?: unknown
    album?: unknown
}): boolean => {
    const name = String(params.name ?? '')
    const album = String(params.album ?? '')
    // 「全集/一口气看完/演播」等强标记在歌名里出现时，必须配合内容词才算，
    // 否则「小说」「故事」这类单字歌名会被误伤——所以歌名走更严的组合判据。
    if (AUDIOBOOK_CHAPTER_RE.test(name)) return true
    if (AUDIOBOOK_ALBUM_RE.test(album)) return true
    // 歌名：强标记词 + 章节/长音频信号；或「一口气看完」「有声书/有声小说全集」这类明确模式
    if (/一口气看完|有声书|有声小说|广播剧|评书|讲故事|演播/.test(name)) return true
    return false
}

/** 落盘层拒绝写入时的原因文案 */
export const judgeAudiobookMismatch = (params: {
    name?: unknown
    album?: unknown
}): string | null =>
    looksLikeAudiobook(params)
        ? `疑似有声书/口播章节（非歌曲），拒绝写入缓存`
        : null

export const judgeMetadataMismatch = (
    requestName: unknown,
    requestSinger: unknown,
    tagTitle: unknown,
    tagArtist: unknown,
): string | null => {
    const reqName = normalizeTag(requestName)
    const reqSinger = normalizeTag(requestSinger)
    const srcName = normalizeTag(tagTitle)
    const srcSinger = normalizeTag(tagArtist)
    if (!reqName || !srcName) return null

    const alike = (a: string, b: string) => {
        if (!a || !b) return true // 缺一边就不作为否决依据
        if (a === b) return true
        if (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))) return true
        // 字符重叠率兜底：中文歌名常有一两个字差异（繁简/译名）
        const setB = new Set(b.split(''))
        let hit = 0
        for (const ch of a.split('')) if (setB.has(ch)) hit++
        return hit / Math.max(1, Math.min(a.length, b.length)) >= 0.5
    }

    const nameOk = alike(reqName, srcName)
    const singerOk = !reqSinger || !srcSinger ? true : alike(reqSinger, srcSinger)
    if (nameOk || singerOk) return null
    const shownTitle = String(tagTitle).slice(0, 40)
    const shownSinger = tagArtist ? ` - ${String(tagArtist).slice(0, 20)}` : ''
    return `音源返回的是另一首歌（标签「${shownTitle}${shownSinger}」，请求「${String(requestName).slice(0, 40)}」）`
}
