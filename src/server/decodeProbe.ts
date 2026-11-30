import { spawnSync } from 'node:child_process'
import { ffmpegPath } from './xiaoai/transcode'
import { assertProbeArg, noteProbeDegraded } from '@/server/utils/bugWatch'

/**
 * 下载落盘前的解码抽检（r74）。
 *
 * 背景：AAC 流损坏的坏文件（实测汽水源侧《胡广生》：`Decode error rate 0.998522`、
 * `Prediction is not allowed in AAC-LC`）靠时长/码率/标签判不出来——元数据是明文的，
 * 而音频帧是乱的。文件一旦落进缓存，之后每次点播都命中它（前端智能换源也不绕
 * 文件缓存），变成「已缓存但死活播不出」的死循环。
 *
 * 独立成模块的原因：fileCache.ts 依赖链在单测环境有副作用（global.lx.dataPath），
 * 判定逻辑要可单测就必须无副作用依赖。
 */

/**
 * 解码抽检的判定逻辑（纯函数，供单测）。
 *
 * 判定口径（宁可漏杀不误杀，正常文件在 `-v error` 下 stderr 为空）：
 *  - 出现明确的解码错误特征 → 坏
 *  - 错误行数 ≥ 3 → 坏（大量零散 decode error 也是坏）
 *  - 退出码非 0 → 坏
 */
export const judgeDecodeProbe = (stderr: string, code: number): { ok: boolean; reason?: string } => {
    const lines = String(stderr || '').split('\n').map(l => l.trim()).filter(Boolean)
    if (lines.some(l => /Decode error rate|Error submitting packet|Invalid data found when processing input|Prediction is not allowed|channel element .* is not allocated|Number of bands .* exceeds limit/i.test(l))) {
        return { ok: false, reason: lines[0].slice(0, 140) }
    }
    if (lines.length >= 3) {
        return { ok: false, reason: `解码错误 ${lines.length} 行: ${lines[0].slice(0, 120)}` }
    }
    if (code !== 0) {
        return { ok: false, reason: `ffmpeg 退出码 ${code}: ${lines[0]?.slice(0, 120) || '无错误输出'}` }
    }
    return { ok: true }
}

/**
 * 尾部抽检判定（纯函数，供单测；R75 补充）。
 *
 * 背景：2026-11-07 任素汐审计实测「B 型尾部乱序」——《岁岁》flac 前 85% 完好、
 * 最后 15% 全是 `invalid sync code`，头部 8 秒抽检完全看不见。
 * 口径（2026-11-30 收紧，随 -sseof 正数 bug 修复）：
 *  -sseof 曾用正数 10（被 ffmpeg 拒为无效参数），尾部抽检从未真正执行；当时担心
 *  “不兼容容器伪误差”而放宽口径。参数修成 -10 后尾部抽检真正生效，健康文件在
 *  -v error 下 stderr 为空，故 signature 对齐 B② PREVIEW_BAD_SIGNATURE：
 *  - 明确损坏特征（见正则）≥ 1 行 → 坏；
 *  - 错误行数 ≥ 10 → 坏（零散错误兜底）；
 *  - 其余 → 放行（宁可漏杀不误杀）。
 */
export const judgeTailProbe = (stderr: string): { ok: boolean; reason?: string } => {
    const lines = String(stderr || '').split('\n').map(l => l.trim()).filter(Boolean)
    const signature = lines.filter(l => /Decode error rate|Error submitting packet|Invalid data found when processing input|Prediction is not allowed|channel element .* is not allocated|Number of bands .* exceeds limit|invalid sync code/i.test(l))
    if (signature.length >= 1) {
        return { ok: false, reason: `尾部解码异常: ${signature[0].slice(0, 130)}` }
    }
    if (lines.length >= 10) {
        return { ok: false, reason: `尾部解码错误 ${lines.length} 行: ${lines[0].slice(0, 120)}` }
    }
    return { ok: true }
}

/**
 * 用 ffmpeg 真实解码前 8 秒 + 最后 10 秒（元数据正常但音频流损坏的文件在这里现形；
 * 「B 型尾部乱序」只有尾部抽检能看见）。ffmpeg 不存在（ENOENT）时放行——
 * 镜像没装 ffmpeg 时沿用原有判据。
 */
export const probeAudioDecodable = (filePath: string): { ok: boolean; reason?: string } => {
    try {
        const head = spawnSync(
            ffmpegPath(),
            ['-v', 'error', '-t', '8', '-i', filePath, '-f', 'null', '-'],
            { timeout: 15000, encoding: 'utf8' },
        )
        if (head.error && (head.error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true }
        const headVerdict = judgeDecodeProbe(String(head.stderr || ''), head.status ?? (head.error ? 1 : 0))
        if (!headVerdict.ok) return headVerdict
        // 头部干净再看尾部（B 型乱序）：探测伪误差按放行处理，只有明确特征才拦
        try {
            const tailArgs = ['-v', 'error', '-sseof', '-10', '-i', filePath, '-f', 'null', '-']
            assertProbeArg('decodeProbe.probeAudioDecodable', tailArgs) // 参数写反→P0，不让静默失效再次漏网
            const tail = spawnSync(
                ffmpegPath(),
                tailArgs,
                { timeout: 15000, encoding: 'utf8' },
            )
            const tailText = String(tail.stderr || '')
            if (/-sseof value must be negative|Option sseof|Unrecognized option/i.test(tailText)) {
                noteProbeDegraded('decodeProbe.tail', 'ffmpeg 拒绝 -sseof 参数，抽检未执行')
            }
            if (!(tail.error && (tail.error as NodeJS.ErrnoException).code === 'ENOENT')) {
                const tailVerdict = judgeTailProbe(tailText)
                if (!tailVerdict.ok) return tailVerdict
            }
        } catch { /* 尾部抽检异常不拦截 */ }
        return { ok: true }
    } catch (e: any) {
        // 抽检自身异常按放行处理：抽检是增强判据，不能让它把正常下载全拦死
        console.warn(`[文件缓存] 解码抽检异常: ${e?.message || e}`)
        return { ok: true }
    }
}

/**
 * B②: 试听缓存命中前的解码校验（比落盘抽检更严，专治已落盘的坏试听文件）。
 *
 * 与 probeAudioDecodable 的差异（修正口径）：
 *  - 只解码音频轨（-vn -map 0:a:0），跳过内嵌封面，避免 mjpeg 封面误报；
 *  - 尾部用 -sseof -10（负数），原 probeAudioDecodable 的正数写法会被 ffmpeg 拒为无效参数；
 *  - 判定阈值统一收紧：明确解码特征 ≥1 行 或 错误行 ≥3 即判坏
 *    （旧 judgeTailProbe 的 ≥2 特征/≥10 行对 11-26 那类坏文件会漏放）；
 *  - 区分「文件不存在 / 探针参数异常」（degraded，放行不误删）与
 *    「格式坏到打不开」（moov atom not found / Invalid data found，判坏）。
 * 返回 degraded=true 表示探针没能给出结论，调用方应只给短验证戳。
 */
const PREVIEW_BAD_SIGNATURE = /Decode error rate|Error submitting packet|Prediction is not allowed|channel element .* is not allocated|Number of bands .* exceeds limit|invalid sync code|moov atom not found|Invalid data found when processing input/i

/** B② 判定纯函数（供单测）：head/tail 任一有明确特征≥1行或错误行≥3 即判坏；探针无结论(degraded)则放行。 */
export const judgePreviewProbe = (
    headLines: string[], tailLines: string[], headDegraded: boolean, tailDegraded: boolean,
): { ok: boolean; degraded: boolean; reason?: string } => {
    const bad = (lines: string[], where: string) => {
        const sig = lines.filter(l => PREVIEW_BAD_SIGNATURE.test(l))
        return sig.length >= 1 || lines.length >= 3
            ? { ok: false, degraded: false, reason: `${where}: ${(sig[0] || lines[0] || '').slice(0, 130)}` }
            : null
    }
    if (!headDegraded) { const v = bad(headLines, 'head'); if (v) return v }
    if (!tailDegraded) { const v = bad(tailLines, 'tail'); if (v) return v }
    if (headDegraded || tailDegraded) return { ok: true, degraded: true }
    return { ok: true, degraded: false }
}

export const verifyPreviewCache = (filePath: string): { ok: boolean; degraded: boolean; reason?: string } => {
    const run = (args: string[]): { degraded: boolean; lines: string[] } => {
        try {
            const r = spawnSync(ffmpegPath(), args, { timeout: 20000, encoding: 'utf8' })
            if (r.error && ((r.error as NodeJS.ErrnoException).code === 'ENOENT' || (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT')) {
                return { degraded: true, lines: [] }
            }
            const lines = String(r.stderr || '').split('\n').map(l => l.trim()).filter(Boolean)
            // 文件不存在/探针参数异常 → 探针无结论，放行不误删（但调用方只给短戳）
            if (lines.some(l => /No such file or directory|-sseof value must be negative/.test(l))) {
                return { degraded: true, lines: [] }
            }
            return { degraded: false, lines }
        } catch {
            return { degraded: true, lines: [] }
        }
    }
    const head = run(['-v', 'error', '-t', '8', '-i', filePath, '-vn', '-map', '0:a:0', '-f', 'null', '-'])
    const tailArgs = ['-v', 'error', '-sseof', '-10', '-i', filePath, '-vn', '-map', '0:a:0', '-f', 'null', '-']
    assertProbeArg('decodeProbe.verifyPreviewCache', tailArgs) // 回退成正数即报 P0
    const tail = run(tailArgs)
    return judgePreviewProbe(head.lines, tail.lines, head.degraded, tail.degraded)
}

