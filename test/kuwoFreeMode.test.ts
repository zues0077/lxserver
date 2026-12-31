/**
 * 酷我免费畅听：闸门 + 账本限频 —— 纯逻辑单测
 *
 * 全程不发真实请求：用 Module._load 钩子拦截 ./http 与 ./store，DATA_PATH 指临时目录。
 * 覆盖（对应 2026-12-28 定稿的三条规则）：
 *   - 闸门：读 info 看到还有免费时长 → 直接停（skipped:'has_time'），不发写请求
 *   - 闸门：没有时长 → 领一次，账本落盘，gainedMinutes=30
 *   - dailyMax：0 = 不限；手填 1 时第二次被 daily_max 挡住
 *   - minGapSeconds：领完立刻再调被 min_gap 挡住
 *   - 账本跨重启：文件里记着今天的次数，重读仍然拦截
 *   - 总开关关：非 manual 来源直接 disabled
 *   - 端点契约：写 freemium 走 freemium/h5/switches（无签）；写 freeMode 走 freeMode/h5/switches
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-kw-freemode-test-'))
process.env.DATA_PATH = tmpDir

type Call = { url: string; opts: any }
let calls: Call[] = []
/** 让 info 读出不同的 endTime：null = 没有时长 */
let infoEndTime: number | null = null
let infoDayRemain = 20
let claimGain = 30
let claimEndTime = 0

const fakeHttp = {
  request: async (url: string, opts: any = {}) => {
    calls.push({ url: String(url), opts })
    const u = String(url)
    if (u.includes('/freemium/info')) {
      return {
        statusCode: 200,
        body: {
          code: 200,
          data: {
            status: infoEndTime ? 1 : 0,
            endTime: infoEndTime || 0,
            remainCount: 999999,
            monthOpenTotal: 0,
            singleTime: 30,
          },
        },
      }
    }
    if (u.includes('/freeMode/info')) {
      return {
        statusCode: 200,
        body: {
          code: 200,
          data: {
            status: infoEndTime ? 1 : 0,
            endTime: infoEndTime || 0,
            singleTime: 30,
            dayLimit: 50,
            dayRemain: infoDayRemain,
            dayUseTotal: 0,
            useCount: 0,
            monthOpenTotal: 0,
          },
        },
      }
    }
    if (u.includes('/freemium/h5/switches') || u.includes('/freeMode/h5/switches')) {
      return {
        statusCode: 200,
        body: { code: 200, msg: 'success', data: { singleTime: claimGain, endTime: claimEndTime || Date.now() + 30 * 60 * 1000, dayRemain: infoDayRemain - 1 } },
      }
    }
    return { statusCode: 404, body: {} }
  },
  withTimeout: async (p: Promise<any>) => await p,
  parseCookie: (cookie: string) => {
    const out: Record<string, string> = {}
    for (const part of String(cookie || '').split(';')) {
      const i = part.indexOf('=')
      if (i <= 0) continue
      out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
    }
    return out
  },
}

const KW_COOKIE = 'userid=481289879; websid=123456789; kw_token=abc'
const KW_BACKUP_COOKIE = 'userid=2418283; websid=987654321; kw_token=def'
let hasAccount = true
const fakeStore = {
  hasAccount: () => hasAccount,
  getCookie: () => KW_COOKIE,
  getCookieOf: (_id: string, itemId?: string) => itemId === 'kw-backup' ? KW_BACKUP_COOKIE : KW_COOKIE,
  listAccountItems: () => [
    { id: 'kw-main', label: '主号', configured: true, primary: true },
    { id: 'kw-backup', label: '备号', configured: true, primary: false },
  ],
  getMusicAccountDataDir: () => tmpDir,
}

const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  if (parent?.filename?.includes('musicAccount')) {
    if (request === './http' || request === '../http') return fakeHttp
    if (request === './store') return fakeStore
  }
  return origLoad.call(this, request, parent, isMain)
}

const mod = require('../src/server/musicAccount/kuwoFreeMode')
const LEDGER = () => path.join(tmpDir, 'kuwo-free-mode-ledger.json')

function setConfig(extra: Record<string, any> = {}): void {
  ;(global as any).lx = {
    config: {
      'musicAccount.kw.freeMode.enabled': true,
      'musicAccount.kw.freeMode.lane': 'freemium',
      'musicAccount.kw.freeMode.mode': 'ondemand',
      'musicAccount.kw.freeMode.dailyMax': 0,
      'musicAccount.kw.freeMode.minGapSeconds': 60,
      'musicAccount.kw.freeMode.targetHours': 0,
      'musicAccount.kw.freeMode.startHour': 0,
      ...extra,
    },
  }
}

function clearLedger(): void {
  try { fs.unlinkSync(LEDGER()) } catch { /* 没有就不用删 */ }
}

function reset(): void {
  calls = []
  infoEndTime = null
  infoDayRemain = 20
  claimGain = 30
  claimEndTime = 0
  hasAccount = true
  clearLedger()
  setConfig()
}

test('闸门-1 还有免费时长 → 直接停，不发写请求', async () => {
  reset()
  infoEndTime = Date.now() + 30 * 60 * 1000
  const r = await mod.claimKuwoFreeMode({ source: 'manual' })
  assert.equal(r.ok, false)
  assert.equal(r.skipped, 'has_time')
  const writes = calls.filter(c => c.url.includes('switches'))
  assert.equal(writes.length, 0, '有免费时长时绝不能再打 switches')
  assert.equal(fs.existsSync(LEDGER()), false, '跳过不落账，不占今日次数')
})

test('闸门-2 没有时长 → 领一次 30 分钟，账本落盘', async () => {
  reset()
  const r = await mod.claimKuwoFreeMode({ source: 'manual' })
  assert.equal(r.ok, true)
  assert.equal(r.gainedMinutes, 30)
  const writes = calls.filter(c => c.url.includes('switches'))
  assert.equal(writes.length, 1)
  assert.ok(writes[0].url.includes('/freemium/h5/switches'), '默认 lane=freemium 写 freemium/h5/switches')
  assert.ok(writes[0].url.includes('reqId='), 'freemium 写端点要带 reqId')
  assert.equal(writes[0].opts.method, 'post')
  assert.equal(writes[0].opts.json.loginUid, 481289879)
  assert.equal(writes[0].opts.json.status, 1)
  const led = JSON.parse(fs.readFileSync(LEDGER(), 'utf-8'))
  const day = Object.values(led.days)[0] as any
  assert.equal(day.entries.length, 1)
  assert.equal(day.entries[0].gainedMinutes, 30)
  assert.equal(day.entries[0].source, 'manual')
})

test('上限-3 dailyMax=0 不限：连领 3 次都成功（只受 minGap 之外的闸管）', async () => {
  reset()
  setConfig({ 'musicAccount.kw.freeMode.minGapSeconds': 5 })
  for (let i = 0; i < 3; i++) {
    // 每次领完把 endTime 清掉，模拟「又没时长了」
    infoEndTime = null
    const r = await mod.claimKuwoFreeMode({ source: 'manual' })
    assert.equal(r.ok, true, `第 ${i + 1} 次应成功`)
    // 手工把账本里的时间戳往前挪，绕开 minGap
    const led = JSON.parse(fs.readFileSync(LEDGER(), 'utf-8'))
    const key = Object.keys(led.days)[0]
    led.days[key].entries.forEach((e: any) => { e.at = Date.now() - 10_000 })
    fs.writeFileSync(LEDGER(), JSON.stringify(led))
  }
  const led = JSON.parse(fs.readFileSync(LEDGER(), 'utf-8'))
  assert.equal(Object.values(led.days)[0].entries.length, 3)
})

test('上限-4 dailyMax=1：第二次被 daily_max 挡住', async () => {
  reset()
  setConfig({ 'musicAccount.kw.freeMode.dailyMax': 1, 'musicAccount.kw.freeMode.minGapSeconds': 5 })
  infoEndTime = null
  const a = await mod.claimKuwoFreeMode({ source: 'manual' })
  assert.equal(a.ok, true)
  const b = await mod.claimKuwoFreeMode({ source: 'manual' })
  assert.equal(b.ok, false)
  assert.equal(b.skipped, 'daily_max')
})

test('间隔-5 领完立刻再调 → min_gap 挡住（不读 info、不写 switches）', async () => {
  reset()
  infoEndTime = null
  const a = await mod.claimKuwoFreeMode({ source: 'manual' })
  assert.equal(a.ok, true)
  calls = []
  const b = await mod.claimKuwoFreeMode({ source: 'manual' })
  assert.equal(b.ok, false)
  assert.equal(b.skipped, 'min_gap')
  assert.equal(calls.length, 0, '被本地闸挡住时不该再打平台')
})

test('账本-6 账本文件里今天的次数重启后仍生效（不是内存 Map）', async () => {
  reset()
  setConfig({ 'musicAccount.kw.freeMode.dailyMax': 1 })
  // 用本地时区算今天的 key（模块内部用本地时区）
  const now = new Date()
  const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  fs.writeFileSync(LEDGER(), JSON.stringify({
    version: 1,
    days: {
      [key]: {
        date: key,
        entries: [{ at: Date.now() - 3600_000, lane: 'freemium', source: 'ondemand', ok: true, gainedMinutes: 30, endTime: 0 }],
        updatedAt: Date.now(),
      },
    },
  }))
  const r = await mod.claimKuwoFreeMode({ source: 'manual' })
  assert.equal(r.skipped, 'daily_max')
})

test('开关-7 enabled=false 时非 manual 来源直接 disabled（按需触发不该偷偷领）', async () => {
  reset()
  setConfig({ 'musicAccount.kw.freeMode.enabled': false })
  const r = await mod.claimKuwoFreeMode({ source: 'ondemand' })
  assert.equal(r.ok, false)
  assert.equal(r.skipped, 'disabled')
  assert.equal(calls.length, 0)
})

test('lane-8 lane=cyp 时读 /freeMode/info 写 /freeMode/h5/switches（无签）', async () => {
  reset()
  setConfig({ 'musicAccount.kw.freeMode.lane': 'cyp' })
  infoEndTime = null
  const r = await mod.claimKuwoFreeMode({ source: 'manual' })
  assert.equal(r.ok, true)
  const info = calls.find(c => c.url.includes('/freeMode/info'))
  assert.ok(info, '应读 freeMode/info')
  assert.ok(info!.url.includes('srcType=cyp'))
  const w = calls.find(c => c.url.includes('/freeMode/h5/switches'))
  assert.ok(w, '应写 freeMode/h5/switches')
  assert.ok(w!.url.includes('srcType=cyp'))
  assert.ok(!w!.url.includes('kw_sign'), 'h5 写入口不带签名')
})

test('纯函数-9 shouldClaimByTime：endTime 在未来 → false；过期/0 → true', () => {
  const now = 1_700_000_000_000
  assert.equal(mod.shouldClaimByTime(now + 20 * 60 * 1000, now), false)
  assert.equal(mod.shouldClaimByTime(now + 2 * 60 * 1000, now), false)
  assert.equal(mod.shouldClaimByTime(now - 1000, now), true)
  assert.equal(mod.shouldClaimByTime(0, now), true)
  // 60 秒余量内算「快没了」，允许补
  assert.equal(mod.shouldClaimByTime(now + 30_000, now), true)
})

test('按需-10 maybeClaimKuwoFreeModeOnDemand：只对 kw 生效，且模式不含 ondemand 不动', async () => {
  reset()
  setConfig({ 'musicAccount.kw.freeMode.mode': 'schedule' })
  mod.maybeClaimKuwoFreeModeOnDemand('kw')
  await new Promise(r => setTimeout(r, 20))
  assert.equal(calls.length, 0, 'mode=schedule 时按需路径不该动')

  reset()
  mod.maybeClaimKuwoFreeModeOnDemand('wy')
  await new Promise(r => setTimeout(r, 20))
  assert.equal(calls.length, 0, '别的平台不该触发')

  reset()
  infoEndTime = null
  mod.maybeClaimKuwoFreeModeOnDemand('kw')
  await new Promise(r => setTimeout(r, 60))
  assert.ok(calls.some(c => c.url.includes('switches')), 'kw + ondemand + 没有时长 → 应领一次')
})

test('按uid拆账本-9 主号领过不影响备号今日计次与限频', async () => {
  reset()
  setConfig({ 'musicAccount.kw.freeMode.dailyMax': 1, 'musicAccount.kw.freeMode.minGapSeconds': 5 })
  infoEndTime = null
  const main = await mod.claimKuwoFreeMode({ source: 'manual', itemId: 'kw-main' })
  assert.equal(main.ok, true)
  const led = JSON.parse(fs.readFileSync(LEDGER(), 'utf-8'))
  const day = Object.values(led.days)[0] as any
  assert.equal(day.entries.length, 1)
  assert.equal(day.entries[0].uid, '481289879')
  assert.equal(day.entries[0].itemId, 'kw-main')
  // 备号同日首次领取应成功（主号的 dailyMax 不串到备号）
  const backup = await mod.claimKuwoFreeMode({ source: 'manual', itemId: 'kw-backup' })
  assert.equal(backup.ok, true)
  const led2 = JSON.parse(fs.readFileSync(LEDGER(), 'utf-8'))
  const day2 = Object.values(led2.days)[0] as any
  assert.equal(day2.entries.length, 2)
  assert.equal(day2.entries[1].uid, '2418283')
  assert.equal(day2.entries[1].itemId, 'kw-backup')
  // 备号第二次触发 daily_max（主号已领不影响备号计数）
  const again = await mod.claimKuwoFreeMode({ source: 'manual', itemId: 'kw-backup' })
  assert.equal(again.skipped, 'daily_max')
  const rep = mod.getKuwoFreeModeReport()
  assert.equal(rep.today.count, 2)
  assert.equal(rep.byUid['481289879'].count, 1)
  assert.equal(rep.byUid['2418283'].count, 1)
})

test('权限闸-11 剩余 > minRemainHours → has_permission，skipHasTimeGate 也绕不过', async () => {
  reset()
  setConfig({ 'musicAccount.kw.freeMode.minRemainHours': 20 })
  infoEndTime = Date.now() + 25 * 3600_000
  const r = await mod.claimKuwoFreeMode({ source: 'schedule', skipHasTimeGate: true })
  assert.equal(r.ok, false)
  assert.equal(r.skipped, 'has_permission')
  assert.equal(calls.filter(c => c.url.includes('switches')).length, 0)
})

test('连领-12 skipHasTimeGate 只跳过 has_time，权限闸与账本闸照走', async () => {
  reset()
  setConfig({ 'musicAccount.kw.freeMode.minRemainHours': 20, 'musicAccount.kw.freeMode.minGapSeconds': 5 })
  infoEndTime = Date.now() + 30 * 60_000
  const a = await mod.claimKuwoFreeMode({ source: 'schedule', hasPermissionGate: false, skipHasTimeGate: true })
  assert.equal(a.ok, true, '剩余 30min < 20h，连领第 2+ 次应放行')
  const b = await mod.claimKuwoFreeMode({ source: 'schedule', skipHasTimeGate: true })
  assert.equal(b.skipped, 'min_gap', '账本间隔闸不能被跳过')
  const led = JSON.parse(fs.readFileSync(LEDGER(), 'utf-8'))
  const day = Object.values(led.days)[0] as any
  day.entries.forEach((e: any) => { e.at = Date.now() - 10_000 })
  fs.writeFileSync(LEDGER(), JSON.stringify(led))
  infoEndTime = Date.now() + 25 * 3600_000
  const c = await mod.claimKuwoFreeMode({ source: 'schedule', skipHasTimeGate: true })
  assert.equal(c.skipped, 'has_permission', '连领也不能绕过权限时效闸')
})
