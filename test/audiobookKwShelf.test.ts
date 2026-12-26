/**
 * 酷我分类书单修复契约测试（2026-12-26）：
 * 1. startype='专辑'（音乐）一律剔除，但非音乐的有声小说/历史人文/儿童/听书等保留；
 * 2. 同名不同 ID 分类（kw:2 儿童/国学经典 vs kw:1304 历史人文/国学经典）按所属大类优先排序，结果不再雷同；
 * 3. dataListByTab 原生精选兜底只提取 route.type==='album' 的专辑，不把排行榜/轮播卡片当书；
 * 4. 空书单仍不调 recordFailure（不触发 45s 负缓存）。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { rankKwShelfItems, pickKwNativeAlbums, kwPodcastItemScore } from '../src/server/audiobook/catalog'

test('酷我分类过滤：音乐专辑（startype=专辑/空）剔除，有声小说/历史人文保留', () => {
  const items = [
    { id: 'm1', title: '都市传说-流行曲', startype: '专辑' },
    { id: 'b1', title: '午夜诡谈', startype: '有声小说' },
    { id: 'm2', title: '纯音乐氛围', startype: '' },
    { id: 'b2', title: '民间异闻录', startype: '历史人文' },
  ]
  const out = rankKwShelfItems(items, '都市传说', '有声小说')
  assert.deepStrictEqual(out.map((x) => x.id), ['b1', 'b2'], '音乐专辑与空标签必须剔除，有声小说优先')
  assert.ok(out.every((x) => x.source === 'kw' && x.id))
})

test('酷我同名不同分类：国学经典在儿童组与历史人文组下排序不同', () => {
  const items = [
    { id: 'h1', title: '资治通鉴精讲', startype: '历史人文' },
    { id: 'c1', title: '儿童弟子规故事', startype: '儿童' },
    { id: 'h2', title: '百家讲坛国学', startype: '历史人文' },
  ]
  const child = rankKwShelfItems(items, '国学经典', '儿童').map((x) => x.id)
  const history = rankKwShelfItems(items, '国学经典', '历史人文').map((x) => x.id)
  assert.strictEqual(child[0], 'c1', '儿童组下的国学经典应优先儿童 startype')
  assert.strictEqual(history[0], 'h1', '历史人文组下的国学经典应优先历史人文 startype')
  assert.notDeepStrictEqual(child, history)
})

test('酷我原生精选兜底：只取 route.type=album 的专辑，忽略排行榜/轮播/分类卡片', () => {
  const arr = [
    { name: '排行榜', route: { type: 'customRank', params: {} } },
    { name: '国学历史', route: { type: 'classify', params: {} } },
    { name: '凰权', url: '7890784', songNum: 19, imgUrl: 'http://img', route: { type: 'album', params: { albumId: '7890784' } } },
  ]
  const out = pickKwNativeAlbums(arr)
  assert.strictEqual(out.length, 1)
  assert.strictEqual(out[0].id, '7890784')
  assert.strictEqual(out[0].title, '凰权')
  assert.strictEqual(out[0].chaptersCount, 19)
})

test('酷我播客分类打分：startype=播客 优先，标题带播客/电台/FM 次之，纯音乐淘汰', () => {
  assert.ok(kwPodcastItemScore({ startype: '播客', title: '随便' }) > kwPodcastItemScore({ startype: '脱口秀', title: '随便' }))
  assert.ok(kwPodcastItemScore({ startype: '脱口秀', title: '来听电台' }) >= 40)
  assert.strictEqual(kwPodcastItemScore({ startype: '专辑', title: '播客音乐' }), -1)
  assert.strictEqual(kwPodcastItemScore({ startype: '', title: '纯音乐' }), -1)
})

test('空书单熔断契约：空结果分支不调用 recordFailure（仅异常 catch 才记录）', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../src/server/audiobook/catalog.ts', import.meta.url)), 'utf8')
  const start = src.indexOf("export async function getAudiobookShelf(")
  const block = src.slice(start, src.indexOf('  } catch (e) {', start))
  assert.ok(block.includes('不记负缓存'), '空结果分支应走不记负缓存逻辑')
  assert.ok(!block.includes("recordFailure('shelf'"), '空结果分支内不允许调用 recordFailure')
})

test('酷我播客分类：候选树末尾补播客节点（branch=podcast），不占 7 大类和题材分组', () => {
  assert.ok(catalogSrc.includes("id: 'kw:podcast', name: '播客', nativeId: 'podcast', branch: 'podcast', group: '播客', contentKind: 'podcast'"), '酷我树需生成播客分支节点')
  assert.ok(catalogSrc.includes("if (raw === 'podcast') return [await kwPodcastShelf()]"), '播客节点应走独立书单')
  assert.ok(catalogSrc.includes("nodes: kw.filter(isNodeAllowed).map((n) => ({ ...n, branch: n.branch || 'book' }))"), '酷我听书节点必须带 branch=book，否则前端双树过滤为空')
  assert.ok(mgrSrc.includes("kwBranch: 'book'") && mgrSrc.includes('setKwBranch'), '前端需支持酷我听书/播客双树切换')
})

const catalogSrc = fs.readFileSync(fileURLToPath(new URL('../src/server/audiobook/catalog.ts', import.meta.url)), 'utf8')
const mgrSrc = fs.readFileSync(fileURLToPath(new URL('../public/music/js/audiobook_manager.js', import.meta.url)), 'utf8')

test('网易云 firstQueryType 枚举：传字符串 tag/secCategory/category，旧数字 1/2 映射后不再直传上游', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../src/server/audiobook/catalog.ts', import.meta.url)), 'utf8')
  assert.ok(src.includes("const queryType = t.resourceType === 'secCategory' ? 'secCategory' : 'tag'"), '听书树必须生成字符串枚举')
  assert.ok(src.includes("if (firstQueryType === '1') firstQueryType = 'tag'"), '兼容旧节点 id |1 后缀并转为 tag')
  const urlLine = src.split('\n').find((l) => l.includes('/api/dj/radio/category/indep/radio/list?') && l.includes('encodeURIComponent(firstQueryType)')) || ''
  assert.ok(urlLine && !urlLine.includes('firstQueryType=1&'), 'URL 不得再把 1 直接作为 firstQueryType')
})
