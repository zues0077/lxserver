/**
 * QQ 音乐个性电台（第二梯队）回归测试：
 *  - 归一化必须产出 tx 取链依赖的原生字段（songmid / strMediaMid / albumMid / songId / types）
 *  - uin 提取要能剥掉 o 前缀
 *  - 缺 uin 时要直接报错，不去打上游（comm.uid 为空必被回 1000）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeQqRadioTrack, qqUinOfCookie } from '../src/server/discover/qqRadio'

const rawTrack = {
  mid: '002CqtaC3jYZpu',
  id: 107762076,
  name: '虚拟',
  title: '虚拟',
  interval: 240,
  singer: [
    { id: 940748, mid: '004WgCsE3KBddt', name: '陈粒' },
    { id: 2, mid: '000xx', name: '合唱' },
  ],
  album: { id: 1526212, mid: '004fAhFe0fdHYF', name: '小梦大半' },
  file: { media_mid: '0019lfLV2Rl8VH', size_128mp3: 3851267, size_320mp3: 9627881, size_flac: 22703806 },
}

test('normalizeQqRadioTrack：对齐 tx 取链字段', () => {
  const s = normalizeQqRadioTrack(rawTrack)
  assert.ok(s)
  assert.equal(s.source, 'tx')
  assert.equal(s.songmid, '002CqtaC3jYZpu')
  assert.equal(s.strMediaMid, '0019lfLV2Rl8VH')
  assert.equal(s.albumMid, '004fAhFe0fdHYF')
  assert.equal(s.songId, 107762076)
  assert.equal(s.name, '虚拟')
  assert.equal(s.singer, '陈粒、合唱')
  assert.equal(s.albumName, '小梦大半')
  assert.equal(s.interval, '4:00')
  assert.equal(s._discoverSource, 'qq_radio')
  assert.match(s.img, /T002R800x800M000004fAhFe0fdHYF\.jpg/)
  assert.ok(Array.isArray(s.types) && s.types.some(t => t.type === '128k'))
  assert.equal(s.meta.strMediaMid, '0019lfLV2Rl8VH')
})

test('normalizeQqRadioTrack：缺 mid 或 title 返回 null（不把脏数据塞进队列）', () => {
  assert.equal(normalizeQqRadioTrack({}), null)
  assert.equal(normalizeQqRadioTrack({ mid: 'x' }), null)
  assert.equal(normalizeQqRadioTrack({ name: '只有名字' }), null)
})

test('normalizeQqRadioTrack：无专辑图时退回歌手头像', () => {
  const s = normalizeQqRadioTrack({ ...rawTrack, album: {} })
  assert.match(s.img, /T001R800x800M000004WgCsE3KBddt\.jpg/)
  assert.equal(s.strMediaMid, '0019lfLV2Rl8VH')
})

test('qqUinOfCookie：剥 o 前缀，支持 wxuin', () => {
  assert.equal(qqUinOfCookie('uin=o0123456789; qm_keyst=abc'), '0123456789')
  assert.equal(qqUinOfCookie('uin=123456; qm_keyst=abc'), '123456')
  assert.equal(qqUinOfCookie('wxuin=987654; wxrefresh_token=x'), '987654')
  assert.equal(qqUinOfCookie('qm_keyst=only'), '')
  assert.equal(qqUinOfCookie('uin=0'), '')
  assert.equal(qqUinOfCookie(''), '')
})

test('fetchQqRadio：缺 uin 直接报错，不打上游', async () => {
  const { fetchQqRadio } = await import('../src/server/discover/qqRadio')
  await assert.rejects(() => fetchQqRadio({ cookie: 'qm_keyst=only', uin: '' }), /需要先配置 QQ 音乐账号/)
})
