import { test } from 'node:test'
import assert from 'node:assert/strict'
import Module from 'node:module'

const calls: Array<{ url: string; opts: any }> = []
let rejectAt = 0
const fakeHttp = {
  request: async (url: string, opts?: any) => {
    calls.push({ url, opts })
    const u = new URL(url)
    const dur = Number(u.searchParams.get('duration') || 0)
    if (rejectAt && dur === rejectAt) return { statusCode: 200, body: { code: 200, data: { code: -1 } } }
    return { statusCode: 200, body: { code: 200, data: { code: 0, duration: dur } } }
  },
}
const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  if (parent?.filename?.includes('musicAccount') && (request === '../http' || request === './http')) return fakeHttp
  return origLoad.call(this, request, parent, isMain)
}

const mod = require('../src/server/musicAccount/resolvers/kuwoReport')
const COOKIE = 'userid=481289879; websid=123456789; sid=abcdef123456'

test('酷我时长上报：按 60s 分片，全部成功才返回 ok', async () => {
  calls.length = 0
  rejectAt = 0
  const r = await mod.reportKuwoListening(COOKIE, 125)
  assert.equal(r.ok, true)
  assert.equal(r.chunks, 3)
  assert.deepEqual(calls.map(c => Number(new URL(c.url).searchParams.get('duration'))), [60, 60, 5])
  assert.equal(new URL(calls[0].url).hostname, 'integralapi.kuwo.cn')
  assert.equal(calls[0].opts.headers.Host, 'integralapi.kuwo.cn')
})

test('酷我时长上报：任一片被拒即失败，不带 Cookie 不请求', async () => {
  calls.length = 0
  rejectAt = 5
  const r = await mod.reportKuwoListening(COOKIE, 125)
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'upstream_rejected')
  assert.equal(calls.length, 3)
  calls.length = 0
  const noCred = await mod.reportKuwoListening('userid=1', 30)
  assert.equal(noCred.ok, false)
  assert.equal(noCred.reason, 'no_app_session')
  assert.equal(calls.length, 0)
})
