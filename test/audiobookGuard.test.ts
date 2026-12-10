import test from 'node:test'
import assert from 'node:assert'
import { looksLikeAudiobook, judgeAudiobookMismatch } from '../src/utils/audioGuard'

/**
 * 有声书/口播识别判据回归（2026-12-10）。
 * 判据来自 600 条「一眼万年」kw 搜索真实样本：专辑名小说特征词 OR 歌名章节号，
 * 抓全 27/27 条有声书，误伤 0/572 首歌。核心是不得误伤正常长曲/串烧/翻唱。
 */

test('真实有声书条目全部识别（专辑特征词）', () => {
  const cases = [
    { name: '一眼万年', album: '婚不由衷：冰山总裁赖上我' },
    { name: '一眼万年', album: '豪门麻辣少夫人：女人，矜持点' },
    { name: '一眼万年', album: '天价宠婚：豪门阔少小甜心' },
    { name: '一眼万年', album: '影帝娇妻是大佬|现代言情|浪漫|AI专辑' },
    { name: '一眼万年', album: '毒医小五：逆袭的开始|医毒双绝|古代言情|成长逆袭|多播' },
    { name: '一眼万年', album: '摄政王，你家娘子又作妖了' },
    { name: '一眼万年', album: '奴家不是祸水|古言宫斗|虐恋复仇|女强王妃|精品双播' },
  ]
  for (const c of cases) assert.ok(looksLikeAudiobook(c), `应识别为有声书: ${c.album}`)
})

test('歌名带章节号也能识别（专辑名不含特征词时）', () => {
  assert.ok(looksLikeAudiobook({ name: '第1181章：一眼万年', album: '' }))
  assert.ok(looksLikeAudiobook({ name: '第332集_：一眼万年', album: '' }))
  assert.ok(looksLikeAudiobook({ name: '番外二：一眼万年', album: '' }))
  assert.ok(looksLikeAudiobook({ name: '第五百九十九章：一眼万年', album: '' }))
})

test('真实歌曲零误伤：原唱/翻唱/R&B/现场版', () => {
  const songs = [
    { name: '一眼万年', album: '她说 概念自选辑' },
    { name: '一眼万年', album: '天外飞仙 电视原声带' },
    { name: '一眼万年 (R&B治愈版)', album: '一眼万年（R&B治愈版）' },
    { name: '一眼万年 (Live)', album: '' },
    { name: '一眼万年 (泪有点咸有点甜)', album: '一眼万年（泪有点咸有点甜）' },
    { name: '一眼万年', album: '高级汽车专用音乐.冠军歌曲精选.2006-2007(一)' },
    { name: '一眼万年', album: '聆听发烧 纯美女声' },
  ]
  for (const s of songs) assert.ok(!looksLikeAudiobook(s), `不得误伤: ${s.name}/${s.album}`)
})

test('关键回归：真·长曲/串烧不得因时长被误伤（本判据不碰时长）', () => {
  // 这三条是纯时长判据会误伤的真歌，本判据只看专辑/歌名特征 → 必须放行
  assert.ok(!looksLikeAudiobook({ name: '爱笑的眼睛+当你+保护色+一眼万年+只对你有感觉', album: '' }))
  assert.ok(!looksLikeAudiobook({ name: '一眼万年（女声激昂抒情版）', album: '一眼万年（女声激昂抒情版）' }))
  assert.ok(!looksLikeAudiobook({ name: '一眼万年（热歌串烧版）', album: '怀旧k房：唱响记忆' }))
})

test('边界：歌名带「第X部曲/篇」的真歌不得误伤（章节号只认章/集/回）', () => {
  assert.ok(!looksLikeAudiobook({ name: '壹眼萬年（情劫第三部曲）', album: '最爱的最爱的最爱的你' }))
  assert.ok(!looksLikeAudiobook({ name: '交响诗篇：一眼万年', album: '' }))
  // 但真正的「第X章/集」有声书仍要拦
  assert.ok(looksLikeAudiobook({ name: '第1181章：一眼万年', album: '' }))
})

test('空输入安全：不传或空串返回 false', () => {
  assert.strictEqual(looksLikeAudiobook({}), false)
  assert.strictEqual(looksLikeAudiobook({ name: '', album: '' }), false)
})

test('judgeAudiobookMismatch 返回拒绝原因文案', () => {
  assert.ok(judgeAudiobookMismatch({ name: '一眼万年', album: '婚不由衷：冰山总裁赖上我' })?.includes('有声书'))
  assert.strictEqual(judgeAudiobookMismatch({ name: '一眼万年', album: '她说 概念自选辑' }), null)
})
