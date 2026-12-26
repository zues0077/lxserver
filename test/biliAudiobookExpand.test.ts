import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(__dirname, '..')
const readSrc = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8')

const biliSrc = readSrc('src/server/extraSources/bilibili.ts')
const idxSrc = readSrc('src/server/audiobook/index.ts')
const serverSrc = readSrc('src/server/server.ts')
const mgrJs = readSrc('public/music/js/audiobook_manager.js')
const appJs = readSrc('public/music/app.js')

describe('B站三处坑修复契约', () => {
  it('坑1：视频搜索 page_size 恒为 20（传 50 会被 B站静默降级）', () => {
    const fn = biliSrc.slice(biliSrc.indexOf('export async function searchSongs('), biliSrc.indexOf('const MULTIPART_COUNT_TTL'))
    assert.match(fn, /page_size:\s*BILI_SEARCH_PAGE_SIZE/)
    assert.ok(biliSrc.includes('export const BILI_SEARCH_PAGE_SIZE = 20'))
    assert.doesNotMatch(fn, /page_size:\s*pageSize/)
    // searchBili 调用点也不能再写死 50
    const sb = idxSrc.slice(idxSrc.indexOf('async function searchBili('), idxSrc.indexOf('async function detailBili('))
    assert.ok(!sb.includes('searchSongs(key, 1, 50)'))
  })

  it('坑1续：支持 duration / tids 筛选参数并进入 WBI 签名请求参数', () => {
    const fn = biliSrc.slice(biliSrc.indexOf('export async function searchSongs('), biliSrc.indexOf('const MULTIPART_COUNT_TTL'))
    assert.match(fn, /params\.duration = duration/)
    assert.match(fn, /params\.tids = tids/)
    assert.match(fn, /searchTypeRequest\(params\)/)
  })

  it('坑2：有声书搜索不再用不存在的 meta.videos 伪造集数，chaptersCount 未知写 0 且带时长文案', async () => {
    const { formatBiliTotalDuration } = await import('../src/server/audiobook/index.ts')
    assert.equal(formatBiliTotalDuration(280800), '78小时')
    const conv = idxSrc.slice(idxSrc.indexOf('function biliSearchResultToBook'), idxSrc.indexOf('const biliSearchCache'))
    assert.doesNotMatch(conv, /\|\|\s*1\)\s*\|\|\s*1/, '不能再回退 1 集')
    assert.match(conv, /durationText:\s*formatBiliTotalDuration\(sec\)/)
    assert.match(mgrJs, /function bookBadgeText\(book\)/)
    assert.match(mgrJs, /book\.chaptersCount \|\| 0/)
  })

  it('坑2续：音乐侧多P角标改走真实 pagelist 页数批量探测接口，不再依赖恒 0 的 meta.videos', () => {
    assert.match(biliSrc, /export async function fetchMultipartCounts/)
    assert.match(biliSrc, /\$\{PAGELIST_API\}\?bvid=/)
    assert.ok(serverSrc.includes("pathname === '/api/music/bili/multipart-counts'"))
    assert.ok(appJs.includes('window.hydrateBiliMultiPBadges'))
    assert.ok(appJs.includes('data-bili-multip-slot'))
    // 旧的依赖 item.meta.videos > 1 直接渲染角标的表达式必须移除
    assert.ok(!appJs.includes('item.meta && (item.meta.hasMultiP || Number(item.meta.videos) > 1)'))
  })

  it('坑3：分类与推荐搜索词不绑死单田芳/德云社（宽词 + 名家子分类）', () => {
    assert.ok(idxSrc.includes("评书: { kw: '评书', bili: '评书 全集'"))
    assert.ok(idxSrc.includes("相声: { kw: '相声', bili: '相声 全集'"))
    assert.ok(!idxSrc.includes("{ id: 'bili:评书 单田芳'"))
    assert.ok(!idxSrc.includes("{ id: 'bili:相声 德云社'"))
    // 名家仍可作子分类存在，但走独立 key
    assert.match(idxSrc, /name: '袁阔成', group: '相声曲艺', keyword: '评书 袁阔成'/)
    assert.match(idxSrc, /name: '田连元', group: '相声曲艺', keyword: '评书 田连元'/)
  })

  it('方案 A：B站前端与酷我/QQ 共用分组矩阵，分类 id 用 bili:cat: 且后端可解析', () => {
    assert.ok(!mgrJs.includes('const items = groupObjs.length ? groupObjs[0].items : []'))
    assert.ok(mgrJs.includes('（B站按关键词与时长/分区筛选）'))
    assert.match(mgrJs, /const BILI_CATEGORY_TABS = \['', '广播剧', '评书', '相声', '悬疑', '玄幻仙侠', '科幻', '名著悦读', '儿童故事', '民间故事', '鬼故事'\]/)
    // 前后端 tab 对齐 BILI_CATEGORIES + ''
    assert.match(idxSrc, /export const BILI_CATEGORIES = \['广播剧', '评书', '相声', '悬疑', '玄幻仙侠', '科幻', '名著悦读', '儿童故事', '民间故事', '鬼故事'\] as const/)
  })
})
