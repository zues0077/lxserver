/**
 * 随心听三步升级（3.1 跨源取池 / 3.2 续拉+跳过降权 / 3.3 红心反推口味）回归。
 *
 * 覆盖：
 *   1) radioSongKey / buildPreferencePool：跨源后按 source|id 去重，不同平台同数字 id 不再互相误杀；
 *   2) inferTasteTags：歌单名命中曲风词的统计与排序；
 *   3) 路由与前端契约（静态断言）：/api/music/preference/more 与 /taste 存在、前端监听 ended/error 区分自然播完。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  radioSongKey,
  buildPreferencePool,
  inferTasteTags,
} from '../src/server/preferenceRadio'

const ROOT = path.resolve(import.meta.dirname, '..')

test('radioSongKey：按 source|id 拼键，缺 source 时也能退化取 id', () => {
  assert.equal(radioSongKey({ source: 'wy', songmid: '123' }), 'wy|123')
  assert.equal(radioSongKey({ source: 'tx', id: '123' }), 'tx|123')
  assert.equal(radioSongKey({ meta: { source: 'kg', songId: 'h1' } }), 'kg|h1')
  assert.equal(radioSongKey({ id: 'solo' }), '|solo')
  assert.equal(radioSongKey({ name: '无 id' }), '')
  assert.equal(radioSongKey(null), '')
})

test('buildPreferencePool：不同平台同 id 不再被误判为同一首', () => {
  const out = buildPreferencePool([
    { tag: '热歌', songs: [{ source: 'wy', songmid: '123', name: 'A' }] },
    { tag: '热歌', songs: [{ source: 'tx', songmid: '123', name: 'B' }] },
  ], () => 0.5)
  assert.equal(out.length, 2, 'wy|123 与 tx|123 是两首歌，必须都保留')
  assert.deepEqual(out.map(s => s.name).sort(), ['A', 'B'])
})

test('buildPreferencePool：同源同 id 跨标签仍只保留一次，并累积 _radioTags', () => {
  const out = buildPreferencePool([
    { tag: '治愈', songs: [{ source: 'soda', songmid: '9', name: 'C' }] },
    { tag: '轻音乐', songs: [{ source: 'soda', songmid: '9', name: 'C' }] },
  ], () => 0.5)
  assert.equal(out.length, 1)
  assert.deepEqual(out[0]._radioTags, ['治愈', '轻音乐'])
})

test('inferTasteTags：歌单名命中的曲风词按次数降序返回，未命中的不计入', () => {
  const tags = inferTasteTags(
    ['周杰伦精选集', '周杰伦 摇滚 合集', '粤语经典 90 年代', '粤语 摇滚 现场'],
    ['周杰伦'],
  )
  const ids = tags.map(t => t.id)
  assert.ok(ids.includes('摇滚'), '摇滚在 4 个歌单里命中 2 次 + 粉丝向 0.5×, 应出现')
  assert.ok(ids.includes('粤语'))
  assert.ok(!ids.includes('说唱'), '没命中的曲风词不得凭空出现')
  for (let i = 1; i < tags.length; i++) {
    assert.ok(tags[i - 1].weight >= tags[i].weight, '必须按 weight 降序')
  }
  const yue = tags.find(t => t.id === '粤语')
  assert.ok(yue && yue.weight >= 2, '粤语命中 2 个歌单名，weight 至少 2')
})

test('inferTasteTags：空输入返回空数组，大小写/英文关键词也能命中', () => {
  assert.deepEqual(inferTasteTags([], []), [])
  assert.deepEqual(inferTasteTags(null as any, null as any), [])
  const tags = inferTasteTags(['CHILL EDM MIX', 'Rock Classics'], [])
  const ids = tags.map(t => t.id)
  assert.ok(ids.includes('电子'), 'EDM 应命中电子')
  assert.ok(ids.includes('摇滚'), 'rock 应命中摇滚（大小写不敏感）')
})

const server = fs.readFileSync(path.join(ROOT, 'src/server/server.ts'), 'utf8')
const js = fs.readFileSync(path.join(ROOT, 'public/music/js/preference_radio.js'), 'utf8')
const radio = fs.readFileSync(path.join(ROOT, 'src/server/preferenceRadio.ts'), 'utf8')

test('后端路由：/api/music/preference/more 与 /taste 都已注册，且 radio 支持 round/excludeKeys', () => {
  assert.ok(server.includes("pathname === '/api/music/preference/more'"), '缺少续拉路由')
  assert.ok(server.includes("pathname === '/api/music/preference/taste'"), '缺少红心反推路由')
  const radioBlock = server.slice(
    server.indexOf("pathname === '/api/music/preference/radio'"),
    server.indexOf("pathname === '/api/music/preference/more'"),
  )
  assert.ok(radioBlock.includes('excludeKeys'), 'radio 路由应把 excludeKeys 传给取池函数')
  assert.ok(radioBlock.includes('round'), 'radio 路由应把 round 传给取池函数')
})

test('后端取池：跨源列表覆盖 wy/tx/kg/kw/mg，且 round>0 不走缓存', () => {
  for (const src of ['wy', 'tx', 'kg', 'kw', 'mg']) {
    assert.ok(radio.includes(`'${src}'`), `缺少跨源 ${src}`)
  }
  assert.ok(radio.includes('round === 0 && poolCache'), '缓存只在 round=0 命中')
  assert.ok(radio.includes('EXTRA_LOOKUP_BUDGET'), '必须有跨源外查预算，避免一次取池打爆上游')
  assert.ok(radio.includes('applyExclude'), 'excludeKeys 必须在前端传入时生效')
})

test('前端：3.2 续拉走 /api/music/preference/more，并用 appendToPlaylist 追加', () => {
  assert.ok(js.includes("'/api/music/preference/more?'"), '续拉应请求 /more')
  assert.ok(js.includes("qs.set('round'"), '续拉应带 round 换池')
  assert.ok(js.includes("qs.set('excludeKeys'"), '续拉应带 excludeKeys 去重')
  assert.ok(js.includes('window.appendToPlaylist(list)'), '续拉应用尾部追加，不打断当前播放')
  assert.ok(js.includes("window.currentPlayingScope !== 'preference_radio'"), '切到别的模式后应停手')
})

test('前端：3.2 跳过判定区分自然播完/出错，不误伤', () => {
  assert.ok(js.includes("addEventListener('ended'"), '必须监听 ended（自然播完不算跳过）')
  assert.ok(js.includes("addEventListener('error'"), '必须监听 error（出错顺延不算跳过）')
  assert.ok(js.includes('naturalEndPending'), '应有自然播完标记')
  assert.ok(js.includes('skippedSongKeys'), '应记跳过歌曲')
  assert.ok(js.includes('skippedSingers'), '应记跳过歌手')
  assert.ok(js.includes('total * 0.5'), '播放不到一半才判为跳过')
})

test('前端：3.3 红心反推口味并并入画像，向导里有提示位', () => {
  assert.ok(js.includes("'/api/music/preference/taste?'"), '应请求红心反推接口')
  assert.ok(js.includes('getTasteTags'), '缺少 getTasteTags')
  assert.ok(js.includes('pref-radio-taste'), '向导里应有口味识别提示位')
  assert.ok(js.includes('mergedTags'), '反推标签应并入本次画像')
})
