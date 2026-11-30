import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { judgeRemoteGate, parseIntervalSeconds } from '../src/server/remoteStreamGate'
import { judgeTailProbe } from '../src/server/decodeProbe'

const __dirname = dirname(fileURLToPath(import.meta.url))

// —— parseIntervalSeconds ——

test('parseIntervalSeconds: m:ss / hh:mm:ss / 纯秒数', () => {
    assert.strictEqual(parseIntervalSeconds('04:13'), 253)
    assert.strictEqual(parseIntervalSeconds('01:02:03'), 3723)
    assert.strictEqual(parseIntervalSeconds('217'), 217)
    assert.strictEqual(parseIntervalSeconds(''), 0)
    assert.strictEqual(parseIntervalSeconds(undefined), 0)
    assert.strictEqual(parseIntervalSeconds('abc'), 0)
})

// —— judgeRemoteGate ——

const okWindows = [
    { at: 'head' as const, errLines: 0, sampled: true },
    { at: 'tail' as const, errLines: 0, sampled: true },
]

test('judgeRemoteGate: 正常直链（时长吻合、两窗口干净）→ 放行', () => {
    assert.deepStrictEqual(judgeRemoteGate(okWindows, 253.4, 253), { ok: true, kind: 'ok' })
})

test('judgeRemoteGate: 60 秒试听片段冒充整曲 → 拦截', () => {
    const r = judgeRemoteGate(okWindows, 60.0, 205)
    assert.strictEqual(r.ok, false)
    assert.strictEqual(r.kind, 'preview')
    assert.match(r.reason || '', /60 秒片段/)
})

test('judgeRemoteGate: 曲目不足 60 秒不做试听判定（避免误杀短片）', () => {
    assert.deepStrictEqual(judgeRemoteGate(okWindows, 31, 45), { ok: true, kind: 'ok' })
})

test('judgeRemoteGate: 流时长未知（ffprobe 失败）不判试听，只看解码', () => {
    assert.deepStrictEqual(judgeRemoteGate(okWindows, 0, 253), { ok: true, kind: 'ok' })
})

test('judgeRemoteGate: A 型乱序（头部 2805 行错误）→ 拦截', () => {
    const r = judgeRemoteGate([{ at: 'head', errLines: 2805, sampled: true }, { at: 'tail', errLines: 0, sampled: true }], 253.4, 253)
    assert.strictEqual(r.ok, false)
    assert.strictEqual(r.kind, 'corrupt')
    assert.match(r.reason || '', /head 窗口/)
})

test('judgeRemoteGate: B 型尾部乱序（头部干净、尾部 8219 行）→ 拦截', () => {
    const r = judgeRemoteGate([{ at: 'head', errLines: 0, sampled: true }, { at: 'tail', errLines: 8219, sampled: true }], 217, 217)
    assert.strictEqual(r.ok, false)
    assert.strictEqual(r.kind, 'corrupt')
    assert.match(r.reason || '', /tail 窗口/)
})

test('judgeRemoteGate: 截断伪误差（≤9 行）放行（宁可漏杀不误杀）', () => {
    assert.deepStrictEqual(
        judgeRemoteGate([{ at: 'head', errLines: 3, sampled: true }, { at: 'tail', errLines: 2, sampled: true }], 217, 217),
        { ok: true, kind: 'ok' },
    )
})

test('judgeRemoteGate: 采样失败窗口（sampled=false）不参与判定', () => {
    assert.deepStrictEqual(
        judgeRemoteGate([{ at: 'head', errLines: -1, sampled: false }, { at: 'tail', errLines: -1, sampled: false }], 0, 0),
        { ok: true, kind: 'ok' },
    )
})

// —— judgeTailProbe（B 型尾部乱序的落盘抽检口径）——

// —— probeRemoteStream 尾部抽检 -sseof 参数（同族 bug 回归）——

/**
 * 与 decodeProbeSseof.test.ts 同源的 -sseof 漏网回归：
 * remoteStreamGate.ts 的 probeRemoteStream 尾部抽检曾用正数 '10'，
 * ffmpeg 要求负值，导致 B 型尾部乱序在此层 100% 漏检。锁住源码必须是 '-10'。
 */
test('probeRemoteStream: 尾部抽检 -sseof 必须是负数十（-10），不能是正数 10', () => {
    const gateSrc = readFileSync(join(__dirname, '..', 'src', 'server', 'remoteStreamGate.ts'), 'utf8')
    const start = gateSrc.indexOf('export const probeRemoteStream')
    assert.ok(start >= 0, 'probeRemoteStream 函数体定位失败')
    const fnBody = gateSrc.slice(start)
    assert.match(fnBody, /'-sseof',\s*'-10'/, 'probeRemoteStream 尾部抽检应使用 -sseof -10（负数）')
    assert.doesNotMatch(fnBody, /'-sseof',\s*'10'/, 'probeRemoteStream 尾部抽检不得再用正数 10')
})

test('judgeTailProbe: 已知损坏特征 ≥1 行 → 拦截', () => {
    const r = judgeTailProbe('[flac @ 0x7415c46a48c0] invalid sync code')
    assert.strictEqual(r.ok, false)
    assert.match(r.reason || '', /invalid sync code/)
})

test('judgeTailProbe: Error submitting packet / Invalid data found（尾部坏文件实测特征）→ 拦截', () => {
    const stderr = [
        '[mp3float] Header missing',
        '[dec:mp3float] Error submitting packet to decoder: Invalid data found when processing input',
        '[dec:mp3float] Decode error rate 1 exceeds maximum 0.666667',
    ].join('\n')
    const r = judgeTailProbe(stderr)
    assert.strictEqual(r.ok, false)
    assert.match(r.reason || '', /Error submitting packet|Decode error rate/)
})

test('judgeTailProbe: 错误行数 ≥10 → 拦截', () => {
    const r = judgeTailProbe(Array.from({ length: 10 }, (_, i) => `err ${i}`).join('\n'))
    assert.strictEqual(r.ok, false)
})

test('judgeTailProbe: 干净尾部 / 低频零散错误 → 放行', () => {
    assert.deepStrictEqual(judgeTailProbe(''), { ok: true })
    assert.deepStrictEqual(judgeTailProbe('[flac] minor warning'), { ok: true })
})
