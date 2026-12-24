/**
 * B1-B4 / B9 针对性回归单测（无真实上游请求）：
 *  - B1 wy 详情书名/作者/封面回填（搜索缓存 / searchRadio + inflight 去重）
 *  - B2 kw 详情 artistName / desc 透传
 *  - B3 网关元数据落盘（24h，gw-book 前缀，不覆盖 gw 章节详情缓存）
 *  - B4 网关章节 duration 补源 + declaredSec=0 固定上限判据
 *  - B9 咪咕占位榜单名带 nativeId
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-ab-p1-'))
process.env.DATA_PATH = TMP

const readSrc = (rel: string): string => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

// 用内存 stub 替换 wySdk.djRadio，避免 require 真实 SDK 产生网络请求
const wySearchCalls: { keyword: string; page: number; limit: number }[] = []
let wySearchResult: any = { list: [], total: 0, allPage: 1 }
let wyProgramsResult: any = { list: [], total: 0, allPage: 1 }
const wySdkPath = require.resolve(path.join(ROOT, 'src/modules/utils/musicSdk/wy'))
require.cache[wySdkPath] = {
  id: wySdkPath, filename: wySdkPath, loaded: true, children: [], paths: [],
  exports: { djRadio: {
    searchRadio(keyword: string, page = 1, limit = 20) {
      wySearchCalls.push({ keyword, page, limit })
      return Promise.resolve(wySearchResult)
    },
    getPrograms() { return Promise.resolve(wyProgramsResult) },
  } },
} as any

const gatewayPath = path.join(ROOT, 'src/server/audiobook/gateway.ts')
const catalogPath = path.join(ROOT, 'src/server/audiobook/catalog.ts')
const index = require(path.join(ROOT, 'src/server/audiobook/index.ts'))
const disk = require(path.join(ROOT, 'src/server/audiobook/detailDiskCache.ts'))

// 隔离外部依赖：网关 / 分类树均用 stub，不联网
const gwStub: any = {}
require.cache[require.resolve(gatewayPath)] = {
  id: require.resolve(gatewayPath), filename: require.resolve(gatewayPath), loaded: true, children: [], paths: [],
  exports: gwStub,
} as any
require.cache[require.resolve(catalogPath)] = {
  id: require.resolve(catalogPath), filename: require.resolve(catalogPath), loaded: true, children: [], paths: [],
  exports: { shelfCacheEntries: () => [].values() },
} as any

test('B1: wy 详情空元数据按搜索缓存 / searchRadio 回填，并发只打一次上游', async () => {
  index.__clearWyMetaCacheForTest()
  wySearchCalls.length = 0
  wyProgramsResult = { list: [{ id: 'p1', name: '第1集', interval: 120 }], total: 1, allPage: 1 }
  wySearchResult = {
    list: [{ id: '993', name: '书名A', picUrl: 'https://img/a.jpg', artistName: '主播A', size: 10 }],
    total: 1, allPage: 1,
  }
  // 先搜索，命中内存搜索缓存 → 详情不应再打 searchRadio
  const searched = await index.searchAudiobooks('wy', '书名A', 1)
  assert.equal(searched.list[0].id, '993')
  const byCache = await index.getAudiobookDetail('wy', '993', 1)
  assert.equal(byCache.book.title, '书名A')
  assert.equal(byCache.book.author, '主播A')
  assert.equal(byCache.book.cover, 'https://img/a.jpg')
  assert.equal(wySearchCalls.length, 1, '搜索缓存命中时不应额外打 searchRadio')

  // 清缓存走 searchRadio 回填；并发两次只打一次上游
  index.__clearWyMetaCacheForTest()
  wySearchCalls.length = 0
  const [d1, d2] = await Promise.all([
    index.getAudiobookDetail('wy', '993', 1),
    index.getAudiobookDetail('wy', '993', 1),
  ])
  assert.equal(d1.book.title, '书名A')
  assert.equal(d2.book.author, '主播A')
  assert.equal(wySearchCalls.length, 1, 'inflight 合并：两次并发详情只打一次 searchRadio')
})

test('B2 & B3 & B4: detailKw / 网关落盘 / 章节 duration 补源', () => {
  const idx = readSrc('../src/server/audiobook/index.ts')
  const detailKw = idx.match(/async function detailKw[\s\S]*?\n\}/)![0]
  assert.match(detailKw, /data\.singer \|\| data\.artistName/, '补读 artistName')
  assert.match(detailKw, /description: data\.desc/, '透传 desc')

  assert.match(idx, /GW_BOOK_DISK_PREFIX = 'gw-book'/, '元数据落盘与章节详情缓存分开 key')
  assert.match(idx, /saveGwBookMeta\(b, plugin\)/, '搜索命中即落盘')
  assert.match(idx, /gwCachedBook\(bookId, fullId\)/, '详情先从内存/磁盘反查元数据')
  assert.match(idx, /writeDetailDiskCache\(GW_BOOK_DISK_PREFIX, book\.id, book\)/, '复用 detailDiskCache.ts 24h 落盘')

  const chapters = idx.match(/const chapters: AudiobookChapter\[\] = \(data\.chapters \|\| \[\]\)\.map[\s\S]*?\n  \}\)/)![0]
  assert.match(chapters, /c\.duration \|\| c\.durationSec \|\| c\.interval \|\| c\.audioDuration \|\| c\.times/, '多来源补 duration')
  assert.match(chapters, /_abDeclaredDuration: durationSec/, '声明时长透传给取链/试听后验')
  assert.match(chapters, /PREVIEW_NO_DECLARED_MAX_SEC/, '试听标记与固定上限保持一致')
})

test('B9: 咪咕占位榜单名带 nativeId', async () => {
  const cat = readSrc('../src/server/audiobook/catalog.ts')
  assert.match(cat, /\(榜单 \$\{ds\.id\}\)/, '占位名改为 nativeId 后缀')
  assert.doesNotMatch(cat, /\(榜单 \$\{channels\.length \+ 1\}\)/, '不再用顺序号占位')
})

test('B4: 无声明时长时用固定 180s 上限判据', async () => {
  const probe = require(path.join(ROOT, 'src/server/audiobookPreviewProbe'))
  assert.equal(probe.PREVIEW_NO_DECLARED_MAX_SEC, 180)
  // probeDurationCached 的 URL 缓存在闭包内，Windows 下 spawn 非 .exe 会 EFTYPE，
  // 故直接断言判据本体与调用链（运行期由 ffprobe 提供 sec）
  const srv = readSrc('../src/server/server.ts')
  assert.match(srv, /audiobookPreviewProbe\.judgePreview\(audioUrl, declaredSec, urlPaySignal\)/, 'declaredSec=0 走 judgePreview')
  const probeSrc = readSrc('../src/server/audiobookPreviewProbe.ts')
  assert.match(probeSrc, /declared === 0 && sec <= PREVIEW_NO_DECLARED_MAX_SEC/, 'declaredSec=0 使用固定上限判据')
  assert.match(probeSrc, /export const PREVIEW_NO_DECLARED_MAX_SEC = 180/, '固定上限 180s，不臆测整集时长')
})
