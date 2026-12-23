/**
 * 播放层听歌时长上报（playbackReport.ts）—— 纯逻辑单测
 *
 * 全程不发真实请求：用 Module._load 钩子把 musicAccount 目录下的 ./http 与 ./store 换成假实现，
 * DATA_PATH 指向临时目录。覆盖：
 *   - 默认配置：enabled 默认开、sources 只有 wy、阈值 30
 *   - 判定链：sourceId 必须 === account:wy；extra: 通道、local-cache、account:tx 都不算
 *   - 秒数夹取：<30 拒、>durationSec 夹到 durationSec、>600 夹到 600
 *   - 限流：同歌冷却（并发两次只成功一次）、单账号日上限、熔断
 *   - 账本隔离：只写 netease-playback-report-ledger.json，绝不碰 netease-listening-ledger.json
 *   - 日志不含 cookie
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-playback-report-test-'))
process.env.DATA_PATH = tmpDir

let weblogOk = true
let weblogCalls = 0
const wyAccounts: Array<{ id: string; label: string; cookie: string; primary: boolean }> = []

const fakeHttp = {
  request: async (url: string) => {
    if (String(url).includes('/eapi/feedback/weblog')) {
      weblogCalls++
      return { body: weblogOk ? { code: 200 } : { code: 500 } }
    }
    if (String(url).includes('/song/enhance/player/url')) {
      return { body: { code: 200, data: [{ url: 'https://mock.example.com/song.mp3' }] } }
    }
    return { body: Buffer.alloc(0) }
  },
  withTimeout: async (p: Promise<any>) => await p,
}
const fakeStore = {
  getCookies: (id: string) => id === 'wy' ? wyAccounts.map(a => ({ ...a })) : [],
  getMusicAccountDataDir: () => tmpDir,
}
const fakeResolver = {
  resolve: async () => ({ ok: true, url: 'https://mock.example.com/song.mp3', quality: '128k', isVip: false, via: 'weapi', ext: '.mp3' }),
}

const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  if (parent?.filename?.includes('musicAccount') && request === './http') return fakeHttp
  if (parent?.filename?.includes('musicAccount') && request === './store') return fakeStore
  if (parent?.filename?.includes('musicAccount') && request === './resolvers/netease') return fakeResolver
  return origLoad.call(this, request, parent, isMain)
}

const report = require('../src/server/musicAccount/playbackReport')

const LEDGER = () => path.join(tmpDir, 'netease-playback-report-ledger.json')
const LISTEN_LEDGER = () => path.join(tmpDir, 'netease-listening-ledger.json')

function setConfig(cfg: Record<string, any>): void {
  ;(global as any).lx = { config: cfg }
}

function reset(): void {
  weblogOk = true
  weblogCalls = 0
  wyAccounts.splice(0, wyAccounts.length)
  for (const f of [LEDGER(), LISTEN_LEDGER(), path.join(tmpDir, 'netease-listening-devices.json')]) {
    try { fs.unlinkSync(f) } catch { /* 不存在 */ }
  }
  // 清掉模块内的进程内限流状态：重新 require 一份干净模块
  for (const k of Object.keys(require.cache)) {
    if (k.includes('playbackReport') || k.includes('neteaseListening')) delete require.cache[k]
  }
}

const BASE_CFG = {
  'musicAccount.enabled': true,
  'musicAccount.playbackReport.enabled': true,
}

const BASE_INPUT = {
  source: 'wy',
  sourceId: 'account:wy',
  songId: '123456',
  playedSeconds: 45,
  durationSec: 240,
  playlistId: '0',
  username: 'admin',
}

test('默认配置：enabled 默认开、sources 只开 wy、阈值 30', () => {
  setConfig({})
  const m = require('../src/server/musicAccount/playbackReport')
  const cfg = m.getPlaybackReportConfig()
  assert.equal(cfg.enabled, true, 'playbackReport.enabled 默认必须为 true')
  assert.equal(cfg.sources.wy, true)
  assert.equal(cfg.minSeconds, 30)
  assert.equal(cfg.dailyLimit, 200)
})

test('判定链：非账号取链一律拒绝', async () => {
  reset()
  setConfig({ ...BASE_CFG })
  const m = require('../src/server/musicAccount/playbackReport')
  wyAccounts.push({ id: 'default', label: '主账号', cookie: 'MUSIC_U=secret-cookie; __csrf=1111111111111111', primary: true })

  const cases: Array<[string, any, string]> = [
    ['extra 通道', { sourceId: 'extra:wy' }, 'not_account_channel'],
    ['本地缓存', { sourceId: 'local-cache' }, 'not_account_channel'],
    ['别的平台的账号通道', { sourceId: 'account:tx' }, 'not_account_channel'],
    ['空 sourceId', { sourceId: '' }, 'not_account_channel'],
    ['songId 不是数字', { songId: 'abc' }, 'bad_song_id'],
    ['太短', { playedSeconds: 5 }, 'too_short'],
    ['平台开关关', { source: 'tx', sourceId: 'account:tx' }, 'source_off'],
  ]
  for (const [name, patch, want] of cases) {
    const r = await m.reportPlayback({ ...BASE_INPUT, ...patch })
    assert.equal(r.reported, false, `${name} 不应上报`)
    assert.equal(r.reason, want, `${name} 的 reason`)
  }
  assert.equal(weblogCalls, 0, '被拒的情况不应发任何 weblog 请求')

  // 总开关关
  setConfig({ ...BASE_CFG, 'musicAccount.playbackReport.enabled': false })
  assert.equal((await m.reportPlayback({ ...BASE_INPUT })).reason, 'switch_off')
  // 账号通道总开关关
  setConfig({ ...BASE_CFG, 'musicAccount.enabled': false })
  assert.equal((await m.reportPlayback({ ...BASE_INPUT })).reason, 'account_channel_off')
  // 无账号
  reset(); setConfig({ ...BASE_CFG })
  const m2 = require('../src/server/musicAccount/playbackReport')
  assert.equal((await m2.reportPlayback({ ...BASE_INPUT })).reason, 'no_account')
})

test('秒数夹取：≥30 才收、不超过 durationSec、不超过 600', () => {
  setConfig({})
  const m = require('../src/server/musicAccount/playbackReport')
  assert.deepEqual(m.clampReportSeconds(29, 240, 30), { ok: false, seconds: 29 })
  assert.deepEqual(m.clampReportSeconds(45, 240, 30), { ok: true, seconds: 45 })
  assert.deepEqual(m.clampReportSeconds(500, 120, 30), { ok: true, seconds: 125 }, '超出时长时夹到 duration+5 容差')
  assert.deepEqual(m.clampReportSeconds(2000, 3600, 30), { ok: true, seconds: 600 }, '单次最多 600 秒')
  assert.deepEqual(m.clampReportSeconds('abc', 240, 30), { ok: false, seconds: 0 })
})

test('成功上报：只写独立账本，不碰自动听歌账本，日志不含 cookie', async () => {
  reset()
  setConfig({ ...BASE_CFG })
  const m = require('../src/server/musicAccount/playbackReport')
  wyAccounts.push({ id: 'default', label: '主账号', cookie: 'MUSIC_U=secret-cookie; __csrf=1111111111111111', primary: true })

  const logs: string[] = []
  const origLog = console.log
  console.log = (...args: any[]) => { logs.push(args.map(String).join(' ')) }
  let r: any
  try {
    r = await m.reportPlayback({ ...BASE_INPUT })
  } finally {
    console.log = origLog
  }
  assert.equal(r.reported, true, JSON.stringify(r))
  assert.equal(r.seconds, 45)
  assert.ok(weblogCalls >= 2, '应发 startplay + play 双事件')
  assert.ok(fs.existsSync(LEDGER()), '独立账本应落盘')
  assert.ok(!fs.existsSync(LISTEN_LEDGER()), '绝不能写 netease-listening-ledger.json')
  const led = JSON.parse(fs.readFileSync(LEDGER(), 'utf-8'))
  const day = Object.values(led.days)[0] as any
  assert.equal(day.accounts[0].id, 'default')
  assert.equal(day.accounts[0].count, 1)
  assert.ok(day.accounts[0].songAt['123456'] > 0)
  const text = fs.readFileSync(LEDGER(), 'utf-8') + logs.join('\n')
  assert.ok(!text.includes('secret-cookie'), '账本与日志都绝不能出现 cookie')
})

test('同歌冷却：同账号同一首第二次被去重', async () => {
  reset()
  setConfig({ ...BASE_CFG })
  const m = require('../src/server/musicAccount/playbackReport')
  wyAccounts.push({ id: 'default', label: '主账号', cookie: 'MUSIC_U=aaa; __csrf=1111111111111111', primary: true })
  const first = await m.reportPlayback({ ...BASE_INPUT })
  assert.equal(first.reported, true)
  const second = await m.reportPlayback({ ...BASE_INPUT, playedSeconds: 60 })
  assert.equal(second.reported, false)
  assert.equal(second.reason, 'same_song_cooldown')
  assert.equal(second.deduped, true)
})

test('并发同歌只成功一次', async () => {
  reset()
  setConfig({ ...BASE_CFG })
  const m = require('../src/server/musicAccount/playbackReport')
  wyAccounts.push({ id: 'default', label: '主账号', cookie: 'MUSIC_U=aaa; __csrf=1111111111111111', primary: true })
  const [a, b] = await Promise.all([m.reportPlayback({ ...BASE_INPUT }), m.reportPlayback({ ...BASE_INPUT })])
  assert.equal(Number(a.reported) + Number(b.reported), 1, '同一首并发上报只能成功一次')
})

test('每日上限：到了 dailyLimit 就拒绝', async () => {
  reset()
  setConfig({ ...BASE_CFG, 'musicAccount.playbackReport.dailyLimit': 2, 'musicAccount.playbackReport.sameSongCooldownMinutes': 0, 'musicAccount.playbackReport.minIntervalSeconds': 0 })
  const m = require('../src/server/musicAccount/playbackReport')
  wyAccounts.push({ id: 'default', label: '主账号', cookie: 'MUSIC_U=aaa; __csrf=1111111111111111', primary: true })
  assert.equal((await m.reportPlayback({ ...BASE_INPUT, songId: '1' })).reported, true)
  assert.equal((await m.reportPlayback({ ...BASE_INPUT, songId: '2' })).reported, true)
  const third = await m.reportPlayback({ ...BASE_INPUT, songId: '3' })
  assert.equal(third.reported, false)
  assert.equal(third.reason, 'daily_limit')
})

test('失败不计配额；连续 3 次失败后熔断', async () => {
  reset()
  weblogOk = false
  setConfig({ ...BASE_CFG, 'musicAccount.playbackReport.sameSongCooldownMinutes': 0, 'musicAccount.playbackReport.minIntervalSeconds': 0 })
  const m = require('../src/server/musicAccount/playbackReport')
  wyAccounts.push({ id: 'default', label: '主账号', cookie: 'MUSIC_U=aaa; __csrf=1111111111111111', primary: true })
  for (let i = 0; i < 3; i++) {
    const r = await m.reportPlayback({ ...BASE_INPUT, songId: String(100 + i) })
    assert.equal(r.reported, false)
    assert.equal(r.reason, 'upstream_failed')
  }
  const fourth = await m.reportPlayback({ ...BASE_INPUT, songId: '999' })
  assert.equal(fourth.reason, 'cooldown', '连续失败 3 次后应进入冷却')
  assert.ok(!fs.existsSync(LEDGER()) || JSON.parse(fs.readFileSync(LEDGER(), 'utf-8')).days === undefined
    || JSON.stringify(JSON.parse(fs.readFileSync(LEDGER(), 'utf-8')).days) === '{}', '失败不应写入账本')
})
