/**
 * 网易云福利：听歌得云贝 / 红心会员单曲 / VIP 成长任务 —— 纯逻辑单测
 *
 * 全程不触发任何真实账号请求：用 Module._load 钩子拦截 ./http、./store 与 weapi 加密模块，
 * DATA_PATH 指临时目录。覆盖：
 *   - 听歌得云贝：已听满 10 首直接收手（不发 create）；关闭开关直接跳过
 *   - 红心会员单曲：任务已完成不红心；like 吃 -460 立刻停手不重试、不取消红心
 *   - VIP 成长任务：只提交实测有效的两个页面接口，并回读 9 条任务进度
 *   - 源码契约：红心必须走 /weapi/song/like（/api/song/like 会吃 -460）且红心后取消
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-wy-benefits-test-'))
process.env.DATA_PATH = tmpDir

type Call = { url: string; payload: any }
let calls: Call[] = []
let mockByPath: Record<string, (payload: any) => any> = {}
const wyAccounts: Array<{ id: string; label: string; cookie: string; primary: boolean }> = []

const fakeHttp = {
  request: async (url: string, opts: any) => {
    const key = Object.keys(mockByPath).find(k => String(url).includes(k))
    let payload: any = {}
    try { payload = JSON.parse(opts?.form || '{}') } catch { /* 表单字符串，忽略 */ }
    calls.push({ url: String(url), payload })
    if (key) return { body: mockByPath[key](payload) }
    return { body: { code: 200 } }
  },
  withTimeout: async (p: Promise<any>) => await p,
}
const fakeStore = {
  getCookies: () => wyAccounts.map(a => ({ ...a })),
  getMusicAccountDataDir: () => tmpDir,
}
const fakeCrypto = { weapi: () => ({ params: 'p', encSecKey: 'k' }), eapi: () => ({ params: 'p' }) }

const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  if (parent?.filename?.includes('musicAccount')) {
    if (request === './http') return fakeHttp
    if (request === './store') return fakeStore
    if (request.includes('wy/utils/crypto')) return fakeCrypto
  }
  return origLoad.call(this, request, parent, isMain)
}

const benefits = require('../src/server/musicAccount/neteaseBenefits')

const BASE_CFG: Record<string, any> = {
  'musicAccount.netease.benefitsEnabled': true,
  'musicAccount.netease.yunbeiListenEnabled': false,
  'musicAccount.netease.vipHeartEnabled': false,
  'musicAccount.netease.startHour': 8,
  'musicAccount.netease.gapMinSeconds': 60,
  'musicAccount.netease.gapMaxSeconds': 600,
}

function setConfig(extra: Record<string, any> = {}): void {
  ;(global as any).lx = { config: { ...BASE_CFG, ...extra } }
}

function reset(): void {
  calls = []
  mockByPath = {}
  wyAccounts.splice(0, wyAccounts.length,
    { id: 'default', label: '主账号', cookie: 'MUSIC_U=aaa; __csrf=1111111111111111', primary: true })
  for (const f of fs.readdirSync(tmpDir)) {
    try { fs.unlinkSync(path.join(tmpDir, f)) } catch { /* 忽略 */ }
  }
}

test('配置默认值：听歌得云贝与红心会员单曲默认开启，等待 31 秒', () => {
  setConfig({ 'musicAccount.netease.yunbeiListenEnabled': undefined, 'musicAccount.netease.vipHeartEnabled': undefined })
  ;(global as any).lx.config = {}
  const cfg = benefits.getNeteaseBenefitsConfig()
  assert.equal(cfg.yunbeiListenEnabled, true)
  assert.equal(cfg.vipHeartEnabled, true)
  assert.equal(cfg.yunbeiListenWaitSeconds, 31)
})

test('听歌得云贝：今日已听满 10 首直接收手，不发 create', async () => {
  reset()
  setConfig({ 'musicAccount.netease.yunbeiListenEnabled': true })
  mockByPath = {
    '/weapi/ad/power/yunbei/distribution/list': () => ({ code: 200, data: { times: 10, amount: 1500, singleAmount: 150 } }),
  }
  const r = await benefits.runNeteaseBenefits({ force: true })
  const msg = r.accounts[0].results['听歌得云贝']
  assert.match(msg, /今日已听满 10\/10/)
  assert.ok(!calls.some(c => c.url.includes('/distribution/create')), '已听满不得再领')
  assert.ok(!calls.some(c => c.url.includes('/distribution/recommend/song')), '已听满不得再取歌')
})

test('听歌得云贝：开关关闭直接跳过，不发任何请求', async () => {
  reset()
  setConfig()
  const r = await benefits.runNeteaseBenefits({ force: true })
  assert.equal(r.accounts[0].results['听歌得云贝'], '已关闭')
  assert.ok(!calls.some(c => c.url.includes('yunbei/distribution')))
})

test('红心会员单曲：任务已完成不红心、不取消', async () => {
  reset()
  setConfig({ 'musicAccount.netease.vipHeartEnabled': true })
  mockByPath = {
    '/weapi/w/nuser/account/get': () => ({ code: 200, account: { id: 3105002 } }),
    '/weapi/middle/vip/mission/user/progress/list': () => ({
      code: 200,
      data: [{ missionStatus: 100, progressRate: 3, totalCompleteNum: 3, basicMissionDTO: { missionId: 5045011, name: '红心3首会员单曲' } }],
    }),
  }
  const r = await benefits.runNeteaseBenefits({ force: true })
  assert.match(r.accounts[0].results['红心会员单曲'], /今日已完成 3\/3/)
  assert.ok(!calls.some(c => c.url.includes('song/like')), '已完成不得再红心')
})

test('红心会员单曲：like 吃 -460 立刻停手，不重试也不再取消红心', async () => {
  reset()
  setConfig({ 'musicAccount.netease.vipHeartEnabled': true })
  mockByPath = {
    '/weapi/w/nuser/account/get': () => ({ code: 200, account: { id: 3105002 } }),
    '/weapi/middle/vip/mission/user/progress/list': () => ({
      code: 200,
      data: [{ missionStatus: 50, progressRate: 1, totalCompleteNum: 3, basicMissionDTO: { missionId: 5045011, name: '红心3首会员单曲' } }],
    }),
    '/weapi/v1/discovery/recommend/songs': () => ({
      code: 200,
      data: { dailySongs: [{ id: 1355147933, name: 'bad guy', fee: 1 }, { id: 1960672634, name: '只喝香槟', fee: 1 }] },
    }),
    '/weapi/song/like': () => ({ code: -460, message: '检测到您的网络环境存在风险，请稍后再试' }),
  }
  const r = await benefits.runNeteaseBenefits({ force: true })
  assert.match(r.accounts[0].results['红心会员单曲'], /红心失败 code=-460/)
  const likes = calls.filter(c => c.url.includes('song/like') && c.url.includes('/weapi/'))
  assert.equal(likes.length, 1, '吃风控后必须立刻停手，只发过一次 like')
})

test('VIP 成长任务：只提交实测有效的页面接口并回读进度', async () => {
  reset()
  setConfig()
  mockByPath = {
    '/weapi/vipnewcenter/app/level/task/handle': () => ({ code: 200, data: true }),
    '/weapi/vipnewcenter/app/level/task/external': () => ({ code: 200, data: { code: 200, data: true } }),
    '/weapi/w/nuser/account/get': () => ({ code: 200, account: { id: 3105002 } }),
    '/weapi/middle/vip/mission/user/progress/list': () => ({
      code: 200,
      data: [
        { missionStatus: 100, progressRate: 3, totalCompleteNum: 3, basicMissionDTO: { missionId: 5045011, name: '红心3首会员单曲' } },
        { missionStatus: 50, progressRate: 0, totalCompleteNum: 1, basicMissionDTO: { missionId: 9155501, name: '设置开机启动图' } },
      ],
    }),
  }
  const r = await benefits.runNeteaseBenefits({ force: true })
  const msg = r.accounts[0].results['VIP成长任务']
  assert.match(msg, /VIP 任务 1\/2 完成/)
  assert.match(msg, /未完成：设置开机启动图\(0\/1\)/)
  const handles = calls.filter(c => c.url.includes('/level/task/handle'))
  assert.equal(handles.length, 1, 'handle 只发一次（只认 vip_growth_page_view）')
})

test('源码契约：红心走 /weapi/song/like 且红心后立刻取消；等待默认 ≥30 秒', () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src/server/musicAccount/neteaseBenefits.ts'), 'utf-8')
  const heart = src.slice(src.indexOf('async function taskVipHeart'), src.indexOf('async function taskVipMissions'))
  assert.ok(heart.includes("'/weapi/song/like'"), '红心必须走 /weapi/song/like（/api/song/like 会吃 -460）')
  assert.ok(!heart.includes("'/api/song/like'"), '不得使用 /api/song/like')
  assert.ok(/like:\s*false/.test(heart), '红心完必须取消红心，不污染账号红心列表')
  assert.ok(/like:\s*true/.test(heart))
  const listen = src.slice(src.indexOf('async function taskYunbeiListen'), src.indexOf('async function taskVipHeart'))
  assert.ok(listen.includes('/weapi/ad/power/yunbei/distribution/create'))
  assert.ok(/dailyLimit\s*=\s*10/.test(listen), '每日上限 10 首')
  assert.ok(/singleAmount/.test(listen), '云贝数额必须读接口返回的 singleAmount，不写死')
})
