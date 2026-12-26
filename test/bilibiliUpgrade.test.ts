/**
 * B站 A/B/C/D 组优化单测：标题清洗、BV/AV 直搜、AV↔BV 转换、Gaia v_voucher 风控识别。
 * 全部纯函数，不触发真实网络请求。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

const bili = require(path.resolve(__dirname, '../src/server/extraSources/bilibili'))

test('标题温和清洗：剥 MV/字幕/作者噪音括号，保留歌名本体与 Hi-Res', () => {
  assert.equal(bili.cleanBiliTitle('【MV】起风了'), '起风了')
  assert.equal(bili.cleanBiliTitle('【字幕/中字】夜空中最亮的星'), '夜空中最亮的星')
  assert.equal(bili.cleanBiliTitle('【Hi-Res/字幕】海阔天空'), '【Hi-Res】海阔天空')
  assert.equal(bili.cleanBiliTitle('【MV/无损】夜曲'), '【无损】夜曲')
  assert.equal(bili.cleanBiliTitle('Video Games - Lana Del Rey'), 'Video Games - Lana Del Rey')
  assert.equal(bili.cleanBiliTitle('【MV】'), '【MV】', '剥空时兜底返回原标题')
})

test('BV/AV 直搜解析与互转', () => {
  assert.deepEqual(bili.parseBiliDirectInput('BV17x411w7KC'), { kind: 'bvid', value: 'BV17x411w7KC' })
  assert.deepEqual(bili.parseBiliDirectInput('https://www.bilibili.com/video/BV17x411w7KC?p=2'), { kind: 'bvid', value: 'BV17x411w7KC' })
  assert.deepEqual(bili.parseBiliDirectInput('av170001'), { kind: 'av', value: '170001' })
  assert.equal(bili.avToBvid('170001'), 'BV1ZK0Z0L0uJ')
  assert.equal(bili.parseBiliDirectInput('周杰伦 晴天'), null)
  assert.equal(bili.isBilibiliId('BV17x411w7KC'), true)
  assert.equal(bili.isBilibiliId('BV1abc'), false)
})

test('Gaia v_voucher 伪成功识别', () => {
  assert.equal(bili.isVoucherOnly({ code: 0, data: { v_voucher: 'abc123' } }), true)
  assert.equal(bili.isVoucherOnly({ code: 0, data: { result: [], v_voucher: 'x' } }), false)
  assert.equal(bili.isVoucherOnly({ code: 0, data: { list: [1], v_voucher: 'x' } }), false)
  assert.equal(bili.isVoucherOnly({ code: -352, message: '风控' }), false)
})

test('B站歌单标签结构：含官方、风格流派、场景情绪三组，共 3 + 12 个标签', async () => {
  const tags = await bili.getSongListTags()
  assert.ok(Array.isArray(tags.tags) && tags.tags.length === 3)
  const ids = tags.tags.flatMap((g: any) => g.list.map((t: any) => t.id))
  assert.ok(ids.includes('rank') && ids.includes('genre-gufeng') && ids.includes('scene-sleep'))
  assert.equal(ids.length, 15)
})
