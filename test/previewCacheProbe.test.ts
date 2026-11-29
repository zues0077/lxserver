import { test } from 'node:test'
import assert from 'node:assert/strict'
import { judgePreviewProbe } from '../src/server/decodeProbe'

// B② 试听缓存命中前校验的判定口径（纯函数）

test('judgePreviewProbe: 干净 head/tail → 放行、非 degraded', () => {
    assert.deepStrictEqual(judgePreviewProbe([], [], false, false), { ok: true, degraded: false })
})

test('judgePreviewProbe: 单行明确损坏特征(Invalid data/moov/Prediction) → 拦截（严格阈值≥1）', () => {
    assert.strictEqual(judgePreviewProbe(['[mp4] moov atom not found'], [], false, false).ok, false)
    assert.strictEqual(judgePreviewProbe(['Invalid data found when processing input'], [], false, false).ok, false)
    assert.strictEqual(judgePreviewProbe(['Prediction is not allowed in AAC-LC.'], [], false, false).ok, false)
})

test('judgePreviewProbe: 尾部单行特征也拦截（11-26 坏文件，旧≥2特征会漏放）', () => {
    const r = judgePreviewProbe([], ['[aac] invalid sync code'], false, false)
    assert.strictEqual(r.ok, false)
    assert.match(r.reason || '', /^tail:/)
})

test('judgePreviewProbe: 无特征但错误行≥3 → 拦截', () => {
    assert.strictEqual(judgePreviewProbe(['e1', 'e2', 'e3'], [], false, false).ok, false)
})

test('judgePreviewProbe: 单行轻微警告(<3行且无特征) → 放行（宁可漏杀不误杀）', () => {
    assert.deepStrictEqual(judgePreviewProbe(['[mov] minor header warning'], [], false, false), { ok: true, degraded: false })
})

test('judgePreviewProbe: 探针无结论(degraded) → 放行但标记 degraded（调用方只给短戳）', () => {
    assert.deepStrictEqual(judgePreviewProbe([], [], true, false), { ok: true, degraded: true })
    assert.deepStrictEqual(judgePreviewProbe([], [], false, true), { ok: true, degraded: true })
})

test('judgePreviewProbe: 一侧 degraded 但另一侧有明确损坏 → 仍拦截', () => {
    // head 正常跑出结论且损坏 → 拦；tail 探针无结论(degraded)不影响 head 的判定
    assert.strictEqual(judgePreviewProbe(['Decode error rate 0.99'], [], false, true).ok, false)
    // 反过来：head 探针无结论，tail 正常跑出结论且损坏 → 拦
    assert.strictEqual(judgePreviewProbe([], ['invalid sync code'], true, false).ok, false)
})
