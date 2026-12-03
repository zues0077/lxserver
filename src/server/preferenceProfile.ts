/**
 * 喜好电台用户画像（阶段2）：分用户持久化「曲风标签 + 种子艺人」，供登录用户多端同步。
 *
 * 参照上游 lxserver ratingPreferences.ts / radioStations.ts 的模式：
 *   - 存 data/users/<user>/preferenceProfile.json
 *   - 整文件覆写 + tmp+rename 原子写，避免写一半被读到脏数据
 *   - 仅登录用户使用；未登录用户完全依赖浏览器 localStorage，体验不变
 *
 * 数据结构：
 *   { version:1, tags:[...], artists:[{name,source?}...], updatedAt:number }
 */
import fs from 'fs'
import path from 'path'

export interface SeedArtist {
  name: string
  source?: string
}

export interface PreferenceProfile {
  version: number
  tags: string[]
  artists: SeedArtist[]
  updatedAt: number
}

const EMPTY: PreferenceProfile = { version: 1, tags: [], artists: [], updatedAt: 0 }

function getUserStoreFile(username: string): string {
  // 延迟 require：单测只 import normalizeProfile 时不触发 user/data.ts 顶层依赖 global.lx
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { getUserDirname } = require('@/user')
  const userPath = (global.lx && global.lx.userPath) || path.join(process.cwd(), 'data', 'users')
  const userDir = path.join(userPath, getUserDirname(username || 'default'))
  return path.join(userDir, 'preferenceProfile.json')
}

export function normalizeProfile(raw: any): PreferenceProfile {
  if (!raw || typeof raw !== 'object') return { ...EMPTY }
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((t: any) => String(t || '').trim()).filter(Boolean).slice(0, 16)
    : []
  const artistNames = new Set<string>()
  const artists = Array.isArray(raw.artists)
    ? raw.artists.map((a: any) => {
        if (typeof a === 'string') return { name: a.trim() }
        const name = String(a?.name || '').trim()
        return name ? { name, source: a?.source ? String(a.source) : undefined } : null
      }).filter((a: any) => {
        if (!a || !a.name || artistNames.has(a.name)) return false
        artistNames.add(a.name)
        return true
      }).slice(0, 16)
    : []
  return {
    version: 1,
    tags,
    artists: artists as SeedArtist[],
    updatedAt: Number.isFinite(raw.updatedAt) ? Number(raw.updatedAt) : 0,
  }
}

/** 读取用户画像；不存在返回空画像 */
export function getPreferenceProfile(username: string): PreferenceProfile {
  const storeFile = getUserStoreFile(username)
  try {
    if (fs.existsSync(storeFile)) {
      return normalizeProfile(JSON.parse(fs.readFileSync(storeFile, 'utf-8')))
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      console.error('[喜好电台] 读取用户画像异常:', err)
    }
  }
  return { ...EMPTY }
}

/** 写入用户画像（tmp+rename 原子写），返回写入后的画像 */
export function setPreferenceProfile(username: string, input: any): PreferenceProfile {
  const profile = normalizeProfile(input)
  profile.updatedAt = Date.now()
  const storeFile = getUserStoreFile(username)
  const dir = path.dirname(storeFile)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const tmp = storeFile + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(profile, null, 2), 'utf-8')
  fs.renameSync(tmp, storeFile)
  return profile
}
