import test from 'node:test'
import assert from 'node:assert'
import { buildStreamHeaders, needsBilibiliReferer, forbidsReferer, canAdoptRedirectTarget } from '../src/server/utils/streamHeaders'

test('B站直链：带 bilibili Referer', () => {
  const h = buildStreamHeaders('https://upos-sz-mirrorbd.bilivideo.com/upgcxcode/a.m4s')
  assert.equal(h.Referer, 'https://www.bilibili.com/')
})

test('B站 302 落地域名（*.v.smtcdns.com）也算 B站系，不能拿自身域名当 Referer', () => {
  const hop = 'https://ad0e4d8e.v.smtcdns.com/upos-sz-mirrorbd.bilivideo.com/upgcxcode/a.m4s'
  assert.equal(needsBilibiliReferer(hop), true)
  assert.equal(buildStreamHeaders(hop).Referer, 'https://www.bilibili.com/')
})

test('跳转链沿用首个地址的策略：落地域名不认识时也不能退回自身域名', () => {
  const hop = 'https://some-cdn.example.net/a.m4s'
  const origin = 'https://upos-sz-mirrorbd.bilivideo.com/upgcxcode/a.m4s'
  assert.equal(buildStreamHeaders(hop, {}, origin).Referer, 'https://www.bilibili.com/')
})

test('抖音系（汽水）任何一跳都不带 Referer', () => {
  const h = buildStreamHeaders('https://v3-dy-o.douyinvod.com/abc.mp4')
  assert.equal(forbidsReferer('https://v3-dy-o.douyinvod.com/abc.mp4'), true)
  assert.equal(h.Referer, undefined)
  // 抖音源 302 到别的域名时，也不能因为「首个地址不能带」就补上 Referer
  assert.equal(buildStreamHeaders('https://cdn.example.org/a.mp4', {}, 'https://v3-dy-o.douyinvod.com/abc.mp4').Referer, undefined)
})

test('普通 CDN 仍按自身域名给 Referer（保持原行为）', () => {
  const h = buildStreamHeaders('https://music.example.com/a.mp3')
  assert.equal(h.Referer, 'https://music.example.com')
})

test('B站直链 302 到未登记的第三方边缘：不可拿落地域替换原链（保留原链走 originUrl）', () => {
  const origin = 'https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/a.m4s'
  // 未登记的第三方 PCDN 边缘（B站按调度随时换，名单枚举不完）→ 不能替换
  assert.equal(canAdoptRedirectTarget(origin, 'https://zz12.unknown-pcdn.example/upgcxcode/a.m4s'), false)
  assert.equal(canAdoptRedirectTarget(origin, 'https://cdn.example.net/upgcxcode/a.m4s'), false)
  // 已登记的 PCDN 边缘（白名单里带 bilibili Referer）→ 可以替换
  assert.equal(canAdoptRedirectTarget(origin, 'https://zz12.yirujs.com/upgcxcode/a.m4s'), true)
  assert.equal(canAdoptRedirectTarget(origin, 'https://txl6.nexitech.cn/upgcxcode/a.m4s'), true)
  // 同族（还是 bilivideo / smtcdns）可以替换
  assert.equal(canAdoptRedirectTarget(origin, 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/a.m4s'), true)
  assert.equal(canAdoptRedirectTarget(origin, 'https://ad0e.v.smtcdns.com/upgcxcode/a.m4s'), true)
  // 非 B站系不受影响（保持原行为）
  assert.equal(canAdoptRedirectTarget('https://music.example.com/a.mp3', 'https://cdn.example.net/a.mp3'), true)
})

test('已登记的第三方 PCDN 边缘：仍按 bilibili Referer 回源（不带就 403）', () => {
  const h = buildStreamHeaders('https://zz12.yirujs.com/upgcxcode/a.m4s')
  assert.equal(needsBilibiliReferer('https://zz12.yirujs.com/upgcxcode/a.m4s'), true)
  assert.equal(h.Referer, 'https://www.bilibili.com/')
  assert.equal(buildStreamHeaders('https://x.edge.mountaintoys.cn:4483/a.m4s').Referer, 'https://www.bilibili.com/')
})
