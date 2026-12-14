import test from 'node:test'
import assert from 'node:assert'
import { looksLikeAudiobook } from '../src/utils/audioGuard'

/**
 * 有声书识别判据扩展回归（2026-12，有声书栏目 / 搜索分离）。
 * 原判据只认网文词+第X章，实测 13 条真实有声书样本漏检 7 条（评书/儿童故事/
 * bili「一口气看完」/演播/讲故事）。扩展强标记词后 13/13 命中。
 * 铁律不破：不碰时长、单字词（小说/故事/三体）不单独判据、「XX精选全集」不误伤。
 */

test('扩展判据：评书/儿童故事/演播/讲故事/bili长音频全部命中', () => {
  const cases = [
    { name: '古龙有声小说_萧十一郎74', album: '萧十一郎|单田芳评书' },
    { name: '一眼万年', album: '官途|评书|梦入洪荒' },
    { name: '米小圈上学记 第1集', album: '米小圈上学记一二三年级' },
    { name: '小红帽', album: '儿童故事' },
    { name: '一口气看完《三体》全集3部', album: '' },
    { name: '盗墓笔记全8部有声书周建龙演播', album: '' },
    { name: '第1集', album: '《被扭曲的关系》有声小说全集' },
    { name: '乱世枭雄0001', album: '单田芳评书版' },
    { name: '第1集', album: '保林叔叔讲故事' },
    { name: '第100集', album: '吞噬星空有声小说' },
    { name: '番外二：一眼万年', album: '' }, // 原判据也要保住
  ]
  for (const c of cases) assert.ok(looksLikeAudiobook(c), `应识别为有声书: ${c.album || c.name}`)
})

test('零误伤：真歌/原声带/串烧/Live/精选全集不得因扩展词误伤', () => {
  const songs = [
    { name: '一眼万年', album: '她说 概念自选辑' },
    { name: '三体', album: '三体 电视剧原声带' },
    { name: '盗墓笔记', album: '盗墓笔记 电影原声' },
    { name: '爱笑的眼睛+当你+保护色+一眼万年+只对你有感觉', album: '' },
    { name: '一眼万年 (Live)', album: '' },
    { name: '晴天', album: '周杰伦精选全集' }, // 「全集」不得误伤精选集
    { name: '光辉岁月', album: 'Beyond 歌曲全集' },
    { name: '小说', album: '小说 (单曲)' }, // 单字词歌名不判据
    { name: 'storytelling', album: 'Green Day' },
  ]
  for (const s of songs) assert.ok(!looksLikeAudiobook(s), `不得误伤: ${s.album || s.name}`)
})
