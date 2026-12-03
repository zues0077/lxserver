/** 喜好电台阶段2回归：用户画像 normalize + 前端增强契约。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeProfile } from '../src/server/preferenceProfile'

test('normalizeProfile：清洗 tags/artists、去重截断、兼容字符串艺人', () => {
  const p = normalizeProfile({
    version: 99,
    tags: ['治愈', '  国风  ', '', 123, '治愈', ...Array.from({ length: 20 }, (_, i) => 't' + i)],
    artists: ['周杰伦', { name: '  Taylor Swift ', source: 'soda' }, { name: '' }, null, '周杰伦'],
    updatedAt: 'oops',
  })
  assert.equal(p.version, 1)
  assert.equal(p.tags.length, 16, 'tags 最多 16 个')
  assert.equal(p.tags[0], '治愈')
  assert.equal(p.tags[1], '国风', '应 trim')
  assert.ok(!p.tags.some(t => t === ''), '空 tag 被过滤')
  assert.equal(p.artists.length, 2, '艺人去重、过滤空值：周杰伦/Taylor Swift')
  assert.equal(p.artists[0].name, '周杰伦')
  assert.equal(p.artists[1].name, 'Taylor Swift')
  assert.equal(p.artists[1].source, 'soda')
  assert.equal(p.updatedAt, 0, '非法 updatedAt 归零')
})

test('normalizeProfile：空/异常输入返回空画像', () => {
  for (const v of [null, undefined, 'x', 42, {}]) {
    const p = normalizeProfile(v)
    assert.equal(p.version, 1)
    assert.deepEqual(p.tags, [])
    assert.deepEqual(p.artists, [])
  }
})

// ---- 前端契约（静态断言）----
const ROOT = path.resolve(import.meta.dirname, '..')
const js = fs.readFileSync(path.join(ROOT, 'public/music/js/preference_radio.js'), 'utf8')
const server = fs.readFileSync(path.join(ROOT, 'src/server/server.ts'), 'utf8')

test('前端：艺人种子（内置名单+自定义输入）存在', () => {
  assert.ok(/BUILTIN_ARTISTS\s*=\s*\[/.test(js), '缺少内置艺人名单')
  assert.ok(js.includes('pref-radio-artist-input'), '缺少自定义艺人输入框')
  assert.ok(js.includes("qs.set('artists'"), '取歌请求需带 artists 参数')
})

test('前端：多端同步（登录才上传/拉取）存在', () => {
  assert.ok(js.includes('syncFromServer'), '缺少拉取画像')
  assert.ok(js.includes('syncToServer'), '缺少上传画像')
  assert.ok(js.includes("isLoggedIn()"), '同步需判断登录态')
  assert.ok(js.includes("'/api/user/preference-profile'"), '同步接口路径')
})

test('前端：反馈调权（dislike过滤/收藏加权）存在，且无死代码', () => {
  assert.ok(js.includes('DislikeManager.isDisliked'), '缺少 dislike 过滤')
  assert.ok(js.includes('getLovedSingers'), '缺少收藏歌手加权')
  // 跳过降权因无可靠切歌事件、硬接会误伤自然播完，已移除；确保不残留死代码
  assert.ok(!js.includes('sessionDownweighted'), '不应残留会话降权死代码')
  assert.ok(!js.includes('lx-radio-song-change'), '不应残留无监听源的事件')
})

test('前端 bug 回归：逗号过滤/chip可重选/密码认证/上限32/JSON缓存key', () => {
  assert.ok(js.includes("replace(/,/g, '')"), '自定义艺人名应过滤英文逗号（后端按逗号拆词）')
  assert.ok(js.includes("else { selectedArtists.push(v); chip.classList.add('selected'); }"), '自定义chip应能重新点回')
  assert.ok(js.includes("h['x-user-password']"), 'isLoggedIn 应兼容旧密码认证用户')
  const radio = fs.readFileSync(path.join(ROOT, 'src/server/preferenceRadio.ts'), 'utf8')
  assert.ok(radio.includes('.slice(0, 32)'), '关键词上限应支持 16 曲风+16 艺人，避免艺人被截断')
  assert.ok(radio.includes('JSON.stringify(effective)'), '缓存 key 应用 JSON 序列化避免分隔符串台')
})

test('后端：preference-profile 路由仅登录可用且 readBody 有兜底 catch', () => {
  assert.ok(server.includes("pathname === '/api/user/preference-profile'"), '缺少画像接口路由')
  const block = server.slice(server.indexOf("pathname === '/api/user/preference-profile'"), server.indexOf("pathname === '/api/user/preference-profile'") + 1400)
  assert.ok(block.includes('verifyUserAuth(req)'), '画像接口必须鉴权')
  assert.ok(/\.catch\(\(e: any\) =>/.test(block), 'POST readBody 必须有 catch，避免请求挂死/未处理拒绝')
})
