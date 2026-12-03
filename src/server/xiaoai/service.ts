import os from 'node:os'
import { MinaAuth, type LoginResult, type QRPollResult, type TokenInfo } from './auth'
import { MinaClient, PLAY_STATUS_PAUSED, PLAY_STATUS_PLAYING, type MinaDevice, type PlayOutcome } from './client'
import { liveStreamCount, retireStreams } from './stream'
import { isScreenDevice } from './screen'
import { DEFAULT_MUSIC_AUDIO_ID, needUseMusicApi } from './constants'
import { isFfmpegAvailable } from './transcode'
import { syncLog } from '../../utils/log4js'
// 曲名比对：区分「全角/半角写法差异」与「真错版（DJ vs Live）」，避免告警刷屏淹没真问题
import { compareSongTitles } from '../../utils/songTitleCompare'
import { httpRequest } from './http'
import {
  loadConfig,
  normalizeMp3Policy,
  saveConfig,
  loadToken,
  saveToken,
  normalizeDevice,
  type XiaoAiConfig,
  type XiaoAiDevice,
} from './config'

/** 单个设备的操作结果 */
export interface DeviceActionResult {
  deviceId: string
  name: string
  ok: boolean
  error?: string
  /** 暂停操作的最终结果：paused 正常暂停 / stopped 降级为停止（无法原位续播） */
  state?: 'paused' | 'stopped' | 'failed'
}

/**
 * 设备上报的秒数/毫秒数换算成毫秒。
 *
 * 为什么不能统一按 duration 判档位：同一份 status 里 **position 和 duration 可能用不同单位**。
 * 实测（2026-11-02，酷狗/QQ 部分歌）`position=2979`（毫秒）而 `duration=1`（秒），
 * 旧逻辑按 duration 判出「秒」再乘到 position 上 → pos=2979000ms / dur=1000ms，
 * progressRatio 恒为 1，watchdog 立刻判「临近结尾」自动切歌。
 * 现在拿投送时已知的时长当标尺：position 超不过曲长，超过就是毫秒；duration 取更贴近的那个。
 */
export const resolvePositionMs = (raw: number, expectedMs = 0): number => {
  const v = Number(raw)
  if (!Number.isFinite(v) || v <= 0) return 0
  if (expectedMs > 0) {
    // 若按秒换算会超过曲长，说明原值本身就是毫秒
    return Math.round(v * 1000 > expectedMs * 1.2 ? v : v * 1000)
  }
  return Math.round(v < 10000 ? v * 1000 : v)
}

export const resolveDurationMs = (raw: number, expectedMs = 0): number => {
  const v = Number(raw)
  if (!Number.isFinite(v) || v <= 0) return expectedMs > 0 ? Math.round(expectedMs) : 0
  if (expectedMs > 0) {
    const asMs = v
    const asSec = v * 1000
    const best = Math.abs(asMs - expectedMs) <= Math.abs(asSec - expectedMs) ? asMs : asSec
    // 两个候选都离已知时长太远：设备给的是垃圾值（如 duration=1），直接用已知时长
    if (Math.abs(best - expectedMs) > expectedMs * 0.5) return Math.round(expectedMs)
    return Math.round(best)
  }
  return Math.round(v < 10000 ? v * 1000 : v)
}

/** 对外暴露的配置（含设备与登录状态，不含任何凭据） */
export interface XiaoAiPublicConfig {
  configured: boolean
  loginState: 'none' | 'valid' | 'expired'
  loginMethod: string
  account: string
  serverBaseUrl: string
  /** 服务端探测到的局域网地址建议值（形如 http://192.168.1.10:9527），供界面一键填入 */
  suggestedBaseUrl: string
  streamPath: string
  keepLight: boolean
  /** 触屏音箱显示封面与歌词（默认关闭，开启后可能改播小米云端试听） */
  touchscreenLyrics: boolean
  /** 投送前先缓存整首音频 */
  cacheBeforePlay: boolean
  /** 推送格式统一转 mp3（兼容字段，等价于 mp3Policy !== 'off'） */
  unifyMp3: boolean
  /** 投送格式策略：auto 原生可播直投 / always 一律转 mp3 / off 一律直投 */
  mp3Policy: 'auto' | 'always' | 'off'
  /** 切歌提前量偏移（秒，-30..30） */
  songTransitionOffset: number
  /** 转码时的尾部淡出秒数 */
  fadeOutSec: number
  /** 上一次设置的音量（0-100），界面回填用；真值以设备上报为准 */
  volume: number
  /** 兜底封面用的曲库 audioID（曲库没命中时用它那首歌的封面兜底） */
  defaultCoverAudioId: string
  /** 曲库未命中时改走纯直链（不带曲库 audioID，屏幕不会显示别的歌） */
  unmatchedDirectUrl: boolean
  /** 曲库未命中时按「设备有没有屏幕」自动选择（默认 true） */
  unmatchedDirectByModel: boolean
  /** 判定「带屏幕」的型号名单（hardware 代号，大写） */
  screenModels: string[]
  /** 单台设备的人工覆盖（deviceID → 是否有屏幕） */
  screenOverrides: Record<string, boolean>
  /** ffmpeg 是否可用（不可用时 mp3 统一自动降级，界面据此提示） */
  ffmpegAvailable: boolean
  disabledModels: string[]
  selectedDeviceIds: string[]
  devices: XiaoAiDevice[]
  lastSyncAt: number | null
}

/** audioID 缓存有效期与容量上限 */
const AUDIO_ID_CACHE_TTL_MS = 30 * 60 * 1000
const AUDIO_ID_CACHE_MAX = 300

/**
 * 同一设备 + 同一首歌的重复投送去重窗口。
 * 前端一次点击会在 200ms 内打出两三个 /play（每次签新地址，所以只能按曲目去重），
 * 重复下发会把音箱刚起的拉流打断（见 recentPushes 注释）。
 *
 * 3 秒太短：线上实测同一首 6.3 秒后又被投一次（自动下一首 + 用户点播各命中一次），
 * 音箱被两次投送来回打断，听感就是「同一首播两遍、下一首又重来」。放宽到 10 秒，
 * 但保留 env 覆盖，需要「连点两次立刻重播」时可以调回去。
 */
const PUSH_DEDUPE_MS = Math.max(1000, Number(process.env.XIAOAI_PUSH_DEDUPE_MS) || 10000)

/** 是否私有网段 IPv4（10/8、172.16-31、192.168/16） */
const isPrivateIPv4 = (ip: string) => {
  const parts = String(ip || '').split('.').map(item => Number(item))
  if (parts.length !== 4 || parts.some(item => !Number.isInteger(item))) return false
  const [a, b] = parts
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return a === 192 && b === 168
}

/**
 * 探测本机可被音箱访问的局域网地址。
 *
 * 音箱只会照 URL 拉流，填 127.0.0.1 时它会请求自己，所以界面需要一个真实可路由的地址。
 * 参考 songloft-player 的 LanAddress：跳过回环、链路本地与容器/虚拟网卡，取第一个私有网段地址。
 */
const suggestLanBaseUrl = (): string => {
  try {
    const port = String(process.env.PORT || 9527)
    const interfaces = os.networkInterfaces()
    for (const [name, list] of Object.entries(interfaces)) {
      // 跳过容器与虚拟网卡，避免给出 docker0/br-xxx 之类的地址
      if (/^(docker|br-|veth|virbr|vmnet|tailscale|zt)/i.test(name)) continue
      for (const item of list || []) {
        if (item.internal) continue
        if (item.family !== 'IPv4' && (item.family as unknown) !== 4) continue
        if (!isPrivateIPv4(item.address)) continue
        return `http://${item.address}:${port}`
      }
    }
  } catch {
    /* 枚举失败时不给建议值，前端按原逻辑走 */
  }
  return ''
}

/** 浏览器访问本服务时的地址，判断是否值得直接拿来当建议值 */
const USELESS_HOST = /^(https?:\/\/)?(localhost|127\.|0\.0\.0\.0|\[?::1\]?)/i

/**
 * 优先用浏览器请求的来源地址作为建议值。
 *
 * 容器部署时网卡地址是内网假地址（fnOS 容器网络常见 10.201.x.x），
 * 端口也是容器内端口（如 9527），音箱根本连不上；
 * 而请求来源天然就是用户在浏览器里打开这份页面的地址（如 http://192.168.1.10:9527），
 * 音箱和浏览器处在同一个局域网，这个地址才是可达的。
 */
const suggestBaseUrl = (origin?: string): string => {
  const value = String(origin || '').trim().replace(/\/+$/, '')
  if (value && !USELESS_HOST.test(value)) return value
  return suggestLanBaseUrl()
}

class XiaoAiService {
  private auth = new MinaAuth()
  private client: MinaClient | null = null
  private inited = false
  /** ffmpeg 可用性（异步探测结果；未探测完时按可用处理，避免界面闪一下"不可用"） */
  private ffmpegReady = true
  /**
   * 由 server 注入：本次投送之后音箱有没有真的来拉我们这一路流。
   * 用来分辨「曲库把 audioID 标成试听」与「音箱真的去播了云端试听」——
   * 前者只是元数据，后者才会导致播错歌。
   */
  private streamPulledProbe: (() => boolean) | null = null

  /**
   * 重复投送合并账本：`设备ID|歌名|歌手` → 上次下发结果。
   *
   * 背景（2026-11-05 246 实测）：前端一次点击会并发打出 2~3 个 /play（实测间隔 229ms、
   * 另有 9s 后缓存就绪再打一个）。音箱收到第二次 player_play_music 会把刚起来的拉流
   * 作废重来，最坏直接卡进「拉了不播」——/status 长期 paused + pos=0，设备每 10 秒
   * 重连一次、每次只读 3.4MB 就断，屏上最后报「播放遇到问题，稍后再试」。用户听感就是
   * 「切歌半天还是上一首」。同一地址 3 秒内只下发一次即可避免这种自伤。
   */
  private recentPushes = new Map<string, { at: number; outcome: PlayOutcome }>()

  private sweepRecentPushes() {
    const now = Date.now()
    for (const [key, item] of this.recentPushes) {
      if (now - item.at > PUSH_DEDUPE_MS) this.recentPushes.delete(key)
    }
  }

  setStreamPulledProbe(fn: () => boolean) {
    this.streamPulledProbe = fn
  }

  /** 首次使用时从磁盘恢复登录态 */
  private ensureInit() {
    if (this.inited) return
    this.inited = true
    const token = loadToken()
    if (token) this.auth.restoreToken(token)
    void isFfmpegAvailable().then(ok => {
      this.ffmpegReady = ok
    })
  }

  /** 当前登录态 */
  getLoginState(): 'none' | 'valid' | 'expired' {
    this.ensureInit()
    const token = this.auth.getToken()
    if (!token?.serviceToken) return 'none'
    return this.auth.isTokenValid() ? 'valid' : 'expired'
  }

  getPublicConfig(origin?: string): XiaoAiPublicConfig {
    this.ensureInit()
    const config = loadConfig()
    const token = this.auth.getToken()
    return {
      configured: !!token?.serviceToken,
      loginState: this.getLoginState(),
      loginMethod: token?.loginMethod || '',
      account: token?.account ? maskAccount(token.account) : config.account ? maskAccount(config.account) : '',
      serverBaseUrl: config.serverBaseUrl,
      suggestedBaseUrl: suggestBaseUrl(origin),
      streamPath: config.streamPath || '/api/music/xiaoai/stream',
      keepLight: config.keepLight !== false,
      // 修历史不一致：loadConfig 的默认是 false，这里原本写成 `!== false`，
      // 导致界面显示「已开启」而实际走的是直投，用户以为开了却没生效
      cacheBeforePlay: config.cacheBeforePlay === true,
      unifyMp3: config.unifyMp3 !== false,
      mp3Policy: config.mp3Policy || (config.unifyMp3 === false ? 'off' : 'auto'),
      songTransitionOffset: config.songTransitionOffset || 0,
      fadeOutSec: config.fadeOutSec ?? 1.5,
      volume: Number.isFinite(Number(config.volume)) ? Number(config.volume) : 50,
      defaultCoverAudioId: config.defaultCoverAudioId || DEFAULT_MUSIC_AUDIO_ID,
      unmatchedDirectUrl: config.unmatchedDirectUrl === true,
      unmatchedDirectByModel: config.unmatchedDirectByModel !== false,
      screenModels: config.screenModels,
      screenOverrides: config.screenOverrides || {},
      ffmpegAvailable: this.ffmpegReady,
      touchscreenLyrics: config.touchscreenLyrics === true,
      disabledModels: config.disabledModels,
      selectedDeviceIds: config.selectedDeviceIds,
      devices: config.devices,
      lastSyncAt: config.lastSyncAt,
    }
  }

  updateConfig(patch: Record<string, unknown>, origin?: string): XiaoAiPublicConfig {
    const next: Partial<XiaoAiConfig> = {}
    if (patch.serverBaseUrl !== undefined) next.serverBaseUrl = String(patch.serverBaseUrl || '').trim()
    if (patch.streamPath !== undefined) next.streamPath = String(patch.streamPath || '').trim() || '/api/music/xiaoai/stream'
    if (patch.keepLight !== undefined) next.keepLight = !!patch.keepLight
    if (patch.touchscreenLyrics !== undefined) next.touchscreenLyrics = !!patch.touchscreenLyrics
    if (patch.cacheBeforePlay !== undefined) next.cacheBeforePlay = !!patch.cacheBeforePlay
    if (patch.unifyMp3 !== undefined) next.unifyMp3 = !!patch.unifyMp3
    if (patch.mp3Policy !== undefined) {
      const policy = normalizeMp3Policy(patch.mp3Policy, patch.unifyMp3)
      next.mp3Policy = policy
      // 两个字段保持同义，避免「策略=auto 但 unifyMp3=false」这种自相矛盾的落盘
      next.unifyMp3 = policy !== 'off'
    }
    if (patch.songTransitionOffset !== undefined) next.songTransitionOffset = Number(patch.songTransitionOffset) || 0
    if (patch.fadeOutSec !== undefined) next.fadeOutSec = Number(patch.fadeOutSec) || 0
    if (patch.volume !== undefined) next.volume = Number(patch.volume)
    if (patch.defaultCoverAudioId !== undefined) {
      next.defaultCoverAudioId = String(patch.defaultCoverAudioId || '').trim() || DEFAULT_MUSIC_AUDIO_ID
    }
    if (patch.unmatchedDirectUrl !== undefined) next.unmatchedDirectUrl = patch.unmatchedDirectUrl === true
    if (patch.unmatchedDirectByModel !== undefined) next.unmatchedDirectByModel = patch.unmatchedDirectByModel !== false
    if (patch.screenModels !== undefined) next.screenModels = Array.isArray(patch.screenModels) ? patch.screenModels.map(String) : []
    if (patch.screenOverrides !== undefined) {
      const raw = patch.screenOverrides
      next.screenOverrides = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? Object.fromEntries(
          Object.entries(raw as Record<string, unknown>)
            .map(([key, value]) => [String(key).trim(), value] as const)
            .filter(([key, value]) => key && typeof value === 'boolean'),
        ) as Record<string, boolean>
        : {}
    }
    if (patch.disabledModels !== undefined) next.disabledModels = Array.isArray(patch.disabledModels) ? patch.disabledModels.map(String) : []
    if (patch.selectedDeviceIds !== undefined) {
      next.selectedDeviceIds = Array.isArray(patch.selectedDeviceIds) ? patch.selectedDeviceIds.map(String) : []
    }
    saveConfig(next)
    return this.getPublicConfig(origin)
  }

  // ===== 登录 =====

  /** 扫码登录第一步：拿二维码 */
  async startQrLogin() {
    this.ensureInit()
    const info = await this.auth.getQRCode()
    if (!info) throw new Error('获取二维码失败，请稍后重试')
    // 顺手由服务端把二维码图片取回来转成 data URL：
    // 这样浏览器不用直连 account.xiaomi.com 也能显示二维码（内网/受限网络下更稳）。
    let imageDataUrl = ''
    if (info.qrcodeUrl) {
      try {
        const res = await httpRequest(info.qrcodeUrl, { binary: true, timeoutMs: 15000 })
        if (res.binary?.length) {
          const contentType = String(res.headers['content-type'] || 'image/png').split(';')[0].trim()
          imageDataUrl = `data:${contentType};base64,${res.binary.toString('base64')}`
        }
      } catch (error: any) {
        console.warn('[XiaoAi] 二维码图片获取失败，回退为直链:', error?.message || error)
      }
    }
    return { qrcodeUrl: info.qrcodeUrl, loginUrl: info.loginUrl, qrcodeImage: imageDataUrl }
  }

  /** 扫码登录第二步：轮询状态；成功后自动持久化登录态 */
  async pollQrLogin(): Promise<QRPollResult> {
    const result = await this.auth.pollQRCode()
    if (result.state === 'confirmed' && result.tokenInfo) this.persistToken(result.tokenInfo)
    return result
  }

  async loginWithPassword(account: string, password: string): Promise<LoginResult> {
    this.ensureInit()
    if (!account || !password) throw new Error('请填写小米账号与密码')
    const result = await this.auth.loginWithPassword(account, password)
    if (result.state === 'success' && result.tokenInfo) this.persistToken(result.tokenInfo)
    else if (result.state === 'success') this.persistToken(this.auth.getToken()!)
    return result
  }

  async loginWithCaptcha(captcha: string): Promise<LoginResult> {
    const result = await this.auth.loginWithCaptcha(captcha)
    if (result.state === 'success' && result.tokenInfo) this.persistToken(result.tokenInfo)
    return result
  }

  async loginWithVerifyCode(code: string): Promise<LoginResult> {
    const result = await this.auth.loginWithVerifyCode(code)
    if (result.state === 'success' && result.tokenInfo) this.persistToken(result.tokenInfo)
    return result
  }

  /** 用浏览器 Cookie 里的 passToken + userId 直接登录 */
  async loginByCookie(params: { passToken: string; userId: string; cUserId?: string }): Promise<LoginResult> {
    this.ensureInit()
    const passToken = String(params.passToken || '').trim()
    const userId = String(params.userId || '').trim()
    if (!passToken || !userId) throw new Error('请填写 passToken 与 userId')
    const result = await this.auth.loginByPassToken(passToken, userId, String(params.cUserId || '').trim())
    if (result.state === 'success' && result.tokenInfo) this.persistToken(result.tokenInfo)
    return result
  }

  /** 退出登录：清空内存与磁盘上的凭据 */
  logout() {
    this.ensureInit()
    this.auth = new MinaAuth()
    this.client = null
    saveToken(null)
    saveConfig({ selectedDeviceIds: [], devices: [], lastSyncAt: null })
    return { ok: true }
  }

  private persistToken(token: TokenInfo) {
    saveToken(token)
    if (this.client) this.client.updateToken(token)
    if (token.account) saveConfig({ account: token.account })
  }

  // ===== 设备 =====

  /** 拉取设备列表（refresh=false 且有缓存时直接用缓存） */
  async listDevices(refresh = false): Promise<{ devices: XiaoAiDevice[]; lastSyncAt: number | null; selectedDeviceIds: string[] }> {
    this.ensureInit()
    const config = loadConfig()
    if (!refresh && config.devices.length) {
      return { devices: config.devices, lastSyncAt: config.lastSyncAt, selectedDeviceIds: config.selectedDeviceIds }
    }
    const client = await this.getClient()
    const list = await client.getDeviceList()
    const devices = list.map(normalizeDevice).filter(item => item.deviceID)
    // 清掉已失效的选中项
    const selected = config.selectedDeviceIds.filter(id => devices.some(device => device.deviceID === id))
    const lastSyncAt = Date.now()
    saveConfig({ devices, selectedDeviceIds: selected, lastSyncAt })
    return { devices, lastSyncAt, selectedDeviceIds: selected }
  }

  /** 组装好的设备清单（含用户选中的设备） */
  private async resolveTargets(deviceIds?: string[]): Promise<Array<{ deviceID: string; name: string; hardware: string }>> {
    const config = loadConfig()
    const ids = Array.isArray(deviceIds) && deviceIds.length ? deviceIds : config.selectedDeviceIds
    if (!ids.length) throw new Error('请先在小爱设置里选择要播放的设备')
    const devices = config.devices.length ? config.devices : (await this.listDevices(true)).devices
    return ids.map(id => {
      const found = devices.find(device => device.deviceID === id)
      return { deviceID: id, name: found?.name || id, hardware: found?.hardware || '' }
    })
  }

  /** 把一次设备操作 fan-out 到多个设备，单个设备失败不影响其它设备 */
  private async fanOut(
    deviceIds: string[] | undefined,
    action: string,
    run: (client: MinaClient, deviceId: string, hardware: string) => Promise<boolean | { ok: boolean; error?: string }>
  ): Promise<DeviceActionResult[]> {
    const targets = await this.resolveTargets(deviceIds)
    const client = await this.getClient()
    return Promise.all(
      targets.map(async target => {
        try {
          const outcome = await run(client, target.deviceID, target.hardware)
          const ok = typeof outcome === 'boolean' ? outcome : outcome.ok
          const error = typeof outcome === 'boolean' ? undefined : outcome.error
          // 失败原因一定要带出去：不然上层日志只能写「设备未受理」，
          // 用户反馈「点了没反应」时无法区分云端拒绝 / 设备拒绝 / 鉴权失效。
          return error ? { deviceId: target.deviceID, name: target.name, ok, error } : { deviceId: target.deviceID, name: target.name, ok }
        } catch (error: any) {
          console.warn(`[XiaoAi] ${action} 失败 (${target.name}):`, error?.message || error)
          return { deviceId: target.deviceID, name: target.name, ok: false, error: error?.message || String(error) }
        }
      })
    )
  }

  // ===== 播放控制 =====

  /**
   * 投播：把同一个音频直链同时推给多台音箱。
   * streamUrl 必须是对音箱可达的地址（通常是本服务的签名中转地址）。
   *
   * 触屏机型走 player_play_music 时，会先按「歌名 + 歌手」去小米曲库搜真实 audioID，
   * 这样音箱屏幕上能显示对应封面与歌词（搜不到则回退默认封面）。
   */
  async play(params: { streamUrl: string; deviceIds?: string[]; song?: { name?: string; singer?: string }; force?: boolean }) {
    const streamUrl = String(params.streamUrl || '').trim()
    if (!streamUrl) throw new Error('缺少可投送的播放地址')
    const force = params.force === true
    if (!force) this.sweepRecentPushes()
    const config = loadConfig()
    const songName = String(params.song?.name || '').trim()
    const singer = String(params.song?.singer || '').trim()
    /** 本次各设备实际下发的 audioID，用于判断「曲名不一致」是否为预期（占位封面的曲名不是这首歌） */
    const usedAudioIds: string[] = []
    /** 设备 → 实际下发的曲库 audioID，拉流守门要知道「有没有带曲库 ID」 */
    const audioIds: Record<string, string> = {}
    /** 设备 → 名称：判断「有没有屏幕」时名字里的「触屏」是 hardware 名单之外的兜底 */
    const deviceNames = new Map<string, string>()
    try {
      for (const target of await this.resolveTargets(params.deviceIds)) deviceNames.set(target.deviceID, target.name)
    } catch {
      /* 拿不到名字不影响投送，按 hardware 判定 */
    }
    const results = await this.fanOut(params.deviceIds, 'play', async (client, deviceId, hardware) => {
      // 同一设备 + 同一首歌 3 秒内重复投送：直接复用上次结果，不再向设备重复下发。
      // 注意 key 不能带 streamUrl——每次 /play 都会签出新的地址，带地址等于永远去重不上。
      // 重复的 player_play_music 会让音箱把刚起的拉流作废重来，实测能把它卡成「拉了不播」。
      const dedupeKey = `${deviceId}|${songName}|${singer}`
      // force=true 用于「换版本重投」：歌名歌手没变但音源变了，必须真的重新下发，
      // 否则会被 PUSH_DEDUPE_MS 窗口吞掉，用户点了换版本却没反应。
      const dup = force ? undefined : this.recentPushes.get(dedupeKey)
      if (dup) {
        const line = `[XiaoAi] 重复投送已合并（${((Date.now() - dup.at) / 1000).toFixed(1)}s 内同曲目，跳过重复下发） → ${deviceId}`
        console.log(line)
        syncLog.info(line)
        if (dup.outcome.ok) {
          usedAudioIds.push(dup.outcome.audioId || '')
          if (dup.outcome.audioId) audioIds[deviceId] = dup.outcome.audioId
        }
        return { ok: dup.outcome.ok, error: dup.outcome.error }
      }
      const musicApiModel = needUseMusicApi(hardware, config.disabledModels)
      // 歌词模式只在「走 player_play_music 的触屏机型 + 有歌名」时开启；
      // 开启后 client 会强制 audio_type='MUSIC'，与灯环开关彻底解耦
      const lyricsWanted = config.touchscreenLyrics === true && musicApiModel && !!songName
      let audioId: string | undefined
      if (lyricsWanted) {
        const resolved = await this.resolveAudioId(client, songName, singer)
        // 没搜到真实 audioID 时不要把它当"搜到了"传下去，让 client 走「默认封面」分支
        audioId = resolved && resolved !== DEFAULT_MUSIC_AUDIO_ID ? resolved : undefined
      }
      // 曲库没收录这首歌时的三种取舍：
      //  - 带屏机型（默认）：带兜底封面 audioID → 屏幕有封面/歌词，但曲名是占位曲目；
      //  - 无屏机型（默认）：不带任何曲库 audioID，直接 player_play_url（反正没屏幕可显示）；
      //  - unmatchedDirectUrl=true：强制所有机型走直链（屏幕不会再出现别人的歌名，代价是没有封面歌词）。
      // 单台设备的人工覆盖优先：新型号不在库里时，用户在设置页按台选「有屏/无屏」即可。
      const override = config.screenOverrides?.[deviceId]
      const screenDevice = typeof override === 'boolean'
        ? override
        : isScreenDevice(hardware, deviceNames.get(deviceId) || '', config.screenModels)
      const directByModel = config.unmatchedDirectByModel !== false && !screenDevice
      const directUrlOnMiss = lyricsWanted && !audioId && (config.unmatchedDirectUrl === true || directByModel)
      if (directUrlOnMiss) {
        const why = config.unmatchedDirectUrl === true ? 'unmatchedDirectUrl' : '无屏机型'
        const missLine = `[XiaoAi] 曲库未命中，按 ${why} 改走直链（不做曲库封面）：${songName}${singer ? ` - ${singer}` : ''}（${hardware || '未知型号'}${screenDevice ? '｜带屏' : '｜无屏'}）`
        console.log(missLine)
        syncLog.warn(missLine)
      }
      const outcome = await client.playUrlDetailed(deviceId, streamUrl, hardware, {
        keepLight: config.keepLight !== false,
        disabledModels: config.disabledModels,
        audioId: directUrlOnMiss ? undefined : audioId,
        lyricsMode: lyricsWanted && !directUrlOnMiss,
        forceUrlMode: directUrlOnMiss,
      })
      if (outcome.ok) {
        usedAudioIds.push(outcome.audioId || '')
        if (outcome.audioId) audioIds[deviceId] = outcome.audioId
        this.recentPushes.set(dedupeKey, { at: Date.now(), outcome })
        const idPart = outcome.audioId ? `（）audioID=${outcome.audioId}` : ''
        const lyricPart = lyricsWanted ? '｜歌词模式' : ''
        const line = `[XiaoAi] 下发方式 ${outcome.via}${idPart}${lyricPart} → ${deviceId}`
        console.log(line)
        // 同时写进文件日志：容器部署时 stdout 在外部看不到，
        // 「到底走了哪条回退分支」是排查触屏歌词问题最关键的线索
        syncLog.info(line)
      }
      return { ok: outcome.ok, error: outcome.error }
    })
    const label = songName ? `${songName}${singer ? ` - ${singer}` : ''}` : '未命名曲目'
    for (const item of results) {
      if (item.ok) {
        console.log(`[XiaoAi] 已下发播放 ${label} → ${item.name || item.deviceId}`)
      } else {
        console.warn(`[XiaoAi] 播放下发失败 ${label} → ${item.name || item.deviceId}: ${item.error || '设备未受理'}`)
      }
    }
    // 投送后做一次「播的到底是不是这首歌」的自检：
    // 带上曲库 audioID 时音箱可能转去播小米云端资源（VIP 歌只有 30 秒试听），
    // 表现就是播错歌 / 断断续续，这里把它写进日志，免得用户只看到「能播但不对劲」。
    const firstOk = results.find(item => item.ok)
    if (firstOk) {
      // 曲库没搜到这首歌时下发的是「兜底封面 audioID」，音箱回报的曲名就是那首歌的名字，
      // 拿它和真实歌名比必然不一致，属预期状态，不该报警。
      // 兜底 ID 有两个来源：内置 DEFAULT_MUSIC_AUDIO_ID，以及用户配置的 defaultCoverAudioId
      //（17950 上后者被配成《所念皆星河》，只认前者会让每次未命中都白报一条「播错歌」）。
      const coverAudioId = String(config.defaultCoverAudioId || '').trim() || DEFAULT_MUSIC_AUDIO_ID
      const placeholderOnly =
        usedAudioIds.length > 0 &&
        usedAudioIds.every(id => !id || id === DEFAULT_MUSIC_AUDIO_ID || id === coverAudioId)
      setTimeout(() => {
        void this.getStatus(firstOk.deviceId)
          .then(status => this.reportPlaybackMismatch(status, songName, placeholderOnly))
          .catch(() => {})
      }, 3000)
    }
    return { results, success: results.some(item => item.ok), song: params.song || null, audioIds }
  }

  /**
   * 拉流守门的补救动作：换「默认封面」audioID 重发（仍然走 Music API，能出声，只是没有封面歌词）。
   * 服务端只在这里避开曲库那一版，其余行为与正常投送一致。
   */
  async replayWithPlaceholder(params: { deviceIds?: string[]; streamUrl: string }) {
    if (!String(params.streamUrl || '').trim()) throw new Error('缺少可投送的播放地址')
    const config = loadConfig()
    // 换「默认封面」也用用户在设置里选的兜底 audioID（默认 Theme Of Loft）
    const coverAudioId = String(config.defaultCoverAudioId || '').trim() || DEFAULT_MUSIC_AUDIO_ID
    const results = await this.fanOut(params.deviceIds, 'play', async (client, deviceId, hardware) => {
      const outcome = await client.playUrlDetailed(deviceId, params.streamUrl, hardware, {
        keepLight: config.keepLight !== false,
        disabledModels: config.disabledModels,
        audioId: coverAudioId,
        lyricsMode: false,
      })
      if (outcome.ok) {
        const line = `[XiaoAi] 补救重发 ${outcome.via}（）audioID=${coverAudioId} → ${deviceId}`
        console.log(line)
        syncLog.warn(line)
      }
      return { ok: outcome.ok, error: outcome.error }
    })
    return { results, success: results.some(item => item.ok) }
  }

  /**
   * 最后一级兜底：player_play_url 纯直链，完全不碰小米曲库。
   * 触屏上会退回默认封面（没有封面歌词），但保证放的是我们这一路流。
   */
  async replayWithUrlMode(params: { deviceIds?: string[]; streamUrl: string }) {
    if (!String(params.streamUrl || '').trim()) throw new Error('缺少可投送的播放地址')
    const config = loadConfig()
    const results = await this.fanOut(params.deviceIds, 'play', async (client, deviceId, hardware) => {
      const outcome = await client.playUrlDetailed(deviceId, params.streamUrl, hardware, {
        keepLight: config.keepLight !== false,
        disabledModels: config.disabledModels,
        forceUrlMode: true,
      })
      if (outcome.ok) {
        // 这一条是「曲库路线彻底走不通」的铁证，必须能在日志里一眼看到
        const line = `[XiaoAi] 补救重发 player_play_url（纯直链，放弃曲库封面） → ${deviceId}`
        console.log(line)
        syncLog.warn(line)
      }
      return { ok: outcome.ok, error: outcome.error }
    })
    return { results, success: results.some(item => item.ok) }
  }

  /** 播放内容自检：试听片段 / 播错歌 都记一条可读告警 */
  private reportPlaybackMismatch(status: any, expectedTitle: string, placeholderAudioId = false) {
    const raw = (status?.raw || {}) as any
    const detail = raw?.extra_track_list?.[0] || raw?.play_song_detail?.extra_track_list?.[0]
    if (!detail) return
    const title = String(detail.title || '')
    if (detail.isSongPreview) {
      // isSongPreview 只说明「这个 audioID 在小米曲库里是试听资源」，不代表正在播试听：
      // 歌词模式下发的是 player_play_music + 我们自己的 stream.url，音箱照常拉流。
      // 只有「投送之后压根没有流被拉走」才说明它真的跑去播云端试听了。
      const pulled = this.streamPulledProbe ? this.streamPulledProbe() : true
      if (pulled) {
        console.log(`[XiaoAi] 曲库把「${title || '未知'}」标为试听资源，但音箱已拉取本机流，按正常播放处理`)
        return
      }
      console.warn(
        `[XiaoAi] 音箱正在播小米曲库的试听片段：${title || '未知'}（audio_id=${detail.audio_id || '?'}），且未拉取本机流。` +
          '若听到断断续续或播错歌，请在设置里关闭「触屏显示封面歌词」',
      )
      return
    }
    // 默认封面占位 ID：音箱回报的曲名就是占位曲名（Theme Of Loft），
    // 和真实歌名比较必然不一致，属预期，不能当作「播错歌」
    if (placeholderAudioId) return
    if (expectedTitle && title && !title.includes(expectedTitle) && !expectedTitle.includes(title)) {
      // 归一化后再判定：全角/半角括号、多余空格这类写法差异不算「播错歌」，
      // 否则 20 条告警里 17 条是噪音，真错版（DJ 版 vs Live 版）反而被淹没。
      const cmp = compareSongTitles(title, expectedTitle)
      if (cmp.level === 'different') {
        console.warn(
          `[XiaoAi] 音箱当前曲目（${title}）与投送的（${expectedTitle}）不一致：${cmp.reason || '原因未知'}`,
        )
      } else {
        console.log(
          `[XiaoAi] 曲目写法差异（不告警）：${title} ↔ ${expectedTitle}（${cmp.reason || '归一化后一致'}）`,
        )
      }
    }
  }

  /**
   * 暂停：逐台下发并回读校验，必要时降级为 stop。
   * 返回的 results[].state 让前端能区分「真暂停」与「降级停止（无法原位续播）」。
   */
  async pause(deviceIds?: string[]) {
    const config = loadConfig()
    const targets = await this.resolveTargets(deviceIds)
    const client = await this.getClient()
    const results: DeviceActionResult[] = await Promise.all(
      targets.map(async target => {
        try {
          const state = await client.playerPauseVerified(target.deviceID, target.hardware, {
            disabledModels: config.disabledModels,
          })
          return { deviceId: target.deviceID, name: target.name, ok: state !== 'failed', state }
        } catch (error: any) {
          console.warn(`[XiaoAi] pause 失败 (${target.name}):`, error?.message || error)
          return {
            deviceId: target.deviceID,
            name: target.name,
            ok: false,
            state: 'failed' as const,
            error: error?.message || String(error),
          }
        }
      })
    )
    return { results, success: results.some(item => item.ok) }
  }

  async resume(deviceIds?: string[]) {
    const results = await this.fanOut(deviceIds, 'resume', (client, deviceId) => client.playerPlay(deviceId))
    return { results, success: results.some(item => item.ok) }
  }

  /**
   * 停止推送：掐流 + 下发 stop + 回读校验。
   *
   * 旧实现只发一次 playerStop 就返回成功，线上表现为「点了停止，音箱还在放」：
   *  - 正在拉的那一路流没被作废，音箱缓冲里还有几十秒，stop 之后照样出声；
   *  - 触屏机型 pause/stop 的状态机经常滞后，云端受理但设备没停。
   * 现在先 retireStreams() 把所有在途流作废（后续 Range 重拉一律 410），
   * 再 stop，并回读状态；仍在上报播放就再补一次 stop。同时清掉该设备的去重记录，
   * 让「停完再播同一首」不被 10 秒窗口吞掉。
   */
  async stop(deviceIds?: string[]) {
    // 停止推送默认按全局处理（前端按钮就是停所有正在播的音箱）。
    // 但接口允许只传部分 deviceIds：这时不能 retireStreams() 一刀切——同一首歌是
    // 一条带同一 sid 的流被多台设备共用，掐了流会把还在播的另一台一起断掉。
    // 判据：本次要停的设备覆盖了配置里选中的全部设备，才作废在途流。
    const configured = loadConfig().selectedDeviceIds || []
    const stoppingAll =
      !Array.isArray(deviceIds) || deviceIds.length === 0 ||
      (configured.length > 0 && configured.every(id => deviceIds.includes(id)))
    let killed = 0
    if (stoppingAll) {
      killed = retireStreams()
    } else if (liveStreamCount() > 0) {
      const line = `[XiaoAi] 只停部分设备（${deviceIds?.length || 0}/${configured.length}），保留在途流不断其他音箱`
      console.log(line)
      syncLog.info(line)
    }
    if (killed) {
      const line = `[XiaoAi] 停止推送：作废在途流 ${killed} 路`
      console.log(line)
      syncLog.info(line)
    }
    const results = await this.fanOut(deviceIds, 'stop', async (client, deviceId) => {
      const first = await client.playerStop(deviceId)
      let stillPlaying = false
      for (let i = 0; i < 2; i++) {
        await new Promise(resolve => setTimeout(resolve, 600))
        const status = await client.readPlayStatus(deviceId)
        // -1 = 读不到状态（部分固件不支持），保守认为已停，别把正常停止报成失败
        if (status === PLAY_STATUS_PLAYING) {
          stillPlaying = true
          await client.playerStop(deviceId).catch(() => false)
          continue
        }
        stillPlaying = false
        break
      }
      for (const key of this.recentPushes.keys()) {
        if (key.startsWith(`${deviceId}|`)) this.recentPushes.delete(key)
      }
      if (stillPlaying) {
        const line = `[XiaoAi] 设备 ${deviceId} 停止后仍在上报播放（已重发 stop 两次）`
        console.warn(line)
        syncLog.warn(line)
        return { ok: false, error: '设备仍在播放' }
      }
      return first
    })
    return { results, success: results.some(item => item.ok) }
  }

  async next(deviceIds?: string[]) {
    const results = await this.fanOut(deviceIds, 'next', (client, deviceId) => client.playerNext(deviceId))
    return { results, success: results.some(item => item.ok) }
  }

  async prev(deviceIds?: string[]) {
    const results = await this.fanOut(deviceIds, 'prev', (client, deviceId) => client.playerPrev(deviceId))
    return { results, success: results.some(item => item.ok) }
  }

  /** 设置音量（多设备同时生效）；回读真实音量后返回，避免与设备量化档位不一致 */
  async setVolume(volume: number, deviceIds?: string[]) {
    const requested = Math.max(0, Math.min(100, Math.round(Number(volume) || 0)))
    const results = await this.fanOut(deviceIds, 'volume', (client, deviceId) => client.setVolume(deviceId, requested))
    // 小爱把音量量化到固定档位（实测设 33 实际 35、42 实际 40、53 实际 55），
    // 直接回显请求值会让界面滑块与音箱实际音量对不上，所以设完回读一次。
    let reported = requested
    const firstOk = results.find(item => item.ok)
    if (firstOk) {
      try {
        const client = await this.getClient()
        const read = await client.getVolume(firstOk.deviceId)
        if (Number.isFinite(read) && read >= 0) reported = read
      } catch {
        /* 回读失败时退回请求值，不影响设置结果 */
      }
    }
    return { volume: reported, requested, results, success: results.some(item => item.ok) }
  }

  /**
   * 单设备播放状态（用于界面回显与自动续播判定）。
   *
   * @param expectedDurationMs 本次投送时**我们自己知道**的时长（目标探测/转码结果）。
   *   设备上报的 position/duration 单位随固件而异，而且两者**可能不一致**：
   *   实测酷狗/QQ 的部分歌上报 `position=2979`（毫秒）却 `duration=1`（秒），
   *   旧逻辑按 duration 判档位再套到 position 上，得到 pos=2979000ms / dur=1000ms，
   *   比例恒为 100%，watchdog 立刻判「临近结尾」→ 自动切歌。有可信时长就拿它当标尺。
   */
  async getStatus(deviceId: string, expectedDurationMs = 0) {
    const config = loadConfig()
    const target = deviceId || config.selectedDeviceIds[0] || config.devices[0]?.deviceID || ''
    if (!target) throw new Error('没有可查询的设备')
    const client = await this.getClient()
    const raw = await client.getPlayerStatus(target)
    const info = client.parseStatusInfo(raw)

    const expected = Number(expectedDurationMs) > 0 ? Number(expectedDurationMs) : 0
    const durationMs = resolveDurationMs(info.duration, expected)
    const positionMs = resolvePositionMs(info.position, expected || durationMs)

    return {
      deviceId: target,
      playing: info.status === 1,
      paused: info.status === PLAY_STATUS_PAUSED,
      status: info.status,
      volume: info.volume,
      title: info.title,
      durationMs,
      positionMs,
      // 无量纲播放进度：自动续播只看这个比例，就不必关心单位差异
      hasProgress: durationMs > 0 && positionMs > 0,
      // 是否在播小米曲库的试听片段（只有 30 秒，会让播放听起来断断续续）
      preview: (() => {
        const raw2 = (info.raw || {}) as any
        const detail = raw2?.extra_track_list?.[0] || raw2?.play_song_detail?.extra_track_list?.[0]
        return !!detail?.isSongPreview
      })(),
      progressRatio: durationMs > 0 && positionMs > 0 ? Math.min(1, positionMs / durationMs) : -1,
      raw: info.raw,
    }
  }

  // ===== 内部：曲库 audioID 缓存 =====

  /** audioID 搜索结果缓存：同一首歌在多设备/多次投送间复用，避免重复请求小米曲库 */
  private audioIdCache = new Map<string, { id: string; at: number }>()

  private async resolveAudioId(client: MinaClient, name: string, singer: string): Promise<string> {
    const key = `${name}|${singer}`.toLowerCase()
    const cached = this.audioIdCache.get(key)
    if (cached && Date.now() - cached.at < AUDIO_ID_CACHE_TTL_MS) return cached.id

    let audioId = DEFAULT_MUSIC_AUDIO_ID
    try {
      audioId = await client.searchAudioId(name, singer)
      if (audioId && audioId !== DEFAULT_MUSIC_AUDIO_ID) {
        console.log(`[XiaoAi] 曲库命中：${name}${singer ? ` - ${singer}` : ''} → audioID=${audioId}`)
      }
    } catch (error: any) {
      console.warn('[XiaoAi] 曲库搜索失败，回退默认封面:', error?.message || error)
    }

    // 只缓存**真实命中**：占位 audioID 也是非空字符串，一旦缓存住，
    // 同一首歌在 30 分钟内都不会再试 —— 命中策略改进、曲库后来收录、搜索临时失败
    // 都会被这个缓存按死，屏幕于是一直停在占位封面。
    // 命中结果限制了条目数，避免长期运行内存增长。
    if (audioId && audioId !== DEFAULT_MUSIC_AUDIO_ID) {
      if (this.audioIdCache.size >= AUDIO_ID_CACHE_MAX) {
        const oldest = this.audioIdCache.keys().next().value
        if (oldest) this.audioIdCache.delete(oldest)
      }
      this.audioIdCache.set(key, { id: audioId, at: Date.now() })
    }
    return audioId
  }

  // ===== 内部：客户端与自动续期 =====

  private async getClient(): Promise<MinaClient> {
    this.ensureInit()
    const token = this.auth.getToken()
    if (!token?.serviceToken) throw new Error('尚未登录小米账号')

    if (!this.client) {
      this.client = new MinaClient(token, async () => this.refreshByPassToken())
    } else {
      this.client.updateToken(token)
    }

    // serviceToken 快过期时先静默续期，避免首个请求 401 白跑一趟
    if (!this.auth.isTokenValid()) await this.refreshByPassToken()
    return this.client
  }

  /** 用 passToken 静默续期 */
  private async refreshByPassToken(): Promise<boolean> {
    const token = this.auth.getToken()
    if (!token?.passToken || !token.userId) return false
    try {
      const result = await this.auth.loginByPassToken(token.passToken, token.userId, token.cUserId, token.account)
      if (result.state === 'success' && result.tokenInfo) {
        this.persistToken(result.tokenInfo)
        console.log('[XiaoAi] serviceToken 已续期')
        return true
      }
      console.warn('[XiaoAi] serviceToken 续期失败:', result.error || '未知原因')
      return false
    } catch (error: any) {
      console.warn('[XiaoAi] serviceToken 续期异常:', error?.message || error)
      return false
    }
  }
}

const maskAccount = (value: string) => {
  const text = String(value || '')
  if (!text) return ''
  if (text.length <= 3) return `${text[0] || ''}***`
  return `${text.slice(0, 2)}***${text.slice(-1)}`
}

export const xiaoAiService = new XiaoAiService()
