/**
 * 咪咕每日签到两件套（T2 呢喃日签 + T3 AI豆签到）—— 纯逻辑单测
 *
 * 全程不发真实请求：Module._load 拦截 ./http、./store、./resolvers/migu、./miguAiBean。
 * 守住（对应 2026-12-30 接入口径）：
 *   - schedule 源当日成功即跳过（幂等闸），manual 强制重跑
 *   - T2 走 GET sign-reward（查询即签到）、T3 走 POST act-jbzx/sign 且带 activityId 头
 *   - Set-Cookie 下发新 pacmtoken → mergePacmToken + refreshCookie 续票写回
 *   - 单项失败不影响另一项（账本各自落条）
 *   - itemId 过滤：只跑指定账号
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-mg-signs-test-'))

type Call = { url: string; opts: any }
let calls: Call[] = []
/** 模拟平台是否在 Set-Cookie 下发新 pacmtoken */
let tokenGiven = ''
/** 让呢喃日签返回指定 isSign */
let ninanIsSign = 1
/** 让指定端点返回失败 */
let failUrl = ''

const MG_COOKIE = 'pacmtoken=TOKEN_OLD; migu-utoken-sessionid=S1'
const MAIN_COOKIE = 'pacmtoken=MAIN_OLD; migu-utoken-sessionid=S2'

const fakeHttp = {
  request: async (url: string, opts: any = {}) => {
    calls.push({ url: String(url), opts })
    const u = String(url)
    if (failUrl && u.includes(failUrl)) {
      return { statusCode: 500, headers: {}, body: { code: '500', info: 'boom' } }
    }
    const headers: any = {}
    if (tokenGiven) headers['set-cookie'] = `pacmtoken=${tokenGiven}; Path=/`
    if (u.includes('sign-reward')) {
      return { statusCode: 200, headers, body: { code: '000000', data: { isSign: ninanIsSign, continuousDays: 3, lottery: 1 } } }
    }
    if (u.includes('/act-jbzx/sign')) {
      return { statusCode: 200, headers, body: { code: '000000', info: 'success' } }
    }
    return { statusCode: 404, headers: {}, body: {} }
  },
  withTimeout: async (p: Promise<any>) => await p,
}

const fakeStore = {
  hasAccount: () => true,
  getCookie: () => MG_COOKIE,
  getCookieOf: (_id: string, itemId?: string) => itemId === 'mg-main' ? MAIN_COOKIE : MG_COOKIE,
  getCookies: () => [
    { id: 'mg-main', label: '18698096390', primary: true, uid: '92230711069', cookie: MAIN_COOKIE },
    { id: 'mg-backup', label: '18622747266', primary: false, uid: '15681673881280437409108', cookie: MG_COOKIE },
  ],
  refreshCookie: (id: string, cookie: string, itemId?: string) => {
    refreshed.push({ id, cookie, itemId })
    return { success: true }
  },
  getMusicAccountDataDir: () => tmpDir,
}
const refreshed: Array<{ id: string; cookie: string; itemId?: string }> = []

const fakeResolvers = {
  mergePacmToken: (cookie: string, token: string) =>
    token ? cookie.replace(/pacmtoken=[^;]*/, `pacmtoken=${token}`) : cookie,
  pickPacmTokenFromHeaders: (headers: any) => {
    const sc = headers?.['set-cookie']
    if (!sc) return ''
    return /pacmtoken=([^;]+)/.exec(String(sc))?.[1] || ''
  },
}

const fakeBean = {
  fetchMiguAiBeanTasks: async () => ({ ok: false, songTime: 0, aiBeanNum: 0, currentTaskId: '', allCompleted: false, tasks: [], uid: '' }),
  redeemMiguAiBean: async () => ({ ok: false }),
  phoneFromLabel: (label?: string) => /^1\d{10}$/.test(String(label || '').replace(/\D/g, '')) ? String(label).replace(/\D/g, '') : '',
}

const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  if (parent?.filename?.includes('musicAccount')) {
    if (request === './http' || request === '../http') return fakeHttp
    if (request === './store') return fakeStore
    if (request === './resolvers/migu' || request === '../resolvers/migu') return fakeResolvers
    if (request === './miguAiBean' || request === '../miguAiBean') return fakeBean
  }
  return origLoad.call(this, request, parent, isMain)
}

const mod = require('../src/server/musicAccount/miguAiBeanSchedule')
const LEDGER = () => path.join(tmpDir, 'migu-ai-bean-ledger.json')

function setConfig(): void {
  ;(global as any).lx = {
    config: {
      'musicAccount.mg.aiBean.enabled': true,
      'musicAccount.mg.aiBean.accountGapMinSeconds': 0,
      'musicAccount.mg.aiBean.accountGapMaxSeconds': 0,
    },
  }
}

function clearLedger(): void {
  try { fs.unlinkSync(LEDGER()) } catch { /* 没有就不用删 */ }
}

function reset(): void {
  calls = []
  refreshed.length = 0
  tokenGiven = ''
  ninanIsSign = 1
  failUrl = ''
  clearLedger()
  setConfig()
}

function dayEntries(): any[] {
  const led = JSON.parse(fs.readFileSync(LEDGER(), 'utf-8'))
  return Object.values(led.days)[0] !== undefined ? (Object.values(led.days)[0] as any).entries : []
}

test('契约-1 schedule 源：全部账号各打 T2+T3，T2 是 GET sign-reward、T3 是 POST act-jbzx/sign 且带 activityId', async () => {
  reset()
  const r = await mod.runMiguDailySigns({ source: 'schedule' })
  assert.equal(r.length, 2, '两个账号都跑')
  const gets = calls.filter(c => c.url.includes('sign-reward'))
  const posts = calls.filter(c => c.url.includes('/act-jbzx/sign'))
  assert.equal(gets.length, 2, 'T2 每账号一次 GET')
  assert.equal(posts.length, 2, 'T3 每账号一次 POST')
  assert.equal(gets[0].opts.method, 'get')
  assert.equal(posts[0].opts.method, 'post')
  assert.equal(posts[0].opts.headers.activityId, 'MAC_KF_CBH_JBZX')
  assert.equal(posts[0].opts.headers.channel, '0146921')
  assert.ok(String(gets[0].opts.headers.Cookie).includes('pacmtoken=MAIN_OLD'), '主号用自己的 Cookie')
  assert.ok(String(gets[1].opts.headers.Cookie).includes('pacmtoken=TOKEN_OLD'), '备号用自己的 Cookie')
  assert.ok(gets[0].opts.headers['location-data'], 'T2 带 location-data')
  const entries = dayEntries()
  assert.equal(entries.filter((e: any) => e.kind === 'sign-ninan' && e.ok).length, 2)
  assert.equal(entries.filter((e: any) => e.kind === 'sign-aibean' && e.ok).length, 2)
})

test('幂等-2 schedule 源当日成功后再跑：零请求，全部 already_done', async () => {
  reset()
  await mod.runMiguDailySigns({ source: 'schedule' })
  const first = calls.length
  assert.ok(first >= 4)
  const r2 = await mod.runMiguDailySigns({ source: 'schedule' })
  assert.equal(calls.length, first, '第二次零新增请求')
  for (const acc of r2) {
    for (const s of acc.results) {
      assert.equal(s.skipped, 'already_done')
      assert.equal(s.status, 'already')
    }
  }
})

test('幂等-3 manual 源强制重跑：即使当日已成功也发请求', async () => {
  reset()
  await mod.runMiguDailySigns({ source: 'schedule' })
  const first = calls.length
  await mod.runMiguDailySigns({ source: 'manual' })
  assert.equal(calls.length, first + 4, 'manual 再打 4 次（2 账号 × 2 签到）')
})

test('续票-4 Set-Cookie 下发新 pacmtoken → mergePacmToken + refreshCookie 按 itemId 写回', async () => {
  reset()
  tokenGiven = 'TOKEN_NEW'
  await mod.runMiguDailySigns({ source: 'schedule' })
  const hit = refreshed.find(r => r.itemId === 'mg-main')
  assert.ok(hit, '主号有续票写回')
  assert.ok(hit.cookie.includes('pacmtoken=TOKEN_NEW'), 'Cookie 已换成新票')
  assert.ok(hit.cookie.includes('migu-utoken-sessionid=S2'), '其余字段原样保留')
  assert.equal(hit.id, 'mg')
})

test('隔离-5 单项失败不影响另一项：呢喃 500 → AI豆照签，账本各自落条', async () => {
  reset()
  failUrl = 'sign-reward'
  const r = await mod.runMiguDailySigns({ source: 'schedule' })
  assert.equal(r.length, 2)
  for (const acc of r) {
    const ninan = acc.results.find(s => s.kind === 'sign-ninan')!
    const bean = acc.results.find(s => s.kind === 'sign-aibean')!
    assert.equal(ninan.ok, false, '呢喃失败')
    assert.equal(bean.ok, true, 'AI豆签到不受影响')
  }
  const entries = dayEntries()
  assert.equal(entries.filter((e: any) => e.kind === 'sign-ninan' && !e.ok).length, 2, '失败也落账')
  assert.equal(entries.filter((e: any) => e.kind === 'sign-aibean' && e.ok).length, 2)
})

test('过滤-6 itemId 只跑指定账号；失败账号次日（清账本后）schedule 会重试', async () => {
  reset()
  const r = await mod.runMiguDailySigns({ source: 'schedule', itemId: 'mg-main' })
  assert.equal(r.length, 1)
  assert.equal(r[0].itemId, 'mg-main')
  assert.equal(calls.length, 2, '只有主号的 T2+T3')
  // 清账本模拟次日：失败账号会被重试
  failUrl = 'sign-reward'
  await mod.runMiguDailySigns({ source: 'schedule' })
  const okNinan = dayEntries().filter((e: any) => e.kind === 'sign-ninan' && e.ok && e.itemId === 'mg-backup').length
  clearLedger()
  failUrl = ''
  await mod.runMiguDailySigns({ source: 'schedule' })
  const okNinan2 = dayEntries().filter((e: any) => e.kind === 'sign-ninan' && e.ok).length
  assert.equal(okNinan, 0, '失败当日不记成功（备号视角）')
  assert.equal(okNinan2, 2, '次日清账后重试成功')
})
