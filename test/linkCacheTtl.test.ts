import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

/**
 * 前端链接缓存（localStorage `lx_url_*`）的有效期是纯逻辑（public/music/app.js 没有构建步骤），
 * 按现有做法「切片 + vm」拉出来跑，localStorage 用内存桩、Date 用可控时钟。
 */
const root = path.resolve(import.meta.dirname, '..')
const src = fs.readFileSync(path.join(root, 'public/music/app.js'), 'utf8')

const start = src.indexOf('const LINK_CACHE_TTL_MS')
const end = src.indexOf('function resolveFailKey', start)
assert.ok(start >= 0 && end > start, '链接缓存 TTL 切片没找到')

const clock = { now: 1_700_000_000_000 }
const store = new Map<string, string>()
const localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => { store.set(k, String(v)) },
  removeItem: (k: string) => { store.delete(k) },
}

const sandbox: any = { console, Date: { now: () => clock.now }, Number, String, localStorage }
vm.createContext(sandbox)
vm.runInContext(src.slice(start, end), sandbox)

const { writeLinkCacheTs, isLinkCacheFresh, clearLinkCache } = sandbox
// 顶层 const 不会挂到沙箱对象上，得单独求值一次
const LINK_CACHE_TTL_MS: number = vm.runInContext('LINK_CACHE_TTL_MS', sandbox)

const key = 'lx_url_abc123_320k'

test('写入时间戳后，TTL 内算新鲜', () => {
  store.clear()
  store.set(key, '/api/music/download?url=x')
  writeLinkCacheTs(key)
  assert.equal(isLinkCacheFresh(key), true)
  clock.now += LINK_CACHE_TTL_MS - 1
  assert.equal(isLinkCacheFresh(key), true, '差 1ms 到期仍算新鲜')
})

test('超过 TTL 即判定过期', () => {
  store.clear()
  store.set(key, '/api/music/download?url=x')
  writeLinkCacheTs(key)
  clock.now += LINK_CACHE_TTL_MS + 1
  assert.equal(isLinkCacheFresh(key), false)
})

test('没有时间戳的旧缓存按过期处理（逼它重取一次链）', () => {
  store.clear()
  store.set(key, '/api/music/download?url=x')
  assert.equal(isLinkCacheFresh(key), false)
})

test('时间戳不污染链接本身：原 key 的值仍是纯字符串、指向另一条 key', () => {
  store.clear()
  store.set(key, '/api/music/download?url=x')
  writeLinkCacheTs(key)
  assert.equal(store.get(key), '/api/music/download?url=x')
  assert.ok(store.has('lx_url_ts_abc123_320k'))
})

test('clearLinkCache 同时清掉链接与时间戳，且不误伤 lx_url_ts_ 前缀的其他键名', () => {
  store.clear()
  store.set(key, 'u')
  writeLinkCacheTs(key)
  store.set('lx_url_preview_abc123_320k', '{}')
  clearLinkCache(key)
  assert.equal(store.has(key), false)
  assert.equal(store.has('lx_url_ts_abc123_320k'), false)
  assert.equal(store.has('lx_url_preview_abc123_320k'), true, '试听元数据不归 clearLinkCache 管')
})
