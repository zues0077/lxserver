import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { isBiliAudiobookResult, BILI_CATEGORY_NODES, BILI_CATEGORY_SPECS, formatBiliTotalDuration, biliCatalog } from '../src/server/audiobook/index.ts'

const base = { id: 'BV1UBUrzMEVu', name: '有声书《逐道长青》全集', interval: '204:00', meta: { typeid: 195 }, tag: '', description: '' }

describe('B站有声书分类与判据（方案 A：5 组题材 + 时长/分区/品类筛选）', () => {
  it('保留长音频有声小说/评书/广播剧，剔除解说与短视频', () => {
    assert.equal(isBiliAudiobookResult(base, '有声小说'), true)
    assert.equal(isBiliAudiobookResult({ ...base, name: '一口气看完《凡人修仙传》漫画解说', interval: '500:00' }, '有声小说'), false)
    assert.equal(isBiliAudiobookResult({ ...base, name: '蛋仔派对搞笑短视频', interval: '07:46' }, '有声小说'), false)
    assert.equal(isBiliAudiobookResult({ ...base, name: '袁阔成《三国演义》全本', interval: '4714:16', meta: { typeid: 183 } }, '评书 全集'), true)
  })

  it('支持分区与播客/儿童长音频放行', () => {
    assert.equal(isBiliAudiobookResult({ ...base, name: '某长音频', interval: '20:00', meta: { typeid: 195 } }, '有声小说'), true)
    assert.equal(isBiliAudiobookResult({ ...base, name: '故事电台对谈', interval: '15:00' }, '有声小说'), true)
    assert.equal(isBiliAudiobookResult({ ...base, name: '80集儿童睡前绘本大全', interval: '631:31' }, '儿童睡前故事'), true)
  })

  it('戏曲品类判据：标题/简介含戏曲词 + 中长时长放行，教程/短切片拦截', () => {
    assert.equal(isBiliAudiobookResult({ name: '京剧《霸王别姬》全本戏 梅兰芳', interval: '125:00' }, '京剧 全本', { kind: 'opera' }), true)
    assert.equal(isBiliAudiobookResult({ name: '黄梅戏《天仙配》经典唱段合集', interval: '48:00' }, '黄梅戏 全集', { kind: 'opera' }), true)
    assert.equal(isBiliAudiobookResult({ name: '京剧身段基本功教程', interval: '60:00' }, '京剧', { kind: 'opera' }), false)
    assert.equal(isBiliAudiobookResult({ name: '京剧三分钟混剪', interval: '3:00' }, '京剧', { kind: 'opera' }), false)
  })

  it('5 大分组、节点 id 与搜索词解耦，不再绑死评书单田芳/相声德云社', () => {
    assert.equal(BILI_CATEGORY_NODES.length, 27)
    assert.equal(BILI_CATEGORY_SPECS.length, 27)
    const groups = Array.from(new Set(BILI_CATEGORY_SPECS.map((s) => s.group)))
    assert.deepEqual(groups, ['热门题材', '相声曲艺', '戏曲文艺', '故事·民俗·助眠', '儿童·国学·名著'])
    for (const n of BILI_CATEGORY_NODES) {
      assert.ok(n.id.startsWith('bili:cat:'))
      assert.ok(n.group, '每个节点都必须带 group，走通用分组矩阵')
    }
    const kwOf = (name: string) => BILI_CATEGORY_SPECS.find((s) => s.name === name)!.keyword
    assert.equal(kwOf('评书总汇'), '评书 全集')
    assert.equal(kwOf('相声全集'), '相声 全集')
    assert.equal(kwOf('广播剧全集'), '广播剧 全集')
    assert.equal(BILI_CATEGORY_SPECS.find((s) => s.name === '广播剧全集')!.tids, 195)
    assert.equal(BILI_CATEGORY_SPECS.find((s) => s.name === '轻小说')!.tids, 267)
    assert.equal(BILI_CATEGORY_SPECS.find((s) => s.name === '相声全集')!.duration, 4)
    assert.ok(!BILI_CATEGORY_NODES.some((n) => n.id.includes('单田芳') || n.id.includes('德云社')))
  })

  it('总时长文案：小时 / 分钟格式化（用于替代假「1集」角标）', () => {
    assert.equal(formatBiliTotalDuration(78 * 3600), '78小时')
    assert.equal(formatBiliTotalDuration(45 * 60), '45分钟')
    assert.equal(formatBiliTotalDuration(3660), '1小时')
    assert.equal(formatBiliTotalDuration(30), '')
  })

  it('biliCatalog 直接返回分组节点', async () => {
    const nodes = await biliCatalog()
    assert.equal(nodes.length, 27)
    assert.equal(nodes.filter((n) => n.group === '相声曲艺').length, 6)
  })
})
