/**
 * QQ 有声书受限源 + 统一章节权限提示 + 账号显隐 + 酷我轻量适配 契约单测（2026-12-23）。
 * 不打上游，只锁结构契约：防路由/字段/权限提示被改坏。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { AUDIOBOOK_SOURCES, isAudiobookSource } from '../src/server/audiobook/index.ts'

const readSrc = (rel: string): string =>
  fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
const indexSrc = readSrc('../src/server/audiobook/index.ts')
const qqSrc = readSrc('../src/server/audiobook/qq.ts')
const serverSrc = readSrc('../src/server/server.ts')
const accountSrc = readSrc('../src/server/musicAccount/index.ts')
const mgrSrc = readSrc('../public/music/js/audiobook_manager.js')
const htmlSrc = readSrc('../public/music/index.html')
const kwSearchSrc = readSrc('../src/modules/utils/musicSdk/kw/extendSearch.js')
const kwAlbumSrc = readSrc('../src/modules/utils/musicSdk/kw/album.js')

test('qq 已注册为有声书基础源', () => {
  assert.ok(AUDIOBOOK_SOURCES.includes('qq'))
  assert.equal(isAudiobookSource('qq'), true)
  assert.ok(indexSrc.includes("case 'qq': return qq.searchQQ"), '搜索未接 qq')
  assert.ok(indexSrc.includes("case 'qq': data = await qq.detailQQ(bookId, page); break"), '详情未接 qq')
})

test('QQ 有声书链路关键参数（albumID 整数 / guid 字符串 / 长音频标记）', () => {
  assert.ok(qqSrc.includes('DoSearchForQQMusicDesktop'), '缺搜索 module')
  assert.ok(qqSrc.includes("channel_type") && qqSrc.includes('10025'), '未按长音频标记过滤')
  assert.ok(qqSrc.includes('^31:(\\d+)$'), '未从 docid 解析 albumID')
  assert.ok(qqSrc.includes('Number.isInteger(albumID)'), 'albumID 未强制整数')
  assert.ok(qqSrc.includes('GetAlbumSongList'), '缺章节 module')
  assert.ok(qqSrc.includes('price_track') && qqSrc.includes('size_try'), '缺付费判定')
  assert.ok(qqSrc.includes('firstSong.album?.name'), '书名应取 songInfo.album.name，不能字符串化对象')
  assert.ok(qqSrc.includes("source: 'tx'") && qqSrc.includes('songmid'), '章节未归一成 tx 取链字段')
  assert.ok(qqSrc.includes("permission: needPay ? 'vip' : 'free'"), '缺统一权限字段')
})

test('账号显隐：能力位只回布尔且 /sources 暴露 capabilities', () => {
  assert.ok(accountSrc.includes('kw: true') && accountSrc.includes('tx: true') && accountSrc.includes('qq: true'), 'ANONYMOUS_CAPABLE 未补有声书源')
  assert.ok(serverSrc.includes('getSourceCapabilities(verifyUserAuth(req) || undefined)'), 'sources 未取当前用户能力位')
  assert.ok(serverSrc.includes('capabilities: caps'), '/sources 未返回 capabilities')
  assert.ok(mgrSrc.includes('state.sourceCaps'), '前端未消费能力位')
  assert.ok(mgrSrc.includes('state.lockedSources'), '前端未分组锁定源')
  assert.ok(htmlSrc.includes('id="ab-account-locked"'), '缺账号页入口按钮')
  assert.ok(accountSrc.includes('health?: boolean'), '能力位缺只读 health 布尔')
  assert.ok(accountSrc.includes('health: account && !platformHealthExpired(p.id)'), '平台能力位未回填 health')
  assert.ok(mgrSrc.includes('cap.health === true && !expired'), 'payNotice 未消费 health 布尔')
  assert.ok(mgrSrc.includes("btn.dataset.lockKind"), '#ab-account-locked 未标独立锁定态，易被重渲染覆盖')
})

test('统一权限提示：free/vip/preview/unavailable 四态与平台文案', () => {
  assert.ok(indexSrc.includes("permission?: 'free' | 'vip' | 'preview' | 'unavailable'"), '缺统一权限类型')
  assert.ok(indexSrc.includes("payLabel: '酷我听书 VIP'") && indexSrc.includes("payLabel: '网易云黑胶 VIP'"), 'kw/wy 未带会员文案')
  assert.ok(qqSrc.includes("payLabel: 'QQ 听书会员 / 绿钻'"), 'qq 未带会员文案')
  assert.ok(mgrSrc.includes('function chapterPermission('), '前端未统一权限判定')
  assert.ok(mgrSrc.includes("c.permission === 'preview'"), '前端未识别 preview 试听态')
  assert.ok(mgrSrc.includes('function payNotice('), '前端缺会员提示')
  assert.ok(mgrSrc.includes('该章节暂不可用，请试试其他有声书源'), 'unavailable 未与 vip 区分')
})

test('酷我轻量适配：结果层 startype 过滤 + audiobookpayinfo 受限标记', () => {
  assert.ok(kwSearchSrc.includes('startype: item.startype'), '专辑搜索未透传 startype')
  assert.ok(indexSrc.includes("it.startype && it.startype !== '专辑'"), '未按 startype 过滤音乐专辑')
  assert.ok(kwAlbumSrc.includes('_kwNeedVip'), '章节未带受限标记')
  assert.ok(kwAlbumSrc.includes('audiobookpayinfo'), '未读 audiobookpayinfo')
  assert.ok(indexSrc.includes('!!it._kwNeedVip'), 'detailKw 未消费受限标记')
})
