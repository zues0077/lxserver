/**
 * 网易云电台（djRadio）—— 2026-12 第一期
 *
 * 链路：分类 → 分类下热门电台 → 电台节目列表（节目 mainSong 走现有 /api/music/url 取链）。
 * SDK 实现见 `modules/utils/musicSdk/wy/djRadio.js`（getCategories / getHotRadios / getPrograms / getSubedRadios）。
 * 本模块只做「低频频控 + 内存缓存 + 返回结构整理」，不碰账号权限（调用方决定能否用）。
 *
 * 缓存：分类 30 分钟，热门 10 分钟，节目按 rid 10 分钟（纯展示读，缓存能显著压低网易侧请求量）。
 */

import wySdk from '../modules/utils/musicSdk/wy/index.js'

export interface RadioItem {
  id: string
  name: string
  picUrl: string
  programCount: number
  subCount: number
  playCount: number
  desc: string
  djName: string
  category: string
  source: 'wy'
}

export interface RadioCategory {
  id: string
  name: string
  picUrl: string
}

interface CacheSlot<T> { at: number; value: T }

const cache = new Map<string, CacheSlot<any>>()

function cached<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.value)
  return loader().then((value) => {
    cache.set(key, { at: Date.now(), value })
    // 粗粒度上限：太多了就清最早的一批，避免长驻进程无限涨
    if (cache.size > 400) {
      const keys = Array.from(cache.keys()).slice(0, 100)
      for (const k of keys) cache.delete(k)
    }
    return value
  })
}

export function getRadioCategories(): Promise<{ list: RadioCategory[] }> {
  return cached('radio:categories', 30 * 60_000, () =>
    wySdk.djRadio.getCategories().then((d: any) => ({ list: (d.list || []) as RadioCategory[] })))
}

export function getRadioHot(categoryId: string, limit = 24, offset = 0): Promise<{ list: RadioItem[]; total: number }> {
  const key = `radio:hot:${categoryId || 'all'}:${limit}:${offset}`
  return cached(key, 10 * 60_000, () =>
    wySdk.djRadio.getHotRadios(categoryId, limit, offset).then((d: any) => ({
      list: (d.list || []) as RadioItem[],
      total: Number(d.total) || (d.list || []).length,
    })))
}

export function getRadioPrograms(rid: string, page = 1, limit = 50, cookie = ''): Promise<any> {
  // 节目列表用账号 cookie 能多拿一些受限节目（免费节目匿名也可）；按 rid+page 缓存 10 分钟
  const key = `radio:programs:${rid}:${page}:${limit}:${cookie ? 'c' : 'a'}`
  return cached(key, 10 * 60_000, () => wySdk.djRadio.getPrograms(rid, page, limit, cookie))
}

export function getRadioSubed(cookie: string): Promise<{ list: RadioItem[]; total: number }> {
  if (!cookie) return Promise.resolve({ list: [], total: 0 })
  return cached(`radio:subed:${cookie.slice(-16)}`, 5 * 60_000, () =>
    wySdk.djRadio.getSubedRadios(cookie, 60, 0).then((d: any) => ({
      list: (d.list || []) as RadioItem[],
      total: Number(d.total) || (d.list || []).length,
    })))
}

/** 电台搜索（服务端当前用网易云 radio 搜索，前端只做「电台页内搜索」） */
export function searchRadios(keyword: string, page = 1, limit = 20): Promise<any> {
  const key = `radio:search:${keyword}:${page}:${limit}`
  return cached(key, 5 * 60_000, () => wySdk.djRadio.searchRadio(keyword, page, limit))
}
