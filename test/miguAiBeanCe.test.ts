/**
 * 咪咕 AI豆 ce 手机号归属 —— 纯逻辑单测
 *
 * 背景（2026-12-29 实测）：
 *   GET /act-jbzx/song-task/v2.0 按 ce 里的 msisdn 归集账号，uid / deviceId 不影响归属。
 *   原实现把 msisdn 兜底写死成主号手机号 18698096390，导致多账号时备号永远读成主号的数据。
 *
 * 守住三件事：
 *   1) 传入完整手机号（账号备注名）时 ce 用它；
 *   2) 拿不到手机号时**不写** msisdn 字段（实测按登录票据归属），绝不写死主号；
 *   3) 非 11 位手机号的备注（如「7266」尾号）不当作 msisdn。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Module from 'node:module'

const fakeHttp = {
  request: async () => ({ statusCode: 200, headers: {}, body: {} }),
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
  if (parent?.filename?.includes('musicAccount') && (request === './http' || request === '../http')) return fakeHttp
  return origLoad.call(this, request, parent, isMain)
}

const bean = require('../src/server/musicAccount/miguAiBean')

function cePlain(ceHex: string): string {
  const raw = Buffer.from(ceHex, 'hex')
  const kb = Buffer.from('ccTWaprX2aWmTIgA', 'utf8')
  let out = ''
  for (let i = 0; i < raw.length; i++) out += String.fromCharCode((raw[i] - kb[i % kb.length]) & 0xff)
  return out
}

test('phoneFromLabel：只认 11 位大陆手机号，备注成尾号 7266 不算', () => {
  assert.equal(bean.phoneFromLabel('18698096390'), '18698096390')
  assert.equal(bean.phoneFromLabel('186-9809-6390'), '18698096390')
  assert.equal(bean.phoneFromLabel('7266'), '')
  assert.equal(bean.phoneFromLabel('账号 2'), '')
  assert.equal(bean.phoneFromLabel(undefined), '')
})

test('cePlainOf：传入账号自己的手机号 → ce 里就是这个号', () => {
  const cookie = 'pacmtoken=P; migu-device-uuid=DEV1'
  const plain = cePlain(bean.buildMiguAiBeanCe(cookie, '92230711069', '18698096390'))
  assert.equal(plain, 'uid=92230711069&ip=192.168.1.177&msisdn=18698096390&deviceId=DEV1')
})

test('cePlainOf：拿不到手机号 → 省略 msisdn 字段，不写死主号 18698096390', () => {
  const cookie = 'pacmtoken=P; migu-device-uuid=DEV1'
  const plain = cePlain(bean.buildMiguAiBeanCe(cookie, '15681673881280437409108', '7266'))
  assert.equal(plain, 'uid=15681673881280437409108&ip=192.168.1.177&deviceId=DEV1')
  assert.ok(!plain.includes('18698096390'), '绝不能把主号手机号写进备号的 ce')
  assert.ok(!plain.includes('msisdn='), '拿不到手机号时不应带 msisdn')
})

test('cePlainOf：账号备注是完整手机号时优先用备注（Cookie 里没有 msisdn）', () => {
  const cookie = 'pacmtoken=P; migu-device-uuid=DEV1; phone=13900000000'
  const plain = cePlain(bean.buildMiguAiBeanCe(cookie, '92230711069', '18698096390'))
  assert.match(plain, /msisdn=18698096390/)
})
