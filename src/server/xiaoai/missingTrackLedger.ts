/**
 * 缺歌清单（小爱投播）。
 *
 * 只记「投播时所有音源都拿不到可播版本」这种真失败（resolveXiaoAiTrack 抛
 * 「没有可用音源」），不记设备侧投送失败、不记「本地曲库没有但网络有」——
 * 我们本就是在线音源为主，后者是常态，记进来只会变成噪声。
 *
 * 数据是用户私有的，落在该用户的 data.json（复用 syncDownloadTask 的
 * loadUserData/saveUserData，tmp+rename 原子写）。内存先合并计数，3 秒防抖后
 * 一次性 flush，避免自动续播连切时反复写盘；flush 时重新 load latest 再合并，
 * 不覆盖其它模块写进 data.json 的字段。
 */

import { loadUserData, saveUserData, type UserData } from '../task/syncDownloadTask'

const FLUSH_DELAY_MS = 3000

export interface MissingTrackEntry {
  key: string
  name: string
  singer: string
  source: string
  count: number
  lastAt: number
  lastReason: string
}

const pending = new Map<string, Map<string, MissingTrackEntry>>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()

/** 稳定键：平台 + 曲目唯一标识（ID 优先，退化到名字）+ 歌手。 */
export const missingKey = (songInfo: any): string => {
  const source = String(songInfo?.source || '').trim().toLowerCase()
  const id = String(
    songInfo?.songmid || songInfo?.hash || songInfo?.id || songInfo?.songId || songInfo?.copyrightId || '',
  ).trim()
  const name = String(songInfo?.name || songInfo?.title || '').trim()
  const singer = String(songInfo?.singer || songInfo?.artist || '').trim()
  if (!id && !name) return ''
  return `${source}:${id || `name:${name}`}:${singer}`
}

const getBucket = (username: string): Map<string, MissingTrackEntry> => {
  let bucket = pending.get(username)
  if (!bucket) {
    bucket = new Map()
    const stored = loadUserData(username).missingTracks
    if (Array.isArray(stored)) {
      for (const e of stored) {
        if (e && e.key) bucket.set(e.key, { ...e })
      }
    }
    pending.set(username, bucket)
  }
  return bucket
}

const scheduleFlush = (username: string): void => {
  if (timers.has(username)) return
  const timer = setTimeout(() => {
    timers.delete(username)
    flushMissing(username)
  }, FLUSH_DELAY_MS)
  if (typeof timer.unref === 'function') timer.unref()
  timers.set(username, timer)
}

/** 落盘：重新读最新 data.json，只覆盖 missingTracks 字段。 */
export const flushMissing = (username: string): void => {
  const bucket = pending.get(username)
  if (!bucket) return
  try {
    const latest: UserData = loadUserData(username)
    latest.missingTracks = Array.from(bucket.values())
      .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
    saveUserData(username, latest)
  } catch {
    /* 落盘失败不影响投播主流程；下一次 note 会再触发 flush */
  }
}

/** 记一次「全源拿不到」失败，计数 +1。 */
export const noteMissing = (username: string, songInfo: any, reason: string): void => {
  const key = missingKey(songInfo)
  if (!key) return
  const bucket = getBucket(username)
  const now = Date.now()
  const prev = bucket.get(key)
  if (prev) {
    prev.count += 1
    prev.lastAt = now
    prev.lastReason = reason
  } else {
    bucket.set(key, {
      key,
      name: String(songInfo?.name || songInfo?.title || ''),
      singer: String(songInfo?.singer || songInfo?.artist || ''),
      source: String(songInfo?.source || ''),
      count: 1,
      lastAt: now,
      lastReason: reason,
    })
  }
  scheduleFlush(username)
}

/** 投送成功时清账（同一 key 成功一次即视为「已补上」）。 */
export const clearMissing = (username: string, songInfo: any): void => {
  const key = missingKey(songInfo)
  if (!key) return
  const bucket = getBucket(username)
  if (!bucket.has(key)) return
  bucket.delete(key)
  scheduleFlush(username)
}

/** 列出当前清单（按次数降序）。 */
export const listMissing = (username: string): MissingTrackEntry[] => {
  return Array.from(getBucket(username).values())
    .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
}

/** 手动忽略一条。 */
export const removeMissing = (username: string, key: string): void => {
  const bucket = getBucket(username)
  if (!bucket.delete(key)) return
  scheduleFlush(username)
}
