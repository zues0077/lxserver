import test from 'node:test'
import assert from 'node:assert'
import { normalizeTxSongId as fromLyric } from '../src/modules/utils/musicSdk/tx/lyric.js'
import { normalizeTxSongId as fromComment } from '../src/modules/utils/musicSdk/tx/comment.js'

// 上游 2723a76：修复腾讯 songmid/songId 解析混淆。
// 旧逻辑 `if (songId) return songId` 会把字母数字 mid 当成数字 ID 直接返回，
// 导致 tx 歌词/评论取 ID、封面/歌词元数据错位。这里回归归一化判断本身。

for (const [name, fn] of [['lyric', fromLyric], ['comment', fromComment]]) {
  test(`QQ ${name}: 纯数字 songId（含字符串）识别为数字 ID，不再当中转`, () => {
    assert.deepEqual(fn({ songId: 7118467, songmid: '002e4iUs0VJ0Cg' }), {
      numericId: 7118467,
      effectiveMid: '002e4iUs0VJ0Cg',
    })
    assert.deepEqual(fn({ songId: '7118467' }), { numericId: 7118467, effectiveMid: '' })
  })

  test(`QQ ${name}: 字母数字 mid 塞进 songId 时，作为有效 mid 而非数字 ID`, () => {
    assert.deepEqual(fn({ songId: '002e4iUs0VJ0Cg' }), {
      numericId: null,
      effectiveMid: '002e4iUs0VJ0Cg',
    })
    // 显式 songmid 优先
    assert.deepEqual(fn({ songId: '002e4iUs0VJ0Cg', songmid: 'OTHERmid' }), {
      numericId: null,
      effectiveMid: 'OTHERmid',
    })
  })

  test(`QQ ${name}: 只有 songmid 时直接用它；都为空时无 mid`, () => {
    assert.deepEqual(fn({ songmid: '0039MnYb0qxYhV' }), { numericId: null, effectiveMid: '0039MnYb0qxYhV' })
    assert.deepEqual(fn({}), { numericId: null, effectiveMid: '' })
    // 非安全整数/0/负数不算有效数字 ID
    assert.deepEqual(fn({ songId: 0 }), { numericId: null, effectiveMid: '' })
    assert.deepEqual(fn({ songId: -5 }), { numericId: null, effectiveMid: '' })
  })
}
