/**
 * Audius（au，第 9 平台）纯函数单测：不触发任何网络请求，也不 import 带全局初始化的 index。
 * 搜索/取链的实际连通性靠容器内实测（见 docs/au-platform.md）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeTrackId,
  isAudiusId,
  adaptTrack,
  adaptPlaylist,
  boardTimeOf,
} from '../src/server/extraSources/audius'

test('normalizeTrackId：从 songmid / id / meta 取 id，并剥掉 au_ 聚合前缀', () => {
  assert.equal(normalizeTrackId('QJpGKw'), 'QJpGKw')
  assert.equal(normalizeTrackId('au_QJpGKw'), 'QJpGKw')
  assert.equal(normalizeTrackId({ songmid: 'au_QJpGKw' }), 'QJpGKw')
  assert.equal(normalizeTrackId({ id: 'QJpGKw' }), 'QJpGKw')
  assert.equal(normalizeTrackId({ meta: { trackId: 'au_QJpGKw' } }), 'QJpGKw')
  assert.equal(normalizeTrackId({}), '')
})

test('isAudiusId：只认 4~16 位字母数字短串', () => {
  assert.ok(isAudiusId('QJpGKw'))
  assert.ok(isAudiusId('abc123'))
  assert.ok(!isAudiusId(''))
  assert.ok(!isAudiusId('au_QJpGKw'), '带前缀不算合法裸 id')
  assert.ok(!isAudiusId('has space'))
})

test('boardTimeOf：三个榜单 bangid 映射到 trending time；未知返回 null', () => {
  assert.equal(boardTimeOf('au_week'), 'week')
  assert.equal(boardTimeOf('au_month'), 'month')
  assert.equal(boardTimeOf('au_all'), 'allTime')
  assert.equal(boardTimeOf('au_day'), null, 'day 官方不支持')
  assert.equal(boardTimeOf('nope'), null)
})

test('adaptTrack：曲目归一化（含不可流式过滤）', () => {
  const t = adaptTrack({
    id: 'QJpGKw', title: 'Hello', duration: 192, is_streamable: true,
    artwork: { '480x480': 'http://x/c.jpg' },
    user: { id: 'P2NJ1', name: 'YAN MI', handle: 'yanmi' },
  })
  assert.equal(t.source, 'au')
  assert.equal(t.songmid, 'QJpGKw')
  assert.equal(t.name, 'Hello')
  assert.equal(t.singer, 'YAN MI')
  assert.equal(t.interval, '03:12')
  assert.equal(t.img, 'http://x/c.jpg')
  assert.equal(t.meta.trackId, 'QJpGKw')
  assert.equal(t.meta.handle, 'yanmi')
  assert.equal(adaptTrack({ id: 'x', is_streamable: false }), null, '不可流式应过滤')
})

test('adaptPlaylist：歌单卡片归一化，count 优先取 tracks 长度', () => {
  const p = adaptPlaylist({
    id: 'oEEWwjJ', playlist_name: 'NWO HITS', description: 'desc',
    artwork: { '480x480': 'http://x/p.jpg' },
    user: { id: 'zZR8pvZ', name: 'Biohack', handle: 'bio' },
    tracks: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
  })
  assert.equal(p.source, 'au')
  assert.equal(p.id, 'oEEWwjJ')
  assert.equal(p.name, 'NWO HITS')
  assert.equal(p.img, 'http://x/p.jpg')
  assert.equal(p.author, 'Biohack')
  assert.equal(p.count, 3)
  assert.equal(p.meta.playlistId, 'oEEWwjJ')
  assert.equal(adaptPlaylist({}), null)
})
