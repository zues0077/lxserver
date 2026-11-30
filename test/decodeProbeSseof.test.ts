import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { judgeTailProbe } from '../src/server/decodeProbe'

const __dirname = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(__dirname, '..', 'src', 'server', 'decodeProbe.ts'), 'utf8')

/**
 * -sseof 独立 bug 回归：原 probeAudioDecodable 尾部抽检写成 '-sseof','10'（正数），
 * ffmpeg 要求负数，导致尾部 10 秒抽检从未真正执行（B 型尾部乱序漏检）。
 * 这里断言源码里 probeAudioDecodable 用的是负数 '-10'，防止回退。
 */
test('probeAudioDecodable: 尾部抽检 -sseof 必须是负数十（-10），不能是正数 10', () => {
    // 截取 probeAudioDecodable 函数体（到 verifyPreviewCache 之前），避免匹配到 B② 的 -10
    const start = src.indexOf('export const probeAudioDecodable')
    const end = src.indexOf('export const verifyPreviewCache')
    assert.ok(start >= 0 && end > start, 'probeAudioDecodable 函数体定位失败')
    const fnBody = src.slice(start, end)
    assert.match(fnBody, /'-sseof',\s*'-10'/, 'probeAudioDecodable 尾部抽检应使用 -sseof -10（负数）')
    assert.doesNotMatch(fnBody, /'-sseof',\s*'10'/, 'probeAudioDecodable 尾部抽检不得再用正数 10')
})

/** 另一个防护：verifyPreviewCache 也必须是负数（B② 已修，一并锁住） */
test('verifyPreviewCache: 尾部抽检 -sseof 必须是负数十（-10）', () => {
    const start = src.indexOf('export const verifyPreviewCache')
    assert.ok(start >= 0, 'verifyPreviewCache 定位失败')
    const fnBody = src.slice(start)
    assert.match(fnBody, /'-sseof',\s*'-10'/)
    assert.doesNotMatch(fnBody, /'-sseof',\s*'10'/)
})

/** judgeTailProbe 口径不变：尾部明确损坏特征≥2行仍拦截（负数参数生效后靠它判定） */
test('judgeTailProbe: -sseof 生效后尾部损坏仍被拦截', () => {
    const stderr = 'invalid sync code\ninvalid sync code'
    const r = judgeTailProbe(stderr)
    assert.strictEqual(r.ok, false)
    assert.match(r.reason || '', /尾部解码异常/)
})
