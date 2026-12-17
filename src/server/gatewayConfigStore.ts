/**
 * zues-ting 有声书网关的后台配置存储（2026-12-17）。
 *
 * - 地址/账号/密码落在 DATA_PATH/gateway-config.json，密码 AES-256-GCM 加密，
 *   与平台账号、Ting Reader NAS 共用同一把本机密钥 .music-account-key。
 * - 明文密码只用于发往网关，绝不通过任何接口回显；GET 只返回「有没有密码」。
 * - 生效优先级：后台配置优先，未配置时回退容器环境变量（兼容既有部署）。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

interface GatewayStore {
  version: number
  url: string
  user: string
  passwordEnc: string
  updatedAt: number
}

const FILE_VERSION = 1
const DATA_FILE = 'gateway-config.json'
const KEY_FILE = '.music-account-key' // 与平台账号 / Ting Reader NAS 共用，避免多一把要备份

let cachedDir: string | null = null
function dataDir(): string {
  if (cachedDir) return cachedDir
  const dir = process.env.DATA_PATH || ((global as any)?.lx?.dataPath) || path.join(process.cwd(), 'data')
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
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${enc.toString('hex')}`
}

function decrypt(payload: string): string {
  const [ivHex, tagHex, dataHex] = String(payload || '').split(':')
  if (!ivHex || !tagHex || !dataHex) throw new Error('网关密码密文格式损坏')
  const decipher = crypto.createDecipheriv('aes-256-gcm', loadKey(), Buffer.from(ivHex, 'hex'))
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
  return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf-8')
}

const EMPTY: GatewayStore = { version: FILE_VERSION, url: '', user: '', passwordEnc: '', updatedAt: 0 }

function normalize(raw: any): GatewayStore {
  if (!raw || typeof raw !== 'object') return { ...EMPTY }
  return {
    version: FILE_VERSION,
    url: String(raw.url || '').trim(),
    user: String(raw.user || '').trim(),
    passwordEnc: String(raw.passwordEnc || ''),
    updatedAt: Number(raw.updatedAt) || 0,
  }
}

export function readStore(): GatewayStore {
  try {
    if (!fs.existsSync(storeFile())) return { ...EMPTY }
    return normalize(JSON.parse(fs.readFileSync(storeFile(), 'utf-8')))
  } catch {
    return { ...EMPTY }
  }
}

function writeStore(store: GatewayStore): void {
  const file = storeFile()
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch { /* windows 忽略 */ }
}

export interface GatewayPublic {
  url: string
  user: string
  hasPassword: boolean
  configured: boolean
  updatedAt: number
  /** saved=后台保存的值；env=来自容器环境变量（后台未配置）；none=未配置 */
  source: 'saved' | 'env' | 'none'
  /** 密码是否来自环境变量（后台未单独设置） */
  passwordFromEnv: boolean
}

/**
 * 脱敏视图，供管理页展示。后台未配置时回退到 env，让用户看到当前生效的地址/账号，
 * 但密码永远只给「有没有」，不回明文。
 */
export function toPublic(): GatewayPublic {
  const s = readStore()
  if (s.url) {
    return {
      url: s.url, user: s.user, hasPassword: !!s.passwordEnc, configured: true,
      updatedAt: s.updatedAt, source: 'saved', passwordFromEnv: false,
    }
  }
  const envUrl = (process.env.AUDIOBOOK_GATEWAY_URL || '').replace(/\/+$/, '')
  return {
    url: envUrl,
    user: process.env.AUDIOBOOK_GATEWAY_USER || '',
    hasPassword: !!(process.env.AUDIOBOOK_GATEWAY_PASS || ''),
    configured: !!envUrl,
    updatedAt: 0,
    source: envUrl ? 'env' : 'none',
    passwordFromEnv: !!(process.env.AUDIOBOOK_GATEWAY_PASS || ''),
  }
}

export interface GatewayInput {
  url?: string
  user?: string
  password?: string
}

/** 保存配置；密码留空 = 沿用旧密码，若从未保存过则把当前 env 密码固化进来（避免只改地址后丢认证） */
export function saveGatewayConfig(input: GatewayInput): GatewayPublic {
  let url = String(input.url || '').trim().replace(/\/+$/, '')
  if (url && !/^https?:\/\//i.test(url)) throw new Error('网关地址必须以 http:// 或 https:// 开头')
  const user = String(input.user || '').trim()
  const s = readStore()
  let passwordEnc: string
  if (input.password) {
    passwordEnc = encrypt(input.password)
  } else if (s.passwordEnc) {
    passwordEnc = s.passwordEnc
  } else {
    passwordEnc = process.env.AUDIOBOOK_GATEWAY_PASS ? encrypt(process.env.AUDIOBOOK_GATEWAY_PASS) : ''
  }
  const next: GatewayStore = { version: FILE_VERSION, url, user, passwordEnc, updatedAt: Date.now() }
  writeStore(next)
  return toPublic()
}

/** 取明文配置，仅供服务端发往网关使用，绝不外泄 */
export function getPlainConfig(): { baseUrl: string; user: string; pass: string } {
  const s = readStore()
  if (s.url) {
    let pass = ''
    try { pass = s.passwordEnc ? decrypt(s.passwordEnc) : '' } catch { /* 密文损坏当空密码 */ }
    return { baseUrl: s.url.replace(/\/+$/, ''), user: s.user, pass }
  }
  return {
    baseUrl: (process.env.AUDIOBOOK_GATEWAY_URL || '').replace(/\/+$/, ''),
    user: process.env.AUDIOBOOK_GATEWAY_USER || '',
    pass: process.env.AUDIOBOOK_GATEWAY_PASS || '',
  }
}
