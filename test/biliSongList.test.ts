/**
 * B站歌单业务单测（纯函数 + 源码契约，不发任何网络请求）。
 *
 * 覆盖用户 2026-12 反馈的两处限制：
 *   1) bili 歌单搜索以前只拿 menu/rank 前 50（实际 12 条）按标题过滤 → 关键词不命中即空列表；
 *      现在改成「视频当歌单」：搜视频 → wbi/view 判合集(ugc_season)/多P(pages>1)。
 *   2) au 歌单搜索遇到 403（中文词必 403）直接抛错 → 现在兜底 trending + 本地过滤。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isBiliMpId, parseBiliMpId } from '../src/server/extraSources/bilibili'

const readSrc = (rel: string): string =>
  fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

test('多P 歌单 id：bili-mp|<bvid> 能解析，别的前缀/空值一律退回空串', () => {
  assert.equal(parseBiliMpId('bili-mp|BV1wWJa61EYv'), 'BV1wWJa61EYv')
  assert.equal(isBiliMpId('bili-mp|BV1wWJa61EYv'), true)
  // 不是多P 歌单 id 的一律不认（含官方 menu / 合集 / 系列 / 裸 BV）
  assert.equal(parseBiliMpId('10624'), '')
  assert.equal(parseBiliMpId('bili-season|477676711|9052522'), '')
  assert.equal(parseBiliMpId('BV1wWJa61EYv'), '')
  assert.equal(parseBiliMpId(''), '')
  assert.equal(isBiliMpId('BV1wWJa61EYv'), false)
})

test('bili 歌单详情分三条路：多P → 合集/系列 → 官方 menu（顺序不能反）', () => {
  const src = readSrc('../src/server/extraSources/bilibili.ts')
  const block = src.match(/export async function getSongListDetail[\s\S]*?\n\}/)![0]
  const iMp = block.indexOf('parseBiliMpId')
  const iMp2 = block.indexOf('isBilibiliId')
  const iSeason = block.indexOf('parseBiliVideoId')
  const iOfficial = block.indexOf('getOfficialMenuDetail')
  assert.ok(iMp >= 0 && iSeason >= 0 && iOfficial >= 0, '三条分支都必须存在')
  assert.ok(iMp < iSeason && iSeason < iOfficial, '多P → 合集 → 官方 menu 的判定顺序必须保持')
  assert.ok(iMp2 > iMp, '裸 BV 号也要能被当作多P 视频处理')
  // 官方菜单详情仍走 h5/menus/{sid}（旧的 web/song/of-menu 已 404）
  assert.match(src, /export async function getSongListDetail[\s\S]*?getOfficialMenuDetail\(sid\)/)
})

test('bili 歌单搜索：不再只打 menu/rank，而是视频搜 + wbi/view 判合集/多P', () => {
  const src = readSrc('../src/server/extraSources/bilibili.ts')
  const block = src.match(/export async function searchPlaylists[\s\S]*?\n\}/)![0]
  assert.match(block, /searchSongs\(text/, '必须用视频搜索做召回')
  assert.match(block, /fetchWbiViewOnce\(/, '必须并发查 wbi/view 判合集/多P')
  assert.match(block, /ugc_season/, '必须识别合集 ugc_season')
  assert.match(block, /pages\.length > 1/, '必须识别多P')
  assert.match(block, /fetchOfficialMenus\(/, '官方菜单仍需保留（标题命中时附在后面）')
  assert.doesNotMatch(block, /menu\/rank\?pn=1&ps=50/, '不能退回只拿 menu/rank 前 50 的老实现')
})

test('bili 官方歌单来源：menu/rank + menu/hit 合并去重（原来只有 rank 12 条）', () => {
  const src = readSrc('../src/server/extraSources/bilibili.ts')
  const fn = src.match(/async function fetchOfficialMenus\([\s\S]*?\n\}/)![0]
  assert.match(fn, /menu\/rank/, '必须含 menu/rank')
  assert.match(fn, /menu\/hit/, '必须含 menu/hit（额外 11 条官方歌单）')
  assert.match(fn, /seen\.has\(id\)/, '两路结果按 menuId 去重')
})

test('bili 歌单列表：tagId 真的分发到不同数据源，不再忽略', () => {
  const src = readSrc('../src/server/extraSources/bilibili.ts')
  const tags = src.match(/export async function getSongListTags\([\s\S]*?\n\}/)![0]
  assert.match(tags, /id: 'rank'/)
  assert.match(tags, /id: 'hot'/)
  assert.match(tags, /id: 'new'/)
  const block = src.match(/export async function getSongListList\([\s\S]*?\n\}/)![0]
  assert.match(block, /String\(tagId \|\| ''\)\.trim\(\) \|\| 'rank'/, '空 tagId 默认 rank')
  assert.match(block, /tag === 'hot' \|\| tag === 'new'/, 'hot/new 走音乐分区（视频→合集/多P）')
  assert.match(block, /fetchRegionPlaylistCards\(tag\)/)
  assert.match(block, /fetchOfficialMenus\(\)/, 'rank 走官方菜单合并')
  assert.doesNotMatch(block, /tagId 暂忽略/, '不能再忽略 tagId')
})

test('bili 音乐分区来源：榜单/新投稿 → 只保留合集与多P，且控量探测', () => {
  const src = readSrc('../src/server/extraSources/bilibili.ts')
  const fn = src.match(/async function fetchRegionPlaylistCards\([\s\S]*?\n\}/)![0]
  assert.match(fn, /ranking\/v2\?rid=3|REGION_RANKING_API/, '热门来源用音乐区榜单')
  assert.match(fn, /REGION_NEWLIST_API|newlist\?rid=3/, '新投稿来源用音乐区 newlist')
  assert.match(fn, /_videos > 1/, 'videos>1 的稿件直接算多P')
  assert.match(fn, /REGION_PROBE_LIMIT/, '探合集必须限量，不能 97 条全打 wbi/view')
  assert.match(fn, /seasonToPlaylistCard\(/, '合集必须复用合集卡片映射')
  assert.match(fn, /multipartToPlaylistCard\(/, '多P 必须复用多P 卡片映射')
  // 结果要带缓存，避免每次点分类都重探
  assert.match(fn, /REGION_CACHE/)
})

test('bili 多P 歌单详情：pagelist 取全量分P，每首带自己的 cid（不再串到 P1）', () => {
  const src = readSrc('../src/server/extraSources/bilibili.ts')
  const fn = src.match(/async function getMultipartPlaylistDetail\([\s\S]*?\n\}/)![0]
  assert.match(fn, /PAGELIST_API/, '必须用 pagelist 拿全量分P')
  assert.match(fn, /cid: String\(p\?\.cid \|\| ''\)/, '每首必须回传它自己的 cid')
  assert.match(fn, /return \{\s*info: \{/, '详情必须返回 {info, list, total} 契约（前端 renderDetail 读 data.info）')
  assert.match(fn, /list,\s*total: list\.length/s, '必须带 total')
})

test('bili toBiliSong：带 cid 时 id 拼成 BV|cid，pickIds 能直接取到（免再查 pagelist）', () => {
  const src = readSrc('../src/server/extraSources/bilibili.ts')
  // 函数体里带一个内嵌的 `}): any | null {` 签名，所以不能靠 `\n}` 截断，直接对全文件断言
  assert.match(src, /\/\*\* 分P 的 cid：多P 歌单里每首都不同[\s\S]*?\n  cid\?: string\n\}\)/, 'toBiliSong 必须接受 cid 字段')
  assert.match(src, /const songId = cid \? `\$\{bvid\}\|\$\{cid\}` : bvid/, '带 cid 时 id 要拼 BV|cid')
  assert.match(src, /\.\.\.\(cid \? \{ cid \} : \{\}\)/, 'meta.cid 也要写进去')
  // pickIds 要仍能拆 BV|cid
  const pick = src.match(/function pickIds\([\s\S]*?\n\}/)![0]
  assert.match(pick, /split\('\|'\)/, 'pickIds 必须还能拆 BV|cid')
})

test('au 歌单搜索：非 200（403）/0 条时兜底 trending 本地过滤，不抛错', () => {
  const src = readSrc('../src/server/extraSources/audius.ts')
  const block = src.match(/export async function searchSongList[\s\S]*?\n\}/)![0]
  assert.match(block, /playlists\/search/, '主路仍走 playlists/search')
  assert.match(block, /playlists\/trending/, '必须兜底 trending')
  assert.match(block, /listRequest\(/, '兜底必须走 listRequest 强超时（5s）')
  assert.match(block, /degraded: true/, '兜底失败要返回 degraded 标记')
  assert.doesNotMatch(block, /throw new Error\(`Audius 歌单搜索失败/, '不能再直接抛错让前端白屏')
  assert.match(block, /counterpart|playlist_name|description/, '兜底要按标题/描述本地过滤')
  // 非 200 判定仍在（不再 throw，而是转兜底）
  assert.match(block, /statusCode === 200/, '要显式判 200，非 200 走兜底')
})

test('前端歌单入口：bili 链接能抽出视频/合集/音频歌单三种 id', () => {
  const js = readSrc('../public/music/js/songlist_manager.js')
  const fn = js.match(/function resolveExternalId\([\s\S]*?\n    \}/)![0]
  assert.match(fn, /bili-mp\|/, '视频链接 → bili-mp|BV...')
  assert.match(fn, /season_id=/, '合集链接要抽 season_id')
  assert.match(fn, /menuId/, '音频区歌单链接仍要抽 menuId')
  assert.match(fn, /BV\[0-9A-Za-z\]\{8,\}/, '要能识别视频页 /video/BVxxx')
})
