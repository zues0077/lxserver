/**
 * 咪咕有声书（长音频）接入单测（2026-12-23）。
 * 匿名三步链路：search_long → album_song → download-url/by-songid
 * 不做真实上游请求，只锁结构契约，防止取链字段/路由被改坏。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { AUDIOBOOK_SOURCES, isAudiobookSource } from '../src/server/audiobook/index.ts'

const readSrc = (rel: string): string =>
  fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
const miguSrc = readSrc('../src/server/audiobook/migu.ts')
const indexSrc = readSrc('../src/server/audiobook/index.ts')
const serverSrc = readSrc('../src/server/server.ts')

test('mg 已注册为有声书基础源', () => {
  assert.ok(AUDIOBOOK_SOURCES.includes('mg'))
  assert.equal(isAudiobookSource('mg'), true)
  assert.ok(indexSrc.includes("case 'mg': return migu.searchMigu"), '搜索未接 migu')
  assert.ok(indexSrc.includes("case 'mg': return migu.detailMigu"), '详情未接 migu')
})

test('咪咕匿名三步链路与关键字段完整', () => {
  assert.ok(miguSrc.includes('/bmw/search/long-audio/v1.0?pageNo='), '缺搜索接口')
  assert.ok(miguSrc.includes('&text=${encodeURIComponent(keyword)}'), '搜索参数必须是 text/pageNo')
  assert.ok(miguSrc.includes('/MIGUM3.0/resource/album/song/v2.0?albumId='), '缺章节接口')
  assert.ok(miguSrc.includes('/MIGUM2.0/strategy/download-url/by-songid/v1.0?formatType=PQ&songId='), '缺取链接口')
  assert.ok(miguSrc.includes('channel: \'0146931\''), '缺 channel 头')
  assert.ok(miguSrc.includes('_mgAudiobookSongId'), '章节未带取链私有标记')
})

test('取链分支只接受服务端生成的 _mgAudiobook 标记', () => {
  assert.ok(serverSrc.includes("source === 'mg' && songInfo._mgAudiobook && songInfo._mgAudiobookSongId"), '缺 mg 有声书取链分支')
  assert.ok(serverSrc.includes('miguAudiobookUrl('), '未调用 miguAudiobookUrl')
  const fn = serverSrc.slice(serverSrc.indexOf("source === 'mg' && songInfo._mgAudiobook"), serverSrc.indexOf("source === 'mg' && songInfo._mgAudiobook") + 600)
  assert.ok(fn.includes('result = { error:'), '取链失败未返回错误而非静默降级')
})
