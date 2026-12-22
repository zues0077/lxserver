/**
 * 网易云自动听歌：满级停 + 单账号差异化覆盖 —— 纯逻辑单测
 *
 * 全程不触发任何真实账号请求：用 Module._load 钩子拦截 ./http 与 ./store，
 * DATA_PATH 指临时目录。覆盖：
 *   - 满级停三分支：level=10 跳过、level=5 正常、查询失败 fail-open 放行
 *   - 同一轮里主号满级跳过不影响小号
 *   - 单账号停用听歌、差异化 dailyTarget、账号覆盖读取规范化
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-wy-overrides-test-'))
process.env.DATA_PATH = tmpDir

let mockLevelResponse: any = { data: { level: 5 } }
let mockThrowOnLevel = false
let weblogCalls = 0
const wyAccounts: Array<{ id: string; label: string; cookie: string; primary: boolean }> = []

const fakeHttp = {
  request: async (url: string) => {
    if (String(url).includes('/weapi/user/level')) {
      if (mockThrowOnLevel) throw new Error('mock level network error')
      return { body: mockLevelResponse }
    }
    if (String(url).includes('/eapi/feedback/weblog')) {
      weblogCalls++
      return { body: { code: 200 } }
    }
    if (String(url).includes('/song/enhance/player/url')) {
      return { body: { code: 200, data: [{ url: 'https://mock.example.com/song.mp3' }] } }
    }
    if (String(url).includes('/weapi/')) {
      return { body: { code: 200, result: { tracks: [{ id: 111 }, { id: 222 }, { id: 333 }] } } }
    }
    return { body: Buffer.alloc(0) }
  },
  withTimeout: async (p: Promise<any>) => await p,
}
const fakeStore = {
  getCookies: () => wyAccounts.map(a => ({ ...a })),
  getMusicAccountDataDir: () => tmpDir,
}

const fakeResolver = {
  resolve: async () => ({ ok: true, url: 'https://mock.example.com/song.mp3', quality: '128k', isVip: false, via: 'weapi', ext: '.mp3' }),
}

// 只拦截音乐账号目录下的 ./http 与 ./store
const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  if (parent?.filename?.includes('musicAccount') && request === './http') return fakeHttp
  if (parent?.filename?.includes('musicAccount') && request === './store') return fakeStore
  if (parent?.filename?.includes('musicAccount') && request === './resolvers/netease') return fakeResolver
  return origLoad.call(this, request, parent, isMain)
}

const listening = require('../src/server/musicAccount/neteaseListening')

function setConfig(cfg: Record<string, any>): void {
  ;(global as any).lx = { config: cfg }
}

function reset(): void {
  mockLevelResponse = { data: { level: 5 } }
  mockThrowOnLevel = false
  weblogCalls = 0
  for (const f of ['netease-listening-levels.json', 'netease-listening-ledger.json']) {
    try { fs.unlinkSync(path.join(tmpDir, f)) } catch { /* 不存在 */ }
  }
}

const BASE_CFG = {
  'musicAccount.netease.listeningEnabled': true,
  'musicAccount.netease.listeningDailyTarget': 1,
  'musicAccount.netease.listeningPlaySeconds': 30,
  'musicAccount.netease.listeningGapMinSeconds': 5,
  'musicAccount.netease.listeningGapMaxSeconds': 5,
}

test('满级停：level=10 跳过，level=5 正常，查询失败 fail-open 放行', async () => {
  reset()
  setConfig({ ...BASE_CFG })
  wyAccounts.splice(0, wyAccounts.length,
    { id: 'default', label: '主账号', cookie: 'MUSIC_U=aaa; __csrf=1111111111111111', primary: true })

  mockLevelResponse = { data: { level: 10 } }
  let r = await listening.runNeteaseListening({ force: true })
  assert.equal(r.accounts[0].skipped, true)
  assert.equal(r.accounts[0].reason, '账号已满级')
  assert.equal(weblogCalls, 0, '满级不应发任何播放上报')

  reset()
  setConfig({ ...BASE_CFG })
  mockLevelResponse = { data: { level: 5 } }
  r = await listening.runNeteaseListening({ force: true })
  assert.equal(r.accounts[0].skipped, undefined)
  assert.ok(weblogCalls >= 2, '未满级应发 startplay+play 双事件')

  reset()
  setConfig({ ...BASE_CFG })
  mockThrowOnLevel = true
  r = await listening.runNeteaseListening({ force: true })
  assert.equal(r.accounts[0].skipped, undefined, '等级查询失败必须 fail-open 照常跑')
  assert.ok(weblogCalls >= 2)
})

test('满级停按账号独立判定：主号满级跳过不影响小号', async () => {
  reset()
  setConfig({ ...BASE_CFG })
  wyAccounts.splice(0, wyAccounts.length,
    { id: 'default', label: '主账号', cookie: 'MUSIC_U=aaa; __csrf=1111111111111111', primary: true },
    { id: 'aabdd388b', label: '账号 2', cookie: 'MUSIC_U=bbb; __csrf=2222222222222222', primary: false },
  )
  // 缓存 key 是 accountKey(cookie) = csrf_<__csrf 前16位>
  const cache = {
    csrf_1111111111111111: { level: 10, at: Date.now() },
    csrf_2222222222222222: { level: 5, at: Date.now() },
  }
  fs.writeFileSync(path.join(tmpDir, 'netease-listening-levels.json'), JSON.stringify(cache))

  const r = await listening.runNeteaseListening({ force: true })
  assert.equal(r.accounts.length, 2)
  assert.equal(r.accounts[0].skipped, true, '主号满级应跳过')
  assert.equal(r.accounts[0].reason, '账号已满级')
  assert.equal(r.accounts[1].skipped, undefined, '小号未满级应照常播放')
  assert.ok(weblogCalls >= 2)
})

test('账号级覆盖：单独停听歌 + 差异化 dailyTarget', async () => {
  reset()
  setConfig({
    ...BASE_CFG,
    'musicAccount.netease.listeningDailyTarget': 20,
    'musicAccount.netease.accountOverrides': {
      default: { listeningEnabled: false },
      aabdd388b: { dailyTarget: 2 },
    },
  })
  wyAccounts.splice(0, wyAccounts.length,
    { id: 'default', label: '主账号', cookie: 'MUSIC_U=aaa; __csrf=1111111111111111', primary: true },
    { id: 'aabdd388b', label: '账号 2', cookie: 'MUSIC_U=bbb; __csrf=2222222222222222', primary: false },
  )
  const r = await listening.runNeteaseListening({ force: true })
  assert.equal(r.accounts[0].skipped, true, '主号已单独停用听歌')
  assert.equal(r.accounts[0].reason, '该账号已单独停用')
  assert.equal(r.accounts[1].skipped, undefined, '小号照常')
  assert.equal(r.accounts[1].played, 2, '小号用差异化配额 2 首而非全局 20 首')
})

test('getNeteaseAccountOverride：忽略无效字段、未设置返回空', () => {
  const saved = (global as any).lx
  try {
    setConfig({ 'musicAccount.netease.accountOverrides': {
      default: { listeningEnabled: false, dailyTarget: 999, benefitsEnabled: 'yes' },
    } })
    assert.equal(listening.getNeteaseAccountOverride('default').listeningEnabled, false)
    assert.equal(listening.getNeteaseAccountOverride('default').dailyTarget, 100)
    assert.equal(listening.getNeteaseAccountOverride('default').benefitsEnabled, undefined)
    assert.deepEqual(listening.getNeteaseAccountOverride('unknown'), {})
  } finally {
    ;(global as any).lx = saved
  }
})
