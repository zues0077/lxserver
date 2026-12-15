/**
 * Ting Reader NAS 账号存储（2026-12）：管理员级全局配置，支持多条 NAS + 内外网双地址 + 密码加密。
 *
 * 参照 musicAccount/store.ts 的加密口径（aes-256-gcm + .music-account-key），但不碰 PLATFORMS /
 * music-accounts.json —— Ting Reader 是书源不是音乐平台，不能污染音乐搜索/歌单/换源候选。
 *
 * 数据结构（全局单文件 data/tingreader-nas.json）：
 *   {
 *     version: 1,
 *     nas: {
 *       "<id>": { id, name, internalUrl, publicUrl, username, passwordEnc, addedAt }
 *     }
 *   }
 *
 * 安全：密码只以密文落盘；对外 list/get 一律返回脱敏视图（不含 password/passwordEnc）。
 */
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

export interface TingNas {
  id: string
  name: string
  internalUrl: string
  publicUrl: string
  username: string
  passwordEnc: string
  addedAt: number
}

export interface TingNasPublic {
  id: string
  name: string
  internalUrl: string
  publicUrl: string
  username: string
  addedAt: number
  hasPassword: boolean
}

interface StoreShape {
  version: number
  nas: Record<string, TingNas>
}

const FILE_VERSION = 1
const DATA_FILE = 'tingreader-nas.json'
const KEY_FILE = '.music-account-key' // 与平台账号共用同一把本机密钥，避免多一把要备份

let cachedDir: string | null = null
function dataDir(): string {
  if (cachedDir) return cachedDir
  const dir = process.env.DATA_PATH || (global.lx?.dataPath) || path.join(process.cwd(), 'data')
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  cachedDir = dir
  return dir
}

function storeFile(): string {
  return path.join(dataDir(), DATA_FILE)
}

function loadKey(): Buffer {
  const keyPath = path.join(dataDir(), KEY_FILE)
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, 'utf-8').trim()
    if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex')
  }
  const key = crypto.randomBytes(32)
  fs.writeFileSync(keyPath, key.toString('hex'), { mode: 0o600 })
  return key
}

function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', loadKey(), iv)
  const enc = Buffer.concat([cipher.update(String(plain || ''), 'utf-8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`
}

function decrypt(payload: string): string {
  const [ivHex, tagHex, dataHex] = String(payload || '').split(':')
  if (!ivHex || !tagHex || !dataHex) throw new Error('Ting Reader 密码密文格式损坏')
  const decipher = crypto.createDecipheriv('aes-256-gcm', loadKey(), Buffer.from(ivHex, 'hex'))
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
  return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf-8')
}

const EMPTY: StoreShape = { version: FILE_VERSION, nas: {} }

function normalize(raw: any): StoreShape {
  if (!raw || typeof raw !== 'object') return { version: FILE_VERSION, nas: {} }
  const out: StoreShape = { version: FILE_VERSION, nas: {} }
  const nas = raw.nas && typeof raw.nas === 'object' ? raw.nas : {}
  for (const key of Object.keys(nas)) {
    const n = nas[key]
    if (!n || typeof n !== 'object') continue
    out.nas[String(key)] = {
      id: String(key),
      name: String(n.name || '').slice(0, 120),
      internalUrl: String(n.internalUrl || '').trim(),
      publicUrl: String(n.publicUrl || '').trim(),
      username: String(n.username || '').slice(0, 200),
      passwordEnc: String(n.passwordEnc || ''),
      addedAt: Number(n.addedAt) || Date.now(),
    }
  }
  return out
}

export function readStore(): StoreShape {
  try {
    if (!fs.existsSync(storeFile())) return { version: FILE_VERSION, nas: {} }
    return normalize(JSON.parse(fs.readFileSync(storeFile(), 'utf-8')))
  } catch {
    return { version: FILE_VERSION, nas: {} }
  }
}

function writeStore(store: StoreShape): void {
  const file = storeFile()
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch { /* windows 忽略 */ }
}

function normalizeUrl(raw: any): string {
  let s = String(raw || '').trim()
  if (!s) return ''
  s = s.replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s
  return s
}

function newId(): string {
  return 'nas' + crypto.randomBytes(4).toString('hex')
}

function toPublic(n: TingNas): TingNasPublic {
  return {
    id: n.id,
    name: n.name,
    internalUrl: n.internalUrl,
    publicUrl: n.publicUrl,
    username: n.username,
    addedAt: n.addedAt,
    hasPassword: !!n.passwordEnc,
  }
}

/** 公开列表（脱敏，无密码） */
export function listNas(): TingNasPublic[] {
  return Object.values(readStore().nas).map(toPublic)
}

/** 取单条（内部用，含密文） */
export function getNasById(id: string): TingNas | null {
  return readStore().nas[String(id || '')] || null
}

export interface AddNasInput {
  id?: string
  name?: string
  internalUrl?: string
  publicUrl?: string
  username?: string
  password?: string
}

/** 新增或更新 NAS；密码留空表示沿用旧密码（更新时） */
export function encryptPassword(password: string): string {
  return encrypt(password)
}

export function saveNas(input: AddNasInput): TingNasPublic {
  const internalUrl = normalizeUrl(input.internalUrl)
  const publicUrl = normalizeUrl(input.publicUrl)
  if (!internalUrl && !publicUrl) throw new Error('内网地址和公网地址至少要填一个')
  const store = readStore()
  const id = input.id && store.nas[input.id] ? String(input.id) : newId()
  const old = store.nas[id]
  const passwordEnc = input.password ? encrypt(input.password) : (old?.passwordEnc || '')
  if (!passwordEnc) throw new Error('密码不能为空')
  const n: TingNas = {
    id,
    name: String(input.name || 'Ting Reader').slice(0, 120),
    internalUrl,
    publicUrl,
    username: String(input.username || '').slice(0, 200),
    passwordEnc,
    addedAt: old?.addedAt || Date.now(),
  }
  store.nas[id] = n
  writeStore(store)
  tokenCache.delete(id) // 账号变更，token 作废
  return toPublic(n)
}

export function deleteNas(id: string): boolean {
  const store = readStore()
  if (!store.nas[id]) return false
  delete store.nas[id]
  writeStore(store)
  tokenCache.delete(id)
  return true
}

/** 取明文密码（仅供内部登录 Ting Reader，不对外） */
export function getPassword(n: TingNas): string {
  try { return decrypt(n.passwordEnc) } catch { return '' }
}

// ---------------- JWT token 缓存（按 nasId） ----------------
interface TokenEntry { token: string; exp: number }
const tokenCache = new Map<string, TokenEntry>()

export function setToken(nasId: string, token: string, expMs: number): void {
  tokenCache.set(String(nasId), { token, exp: expMs })
}

export function getCachedToken(nasId: string): string | null {
  const e = tokenCache.get(String(nasId))
  if (!e) return null
  // 提前 1 分钟过期，避免边界失效
  if (!e.exp || e.exp - 60_000 < Date.now()) { tokenCache.delete(String(nasId)); return null }
  return e.token
}

export function clearToken(nasId: string): void {
  tokenCache.delete(String(nasId))
}

// ---------------- 内外网地址自动选择 ----------------
/** 判断 IP 是否内网（含 IPv4-mapped IPv6） */
export function isInternalIp(ip: string): boolean {
  let s = String(ip || '').trim()
  if (s.startsWith('::ffff:')) s = s.slice(7)
  // 去掉端口（IPv4）
  s = s.split(':')[0]
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(s)) return false
  const p = s.split('.').map(Number)
  if (p.some((n) => n < 0 || n > 255)) return false
  if (p[0] === 10) return true
  if (p[0] === 192 && p[1] === 168) return true
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true
  if (p[0] === 127) return true
  if (p[0] === 169 && p[1] === 254) return true
  return false
}

/** 从请求提取来源 IP（优先反代头） */
export function clientIpFrom(req: any): string {
  const xff = req?.headers?.['x-forwarded-for']
  if (xff) return String(Array.isArray(xff) ? xff[0] : xff).split(',')[0].trim()
  const xri = req?.headers?.['x-real-ip']
  if (xri) return String(Array.isArray(xri) ? xri[0] : xri).trim()
  return String(req?.socket?.remoteAddress || '')
}

/**
 * 按访问者网络选 NAS 地址：同内网 → internalUrl（没有则 publicUrl）；外网 → publicUrl。
 * 只配了公网地址时一律用公网。
 */
export function resolveNasBaseUrl(nas: TingNas, req: any): string {
  const internal = !!isInternalIp(clientIpFrom(req))
  if (internal && nas.internalUrl) return nas.internalUrl
  return nas.publicUrl || nas.internalUrl || ''
}
