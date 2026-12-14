/**
 * 网易云搜索端点修复回归测试（纯文本断言，不 import 会触发全局初始化的 SDK 模块）。
 *
 * 背景：2026-12-14 原 /api/search/song/list/page 端点失效——对任何关键词都返回
 * code=400「搜索结果空，请稍后重试」，重试 3 次抛 try max num。改用标准端点
 * /api/cloudsearch/pc（type=1 单曲），并兼容新旧两种返回结构与歌曲结构。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('../src/modules/utils/musicSdk/wy/musicSearch.js', import.meta.url))
const src = fs.readFileSync(SRC, 'utf-8')

test('wy 搜索改用 /api/cloudsearch/pc 标准端点（坏端点 song/list/page 已移除）', () => {
  assert.match(src, /eapiRequest\('\/api\/cloudsearch\/pc'/, '必须走 cloudsearch/pc')
  assert.match(src, /type:\s*1/, 'cloudsearch/pc 必须带 type=1（单曲）')
  assert.ok(!/eapiRequest\('\/api\/search\/song\/list\/page'/.test(src), '坏端点不得再被实际调用')
})

test('wy handleResult 兼容新旧结构（baseInfo.simpleSongData 与直接歌曲）', () => {
  assert.match(src, /baseInfo\?\.simpleSongData\s*\|\|\s*raw/, '必须兼容 cloudsearch/pc 的直接结构与旧包装结构')
})

test('wy search 取数兼容 result.songs 与 data.resources，总数兼容 songCount', () => {
  assert.match(src, /result\.result\s*&&\s*result\.result\.songs/, '必须从 cloudsearch/pc 的 result.songs 取数')
  assert.match(src, /result\.result\.songCount/, '总数必须兼容 songCount')
  assert.match(src, /result\.data\s*&&\s*result\.data\.resources/, '仍兼容旧端点 data.resources')
})
