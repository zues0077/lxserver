/**
 * 有声书栏目「B站评书合集」补充验证的契约单测（纯函数 + 源码契约，不发网络请求）。
 *
 * 覆盖三处缺口：
 *   1) 多P 合集取不到章节：getAlbumSongs 必须认 `bili-mp|<bvid>`（走 getMultipartPlaylistDetail）；
 *      且 searchAlbums 必须有一条「多P 通道」把 pages>1 的视频产出成 `bili-mp|` 真合集卡片。
 *   2) 搜索 412 风控：searchSongs / searchUsers 必须走 WBI 签名 + 串行限速 + 失败熔断。
 *   3) 集数与排序：normalizeAudiobook 必须读 songCount；前端 bili 归为「原生升序」。
 *
 * 真实实测数据（2026-12-16）：
 *   - 搜「单田芳 评书」前 10 条里 8 条是多P（60P/100P/150P/180P/200P），UP 都没建合集；
 *   - player/pagelist 的 page 字段 1,2,3…（升序）；x/series/archives sort=asc 即最早在前；
 *   - wbi/search/type 与免签版结果一致，都是 code=0 / results=20。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { titleAlbumScore, albumMatchScore } from '../src/server/extraSources/bilibili'

const readSrc = (rel: string): string =>
  fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

test('多P 标题打分：复合关键词「单田芳 评书」在评书标题上要过 0.4 门槛', () => {
  const titles = [
    '【60回全本】短篇公案悬疑评书《古今奇案》，单田芳播讲',
    '单田芳｜长篇评书｜全本【水浒传】｜64小时助眠',
    '【400回全本】长篇评书《白眉大侠》，单田芳播讲（前200回）',
    '单田芳电视评书《曾国藩》全200回',
  ]
  for (const t of titles) {
    // 旧行为（整串 albumMatchScore）只有 0.22~0.60，实测 0.24 会漏掉绝大多数真评书
    assert.ok(titleAlbumScore('单田芳 评书', t) >= 0.4, `score=${titleAlbumScore('单田芳 评书', t)} title=${t}`)
  }
})

test('多P 标题打分：无关标题仍要低于门槛（不能把任意多P 视频都当书）', () => {
  assert.ok(titleAlbumScore('单田芳 评书', '【合集】植物大战僵尸全流程攻略') < 0.4)
  assert.ok(titleAlbumScore('白眉大侠', '单田芳｜长篇评书｜全本【水浒传】') < 0.4)
  // 但单提「白眉大侠」时，命中标题必须给高分
  assert.ok(titleAlbumScore('白眉大侠', '【400回全本】长篇评书《白眉大侠》，单田芳播讲') >= 0.8)
})

test('多P 标题打分：单段关键词与 albumMatchScore 完全一致（不改变原有行为）', () => {
  assert.equal(titleAlbumScore('白眉大侠', '单田芳评书：《白眉大侠》第53集'), albumMatchScore('白眉大侠', '单田芳评书：《白眉大侠》第53集'))
  assert.equal(titleAlbumScore('', '任意标题'), albumMatchScore('', '任意标题'))
})

test('getAlbumSongs 必须认 bili-mp|<bvid> 并复用 getMultipartPlaylistDetail', () => {
  const src = readSrc('../src/server/extraSources/bilibili.ts')
  const block = src.match(/export async function getAlbumSongs[\s\S]*?\n  const keyword = decodeKeywordId/)![0]
  assert.match(block, /parseBiliMpId\(id\)/, '必须先判多P 前缀（在 parseBiliVideoId / decodeKeywordId 之前）')
  assert.match(block, /getMultipartPlaylistDetail\(mpBvid\)/, '必须复用歌单侧的多P 详情（pagelist + wbi/view）')
  // detailBili 读的是 name/picUrl/singer，{info} 的 name/img/author 要映射过去
  assert.match(block, /name: String\(d\.info\?\.name/, 'info.name → name')
  assert.match(block, /singer: String\(d\.info\?\.author/, 'info.author → singer')
  assert.match(block, /picUrl: String\(d\.info\?\.picUrl/, 'info.picUrl/img → picUrl')
  assert.ok(block.indexOf('parseBiliMpId(id)') < block.indexOf('parseBiliVideoId(id)'), '多P 判定要在合集/系列之前')
})

test('searchAlbums 必须有「多P 通道」：wbi/view 判 pages>1 → bili-mp| 真合集卡片', () => {
  const src = readSrc('../src/server/extraSources/bilibili.ts')
  const block = src.match(/export async function searchAlbums[\s\S]*?\n\/\*\* 评论接口用的是 aid/)![0]
  assert.match(block, /collectMultipart/, '必须有多P 探测通道（否则有声书搜到 0 个真合集）')
  assert.match(block, /pages\.length <= 1\) continue/, '只收真多P（pages>1）')
  assert.match(block, /multipartToPlaylistCard\(view, hit\)/, '必须复用多P 卡片映射（id = bili-mp|<bvid>）')
  assert.match(block, /collection: true/, '多P 卡片必须带 meta.collection=true（有声书栏目靠它区分真合集/假专辑）')
  assert.match(block, /titleAlbumScore\(/, '多P 卡片必须按标题匹配分过滤')
  assert.match(block, /MP_PROBE_LIMIT/, '探测条数必须限量（B站风控敏感）')
  assert.match(block, /ugc_season && view\.ugc_season\.id/, '已有 ugc_season 的不能重复当多P')
})

test('搜索必须走 WBI 签名 + 串行限速 + 失败熔断（412/-799/-352）', () => {
  const src = readSrc('../src/server/extraSources/bilibili.ts')
  const block = src.slice(src.indexOf('async function searchTypeRequest'), src.indexOf('export interface BiliVideoSearchOptions'))
  assert.match(src, /const WBI_SEARCH_API = 'https:\/\/api\.bilibili\.com\/x\/web-interface\/wbi\/search\/type'/)
  assert.match(block, /wbiMixinKey\(''\)/, '搜索必须复用 wbiMixinKey 的 mixin key')
  assert.match(block, /wbiSign\(params, mix\)/, '搜索参数必须 WBI 签名（支持刷新 mixin 后补签重试）')
  assert.match(block, /takeSearchSlot\(\)/, '必须串行排队（同出口最小间隔）')
  assert.match(block, /searchBlockedUntil = Date\.now\(\) \+ SEARCH_COOLDOWN_MS/, '连续失败必须熔断')
  assert.match(block, /code === -799 \|\| code === -352 \|\| code === -412/, '-799/-352/-412 都要计入风控失败')
  const slot = src.match(/async function takeSearchSlot[\s\S]*?\n\}/)![0]
  assert.match(slot, /SEARCH_MIN_INTERVAL_MS/, '排队时隙必须用最小间隔常量')
  const decl = src.match(/const SEARCH_MIN_INTERVAL_MS = (\d+)/)![1]
  assert.ok(Number(decl) >= 1500 && Number(decl) <= 2000, `最小间隔必须在 1.5~2s 区间，实际 ${decl}`)
  // searchSongs / searchUsers / fetchAid 三个调用点都要走它（不能有裸 request 打 search 接口）
  const calls = src.match(/searchTypeRequest\(/g) || []
  assert.ok(calls.length >= 4, `searchTypeRequest 定义 + 至少 3 处调用，实际 ${calls.length}`)
  assert.doesNotMatch(src, /request<any>\(`\$\{SEARCH_API\}\?/, '不能再有裸 request 直接打免签 search 接口（除 searchTypeRequest 的降级分支）')
})

test('searchAlbums 的重搜重试必须走 runChannels（否则多P 通道在重试时被绕过）', () => {
  const src = readSrc('../src/server/extraSources/bilibili.ts')
  const block = src.match(/export async function searchAlbums[\s\S]*?\n\/\*\* 评论接口用的是 aid/)![0]
  assert.match(block, /const runChannels = async/, '必须有统一的「UP 合集 → 多P」双通道入口')
  const retry = block.slice(block.indexOf('shouldRetryAlbumResolve'))
  assert.match(retry, /await runChannels\(againHits/, '重搜后也要跑完整通道')
})

test('系列接口改 sort=asc（最早在前），与多P/合集方向一致', () => {
  const src = readSrc('../src/server/extraSources/bilibili.ts')
  assert.match(src, /series_id=\$\{encodeURIComponent\(cid\)\}&only_normal=true&sort=asc&pn=/, 'series 必须 sort=asc')
  assert.doesNotMatch(src, /only_normal=true&sort=desc/, '不能再写死 sort=desc（实测 desc 是最新在前）')
})

test('有声书聚合层：B站搜索按 abts 有声判据过滤 + bili-mp 真章节，不显示假集数', () => {
  const src = readSrc('../src/server/audiobook/index.ts')
  const fn = src.match(/function normalizeAudiobook[\s\S]*?\n\}/)![0]
  assert.match(fn, /raw\.songCount/, '必须读 songCount（B站合集/多P 卡片的集数字段）')
  const block = src.slice(src.indexOf('async function searchBili('), src.indexOf('async function detailBili('))
  assert.match(block, /isBiliAudiobookResult\(m, key, strategy\)/, '必须按有声判据过滤短视频/解说')
  assert.match(block, /bili\.BILI_SEARCH_PAGE_SIZE/, 'searchBili 必须传 20（BILI_SEARCH_PAGE_SIZE），不能传 50 触发静默降级')
  assert.match(block, /real\.map\(biliSearchResultToBook\)/, '只返回过滤后的有声条目并挂 bili-mp|<bvid>')
  assert.doesNotMatch(block, /\|\| 1\)/, '不得用 ||1 伪造 1 集')
})

test('有声书推荐：bili 关键词保持少量且用宽词（不绑死名家触发 412 / 内容单一）', () => {
  const src = readSrc('../src/server/audiobook/index.ts')
  const block = src.match(/const RECOMMEND_KEYWORDS[\s\S]*?\n\}/)![0]
  const m = block.match(/bili:\s*\[([^\]]*)\]/)!
  const words = m[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  assert.ok(words.length >= 1 && words.length <= 3, `bili 推荐关键词必须 1~3 个，实际 ${words.length}`)
  assert.ok(words.every(w => !w.includes('单田芳')), '推荐词不再绑死单田芳')
})

test('前端章节顺序：bili 视为「原生升序」，asc 不再 reverse', () => {
  const js = readSrc('../public/music/js/audiobook_manager.js')
  const fn = js.match(/function orderedIndices\(\)[\s\S]*?\n    \}/)![0]
  const line = fn.match(/const needsReverse = .*/)![0]
  assert.match(line, /src === 'bili'/, 'bili 必须进「原生升序」分支（实测 pagelist / 合集 / sort=asc 都是正序）')
  assert.doesNotMatch(js, /kw\/bili 上游原生「最新在前」倒序/, '不能再断言 bili 上游倒序')
})
