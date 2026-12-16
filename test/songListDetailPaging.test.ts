import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

/**
 * 歌单详情补页：后端 /songList/detail 一页最多 1000 首，只拉 page=1 会把大歌单
 * 截成前 1000 首（播放队列到第 1000 首就没有下一首）。这里把两处补页逻辑按
 * 「切片 + vm」拉出来跑，验证页数补齐、保序、换歌单时丢弃旧结果。
 */
const root = path.resolve(import.meta.dirname, '..')
const appSrc = fs.readFileSync(path.join(root, 'public/music/app.js'), 'utf8')
const smSrc = fs.readFileSync(path.join(root, 'public/music/js/songlist_manager.js'), 'utf8')

// ---- 1) app.js: fetchAllRemoteDetail ----
const aStart = appSrc.indexOf('async function fetchAllRemoteDetail')
const aEnd = appSrc.indexOf('for (const list of targetLists)', aStart)
assert.ok(aStart >= 0 && aEnd > aStart, 'app.js 补页切片没找到')

function sandboxForApp(pages, total, opts = {}) {
  const fetch = async (url) => {
    const m = /page=(\d+)/.exec(url)
    const page = Number(m[1])
    if (opts.failOnPage === page) throw new Error('network')
    return { json: async () => ({ list: pages[page] || [], total }) }
  }
  const sandbox = {
    console: { log: () => { }, warn: () => { }, error: () => { } },
    fetch, encodeURIComponent, Number, Error, API_BASE: '/api/music',
  }
  vm.createContext(sandbox)
  vm.runInContext(appSrc.slice(aStart, aEnd), sandbox)
  return sandbox
}

test('app.js 补页：140 首（60/60/20 三页）能全部取回、保序', async () => {
  const pages = {
    1: Array.from({ length: 60 }, (_, i) => ({ id: `s${i}` })),
    2: Array.from({ length: 60 }, (_, i) => ({ id: `s${60 + i}` })),
    3: Array.from({ length: 20 }, (_, i) => ({ id: `s${120 + i}` })),
  }
  const sb = sandboxForApp(pages, 140)
  const { fetchAllRemoteDetail } = sb
  const res = await fetchAllRemoteDetail('wy', '123')
  assert.equal(res.list.length, 140)
  assert.equal(res.list[0].id, 's0')
  assert.equal(res.list[139].id, 's139')
})

test('app.js 补页：中途某页失败就停，保留已取到的，不抛错', async () => {
  const pages = {
    1: Array.from({ length: 60 }, (_, i) => ({ id: `s${i}` })),
    2: Array.from({ length: 60 }, (_, i) => ({ id: `s${60 + i}` })),
  }
  const sb = sandboxForApp(pages, 140, { failOnPage: 2 })
  const { fetchAllRemoteDetail } = sb
  const res = await fetchAllRemoteDetail('wy', '123')
  assert.equal(res.list.length, 60, '页 2 失败时应保留第 1 页')
})

test('app.js 补页：total 比实际返回大但后续页为空时不会死循环', async () => {
  const pages = { 1: Array.from({ length: 60 }, (_, i) => ({ id: `x${i}` })) }
  const sb = sandboxForApp(pages, 999999)
  const { fetchAllRemoteDetail } = sb
  const res = await fetchAllRemoteDetail('wy', '123')
  assert.equal(res.list.length, 60)
})

// ---- 2) songlist_manager.js: loadRemainingDetailPages ----
const mStart = smSrc.indexOf('let detailLoadSeq = 0')
const mEnd = smSrc.indexOf('async function loadDetail', mStart)
assert.ok(mStart >= 0 && mEnd > mStart, 'songlist_manager.js 补页切片没找到')

function sandboxForSongList(pages, opts = {}) {
  const detailState = { id: opts.id || '123', source: 'wy', list: (pages[1] || []).slice(), total: opts.total, page: 1 }
  const sandbox = {
    console: { log: () => { }, warn: () => { }, error: () => { } },
    fetch: async (url) => {
      const m = /page=(\d+)/.exec(url)
      const page = Number(m[1])
      if (opts.failOnPage === page) throw new Error('network')
      return { json: async () => ({ list: pages[page] || [], total: opts.total }) }
    },
    encodeURIComponent, Number, Error, API_BASE: '/api/music',
    detailState, window: {}, renderDetail: () => { },
  }
  vm.createContext(sandbox)
  vm.runInContext(smSrc.slice(mStart, mEnd), sandbox)
  vm.runInContext('detailLoadSeq = 1', sandbox)
  return sandbox
}

test('songlist_manager 补页：首屏 1000 首 + 两页补齐到 total，viewingPlaylist 同步', async () => {
  const pages = {
    1: Array.from({ length: 1000 }, (_, i) => ({ id: `a${i}` })),
    2: Array.from({ length: 1000 }, (_, i) => ({ id: `b${i}` })),
    3: Array.from({ length: 317 }, (_, i) => ({ id: `c${i}` })),
  }
  const sb = sandboxForSongList(pages, { total: 2317 })
  await sb.loadRemainingDetailPages('123', 'wy', 1)
  assert.equal(sb.detailState.list.length, 2317)
  assert.equal(sb.detailState.list[0].id, 'a0')
  assert.equal(sb.detailState.list[2316].id, 'c316')
  assert.equal(sb.window.viewingPlaylist.length, 2317, '全局队列要跟着补齐')
})

test('songlist_manager 补页：中途换歌单就中止，不污染新歌单', async () => {
  const pages = {
    1: Array.from({ length: 1000 }, (_, i) => ({ id: `a${i}` })),
    2: Array.from({ length: 1000 }, (_, i) => ({ id: `b${i}` })),
  }
  const sb = sandboxForSongList(pages, { total: 2317 })
  const p = sb.loadRemainingDetailPages('123', 'wy', 1)
  sb.detailState.id = '999'
  await p
  assert.equal(sb.detailState.list.length, 1000, '换了歌单不应把旧歌单第 2 页塞进来')
})

test('songlist_manager 补页：某页失败就停，保留已补到的', async () => {
  const pages = {
    1: Array.from({ length: 1000 }, (_, i) => ({ id: `a${i}` })),
    2: Array.from({ length: 1000 }, (_, i) => ({ id: `b${i}` })),
  }
  const sb = sandboxForSongList(pages, { total: 2317, failOnPage: 2 })
  await sb.loadRemainingDetailPages('123', 'wy', 1)
  assert.equal(sb.detailState.list.length, 1000)
})
