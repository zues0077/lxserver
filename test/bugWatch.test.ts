import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classify, assertProbeArg, getBugWatchSummary, report, setBugAlerter } from '../src/server/utils/bugWatch'

test('业务噪声含 undefined 误判陷阱 → NOISE', () => {
  for (const s of [
    '[自定义源-xx] 响应为 HTML 网页，已提前丢弃',
    'lerd code=undefined: undefined',
    'undefined（副本2）',
    '请求限流 429',
    '汽水试听片段已放行',
  ]) {
    assert.equal(classify(s), 'NOISE', s)
  }
})

test('宿主 TypeError / 看门狗 → BUG；音源脚本栈帧 → NOISE', () => {
  assert.equal(classify('TypeError: Cannot read properties of undefined'), 'BUG')
  assert.equal(classify('[看门狗] 主事件循环心跳超时（120000ms）'), 'BUG')
  assert.equal(classify({ message: 'TypeError: x is not a function', stack: 'at /data/users/source/foo.js:1:1' }), 'NOISE')
  assert.equal(classify({ message: 'TypeError: x is not a function', stack: 'at /app/server/server.js:42:1' }), 'BUG')
})

test('probeQuiet 上下文下一律 NOISE', () => {
  assert.equal(classify('TypeError: whatever', { probeQuiet: true }), 'NOISE')
})

test('-sseof 正数 → 自检失败并记 P0；负数正常', () => {
  assert.equal(assertProbeArg('t', ['-sseof', '-10']), true)
  assert.equal(assertProbeArg('t', ['-sseof', '10']), false)
  const summary = getBugWatchSummary()
  assert.ok(summary.byLevel.P0 >= 1, '正数 -sseof 应记一条 P0')
  assert.ok(summary.lastBugs.some(b => b.signal === 'PROBE_ARG_REJECTED'))
})

test('正常结论只写日志不提示：report 返回 null 且不触发 alerter', () => {
  let alerted = 0
  setBugAlerter(() => { alerted++ })
  const r = report('S9', '服务启动完成，加载 42 个源')
  assert.equal(r, null)
  assert.equal(alerted, 0)
})

test('P0 事件触发一次 alerter（同 key 24h 内只一次）', () => {
  let alerted = 0
  setBugAlerter(() => { alerted++ })
  report('S1', '[异常捕获] 未捕获的同步异常: test-p0-alert-unique-xyz', { forceLevel: 'P0' })
  report('S1', '[异常捕获] 未捕获的同步异常: test-p0-alert-unique-xyz', { forceLevel: 'P0' })
  assert.equal(alerted, 1, '同 key 24h 内只弹一次')
})
