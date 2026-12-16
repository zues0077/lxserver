/**
 * 网关章节详情「磁盘缓存」行为单测 + 详情缓存两层（内存→磁盘）契约。
 *
 * 背景：内存缓存 30 分钟过期、进程重启就丢；重启后再点同一本书要重等 9~50 秒。
 * 磁盘缓存让 24 小时内点过的书重启后也秒开。
 *
 * 实测（2026-12-16, 246 17950）：gateway:lizhi 4000 集首次 52.7s、命中后 0.016s。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as disk from '../src/server/audiobook/detailDiskCache.ts'

const readSrc = (rel: string): string =>
  fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-ab-detail-cache-'))
process.env.DATA_PATH = TMP

test('读写往返：写进去的数据能读回来', () => {
  disk.writeDetailDiskCache('gateway:lrts', 'lrts:24186919', { chapters: [{ id: 'a' }, { id: 'b' }], total: 2 })
  const got = disk.readDetailDiskCache<any>('gateway:lrts', 'lrts:24186919')
  assert.deepEqual(got, { chapters: [{ id: 'a' }, { id: 'b' }], total: 2 })
})

test('过期不命中：超过 TTL 的缓存当没有', () => {
  disk.writeDetailDiskCache('gateway:fanqie', 'fanqie:1', { chapters: [] })
  assert.deepEqual(disk.readDetailDiskCache('gateway:fanqie', 'fanqie:1', 60_000), { chapters: [] })
  assert.equal(disk.readDetailDiskCache('gateway:fanqie', 'fanqie:1', 0), null, 'ttl=0 时任何已写缓存都算过期')
})

test('不同书互不串味；缺文件/坏文件当成没有而不是抛错', () => {
  disk.writeDetailDiskCache('gateway:lrts', 'lrts:A', { title: 'A' })
  disk.writeDetailDiskCache('gateway:lrts', 'lrts:B', { title: 'B' })
  assert.deepEqual(disk.readDetailDiskCache('gateway:lrts', 'lrts:A'), { title: 'A' })
  assert.deepEqual(disk.readDetailDiskCache('gateway:lrts', 'lrts:B'), { title: 'B' })
  assert.equal(disk.readDetailDiskCache('gateway:lrts', 'missing'), null)
  const bad = disk.detailCacheFile('gateway:lrts', 'broken')
  fs.writeFileSync(bad, '{not json')
  assert.equal(disk.readDetailDiskCache('gateway:lrts', 'broken'), null, '坏 JSON 必须当成没有')
  fs.writeFileSync(bad, JSON.stringify({ at: Date.now() }))
  assert.equal(disk.readDetailDiskCache('gateway:lrts', 'broken'), null, '缺 data 字段也算没缓存')
})

test('路径穿越：bookId 里的 ../ 不能逃出缓存目录', () => {
  const file = disk.detailCacheFile('gateway:lrts', '../../../etc/passwd')
  assert.ok(file.startsWith(path.join(TMP, 'audiobook-detail-cache') + path.sep), `文件必须在缓存目录内: ${file}`)
  assert.ok(!file.includes('..'), '文件名里不能残留 ..')
})

test('淘汰：超过 48 小时的文件会被清掉；未过期的不动', () => {
  const dir = path.join(TMP, 'audiobook-detail-cache')
  const oldFile = disk.detailCacheFile('gateway:lrts', 'lrts:old')
  fs.writeFileSync(oldFile, JSON.stringify({ at: Date.now(), data: {} }))
  const old = new Date(Date.now() - 72 * 3600 * 1000)
  fs.utimesSync(oldFile, old, old)
  disk.writeDetailDiskCache('gateway:lrts', 'lrts:fresh', { title: 'fresh' })
  assert.equal(fs.existsSync(oldFile), false, '超 48 小时的缓存文件必须被清掉')
  assert.deepEqual(disk.readDetailDiskCache('gateway:lrts', 'lrts:fresh'), { title: 'fresh' })
})

test('总量上限：超过 300 个文件时按时间删最旧的', () => {
  const dir = path.join(TMP, 'audiobook-detail-cache')
  const bulk = (i: number): string => path.join(dir, `gateway_lrts__lrts_bulk${i}.json`)
  const newest = disk.detailCacheFile('gateway:lrts', 'lrts:newest')
  const base = Date.now() - 1000 * 60 * 60
  for (let i = 0; i < 320; i++) {
    fs.writeFileSync(bulk(i), JSON.stringify({ at: base, data: { i } }))
    const t = new Date(base - (320 - i) * 1000)
    fs.utimesSync(bulk(i), t, t)
  }
  disk.writeDetailDiskCache('gateway:lrts', 'lrts:newest', { i: 'newest' })
  const left = fs.readdirSync(dir).filter((n) => n.endsWith('.json'))
  assert.ok(left.length <= 300 + 1, `淘汰后文件数不应超过上限: ${left.length}`)
  assert.equal(fs.existsSync(bulk(0)), false, '最旧的文件必须被删')
  assert.ok(fs.existsSync(newest), '刚写入的必须保留')
})

test('源码契约：详情走「内存→磁盘→上游」；只缓成功结果', () => {
  const src = readSrc('../src/server/audiobook/index.ts')
  const fn = src.match(/async function detailGatewayCached[\s\S]*?\n\}/)![0]
  const memHit = fn.indexOf('Date.now() - hit.at < GATEWAY_DETAIL_TTL')
  const diskHit = fn.indexOf('readDetailDiskCache')
  const inflight = fn.indexOf('gatewayDetailInflight.get(key)')
  const upstream = fn.indexOf('detailGateway(source, bookId, page)')
  assert.ok(memHit > 0 && memHit < diskHit, '先查内存')
  assert.ok(diskHit < inflight && inflight < upstream, '内存未命中 → 查磁盘 → 去重 → 才打上游')
  assert.match(fn, /gatewayDetailCache\.set\(key, \{ at: Date\.now\(\), data: disk \}\)/, '磁盘命中后回填内存（下次秒开）')
  assert.match(fn, /writeDetailDiskCache\('gw', bookId, data\)/, '上游成功后落盘')

  // 缓存键统一按 bookId（bookId 本身带插件前缀），gateway / gateway:<plugin> 两入口共享
  assert.match(fn, /const key = bookId/, '缓存键必须是 bookId（不区分 source）')
  assert.match(fn, /readDetailDiskCache<AudiobookDetail>\('gw', bookId\)/, '磁盘查也用统一前缀')
  assert.ok(fn.indexOf('writeDetailDiskCache') > upstream, '落盘必须在 .then 成功回调里（失败不写入）')
  assert.match(src, /export function __clearGatewayDetailCacheForTest/, '必须导出测试用清空接口')
})

test('源码契约：磁盘缓存模块的三个防线都在（只缓成功/坏文件当没有/临时文件原子写）', () => {
  const src = readSrc('../src/server/audiobook/detailDiskCache.ts')
  assert.match(src, /export const DETAIL_DISK_TTL = 24 \* 60 \* 60 \* 1000/, '磁盘 TTL 24 小时')
  assert.match(src, /DETAIL_DISK_MAX_FILES = 300/, '文件数上限 300')
  assert.match(src, /replace\(\/\[\^A-Za-z0-9_-\]\/g, '_'\)/, '文件名必须白名单过滤防穿越（不含 . 与路径分隔符）')
  assert.match(src, /const tmp = file \+ '\.tmp'/, '必须临时文件 + rename 原子写（防半截文件）')
  assert.match(src, /fs\.renameSync\(tmp, file\)/)
  assert.match(src, /catch \{ return null \}/, '读失败一律当没有')
  assert.match(src, /catch \{ \/\* 磁盘写失败不影响返回数据 \*\/ return \}/, '写失败不影响返回')
  assert.match(src, /process\.env\.DATA_PATH \|\| \(global\.lx\?\.dataPath\)/, '目录遵循 DATA_PATH / global.lx.dataPath 约定')
})

test('源码契约：来源标签不再带 zues-ting 代号', () => {
  const idx = readSrc('../src/server/audiobook/index.ts')
  const srv = readSrc('../src/server/server.ts')
  const js = readSrc('../public/music/js/audiobook_manager.js')
  assert.doesNotMatch(idx, /`zues-ting\$\{/, 'index.ts 的 sourceLabel 不能再拼 zues-ting·')
  assert.doesNotMatch(srv, /`zues-ting\$\{/, 'server.ts 的 sourceName 不能再拼 zues-ting·')
  assert.doesNotMatch(js, /zues-ting\$\{/, '前端下拉不能再拼 zues-ting·')
  assert.match(js, /GATEWAY_LABEL = \{[^}]*lizhi: '荔枝FM'/, '前端要有全部插件的中文名映射')
})
