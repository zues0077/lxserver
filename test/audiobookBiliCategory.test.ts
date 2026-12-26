import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { isBiliAudiobookResult, BILI_CATEGORY_NODES, biliCatalog } from '../src/server/audiobook/index.ts'

const base = { id: 'BV1UBUrzMEVu', name: '有声书《逐道长青》全集', interval: '204:00', typeid: 195, tag: '', description: '' }

describe('B站有声书分类与判据（对照 abts/Timbre 优化）', () => {
  it('保留长音频有声小说/评书/广播剧，剔除解说与短视频', () => {
    assert.equal(isBiliAudiobookResult(base, '有声小说'), true)
    assert.equal(isBiliAudiobookResult({ ...base, name: '一口气看完《凡人修仙传》漫画解说', interval: '500:00' }, '有声小说'), false)
    assert.equal(isBiliAudiobookResult({ ...base, name: '蛋仔派对搞笑短视频', interval: '07:46' }, '有声小说'), false)
    assert.equal(isBiliAudiobookResult({ ...base, name: '单田芳《隋唐演义》全216回', interval: '4714:16', typeid: 183 }, '评书 单田芳'), true)
  })

  it('支持分区与播客/儿童长音频放行', () => {
    assert.equal(isBiliAudiobookResult({ ...base, name: '某长音频', interval: '20:00', typeid: 195 }, '有声小说'), true)
    assert.equal(isBiliAudiobookResult({ ...base, name: '故事电台对谈', interval: '15:00' }, '有声小说'), true)
    assert.equal(isBiliAudiobookResult({ ...base, name: '80集儿童睡前绘本大全', interval: '631:31' }, '儿童睡前故事'), true)
  })

  it('分类树含 7 个借鉴题材节点且 id 带 bili: 前缀（不含与默认热门重复的「热门推荐」）', () => {
    assert.equal(BILI_CATEGORY_NODES.length, 7)
    assert.equal(BILI_CATEGORY_NODES[0].id, 'bili:广播剧 全集')
    assert.equal(BILI_CATEGORY_NODES[0].name, '广播剧')
    assert.equal(BILI_CATEGORY_NODES[6].id, 'bili:儿童睡前故事')
  })
})
