/**
 * 汽水漫游（A1）回归测试：映射逻辑必须把车机曲目转成我们自己 soda 音源体系可播放的结构。
 * 关键：source 必须是 'soda'（不是上游的 'qishui'），id 必须是 `soda_<纯数字>`，
 * 否则我们的 extraSources 取链链路与 fileCache 索引都不认。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeTrack, safeRoamProfile } from '../src/server/discover/qishuiRoam'

test('normalizeTrack：车机 track_entity 映射成我们 soda 音源结构', () => {
  const raw = {
    track_entity: {
      base_info: { id: '7672975848727250945', name: '测试歌曲', duration_ms: 185000 },
      related_info: {
        artist_links: [{ name: '歌手甲' }, { name: '歌手乙' }],
        album_link: { name: '测试专辑' },
      },
      display_info: { cover_url: { urls: ['https://img.example/cover/'], uri: 'abc', template_prefix: 'c5' } },
    },
  }
  const song = normalizeTrack(raw)
  assert.ok(song)
  assert.equal(song.source, 'soda')
  assert.equal(song.id, 'soda_7672975848727250945')
  assert.equal(song.songId, '7672975848727250945')
  assert.equal(song.name, '测试歌曲')
  assert.equal(song.singer, '歌手甲、歌手乙')
  assert.equal(song.albumName, '测试专辑')
  assert.equal(song._discoverSource, 'qishui_roam')
  assert.equal(song.meta.qishuiTrackId, '7672975848727250945')
  assert.match(song.img, /https:\/\/img\.example\/cover\/abc~c5-resize:300:300\.webp/)
  assert.equal(song.interval, '3:05')
})

test('normalizeTrack：兼容嵌套 media.track_entity 与缺字段兜底', () => {
  const raw = { entity: { media: { track_entity: { base_info: { id: '12345', name: '歌' } } } } }
  const song = normalizeTrack(raw)
  assert.equal(song.id, 'soda_12345')
  assert.equal(song.singer, '未知歌手')
  assert.equal(song.img, '')
  assert.equal(song.interval, '')
})

test('normalizeTrack：无 id / 无 name 返回 null', () => {
  assert.equal(normalizeTrack({}), null)
  assert.equal(normalizeTrack({ base_info: { name: '只有名字' } }), null)
})

test('safeRoamProfile：绝不含 token/credential 等敏感字段', () => {
  const p = safeRoamProfile('fresh')
  assert.equal(p.preference, 'fresh')
  const json = JSON.stringify(p)
  assert.ok(!json.includes('token'))
  assert.ok(!json.includes('credential'))
  assert.ok(!json.includes('cookie'))
})
