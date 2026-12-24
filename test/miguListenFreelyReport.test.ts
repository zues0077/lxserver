/**
 * 咪咕畅听点亮上报（miguListenFreelyReport.ts）—— 纯逻辑单测 + 真机签名向量验证
 *
 * 全程 mock ./http，不访问外网。覆盖：
 *   - buildMiguCe 与真机抓包 ce 逐字节一致（明文 uid=92230711069&ip=...&deviceId=... → D8CCB894...）
 *   - mgSignV005 对 18 条真机抓包样本全部命中（调用已验证的 libmgsign.so native 单次整段真值器）
 *   - reportMiguListenFreely 的 URL 双斜杠、请求头 sign/timestamp/ce、body 字段顺序、sceneId 白名单
 *   - uid 解析：Cookie 直接含 uid 时不查 queryUserInfo；无 uid 时用 pacmtoken 查 queryUserInfo 并缓存
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import Module from 'node:module'

const httpCalls: Array<{ url: string; opts: any }> = []
let userInfoBody: any = { userInfoItem: { userId: '92230711069' } }
let reportRespBody: any = { code: '000000', info: '操作成功', data: { sceneId: '701000', originalLightStatus: 'unlight', lightStatus: 'light' } }
let reportStatusCode = 200

const fakeHttp = {
  request: async (url: string, opts: any = {}) => {
    httpCalls.push({ url, opts })
    if (String(url).includes('queryUserInfo')) {
      return { statusCode: 200, headers: {}, body: userInfoBody }
    }
    if (String(url).includes('listen-freely/report')) {
      return { statusCode: reportStatusCode, headers: {}, body: reportRespBody }
    }
    return { statusCode: 200, headers: {}, body: {} }
  },
  withTimeout: async (p: any) => await p,
  parseCookie: (cookie: string) => {
    const out: Record<string, string> = {}
    for (const seg of String(cookie || '').split(';')) {
      const i = seg.indexOf('=')
      if (i > 0) out[seg.slice(0, i).trim()] = seg.slice(i + 1).trim()
    }
    return out
  },
}

const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  if (parent?.filename?.includes('musicAccount') && (request === './http' || request === '../http')) {
    return fakeHttp
  }
  return origLoad.call(this, request, parent, isMain)
}

const rep = require('../src/server/musicAccount/miguListenFreelyReport')
const signMod = require('../src/server/musicAccount/miguSignV005')

const CAP_SAMPLE_1 = {
  path: '//user/record/api/listen-freely/report/v1.0',
  ce: 'D8CCB8949AA2A48B6298889E847FA067CCD391889AA2A0896899859E827A9E7889D0C7C0D4D4E09563998DA68C79A077969C847DC5D5E8C195C6A0D1917A9EA4959385BCC5D3D3BC629989CF87',
  plainCe: 'uid=92230711069&ip=192.168.1.177&msisdn=18698096390&deviceId=17c201edcad082b3',
  ts: '1798029014062',
  body: '{"listenDuration":"30","sceneId":"701000"}',
  sign: '8B50B8D61D66A22245B28ACF8D79BFE4',
}

test('buildMiguCe：明文编码与真机抓包 ce 密文逐字节一致', () => {
  assert.equal(rep.buildMiguCe(CAP_SAMPLE_1.plainCe), CAP_SAMPLE_1.ce)
})

test('mgSignV005：样本 1 精确命中（双斜杠 path + ce + timestamp + body）', () => {
  const sign = signMod.mgSignV005(CAP_SAMPLE_1.path, CAP_SAMPLE_1.ce, CAP_SAMPLE_1.ts, CAP_SAMPLE_1.body)
  assert.equal(sign, CAP_SAMPLE_1.sign)
})

test('mgSignV005：真机抓包 18 条 listen-freely/report 样本全量命中', () => {
  const capDir = process.env.MIGU_CAPTURE_DIR || 'E:\\AI\\Deva\\lxserver\\_capture'
  const files = fs.readdirSync(capDir).filter(f => f.endsWith('.json'))
  let matched = 0
  let total = 0
  for (const f of files) {
    let d: any
    try { d = JSON.parse(fs.readFileSync(path.join(capDir, f), 'utf-8')) } catch { continue }
    if (!String(d?.url || '').includes('listen-freely/report')) continue
    const h: Record<string, string> = {}
    for (const [k, v] of Object.entries(d.req_headers || {})) h[k.toLowerCase()] = String(v)
    total++
    const u = new URL(d.url)
    const got = signMod.mgSignV005(u.pathname, h.ce, h.timestamp, String(d.req_body ?? ''))
    if (got === h.sign) matched++
  }
  assert.ok(total >= 18, `预期至少 18 条抓包样本，实际找到 ${total} 条`)
  assert.equal(matched, total, `${matched}/${total} 命中`)
})

test('reportMiguListenFreely：双斜杠 URL + 请求头完整 + body 顺序 + uid/deviceId 编码进 ce', async () => {
  httpCalls.length = 0
  userInfoBody = { userInfoItem: { userId: '92230711069' } }
  reportStatusCode = 200
  reportRespBody = { code: '000000', info: '操作成功', data: { sceneId: '701000', originalLightStatus: 'unlight', lightStatus: 'light' } }

  const cookie = 'pacmtoken=TEST_PACM_123; migu-device-uuid=dev-uuid-1234'
  const r = await rep.reportMiguListenFreely(cookie, 45, '701000')
  assert.equal(r.ok, true)
  assert.equal(r.lightStatus, 'light')

  const reportCalls = httpCalls.filter(c => c.url.includes('listen-freely/report'))
  assert.equal(reportCalls.length, 1)
  const c = reportCalls[0]
  assert.equal(c.url, 'https://app.c.nf.migu.cn//user/record/api/listen-freely/report/v1.0')
  assert.equal(c.opts.method, 'post')
  assert.equal(c.opts.body, '{"listenDuration":"45","sceneId":"701000"}')
  assert.equal(c.opts.headers.signversion, 'V005')
  assert.equal(typeof c.opts.headers.timestamp, 'string')
  assert.match(c.opts.headers.sign, /^[0-9A-F]{32}$/)
  // ce 可解码回 uid 与 deviceId
  const rawCe = Buffer.from(c.opts.headers.ce, 'hex')
  const kb = Buffer.from('ccTWaprX2aWmTIgA', 'utf8')
  let plain = ''
  for (let i = 0; i < rawCe.length; i++) plain += String.fromCharCode((rawCe[i] - kb[i % kb.length]) & 0xff)
  assert.equal(plain, 'uid=92230711069&deviceId=dev-uuid-1234')
  // 请求体字节 + ce + timestamp 算出来的 sign 必须与发出的一致
  assert.equal(
    signMod.mgSignV005(rep.MIGU_REPORT_PATH, c.opts.headers.ce, c.opts.headers.timestamp, c.opts.body),
    c.opts.headers.sign,
  )
})

test('reportMiguListenFreely：queryUserInfo 无结果时退回 Cookie 明文 uid', async () => {
  httpCalls.length = 0
  const saved = userInfoBody
  userInfoBody = { code: '299999', info: 'uid不能为空' }
  try {
    const r = await rep.reportMiguListenFreely('userid=18698096390; pacmtoken=abc', 30, '701011')
    assert.equal(r.ok, true)
    assert.equal(httpCalls.filter(c => c.url.includes('queryUserInfo')).length, 1)
    const reportCalls = httpCalls.filter(c => c.url.includes('listen-freely/report'))
    const rawCe = Buffer.from(reportCalls[0].opts.headers.ce, 'hex')
    const kb = Buffer.from('ccTWaprX2aWmTIgA', 'utf8')
    let plain = ''
    for (let i = 0; i < rawCe.length; i++) plain += String.fromCharCode((rawCe[i] - kb[i % kb.length]) & 0xff)
    assert.match(plain, /^uid=18698096390&/)
  } finally {
    userInfoBody = saved
  }
})

test('reportMiguListenFreely：优先用实时登录态 uid，不被账号条目旧 uid 带偏', async () => {
  httpCalls.length = 0
  rep.clearMiguReportUidCache()

  const cookie = 'pacmtoken=TEST_PACM_123; migu-device-uuid=dev-uuid-1234'
  const r = await rep.reportMiguListenFreely(cookie, 30, '701000', '15681673881280437409108')
  assert.equal(r.ok, true)
  assert.equal(httpCalls.filter(c => c.url.includes('queryUserInfo')).length, 1)
  const reportCalls = httpCalls.filter(c => c.url.includes('listen-freely/report'))
  assert.equal(reportCalls.length, 1)
  const rawCe = Buffer.from(reportCalls[0].opts.headers.ce, 'hex')
  const kb = Buffer.from('ccTWaprX2aWmTIgA', 'utf8')
  let plain = ''
  for (let i = 0; i < rawCe.length; i++) plain += String.fromCharCode((rawCe[i] - kb[i % kb.length]) & 0xff)
  assert.equal(plain, 'uid=92230711069&deviceId=dev-uuid-1234')
})

test('reportMiguListenFreely：加密 cookie 无明文 uid 时接纳账号条目 uid', async () => {
  httpCalls.length = 0
  const encCookie = '2d6e2b17953cbd8f1f96e13b:6d5e9d2ad20ca586d050921dd105e467'
  const r = await rep.reportMiguListenFreely(encCookie, 30, '701000', '15681673881280437409108')
  assert.equal(r.ok, true)
  assert.equal(httpCalls.filter(c => c.url.includes('queryUserInfo')).length, 0)
  const reportCalls = httpCalls.filter(c => c.url.includes('listen-freely/report'))
  assert.equal(reportCalls.length, 1)
  const rawCe = Buffer.from(reportCalls[0].opts.headers.ce, 'hex')
  const kb = Buffer.from('ccTWaprX2aWmTIgA', 'utf8')
  let plain = ''
  for (let i = 0; i < rawCe.length; i++) plain += String.fromCharCode((rawCe[i] - kb[i % kb.length]) & 0xff)
  assert.equal(plain, 'uid=15681673881280437409108&deviceId=17c201edcad082b3')
})

test('reportMiguListenFreely：sceneId 非白名单直接拒绝，不打上游', async () => {
  httpCalls.length = 0
  await assert.rejects(() => rep.reportMiguListenFreely('userid=92230711069', 30, '999999'), /sceneId 不合法/)
  assert.equal(httpCalls.length, 0)
})

test('reportMiguListenFreely：上游返回非 000000 时 ok=false 且不抛错', async () => {
  reportStatusCode = 200
  reportRespBody = { code: '299999', info: '拒绝' }
  try {
    const r = await rep.reportMiguListenFreely('userid=92230711069', 30, '701000')
    assert.equal(r.ok, false)
    assert.equal(r.code, '299999')
  } finally {
    reportStatusCode = 200
    reportRespBody = { code: '000000', info: '操作成功', data: { sceneId: '701000', lightStatus: 'light' } }
  }
})
