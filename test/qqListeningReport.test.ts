/**
 * QQ 音乐 A1/A2/B 组单元测试（全程 mock HTTP，不打真实外网）
 *
 * 覆盖：
 *  - A1 classifyQqCookie：网页 qm_keyst（95 位）→ web；App Q_H_L_（159 位）→ app；空/游客 → unknown
 *  - A1 saveAccount：粘入 App Cookie 时不覆盖已有网页取链 Cookie
 *  - A2 musicuPost：统一 comm/UA/Cookie/超时与 code/reqCode/ret 解析（如 ReportPlayRecentlyInfo ret!=0 判失败）
 *  - B1 成对发送：ListeningMusicReport + ReportPlayRecentlyInfo 一起发，且最近播放带 type:2、非空 auxillaryID
 *  - B2 凭证解耦：导入 appSession 后取链 cookie 完全不变；musickey 缓存复用（只换一次 key）；
 *    405 wx login → 自动 disable 该号 appSession，后续不再发上报
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-qq-report-test-'))
process.env.DATA_PATH = tmpDir
;(global as any).lx = {
  config: { 'musicAccount.enabled': true, 'musicAccount.playbackReport.enabled': true, 'musicAccount.playbackReport.sources': { tx: true }, 'musicAccount.playbackReport.minIntervalSeconds': 0 },
  dataPath: tmpDir,
}

const WEB_COOKIE = `uin=o702102544; qm_keyst=${'w'.repeat(95)}; p_skey=pskey123`
const APP_COOKIE = `musickey=Q_H_L_${'x'.repeat(153)}; musicuin=702102544; uin=702102544`

let loginCalls = 0
let listenCalls: any[] = []
let recentCalls: any[] = []
let detailCalls = 0
let loginShouldFail = false
let listenMode: 'ok' | 'wx405' = 'ok'

const fakeHttp = {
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
  withTimeout: async <T>(p: Promise<T>) => await p,
  request: async (url: string, opts: any) => {
    const body = opts.json
    const m = body?.req_0?.module
    const method = body?.req_0?.method
    assert.equal(url, 'https://u.y.qq.com/cgi-bin/musicu.fcg', '必须走不带 s 的 musicu.fcg')

    if (m === 'music.login.LoginServer' && method === 'Login') {
      loginCalls++
      assert.equal(body.req_0.param.loginType, 2, 'Login 必传 loginType:2')
      if (loginShouldFail) return { statusCode: 200, body: { code: 0, req_0: { code: 1000, data: {} } } }
      return {
        statusCode: 200,
        body: {
          code: 0,
          req_0: { code: 0, data: { musickey: `Q_H_L_${'k'.repeat(153)}`, access_token: body.req_0.param.access_token, refresh_token: body.req_0.param.refresh_token, expired_at: Math.floor(Date.now() / 1000) + 7200 } },
        },
      }
    }
    if (m === 'music.pf_song_detail_svr' && method === 'get_song_detail_yqq') {
      detailCalls++
      return { statusCode: 200, body: { code: 0, req_0: { code: 0, data: { track_info: { id: 403867372, mid: '001g0dYb3USyxW', singer: [{ id: 11503725, name: '测试歌手' }] } } } } }
    }
    if (m === 'music.richFlag.listening' && method === 'ListeningMusicReport') {
      listenCalls.push({ param: body.req_0.param, cookie: opts.headers.Cookie })
      if (listenMode === 'wx405') return { statusCode: 200, body: { code: 0, req_0: { code: 405, data: { code: 405, errmsg: 'wx login' } } } }
      return { statusCode: 200, body: { code: 0, req_0: { code: 0, data: { code: 0, errmsg: 'ok:127.0.0.1', needPlayList: 1 } } } }
    }
    if (m === 'music.musicasset.PlayRecentlyWrite' && method === 'ReportPlayRecentlyInfo') {
      recentCalls.push({ param: body.req_0.param, cookie: opts.headers.Cookie })
      return { statusCode: 200, body: { code: 0, req_0: { code: 0, data: { ret: 0, timeList: [{ type: 2, code: 0 }] } } } }
    }
    if (m === 'music.vkey.GetVkey') {
      return { statusCode: 200, body: { code: 0, req_0: { code: 0, data: { midurlinfo: [{ filename: body.req_0.param.filename[0], purl: 'mockpurl.mp3' }] } } } }
    }
    throw new Error('unexpected musicu call: ' + m + '.' + method)
  },
}

const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  const fn = String(parent?.filename || '')
  if (fn.includes('musicAccount') && (request === './http' || request === '../http')) return fakeHttp
  return origLoad.call(this, request, parent, isMain)
}

const store = require('../src/server/musicAccount/store')
const { classifyQqCookie } = require('../src/server/musicAccount/qqCookieKind')
const { musicuPost } = require('../src/server/musicAccount/qqMusicu')
const qqResolver = require('../src/server/musicAccount/resolvers/qq')
const qqReport = require('../src/server/musicAccount/qqListeningReport')
const { reportPlayback } = require('../src/server/musicAccount/playbackReport')
const { saveAccount } = require('../src/server/musicAccount/index')

function reset(): void {
  store.setCookie('tx', '')
  for (const k of Object.keys(require.cache)) {
    if (k.includes('qqListeningReport')) delete require.cache[k]
  }
  loginCalls = 0
  listenCalls = []
  recentCalls = []
  detailCalls = 0
  loginShouldFail = false
  listenMode = 'ok'
}

test('A1 classifyQqCookie：区分网页 qm_keyst（95位）与 App Q_H_L_（159位）', () => {
  const web = classifyQqCookie(WEB_COOKIE)
  assert.equal(web.kind, 'web')
  assert.equal(web.keyLength, 95)
  const app = classifyQqCookie(APP_COOKIE)
  assert.equal(app.kind, 'app')
  assert.equal(app.keyLength, 159)
  // 实测：246 现网网页 Cookie 的 musickey/qm_keyst 也以 Q_H_L_ 开头、长度 95 —— 必须判为 web
  const qhlWeb = classifyQqCookie(`musickey=Q_H_L_${'w'.repeat(89)}; qm_keyst=Q_H_L_${'w'.repeat(89)}; uin=702102544`)
  assert.equal(qhlWeb.kind, 'web')
  assert.equal(qhlWeb.keyLength, 95)
  assert.equal(classifyQqCookie('uin=123; pgv_pvid=abc').kind, 'unknown')
})

test('A1 saveAccount：App Cookie 不覆盖现有网页取链 Cookie；getAccountInfo 标明 App 票', async () => {
  reset()
  store.setCookie('tx', WEB_COOKIE, { uid: '702102544' })
  const r = await saveAccount('tx', APP_COOKIE)
  assert.equal(r.success, false, '未显式指定 itemId 时拒绝用 App Cookie 覆盖网页取链 Cookie')
  assert.equal(store.getCookie('tx'), WEB_COOKIE, '原网页取链 Cookie 不变')

  const info = await qqResolver.getAccountInfo(APP_COOKIE)
  assert.equal(info.ok, true)
  assert.equal(info.verified, 'structural')
  assert.match(String(info.message), /App/)
})

test('A2 musicuPost：统一 comm/超时与 ret 解析（ret!==0 判失败）', async () => {
  const ok = await musicuPost('music.musicasset.PlayRecentlyWrite', 'ReportPlayRecentlyInfo', { data: [] }, { cookie: APP_COOKIE, timeoutMs: 5000 })
  assert.equal(ok.ok, true)
  assert.equal(ok.ret, 0)

  // UrlGetVkey 走 resolvers/qq.ts 共用 musicuPost
  const resolved = await qqResolver.resolve({ songmid: '001g0dYb3USyxW' }, '128k', WEB_COOKIE)
  assert.equal(resolved.ok, true)
  assert.match(String(resolved.url), /mockpurl\.mp3/)
})

test('B 组：导入 App 凭证不动取链 Cookie，成对发送且换 key 缓存复用', async () => {
  reset()
  store.setCookie('tx', WEB_COOKIE, { uid: '702102544' })
  const imp = await qqReport.importQqAppSession({
    openid: '894CEB8106F2F06C63C66A4DA018066F',
    access_token: 'A82FBCED1234567890ABCDEF123456',
    refresh_token: 'FF242AC31234567890ABCDEF123456',
    musicid: '702102544',
  })
  assert.equal(imp.success, true, imp.error)
  assert.equal(store.getCookie('tx'), WEB_COOKIE, '导入 App 凭证绝不改动取链 Cookie')
  assert.equal(loginCalls, 1, '导入时实测一次 Login')

  const r1 = await reportPlayback({ source: 'tx', sourceId: 'account:tx', songId: '001g0dYb3USyxW', songmid: '001g0dYb3USyxW', playedSeconds: 45, durationSec: 200, username: 'admin' })
  assert.equal(r1.reported, true)
  assert.equal(listenCalls.length, 1)
  assert.equal(recentCalls.length, 1, 'ListeningMusicReport 与 ReportPlayRecentlyInfo 必须成对')
  assert.equal(recentCalls[0].param.data[0].type, 2)
  assert.equal(recentCalls[0].param.data[0].id, '403867372', 'id 必须是数字字符串')
  assert.equal(recentCalls[0].param.data[0].auxillaryID, '11503725', 'auxillaryID 非空真实歌手 id')
  assert.equal(listenCalls[0].param.songid, 403867372)
  assert.equal(listenCalls[0].param.songPlayTime, 45000)

  const r2 = await reportPlayback({ source: 'tx', sourceId: 'account:tx', songId: '001g0dYb3USyxW', songmid: '001g0dYb3USyxW', playedSeconds: 45, durationSec: 200, username: 'admin' })
  assert.equal(r2.deduped, true, '第二首同歌触发冷却')
  assert.equal(loginCalls, 1, 'musickey 走内存缓存，没有重复 Login')
  assert.equal(store.getCookie('tx'), WEB_COOKIE, '上报后取链 Cookie 依然不变')
  assert.ok(fs.existsSync(path.join(tmpDir, 'qq-playback-report-ledger.json')), '写独立账本 qq-playback-report-ledger.json')
})

test('C 组边界：405 wx login 自动关闭该号 appSession，后续不再上报，绝不影响取链', async () => {
  reset()
  store.setCookie('tx', WEB_COOKIE, { uid: '702102544' })
  await qqReport.importQqAppSession({
    openid: '894CEB8106F2F06C63C66A4DA018066F',
    access_token: 'A82FBCED1234567890ABCDEF123456',
    refresh_token: 'FF242AC31234567890ABCDEF123456',
    musicid: '702102544',
  })
  listenMode = 'wx405'
  const r = await reportPlayback({ source: 'tx', sourceId: 'account:tx', songId: '403867372', songmid: '001g0dYb3USyxW', playedSeconds: 40, durationSec: 200, username: 'admin' })
  assert.equal(r.reported, false)
  assert.equal(r.reason, 'wx_login_disabled')
  assert.equal(recentCalls.length, 0, 'Listening 已 405，不继续写最近播放')
  const st = qqReport.getQqAppSessionStatus()
  assert.equal(st.imported, false)
  assert.equal(st.accounts[0].disabled, true)
  assert.match(String(st.accounts[0].disabledReason), /405/)

  listenMode = 'ok'
  const r2 = await reportPlayback({ source: 'tx', sourceId: 'account:tx', songId: '100002', songmid: '001g0dYb3USyxW', playedSeconds: 40, durationSec: 200, username: 'admin' })
  assert.equal(r2.reason, 'app_session_disabled')
  assert.equal(listenCalls.length, 1, '停用后不再发任何 ListeningMusicReport')
  assert.equal(store.getCookie('tx'), WEB_COOKIE, '取链 Cookie 完全不受影响')
})
