/**
 * 咪咕「畅听」模式后端适配测试（固定模式 / 场景 feed）
 *
 * 2026-12-22 在 120 测试容器实测到的真实返回结构：
 *   { code:"000000", data:{ isRecommend:0, modelId, dataList:[{ song:{ contentId, songId,
 *     songName, album, albumId, img1/img2/img3, singerList:[{name}], duration, copyrightId, audioFormats } }] } }
 * 之前的实现按 data.songs / 顶层 contentId+songName 取，且把 isRecommend=0 当「无推荐」提前返回，
 * 结果真接口返回 5~6 首都成空数组。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeMiguTrack, pickPacmToken, MIGU_LISTEN_MODES, MIGU_LISTEN_MODEL_IDS, fetchMiguListenFreely } from '../src/server/discover/miguListenFreely'
import { pickPacmTokenFromHeaders, mergePacmToken } from '../src/server/musicAccount/resolvers/migu'
import * as musicAccount from '../src/server/musicAccount'

const ROOT = path.resolve(import.meta.dirname, '..')
const miguSrc = fs.readFileSync(path.join(ROOT, 'src/server/discover/miguListenFreely.ts'), 'utf8')
const serverSrc = fs.readFileSync(path.join(ROOT, 'src/server/server.ts'), 'utf8')
const jsSrc = fs.readFileSync(path.join(ROOT, 'public/music/js/platform_modes.js'), 'utf8')

const realSong = {
  resourceType: '2',
  contentId: '600907000009345528',
  songId: '477803',
  songName: '不要说话',
  album: '不想放手',
  albumId: '23667',
  img1: 'https://d.musicapp.migu.cn/data/oss/resource/00/2n/k9/4k.webp',
  img2: 'https://d.musicapp.migu.cn/data/oss/resource/00/2n/k9/4j.webp',
  img3: 'https://d.musicapp.migu.cn/data/oss/resource/00/2n/k9/4i.webp',
  singerList: [{ id: '116', name: '陈奕迅' }],
  duration: 285,
  copyrightId: '6005660FVS8',
  audioFormats: [
    { formatType: 'PQ', asize: '4567251', isize: '4567251' },
    { formatType: 'HQ', asize: '11417811', isize: '11417811' },
    { formatType: 'SQ', asize: '30333809', isize: '30885709' },
  ],
}

test('normalizeMiguTrack: 真实 dataList[].song 结构解析完全', () => {
  const out = normalizeMiguTrack({ song: realSong })
  assert.ok(out)
  assert.equal(out.id, 'mg_600907000009345528')
  assert.equal(out.name, '不要说话')
  assert.equal(out.singer, '陈奕迅')
  assert.equal(out.albumName, '不想放手')
  assert.equal(out.albumId, '23667')
  assert.equal(out.interval, '4:45')
  assert.equal(out.img, realSong.img3, '封面优先级 img3 > img2 > img1（与 mg 搜索同口径）')
  assert.equal(out.source, 'mg')
  assert.deepEqual(out.types.map((t: any) => t.type), ['128k', '320k', 'flac'])
  assert.ok(out._types['128k'] && out._types['320k'] && out._types.flac)
})

test('normalizeMiguTrack: 取链字段按 mg 全音源口径（songmid = 数字 songId，id/meta.songId = contentId）', () => {
  const out = normalizeMiguTrack({ song: realSong })
  // listen-url 的 songId 用的是数字 songId（与 mg 搜索条目 songmid: data.songId 一致），
  // 不是 contentId；pickIds() 取 songmid 优先，所以这里必须是 songId。
  assert.equal(out.songmid, '477803')
  assert.equal(out.songId, '477803')
  assert.equal(out.copyrightId, '6005660FVS8')
  assert.equal(out.meta.songId, '600907000009345528')
  assert.equal(out.meta.contentId, '600907000009345528')
  assert.equal(out.meta.songmid, '477803')
  assert.equal(out.meta.copyrightId, '6005660FVS8')
})

test('normalizeMiguTrack: 只有 songId 没有 contentId 时也能归一（id 退化到 songId）', () => {
  const out = normalizeMiguTrack({ song: { songId: '9988', songName: 'X' } })
  assert.ok(out)
  assert.equal(out.id, 'mg_9988')
  assert.equal(out.songmid, '9988')
})

test('normalizeMiguTrack: 兼容未包 song 的平铺结构与 artists 字段', () => {
  const out = normalizeMiguTrack({ contentId: 'c1', songName: 'S', artists: [{ name: 'A' }, { name: 'B' }], duration: 61 })
  assert.ok(out)
  assert.equal(out.id, 'mg_c1')
  assert.equal(out.singer, 'A、B')
  assert.equal(out.interval, '1:01')
  assert.deepEqual(out.types, [])
})

test('normalizeMiguTrack: 缺 id 或缺名返回 null', () => {
  assert.equal(normalizeMiguTrack({ song: { songName: 'no id' } }), null)
  assert.equal(normalizeMiguTrack({ song: { contentId: 'x' } }), null)
  assert.equal(normalizeMiguTrack(null), null)
})

test('pickPacmToken: 标准独立项优先', () => {
  assert.equal(pickPacmToken('a=1; pacmtoken=TOK1; b=2'), 'TOK1')
  assert.equal(pickPacmToken(''), '')
  assert.equal(pickPacmToken('idmpauth=x; mg_auth_sid=y'), '')
})

test('pickPacmToken: pacmtoken 被挤进别的值里（120 实测形态）也能捞出来', () => {
  const cookie = 'idmpauth=true@x; mgAppH5CookieId=752703428-abc-xyz=pacmtoken=RAWTOKEN-1499313063; cookieId=d1'
  assert.equal(pickPacmToken(cookie), 'RAWTOKEN-1499313063')
})

test('pickPacmToken: 裸票/单项两种入参都能原样取出（票里含 = 与 - 也不能被截断）', () => {
  assert.equal(pickPacmToken('BL9lAH6M=abc-def-gh'), 'BL9lAH6M=abc-def-gh')
  assert.equal(pickPacmToken('pacmtoken=BL9lAH6M=abc-def-gh'), 'BL9lAH6M=abc-def-gh')
  assert.equal(pickPacmToken('idmpauth=x; mg_auth_sid=y'), '')
})

test('源码契约：dataList 优先解析，且不得把 isRecommend=0 当「无推荐」提前返回', () => {
  assert.ok(miguSrc.includes('data?.dataList'), '必须读 dataList')
  assert.ok(!miguSrc.includes('isRecommend ?? 0) === 0'), 'isRecommend=0 是正常出歌，不能提前 return []')
  // 只查代码行（注释里提到旧写法不算）：不得出现 `isRecommend` 参与判断的代码
  const codeLines = miguSrc.split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l))
  assert.ok(!codeLines.some(l => /isRecommend/.test(l)), '代码里不应再用 isRecommend 做空返回判断')
})

test('MIGU_LISTEN_MODES: 固定模式 3 个 + 场景 14 个，id 均为 6 位数字', () => {
  const fixed = MIGU_LISTEN_MODES.filter(m => m.group === '固定模式')
  const scene = MIGU_LISTEN_MODES.filter(m => m.group === '场景')
  assert.equal(fixed.length, 3)
  assert.equal(scene.length, 14)
  for (const m of MIGU_LISTEN_MODES) assert.match(m.id, /^\d{6}$/)
  assert.ok(MIGU_LISTEN_MODES.some(m => m.id === '701000' && m.name === '默认模式'))
})

test('MIGU_LISTEN_MODEL_IDS: 白名单恰好 17 项，与 MIGU_LISTEN_MODES 一致', () => {
  assert.equal(MIGU_LISTEN_MODEL_IDS.size, 17)
  assert.deepEqual([...MIGU_LISTEN_MODEL_IDS].sort(), MIGU_LISTEN_MODES.map(m => m.id).sort())
  for (const id of ['701000', '701002', '701001', '701011', '701074', '701012', '701006',
    '701005', '701003', '701008', '701028', '701070', '701027', '701044', '703019', '701019', '701067']) {
    assert.ok(MIGU_LISTEN_MODEL_IDS.has(id), `缺少已确认 modelId ${id}`)
  }
})

test('fetchMiguListenFreely: 无票直接拒绝，不打上游', async () => {
  await assert.rejects(() => fetchMiguListenFreely('', '701000'), /需要先配置咪咕账号/)
  await assert.rejects(() => fetchMiguListenFreely('idmpauth=x; mg_auth_sid=y', '701000'), /需要先配置咪咕账号/)
})

test('fetchMiguListenFreely: modelId 按白名单校验（非 6 位与未确认 6 位都拒绝）', async () => {
  for (const bad of ['12345', '1234567', '701999', '999999', 'abc', '']) {
    await assert.rejects(() => fetchMiguListenFreely('TOKEN', bad), /modelId 不合法/, `应拒绝 ${bad}`)
  }
})

test('续票口径：只读独立响应头或 Set-Cookie 经 pickPacmTokenFromHeaders，不再自实现 extractPacmtoken', () => {
  assert.ok(miguSrc.includes('pickPacmTokenFromHeaders'), '适配器必须复用保活取票函数')
  assert.ok(!miguSrc.includes('function extractPacmtoken'), '不允许再留本地 extractPacmtoken')
  // 独立响应头优先、Max-Age=0 判空、URL 解码由 musicAccount 的既有单测守护
  assert.equal(pickPacmTokenFromHeaders({ pacmtoken: 'HDR' }), 'HDR')
  assert.equal(pickPacmTokenFromHeaders({ 'set-cookie': ['pacmtoken=; Max-Age=0'] }), '')
  assert.equal(pickPacmTokenFromHeaders({ 'set-cookie': ['pacmtoken=a%2Bb%3Dc'] }), 'a+b=c')
})

test('musicAccount 导出保活函数，server.ts 写回复用 mergePacmToken（保留 LTToken）', () => {
  assert.equal(typeof musicAccount.pickPacmTokenFromHeaders, 'function')
  assert.equal(typeof musicAccount.mergePacmToken, 'function')
  assert.ok(serverSrc.includes('musicAccount.mergePacmToken(cur, newToken)'), '写回应复用 mergePacmToken')
  assert.ok(!serverSrc.includes('cur.replace(/(?:^|;\\s*)pacmtoken='), '不应再自拼 Cookie')
  const cookie = 'idmpauth=true@passport.migu.cn; pacmtoken=OLD; LTToken=LT1; migu-utoken-sessionid=U1'
  const next = musicAccount.mergePacmToken(cookie, 'NEW')
  assert.ok(next.includes('pacmtoken=NEW') && !next.includes('pacmtoken=OLD'))
  assert.ok(next.includes('LTToken=LT1') && next.includes('migu-utoken-sessionid=U1'))
  assert.equal(mergePacmToken(cookie, ''), cookie)
})

test('availability: 除 can(mg) 外还校验 mg essentialKey(pacmtoken) 存在', () => {
  assert.equal(musicAccount.getPlatform('mg')?.essentialKey, 'pacmtoken')
  assert.ok(serverSrc.includes('migu_listen_freely: canMiguListenFreely'), 'availability 必须用加强后的判据')
  assert.ok(serverSrc.includes("musicAccount.getPlatform('mg')?.essentialKey"), '应复用平台 essentialKey')
  assert.ok(serverSrc.includes("pickPacmToken(musicAccount.getCookie('mg') || '')"), '应校验 pacmtoken 存在性')
})

test('E4: 静态 17 项表为有意选择，不接线在线 tab（匿名 tab 返回旧文案+30 场景）', () => {
  assert.ok(!/fetchMiguListenFreelyTab/.test(serverSrc), '不应 import/接线在线 tab')
  assert.ok(serverSrc.includes('res.end(JSON.stringify({ success: true, list: MIGU_LISTEN_MODES }))'))
  assert.ok(serverSrc.includes('匿名 tab 接口返回旧文案 + 30 场景'), '应写明保留静态表的原因')
})

test('前端契约：MIGU_MAP/MIGU_FIXED/MIGU_SCENES 与后端 17 项一致，按钮渲染非空', () => {
  const mapMatch = jsSrc.match(/const MIGU_MAP = \{([\s\S]*?)\};/)
  assert.ok(mapMatch, '找不到 MIGU_MAP')
  const pairs = [...mapMatch[1].matchAll(/'([^']+)':\s*'(\d{6})'/g)].map(m => [m[1], m[2]])
  assert.equal(pairs.length, 17)
  const fixedMatch = jsSrc.match(/const MIGU_FIXED = \[([^\]]*)\]/)
  const scenesMatch = jsSrc.match(/const MIGU_SCENES = \[([^\]]*)\]/)
  assert.ok(fixedMatch && scenesMatch)
  const fixed = [...fixedMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1])
  const scenes = [...scenesMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1])
  assert.equal(fixed.length, 3)
  assert.equal(scenes.length, 14)
  assert.deepEqual([...fixed, ...scenes].sort(), pairs.map(p => p[0]).sort())
  assert.deepEqual(pairs.map(p => p[1]).sort(), MIGU_LISTEN_MODES.map(m => m.id).sort())
  // 固定模式按钮与场景按钮一样带 `+ n + '</button>'`，不得是空标签
  const fixedBtn = jsSrc.match(/MIGU_FIXED\.map\([^\n]+/)?.[0] || ''
  assert.ok(fixedBtn.includes("+ n + '</button>'"), 'MIGU_FIXED 按钮必须渲染文案并闭合')
  assert.ok(!jsSrc.includes('请先播放一首网易云歌曲'), 'if (!option) 提示应为中性文案')
  assert.ok(jsSrc.includes("请先选择一个' + mode.name + '选项"), '若走 !option 守卫，文案不应绑定网易云')
})
