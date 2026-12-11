/**
 * Audius（au，第 9 平台）纯函数单测：不触发任何网络请求，也不 import 带全局初始化的 index。
 * 搜索/取链的实际连通性靠容器内实测（见 docs/au-platform.md）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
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

test('取链分派：userApi 别名表与 extraSources URL 表都覆盖 au（纯文本断言，避免 import 全局初始化）', () => {
  const userApiSrc = fs.readFileSync(fileURLToPath(new URL('../src/server/userApi.ts', import.meta.url)), 'utf8')
  const extraSrc = fs.readFileSync(fileURLToPath(new URL('../src/server/extraSources/index.ts', import.meta.url)), 'utf8')

  // userApi 的 EXTRA_SOURCE_ALIASES 必须含 au，否则取链入口不认这个平台（实测 500）
  const aliasBlock = userApiSrc.match(/EXTRA_SOURCE_ALIASES[^=]*=\s*\{([\s\S]*?)\n\}/)
  assert.ok(aliasBlock, '应能定位 EXTRA_SOURCE_ALIASES 定义')
  assert.match(aliasBlock![1], /\bau\s*:/, '别名表必须包含 au，否则 /api/music/url 会报「未找到支持 au 平台的自定义源」')
  assert.match(aliasBlock![1], /'audius'/, 'au 别名应含 audius')

  // extraSources 的取流表必须把 au 映射到 audius.getAudioUrl
  assert.match(extraSrc, /\bau:\s*audius\.getAudioUrl/, '取流表必须包含 au -> audius.getAudioUrl')
})

test('au 待遇修复：歌手维度放行 + 详情字段契约 + 聚合入口（纯文本断言）', () => {
  const serverSrc = fs.readFileSync(fileURLToPath(new URL('../src/server/server.ts', import.meta.url)), 'utf8')
  const audiusSrc = fs.readFileSync(fileURLToPath(new URL('../src/server/extraSources/audius.ts', import.meta.url)), 'utf8')

  // 单源歌手搜索守卫：au 仅 singer 放行（不能一刀切 isExtraSource，否则 album 会 500）
  assert.match(serverSrc, /source === 'au' && type === 'singer'/, '歌手搜索守卫必须显式放行 au 的 singer 维度')
  // 歌手详情守卫：放行 au
  assert.match(serverSrc, /source === 'soda' \|\| source === 'bili' \|\| source === 'au'/, '歌手详情守卫必须放行 au')
  // 聚合 sources 数组含 au
  assert.match(serverSrc, /'bili', 'soda', 'kglite', 'au'\]/, '服务端聚合搜索数组必须含 au')
  // 聚合歌手维度守卫放行 au singer
  assert.match(serverSrc, /src === 'au' && type === 'singer'/, '聚合歌手守卫必须放行 au 的 singer 维度')
  // 失败换源改用 isExtraSource
  assert.match(serverSrc, /!result && extraSources\.isExtraSource\(source\)/, '失败后换源必须用 isExtraSource 覆盖 au')

  // getUserCard 字段契约：前端 renderArtistHeader 直接插值 musicSize/albumSize，缺失会显示 undefined
  const cardBlock = audiusSrc.match(/export async function getUserCard[\s\S]*?\n\}/)
  assert.ok(cardBlock, '应能定位 getUserCard')
  assert.match(cardBlock![0], /picUrl:/, 'getUserCard 必须返回 picUrl（前端收藏/头像用）')
  assert.match(cardBlock![0], /musicSize:\s*0/, 'getUserCard 必须返回 musicSize，否则页面显示 undefined 歌曲')
  assert.match(cardBlock![0], /albumSize:\s*0/, 'getUserCard 必须返回 albumSize，否则页面显示 undefined 专辑')
})

test('au 歌单/榜单强超时：三个「点进去干等」接口都套 5s 硬超时并降级返回空列表', () => {
  const audiusSrc = fs.readFileSync(fileURLToPath(new URL('../src/server/extraSources/audius.ts', import.meta.url)), 'utf8')

  // withTimeout 必须被 import，LIST_TIMEOUT 必须是 5s
  assert.match(audiusSrc, /import \{[^}]*withTimeout[^}]*\} from ['"]\.\.\/musicAccount\/http['"]/, '必须 import withTimeout')
  assert.match(audiusSrc, /const LIST_TIMEOUT = 5000/, '强超时必须是 5s')

  // listRequest 辅助函数必须存在且内部真的用 withTimeout 包 request
  const helper = audiusSrc.match(/async function listRequest[\s\S]*?\n\}/)
  assert.ok(helper, '应能定位 listRequest 辅助函数')
  assert.match(helper![0], /withTimeout\(request/, 'listRequest 必须用 withTimeout 包裹 request')
  assert.match(helper![0], /degraded:\s*true/, 'listRequest 超时必须返回 degraded 标记（不抛，避免前端干等）')

  // 三个「点进去就转圈」的接口都必须走 listRequest 且有 degraded 降级返回
  for (const fn of ['getLeaderboardList', 'getSongListList', 'getSongListDetail']) {
    const block = audiusSrc.match(new RegExp(`export async function ${fn}[\\s\\S]*?\\n\\}`))
    assert.ok(block, `应能定位 ${fn}`)
    assert.match(block![0], /listRequest\(/, `${fn} 必须走 listRequest 强超时`)
    assert.match(block![0], /degraded: true/, `${fn} 超时必须降级返回空列表，前端不再干等`)
  }

  // 歌单详情必须返回 {info:{...},list,total} 契约：前端 loadDetail 读 data.info，
  // renderDetail 首行 `if (!info) return`，缺 info 会整页卡在「正在加载」。
  const detailBlock = audiusSrc.match(/export async function getSongListDetail[\s\S]*?\n\}/)![0]
  assert.match(detailBlock, /info:\s*\{\s*\.\.\.\(info\s*\|\|\s*\{\}\)/, '歌单详情正常分支必须用 info 包裹，对齐 bili/soda 契约')
  assert.match(detailBlock, /info:\s*\{\s*id:\s*pid/, '歌单详情降级分支也必须带 info，否则前端仍卡在加载')
})
