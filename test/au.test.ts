/**
 * Audius（au，第 9 平台）纯函数单测：不触发任何网络请求，也不 import 带全局初始化的 index。
 * 搜索/取链的实际连通性靠容器内实测（见 docs/au-platform.md）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeTrackId,
  isAudiusId,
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
