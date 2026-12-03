/**
 * serveFile（A5 本地流防误判断流）回归测试。
 * 覆盖 parseByteRange 的正确性——非法 Range 会被判 null（上层回 416），
 * 合法 Range（含后缀range）解析出正确的 start/end，避免拖动时误判。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseByteRange } from '../src/server/http/serveFile'

test('parseByteRange：标准区间 bytes=0-99', () => {
  assert.deepEqual(parseByteRange('bytes=0-99', 1000), { start: 0, end: 99 })
})

test('parseByteRange：开放尾区间 bytes=500-', () => {
  assert.deepEqual(parseByteRange('bytes=500-', 1000), { start: 500, end: 999 })
})

test('parseByteRange：后缀区间 bytes=-100（取最后100字节）', () => {
  assert.deepEqual(parseByteRange('bytes=-100', 1000), { start: 900, end: 999 })
})

test('parseByteRange：越界尾被夹到 size-1', () => {
  assert.deepEqual(parseByteRange('bytes=10-99999', 1000), { start: 10, end: 999 })
})

test('parseByteRange：非法输入返回 null（上层回 416）', () => {
  assert.equal(parseByteRange('bytes=-', 1000), null)
  assert.equal(parseByteRange('bytes=abc-def', 1000), null)
  assert.equal(parseByteRange('bytes=100-50', 1000), null)   // start > end
  assert.equal(parseByteRange('bytes=1000-', 1000), null)    // start 越界
  assert.equal(parseByteRange('bytes=0-0', 0), null)         // 空文件
  assert.equal(parseByteRange('garbage', 1000), null)
})

test('parseByteRange：后缀 bytes=-0 视为非法（suffix 且 first===0）', () => {
  assert.equal(parseByteRange('bytes=-0', 1000), null)
})
