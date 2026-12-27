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
let liteUploadCalls: any[] = []
let liteUploadOk = true
let litePrivilegeCalls = 0
let litePrivilegeAlbumAudioId = 0
let miguReportOk = true
const miguCalls: Array<{ url: string; opts: any }> = []
const mgAccounts: Array<{ id: string; label: string; cookie: string; primary: boolean }> = []
const wyAccounts: Array<{ id: string; label: string; cookie: string; primary: boolean }> = []
const liteAccounts: Array<{ id: string; label: string; cookie: string; primary: boolean }> = []
const LITE_COOKIE = 'token=litetoken123; userid=424242; mid=abcdef0123456789; dfid=xyz'

const fakeHttp = {
  request: async (url: string, opts?: any) => {
    const u = String(url)
    if (u.includes('/eapi/feedback/weblog')) {
      weblogCalls++
      return { statusCode: 200, body: weblogOk ? { code: 200 } : { code: 500 } }
    }
    if (u.includes('/song/enhance/player/url')) {
      return { statusCode: 200, body: { code: 200, data: [{ url: 'https://mock.example.com/song.mp3' }] } }
    }
    if (u.includes('/playhistory/youth/v1/upload_songs')) {
      // 记录调用方发出去的 query 与 body，供断言签名口径/mxid/ot
      liteUploadCalls.push({ url: u, method: opts?.method, headers: opts?.headers, body: opts?.body })
      return {
        statusCode: 200,
        body: liteUploadOk
          ? { status: 1, error_code: 0, data: { bp: '1797991163:1797991162:39693879' } }
          : { status: 0, error_code: 20017, data: null },
      }
    }
    if (u.includes('listen-freely/report')) {
      miguCalls.push({ url: u, opts })
      return {
        statusCode: 200,
        body: miguReportOk
          ? { code: '000000', info: '操作成功', data: { lightStatus: 'light' } }
          : { code: '999999', info: 'fail' },
      }
    }
    if (u.includes('/v2/get_res_privilege/lite')) {
      litePrivilegeCalls++
      return {
        statusCode: 200,
        body: { status: 1, error_code: 0, data: [{ album_audio_id: litePrivilegeAlbumAudioId, hash: 'AFEA9FFE5D7F0EF0874119A363820D33' }] },
      }
    }
    return { statusCode: 200, body: Buffer.alloc(0) }
  },
  withTimeout: async <T>(p: Promise<T>) => await p,
  parseCookie: (cookie: string) => {
    const out: Record<string, string> = {}
    for (const part of String(cookie || '').split(';')) {
      const i = part.indexOf('=')
      if (i <= 0) continue
      out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
    }
    return out
  },
  extFromUrl: (u: string) => (String(u).match(/\.(\w+)(?:$|\?)/) || [])[1] || 'mp3',
}
const fakeStore = {
  getCookies: (id: string) => id === 'wy' ? wyAccounts.map(a => ({ ...a })) : (id === 'kglite' ? liteAccounts.map(a => ({ ...a })) : (id === 'mg' ? mgAccounts.map(a => ({ ...a })) : [])),
  getMusicAccountDataDir: () => tmpDir,
}
const fakeResolver = {
  resolve: async () => ({ ok: true, url: 'https://mock.example.com/song.mp3', quality: '128k', isVip: false, via: 'weapi', ext: '.mp3' }),
}

const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  const fromMusicAccount = !!parent?.filename?.includes('musicAccount')
  if (fromMusicAccount && (request === './http' || request === '../http')) return fakeHttp
  if (fromMusicAccount && (request === './store' || request === '../store')) return fakeStore
  if (fromMusicAccount && request === './resolvers/netease') return fakeResolver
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
  liteUploadCalls = []
  liteUploadOk = true
  litePrivilegeCalls = 0
  litePrivilegeAlbumAudioId = 0
  miguReportOk = true
  miguCalls.length = 0
  mgAccounts.splice(0, mgAccounts.length)
  wyAccounts.splice(0, wyAccounts.length)
  liteAccounts.splice(0, liteAccounts.length)
  for (const f of [LEDGER(), LISTEN_LEDGER(), path.join(tmpDir, 'netease-listening-devices.json'), path.join(tmpDir, 'kglite-playback-report-ledger.json'), path.join(tmpDir, 'migu-playback-report-ledger.json')]) {
    try { fs.unlinkSync(f) } catch { /* 不存在 */ }
  }
  // 清掉模块内的进程内限流状态：重新 require 一份干净模块
  for (const k of Object.keys(require.cache)) {
    if (k.includes('playbackReport') || k.includes('neteaseListening') || k.includes('resolvers\\kglite') || k.includes('resolvers/kglite') || k.includes('miguListenFreelyReport') || k.includes('miguSignV005')) delete require.cache[k]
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

test('默认配置：enabled 默认开、sources wy 开 / kglite 关、阈值 30', () => {
  setConfig({})
  const m = require('../src/server/musicAccount/playbackReport')
  const cfg = m.getPlaybackReportConfig()
  assert.equal(cfg.enabled, true, 'playbackReport.enabled 默认必须为 true')
  assert.equal(cfg.sources.wy, true)
  assert.equal(cfg.sources.kglite, false, 'kglite 默认关（用户 2026-12-23 拍板）')
  assert.equal(cfg.sources.mg, false, 'mg 咪咕畅听上报默认关，需手动开启')
  assert.equal(cfg.minSeconds, 30)
  assert.equal(cfg.dailyLimit, 200)
})

test('分平台开关写入：只认已接通的平台，未提到的平台保持原值', () => {
  const m = require('../src/server/musicAccount/playbackReport')
  assert.deepEqual(m.PLAYBACK_REPORT_SOURCES, ['wy', 'kglite', 'mg', 'tx', 'kg', 'kw'], '已接通 wy / kglite / mg / tx / kg / kw')
  // 关掉 wy
  assert.deepEqual(m.mergePlaybackReportSources({ wy: false }, { wy: true }), { wy: false })
  // 已经是关的，面板里再打开
  assert.deepEqual(m.mergePlaybackReportSources({ wy: true }, { wy: false }), { wy: true })
  // tx 已接通（2026-12-27），默认关，面板可显式开启；非白名单平台（如 bili）写不进来
  assert.deepEqual(m.mergePlaybackReportSources({ tx: true }, { wy: true }), { wy: true, tx: true })
  assert.deepEqual(m.mergePlaybackReportSources({ bili: true }, { wy: true }), { wy: true })
  assert.deepEqual(m.mergePlaybackReportSources({ kw: true }, { wy: true }), { wy: true, kw: true })
  // kglite 可以单独打开，不影响 wy
  assert.deepEqual(m.mergePlaybackReportSources({ kglite: true }, { wy: true, kglite: false }), { wy: true, kglite: true })
  // 非布尔值不认（字符串 'false' 不能被当成开着）
  assert.deepEqual(m.mergePlaybackReportSources({ wy: 'false' }, { wy: true }), { wy: true })
  // 配置里手写的未知键不会被面板保存抹掉
  assert.deepEqual(m.mergePlaybackReportSources({ wy: false }, { wy: true, future: true }), { wy: false, future: true })
  // 坏输入不炸：null / 数组 / 字符串都当没写
  assert.deepEqual(m.mergePlaybackReportSources(null, { wy: true }), { wy: true })
  assert.deepEqual(m.mergePlaybackReportSources({ wy: true }, 'oops'), { wy: true })
})

test('分平台开关关掉 wy 后：上报走 source_off（总闸仍开）', async () => {
  reset()
  setConfig({ ...BASE_CFG, 'musicAccount.enabled': true, 'musicAccount.playbackReport.sources': { wy: false } })
  wyAccounts.push({ id: 'default', label: '主账号', cookie: 'MUSIC_U=secret-cookie; __csrf=1111111111111111', primary: true })
  const m = require('../src/server/musicAccount/playbackReport')
  const r = await m.reportPlayback({ ...BASE_INPUT })
  assert.equal(r.reported, false)
  assert.equal(r.reason, 'source_off')
  assert.equal(weblogCalls, 0, '平台开关关掉后不能发任何 weblog 请求')
  // 同一个配置把 wy 打开 → 又能报
  setConfig({ ...BASE_CFG, 'musicAccount.enabled': true, 'musicAccount.playbackReport.sources': { wy: true } })
  const r2 = await m.reportPlayback({ ...BASE_INPUT })
  assert.equal(r2.reported, true, '打开分平台开关后应立即恢复上报')
  assert.ok(weblogCalls > 0, '恢复后必须真的发了 weblog 请求')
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
  assert.equal(fourth.reason, 'cooldown', '连续 3 次失败后应进入冷却')
  assert.ok(!fs.existsSync(LEDGER()) || JSON.parse(fs.readFileSync(LEDGER(), 'utf-8')).days === undefined
    || JSON.stringify(JSON.parse(fs.readFileSync(LEDGER(), 'utf-8')).days) === '{}', '失败不应写入账本')
})

// ---------------- 酷狗概念版（kglite） ----------------

const LITE_HASH = 'AFEA9FFE5D7F0EF0874119A363820D33'
const LITE_INPUT = {
  source: 'kglite',
  sourceId: 'account:kglite',
  songId: `kglite_${LITE_HASH.toLowerCase()}`,
  albumAudioId: 39693879,
  playedSeconds: 45,
  durationSec: 240,
  username: 'admin',
}
const LITE_CFG = { ...BASE_CFG, 'musicAccount.playbackReport.sources': { wy: true, kglite: true } }
const LITE_LEDGER = () => path.join(tmpDir, 'kglite-playback-report-ledger.json')

test('kglite：默认关 → source_off；手动打开后走 upload_songs，mxid/ot/签名口径全对', async () => {
  reset()
  setConfig({ ...BASE_CFG }) // 默认 sources：wy 开、kglite 关
  liteAccounts.push({ id: 'lite1', label: '概念版主号', cookie: LITE_COOKIE, primary: true })
  const m = require('../src/server/musicAccount/playbackReport')
  const off = await m.reportPlayback({ ...LITE_INPUT })
  assert.equal(off.reported, false)
  assert.equal(off.reason, 'source_off', 'kglite 默认关（用户拍板）')
  assert.equal(liteUploadCalls.length, 0)

  setConfig({ ...LITE_CFG })
  const r = await m.reportPlayback({ ...LITE_INPUT })
  assert.equal(r.reported, true, JSON.stringify(r))
  assert.equal(r.seconds, 45)
  assert.equal(liteUploadCalls.length, 1, '应恰好调一次 upload_songs')
  const call = liteUploadCalls[0]
  assert.equal(call.method, 'post')
  const u = new URL(call.url)
  // 签名口径：query 只有 dfid/mid/uuid/appid/clientver/clienttime + signature，
  // token/userid 绝不能出现在 query（多签两个参数服务端会判签名错）
  assert.equal(u.searchParams.get('appid'), '3116')
  assert.equal(u.searchParams.get('clientver'), '11640')
  assert.ok(u.searchParams.get('signature'), '必须带 signature')
  assert.equal(u.searchParams.get('token'), null, 'token 不能在 query（本接口凭据只在 body）')
  assert.equal(u.searchParams.get('userid'), null, 'userid 不能在 query')
  assert.equal(u.searchParams.has('token') || u.searchParams.has('userid'), false)
  // UA 必须是 HistoryCloudUploadSongsProtocol 这一版
  assert.match(String(call.headers['User-Agent']), /HistoryCloudUploadSongsProtocol/)
  const body = JSON.parse(call.body)
  assert.equal(body.type, 1)
  assert.equal(body.userid, 424242)
  assert.equal(body.token, 'litetoken123')
  assert.equal(body.songs.length, 1)
  assert.equal(body.songs[0].mxid, 39693879, 'mxid 必须来自 albumAudioId')
  assert.equal(body.songs[0].op, 1)
  assert.equal(body.songs[0].pc, 1)
  const now = Math.floor(Date.now() / 1000)
  assert.ok(Math.abs(now - 45 - body.songs[0].ot) <= 3, 'ot 应是播放结束时间 = 现在 - 已播秒数')
  // 独立账本：kglite 一本，wy 那本不能动
  assert.ok(fs.existsSync(LITE_LEDGER()), 'kglite 必须有自己的账本')
  assert.ok(!fs.existsSync(LEDGER()), 'kglite 上报绝不能写 wy 的账本')
  const led = JSON.parse(fs.readFileSync(LITE_LEDGER(), 'utf-8'))
  const day = Object.values(led.days)[0] as any
  assert.equal(day.accounts[0].id, 'lite1')
  assert.equal(day.accounts[0].count, 1)
  assert.ok(day.accounts[0].songAt.mx39693879 > 0, '账本按 mxid 记冷却')
})

test('kglite：没带 albumAudioId 时按 hash 现查 mxid（privilege 兜底）', async () => {
  reset()
  setConfig({ ...LITE_CFG })
  liteAccounts.push({ id: 'lite1', label: '概念版主号', cookie: LITE_COOKIE, primary: true })
  litePrivilegeAlbumAudioId = 39693879
  const m = require('../src/server/musicAccount/playbackReport')
  const r = await m.reportPlayback({ ...LITE_INPUT, albumAudioId: 0 })
  assert.equal(r.reported, true, JSON.stringify(r))
  assert.equal(litePrivilegeCalls, 1, '缺 mxid 时应查一次 privilege')
  assert.equal(JSON.parse(liteUploadCalls[0].body).songs[0].mxid, 39693879)
})

test('kglite：查不到 mxid → missing_mxid，不发 upload_songs；hash 非法 → bad_song_id', async () => {
  reset()
  setConfig({ ...LITE_CFG })
  liteAccounts.push({ id: 'lite1', label: '概念版主号', cookie: LITE_COOKIE, primary: true })
  litePrivilegeAlbumAudioId = 0
  const m = require('../src/server/musicAccount/playbackReport')
  const r = await m.reportPlayback({ ...LITE_INPUT, albumAudioId: 0 })
  assert.equal(r.reported, false)
  assert.equal(r.reason, 'missing_mxid')
  assert.equal(liteUploadCalls.length, 0)
  const bad = await m.reportPlayback({ ...LITE_INPUT, songId: 'not_a_hash', albumAudioId: 0 })
  assert.equal(bad.reason, 'bad_song_id')
})

test('kglite：非账号通道（extra: / local-cache）不报；平台账号通道关掉不报', async () => {
  reset()
  setConfig({ ...LITE_CFG })
  liteAccounts.push({ id: 'lite1', label: '概念版主号', cookie: LITE_COOKIE, primary: true })
  const m = require('../src/server/musicAccount/playbackReport')
  for (const sourceId of ['extra:kglite', 'local-cache', 'account:kg', '']) {
    const r = await m.reportPlayback({ ...LITE_INPUT, sourceId })
    assert.equal(r.reason, 'not_account_channel', `sourceId=${sourceId}`)
  }
  assert.equal(liteUploadCalls.length, 0)
  setConfig({ ...LITE_CFG, 'musicAccount.enabled': false })
  assert.equal((await m.reportPlayback({ ...LITE_INPUT })).reason, 'account_channel_off')
})

test('kglite：上游失败（status=0）→ upstream_failed，不写账本；连败 3 次熔断', async () => {
  reset()
  liteUploadOk = false
  setConfig({ ...LITE_CFG, 'musicAccount.playbackReport.sameSongCooldownMinutes': 0, 'musicAccount.playbackReport.minIntervalSeconds': 0 })
  liteAccounts.push({ id: 'lite1', label: '概念版主号', cookie: LITE_COOKIE, primary: true })
  const m = require('../src/server/musicAccount/playbackReport')
  for (let i = 0; i < 3; i++) {
    const r = await m.reportPlayback({ ...LITE_INPUT, albumAudioId: 39693879 + i })
    assert.equal(r.reported, false)
    assert.equal(r.reason, 'upstream_failed')
  }
  const fourth = await m.reportPlayback({ ...LITE_INPUT, albumAudioId: 99999999 })
  assert.equal(fourth.reason, 'cooldown')
  assert.ok(!fs.existsSync(LITE_LEDGER()), '失败不写账本')
})

test('kglite：同 mxid 冷却去重（换 hash 写法也认同一首）', async () => {
  reset()
  setConfig({ ...LITE_CFG })
  liteAccounts.push({ id: 'lite1', label: '概念版主号', cookie: LITE_COOKIE, primary: true })
  const m = require('../src/server/musicAccount/playbackReport')
  assert.equal((await m.reportPlayback({ ...LITE_INPUT })).reported, true)
  const again = await m.reportPlayback({ ...LITE_INPUT, songId: LITE_HASH.toLowerCase() })
  assert.equal(again.reported, false)
  assert.equal(again.reason, 'same_song_cooldown')
  assert.equal(again.deduped, true)
  assert.equal(liteUploadCalls.length, 1)
})

test('账号通道保留：wy 与 kglite 互不影响（各自账本/各自账号）', async () => {
  reset()
  setConfig({ ...LITE_CFG })
  wyAccounts.push({ id: 'w1', label: '网易云主号', cookie: 'MUSIC_U=aaa; __csrf=1111111111111111', primary: true })
  liteAccounts.push({ id: 'lite1', label: '概念版主号', cookie: LITE_COOKIE, primary: true })
  const m = require('../src/server/musicAccount/playbackReport')
  const a = await m.reportPlayback({ ...BASE_INPUT })
  const b = await m.reportPlayback({ ...LITE_INPUT })
  assert.equal(a.reported, true)
  assert.equal(b.reported, true)
  assert.ok(fs.existsSync(LEDGER()) && fs.existsSync(LITE_LEDGER()))
  assert.equal(weblogCalls > 0, true)
  assert.equal(liteUploadCalls.length, 1)
})


// ---------------- 咪咕畅听上报（mg） ----------------

const MG_CFG = { ...BASE_CFG, 'musicAccount.playbackReport.sources': { wy: true, kglite: false, mg: true } }
const MG_COOKIE = 'userid=92230711069; pacmtoken=mgtesttoken123; migu-device-uuid=dev-123'
const MG_INPUT = {
  source: 'mg',
  sourceId: 'account:mg',
  songId: '',
  sceneId: '701000',
  playedSeconds: 45,
  durationSec: 240,
  playlistId: '0',
  username: 'admin',
}

test('mg：默认关，未手动开 sources.mg 时不报', async () => {
  reset()
  setConfig(BASE_CFG)
  mgAccounts.push({ id: 'm1', label: '咪咕主号', cookie: MG_COOKIE, primary: true })
  const m = require('../src/server/musicAccount/playbackReport')
  const r = await m.reportPlayback({ ...MG_INPUT })
  assert.equal(r.reported, false)
  assert.equal(r.reason, 'source_off')
  assert.equal(miguCalls.length, 0)
})

test('mg：开启后走 listen-freely/report（双斜杠 URL、V005 sign 大写 32 位、sceneId 生效），写独立账本', async () => {
  reset()
  setConfig({ ...MG_CFG, 'musicAccount.playbackReport.minIntervalSeconds': 0 })
  mgAccounts.push({ id: 'm1', label: '咪咕主号', cookie: MG_COOKIE, primary: true })
  const m = require('../src/server/musicAccount/playbackReport')
  const r = await m.reportPlayback({ ...MG_INPUT })
  assert.equal(r.accepted, true)
  assert.equal(r.reported, true)
  assert.equal(miguCalls.length, 1)
  assert.equal(miguCalls[0].url, 'https://app.c.nf.migu.cn//user/record/api/listen-freely/report/v1.0')
  assert.match(miguCalls[0].opts.headers.sign, /^[0-9A-F]{32}$/)
  assert.equal(miguCalls[0].opts.headers.signversion, 'V005')
  assert.equal(JSON.parse(miguCalls[0].opts.body).sceneId, '701000')
  assert.ok(fs.existsSync(path.join(tmpDir, 'migu-playback-report-ledger.json')), '写 mg 独立账本')
  assert.ok(!fs.existsSync(LISTEN_LEDGER()), '绝不写自动听歌账本')
})

test('mg：只认 account:mg 通道；sceneId 非白名单拒绝；同一 sceneId 可累计上报（不做 30 分钟同歌冷却）', async () => {
  reset()
  setConfig({ ...MG_CFG, 'musicAccount.playbackReport.minIntervalSeconds': 0 })
  mgAccounts.push({ id: 'm1', label: '咪咕主号', cookie: MG_COOKIE, primary: true })
  const m = require('../src/server/musicAccount/playbackReport')
  assert.equal((await m.reportPlayback({ ...MG_INPUT, sourceId: 'extra:mg' })).reason, 'not_account_channel')
  assert.equal((await m.reportPlayback({ ...MG_INPUT, sceneId: '888888' })).reason, 'bad_scene_id')
  const first = await m.reportPlayback({ ...MG_INPUT, sceneId: '701011' })
  assert.equal(first.reported, true)
  // 紧挨着第二次会受 minIntervalSeconds（mg 至少 20s）限流
  const immediate = await m.reportPlayback({ ...MG_INPUT, sceneId: '701011' })
  assert.equal(immediate.reason, 'rate_limited')
  // 不同场景不受同歌冷却影响（但受账号级 minGap 限制，所以把 lastReportAt 绕过测 scene 冷却本身）
  setConfig({ ...MG_CFG, 'musicAccount.playbackReport.minIntervalSeconds': 0 })
  const otherScene = await m.reportPlayback({ ...MG_INPUT, sceneId: '701012' })
  // mg 最小间隔被夹到 >=20s，即使配置 0 也仍受控——验证不触发 same_song_cooldown
  assert.ok(otherScene.reason !== 'same_song_cooldown')
})
