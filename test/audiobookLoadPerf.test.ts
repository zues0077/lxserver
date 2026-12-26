/**
 * 有声书「打开慢」相关改动的契约单测（源码契约 + 纯逻辑，不发网络请求）。
 *
 * 实测背景（2026-12-16，246 主机 17950 测试容器）：
 *   - gateway:lrts 详情（320 回）每次 9~15s、gateway:lizhi（4000 集）最长 45s，且**无缓存**，
 *     同一本书点开第二次仍然重翻整个目录；
 *   - 推荐（recommend?sources=all）冷启动 1.2~5.7s（偶发 14s），前端缓存只有 5 分钟且存在 sessionStorage；
 *   - tingreader/series 单次响应 900KB 未压缩（774 本书全量元数据），响应头里没有 content-encoding。
 *
 * 覆盖：网关详情缓存的 TTL/去重/只缓成功、推荐与合集 TTL 放宽、前端缓存放 localStorage +
 * 30 分钟、JSON gzip 压缩、启动预热。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const readSrc = (rel: string): string =>
  fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

test('网关详情必须有缓存：TTL 30 分钟 + 并发去重 + 只缓成功', () => {
  const src = readSrc('../src/server/audiobook/index.ts')
  assert.match(src, /const GATEWAY_DETAIL_TTL = 30 \* 60 \* 1000/, '详情缓存 TTL 必须是 30 分钟')
  const fn = src.match(/async function detailGatewayCached[\s\S]*?\n\}/)![0]
  assert.match(fn, /Date\.now\(\) - hit\.at < GATEWAY_DETAIL_TTL/, '命中且未过期必须直接返回缓存')
  assert.match(fn, /gatewayDetailInflight\.get\(key\)/, '同一本书并发请求必须共用同一个 Promise（连点不重复翻页）')
  assert.match(fn, /\.then\(/, '必须走 then 链而不是把失败也塞进缓存')
  // 缓存写入必须发生在成功回调里（.then 内部），失败/空章节不应进 cache
  const thenPos = fn.indexOf('.then(')
  const successSet = fn.indexOf('gatewayDetailCache.set(key, { at: Date.now(), data })')
  assert.ok(thenPos >= 0 && successSet > thenPos, '缓存写入必须在 .then(成功) 内，失败不得缓存')
  assert.match(fn, /const cacheable = Array\.isArray\(data\.chapters\) && data\.chapters\.length > 0/, '空章节不进缓存（避免一次瞬断锁死 30 分钟/24 小时）')
  assert.ok(fn.indexOf('if (cacheable)') < successSet, '写入必须包在 cacheable 判定内')
  assert.match(fn, /gatewayDetailCache\.size > GATEWAY_DETAIL_CACHE_MAX/, '必须有容量上限（每本目录几百 KB）')
  // 两个入口都要走缓存版（分支内可能附带统计打点行，用跨行正则兼容，不放宽「必须调用缓存版」的约束）
  const detail = src.match(/export async function getAudiobookDetail[\s\S]*?\n\}/)![0]
  assert.match(detail, /if \(isGatewaySource\(source\)\) \{[\s\S]{0,120}?return detailGatewayCached\(source, bookId, page\)/, 'isGatewaySource 分支必须走缓存版')
  assert.match(detail, /case 'gateway':\s*(?:data = await )?detailGatewayCached\(source, bookId, page\)/, 'gateway case 必须走缓存版')
  assert.doesNotMatch(detail, /return detailGateway\(source, bookId, page\)/, 'getAudiobookDetail 里不应再有未缓存入口')
  assert.doesNotMatch(detail, /case 'gateway':\s*(?:data = await )?detailGateway\(source, bookId, page\)/, 'gateway case 不应再走未缓存的 detailGateway')
})

test('推荐/合集服务端缓存 TTL 放宽到 30 分钟（原来是 5 分钟）', () => {
  const src = readSrc('../src/server/audiobook/index.ts')
  assert.match(src, /const RECOMMEND_TTL = 30 \* 60 \* 1000/, '推荐 TTL 必须 30 分钟')
  assert.match(src, /const SERIES_TTL = 30 \* 60 \* 1000/, '合集 TTL 必须 30 分钟')
})

test('前端推荐缓存放 localStorage（不是 sessionStorage）+ 30 分钟 TTL', () => {
  const js = readSrc('../public/music/js/audiobook_manager.js')
  assert.match(js, /const REC_CACHE_TTL = 30 \* 60 \* 1000/, '前端缓存 TTL 必须 30 分钟')
  const readFn = js.match(/function readRecCache\([^)]*\)[\s\S]*?\n    \}/)![0]
  const writeFn = js.match(/function writeRecCache\([^)]*\)[\s\S]*?\n    \}/)![0]
  assert.match(readFn, /localStorage\.getItem\(/, '读缓存必须走 localStorage（关标签页不丢）')
  assert.match(writeFn, /localStorage\.setItem\(/, '写缓存必须走 localStorage')
  // 缓存 key 由 recCacheKey 生成（分类视图带 category 后缀，避免与「全部」串味）；仍禁止 lx_url_ 前缀
  assert.match(js, /const recCacheKey = \(category[^)]*\)/, '分类缓存 key 生成函数必须在')
  assert.match(js, /localStorage\.getItem\(recCacheKey\(/, '读缓存必须走 recCacheKey（带分类隔离）')
  assert.match(js, /localStorage\.setItem\(recCacheKey\(/, '写缓存必须走 recCacheKey（带分类隔离）')
  assert.doesNotMatch(js, /REC_CACHE_KEY = 'lx_url_/, '缓存 key 不能撞 lx_url_ 前缀')
})

test('大 JSON 响应必须能 gzip（>1KB 且客户端声明 gzip 才压）', () => {
  const src = readSrc('../src/server/server.ts')
  assert.match(src, /import zlib from 'node:zlib'/, '必须引入 zlib')
  const fn = src.match(/const sendJson = [\s\S]*?\n\}/)![0]
  assert.match(fn, /zlib\.gzipSync\(body/, '必须用 gzipSync 压缩')
  assert.match(fn, /body\.length > 1024/, '小响应不压（避免白付压缩开销）')
  assert.match(fn, /\\bgzip\\b\/i\.test\(acceptEncoding\)/, '只在客户端接受 gzip 时才压')
  assert.match(fn, /'Content-Encoding': 'gzip'/, '必须带 Content-Encoding: gzip')
  assert.match(fn, /Vary: 'Accept-Encoding'/, '必须带 Vary（缓存正确性）')
  // 三个最大响应 + detail 都要走 sendJson
  for (const route of [
    "pathname === '/api/music/audiobook/tingreader/series'",
    "pathname === '/api/music/audiobook/recommend'",
    "pathname === '/api/music/audiobook/detail'",
  ]) {
    const block = src.slice(src.indexOf(route), src.indexOf(route) + 3000)
    assert.match(block, /sendJson\(req, res, 200/, `${route} 必须用 sendJson 发响应`)
  }
})

test('启动后预热有声书推荐缓存（只预热不阻塞、失败不影响服务）', () => {
  const src = readSrc('../src/server/server.ts')
  const fn = src.match(/const scheduleAudiobookWarmOnStartup = [\s\S]*?\n\}/)![0]
  assert.match(fn, /setTimeout\(/, '必须延迟执行（别在启动关键路径上打上游）')
  assert.match(fn, /await getRecommendAll\(\)/, '预热内容必须是 getRecommendAll')
  assert.match(fn, /catch/, '预热失败不能影响服务')
  assert.match(fn, /timer\.unref\?\.\(\)/, '不能因为这个定时器拖住进程退出')
  assert.match(src, /scheduleAudiobookWarmOnStartup\(\)\n/, '必须在 listening 回调里被调用')
})
