/**
 * 网易云自动听歌「后台异步 + 断点续跑 + 按账号目标报告」单测。
 * 不触发真实网络：Module._load 拦截 ./http、./store、./resolvers/netease；
 * 压缩 setTimeout 延迟避免测试真等播放时长。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-wy-bg-test-'))
process.env.DATA_PATH = tmpDir

const wyAccounts = [
  { id: 'default', label: '主账号', cookie: 'MUSIC_U=aaa; __csrf=1111111111111111', primary: true },
  { id: 'acc2', label: '账号 2', cookie: 'MUSIC_U=bbb; __csrf=2222222222222222', primary: false },
]

const fakeHttp = {
  request: async (url: string) => {
    if (String(url).includes('/weapi/user/level')) return { body: { data: { level: 5 } } }
    if (String(url).includes('/eapi/feedback/weblog')) return { body: { code: 200 } }
    if (String(url).includes('/song/enhance/player/url')) return { body: { code: 200, data: [{ url: 'https://mock.example.com/song.mp3' }] } }
    if (String(url).includes('/weapi/')) return { body: { code: 200, result: { tracks: Array.from({ length: 60 }, (_, i) => ({ id: 10000 + i })) } } }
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

const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  if (parent?.filename?.includes('musicAccount') && request === './http') return fakeHttp
  if (parent?.filename?.includes('musicAccount') && request === './store') return fakeStore
  if (parent?.filename?.includes('musicAccount') && request === './resolvers/netease') return fakeResolver
  return origLoad.call(this, request, parent, isMain)
}

const listening = require('../src/server/musicAccount/neteaseListening')

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

test('后台异步：立即返回、防并发重入、按剩余首数补足账号 2 目标 30 首并在报告中带各自 target', async () => {
  for (const f of ['netease-listening-levels.json', 'netease-listening-ledger.json']) {
    try { fs.unlinkSync(path.join(tmpDir, f)) } catch {}
  }
  // 预置主号今日已听 19 首（剩 1 首到 20），账号 2 已听 28 首（剩 2 首到 30）
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const key = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  fs.writeFileSync(path.join(tmpDir, 'netease-listening-ledger.json'), JSON.stringify({
    days: {
      [key]: {
        date: key,
        accounts: [
          { id: 'default', label: '主账号', played: 19, songIds: Array.from({ length: 19 }, (_, i) => 9000 + i), updatedAt: Date.now() },
          { id: 'acc2', label: '账号 2', played: 28, songIds: Array.from({ length: 28 }, (_, i) => 8000 + i), updatedAt: Date.now() },
        ],
      },
    },
  }))

  ;(global as any).lx = {
    config: {
      'musicAccount.netease.listeningEnabled': false, // 关定时，不影响手动 force
      'musicAccount.netease.listeningDailyTarget': 20,
      'musicAccount.netease.listeningPlaySeconds': 30,
      'musicAccount.netease.listeningGapMinSeconds': 5,
      'musicAccount.netease.listeningGapMaxSeconds': 5,
      'musicAccount.netease.accountOverrides': { acc2: { dailyTarget: 30 } },
    },
  }

  // 压缩长等待（playSeconds 30s 与 gap 5s 缩到 5ms）
  const origSetTimeout = global.setTimeout
  ;(global as any).setTimeout = (fn: any, ms?: number, ...rest: any[]) =>
    origSetTimeout(fn, (ms || 0) >= 1000 ? 5 : ms, ...rest)

  try {
    const r1 = listening.startNeteaseListeningManual()
    assert.equal(r1.started, true)
    assert.equal(r1.running, true)

    // 运行中再次触发必须拒绝重入
    const r2 = listening.startNeteaseListeningManual()
    assert.equal(r2.started, false)
    assert.equal(r2.running, true)

    // 轮询等待后台跑完（最多 15 秒）
    let st: any
    for (let i = 0; i < 150; i++) {
      st = listening.getNeteaseListeningManualState()
      if (!st.running) break
      await sleep(100)
    }
    assert.equal(st.running, false)
    const byId: Record<string, any> = {}
    for (const a of st.report.today.accounts) byId[a.id] = a
    assert.equal(byId.default.played, 20, '主号应补足到 20')
    assert.equal(byId.default.target, 20)
    assert.equal(byId.acc2.played, 30, '账号 2 应补足到 30')
    assert.equal(byId.acc2.target, 30, '账号 2 报告里应带自己的 30 首目标')

    // 再次点手动：全部已达目标，秒过且不重复播放
    const r3 = listening.startNeteaseListeningManual()
    assert.equal(r3.started, true)
    for (let i = 0; i < 100; i++) {
      st = listening.getNeteaseListeningManualState()
      if (!st.running) break
      await sleep(50)
    }
    for (const a of st.report.today.accounts) {
      assert.equal(a.played, a.target, '已达标后再次运行不应超刷')
    }
  } finally {
    ;(global as any).setTimeout = origSetTimeout
  }
})
