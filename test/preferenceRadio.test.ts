/**
 * 喜好电台（首启喜好向导 → 按喜好随机播放）回归测试。
 *
 * 覆盖两件事：
 *   1) 纯函数 buildPreferencePool 的去重 / 多标签合并 / 洗牌正确性；
 *   2) 喜好选项与兜底词契约（都是能搜到真实歌单的 soda 分类词）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PREFERENCE_TAGS,
  FALLBACK_TAG,
  shuffle,
  buildPreferencePool,
} from '../src/server/preferenceRadio'

const song = (id, extra = {}) => ({ id, songmid: id, name: '歌曲' + id, source: 'soda', ...extra })

test('PREFERENCE_TAGS：选项唯一、有名称、兜底词合法', () => {
  const ids = PREFERENCE_TAGS.map((t) => t.id)
  assert.equal(new Set(ids).size, ids.length, '喜好选项不得重复')
  for (const t of PREFERENCE_TAGS) {
    assert.ok(t.id && t.name, '每个选项需有 id 与显示名')
  }
  assert.ok(ids.includes(FALLBACK_TAG), '兜底词应是一个合法喜好选项')
  assert.ok(ids.length >= 8 && ids.length <= 16, `选项数应在 8~16 之间，实际 ${ids.length}`)
})

test('shuffle：Fisher–Yates 保留全部元素（可注入 rng 复现）', () => {
  const input = [1, 2, 3, 4, 5]
  const out = shuffle(input, () => 0) // 恒定 rng
  assert.equal(out.length, input.length)
  assert.deepEqual(out.slice().sort((a, b) => a - b), input.slice().sort((a, b) => a - b))
  assert.deepEqual(input, [1, 2, 3, 4, 5], 'shuffle 不得修改原数组')
})

test('buildPreferencePool：同一首歌跨标签只保留一次，并累积 _radioTags', () => {
  const shared = song('s1')
  const out = buildPreferencePool([
    { tag: '治愈', songs: [shared, song('s2')] },
    { tag: '轻音乐', songs: [shared, song('s3')] },
  ], () => 0.5)
  assert.equal(out.length, 3, 's1/s2/s3 共 3 首，s1 去重')
  const s1 = out.find((s) => s.id === 's1')
  assert.deepEqual(s1._radioTags, ['治愈', '轻音乐'])
  assert.deepEqual(out.find((s) => s.id === 's2')._radioTags, ['治愈'])
  assert.deepEqual(out.find((s) => s.id === 's3')._radioTags, ['轻音乐'])
})

test('buildPreferencePool：跳过无 id 项、容忍空数组与非数组', () => {
  const out = buildPreferencePool([
    { tag: '热歌', songs: [song('a'), { name: '无 id' }, null] },
    { tag: '国风', songs: [] },
    { tag: '古典', songs: '不是数组' as any },
  ], () => 0.5)
  assert.equal(out.length, 1)
  assert.equal(out[0].id, 'a')
})

test('buildPreferencePool：空输入返回空池', () => {
  assert.deepEqual(buildPreferencePool([], () => 0.5), [])
})
