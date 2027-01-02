import http, { type IncomingMessage } from 'node:http'
import zlib from 'node:zlib'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import url from 'node:url'
import { WebSocketServer, WebSocket } from 'ws'
import { registerLocalSyncEvent, callObj, sync } from './sync'
import { authCode, authConnect } from './auth'
import { resolveCollectionUser } from './collectionAccess'
import { getAddress, sendStatus, decryptMsg, encryptMsg, getIP } from '@/utils/tools'
import { accessLog, startupLog, syncLog, loginLog, tokenLog } from '@/utils/log4js'
import {
  File,
  SYNC_CODE,
  SYNC_CLOSE_CODE,
} from '@/constants'
import { getUserSpace, releaseUserSpace, getUserName, getServerId, getUserDirname, getUserConfig, migrateUserData, renameUserSpace, finishRenameUserSpace, updateAllUserSnapshotDirs } from '@/user'
import { parseDislikeRules, splitSingers } from '@/modules/dislike/match'
import { encodeAlbumRule } from '@/modules/dislike/utils'
import { normalizeText } from '@/server/utils/songVersion'
import { buildStreamHeaders, needsBilibiliReferer, forbidsReferer, canAdoptRedirectTarget } from './utils/streamHeaders'
import { probePlayableUrl } from './utils/playableProbe'
import { isEncryptedRemoteStream } from './utils/streamEncryption'
import { probeRemoteStream, parseIntervalSeconds } from './remoteStreamGate'
import { noteSodaPreviewVerdict } from './extraSources/soda'
import { invalidateDislikeCache } from '@/server/utils/dislikeCache'
import { getBugWatchSummary, setBugAlerter } from '@/server/utils/bugWatch'
// 投送前的「时长是否可信」判据：识别占位音频/残片并触发换源（不拒绝播放）
import { judgePlaybackDuration, parseIntervalSec, looksLikeAudiobook } from '@/utils/audioGuard'
// 音源偶尔把 \uXXXX 的反斜杠弄丢，曲名变成 (u5b8cu6574u7248)，需要还原
import { decodeSongText } from '@/utils/textDecode'
// 有声书栏目统一聚合层（kw/bili/wy/mg/tingreader）
import { searchAudiobooks, getAudiobookDetail, getRecommendBooks, getRecommendAll, getCategoryRecommend, isAudiobookCategory, AUDIOBOOK_CATEGORIES, BILI_CATEGORIES, getTingContext, getTingSeries, getAudiobookSources, isAudiobookSource, AUDIOBOOK_SOURCES, type AudiobookSource } from './audiobook'
import * as tingAccounts from './tingreaderAccounts'
import * as gatewayStore from './gatewayConfigStore'
import * as tingAdapter from './audiobook/tingreader'
import * as gwAdapter from './audiobook/gateway'
import * as abCoverProxy from './audiobook/coverProxy'
import { miguAudiobookUrl } from './audiobook/migu'
import * as audiobookStats from './audiobook/stats'
import { getAudiobookCatalog, getAudiobookShelf } from './audiobook/catalog'
import * as audiobookOfflineIndex from './audiobook/offlineIndex'
import { cachePolicyOf, isOfflineEligible } from './audiobook/offlinePolicy'
import * as miguAudiobook from './audiobook/migu'
import * as biliExtra from './extraSources/bilibili'
import * as audiobookPreviewProbe from './audiobookPreviewProbe'
import { createMsg2call } from 'message2call'
import { ElFinderConnector, getSystemRoot } from './elfinderConnector'
import formidable from 'formidable'
// @ts-ignore
import musicSdkRaw from '@/modules/utils/musicSdk/index.js'
const musicSdk = musicSdkRaw as any
import { initUserApis, loadPersistedAdaptiveLimits, callUserApiGetMusicUrl, isSourceSupported, hasScriptChannel, getLoadedApis, getLoadedApisCount, getLastReloadDurationMs, getActiveResourceSummary, getTrackedTimerCount, getTrackedTimerDetails, getSourceActivitySnapshot, getContractSummary, describeError, reloadWhitelistedFailedSources } from './userApi'
import { loadPersistedSessions, persistSessions } from './sessionStore'
import { getSourceGuardStatus, trustSource, untrustSource, isolateManually, clearIsolation, listIsolations, ISOLATION_MAX_AUTO_RELEASE } from './sourceGuard'
import { hasHotSearchItems } from './hotSearchFallback'
import { getWorkerStatus } from './sourceWorkerHost'
import { loadGovernorState } from './sourceGovernor'
import { qualityLedgerSnapshot } from './sourceQualityLedger'
import { startSourceLedgerPersist } from './sourceLedgerStore'
import { playRankSnapshot } from './sourcePlayRank'
import { rateLimitSnapshot } from './sourceRateLimit'
import { getSourceProbeStatus, runSourceProbe, PROBE_TASK_ID, PROBE_RESTORE_TASK_ID } from './sourceProbe'
import { cleanupUserSources } from './userSourceCleanup'
import {
  TIP_QUERY_MAX_LEN,
  resolveTipProviders,
  mergeTipGroups,
  getCachedTips,
  setCachedTips,
  fetchProviderTips,
  fetchTipsWithSingleFlight,
  acquireTipGroupSlot,
  releaseTipGroupSlot,
} from './utils/tipSearchSuggest'
import { aggregateLogLines, readLogTail } from './utils/dashboardOverview'
import { getEventLoopStats } from '@/utils/eventLoopMonitor'
import { getActiveLongTimers } from '@/utils/stdoutBridge'
import { getAppVersion } from '@/utils/version'
import { getActiveHostActivities } from './sourceActivity'
import { setUserAuthVerifier } from './userAuth'
import * as customSourceHandlers from './customSourceHandlers'
import * as fileCache from './fileCache'
import { getFallbackLyric, hasLyric } from './lyricFallback'
import { withCacheBrowseLocation } from './cacheBrowseLocation'
import { checkPersistentVolumes } from './volumeCheck'
import { ensureWritableDir } from '@/utils/fsSafePath'
import * as customMusicManager from './customMusicManager'
import * as serverDownloadQueue from './serverDownloadQueue'
import * as remasterQueue from './remasterQueue'
import * as scheduler from './scheduler'
import { getUpdatedListIds, removeUpdatedListId } from './task/networkListTask'
import { setSongResolver, getSyncDownloadData, saveSyncDownloadData, getPinnedLeaderboards, savePinnedLeaderboards, getQishuiRoamPreference, saveQishuiRoamPreference, getUserSyncProgress, triggerUserSync, cancelUserSync, getUserSyncStorageLocation, isUserSyncRunning, migrateSyncStorage } from './task/syncDownloadTask'
import { fetchQishuiRoam, fetchQishuiScenes, safeRoamProfile } from './discover/qishuiRoam'
import { MIGU_LISTEN_MODES, fetchMiguListenFreely, fetchMiguListenFreelyByDataId, fetchMiguListeningScenes, pickPacmToken } from './discover/miguListenFreely'
import { fetchNeteaseHeartbeat } from './discover/neteaseHeartbeat'
import { fetchQqRadio } from './discover/qqRadio'
import { getDownloadQualityCandidates } from './downloadQuality'
import crypto from 'node:crypto'
import needle from 'needle'
import { getProxyAgent } from '../modules/utils/proxy.js'
import { encodeRequestUrl } from '../utils/urlEncode'
import { getOnlineFavStatus, getOnlineFavList, isOnlineFavSource, hasOnlineFavAccount } from './onlineFavorites'
import { getRadioCategories, getRadioHot, getRadioPrograms, getRadioSubed, searchRadios } from './wyRadio'
import * as musicAccount from './musicAccount'
import { isUserAllowed, getAllowedUsers } from './musicAccount/permission'
import * as extraSources from './extraSources'
import { PREFERENCE_TAGS, fetchPreferenceRadio, inferTasteFromLovedArtists } from './preferenceRadio'
import { getPreferenceProfile, setPreferenceProfile } from './preferenceProfile'
import { getAudiobookProgress, getBookProgress, setChapterProgress, clearChapterProgress } from './audiobookProgress'
import { hasPlatformSongId } from './songIdMatch'
import {
  xiaoAiService,
  buildStreamUrl,
  parseStreamToken,
  serveXiaoAiStream,
  probeAudioSource,
  getStreamRounds,
  detectAudioFormat,
  detectAudioDurationMs,
  id3v2Size,
  loadXiaoAiConfig,
  buildTrackKey,
  getCachedTrack,
  getCachedTrackUrl,
  setCachedTrackUrl,
  deleteCachedTrackBySong,
  retireStreams,
  markDrainOnly,
  setReplayBlockedHook,
  setStreamSentProbe,
  setStreamFailedProbe,
  sleepTimer,
  mp3CachePath,
  isMp3File,
  isNativePlayable,
  transcodeFileToMp3,
  isFfmpegAvailable,
  seekSlicePath,
  sliceMp3FromFile,
  pruneSeekSlices,
} from './xiaoai'
import { runPullGuard } from './xiaoai/pullGuard'
import { startConfirm } from './xiaoai/confirmGuard'
import { noteMissing, clearMissing, listMissing, removeMissing } from './xiaoai/missingTrackLedger'
import { emitFlow, listFlow, subscribeFlow, rememberSid, getSidContext, emitPlayingOnce } from './xiaoai/flowTrace'
import { isStaleSeekPosition } from './xiaoai/seekGuard'
import { resolveSeekKnownMs } from './xiaoai/seekDuration'
import { noteBadTrack, peekBadTrack, clearBadTrack } from './xiaoai/badTrackLedger'
import { fixBrokenUnicodeEscapes, fixTrackListNames } from './songNameFix'
const { MusicTagger, MetaPicture } = require('music-tag-native')

/** 当前生效的 dislike 匹配选项，下发给前端保证前后端判定一致 */
const dislikeMatchOptions = () => ({
  crossSource: global.lx.config['subsonic.dislikeCrossSource'] === true,
  duetMode: (global.lx.config['subsonic.dislikeDuetMode'] || 'any') as 'any' | 'all' | 'primary',
  normalizeName: global.lx.config['subsonic.dislikeNormalizeName'] !== false,
  requireSinger: global.lx.config['subsonic.dislikeRequireSinger'] !== false,
})

/** 把 dislike 规则集转成可 JSON 序列化的结构（Set/Map → Array，同时聚合 dislike/library 下的 albums 和 artists） */
const serializeDislikeRules = (rules: string, username?: string) => {
  const parsed = parseDislikeRules(rules)
  if (username) {
    try {
      const uDir = getUserDirname(username)
      const dLibDir = path.join(global.lx.userPath, uDir, 'dislike', 'library')
      // Merge disliked albums from library/albums.json
      const albumsFile = path.join(dLibDir, 'albums.json')
      if (fs.existsSync(albumsFile)) {
        const albumsArr = JSON.parse(fs.readFileSync(albumsFile, 'utf8'))
        if (Array.isArray(albumsArr)) {
          for (const x of albumsArr) {
            const albumName = normalizeText(String(x.name || ''))
            if (!albumName) continue
            let sSet = parsed.albums.get(albumName)
            if (!sSet) {
              sSet = new Set<string>()
              parsed.albums.set(albumName, sSet)
            }
            const singers = splitSingers(x.artistName)
            for (const s of singers) sSet.add(s)
          }
        }
      }
      // Merge disliked artists from library/artists.json
      const artistsFile = path.join(dLibDir, 'artists.json')
      if (fs.existsSync(artistsFile)) {
        const artistsArr = JSON.parse(fs.readFileSync(artistsFile, 'utf8'))
        if (Array.isArray(artistsArr)) {
          for (const x of artistsArr) {
            const singerName = normalizeText(String(x.name || ''))
            if (singerName) parsed.singerNames.add(singerName)
          }
        }
      }
    } catch (e: any) {
      console.warn('[黑名单] 合并黑名单规则失败:', e.message)
    }
  }
  return {
    exact: Array.from(parsed.exact),
    musicNames: Array.from(parsed.musicNames),
    singerNames: Array.from(parsed.singerNames),
    albums: Array.from(parsed.albums.entries()).map(([albumName, singers]) => ({
      albumName,
      singers: Array.from(singers),
    })),
  }
}

// ===== Player Session Store =====
const playerSessions = new Map<string, { createdAt: number, user?: string | null }>()
const SESSION_TTL = 24 * 60 * 60 * 1000 // 24小时
const SESSION_COOKIE_NAME = 'lx_player_session'

// 收藏歌手列表头像补全：内存缓存（避免每次刷新重复请求音源）
const artistPicCache = new Map<string, string>()
const artistPicInFlight = new Map<string, Promise<string | null>>()
function extractArtistPic(d: any): string | null {
  if (!d || typeof d !== 'object') return null
  return d.avatar || d.img || d.pic || d.picUrl || d.picture || d.image || d.cover || null
}

// 收藏专辑列表封面补全：内存缓存（best-effort：取专辑歌曲列表首曲 img）
const albumPicCache = new Map<string, string>()
const albumPicInFlight = new Map<string, Promise<string | null>>()
function extractAlbumPic(d: any): string | null {
  const first = d?.list?.[0]
  const candidates = [first?.img, first?.meta?.img, d?.info?.img, d?.img, d?.pic, d?.cover, d?.coverUrl]
  for (const v of candidates) if (typeof v === 'string' && v) return v
  return null
}

// 进程级共享信号量：限制整个服务同时向音源回源拉取专辑/歌手详情的并发数，防止限流
const MEDIA_METADATA_FETCH_MAX_CONCURRENCY = 5
let activeMediaMetadataFetches = 0
const mediaMetadataWaiters: Array<() => void> = []

function acquireMediaMetadataSlot(): Promise<void> {
  return new Promise<void>((resolve) => {
    if (activeMediaMetadataFetches < MEDIA_METADATA_FETCH_MAX_CONCURRENCY) {
      activeMediaMetadataFetches++
      resolve()
    } else {
      mediaMetadataWaiters.push(resolve)
    }
  })
}

function releaseMediaMetadataSlot() {
  activeMediaMetadataFetches = Math.max(0, activeMediaMetadataFetches - 1)
  const next = mediaMetadataWaiters.shift()
  if (next) {
    activeMediaMetadataFetches++
    next()
  }
}

/** 进程级共享的专辑封面拉取：带全局并发限制与 In-flight Promise 复用 */
async function fetchAlbumPicShared(source: string, id: string | number): Promise<string | null> {
  const key = `${source}::${id}`
  const cached = albumPicCache.get(key)
  if (cached) return cached

  if (albumPicInFlight.has(key)) {
    return albumPicInFlight.get(key)!
  }

  const promise = (async () => {
    await acquireMediaMetadataSlot()
    try {
      if (albumPicCache.has(key)) return albumPicCache.get(key) || null
      const detail = await musicSdk[source]?.extendDetail?.getAlbumSongs?.(String(id))
      const pic = extractAlbumPic(detail) || null
      if (pic) albumPicCache.set(key, pic)
      return pic
    } catch {
      return null
    } finally {
      releaseMediaMetadataSlot()
      albumPicInFlight.delete(key)
    }
  })()

  albumPicInFlight.set(key, promise)
  return promise
}

/** 进程级共享的歌手头像拉取：带全局并发限制与 In-flight Promise 复用 */
async function fetchArtistPicShared(source: string, id: string | number): Promise<string | null> {
  const key = `${source}::${id}`
  const cached = artistPicCache.get(key)
  if (cached) return cached

  if (artistPicInFlight.has(key)) {
    return artistPicInFlight.get(key)!
  }

  const promise = (async () => {
    await acquireMediaMetadataSlot()
    try {
      if (artistPicCache.has(key)) return artistPicCache.get(key) || null
      const detail = await musicSdk[source]?.extendDetail?.getArtistDetail?.(String(id))
      const pic = extractArtistPic(detail) || null
      if (pic) artistPicCache.set(key, pic)
      return pic
    } catch {
      return null
    } finally {
      releaseMediaMetadataSlot()
      artistPicInFlight.delete(key)
    }
  })()

  artistPicInFlight.set(key, promise)
  return promise
}

/** 生成随机 sessionId */
const generateSessionId = () => crypto.randomBytes(32).toString('hex')

/** 判断请求是否处于 HTTPS 安全上下文 (直接 TLS 或经过反向代理 TLS) */
const isHttpsRequest = (req: IncomingMessage): boolean => {
  if ((req.socket as any)?.encrypted || (req.connection as any)?.encrypted) return true
  const fwdProto = req.headers['x-forwarded-proto']
  if (fwdProto) {
    const protoStr = Array.isArray(fwdProto) ? fwdProto[0] : fwdProto
    if (protoStr.split(',')[0].trim().toLowerCase() === 'https') return true
  }
  return false
}

/** 生成 Player Session Cookie 响应头 (仅在 HTTPS 下附加 Secure 标记，避免 HTTP 环境下 Cookie 被现代浏览器丢弃) */
const buildSessionCookieHeader = (req: IncomingMessage, sessionId: string, maxAge: number): string => {
  const secureAttr = isHttpsRequest(req) ? '; Secure' : ''
  return `${SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; Path=/; SameSite=Lax${secureAttr}; Max-Age=${maxAge}`
}

/** 解析 Cookie 字符串 */
const parseCookies = (cookieHeader: string | undefined): Record<string, string> => {
  if (!cookieHeader) return {}
  return Object.fromEntries(
    cookieHeader.split(';').map(c => {
      const [k, ...v] = c.trim().split('=')
      return [k.trim(), decodeURIComponent(v.join('='))]
    })
  )
}

/** 检查请求是否携带有效的 Player Session Cookie 或有效的用户凭证 */
const checkPlayerAuth = (req: IncomingMessage): boolean => {
  if (!global.lx.config['player.enableAuth']) return true // 未开启认证，直接放行
  const cookies = parseCookies(req.headers['cookie'])
  const sessionId = cookies[SESSION_COOKIE_NAME]
  if (sessionId) {
    const session = playerSessions.get(sessionId)
    if (session && Date.now() - session.createdAt <= SESSION_TTL) {
      return true
    }
    if (session) playerSessions.delete(sessionId)
  }
  // Safari / Token 备选鉴权: 若 Cookie 丢失但请求中携带了有效的用户 Token
  const user = verifyUserAuth(req)
  if (user) return true
  return false
}

/** 推断本次请求对应的服务对外地址（用于给小爱音箱下发可访问的播放链接） */
const getRequestOrigin = (req: IncomingMessage): string => {
  const proto = isHttpsRequest(req) ? 'https' : 'http'
  const fwdHost = req.headers['x-forwarded-host']
  const host = (Array.isArray(fwdHost) ? fwdHost[0] : fwdHost) || req.headers.host || ''
  return host ? `${proto}://${host}` : ''
}

/**
 * 投播时使用的对外地址。
 *
 * 配置里的「服务地址」优先，但把 127.0.0.1/localhost 当地址是常见误填——
 * 音箱会照着这个地址请求它自己，表现为能收到指令却拉不到音频，
 * 所以这类值直接忽略，退回浏览器访问本服务时的来源地址。
 */
const LOOPBACK_BASE_URL = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[?::1\])/i
const resolvePlayBaseUrl = (req: IncomingMessage, configured: string): string => {
  const value = String(configured || '').trim().replace(/\/+$/, '')
  if (value && !LOOPBACK_BASE_URL.test(value)) return value
  return getRequestOrigin(req)
}

/**
 * 小爱投播接口的身份校验：返回 null 表示校验不通过，调用方应回 401。
 *
 * 匿名用户统一成 `_open`（不是 `open`）：
 *  - 普通歌曲缓存的匿名目录叫 `_open`（fileCache.getCacheDir 的约定）
 *  - 返回 `open` 会让小爱去 `cache/open/` 找缓存，**永远命中不了**播放器已经缓存好的歌，
 *    每次投送都要重新下载；同时 `cache/open/xiaoai/` 的转码产物也不在
 *    「权限与缓存限制」的统计范围内（统计/清理只看 `_open`），等于永远不受限额约束。
 */
const resolveXiaoAiUser = (req: IncomingMessage): string | null => {
  const clientUsername = req.headers['x-user-name'] as string | undefined
  if (!clientUsername || clientUsername === 'default' || clientUsername === 'open' || clientUsername === '_open') {
    return '_open'
  }
  const verified = verifyUserAuth(req)
  if (!verified || verified !== clientUsername) return null
  return verified
}

/** 音源可用性探测结果的短时缓存，避免自动续播/重复投送时反复回源 */
const audioProbeCache = new Map<
  string,
  { ok: boolean; detail: string; contentType: string; durationMs: number; at: number }
>()
const AUDIO_PROBE_TTL_MS = 5 * 60 * 1000
/** 最近一次投送使用的流标识（/status 用它回报「这一路被拉了几遍」） */
let lastXiaoAiStreamSid = ''
/** 最近一次投送完成的时刻：和「音箱真的来拉流」的时刻一减，就是投送到起播的真实延迟 */
let lastXiaoAiPushAt = 0
/** 本次这一路流「第一次被音箱请求」的时刻 */
let lastXiaoAiStreamAt = 0
/**
 * 本次投送以来，同一路流被设备请求了几次。
 *
 * 用途：设备「拉了不播」时会反复 Range 重连（实测每 10.6 秒一次、每次只读 2.2MB
 * 就断开，位置恒 0），而这种重连会让服务端看起来「一直在推字节」，
 * 于是按「是否仍在推」判定的守门永远不命中。连接次数是更可靠的副证据。
 */
let lastXiaoAiStreamConns = 0
/** 服务端最近一次向下游（音箱）写出数据的时刻：/status 据此判断「是否仍在推流」（手册 P-1110） */
let lastXiaoAiSentAt = 0
/** 最近一次「转码彻底失败」的时刻：源音频损坏导致这路流等于没内容（手册 P-1118） */
let lastXiaoAiStreamFailedAt = 0
/**
 * 拉流守门最后一次实际执行的补救动作（'' / placeholder / url）。
 *
 * 触屏机型带曲库 audioID 投送时，部分固件会改播小米曲库那一版；如果是 VIP 资源，
 * 用户只会听到一段试听、随后播报「当前歌单没有歌曲」。守门确认后会自动降级重发，
 * 这里把结果带给前端，让用户知道「为什么封面忽然变默认了」。
 */
let lastXiaoAiGuardAction = ''
/**
 * 守门判 `failed` 后主动 stop 的限流时间戳。
 *
 * 三级补救（换地址重推 → 占位重发 → URL 直链）全失败时，设备常停在
 * `paused / position=0` 的**假播放态**：界面显示"播放中"、实际一片安静，
 * 用户再点投送也不会起播，必须手动重启音箱。
 * 主动 stop 一次能让设备回到干净状态，下一次投送就能正常拉流（相当于帮用户做了重启之外的那一步）。
 * 10 秒限流避免连续投送时反复开关设备。
 */
let lastGuardStopAt = 0
/**
 * 预热串行闸门（F7，用户 2026-11-06 拍板：默认开、带闸门）。
 *
 * 预取链路（`/prefetch` → `resolveXiaoAiTrack`）会真的把下一首**整首下载 + 转码**落盘，
 * 实测一次 8.2 秒。好处极大（切歌时 6015ms → 568ms），但在 N100 这种 4 核机上
 * 同时跑多个 ffmpeg 会抢核，反而让**正在播放的那首歌**卡顿。
 *
 * 所以这里只做两道克制的限制，宁可这次不预热也不影响当前播放：
 *  1. 同一时间只允许一个预取任务（prefetchBusy）
 *  2. 距上一次预热不足 3 秒则跳过（节流，避免前端反复触发把队列堵满）
 *
 * 注意：**不能用「是否正在推流」当闸门**。正常播放时服务端一直在推字节，
 * 按那个判据预热会永远被跳过，等于功能失效（这点踩过，记在方案文档 F7 里）。
 */
let prefetchBusy = false
let lastPrefetchAt = 0
const PREFETCH_MIN_INTERVAL_MS = 3000
/**
 * 拉流守门（runPullGuard）正在进行中的截止时刻（ms）。
 * 守门期间（曲库 VIP 版不可播 → 自动降级 placeholder → URL 直链重发）设备短暂无进度/暂停是
 * 正常协商期，给前端一个明确信号，否则 watchdog 会误判 finished-without-progress 跳歌（手册 P-1110 续）。
 * 窗口给足 35s（守门本身 ~10s + URL 直链模式音箱缓冲余量）。
 */
let xiaoAiGuardBusyUntil = 0
/** 服务端自主确认闭环的止损函数：新投送/停止时先中止上一次的后台确认。 */
let confirmStop: (() => void) | null = null
/**
 * 最近一次 /play 解析好的音源与时长（拖动进度条时复用）。
 *
 * 小爱没有 seek 指令，跳转只能「产出一条从第 N 秒开头的流 + 重新投送一次」。
 * 重新投送必须复用这里存下的 target：重走 resolvePlayableAudio 要遍历几十个源、
 * 每个候选做音频探测，实测 2~8 秒，拖完进度条等这么久等于不可用。
 * 注意：seek 不会覆盖它（否则连续拖两次会基于切片再切片，位置叠加错乱）。
 */
let lastXiaoAiTrack: {
  songInfo: Record<string, any>
  quality: string
  username: string
  deviceIds: string[]
  target: XiaoAiTrackTarget
  /** 整首时长（毫秒），seek 时用它算剩余时长 */
  durationMs: number
  /**
   * 这一首的**整首**时长（毫秒），投送时锁定；投送时不知道（远端中转拿不到时长，
   * 锁定值 = 0）时允许 seek 从可信来源（本地文件探测/完整流首次上报）**学得后一次性
   * 锁定**，只放大不缩小——此后任何被切片流带短的设备上报都不许再改写它。
   *
   * 为什么单独存一份：`durationMs` 会被「时长探测失败时补探」等路径写回，
   * 一旦被写成一个残值，后续「拖回开头」算出来的剩余时长就会离谱
   * （实测：225s 的歌在回到开头时被算成剩余 36s）。剩余时长直接决定
   * 平滑下发的码率——码率被放大数倍就会把音箱缓冲灌爆，表现为「拉流但不播放」。
   *
   * 死亡螺旋（2026-11-07 01:28 实测富士山下 261s）：投送时 totalDurationMs=0，
   * 首次 seek 只能拿设备上报兜底，而 seek 后音箱播的是切片流、上报跟着变短
   * （261→33→4→0s），每次拖动都按更短的「总时长」切出更碎的尾巴直到无声。
   */
  totalDurationMs: number
} | null = null
/** 当前这一路流从第几秒开始：前端据此把设备上报的「流内位置」换算成「曲内位置」 */
let lastXiaoAiSeekSec = 0
/**
 * 最近一次「拖动进度条」的时刻。
 * 用途：残留位置守卫（P-1110）只管「切歌后把上一首位置发过来」，
 * 但用户连拖两下时第二次拖动同样满足「位置 > 已播 + 5 秒且投送后不足 8 秒」，
 * 会被误判成残留打回 0 秒（实测：拖到 100s 实际从 0s 播，页面显示满格）。
 * 拖动过后放宽守卫，用户主动跳转一律放行。
 */
let lastXiaoAiSeekAt = 0
/**
 * 音箱/云端上报的曲目时长（毫秒），从 /status 的 play_song_detail 里捞。
 *
 * 兜底用：本地文件时长探测偶发失败（比如 ID3 里塞了超大封面）时，
 * seek 至少要有个量级正确的时长来夹取位置，否则会退化成「从头重播」。
 */
let lastXiaoAiDeviceDurationMs = 0

const probeAudioCached = async (url: string) => {
  const hit = audioProbeCache.get(url)
  if (hit && Date.now() - hit.at < AUDIO_PROBE_TTL_MS) return hit
  const result = await probeAudioSource(url)
  const entry = {
    ok: result.ok,
    detail: result.ok ? `ok/${result.format || result.contentType}` : result.detail,
    contentType: result.ok ? result.contentType : '',
    // 真实音频时长：投送给音箱后，前端靠它判断「还剩几秒」，不再依赖不可靠的元数据
    durationMs: result.ok ? result.durationMs || 0 : 0,
    at: Date.now(),
  }
  if (audioProbeCache.size > 300) audioProbeCache.clear()
  audioProbeCache.set(url, entry)
  return entry
}

/**
 * 带预算的探测：超时就当「没探到」，不阻塞投送。
 *
 * 直链投送原本是零等待的，不能因为一个慢音源把投送卡住几秒——
 * 用户点下播放却没反应，比切歌时机差两秒难受得多。
 */
const DIRECT_PROBE_BUDGET_MS = 2500

const probeWithBudget = async (url: string) => {
  const probe = probeAudioCached(url).catch(() => null)
  const timeout = new Promise<null>(resolve => setTimeout(() => resolve(null), DIRECT_PROBE_BUDGET_MS))
  return Promise.race([probe, timeout])
}

/** 本地缓存文件：读前 8KB 解析真实时长（自动续播切歌时机用） */
const probeLocalFileDuration = (filePath: string): number => {
  let fd: number | undefined
  try {
    fd = fs.openSync(filePath, 'r')
    const totalBytes = fs.statSync(filePath).size
    const buffer = Buffer.alloc(8192)
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0)
    let head = buffer.subarray(0, read)
    let sizeForCalc = totalBytes
    let format = detectAudioFormat(head)

    // ID3v2 里经常内嵌整张封面（实测有 300KB 的），此时前 8KB 全是标签，
    // 第一个音频帧还在标签后面 → 帧扫描一上来就跳出循环，时长算成 0。
    // 按标签长度把读窗口挪到音频数据起点再读一次（同时把体积也扣掉标签）。
    const tagSize = id3v2Size(head)
    if (tagSize > 0 && tagSize + 64 < totalBytes && (format === '' || format === 'mp3')) {
      const shifted = Buffer.alloc(8192)
      const got = fs.readSync(fd, shifted, 0, shifted.length, tagSize)
      if (got > 16) {
        head = shifted.subarray(0, got)
        sizeForCalc = totalBytes - tagSize
        format = detectAudioFormat(head)
      }
    }
    if (!format) return 0
    return detectAudioDurationMs(head, format, sizeForCalc)
  } catch {
    return 0
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        /* 忽略 */
      }
    }
  }
}

interface ResolvedPlayableAudio {
  url: string
  sourceName: string
  quality: string
  /** 探测到的真实 Content-Type（上游常给 octet-stream，投送时要纠正） */
  contentType: string
  /** 探测到的真实音频时长（毫秒），0 表示算不出 */
  durationMs: number
  failures: string[]
  /**
   * 置位表示「所有源都只有不完整版本，这是保底投送的那个」。
   * 上层据此在界面上如实提示（只提示、不阻断），并让自动续播照常工作。
   */
  incompleteReason?: string
}

/**
 * 这个平台此刻有没有能力取到播放地址。
 * 两条独立通道：自定义源脚本，或者管理员在「平台账号」里配了自己的 Cookie
 * （账号通道即使一个自定义源都没装也应当可用，判定与 /api/music/url 主流程保持一致）。
 */
const canResolveSource = (source: string, username: string): boolean => {
  if (isSourceSupported(source, username)) return true
  try {
    return musicAccount.isEnabled() &&
      musicAccount.isSupportedSource(source) &&
      musicAccount.hasAccount(source) &&
      isUserAllowed(username)
  } catch {
    return false
  }
}

/**
 * 换源解析的时间预算（毫秒）。
 *
 * 以前是「20 秒一整块」，实测最坏情况是原平台 30+ 个自定义源串行问到底、20 秒烧光，
 * 之后 findServerSourceMatches() 好不容易搜到 B站 兜底候选，attempt() 一进门就
 * `Date.now() >= deadline` 直接返回 null —— 表现为「B站兜底：搜到了 BV 号，但永远投不上」，
 * 小爱 8/8 次全部落在「解析超时 / 落到公开源」。
 *
 * 现在拆成两段独立预算：原源 8 秒 + 换源 10 秒，且换源搜索原源阶段就开始跑（并行），
 * 保证换源阶段永远有整整 10 秒可用。
 *
 * 原源一侧从 10s 收到 8s（2026-11-08 用户拍板）：实测 17952 冷启动几例里，
 * 原源阶段的 10s 几乎总是被同一批慢源吃到见底才判失败，多出来的 2s 换不来成功率，
 * 只是让「这条路不通」晚 2 秒被告知。降到 8s 后最坏链路 8 + 10 + 8(残片抢救) = 26s，
 * 比原来的 28s 少 2s；能出链的源实测中位 100~200ms，8s 对它们远远够用。
 * 仍可用环境变量 MUSIC_RESOLVE_DIRECT_MS 覆盖（下限 2000ms）。
 */
const RESOLVE_DIRECT_BUDGET_MS = (() => {
  const raw = Number(process.env.MUSIC_RESOLVE_DIRECT_MS)
  return Number.isFinite(raw) && raw >= 2000 ? Math.round(raw) : 8000
})()
const RESOLVE_SWITCH_BUDGET_MS = (() => {
  const raw = Number(process.env.MUSIC_RESOLVE_SWITCH_MS)
  return Number.isFinite(raw) && raw >= 2000 ? Math.round(raw) : 10000
})()
/** 单次解析的探测次数上限（两段共用；原源阶段不再能把配额吃光） */
const RESOLVE_MAX_PROBES = 12

/**
 * 残片抢救预算（D1，用户 2026-11-06 拍板：3 源 / 8 秒）。
 *
 * 探测到「能出音频但时长明显不对」（占位音频/被截断）时，不立刻接受、也不报错，
 * 而是继续问下一个源，最多再花 3 次探测 / 8 秒。找到合格版本就立刻用；
 * 预算用尽仍只有残片时，由 L2 保底投「最长的那一个」，保证永远能听到声音。
 */
const RESCUE_MAX_EXTRA_PROBES = 3
const RESCUE_BUDGET_MS = 8000

/**
 * 解析出「确认真的能出音频」的播放地址。
 *
 * 音源脚本只要拼出一个字符串就算成功，它不会验证对方是否还活着
 * （典型现象：同一平台的 30 多个源共用同一个上游，上游一挂，逐个试都拿到 404）。
 * 所以这里每拿到一个地址都先探 64 字节：不是音频就把它记进 exclude 换下一个源，
 * 直到某个源真的能出音频，或所有源都试完。
 */
const resolvePlayableAudio = async (
  songInfo: any,
  requestedQuality: string,
  username: string,
  options: {
    /**
     * 跳过「原源」阶段，直接走换源。
     *
     * 用在首轮失败后的重试：首轮的 10 秒原源预算往往就是烧在同一批慢源上
     * （实测 mg 两轮都是「解析超时」，20 秒全喂给同一批源，第 28 秒才报失败）。
     * 重试时换一条路（别平台的候选）才有意义，原样再问一遍等于白等。
     */
    skipDirect?: boolean
  } = {},
  /** 逐源尝试进度回调：有 SSE 推送通道的调用方传入（小爱投送链路当前无 reqId，传不了） */
  onProgress?: (attempt: any) => Promise<void> | void,
): Promise<ResolvedPlayableAudio> => {
  const failures: string[] = []
  const tried = new Set<string>()

  /**
   * L2 保底池：能出音频但时长不对的候选。
   *
   * 这里不是为了「拒绝播放」，而是为了「万一换不到完整版，至少投最长的那一个」——
   * 用户明确要求任何情况下都要有声音，而不是此路不通就不做。
   */
  const suspects: Array<{
    url: string
    sourceName: string
    quality: string
    contentType: string
    durationMs: number
    platform: string
    reason: string
  }> = []
  let rescueProbes = 0
  let rescueDeadline = 0
  /** 抢救预算（3 次额外探测 / 8 秒）是否已用尽 */
  const rescueExhausted = () =>
    rescueProbes >= RESCUE_MAX_EXTRA_PROBES || (rescueDeadline > 0 && Date.now() >= rescueDeadline)
  const collectSuspect = (
    item: { url: string; sourceName: string; quality: string; contentType: string; durationMs: number; platform: string },
    reason: string,
  ) => {
    // 同一地址可能被多个源重复返回，去重避免无谓地吃预算
    if (suspects.some(s => s.url === item.url)) return
    // B1：同平台的另一个子源返回了几乎同一时长的音频——多 API 源共用同一份坏文件，
    // 再探也不会变。记入嫌疑池但**不占抢救预算**，预算要留给真正可能出完整版的跨平台候选。
    // 现场（2026-11-06 红昭愿 (DJ版)）：kw 3 个子源返回同一份 29s，3 次预算烧光后
    // 换源阶段进门就 rescueExhausted，tx 候选 0 次探测直接保底投最长。
    const twin = suspects.some(s =>
      s.platform === item.platform && Math.abs(s.durationMs - item.durationMs) <= 1000)
    if (!rescueDeadline) rescueDeadline = Date.now() + RESCUE_BUDGET_MS
    if (!twin) rescueProbes++
    suspects.push({ ...item, reason })
    console.warn(
      `[自动换源] 时长可疑，继续找完整版：${item.sourceName} ${item.durationMs ? `${Math.round(item.durationMs / 1000)}s` : ''}（${reason}）${twin ? '〔同平台重复占位音，不占抢救预算〕' : ''}`,
    )
  }
  // 两段独立预算（见上面常量注释）：原源阶段超支不会吃掉换源阶段的时间片
  let deadline = Date.now() + RESOLVE_DIRECT_BUDGET_MS
  let probes = 0
  const qualities = [requestedQuality, ...getDownloadQualityCandidates(requestedQuality)]
    .filter((q, i, arr) => !!q && arr.indexOf(q) === i)
    .slice(0, 2)

  /** 对同一个候选，逐源尝试：探测失败就把该源加入 exclude 再问下一个 */
  const attempt = async (candidate: any, quality: string) => {
    const source = String(candidate?.source || '')
    if (!source) return null

    // 额外音源（Bilibili / 汽水）自带取流，不经过 musicSdk、也不在任何自定义源表里。
    // 以前这里只看 isSourceSupported()，导致汽水/B 站的投送在入口就被判「没有可用音源」，
    // 而且失败原因是空的（一个源都没试过，failures 里什么都没有）。
    const isExtra = extraSources.isExtraSource(source)
    if (!isExtra && !canResolveSource(source, username)) {
      failures.push(`${source}: 没有支持该平台的自定义源，平台账号也不可用`)
      return null
    }

    const id = String(candidate.songmid || candidate.id || candidate.hash || candidate.name || '')
    const key = `${source}|${id}|${quality}`
    if (tried.has(key)) return null
    tried.add(key)

    // 额外音源：单源直取（自带账号 Cookie），没有「同平台多源轮换」的概念
    if (isExtra) {
      if (Date.now() >= deadline || probes >= RESOLVE_MAX_PROBES) return null
      try {
        const extra = await extraSources.getMusicUrl(source, candidate, quality, username)
        const extraUrl = String(extra?.url || '').trim()
        const extraLabel = String(extra?.sourceName || extraSources.displayName(source))
        if (!extraUrl) {
          failures.push(`${extraLabel}: 未返回播放地址`)
          return null
        }
        // 「允许试听」开启时汽水匿名通道可能返回 30s 试听候选（via 带 :preview 标记）：
        // 投送场景只接受整曲，试听片段不允许混入投送链路
        if (/:preview/i.test(String(extra?.via || ''))) {
          failures.push(`${extraLabel}: 仅试听片段，不用于投送`)
          return null
        }
        probes++
        const extraProbe = await probeAudioCached(extraUrl)
        if (extraProbe.ok) {
          // 与主链路同一套时长判据：额外音源（B站/汽水）也会给占位音频
          const extraVerdict = judgePlaybackDuration({
            expectedSec: parseIntervalSec(candidate?.interval ?? songInfo?.interval),
            actualSec: (extraProbe.durationMs || 0) / 1000,
            name: candidate?.name || songInfo?.name,
          })
          if (extraVerdict.level !== 'suspect') {
            return {
              url: extraUrl,
              sourceName: extraLabel,
              quality: String(extra?.type || quality),
              contentType: extraProbe.contentType || '',
              durationMs: extraProbe.durationMs || 0,
            }
          }
          collectSuspect({
            url: extraUrl,
            sourceName: extraLabel,
            quality: String(extra?.type || quality),
            contentType: extraProbe.contentType || '',
            durationMs: extraProbe.durationMs || 0,
            platform: source,
          }, extraVerdict.reason || '时长异常')
          failures.push(`${extraLabel}: ${extraVerdict.reason || '时长异常'}（已继续换源）`)
          return null
        }
        failures.push(`${extraLabel}: 地址不可播（${extraProbe.detail}）`)
      } catch (error: any) {
        failures.push(`${extraSources.displayName(source)}: ${error?.message || error}`)
      }
      return null
    }

    const exclude: string[] = []
    let prevSuspectMs = -1
    for (let round = 0; round < 5; round++) {
      if (Date.now() >= deadline || probes >= RESOLVE_MAX_PROBES) return null
      let result: any
      try {
        // 第 8 个参数是整体 deadline：让每个自定义源按剩余预算收缩超时，
        // 别让一个 20 秒超时的聚合源把 25 秒预算一次吃光（2026-11-03 实测 mg《平凡之路》）
        result = await callUserApiGetMusicUrl(source, candidate, quality, username, onProgress, true, exclude, deadline)
      } catch (error: any) {
        failures.push(`${source}: ${error?.message || error}`)
        return null
      }
      const url = String(result?.url || '').trim()
      if (!url) {
        failures.push(`${result?.sourceName || source}: 未返回播放地址`)
        return null
      }
      const label = String(result?.sourceName || source)
      probes++
      const probe = await probeAudioCached(url)
      if (probe.ok) {
        // L1：能出音频还不够，得是完整的那一首。占位音频/残片不立刻接受，
        // 也不报错 —— 记下来继续换源，让「换到对的版本」这件事自然发生。
        const verdict = judgePlaybackDuration({
          expectedSec: parseIntervalSec(candidate?.interval ?? songInfo?.interval),
          actualSec: (probe.durationMs || 0) / 1000,
          name: candidate?.name || songInfo?.name,
        })
        if (verdict.level !== 'suspect') {
          return {
            url,
            sourceName: label,
            quality: String(result?.type || quality),
            contentType: probe.contentType || '',
            durationMs: probe.durationMs || 0,
          }
        }
        collectSuspect({
          url,
          sourceName: label,
          quality: String(result?.type || quality),
          contentType: probe.contentType || '',
          durationMs: probe.durationMs || 0,
          platform: source,
        }, verdict.reason || '时长异常')
        failures.push(`${label}: ${verdict.reason || '时长异常'}（已继续换源）`)
        // B2：同平台连续两轮几乎同时长——该平台其余子源几乎肯定还是同一份文件，
        // 别再烧探测次数/等待时间，直接收手让位给跨平台候选
        if (prevSuspectMs >= 0 && Math.abs(probe.durationMs - prevSuspectMs) <= 1000) {
          failures.push(`${source}: 同平台连续返回同时长音频，跳过其余子源`)
          return null
        }
        prevSuspectMs = probe.durationMs
        if (rescueExhausted()) return null
      } else {
        failures.push(`${label}: 地址不可播（${probe.detail}）`)
      }

      // 把这个坏源排除掉再来一轮；拿不到标识或已经没有更多源就收手
      const marker = String(result?.sourceId || result?.sourceName || '').trim()
      if (!marker || exclude.includes(marker)) return null
      exclude.push(marker)
      if (result?.hasMoreSources === false) return null
    }
    return null
  }

  // 换源搜索与原源取链**并行**发起：搜索（五平台 + B站兜底）本身要 2~6 秒，
  // 串在原源超时之后才开始，等于双重等待。
  // 但不能一进门就搜 —— 绝大多数歌原源 1 秒内就能出链，那样每首歌都白搜 6 个平台。
  // 折中：给 1.2 秒宽限，原源还没结束时才把搜索提前发出去。
  let matchesPromise: Promise<any[]> | null = null
  const startMatches = (): Promise<any[]> => {
    if (!matchesPromise) {
      matchesPromise = findServerSourceMatches(songInfo, username).catch(() => [])
    }
    return matchesPromise
  }
  const graceTimer = setTimeout(startMatches, 1200)
  if (typeof (graceTimer as any).unref === 'function') (graceTimer as any).unref()

  // ---- 第 1 段：原源（独立预算，最多 RESOLVE_DIRECT_BUDGET_MS）----
  // 必须用 withHardBudget 逐次套硬闸：attempt() 内部是 callUserApiGetMusicUrl，
  // 它自己会串行问几十个自定义源、每个脚本各有 10~20 秒超时，只在「轮次之间」看 deadline
  // 根本掐不住 —— 实测一首查无此歌的曲子，原源阶段一次调用就把 18 秒预算吃光，
  // 换源阶段拿到了 B站 BV 号也没时间取链（本轮实机复现的正是这个）。
  let direct: any = null
  try {
    if (options.skipDirect) {
      // 重试轮直接进换源：首轮原源那 8 秒已经证明这条路走不通，再问一遍是白等
      // （实测 mg 两轮都「解析超时」，用户干等 28 秒）
      console.log(`[自动换源] 重试跳过原源，直接换源：${songInfo.name}`)
    } else {
      for (const quality of qualities) {
        const left = Math.max(800, deadline - Date.now())
        direct = await withHardBudget(attempt(songInfo, quality), left, '原源取链')
        if (direct) break
      }
    }
  } finally {
    clearTimeout(graceTimer)
  }
  if (direct) return { ...direct, failures }

  // ---- 第 2 段：换源（重置预算与探测配额，保证这一段有完整时间片）----
  // 预算从「候选到手之后」才开始算：搜索本身就慢时，不能连取链的时间一起吃掉。
  let matches: any[] = []
  try {
    matches = await startMatches()
  } catch {
    matches = []
  }
  deadline = Date.now() + RESOLVE_SWITCH_BUDGET_MS
  probes = 0
  if (matches.length) {
    console.log(`[自动换源] 原源不可用，换源候选 ${matches.length} 条：${songInfo.name} → ${[...new Set(matches.map(m => m.source))].join(',')}`)
  }
  for (const quality of qualities) {
    if (suspects.length && rescueExhausted()) break
    for (const match of matches.slice(0, 6)) {
      // 残片抢救预算用尽：再问下去也只是多等，直接走 L2 保底
      if (suspects.length && rescueExhausted()) break
      // 同样逐次套硬闸：保证「换源」这一段严格不超过 RESOLVE_SWITCH_BUDGET_MS，
      // 而不是被第一个候选的内部串行重试吃光。
      const left = Math.max(800, deadline - Date.now())
      if (left <= 800 && Date.now() >= deadline) break
      const hit = await withHardBudget(attempt(match, quality), left, `换源 ${match.source || ''}取链`)
      if (hit) {
        console.log(`[自动换源] 换源成功：${songInfo.name} → ${hit.sourceName} (${hit.quality})`)
        return { ...hit, failures }
      }
    }
  }

  // L2 保底：所有源都只有残片时，投「最长的那一个」，绝不返回「没歌可放」。
  // 用户 2026-11-06 定调：产品要想办法让歌播出来，而不是此路不通就不做。
  // 宁可让用户听到 60 秒的版本并给出提示，也不要弹一个「无法播放」。
  if (suspects.length) {
    const best = suspects.reduce((a, b) => (b.durationMs > a.durationMs ? b : a), suspects[0])
    console.warn(
      `[自动换源] 所有候选都不是完整版，保底投最长的一个：${best.sourceName} ` +
        `${best.durationMs ? `${Math.round(best.durationMs / 1000)}s` : ''}（试过 ${suspects.length} 个残片）`,
    )
    return {
      url: best.url,
      sourceName: best.sourceName,
      quality: best.quality,
      contentType: best.contentType,
      durationMs: best.durationMs,
      failures: [...failures, `仅找到不完整版本（${best.reason}），已投最长的一个`],
      incompleteReason: best.reason,
    }
  }

  return { url: '', sourceName: '', quality: requestedQuality, contentType: '', durationMs: 0, failures }
}

/**
 * 等本地缓存出现（含等待播放器自己那一路下载完成）。
 * 超时返回 null，由调用方决定是否回落到远端中转。
 */
const waitForCachedFile = async (
  songInfo: Record<string, any>,
  quality: string,
  username: string,
  timeoutMs: number,
) => {
  const songKey = `${fileCache.normalizeSongId(songInfo)}_${quality}`
  const deadline = Date.now() + Math.max(0, timeoutMs)
  for (;;) {
    const cached = fileCache.checkCache({ ...songInfo, quality }, username)
    if (cached?.exists && cached.path) return cached
    const progress = fileCache.cacheProgress.get(songKey)
    if (!progress || progress.status === 'error') return null
    if (Date.now() >= deadline) return null
    await new Promise(resolve => setTimeout(resolve, 400))
  }
}

interface XiaoAiTrackTarget {
  /** 本地文件绝对路径（命中缓存时使用，音箱直接读本机文件） */
  path?: string
  /** 远端音频地址（服务端中转） */
  url?: string
  filename: string
  cached: boolean
  /** 真实音频 Content-Type，用于纠正上游的 octet-stream 与 URL 后缀 */
  contentType?: string
  /** 解析来源，写进日志与接口返回，方便排查 */
  via: string
  /** 真实音频时长（毫秒）；前端自动续播用它算切歌时机，0 表示没解析出来 */
  durationMs?: number
  /** 要求中转统一转 mp3（源不是 mp3 时设置） */
  format?: 'mp3'
  /** 转码时的尾部淡出秒数 */
  fadeOutSec?: number
  /** 转码产物的预期落盘路径（中转 tee 到这里，第二次拉流直接命中） */
  mp3Path?: string
  /** 从第 N 秒开始投送（拖动进度条后重新投送用） */
  seekSec?: number
  /**
   * 转码失败标记：置位表示「这首歌的标准转码甚至宽容模式都失败了」。
   * 上层据此删缓存 + 换源重取（而不是原格式直投 —— 设备放不出 m4a/ogg/wma 等于没解决）。
   */
  transcodeError?: string
  /** 写入 mp3 的 ID3 标题（源文件常无标签，用应用侧歌名兜底） */
  title?: string
  /** 写入 mp3 的 ID3 歌手 */
  artist?: string
  /**
   * 置位表示「所有源都只有不完整版本，这是保底投送的那个」。
   * 只用于在界面上如实告诉用户「只找到 60 秒版本」，不阻断播放、不影响自动续播。
   */
  incompleteReason?: string
}

/** 扩展名 → Content-Type（本地缓存文件按真实格式命名过，可以直接推） */
const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.ape': 'audio/x-ape',
}

/**
 * 给一次「换源解析」套总预算。
 *
 * 换源内部虽然已有 deadline，但它只在每次调用「之前」检查，单次 callUserApiGetMusicUrl
 * 或探测挂住时不受约束；再叠加「首轮 + 重试」两趟，实测一首查无此歌的曲子能拖到 121 秒，
 * 前端表现就是「点了投送没反应」。这里加外层硬预算兜住最坏情况。
 */
const withResolveBudget = async <T>(p: Promise<T>, ms: number, fallback: T, label: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      p,
      new Promise<T>(resolve => {
        timer = setTimeout(() => {
          console.warn(`[XiaoAi] ${label}超预算 ${Math.round(ms / 1000)}s，先按失败处理`)
          resolve(fallback)
        }, ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * `/api/music/url` 单次取链的总预算。
 *
 * callUserApiGetMusicUrl 内部会「按源轮换重试」，每个自定义源脚本自身还有 10~20 秒超时，
 * 一首真的查无此歌的曲子实测能把 30 多个源串行问完（45~90 秒）。前端等不到结果就会
 * 「换源 / 缓冲卡死 / 自动跳歌」反复重来，实测 7 分钟内打出 196 次取链（峰值 22 请求/秒）。
 * 这里套一层硬预算：到点按失败返回，让前端拿到明确结论而不是一直等。
 */
const MUSIC_URL_BUDGET_MS = (() => {
  const raw = Number(process.env.MUSIC_URL_BUDGET_MS)
  return Number.isFinite(raw) && raw >= 3000 ? Math.round(raw) : 9000
})()

/**
 * 首次请求（同一首歌 90 秒内没有失败过）用的宽预算。
 *
 * 9 秒总闸对「已经失败过一次、正在被狂重试」的歌是对的，但对首次点播太紧：
 * 自定义源是串行问的，排在前面的慢源（HYWmusic 这类单源就要 20 秒）可能把
 * 本来能播的歌误杀。所以首次给 25 秒，只有进入「失败重试态」才收紧到 9 秒。
 */
const MUSIC_URL_FIRST_BUDGET_MS = (() => {
  const raw = Number(process.env.MUSIC_URL_FIRST_BUDGET_MS)
  return Number.isFinite(raw) && raw >= 5000 ? Math.round(raw) : 25000
})()
/** 多久内算「同一首歌处于失败重试态」（用宽预算还是紧预算的判据） */
const MUSIC_URL_RETRY_WINDOW_MS = 90000

/**
 * 取链失败短缓存：同一首歌在 TTL 内再问，直接复用上一次的失败结论。
 *
 * 失败后前端往往立刻再问同一首（换源失败 → 自动重试），一次真实全网搜索要 9 秒，
 * 缓存 10 秒能把这种风暴从「每次都真搜」降到「一次查表」。成功不写缓存（地址有时效），
 * 失败结论也只记很短时间，避免音源真的恢复后还被挡住。
 */
const MUSIC_URL_FAIL_TTL_MS = (() => {
  const raw = Number(process.env.MUSIC_URL_FAIL_TTL_MS)
  return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : 10000
})()

/**
 * 取链成功后的可播性探测预算（毫秒，0 = 关闭）。
 *
 * 只探 1 字节；B站等 CDN 会返回「形似合法但 403」的直链，
 * 不探就会把死链当成功交给前端，进而演成「解析成功/失败」无限换源。
 */
const MUSIC_URL_PROBE_TIMEOUT_MS = (() => {
  const raw = Number(process.env.MUSIC_URL_PROBE_MS)
  return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : 1500
})()
/**
 * 换源阶段的整体预算。
 *
 * 以前 switchToOtherSource 完全没有总闸：逐个候选调 resolveSwitchCandidate，
 * 而每个候选内部又会把几十个自定义源串行问一遍（西瓜聚合源失败一次要 40~60 秒）。
 * 实测汽水《诀爱》强制现取 **80.7 秒**才返回 —— 汽水本尊只花 1.4 秒就判失败，
 * 剩下 74 秒全耗在换源池上；浏览器/音箱早就超时了，这段等待是纯浪费。
 * 现在每个候选单独套硬闸，整体也不超过本预算，最坏情况变成「预算内尽力，超时给明确结论」。
 */
const MUSIC_SWITCH_BUDGET_MS = (() => {
  const raw = Number(process.env.MUSIC_SWITCH_BUDGET_MS)
  return Number.isFinite(raw) && raw >= 3000 ? Math.round(raw) : 12000
})()
/** 单个换源候选的时间上限：避免第一个慢候选把整体预算一次吃光，后面的候选没机会 */
const MUSIC_SWITCH_CANDIDATE_MS = (() => {
  const raw = Number(process.env.MUSIC_SWITCH_CANDIDATE_MS)
  return Number.isFinite(raw) && raw >= 1000 ? Math.round(raw) : 5000
})()
const musicUrlFailures = new Map<string, { at: number; message: string; attempts: any[]; reason?: string }>()
// 异步 ffprobe 后验命中的试听 URL（10min 内同章再点直接标 isPreview，不阻塞首帧）
const audiobookPreviewHits = new Map<string, number>()

/**
 * 歌单/排行榜这类「读列表」路由的硬超时。
 *
 * 2026-11-22 实测：kg 的公开歌单接口 40 秒不返回，前端一直转圈；
 * 概念版的歌单页在入口映射到 kg，于是跟着一起卡死。读列表是纯展示，
 * 不该让一个慢上游拖住整个页面 —— 超时就降级成空列表并带上原因。
 */
const SONG_LIST_ROUTE_TIMEOUT_MS = (() => {
  const raw = Number(process.env.SONG_LIST_TIMEOUT_MS)
  return Number.isFinite(raw) && raw >= 3000 ? Math.round(raw) : 12000
})()
const withRouteTimeout = <T>(p: Promise<T> | T, ms: number, label: string): Promise<T> => {
  const promise = Promise.resolve(p)
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms)
    timer.unref?.()
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      err => { clearTimeout(timer); reject(err) },
    )
  })
}
const isRouteTimeout = (err: any): boolean => /超时（\d+ms）/.test(String(err?.message || ''))
/**
 * 同歌并发取链合并（single-flight）：key → 先到请求的最终响应。
 *
 * 「用户点播」和「汽水待补 / 失败重试」会同时打同一首歌，以前两个请求各自把 30+ 音源问一遍、
 * 再同时拉同一路流（日志里两次取链 + socket hang up 就是这么来的）。后来者直接复用先到者的响应。
 */
const inflightMusicUrls = new Map<string, Promise<{ status: number; headers: Record<string, any>; body: string }>>()
/** key → 最近一次失败时刻：决定这一首用紧预算还是宽预算 */
const musicUrlRecentFails = new Map<string, number>()
/** 全站最近的取链失败时刻（熔断用：音源整体挂了就别再让每一首都死等 25 秒） */
const musicUrlFailStamps: number[] = []
const MUSIC_URL_STRESS_FAILS = 3
const MUSIC_URL_STRESS_WINDOW_MS = 60000

const isMusicUrlStressed = (): boolean => {
  const cutoff = Date.now() - MUSIC_URL_STRESS_WINDOW_MS
  while (musicUrlFailStamps.length && musicUrlFailStamps[0] < cutoff) musicUrlFailStamps.shift()
  return musicUrlFailStamps.length >= MUSIC_URL_STRESS_FAILS
}

/**
 * 这一首此刻该给多长的取链预算。
 * 单曲重试态（90 秒内失败过）或整体熔断态（1 分钟内失败 ≥3 次）都收紧到 9 秒；
 * 其余情况给 25 秒宽预算，避免把「只是排在慢源后面的好歌」误杀。
 */
const pickMusicUrlBudget = (key: string): number => {
  const last = musicUrlRecentFails.get(key) || 0
  const retrying = Date.now() - last < MUSIC_URL_RETRY_WINDOW_MS || isMusicUrlStressed()
  return retrying ? MUSIC_URL_BUDGET_MS : MUSIC_URL_FIRST_BUDGET_MS
}

// 远端流加密探测见 `utils/streamEncryption.ts`（server.ts 与 extraSources/soda.ts 共用）
const buildMusicUrlFailKey = (songInfo: any, quality: string, username: string, enableAutoSwitchApiSource?: boolean): string => {
  const id = String(songInfo?.songmid || songInfo?.id || songInfo?.hash || songInfo?.name || '')
  // 必须带用户名：不同用户的可用音源/平台账号不一样，A 取不到不代表 B 取不到
  // 必须带自动换源开关：关时 userApi.ts 只试第一个候选、开时试全候选，同一首歌的失败结论
  // 在两种语义下不能互相复用（否则开着关过的结论会污染）。归一化：undefined 与 true 都是 auto。
  const auto = enableAutoSwitchApiSource === false ? 'noauto' : 'auto'
  return `${username || ''}|${String(songInfo?.source || '')}|${id}|${quality || ''}|${auto}`
}

/**
 * 并发取链合并的键（single-flight）。
 *
 * 只有「同用户 + 同平台 + 同曲 ID + 同音质 + 同排除清单」才允许合并：
 * 带 excludeApiSources 的重试请求和不带的一次请求语义完全不同，合并会拿到错的结果。
 * 曲 ID 缺失时返回空串 —— 宁可各自走一遍，也不要把一堆无名请求撮到一起。
 */
const buildMusicUrlFlightKey = (payload: any, username: string): string => {
  const song = payload?.songInfo || {}
  const id = String(song.songmid || song.id || song.hash || '')
  if (!id) return ''
  const excludes = Array.isArray(payload?.excludeApiSources)
    ? payload.excludeApiSources.map((n: any) => String(n)).sort().join(',')
    : ''
  return [
    username || '',
    String(song.source || ''),
    id,
    String(payload?.quality || ''),
    excludes,
    payload?.noCache ? 'nocache' : '',
    // 自动换源开关会改变候选集（关时只试第一个），语义不同不能合并；
    // 归一化：不传（默认开）与显式 true 都算 auto，避免同一语义被拆成两个键。
    payload?.enableAutoSwitchApiSource === false ? 'noauto' : 'auto',
  ].join('|')
}

/** 搜索条数上限：默认 1200（单平台全量）；聚合搜索传 maxItems 收紧，夹在 50~1200 之间防误传 */
const clampSearchMaxItems = (raw: any): number => {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 1200
  return Math.min(Math.max(Math.round(n), 50), 1200)
}

const readMusicUrlFailure = (key: string) => {
  const hit = musicUrlFailures.get(key)
  if (!hit) return null
  const age = Date.now() - hit.at
  if (age >= MUSIC_URL_FAIL_TTL_MS) {
    musicUrlFailures.delete(key)
    return null
  }
  return { ...hit, retryAfterMs: MUSIC_URL_FAIL_TTL_MS - age }
}

const rememberMusicUrlFailure = (key: string, message: string, attempts: any[] = [], reason = '') => {
  if (!MUSIC_URL_FAIL_TTL_MS) return
  // 只留最近的 200 条：长跑之后不让它变成内存泄漏
  if (musicUrlFailures.size >= 200) {
    const cutoff = Date.now() - MUSIC_URL_FAIL_TTL_MS
    for (const [k, v] of musicUrlFailures) if (v.at <= cutoff) musicUrlFailures.delete(k)
    if (musicUrlFailures.size >= 200) musicUrlFailures.clear()
  }
  musicUrlFailures.set(key, { at: Date.now(), message, attempts, reason })
  musicUrlRecentFails.set(key, Date.now())
  musicUrlFailStamps.push(Date.now())
  if (musicUrlFailStamps.length > 20) musicUrlFailStamps.splice(0, musicUrlFailStamps.length - 20)
  // 这个表只用来判「是不是在重试态」，顺手限制一下规模
  if (musicUrlRecentFails.size > 500) {
    const cutoff = Date.now() - MUSIC_URL_RETRY_WINDOW_MS
    for (const [k, at] of musicUrlRecentFails) if (at <= cutoff) musicUrlRecentFails.delete(k)
    if (musicUrlRecentFails.size > 500) musicUrlRecentFails.clear()
  }
}

/**
 * 给一个 Promise 套硬预算：到点返回 null。
 * 同时给原 Promise 挂一个 catch —— 预算之后它才 reject 的话会变成
 * unhandledRejection，能直接把 Node 进程干掉。
 */
const withHardBudget = async <T>(p: Promise<T>, ms: number, label: string): Promise<T | null> => {
  p.catch(() => { /* 预算之后迟到的失败直接丢弃 */ })
  let timer: NodeJS.Timeout | undefined
  const raced = await Promise.race<T | null>([
    p,
    new Promise<null>(resolve => {
      timer = setTimeout(() => {
        console.warn(`[歌曲播放] ${label}超出 ${Math.round(ms / 1000)} 秒预算，按失败返回`)
        resolve(null)
      }, ms)
    }),
  ])
  if (timer) clearTimeout(timer)
  return raced
}

/**
 * 搜索首页请求的重试壳：平台偶发超时（如咪咕 jadeite 在并发下偶发 Request Timeout）
 * 会让整次搜索直接 500。重试一次成本很低，成功率提升明显。
 *
 * 2026-11-16 实测：把退避改成 300/1200ms 递增没有效果——QQ 音乐限流窗口远长于 1.5 秒，
 * 递增重试仍然全失败，只是让用户多等 1.3 秒。所以这里保持「快速失败」，不做过长纠缠；
 * 真正减少限流的是两件事：一是各平台 musicSearch 内部重试次数收敛（避免瞬间连打），
 * 二是前端自动关联的搜索结果短缓存（local_music.js 的 lmSearchCache）。
 */
const searchWithRetry = async <T>(label: string, fn: () => Promise<T>, retries = 1): Promise<T> => {
  let lastErr: any
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn()
    } catch (e: any) {
      lastErr = e
      if (i < retries) {
        console.warn(`[搜索] ${label} 第 ${i + 1} 次失败，200ms 后重试：${e?.message || e}`)
        await new Promise(resolve => setTimeout(resolve, 200))
      }
    }
  }
  throw lastErr
}

/**
 * 歌单维度搜索分发（type=playlist，供 /api/music/search 单平台与聚合共用）。
 *
 * 以前只有网易云的 extendSearch 实现了 searchPlaylist，其它源点「歌单」直接 400。
 * 现在各平台用各自已有的歌单搜索接口补齐：
 *   - wy：extendSearch.searchPlaylist（专用 /api/cloudsearch/pc type=1000）
 *   - tx / kg / kw / mg：musicSdk[source].songList.search（各源 SDK 里本来就有，只是没接到搜索维度）
 *   - kglite：没有独立歌单库，行为和歌单页一致——取酷狗公共歌单，标 source='kglite'（取链走概念版通道）
 *   - bili / soda / au：不在 musicSdk 里，走 extraSources.searchSongList
 */
const searchPlaylistBySource = async (
  source: string,
  name: string,
  page: number,
  limit: number,
): Promise<{ list: any[]; total: number; allPage: number; source: string }> => {
  if (extraSources.isExtraSource(source)) {
    const d: any = await extraSources.searchSongList(source, name, page, limit)
    const list = (d?.list || []).map((it: any) => ({ ...it, source }))
    const total = Number(d?.total) || list.length
    return { list, total, allPage: Number(d?.allPage) || Math.ceil(total / limit) || 1, source }
  }
  if (source === 'kglite') {
    const kgSongList = musicSdk.kg?.songList
    if (!kgSongList || typeof kgSongList.search !== 'function') {
      throw Object.assign(new Error('酷狗概念版暂不支持歌单搜索'), { statusCode: 400 })
    }
    const d: any = await kgSongList.search(name, page, limit)
    const list = (d?.list || []).map((it: any) => ({ ...it, source: 'kglite' }))
    const total = Number(d?.total) || list.length
    return { list, total, allPage: Math.ceil(total / limit) || 1, source }
  }
  const ext = musicSdk[source]?.extendSearch
  const songList = musicSdk[source]?.songList
  const ownFn = typeof ext?.searchPlaylist === 'function' ? ext.searchPlaylist : null
  const listFn = typeof songList?.search === 'function' ? songList.search : null
  if (!ownFn && !listFn) {
    throw Object.assign(new Error(`音源 ${source} 暂不支持歌单搜索`), { statusCode: 400 })
  }
  const d: any = ownFn ? await ownFn.call(ext, name, page, limit) : await listFn.call(songList, name, page, limit)
  const list = (d?.list || []).map((it: any) => ({ ...it, source: it.source || source }))
  const total = Number(d?.total) || list.length
  return { list, total, allPage: Number(d?.allPage) || Math.ceil(total / limit) || 1, source }
}

/**
 * 投送前确定音频来源，优先级：
 *   本地缓存 → 客户端直链 → 预解析地址（需探测） → 现解析（换源 + 探测）
 * 开了「先缓存再投送」且缓存未命中时，会先把整首下载到本地再投送。
 */
const resolveXiaoAiTrackRaw = async (
  req: IncomingMessage,
  songInfo: Record<string, any>,
  quality: string,
  verifiedUsername: string,
  directStreamUrl = '',
  options: { skipCache?: boolean; badCacheRetried?: boolean } = {},
): Promise<XiaoAiTrackTarget> => {
  const songName = String(songInfo.name || songInfo.title || 'track')
  const singer = String(songInfo.singer || '')
  const filename = `${singer ? `${singer} - ` : ''}${songName}.mp3`.replace(/[\\/:*?"<>|]/g, '_')

  // 1. 本地缓存命中：音源死活都不影响，首字节几乎为零
  //    skipCache=true 用在「转码失败后换源」：那个文件本身就是坏的，不能再命中它
  if (!options.skipCache) try {
    const cached = fileCache.checkCache({ ...songInfo, quality }, verifiedUsername)
    if (cached?.exists && cached.path) {
      const cachedDuration = probeLocalFileDuration(cached.path)
      // L3：缓存命中也得校验 —— 脏文件（占位音频/被截断）一旦落盘就会**永久**命中，
      // 前面所有换源逻辑都白做。这里只「跳过不删」：文件可能是用户自己想留的短版本，
      // 换源后会拿到更好的；万一换不到，L2 保底仍会投它。
      const cachedVerdict = judgePlaybackDuration({
        expectedSec: parseIntervalSec(songInfo.interval),
        actualSec: cachedDuration / 1000,
        name: songInfo.name,
      })
      if (cachedVerdict.level === 'suspect') {
        console.warn(
          `[XiaoAi] 本地缓存是不完整版本，跳过并换源：${filename}（${cachedVerdict.reason}）`,
        )
        syncLog.warn(`[XiaoAi] 本地缓存不完整（${cachedVerdict.reason}），已跳过该缓存，继续换源：${filename}`)
      } else {
        console.log(`[XiaoAi] 命中本地缓存，直接投送：${filename}`)
        return {
          path: cached.path,
          filename,
          cached: true,
          contentType: AUDIO_MIME_BY_EXT[path.extname(cached.path).toLowerCase()],
          via: '本地缓存',
          durationMs: cachedDuration,
        }
      }
    }
  } catch {
    /* 缓存索引异常时继续走远端解析 */
  }

  const directUrl = String(directStreamUrl || '').trim()
  const rawSongUrl = String(songInfo.url || songInfo.streamUrl || songInfo.meta?.url || '').trim()
  const httpUrl = /^https?:\/\//i.test(directUrl) ? directUrl : /^https?:\/\//i.test(rawSongUrl) ? rawSongUrl : ''

  // 2. 已经是绝对可播放地址，直接用
  if (httpUrl) {
    // 直链不经音源解析，但「真实时长」还是要测一下：自动续播全靠它决定什么时候切歌。
    // 给一个很短的预算（不达标就当没有），投送本身不能被探测拖慢。
    const probe = await probeWithBudget(httpUrl)
    return {
      url: httpUrl,
      filename,
      cached: false,
      contentType: probe?.contentType || '',
      via: '客户端直链',
      durationMs: probe?.durationMs || 0,
    }
  }

  // 3. 站内相对地址：补全成绝对地址，并把播放器 token 带进查询串
  if (rawSongUrl) {
    const userToken = String(req.headers['x-user-token'] || '')
    const absolute = `${getRequestOrigin(req)}${rawSongUrl.startsWith('/') ? '' : '/'}${rawSongUrl}`
    const withToken = userToken && !absolute.includes('token=')
      ? `${absolute}${absolute.includes('?') ? '&' : '?'}token=${encodeURIComponent(userToken)}`
      : absolute
    const probe = await probeWithBudget(withToken)
    return {
      url: withToken,
      filename,
      cached: false,
      contentType: probe?.contentType || '',
      via: '站内地址',
      durationMs: probe?.durationMs || 0,
    }
  }

  // 4. 预解析缓存：自动续播切歌时走这条，省掉音源解析耗时；但地址可能已失效，要探测
  //    skipCache=true（转码失败换源）时必须连它一起跳过并删除：旧实现只跳过本地文件缓存，
  //    playCache 里的坏地址照样命中，等于「换了源又拿回同一个坏地址」，自愈链实际是空的（P-1137）。
  const cacheKey = buildTrackKey(songInfo, quality)
  if (options.skipCache && cacheKey && deleteCachedTrackBySong(songInfo, quality)) {
    syncLog.warn(`[XiaoAi] 转码失败换源：已清除预解析地址缓存 ${cacheKey}`)
  }
  const cachedTrack = options.skipCache ? { url: '', durationMs: 0 } : getCachedTrack(cacheKey)
  if (cachedTrack.url) {
    const probe = await probeAudioCached(cachedTrack.url)
    if (probe.ok) {
      return {
        url: cachedTrack.url,
        filename,
        cached: true,
        contentType: probe.contentType,
        via: '预解析地址',
        durationMs: probe.durationMs || cachedTrack.durationMs,
      }
    }
    console.warn(`[XiaoAi] 预解析地址已失效，重新解析：${filename}（${probe.detail}）`)
  }

  if (!songInfo.source) throw new Error('缺少可投送的歌曲信息（需要 source 或可播放地址）')

  const existingDownload = !!fileCache.cacheProgress.get(
    `${fileCache.normalizeSongId(songInfo)}_${quality}`,
  )

  // 4.5 「播放即缓存」的落盘竞态：前端点播会同时触发 /cache/download，
  //     投送到这里的缓存检查往往比下载完成早 1 秒左右 → 缓存明明成功，
  //     推给音箱的却是别的平台换源版本。只有这首歌确实还在下载时才等
  //     （waitForCachedFile 没有下载任务会立即返回），最多 12 秒。
  if (existingDownload) {
    const arrived = await waitForCachedFile(songInfo, quality, verifiedUsername, 12000)
    if (arrived?.path) {
      // 落盘文件也要复判：这个文件可能就是前端下载的占位残片（L3 同款风险），
      // 是残片就别接，继续走现解析（那边有完整的换源链）
      const arrivedVerdict = judgePlaybackDuration({
        expectedSec: parseIntervalSec(songInfo.interval),
        actualSec: probeLocalFileDuration(arrived.path) / 1000,
        name: songInfo.name,
      })
      if (arrivedVerdict.level !== 'suspect') {
        console.log(`[XiaoAi] 等到本地缓存落盘，直接投送：${filename}`)
        return {
          path: arrived.path,
          filename,
          cached: true,
          contentType: AUDIO_MIME_BY_EXT[path.extname(arrived.path).toLowerCase()],
          via: '本地缓存（等待下载完成）',
          durationMs: probeLocalFileDuration(arrived.path),
        }
      }
      console.warn(`[XiaoAi] 等到的本地缓存不完整（${arrivedVerdict.reason}），不采用，继续换源：${filename}`)
    }
    console.warn(`[XiaoAi] 缓存仍在下载中或不可用，先按换源投送：${filename}`)
  }

  // 5. 现解析：原源 → 换源 → 音质降级，每个候选都做音频探测
  //    两趟都套硬预算（首轮 18s + 重试 10s），最坏 28s 左右给结论，不再让用户干等两分钟。
  //    首轮 15s→18s：内部已拆成「原源 10s + 换源 10s」，外层只给 15s 时换源阶段只剩 5s，
  //    B站兜底搜到 BV 号也来不及取链（实测 8/8 次投送失败）。
  const emptyResolved: ResolvedPlayableAudio = {
    url: '',
    sourceName: '',
    quality,
    contentType: '',
    durationMs: 0,
    failures: ['解析超时'],
  }
  let resolved = await withResolveBudget(
    resolvePlayableAudio(songInfo, quality, verifiedUsername),
    18000,
    emptyResolved,
    '首轮换源',
  )
  // 偶发音源抖动（kg 平台尤甚）：首轮全失败时再给一次机会，避免无谓的 400 投送失败
  if (!resolved.url) {
    await new Promise(r => setTimeout(r, 500))
    const retried = await withResolveBudget(
      // 重试只走换源不走原源：两轮都问同一批慢源是 mg「28 秒才失败」的真实原因
      resolvePlayableAudio(songInfo, quality, verifiedUsername, { skipDirect: true }),
      10000,
      { ...emptyResolved, failures: ['重试解析超时'] },
      '重试换源',
    )
    if (retried.url) {
      console.log(`[XiaoAi] 音源首轮失败，重试解析成功：${filename}`)
      resolved = retried
    } else {
      // 两轮都失败：把重试的失败原因并进来，日志里能看到完整线索
      resolved = { ...resolved, failures: [...resolved.failures, ...retried.failures].slice(0, 6) }
    }
  }
  if (!resolved.url) {
    const detail = resolved.failures.slice(0, 3).join('；') || '没有可用音源'
    console.warn(`[XiaoAi] 音源全部不可播：${filename} → ${detail}`)
    throw new Error(`没有可用音源（已自动换源）：${detail}`)
  }
  console.log(`[XiaoAi] 音源可用：${filename} ← ${resolved.sourceName} (${resolved.quality})`)
  if (resolved.incompleteReason) {
    // L5：所有源都只有不完整版本时照常投送，但如实记录下来 —— 用户听到 60 秒就没了
    // 不是 bug 而是音源现实，界面上要能说出原因，不能让人以为播放器坏了。
    syncLog.warn(`[XiaoAi] 只找到不完整版本，按最长的一个投送：${filename}（${resolved.incompleteReason}）`)
  }

  // 6. 先缓存再投送：整首落盘后推本地文件，彻底避开音箱拉流超时与中途断流
  //    默认关闭（cacheBeforePlay=false），即音箱直接按远端地址拉流；需要时可在页面打开。
  const config = loadXiaoAiConfig()
  if (config.cacheBeforePlay) {
    const effectiveQuality = resolved.quality || quality
    // 播放器自己在播这首歌时也会触发缓存下载；两边同时下会抢同一个 .tmp 文件，
    // 所以先等它下完，只有确实没人下才自己发起。
    const cached = await waitForCachedFile(songInfo, effectiveQuality, verifiedUsername, existingDownload ? 30000 : 0)
    if (cached) {
      console.log(`[XiaoAi] 先缓存后投送：${filename}`)
      setCachedTrackUrl(cacheKey, resolved.url, resolved.durationMs)
      const cachedTarget: XiaoAiTrackTarget = {
        path: cached.path,
        filename,
        cached: true,
        contentType: AUDIO_MIME_BY_EXT[path.extname(cached.path).toLowerCase()],
        via: `先缓存后投送（${resolved.sourceName}）`,
        durationMs: probeLocalFileDuration(cached.path) || resolved.durationMs,
        incompleteReason: resolved.incompleteReason,
      }
      // 落盘复判（D1'）：探测是流头估算，会员通道/流式地址可能估出偏大值让残片漏网
      //（2026-11-06 实机：wy 320k 估算通过，落盘真实 28.9s）。坏文件再给一次换源机会；
      // 第二次还坏就如实提示，不再循环。
      const cacheVerdict = judgePlaybackDuration({
        expectedSec: parseIntervalSec(songInfo.interval),
        actualSec: (cachedTarget.durationMs || 0) / 1000,
        name: songInfo.name,
      })
      if (cacheVerdict.level === 'suspect' && !options.badCacheRetried) {
        syncLog.warn(`[XiaoAi] 换源落盘文件仍不完整（${cacheVerdict.reason}），清缓存重新解析一次：${filename}`)
        try { fs.unlinkSync(cached.path) } catch { /* 文件没了更好 */ }
        return resolveXiaoAiTrackRaw(req, songInfo, quality, verifiedUsername, directStreamUrl, {
          ...options,
          skipCache: true,
          badCacheRetried: true,
        })
      }
      if (cacheVerdict.level === 'suspect') {
        cachedTarget.incompleteReason = cacheVerdict.reason || resolved.incompleteReason
        syncLog.warn(`[XiaoAi] 重新解析后落盘文件仍不完整（${cacheVerdict.reason}），如实提示后投送：${filename}`)
      }
      return cachedTarget
    }
    try {
      await Promise.race([
        fileCache.downloadAndCache(songInfo, resolved.url, effectiveQuality, verifiedUsername),
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error('缓存超时 60s')), 60000)),
      ])
    } catch (error: any) {
      console.warn(`[XiaoAi] 预缓存失败，回落到远端中转：${error?.message || error}`)
    }
    const afterDownload = await waitForCachedFile(songInfo, effectiveQuality, verifiedUsername, 15000)
    if (afterDownload) {
      console.log(`[XiaoAi] 先缓存后投送：${filename}`)
      setCachedTrackUrl(cacheKey, resolved.url, resolved.durationMs)
      const afterTarget: XiaoAiTrackTarget = {
        path: afterDownload.path,
        filename,
        cached: true,
        contentType: AUDIO_MIME_BY_EXT[path.extname(afterDownload.path).toLowerCase()],
        via: `先缓存后投送（${resolved.sourceName}）`,
        durationMs: probeLocalFileDuration(afterDownload.path) || resolved.durationMs,
        incompleteReason: resolved.incompleteReason,
      }
      const afterVerdict = judgePlaybackDuration({
        expectedSec: parseIntervalSec(songInfo.interval),
        actualSec: (afterTarget.durationMs || 0) / 1000,
        name: songInfo.name,
      })
      if (afterVerdict.level === 'suspect' && !options.badCacheRetried) {
        syncLog.warn(`[XiaoAi] 换源落盘文件仍不完整（${afterVerdict.reason}），清缓存重新解析一次：${filename}`)
        try { fs.unlinkSync(afterDownload.path) } catch { /* 文件没了更好 */ }
        return resolveXiaoAiTrackRaw(req, songInfo, quality, verifiedUsername, directStreamUrl, {
          ...options,
          skipCache: true,
          badCacheRetried: true,
        })
      }
      if (afterVerdict.level === 'suspect') {
        afterTarget.incompleteReason = afterVerdict.reason || resolved.incompleteReason
        syncLog.warn(`[XiaoAi] 重新解析后落盘文件仍不完整（${afterVerdict.reason}），如实提示后投送：${filename}`)
      }
      return afterTarget
    }
    console.warn(`[XiaoAi] 预缓存未命中，回落到远端中转：${filename}`)
  }

  setCachedTrackUrl(cacheKey, resolved.url, resolved.durationMs)
  return {
    url: resolved.url,
    filename,
    cached: false,
    contentType: resolved.contentType,
    via: `音源 ${resolved.sourceName}`,
    durationMs: resolved.durationMs,
    incompleteReason: resolved.incompleteReason,
  }
}

/**
 * 统一 mp3：在原始解析结果上再套一层格式归一。
 *
 *  - 源是本地文件且不是 mp3 → 转码落到 `cache/<用户>/xiaoai/<key>.mp3`（进缓存体系、受限额管）
 *  - 源是远端地址 → 给流 token 打上 format=mp3，中转时边转边发并把产物 tee 到磁盘
 *  - 已是 mp3 或 ffmpeg 不可用 → 原样返回（只降级格式，不影响能播）
 *
 * 尾部淡出只在「真的需要转码」时生效：对已是 mp3 的源强制重编码会二次损失音质，
 * 这里宁可不淡出。
 */
const applyMp3Unification = async (
  target: XiaoAiTrackTarget,
  songInfo: Record<string, any>,
  quality: string,
  username: string,
): Promise<XiaoAiTrackTarget> => {
  const config = loadXiaoAiConfig()
  const policy = config.mp3Policy || (config.unifyMp3 === false ? 'off' : 'auto')
  if (policy === 'off') return target
  const fadeOutSec = Number(config.fadeOutSec) || 0
  // 应用侧歌名/歌手：转码时写进 mp3 的 ID3，保证设备屏显真歌名而非占位（Theme Of Loft）
  const metaTitle = String(songInfo.name || songInfo.title || '').trim()
  const metaArtist = String(songInfo.singer || songInfo.artist || '').trim()

  // auto：音箱原生能播的容器直接投，省掉一次转码（实测 mp3/flac/wav 有进度，
  // m4a/ogg/wma 拉完流零进度 = 放不出来，必须转）。always 则跳过这层、一律转码。
  if (policy === 'auto' && isNativePlayable({ path: target.path, url: target.url, contentType: target.contentType })) {
    const mime = String(target.contentType || '').toLowerCase()
    const contentType = mime || (isMp3File(target.path || '') ? 'audio/mpeg' : target.contentType)
    return { ...target, contentType, title: metaTitle, artist: metaArtist }
  }

  if (target.path) {
    // 已是 mp3：原样复用，但把 title/artist 带上，便于流式重拉时也能写进 ID3
    if (isMp3File(target.path)) {
      return { ...target, title: metaTitle, artist: metaArtist }
    }
    const dest = mp3CachePath(username, songInfo, quality)
    const result = await transcodeFileToMp3(target.path, dest, {
      fadeOutSec,
      durationMs: Number(target.durationMs) || 0,
      title: metaTitle,
      artist: metaArtist,
    })
    if (!result.ok || !result.path) {
      // 不再「按原格式投送」了事：设备对 m4a/ogg/wma 是零进度（灯亮无声），
      // 等同于放弃。这里只打标记，交给 resolveXiaoAiTrack 删缓存 + 换源重取。
      const reason = String(result.error || '未知原因')
      console.warn(`[XiaoAi] 统一 mp3 失败（标准+宽容模式都失败）：${target.filename}（${reason.slice(0, 160)}）`)
      return { ...target, title: metaTitle, artist: metaArtist, transcodeError: reason }
    }
    // 关键修复：必须采用「转码后 mp3」的真实时长，而不是沿用上游可能错误的源时长。
    // 例如 B站 m4a 的本地探测为 0，旧逻辑会回退到源视频时长（可达 40 分钟），
    // 导致进度条几乎不动、自动续播永不触发；这里优先用转码产物的头部解析时长。
    const mp3Duration = probeLocalFileDuration(result.path)
    return {
      ...target,
      path: result.path,
      contentType: 'audio/mpeg',
      via: `${target.via}｜转 mp3`,
      durationMs: mp3Duration > 0 ? mp3Duration : (Number(target.durationMs) || mp3Duration),
      title: metaTitle,
      artist: metaArtist,
    }
  }

  if (target.url) {
    // 源本身就是 mp3：不必转码（省 CPU，也避免 320k 再编码带来的音质损失）。
    // 判据用探测到的 Content-Type 与 URL 后缀，任一命中即视为 mp3 直投。
    const mime = String(target.contentType || '').toLowerCase()
    const looksMp3 =
      mime.includes('audio/mpeg') || mime.includes('audio/mp3') || /\.mp3(\?|#|$)/i.test(target.url)
    if (looksMp3) return { ...target, contentType: 'audio/mpeg', title: metaTitle, artist: metaArtist }
    if (!(await isFfmpegAvailable())) return { ...target, title: metaTitle, artist: metaArtist }
    return {
      ...target,
      format: 'mp3',
      fadeOutSec,
      mp3Path: mp3CachePath(username, songInfo, quality),
      title: metaTitle,
      artist: metaArtist,
    }
  }
  return target
}

/**
 * 小爱音箱不兼容无损封装：flac/ape/wav 在部分固件上「能拉流但不出声」，且部分曲库会把无损曲
 * 判成 VIP 版权闸门（unplayableCode=2）直接不拉流。所以无论用户选什么音质，投送一律降为最高有损
 * 320k，再走 unifyMp3 统一转 mp3。
 */
const LOSSLESS_QUALITIES = new Set([
  'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master', 'ape', 'wav',
])

/**
 * 投送前确定音频来源（对外入口），在原始解析结果上再叠加 mp3 统一。
 */
const resolveXiaoAiTrack = async (
  req: IncomingMessage,
  songInfo: Record<string, any>,
  quality: string,
  verifiedUsername: string,
  directStreamUrl = '',
): Promise<XiaoAiTrackTarget> => {
  // 无损音质对小爱无意义：直接降为 320k，避免「投出去不响 / 被版权闸门拦掉」
  if (LOSSLESS_QUALITIES.has(quality)) {
    console.log(`[XiaoAi] 无损音质 ${quality} 对小爱无意义，统一降为 320k 转码投送`)
    syncLog.info(`[XiaoAi] 无损音质 ${quality} 对小爱无意义，统一降为 320k 转码投送`)
    quality = '320k'
  }

  // 坏曲账本（r73 方案2）：转码+换源都失败的曲目在 15min 内复用原格式文件直投，
  // 不再重复「下载×2+转码×4」全链路（实测每次 ~20s+）。直链场景（directStreamUrl）不查账，
  // 那是新下载的文件与账本无关；文件被 LRU 清理时 peekBadTrack 返 null 自动重走全链路。
  if (!directStreamUrl) {
    const bad = peekBadTrack(songInfo, quality)
    if (bad) {
      const durMs = probeLocalFileDuration(bad.filePath)
      const baseName = path.basename(bad.filePath)
      const ext = path.extname(bad.filePath).toLowerCase()
      const reuseContentType = ext === '.m4a' || ext === '.mp4' ? 'audio/mp4'
        : ext === '.ogg' ? 'audio/ogg'
        : ext === '.flac' ? 'audio/flac'
        : ext === '.wav' ? 'audio/wav'
        : 'audio/mpeg'
      console.warn(`[XiaoAi] 坏曲账本命中，复用原格式文件直投：${baseName}（${Math.round(durMs / 1000)}s）`)
      syncLog.warn(`[XiaoAi] 坏曲账本命中，复用原格式文件直投：${baseName}（${Math.round(durMs / 1000)}s）`)
      return {
        path: bad.filePath,
        filename: baseName,
        cached: true,
        contentType: reuseContentType,
        via: `${bad.via}｜坏源原格式复用`,
        durationMs: durMs > 0 ? durMs : 0,
      }
    }
  }

  const target = await resolveXiaoAiTrackRaw(req, songInfo, quality, verifiedUsername, directStreamUrl)
  let unified: XiaoAiTrackTarget
  try {
    unified = await applyMp3Unification(target, songInfo, quality, verifiedUsername)
  } catch (error: any) {
    console.warn(`[XiaoAi] mp3 统一异常，按原格式投送：${error?.message || error}`)
    return target
  }
  if (!unified.transcodeError) return unified

  // 转码这条路上彻底走不通了（标准 + 宽容模式都失败）。
  // 坏文件十有八九就在缓存里：删掉它、跳过缓存、换源重新取一次 —— 这才是解决方案，
  // 而不是把转不动的原格式硬推给设备（设备对 m4a/ogg/wma 是零进度，等于没声音）。
  const badPath = String(target.path || '')
  if (badPath) {
    try {
      fs.unlinkSync(badPath)
      syncLog.warn(`[XiaoAi] 转码失败，已删除坏缓存：${path.basename(badPath)}`)
    } catch {
      /* 文件已被清理/占用时忽略，换源仍可继续 */
    }
  }
  // 坏缓存背后往往钉着同一条预解析地址：不清它，下一次投送还会命中同一个坏地址（P-1137）
  deleteCachedTrackBySong(songInfo, quality)
  console.warn(`[XiaoAi] 转码失败，换源重取：${target.filename}（${String(unified.transcodeError).slice(0, 120)}）`)
  const retry = await resolveXiaoAiTrackRaw(req, songInfo, quality, verifiedUsername, '', { skipCache: true })
  const retryUnified = await applyMp3Unification(retry, songInfo, quality, verifiedUsername)
  if (!retryUnified.transcodeError) {
    syncLog.info(`[XiaoAi] 换源后转码成功：${retryUnified.filename}（${retryUnified.via}）`)
    // 新文件能正常转码：旧账条目已过时（可能是偶发网络截断），清掉别挡后续投送
    clearBadTrack(songInfo, quality)
    return retryUnified
  }
  // 换源也没救回来（同一路源、同一个坏文件，例如汽水《秋酿》的 AAC 参数集损坏）。
  // 这里退一步按原格式投送：实测这类「AAC 装在缓存文件里」的曲目设备是能播的
  // （秋酿在 r26/r27 就是原格式直投播出来的），真播不出来的只是少数。
  // 拒绝投送会把本来能听的歌变成报错，那才是真退步 —— 所以保留兜底，但把标记带上，
  // 日志与前端都能看出「这首没转码成功，可能无声」。
  syncLog.warn(
    `[XiaoAi] 转码与换源都失败，按原格式投送（可能无声）：${retryUnified.filename}（${String(retryUnified.transcodeError).slice(0, 120)}）`,
  )
  // 记入坏曲账本（r73 方案2）：15min 内同曲投送直接复用本文件，不再重复全链路
  if (retryUnified.path) noteBadTrack(songInfo, quality, retryUnified.path, retryUnified.via || '原格式')
  return { ...retryUnified, via: `${retryUnified.via}｜转码失败-原格式` }
}

// 定时关机到点时统一停掉当前选中的全部设备（只做停止播放，不承诺断电）
sleepTimer.setStopHandler(() => xiaoAiService.stop())

// 播放自检用：本次投送之后音箱是否真的来拉过我们这一路流。
// 曲库把某些 audioID 标成「试听资源」，但音箱只要拉了本机流就是在放我们推的音频，
// 不能仅凭元数据就告警「正在播试听片段」把用户引去关歌词开关。
xiaoAiService.setStreamPulledProbe(() => lastXiaoAiStreamAt > lastXiaoAiPushAt)
// 每次向下游写出数据都刷新「最近推流时刻」：/status 据此暴露 serverSending（手册 P-1110）
setStreamSentProbe(() => {
  lastXiaoAiSentAt = Date.now()
})
// 转码彻底失败（源音频损坏）时记一笔：/status 据此暴露 streamFailed，
// 前端才能提示「这首歌放不出来」而不是假装还在播（手册 P-1118）
setStreamFailedProbe(() => {
  lastXiaoAiStreamFailedAt = Date.now()
})

/**
 * 拒拉后让设备真正停下。
 *
 * 音箱拿旧 URL 重拉被 410 打回后不会自己转停止态：每 9 秒重试一次，
 * 状态还一直报「播放中 / position=0」，界面就停在假的播放态（真机 2026-11-02 实测）。
 * 这里补一次 stop，让设备落回停止态。10 秒内只发一次，避免重试风暴把云端接口刷爆。
 */
let lastReplayStopAt = 0
setReplayBlockedHook(sid => {
  // 只对「当前这一路」生效：其它旧流的重拉由 retire/drain 自己处理
  if (sid && lastXiaoAiStreamSid && sid !== lastXiaoAiStreamSid) return
  const now = Date.now()
  if (now - lastReplayStopAt < 10000) return
  lastReplayStopAt = now
  void xiaoAiService
    .stop()
    .then(result => {
      if (result.success) syncLog.info('[XiaoAi] 已拒绝重拉并让音箱停止（防空转重试）')
    })
    .catch(() => {})
})

/** 小爱相关接口的鉴权：管理员口令，或已通过认证的播放器会话 */
const isXiaoAiRequestAuthorized = (req: IncomingMessage): boolean => {
  const auth = req.headers['x-frontend-auth']
  if (auth && auth === global.lx.config['admin.password']) return true
  return checkPlayerAuth(req)
}

/** 定期清理过期 Session（每小时） */
setInterval(() => {
  const now = Date.now()
  for (const [id, session] of playerSessions) {
    if (now - session.createdAt > SESSION_TTL) playerSessions.delete(id)
  }
}, 60 * 60 * 1000)
// ===== End Player Session Store =====

// ===== User Session Token Store =====
interface UserToken {
  token: string
  name: string
  createdAt: number
  expiresAt: number | null
  lastUsed?: number
  disabled?: boolean
}

interface UserTokenConfig {
  enabled: boolean
  tokens: UserToken[]
}

/** 用户 Token 存储：token → { username, createdAt } */
const userSessions = new Map<string, { username: string; createdAt: number }>()
const USER_SESSION_TTL = 7 * 24 * 60 * 60 * 1000 // 7天

/**
 * 会话落盘（防抖 800ms）。
 * 以前这里是纯内存 Map，进程/容器一重启就全部失效，而前端手上的旧 token 不会自动换新，
 * 结果所有鉴权接口 401：缓存查不到、缓存文件加载失败、取链失败 → 前端一路「智能换源」自动跳歌。
 * 现在落盘到 data/sessions.json，重启后原 token 继续有效。
 */
let sessionSaveTimer: ReturnType<typeof setTimeout> | null = null
const scheduleSessionSave = () => {
  if (sessionSaveTimer) return
  sessionSaveTimer = setTimeout(() => {
    sessionSaveTimer = null
    persistSessions(userSessions)
  }, 800)
  sessionSaveTimer.unref?.()
}
const addUserSession = (token: string, username: string) => {
  userSessions.set(token, { username, createdAt: Date.now() })
  scheduleSessionSave()
}
const removeUserSession = (token: string) => {
  if (userSessions.delete(token)) scheduleSessionSave()
}

/** 持久化 Token 快速查找缓存：token → username */
const persistentTokens = new Map<string, string>()

/** 持久化 Token 元数据缓存：token → token 对象（含 disabled/expiresAt/lastUsed）*/
const persistentTokenMeta = new Map<string, { name: string; token: string; disabled?: boolean; expiresAt?: number; lastUsed?: number }>()

/** lastUsed 防抖写盘队列：username → debounce timer */
const persistentTokenSaveQueue = new Map<string, ReturnType<typeof setTimeout>>()

/** 触发防抖写盘，10s 内的高频更新只写一次 */
const scheduleSaveTokenConfig = (username: string) => {
  if (persistentTokenSaveQueue.has(username)) clearTimeout(persistentTokenSaveQueue.get(username)!)
  const timer = setTimeout(() => {
    persistentTokenSaveQueue.delete(username)
    // 从内存重建完整 config 并写盘
    const tokens: any[] = []
    for (const [, meta] of persistentTokenMeta) {
      if (persistentTokens.get(meta.token) === username) {
        tokens.push({ ...meta })
      }
    }
    // 同时保留已过期/禁用的 token（从文件读取合并）
    const existing = getUserTokenConfig(username)
    const existingNonActive = existing.tokens.filter(t => !persistentTokenMeta.has(t.token))
    const merged = [...existingNonActive, ...tokens]
    const config = { ...existing, tokens: merged }
    const userDirname = getUserDirname(username)
    const userPath = path.join(global.lx.userPath, userDirname)
    const tokenPath = path.join(userPath, File.userTokensJSON)
    if (!fs.existsSync(userPath)) fs.mkdirSync(userPath, { recursive: true })
    fs.writeFile(tokenPath, JSON.stringify(config, null, 2), 'utf8', (err) => {
      if (err) console.error('[凭证管理] 写盘失败:', err)
    })
  }, 10_000)
  persistentTokenSaveQueue.set(username, timer)
}

const getUserTokenConfig = (username: string): UserTokenConfig => {
  const userDirname = getUserDirname(username)
  const userPath = path.join(global.lx.userPath, userDirname)
  const tokenPath = path.join(userPath, File.userTokensJSON)

  if (fs.existsSync(tokenPath)) {
    try {
      return JSON.parse(fs.readFileSync(tokenPath, 'utf8'))
    } catch (e) {
      return { enabled: false, tokens: [] }
    }
  }
  return { enabled: false, tokens: [] }
}

const saveUserTokenConfig = (username: string, config: UserTokenConfig) => {
  const userDirname = getUserDirname(username)
  const userPath = path.join(global.lx.userPath, userDirname)
  const tokenPath = path.join(userPath, File.userTokensJSON)
  if (!fs.existsSync(userPath)) fs.mkdirSync(userPath, { recursive: true })
  fs.writeFileSync(tokenPath, JSON.stringify(config, null, 2), 'utf8')

  // 更新内存缓存（清理该用户旧条目）
  for (const [tk, name] of persistentTokens.entries()) {
    if (name === username) {
      persistentTokens.delete(tk)
      persistentTokenMeta.delete(tk)
    }
  }
  // 写入新的有效 token
  if (config.enabled) {
    for (const t of config.tokens) {
      if (!t.expiresAt || t.expiresAt > Date.now()) {
        persistentTokens.set(t.token, username)
        persistentTokenMeta.set(t.token, {
          name: t.name,
          token: t.token,
          disabled: t.disabled ?? false,
          expiresAt: t.expiresAt ?? undefined,
          lastUsed: t.lastUsed,
        })
      }
    }
  }
}

// 初始化加载所有用户的持久化 Token
setTimeout(() => {
  if (global.lx.config && global.lx.config.users) {
    global.lx.config.users.forEach((u: any) => saveUserTokenConfig(u.name, getUserTokenConfig(u.name)))
  }
}, 5000)

/**
 * 验证请求中的用户 Token（x-user-token header）。
 * 1. 优先验证内存 Session Token（网页登陆产生）
 * 2. 其次验证持久化 API Token（管理面板产生，需开启账户 Token 功能）
 * 返回已验证的用户名，或 null 表示未认证。
 */
export const verifyUserAuth = (req: IncomingMessage): string | null => {
  const token = req.headers['x-user-token'] as string
  if (token) {
    // 1. Session Token 验证
    const session = userSessions.get(token)
    if (session && Date.now() - session.createdAt <= USER_SESSION_TTL) {
      return session.username
    }

    // 2. 持久化 API Token 验证（全程走内存，不读磁盘）
    const persistentUsername = persistentTokens.get(token)
    if (persistentUsername) {
      const meta = persistentTokenMeta.get(token)
      if (meta) {
        // 检查是否被禁用
        if (meta.disabled) {
          tokenLog.warn(`User ${persistentUsername} attempted to use DISABLED token: ${meta.name}`)
          return null
        }
        // 检查有效期
        if (!meta.expiresAt || meta.expiresAt > Date.now()) {
          // 仅更新内存中的 lastUsed，通过防抖延迟批量写盘
          meta.lastUsed = Date.now()
          scheduleSaveTokenConfig(persistentUsername)

          // 记录 Token 日志
          const ip = getIP(req)
          const masked = `${meta.token.slice(0, 6)}...${meta.token.slice(-4)}`
          tokenLog.info(`API Token [${meta.name}] (${masked}) used by ${persistentUsername} from ${ip} to access ${req.url}`)

          return persistentUsername
        } else {
          // 已过期，从内存缓存移除
          persistentTokens.delete(token)
          persistentTokenMeta.delete(token)
        }
      }
    }

    return null // Token 存在但无效/过期
  }

  // 后端所有用户名密码明文校验逻辑
  /*
  const username = req.headers['x-user-name'] as string
  const password = req.headers['x-user-password'] as string
  if (username && password) {
    const user = global.lx.config.users.find((u: any) => u.name === username && u.password === password)
    if (user) return username
  }
  */

  return null
}

// 把校验能力交给需要它的模块（customSourceHandlers 等），
// 避免它们反向 import 本文件形成循环依赖
setUserAuthVerifier(verifyUserAuth)

const getCacheRequestUsername = (req: IncomingMessage): string | null => {
  const requested = (req.headers['x-user-name'] as string) || ''
  if (!requested || requested === 'default' || requested === 'open' || requested === '_open') return '_open'
  return verifyUserAuth(req)
}

/** 最近一次全量体检结果（dry-run），供 /api/music/cache/audit 复用，避免每次刷新都重新解码 */
let lastCacheAudit: { at: number; report: any } | null = null
/** 同一时间只跑一个体检：全量体检要逐条解码文件，并发会把 IO 打满 */
let cacheAuditRunning = false

/**
 * 启动后预热有声书推荐缓存。
 *
 * 冷启动时第一次点「有声书」要现打一轮上游（bili 那条 1.8s 串行搜索 + 多P 探测，
 * 实测 1.2~5.7s，首次甚至有 14s 的离群值），用户体感就是「打开有声书要转半天」。
 * 推荐结果本身有 30 分钟内存缓存，所以在服务起来后趁没人点就先填上，
 * 之后任何一次进页都是命中缓存（实测 3ms）。
 * 只预热、不阻塞启动；失败只是让第一次点击回到原来的耗时，不影响功能。
 */
// [有声书续热] 配置化与可观测：沿用本文件的 process.env + Number + 下限钳制惯例，
// D4/C15：下次合法重建容器设 AUDIOBOOK_WARM_INTERVAL_MS=60000，观察 >=3 轮
// /health.audiobookWarm.count/lastStatus，并配合 /api/music/audiobook/stats 固化低频串行回归基线。
const AUDIOBOOK_WARM_INTERVAL_MS = (() => {
  const raw = Number(process.env.AUDIOBOOK_WARM_INTERVAL_MS)
  if (raw === 0) return 0 // 显式 0 = 关闭周期续热，仅启动预热
  return Number.isFinite(raw) && raw >= 60000 ? Math.round(raw) : 25 * 60 * 1000
})()
const AUDIOBOOK_WARM_DELAY_MS = (() => {
  const raw = Number(process.env.AUDIOBOOK_WARM_DELAY_MS)
  return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : 5000
})()
const audiobookWarmState = {
  intervalMs: AUDIOBOOK_WARM_INTERVAL_MS,
  delayMs: AUDIOBOOK_WARM_DELAY_MS,
  enabled: AUDIOBOOK_WARM_INTERVAL_MS > 0,
  running: false,
  count: 0,
  lastAt: 0,
  lastDurationMs: 0,
  lastStatus: 'idle',
  lastError: '',
}
const scheduleAudiobookWarmOnStartup = () => {
  const warmOnce = async (label: string) => {
    // single-flight：上一轮还没跑完就跳过，避免 14 源 + 网关串行叠加成上游风暴
    if (audiobookWarmState.running) return
    audiobookWarmState.running = true
    const t0 = Date.now()
    try {
      await getRecommendAll()
      await getTingSeries().catch(() => {})
      try { await getAudiobookCatalog() } catch (_) {}
      audiobookWarmState.count += 1
      audiobookWarmState.lastAt = Date.now()
      audiobookWarmState.lastDurationMs = Date.now() - t0
      audiobookWarmState.lastStatus = 'ok'
      audiobookWarmState.lastError = ''
      startupLog.info(`[有声书] ${label}完成（第${audiobookWarmState.count}次）：推荐/合集/分类树缓存已填充（${audiobookWarmState.lastDurationMs}ms）`)
    } catch (error: any) {
      audiobookWarmState.count += 1
      audiobookWarmState.lastAt = Date.now()
      audiobookWarmState.lastDurationMs = Date.now() - t0
      audiobookWarmState.lastStatus = 'fail'
      audiobookWarmState.lastError = String(error?.message || error)
      startupLog.warn(`[有声书] ${label}失败（不影响服务）：${audiobookWarmState.lastError}`)
    } finally {
      audiobookWarmState.running = false
    }
  }
  const timer = setTimeout(() => {
    void warmOnce('启动预热')
    // 30min TTL 到期后无人续热会让首个进页用户独扛 14 个源冷请求；间隔可由环境变量调优
    if (AUDIOBOOK_WARM_INTERVAL_MS > 0) {
      const keepalive = setInterval(() => void warmOnce('周期续热'), AUDIOBOOK_WARM_INTERVAL_MS)
      keepalive.unref?.()
    }
  }, AUDIOBOOK_WARM_DELAY_MS)
  timer.unref?.()
}

/**
 * 启动后台体检（dry-run，只出清单不删文件）。
 *
 * 1.5.27 之前写入的缓存没有来源核验标记，里面可能混着「音源对失效 ID 兜底返回的别曲」——
 * 现场样本是一条 3:53 / 320kbps 的完整歌，时长和码率都正常，本地两条判据同时失效。
 * 只有回查音源自己登记的曲目信息才能识别，所以这里在启动后跑一次并写日志。
 * 删除动作不在启动流程里做：误删用户缓存不可逆，必须由人通过 POST confirm 触发。
 */
const scheduleCacheAuditOnStartup = () => {
  if ((global.lx?.config as any)?.['cache.originAuditOnStart'] === false) return
  const timer = setTimeout(() => {
    void (async () => {
      if (cacheAuditRunning) return
      cacheAuditRunning = true
      try {
        const report = await fileCache.auditCache({ username: '_open', apply: false, intervalMs: 200 })
        lastCacheAudit = { at: Date.now(), report }
        syncLog.info(
          `[文件缓存] 启动体检完成：共 ${report.total} 条，干净 ${report.clean}，可疑 ${report.dirty}，无法判定 ${report.unverified}，本地来源跳过 ${report.skipped}`,
        )
        for (const item of report.items.filter(entry => entry.verdict === 'dirty').slice(0, 20)) {
          syncLog.warn(`[文件缓存] 启动体检发现可疑缓存 (${item.filename})：${item.reason}`)
        }
      } catch (error: any) {
        syncLog.warn(`[文件缓存] 启动体检失败（不影响服务）：${error?.message || error}`)
      } finally {
        cacheAuditRunning = false
      }
    })()
  }, 1260000)
  // 21 分钟才跑体检（原 120s）：避开 boot+120s 触发的首轮全量巡检。
  // 实测巡检要跑 80~93s、体检持续 5~9 分钟，两者一起叠在主线程上，CPU 尖峰被护栏当成音源热点。
  // 不要因为这个定时器拖住进程退出
  timer.unref?.()
}

/** 定期清理过期用户 Token（每小时） */
setInterval(() => {
  const now = Date.now()
  // 清理内存 Session
  let expiredSessionCount = 0
  for (const [token, session] of userSessions) {
    if (now - session.createdAt > USER_SESSION_TTL) {
      userSessions.delete(token)
      expiredSessionCount++
    }
  }
  if (expiredSessionCount > 0) scheduleSessionSave()
  // 清理加载到内存的过期 API Token（直接走内存 meta，不读磁盘）
  for (const [token, meta] of persistentTokenMeta) {
    if (meta.expiresAt && meta.expiresAt <= now) {
      persistentTokens.delete(token)
      persistentTokenMeta.delete(token)
    }
  }
}, 60 * 60 * 1000)
// ===== End User Session Token Store =====


const getMime = (filename: string) => {
  const ext = path.extname(filename).toLowerCase()
  const mimeTypes: Record<string, string> = {
    '.txt': 'text/plain',
    '.js': 'application/javascript',
    '.json': 'application/json',
    '.html': 'text/html',
    '.css': 'text/css',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4',
  }
  return mimeTypes[ext] || 'application/octet-stream'
}

/**
 * 规范化歌曲信息，确保收藏列表中的 meta 属性在根节点也可用
 * 解决 SDK 无法识别收藏歌曲音质的问题
 */
const normalizeSongInfo = (songInfo: any) => {
  if (!songInfo) return songInfo
  const meta = songInfo.meta || {}

  // 1. 处理音质信息 (types / _types)
  if (!songInfo.types && meta) {
    songInfo.types = meta.qualitys || meta.types
  }
  if (!songInfo._types && meta) {
    songInfo._types = meta._qualitys || meta._types
  }

  // 2. 处理基础字段备用根节点映射
  if (!songInfo.albumName && meta.albumName) songInfo.albumName = meta.albumName
  if (!songInfo.albumId && meta.albumId) songInfo.albumId = meta.albumId
  if (!songInfo.img && meta.picUrl) songInfo.img = meta.picUrl
  if (!songInfo.name && meta.name) songInfo.name = meta.name
  if (!songInfo.singer && meta.singer) songInfo.singer = meta.singer
  if (!songInfo.source && meta.source) songInfo.source = meta.source
  if (!songInfo.interval && meta.interval) songInfo.interval = meta.interval

  // 2.5 还原被吞掉反斜杠的 unicode 转义（音源 bug，实测 kw 会给出「一万次悲伤 (u5b8cu6574u7248)」）。
  //     不修会连带 ID3 标签写入失败、歌词搜不到、守门比对一直告警。
  if (decodeSongText(songInfo)) {
    syncLog.warn(`[曲名修复] 还原 unicode 转义残留 → ${songInfo.name}${songInfo.singer ? ` - ${songInfo.singer}` : ''}`)
  }

  // 3. 处理通用 ID 转换 (id -> songmid)
  if (!songInfo.songmid) {
    if (meta.songmid) {
      songInfo.songmid = meta.songmid
    } else if (meta.songId) {
      songInfo.songmid = meta.songId
    } else if (songInfo.id) {
      const sourcePrefix = `${songInfo.source}_`
      if (typeof songInfo.id === 'string' && songInfo.id.startsWith(sourcePrefix)) {
        songInfo.songmid = songInfo.id.slice(sourcePrefix.length)
      } else {
        songInfo.songmid = songInfo.id
      }
    }
  }

  // 4. 针对各平台 SDK 所需的特定字段进行补全
  switch (songInfo.source) {
    case 'wy': // 网易
      if (!songInfo.id && meta.songId) songInfo.id = Number(meta.songId)
      if (!songInfo.songmid && songInfo.id) songInfo.songmid = String(songInfo.id)
      break

    case 'kg': // 酷狗
      if (!songInfo.hash && meta.hash) songInfo.hash = meta.hash
      // 混音 id（= MixSongID = album_audio_id）：播放历史上报的 mxid，沿用 meta 里存的那份
      if (!songInfo.albumAudioId && meta.albumAudioId) songInfo.albumAudioId = meta.albumAudioId
      // 兼容某些 SDK 可能需要的 songmid 格式 (数字_哈希 或 仅哈Hash)
      break

    case 'kglite': // 酷狗概念版
      if (!songInfo.hash && meta.hash) songInfo.hash = meta.hash
      if (!songInfo.albumAudioId && meta.albumAudioId) songInfo.albumAudioId = meta.albumAudioId
      break

    case 'tx': // 腾讯
      if (!songInfo.strMediaMid && meta.strMediaMid) songInfo.strMediaMid = meta.strMediaMid
      if (!songInfo.albumMid && meta.albumMid) songInfo.albumMid = meta.albumMid
      // 只有当 meta 中的 songId 是纯数字时才回填至 root.songId（保持数字类型），否则保持 undefined 触发 SDK 自动获取
      const metaSongId = String(meta.songId || '')
      if (/^\d+$/.test(metaSongId)) {
        songInfo.songId = Number(metaSongId)
      }
      break

    case 'mg': // 咪咕
      if (!songInfo.copyrightId && meta.copyrightId) songInfo.copyrightId = meta.copyrightId
      if (!songInfo.lrcUrl && meta.lrcUrl) songInfo.lrcUrl = meta.lrcUrl
      if (!songInfo.songId) songInfo.songId = songInfo.songmid
      break

    case 'kw': // 酷我
      // 已在步骤 3 中通用处理
      break
  }

  return songInfo
}

let status: LX.Sync.Status = {
  status: false,
  message: '',
  address: [],
  // code: '',
  devices: [],
}

let host = 'http://localhost'
const sseClients = new Set<http.ServerResponse>()
// 音乐解析进度 SSE 专属通道: requestId -> response
const musicProgressClients = new Map<string, http.ServerResponse>()

// P0/P1 告警广播：复用管理后台 SSE 通道（bug_alert），播放器不接，听歌不被打扰。
// 服务端已按 key 做 10min 去重 + P0/P1 24h 节流，这里只管投递。
setBugAlerter((evt) => {
  const msg = `data: ${JSON.stringify({ type: 'bug_alert', level: evt.level, signal: evt.signal, message: evt.message, count: evt.count })}\n\n`
  for (const client of sseClients) { try { client.write(msg) } catch { /* 断开的客户端忽略 */ } }
})

// const codeTools: {
//   timeout: NodeJS.Timer | null
//   start: () => void
//   stop: () => void
// } = {
//   timeout: null,
//   start() {
//     this.stop()
//     this.timeout = setInterval(() => {
//       void generateCode()
//     }, 60 * 3 * 1000)
//   },
//   stop() {
//     if (!this.timeout) return
//     clearInterval(this.timeout)
//     this.timeout = null
//   },
// }

const checkDuplicateClient = (newSocket: LX.Socket) => {
  for (const client of [...wss!.clients]) {
    if (client === newSocket || client.keyInfo.clientId != newSocket.keyInfo.clientId) continue
    syncLog.info('duplicate client', client.userInfo.name, client.keyInfo.deviceName)
    client.isReady = false
    for (const name of Object.keys(client.moduleReadys) as Array<keyof LX.Socket['moduleReadys']>) {
      client.moduleReadys[name] = false
    }
    client.close(SYNC_CLOSE_CODE.normal)
  }
}

const handleConnection = async (socket: LX.Socket, request: IncomingMessage) => {
  const queryData = new URL(request.url as string, host).searchParams
  const clientId = queryData.get('i')

  //   // if (typeof socket.handshake.query.i != 'string') return socket.disconnect(true)
  const userName = getUserName(clientId)
  if (!userName) {
    socket.close(SYNC_CLOSE_CODE.failed)
    return
  }
  const userSpace = getUserSpace(userName)
  const keyInfo = userSpace.dataManage.getClientKeyInfo(clientId)
  if (!keyInfo) {
    socket.close(SYNC_CLOSE_CODE.failed)
    return
  }
  const user = global.lx.config.users.find(u => u.name == userName)
  if (!user) {
    socket.close(SYNC_CLOSE_CODE.failed)
    return
  }
  keyInfo.lastConnectDate = Date.now()
  userSpace.dataManage.saveClientKeyInfo(keyInfo)
  //   // socket.lx_keyInfo = keyInfo
  socket.keyInfo = keyInfo
  socket.userInfo = user

  checkDuplicateClient(socket)

  try {
    await sync(socket)
  } catch (err) {
    // console.log(err)
    syncLog.warn(err)
    socket.close(SYNC_CLOSE_CODE.failed)
    return
  }
  status.devices.push(keyInfo)
  // handleConnection(io, socket)
  sendStatus(status)
  socket.onClose(() => {
    status.devices.splice(status.devices.findIndex(k => k.clientId == keyInfo.clientId), 1)
    sendStatus(status)
  })

  // console.log('connection', keyInfo.deviceName)
  accessLog.info('connection', user.name, keyInfo.deviceName)
  // console.log(socket.handshake.query)

  socket.isReady = true
}

const handleUnconnection = (userName: string) => {
  // console.log('unconnection')
  releaseUserSpace(userName)
}

const authConnection = (req: http.IncomingMessage, callback: (err: string | null | undefined, success: boolean) => void) => {
  // console.log(req.headers)
  // // console.log(req.auth)
  // console.log(req._query.authCode)
  authConnect(req).then(() => {
    callback(null, true)
  }).catch(err => {
    // console.log('WebSocket auth failed:', err.message)
    callback(null, false) // <--- 修改为传递 null, false
  })
}

let wss: LX.SocketServer | null

/**
 * 在线指示（presence）专用通道
 * 与 lx 同步 WS 完全隔离：走独立路径 /ws/presence，用一次性 ticket 鉴权，
 * 避免与同步协议的握手/心跳互相干扰。
 */
let presenceWss: WebSocketServer | null = null
/** ticket -> { user, exp }，一次性、60 秒有效 */
const presenceTickets = new Map<string, { user: string, exp: number }>()
/** 连接 -> 用户名 */
const presenceClients = new Map<WebSocket, string>()

const PRESENCE_TICKET_TTL = 60 * 1000

const issuePresenceTicket = (user: string) => {
  const now = Date.now()
  // 顺手清理过期票据，避免 Map 无限增长
  for (const [k, v] of presenceTickets) {
    if (v.exp <= now) presenceTickets.delete(k)
  }
  const ticket = crypto.randomBytes(24).toString('hex')
  presenceTickets.set(ticket, { user, exp: now + PRESENCE_TICKET_TTL })
  return ticket
}

const consumePresenceTicket = (ticket: string) => {
  const rec = presenceTickets.get(ticket)
  if (!rec) return null
  presenceTickets.delete(ticket) // 一次性
  if (rec.exp <= Date.now()) return null
  return rec.user
}

/** 在线用户统计（按用户名去重，附连接数） */
const getPresenceSnapshot = () => {
  const counts = new Map<string, number>()
  for (const user of presenceClients.values()) {
    counts.set(user, (counts.get(user) || 0) + 1)
  }
  return [...counts.entries()].map(([user, connections]) => ({ user, connections }))
}

const broadcastPresence = () => {
  if (!presenceWss) return
  const payload = JSON.stringify({ type: 'presence', data: getPresenceSnapshot() })
  for (const client of presenceWss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      try { client.send(payload) } catch { /* 忽略单连接发送失败 */ }
    }
  }
}

function noop() { }
function onSocketError(err: Error) {
  console.error(err)
}

const saveUsers = () => {
  const usersJsonPath = path.join(global.lx.dataPath, 'users.json')
  try {
    fs.writeFileSync(usersJsonPath, JSON.stringify(global.lx.config.users.map(u => ({
      name: u.name,
      password: u.password,
      maxSnapshotNum: u.maxSnapshotNum,
      'list.addMusicLocationType': u['list.addMusicLocationType'],
      enableCustomMusicDir: u.enableCustomMusicDir,
      customMusicDir: u.customMusicDir,
      allowOperateCustomMusicDir: u.allowOperateCustomMusicDir,
      allowWriteCustomMusicDir: u.allowWriteCustomMusicDir,
      enableAutoDownload: u.enableAutoDownload,
    })), null, 2))
    if (typeof global.lx.saveConfig === 'function') {
      global.lx.saveConfig()
    }
    return true
  } catch (err) {
    console.error('[用户管理] 保存 users.json 失败:', err)
    return false
  }
}

/** [新增] 服务器内部热重载数据 */
const reloadServerData = async () => {
  startupLog.info('Hot-reloading server data (users and config)...')

  // 1. 重新加载配置文件 (必须先加载基础配置)
  const configPath = global.lx.configPath || process.env.CONFIG_PATH || path.join(global.lx.dataPath, 'config.js')
  if (fs.existsSync(configPath)) {
    try {
      delete require.cache[require.resolve(configPath)]
      const rootConfig = require(configPath)

      // 合并除 users 以外的配置项
      for (const key of Object.keys(rootConfig)) {
        if (key !== 'users') {
          (global.lx.config as any)[key] = rootConfig[key]
        }
      }

      // 如果有 WebDAV 同步实例，手动同步其配置
      if (global.lx.webdavSync) {
        global.lx.webdavSync.updateConfig({
          url: global.lx.config['webdav.url'],
          username: global.lx.config['webdav.username'],
          password: global.lx.config['webdav.password'],
          syncPath: global.lx.config['webdav.syncPath'],
          backupPath: global.lx.config['webdav.backupPath'],
          interval: global.lx.config['sync.interval'],
          backupInterval: global.lx.config['sync.backupInterval'],
        })
      }
      // 刷新缓存位置映射，使 _open 等未自定义位置的用户回退到最新的全局 serverCacheLocation
      fileCache.invalidateUserCacheLocations()
      startupLog.info(`Config re-loaded and merged from ${configPath}.`)
    } catch (err: any) {
      startupLog.error('Failed to reload config file:', err.message)
    }
  }

  // 2. 重新加载 users.json (users.json 权重更高，会覆盖 config.js 中的 users)
  const usersJsonPath = path.join(global.lx.dataPath, 'users.json')
  if (fs.existsSync(usersJsonPath)) {
    try {
      const usersRaw = fs.readFileSync(usersJsonPath, 'utf-8')
      const users = JSON.parse(usersRaw)
      if (Array.isArray(users)) {
        global.lx.config.users = users.map(u => ({
          ...u,
          dataPath: path.join(global.lx.userPath, getUserDirname(u.name))
        }))

        // 确保新加载的所有用户目录存在
        for (const user of global.lx.config.users) {
          if (!fs.existsSync(user.dataPath)) {
            fs.mkdirSync(user.dataPath, { recursive: true })
          }
        }
        startupLog.info(`Reloaded ${global.lx.config.users.length} users from users.json`)
      }
    } catch (err: any) {
      startupLog.error('Failed to reload users.json:', err.message)
    }
  }

  // 3. 重新初始化 User APIs (解决脚本源实时生效问题)
  try {
    await initUserApis()
    startupLog.info('User APIs re-initialized.')
  } catch (err: any) {
    startupLog.error('Failed to re-init user APIs:', err.message)
  }

  return true
}

const checkAndCreateDir = (p: string) => {
  try {
    if (!fs.existsSync(p)) {
      fs.mkdirSync(p, { recursive: true })
    }
  } catch (e: any) {
    if (e.code !== 'EEXIST') {
      console.error(`[系统] 创建目录失败 (${p}):`, e.message)
    }
  }
}

const readBody = async (req: IncomingMessage) => await new Promise<string>((resolve, reject) => {
  const chunks: any[] = []
  req.on('data', chunk => { chunks.push(chunk) })
  req.on('end', () => {
    resolve(Buffer.concat(chunks).toString('utf-8'))
  })
  req.on('error', reject)
})

const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  return `${(bytes / Math.pow(1024, index)).toFixed(2)} ${units[index]}`
}

const getHeaderValue = (headers: Record<string, any>, key: string): string | undefined => {
  const value = headers[key] ?? headers[key.toLowerCase()]
  if (Array.isArray(value)) return value[0]
  return value == null ? undefined : String(value)
}

const parseContentLength = (headers: Record<string, any>): number | null => {
  const range = getHeaderValue(headers, 'content-range')
  const total = range?.match(/\/(\d+)$/)?.[1]
  if (total) {
    const parsed = Number(total)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }

  const length = Number(getHeaderValue(headers, 'content-length'))
  if (Number.isFinite(length) && length > 0) return length

  return null
}

const getAudioRemoteSize = async (audioUrl: string): Promise<number | null> => {
  if (!/^https?:\/\//i.test(audioUrl)) return null

  const urlObj = new URL(audioUrl)
  // needle 走 url.parse，URL 里直接带中文文件名会抛 unescaped characters；先编码再发
  const safeUrl = encodeRequestUrl(audioUrl)
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Referer': urlObj.origin,
  }
  const options = {
    follow_max: 5,
    response_timeout: 8000,
    read_timeout: 8000,
    headers,
    // 音质探测抓的是音乐平台的音频地址，归 music 分类
    agent: await getProxyAgent(audioUrl, 'music'),
  }

  try {
    const resp = await needle('head', safeUrl, null, options)
    const size = parseContentLength(resp.headers || {})
    if (size) return size
  } catch (e: any) {
    console.warn(`[音质探测] HEAD 请求探测文件大小失败: ${e.message}`)
  }

  try {
    const resp = await needle('get', safeUrl, null, {
      ...options,
      headers: {
        ...headers,
        Range: 'bytes=0-0',
      },
    })
    return parseContentLength(resp.headers || {})
  } catch (e: any) {
    console.warn(`[音质探测] Range 分段探测文件大小失败: ${e.message}`)
  }

  return null
}

const AUTO_SOURCE_ORDER = ['wy', 'tx', 'kw', 'kg', 'mg']

/**
 * 换源候选排序的兜底平台序（与前端 SOURCE_RANK 保持一致）。
 * 分数/会员加权都相同时按它走，保证结果可复现，不依赖 Array.sort 的稳定性。
 */
const SOURCE_RANK: Record<string, number> = { wy: 1, tx: 2, kw: 3, kg: 4, mg: 5, soda: 6, kglite: 7, bili: 8, au: 9 }
/** 会员平台加权：压得过「时长差 3 秒」，压不过「完全同名 vs 仅包含」的 10 分差 */
const MEMBER_BONUS = 4
/** 版本词：normalizeSongMatchText 会删括号，Live/伴奏会被当成「完全同名」，这里单独降级 */
const VERSION_WORD_RE = /(伴奏|纯音乐|karaoke|instrumental|off\s?vocal|dj\s?版|remix|翻唱|cover|片段|试听|现场|演唱会|live|music\s?video|\bmv\b)/i

const hasVersionMismatch = (candidateName: unknown, targetName: unknown): boolean => {
  const candidate = String(candidateName || '')
  if (!VERSION_WORD_RE.test(candidate)) return false
  return !VERSION_WORD_RE.test(String(targetName || ''))
}
const SOURCE_MATCH_CACHE_TTL = 60_000
const sourceMatchCache = new Map<string, { expiresAt: number, promise: Promise<any[]> }>()

// 歌曲匹配打分与规范化：已抽到 utils/songMatch.ts（2026-11-06，含救援模式，可单测）
// 现场案例见该文件头注：坏元数据（<30s）会把所有完整版挡在换源候选之外
import {
  normalizeSongMatchText,
  normalizeSongNameText,
  splitSingerNames,
  isSingerMatch,
  getSongDurationSeconds,
  getSongMatchScore,
} from '../utils/songMatch'

const findServerSourceMatches = async (songInfo: any, username: string) => {
  if (!songInfo?.name || !songInfo?.singer) return []

  const cacheKey = [
    username,
    songInfo.source,
    normalizeSongMatchText(songInfo.name),
    normalizeSongMatchText(songInfo.singer),
    getSongDurationSeconds(songInfo.interval),
  ].join(':')
  const now = Date.now()
  const cached = sourceMatchCache.get(cacheKey)
  if (cached && cached.expiresAt > now) return cached.promise

  for (const [key, value] of sourceMatchCache) {
    if (value.expiresAt <= now) sourceMatchCache.delete(key)
  }

  const caps = (() => {
    try { return musicAccount.getSourceCapabilities(username) as any } catch { return {} as any }
  })()
  const query = `${songInfo.name} ${songInfo.singer}`

  // 候选搜索任务：常规五平台 → 汽水/概念版（账号或匿名通道）→ B站（在下面按「全无匹配」再兜底）。
  // 与前端 findOtherSourceMatches 的三级池一致，判定统一走 isPlatformUsableForSwitch。
  const switchSearchers: Array<{ source: string; run: () => Promise<any[]> }> = []
  for (const source of AUTO_SOURCE_ORDER) {
    if (source === songInfo.source) continue
    if (!isPlatformUsableForSwitch(source, username, caps)) continue
    const api = (musicSdk as any)[source]?.musicSearch
    if (!api?.search) continue
    switchSearchers.push({
      source,
      run: async () => {
        const data: any = await api.search(query, 1, 20)
        return (Array.isArray(data?.list) ? data.list : []).map((item: any) => ({ ...item, source }))
      },
    })
  }
  // 汽水：账号可用，或**有脚本声明了 qs/汽水**（脚本能取链，即使账号总开关关着）；
  // 两条都不成立时，才留到 B站 之后的匿名最后一档。
  if (songInfo.source !== 'soda' && (caps?.soda?.account === true || hasScriptChannel('soda', username))) {
    switchSearchers.push({
      source: 'soda',
      run: async () => {
        const data = await extraSources.searchSongs('soda', query, 1, 20)
        return (data.list || []).map((item: any) => ({ ...item, source: 'soda' }))
      },
    })
  }
  if (songInfo.source !== 'kglite' && isPlatformUsableForSwitch('kglite', username, caps)) {
    switchSearchers.push({
      source: 'kglite',
      run: async () => {
        const cookie = musicAccount.getCookie('kglite') || ''
        const data: any = await musicAccount.kglite.searchSongs(query, 1, 20, cookie)
        return (Array.isArray(data?.list) ? data.list : []).map((item: any) => ({ ...item, source: 'kglite' }))
      },
    })
  }

  // B站兜底搜索**与五平台并行**发起。
  //
  // 原来是「五平台全空之后」才串行去搜 B站：五平台各一次搜索要 2~6 秒，搜完 B站 再花一次，
  // 而 resolvePlayableAudio 的换源时段只有 10 秒 —— 结果经常是 BV 号到手、时间片已经用完，
  // 表现为「B站兜底日志有、投送永远失败」。并行之后 B站 结果随五平台一起到，不额外占时间。
  // 采用顺序不变：仍然排在五平台之后，只有它们全没匹配才用。
  const biliFallbackPromise: Promise<any | null> = (async () => {
    if (songInfo.source === 'bili') return null
    const biliKeyword = `${songInfo.name || ''} ${songInfo.singer || ''}`.trim()
    if (!biliKeyword) return null
    try {
      const biliData = await extraSources.searchSongs('bili', biliKeyword, 1, 10)
      const bestBili = (Array.isArray(biliData?.list) ? biliData.list : [])
        .map((item: any) => ({ candidate: { ...item, source: 'bili' }, score: getSongMatchScore(item, songInfo) }))
        // 阈值比常规平台更严：B站同名视频里混着剪辑/解说，宁可不换也别放错
        .filter((it: any) => it.score >= 15)
        .sort((a: any, b: any) => b.score - a.score)[0]
      if (bestBili) {
        console.log(`[自动换源] B站兜底候选（并行搜索）：${songInfo.name} → ${bestBili.candidate.id}`)
        return bestBili.candidate
      }
      return null
    } catch (err: any) {
      console.warn(`[自动换源] B站兜底搜索失败: ${err?.message || err}`)
      return null
    }
  })()

  const promise = Promise.all(switchSearchers.map(async task => {
    try {
      return await task.run()
    } catch (err: any) {
      console.warn(`[自动换源] 搜索 ${task.source} 失败: ${err?.message || err}`)
      return []
    }
  })).then(async resultGroups => {
    // 每个平台这一轮实际搜到多少条（原始结果，未经打分/阈值过滤）。
    // 之前只打「候选 N 条 + 前三个来源」，容易被读成「只有三个平台参与了搜索」。
    try {
      const perSource = switchSearchers
        .map((task, i) => `${task.source}:${(resultGroups[i] || []).length}`)
        .join(' ')
      console.log(`[自动换源] 各平台搜索命中：${perSource}`)
    } catch { /* 日志失败不影响换源 */ }
    // 会员平台加权：只对「有账号权限」的用户有效（getSourceCapabilities 内部已按白名单过滤），
    // 游客拿到全是 false，排序自然退化成固定平台序。
    let memberSources = new Set<string>()
    try {
      memberSources = new Set(Object.keys(caps).filter(k => (caps as any)[k]?.member === true))
    } catch {
      memberSources = new Set()
    }

    const scored = resultGroups.flat()
      .map(candidate => ({ candidate, score: getSongMatchScore(candidate, songInfo) }))
      // 与前端 rankSourceCandidates 同一门槛：常规平台 12、B站 15。
      // 以前是 >=0，于是「歌名仅包含 + 时长未知」的 10 分弱匹配也会去取链，容易换到同名不同版本。
      .filter(item => item.score >= (item.candidate?.source === 'bili' ? 15 : 12))
    scored.sort((a, b) => {
      const penaltyA = hasVersionMismatch(a.candidate?.name, songInfo?.name) ? 1 : 0
      const penaltyB = hasVersionMismatch(b.candidate?.name, songInfo?.name) ? 1 : 0
      if (penaltyA !== penaltyB) return penaltyA - penaltyB
      const bonusA = memberSources.has(a.candidate?.source) ? MEMBER_BONUS : 0
      const bonusB = memberSources.has(b.candidate?.source) ? MEMBER_BONUS : 0
      if (b.score + bonusB !== a.score + bonusA) return (b.score + bonusB) - (a.score + bonusA)
      return (SOURCE_RANK[a.candidate?.source] || 99) - (SOURCE_RANK[b.candidate?.source] || 99)
    })
    // 同一平台最多留 2 条：只留 1 条时，独占可用平台可能因为一条坏链就整盘失败
    const out: any[] = []
    const perSource = new Map<string, number>()
    for (const item of scored) {
      const source = String(item.candidate?.source || '')
      const used = perSource.get(source) || 0
      if (used >= 2) continue
      perSource.set(source, used + 1)
      out.push(item.candidate)
    }

    // 五个常规平台都没匹配到，才把 B站 当最后一档兜底（搜索结果已并行拿到，见 biliFallbackPromise）。
    // 以前服务端换源池里只有 wy/tx/kw/kg/mg（AUTO_SOURCE_ORDER），B站 只在**前端**的手动换源里
    // 作为兜底出现；于是「B站有、别的平台没有」的曲子（演唱会/翻唱/Live）在服务端自动换源、
    // 下载、小爱投送这些链路上永远切不过去，看起来就像「B站没进全平台切源」。
    if (out.length === 0) {
      const bestBili = await biliFallbackPromise
      if (bestBili) {
        out.push(bestBili)
        console.log(`[自动换源] 五平台无匹配，B站兜底：${songInfo.name} → ${bestBili.id}`)
      }
    }

    // 最后一档：汽水匿名通道（账号不可用、且前面全都没匹配时才用）。
    // 版权曲匿名只给 60 秒试听，所以宁可先试 B站 的正确视频音轨，再落到这里。
    if (out.length === 0 && songInfo.source !== 'soda'
      && caps?.soda?.anonymous === true && caps?.soda?.account !== true) {
      try {
        const sodaKeyword = `${songInfo.name || ''} ${songInfo.singer || ''}`.trim()
        if (sodaKeyword) {
          // 这一档是「匿名兜底」：显式传空 cookie，别把账号登录态带进来
          const sodaData = await extraSources.searchSongs('soda', sodaKeyword, 1, 10, '')
          const bestSoda = (Array.isArray(sodaData?.list) ? sodaData.list : [])
            .map((item: any) => ({ candidate: { ...item, source: 'soda' }, score: getSongMatchScore(item, songInfo) }))
            .filter((it: any) => it.score >= 12)
            .sort((a: any, b: any) => b.score - a.score)[0]
          if (bestSoda) {
            out.push(bestSoda.candidate)
            console.log(`[自动换源] 仅剩匿名汽水，最后兜底：${songInfo.name} → ${bestSoda.candidate.id}（可能仅 60 秒试听）`)
          }
        }
      } catch (err: any) {
        console.warn(`[自动换源] 汽水匿名兜底搜索失败: ${err?.message || err}`)
      }
    }

    return out
  })

  sourceMatchCache.set(cacheKey, { expiresAt: now + SOURCE_MATCH_CACHE_TTL, promise })
  return promise
}

// ===== 平台 ID 补全（缺 ID 的请求先按「歌名 + 歌手」补出真实 ID） =====
/**
 * 自定义源和平台账号都是「按 ID 取链」：没有 songmid/hash/rid，它们会各自报
 * 「缺少 songId」「歌曲缺少网易 songmid」「歌曲ID无效，请检查歌单导入来源」……
 * 日志上一片红，看起来像所有音源集体失效，实际是请求本身没带 ID ——
 * 歌单导入、本地文件、第三方同步、旧收藏都可能是这种只有名字的 song。
 *
 * 这里在取链入口补一次：同平台搜「歌名 + 歌手」，严格吻合（歌名包含 + 歌手匹配 + 时长接近）
 * 才认，补上该平台的 ID 字段再往下走；公开源和账号通道因此都能正常取链。
 * 认不出来就什么都不改，保持原有「换源」行为。
 */

const songIdBackfillCache = new Map<string, { expiresAt: number; song: any | null }>()
const SONG_ID_BACKFILL_TTL = 30 * 60 * 1000
const SONG_ID_BACKFILL_FAIL_TTL = 5 * 60 * 1000
/** 补 ID 只是一次搜索，给 6 秒足够；超时就当没补到，别把点播拖成 30 秒 */
const SONG_ID_BACKFILL_BUDGET_MS = 6000

const searchByPlatform = async (source: string, query: string): Promise<any[]> => {
  const page = 1
  const limit = 15
  if (source === 'kglite') {
    const cookie = musicAccount.getCookie('kglite') || ''
    const data: any = await musicAccount.kglite.searchSongs(query, page, limit, cookie)
    return Array.isArray(data?.list) ? data.list : []
  }
  const sdk = (musicSdk as any)[source]
  if (!sdk?.musicSearch?.search) return []
  const data: any = await sdk.musicSearch.search(query, page, limit)
  return Array.isArray(data?.list) ? data.list : []
}

/**
 * 缺 ID 时按名字补一次。命中返回补好的 song（可直接用于取链），认不出来返回 null。
 * 结果带缓存：同一首歌（尤其失败短缓存反复重试时）不再重复打搜索接口。
 */
const backfillPlatformSongId = async (songInfo: any, username: string): Promise<any | null> => {
  const source = String(songInfo?.source || '')
  if (!source) return null
  if (hasPlatformSongId(songInfo)) return songInfo
  const name = String(songInfo?.name || '').trim()
  if (!name) return null

  const cacheKey = [source, normalizeSongMatchText(name), normalizeSongMatchText(songInfo?.singer)].join('|')
  const now = Date.now()
  const cached = songIdBackfillCache.get(cacheKey)
  if (cached && cached.expiresAt > now) return cached.song ? { ...cached.song } : null
  for (const [key, value] of songIdBackfillCache) {
    if (value.expiresAt <= now) songIdBackfillCache.delete(key)
  }

  const remember = (song: any | null, ttl: number) => {
    songIdBackfillCache.set(cacheKey, { expiresAt: now + ttl, song })
    return song
  }

  try {
    const query = songInfo?.singer ? `${name} ${songInfo.singer}` : name
    const list = await searchByPlatform(source, query)
    let best: any = null
    let bestScore = -1
    for (const item of list) {
      const normalized = normalizeSongInfo({ ...item, source })
      if (!hasPlatformSongId(normalized)) continue
      // 严格匹配：歌名要能对上、歌手要吻合，时长差 >8 秒直接判不是同一首
      const score = getSongMatchScore(item, songInfo)
      if (score > bestScore) {
        bestScore = score
        best = normalized
      }
    }
    if (!best || bestScore < 10) {
      console.warn(`[歌曲ID补全] ${source} 未匹配到「${query}」的可用 ID，继续按无 ID 处理`)
      return remember(null, SONG_ID_BACKFILL_FAIL_TTL)
    }
    return remember(best, SONG_ID_BACKFILL_TTL)
  } catch (e: any) {
    console.warn(`[歌曲ID补全] ${source} 搜索失败: ${e?.message || e}`)
    return remember(null, SONG_ID_BACKFILL_FAIL_TTL)
  }
}

interface ServerSongResolveResult {
  url: string
  quality: string
  songInfo: any
  requestedSource?: string
  downloadSource?: string
  sourceName?: string
  /** 自动换源说明：让前端能明确告诉用户「为什么换了、换到哪」 */
  switched?: { from?: string; to?: string; reason?: string }
}

/**
 * 只做「换到其它平台」这一步，供 resolveServerSong 与 /api/music/url 的额外音源失败分支共用。
 * 额外音源（汽水/B站）取链失败时以前是直接抛错，歌就彻底没声了；
 * 实际上很多曲子只是这个平台不下发流，别的平台有 —— 先让它响，成功再摘掉待补记录。
 */
/**
 * 某平台此刻能不能参与**换源**（与前端 findOtherSourceMatches 的三级候选池口径完全对齐）：
 *  - 常规五平台：有自定义源支持，或配了账号且该用户在「使用权限」名单内；
 *  - 汽水：配了账号，或匿名通道可用（匿名版权曲只给 60 秒，所以排在常规平台之后）；
 *  - 酷狗概念版：纯账号源（没有匿名通道），没账号就不参与；
 *  - B站：匿名可用，但只做最后兜底（视频音轨常带对白）。
 *
 * 以前服务端只认 isSourceSupported()（=有没有自定义源），于是「配了账号但没装源」的平台
 * 在服务端换源、下载、小爱投送里永远不参与，而前端却能换过去 —— 就是用户说的前后端不一致。
 */
const isPlatformUsableForSwitch = (source: string, username: string, caps?: any): boolean => {
  if (!source) return false
  if (source === 'bili') return true
  let all = caps
  if (!all) {
    try { all = musicAccount.getSourceCapabilities(username) } catch { all = {} }
  }
  const cap = all?.[source]
  if (cap?.account) return true
  if (source === 'soda') return cap?.anonymous === true
  if (source === 'kglite') return false
  return isSourceSupported(source, username)
}

/**
 * 换源候选取链：常规平台走自定义源 / 账号通道，额外平台（汽水/B站）先走脚本、再落服务端通道。
 * 汽水的 CENC 加密流在这里直接判失败 —— 没有密钥就解不了，别把 DRM 流当可播地址返回。
 */
const resolveSwitchCandidate = async (
  candidate: any,
  quality: string,
  username: string,
  /** 逐源尝试进度回调：有 SSE 推送通道的调用方传入（下载/缓存/小爱链路无需进度，不传） */
  onProgress?: (attempt: any) => Promise<void> | void,
) => {
  const source = candidate?.source
  if (extraSources.isExtraSource(source)) {
    let extra: any = null
    // 社区脚本常声明 qs/bilibili/汽水。脚本能取链时优先走脚本 ——
    // 这条通道不受「启用账号取链」影响，账号总开关关着也应当能用。
    if (hasScriptChannel(source, username)) {
      try {
        const viaScript = await callUserApiGetMusicUrl(source, candidate, quality, username, onProgress, true)
        if (viaScript?.url) {
          extra = {
            url: viaScript.url,
            type: viaScript.type,
            sourceName: viaScript.sourceName,
            via: viaScript.via,
          }
          console.log(`[自动换源] ${source} 走脚本通道出链：${viaScript.sourceName || '自定义源'}`)
        }
      } catch (err: any) {
        console.warn(`[自动换源] ${source} 脚本通道失败，回落服务端通道: ${err?.message || err}`)
      }
    }
    if (!extra?.url) extra = await extraSources.getMusicUrl(source, candidate, quality, username)
    if (!extra?.url) throw new Error('额外音源未返回地址')
    // 试听片段不允许当换源结果（会被当整曲写缓存）：完整版优先，试听只走播放兜底链路
    if (source === 'soda' && /:preview/i.test(String(extra.via || ''))) throw new Error('汽水仅试听片段，不作为换源结果')
    if (await isEncryptedRemoteStream(extra.url)) throw new Error('返回的是加密流，需先解密')
    return { url: extra.url, quality: extra.type, sourceName: extra.sourceName }
  }
  const result = await callUserApiGetMusicUrl(source, candidate, quality, username, onProgress, true)
  if (!result?.url) throw new Error('音源未返回地址')
  return { url: result.url, quality: result.type, sourceName: result.sourceName }
}

/**
 * 探测结论里「确定拉不动」的那几种。超时 / 网络错误 / 5xx 不算 —— 慢 CDN 抽风不能据此判死。
 * 只有这里的结论才有判决权，可以直接否掉一个候选或一条地址。
 */
const isDefinitelyUnplayable = (probe: { ok: boolean; reason?: string }) =>
  !probe.ok && (
    probe.reason === 'not-audio'
    || probe.reason === 'too-many-redirects'
    || String(probe.reason || '').startsWith('http-')
  )

/**
 * 临时性拒绝（playableProbe 的 rate-limited：567 EdgeOne WAF / 412 风控）。
 * 链接本身没坏，只是这一跳的节点/风控拒了 —— 不能当「曲目不可播」判死，
 * 也不该把被拒链接丢给前端（<audio> 播 567 → recovery 空转 6 轮）。
 */
const isProbeRateLimited = (probe: { ok: boolean; reason?: string }) =>
  !probe.ok && probe.reason === 'rate-limited'

const switchToOtherSource = async (
  originalSong: any,
  requestedQuality: string,
  username: string,
  precomputedMatches?: any[],
  onProgress?: (attempt: any) => Promise<void> | void,
): Promise<ServerSongResolveResult | null> => {
  const matches = precomputedMatches && precomputedMatches.length
    ? precomputedMatches
    : await findServerSourceMatches(originalSong, username)
  // 探测要花时间，这里给个总闸：超过 5 秒就不再探，剩下的候选按老行为直接采用（当作未知）。
  // 换源阶段本身只有 9 秒预算（首次 25 秒），不能为了验活把时间吃光。
  // 总闸同时受换源整体预算约束：别让「探测」比整个换源预算还长。
  const switchDeadline = Date.now() + MUSIC_SWITCH_BUDGET_MS
  const probeDeadline = Math.min(Date.now() + 5000, switchDeadline)
  let skippedByBudget = 0
  for (const rawCandidate of matches) {
    const candidate = normalizeSongInfo({ ...rawCandidate })
    const source = candidate?.source
    if (!source || !isPlatformUsableForSwitch(source, username)) continue
    const remain = switchDeadline - Date.now()
    if (remain <= 800) {
      skippedByBudget++
      continue
    }
    try {
      // 逐个候选套硬闸：resolveSwitchCandidate 内部会把自定义源串行问一遍，
      // 只在外层 for 循环上看 deadline 掐不住（单次调用就能超预算好几倍）
      const candidateBudget = Math.min(remain, MUSIC_SWITCH_CANDIDATE_MS)
      const result = await withHardBudget(
        resolveSwitchCandidate(candidate, requestedQuality, username, onProgress),
        candidateBudget,
        `换源 ${source} 取链`,
      )
      if (result === null) {
        console.warn(`[换源] 候选 ${source} 取链超出 ${candidateBudget}ms，跳过：${originalSong.name}`)
        continue
      }
      if (!result?.url) continue
      // 「取链成功」不等于「能播」：自定义源会把错误页当成链接返回。
      // 2026-11-05 实测：汽水《诀爱》只有 30 秒试听 → 换源到 wy → 回避聚合 返回
      // https://music.163.com/404，取链算"成功"，拉流拿到的是 text/html。
      // 这里逐个探测，确定拉不动的候选直接跳过，别把死链当备选源交出去
      // （否则前端会「解析成功 → 播放失败 → 换源 → 又拿回同一条」死循环）。
      if (MUSIC_URL_PROBE_TIMEOUT_MS > 0 && Date.now() < probeDeadline && /^https?:\/\//i.test(String(result.url))) {
        const probe = await probePlayableUrl(result.url, MUSIC_URL_PROBE_TIMEOUT_MS)
        if (isDefinitelyUnplayable(probe)) {
          console.warn(`[换源] 候选 ${result.sourceName || source} 返回的不是音频（${probe.reason} ${probe.status}），跳过：${originalSong.name}`)
          continue
        }
      }
      return {
        url: result.url,
        quality: result.quality || requestedQuality,
        songInfo: candidate,
        requestedSource: originalSong.source,
        downloadSource: fileCache.detectDownloadSource(result.url, source),
        sourceName: result.sourceName,
      }
    } catch {
      // 单个候选失败继续试下一个
    }
  }
  if (skippedByBudget > 0) {
    console.warn(`[换源] 预算 ${MUSIC_SWITCH_BUDGET_MS}ms 用尽，${skippedByBudget} 个候选未试：${originalSong.name}`)
  }
  return null
}

const resolveServerSong = async (
  rawSongInfo: any,
  requestedQuality: string,
  username: string,
  allowQualityFallback: boolean,
): Promise<ServerSongResolveResult> => {
  let originalSong = normalizeSongInfo({ ...rawSongInfo })
  if (!originalSong?.source) throw new Error('Missing song source')

  // 缺平台 ID（歌单导入 / 本地文件 / 第三方同步常见）先按名字补一次，
  // 否则下载与缓存走的也是「按 ID 取链」的音源，必定全军覆没。
  if (!extraSources.isExtraSource(originalSong.source) && !hasPlatformSongId(originalSong)) {
    const patched = await withHardBudget(
      backfillPlatformSongId(originalSong, username),
      SONG_ID_BACKFILL_BUDGET_MS,
      '歌曲ID补全',
    ).catch(() => null)
    if (patched) {
      originalSong = { ...patched, name: originalSong.name || patched.name, singer: originalSong.singer || patched.singer }
      console.log(`[歌曲ID补全] 下载/缓存: ${originalSong.name} / ${originalSong.singer} → ${originalSong.source} id=${originalSong.songmid || originalSong.hash || ''}`)
    }
  }

  // 额外音源（Bilibili / 汽水）优先走自己的通道：让缓存、下载、音质探测也能走通这条链路。
  // 但取链失败不再直接抛错 —— 汽水很多曲目「已下架 / 仅客户端可播」，直接失败等于让歌彻底没声。
  // 失败就落到下面的常规换源：先让它响，成功了再把这条从待补清单里摘掉（清单只留全网都没有的）。
  let extraError: string | null = null
  if (extraSources.isExtraSource(originalSong.source)) {
    try {
      const extra = await extraSources.getMusicUrl(originalSong.source, originalSong, requestedQuality, username)
      // 试听候选（via 带 :preview）不作为换源/下载结果：会以整曲名义落缓存、误导用户
      if (originalSong.source === 'soda' && /:preview/i.test(String(extra.via || ''))) {
        throw new Error('汽水仅试听片段，不作为换源结果')
      }
      return {
        url: extra.url,
        quality: extra.type,
        songInfo: originalSong,
        requestedSource: originalSong.source,
        downloadSource: fileCache.detectDownloadSource(extra.url, originalSong.source),
        sourceName: extra.sourceName,
      }
    } catch (err: any) {
      extraError = err?.message || String(err)
      console.warn(`[换源] ${originalSong.source} 取链失败，先尝试换到其它平台：${extraError}`)
    }
  }

  const qualities = allowQualityFallback
    ? getDownloadQualityCandidates(requestedQuality)
    : [requestedQuality]
  const errors: string[] = []
  // 与 /api/music/url 的 switchToOtherSource 同款双层硬闸：下载/缓存/小爱链此前是裸 await，
  // 一个慢源能把整条链拖到几十秒。此处补上「整链 12s + 单候选 5s」，成功路径不变。
  const tryDeadline = Date.now() + MUSIC_SWITCH_BUDGET_MS

  const tryCandidates = async (quality: string, rawCandidates: any[]) => {
    for (const rawCandidate of rawCandidates) {
      const candidate = normalizeSongInfo({ ...rawCandidate })
      const source = candidate?.source
      if (!source || !isPlatformUsableForSwitch(source, username)) continue

      const remain = tryDeadline - Date.now()
      if (remain <= 800) {
        errors.push(`${source}/${quality}: skipped by budget`)
        continue
      }

      try {
        const candidateBudget = Math.min(remain, MUSIC_SWITCH_CANDIDATE_MS)
        const result = await withHardBudget(
          resolveSwitchCandidate(candidate, quality, username),
          candidateBudget,
          `换源 ${source} 取链(下载/缓存)`,
        )
        if (result === null) {
          errors.push(`${source}/${quality}: 取链超出 ${candidateBudget}ms，跳过`)
          continue
        }
        if (!result?.url) throw new Error('audio source returned no URL')
        return {
          url: result.url,
          quality: result.quality || quality,
          songInfo: candidate,
          requestedSource: originalSong.source,
          downloadSource: fileCache.detectDownloadSource(result.url, source),
          sourceName: result.sourceName,
        }
      } catch (err: any) {
        errors.push(`${source}/${quality}: ${err?.message || 'resolve failed'}`)
      }
    }
    return null
  }

  const originalResult = await tryCandidates(requestedQuality, [originalSong])
  if (originalResult) return originalResult

  const matches = await findServerSourceMatches(originalSong, username)
  const switchedResult = await switchToOtherSource(originalSong, requestedQuality, username, matches)
  if (switchedResult) {
    // 换源成功 → 原曲其实能听（只是这个平台不给），把它从待补清单摘掉，
    // 否则清单会被「其实能播」的曲子长期污染，自动补传也会一直撞它。
    removePendingAfterSwitch(originalSong)
    return {
      ...switchedResult,
      // 换源对用户是「看不见的跳转」：不打标记，用户只会看到播放器音源莫名变了。
      // 带上 from/to/reason，前端就能明确告诉用户「为什么换了、换到哪」。
      switched: {
        from: sourceDisplayName(originalSong?.source),
        to: switchedResult.sourceName || sourceDisplayName(switchedResult.songInfo?.source),
        reason: switchReasonForUser(extraError || errors[0]),
      },
    }
  }

  for (const quality of qualities.slice(1)) {
    const fallbackResult = await tryCandidates(quality, [originalSong, ...matches])
    if (fallbackResult) {
      removePendingAfterSwitch(originalSong)
      return fallbackResult
    }
  }

  throw new Error(extraError
    ? `No downloadable source found (${extraError})`
    : `No downloadable source found (${errors.join('; ')})`)
}

/** 平台 id → 给用户看的平台名（换源提示用，别再让前端自己维护一份映射表） */
const sourceDisplayName = (id: any): string => {
  const key = String(id || '')
  if (!key) return ''
  try {
    return musicAccount.getPlatform(key)?.name || extraSources.displayName(key) || key
  } catch {
    return key
  }
}

/** 换源原因给用户看，别把整段技术报错原样贴出去 */
const shortSwitchReason = (raw: any): string => {
  const s = String(raw || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s.length > 80 ? `${s.slice(0, 78)}…` : s
}

/**
 * 换源原因「给用户看的那一句」。
 *
 * 汽水的诊断原文是「汽水该曲仅有 60 秒试听（版权限制，完整 215 秒需官方客户端签名），
 * 签名器在线但仍只有试听，请确认签名器设备指纹与账号权益」——一百多字，塞进 toast 会被
 * 截断在第 40 个字，用户根本看不出「为什么换」。这里对已知场景给一句人话，
 * 完整原因仍然打在日志里（排查用），不丢信息。
 */
const switchReasonForUser = (raw: any): string => {
  const s = String(raw || '')
  if (!s.trim()) return ''
  if (/试听/.test(s)) return '汽水仅提供试听片段（版权曲需客户端签名），已自动换到可用音源'
  return shortSwitchReason(s)
}

/** 换源成功后清掉这条待补记录（只有汽水会进清单；key 与 pending.add 保持一致） */
const removePendingAfterSwitch = (song: any): void => {
  try {
    const source = String(song?.source || '')
    if (source !== 'soda') return
    const id = String(song?.id || song?.songmid || song?.meta?.trackId || '').trim()
    if (!id) return
    extraSources.pending.remove(`${source}:${id}`)
    console.log(`[汽水待补] 换源成功，已从待补清单移除：${song?.name || id}`)
  } catch {
    // 清清单失败不影响播放
  }
}

const isPathInside = (child: string, parent: string): boolean => {
  const resolvedParent = path.resolve(parent)
  const resolvedChild = path.resolve(child)
  if (resolvedChild === resolvedParent) return true
  const withSep = resolvedParent.endsWith(path.sep) ? resolvedParent : resolvedParent + path.sep
  return resolvedChild.startsWith(withSep)
}

/**
 * 发送 JSON 响应；客户端支持 gzip 且体积够大时压缩。
 *
 * 为什么需要：有声书的 tingreader/series 单次响应就是 900KB 未压缩（774 本书的全量元数据），
 * 走局域网还好，走公网/远程时纯传输就要好几秒——前端「加载半天」里这块是实打实的时间。
 * 只压 JSON、且只在 >1KB 且客户端明确接受 gzip 时压，避免给小响应白付一次压缩开销。
 */
const sendJson = (req: IncomingMessage, res: http.ServerResponse, status: number, payload: any) => {
  const body = Buffer.from(JSON.stringify(payload), 'utf-8')
  const acceptEncoding = String(req.headers['accept-encoding'] || '')
  if (body.length > 1024 && /\bgzip\b/i.test(acceptEncoding)) {
    const gz = zlib.gzipSync(body, { level: 6 })
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'Content-Length': String(gz.length),
      Vary: 'Accept-Encoding',
    })
    res.end(gz)
    return
  }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) })
  res.end(body)
}

const serveStatic = (req: IncomingMessage, res: http.ServerResponse, filePath: string) => {
  // Prevent path traversal: ensure the resolved file path stays within staticPath
  if (!isPathInside(filePath, global.lx.staticPath)) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }
  const contentType = getMime(filePath)

  try {
    const stats = fs.statSync(filePath)
    const mtime = stats.mtime.getTime()
    const etag = `W/"${stats.size}-${mtime}"`
    const lastModified = stats.mtime.toUTCString()

    // Check Cache Validity (Conditional Requests)
    if (req.headers['if-none-match'] === etag || req.headers['if-modified-since'] === lastModified) {
      res.writeHead(304)
      res.end()
      return
    }

    fs.readFile(filePath, (err, content) => {
      if (err) {
        if (err.code === 'ENOENT') {
          res.writeHead(404)
          res.end('Not Found')
        } else {
          res.writeHead(500)
          res.end('Server Error')
        }
      } else {
        res.writeHead(200, {
          'Content-Type': contentType,
          'ETag': etag,
          'Last-Modified': lastModified,
          'Cache-Control': 'no-cache, must-revalidate', // Force browser to revalidate every time
          'Pragma': 'no-cache',
          'Expires': '0',
        })
        res.end(content, 'utf-8')
      }
    })
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      res.writeHead(404)
      res.end('Not Found')
    } else {
      res.writeHead(500)
      res.end('Server Error')
    }
  }
}

/** 网易云单账号差异化覆盖：白名单字段校验，防脏数据进 config.js */
const normalizeNeteaseAccountOverrides = (raw: any): Record<string, any> => {
  const out: Record<string, any> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [id, item] of Object.entries(raw)) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !item || typeof item !== 'object' || Array.isArray(item)) continue
    const o: any = {}
    const v = item as any
    if (typeof v.listeningEnabled === 'boolean') o.listeningEnabled = v.listeningEnabled
    if (typeof v.benefitsEnabled === 'boolean') o.benefitsEnabled = v.benefitsEnabled
    if (typeof v.dailyTarget === 'number' && Number.isFinite(v.dailyTarget)) {
      o.dailyTarget = Math.min(100, Math.max(1, Math.floor(v.dailyTarget)))
    }
    if (Object.keys(o).length) out[id] = o
  }
  return out
}

const handleStartServer = async (port = 9527, ip = '0.0.0.0') => await new Promise((resolve, reject) => {
  const httpServer = http.createServer(async (req, res) => {
    // CORS 跨域处理
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', '*')
    res.setHeader('Access-Control-Allow-Private-Network', 'true')

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const ip = getIP(req)
    accessLog.info(`${req.method} ${req.url} from ${ip}`)
    // 浏览位置挂在 ALS 上（#461）：本地音乐页切换「根目录/数据目录」只看不写配置
    return await withCacheBrowseLocation(req.url || '/', async () => {
    // console.log(req.url)
    const urlObj = new URL(req.url ?? '', `http://${req.headers.host}`)
    const pathname = urlObj.pathname

    // 轻量健康检查端点：Docker healthcheck 使用该路径，不经过播放器认证和静态资源路由。
    // 加 ?probeDetail=1 时额外返回逐平台巡检明细（默认不返回，避免常规轮询被撑大）。
    if (req.method === 'GET' && pathname === '/health') {
      const probeDetail = urlObj.searchParams.get('probeDetail') === '1'
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({
        status: 'ok',
        version: getAppVersion(),
        uptimeSeconds: Math.floor(process.uptime()),
        customSourceCount: getLoadedApisCount(),
        lastReloadDurationMs: getLastReloadDurationMs(),
        trackedSourceResources: getTrackedTimerCount(),
        // 存活中的音源沙箱定时器明细：长间隔定时器（如 10 分钟）往往是周期性 CPU 尖峰的来源
        trackedTimers: getTrackedTimerDetails(),
        activeResources: getActiveResourceSummary(),
        // 全进程登记到的长定时器（>=5min，含注册栈）：周期性卡顿的头号嫌疑
        activeLongTimers: getActiveLongTimers(),
        sourceGuard: getSourceGuardStatus(),
        // 协议契约自检：脚本声明的 actions/qualitys 是否与宿主能力一致。
        // 以前这类违规只会在取链阶段以「无链接」暴露，读这里能直接看到是谁、哪一种。
        sourceContract: getContractSummary(),
        // 播放侧的两本短线账本：按档位短路（1h 自动放行探路）与限流退避（30s）。
        // 只列仍在生效的条目——这两本账都在内存、会自己过期，列全量没有意义。
        playbackLedger: {
          quality: qualityLedgerSnapshot(),
          rateLimit: rateLimitSnapshot(),
          // 正向排序账本：谁被测出来是快源、凭分数被提到前面（只列有成功样本的）
          playRank: playRankSnapshot(),
        },
        sourceProbe: getSourceProbeStatus(probeDetail),
        // 慢源独立线程：哪些源进 worker、哪些已熔断、开关状态（r43 实机排障用）
        sourceWorker: getWorkerStatus(),
        // 事件循环/内存/GC 诊断：卡顿归因三要素（配合 app.log 里的 [GC] 与慢定时器日志）
        diagnostics: getEventLoopStats(),
        // 音源活动账本：谁在发请求、谁刚回来响应、谁在加载、谁已被自动降速
        sourceActivity: getSourceActivitySnapshot(),
        // 宿主正在进行的批量动作（音源巡检等）：这类卡顿的真凶是宿主自己
        hostActivity: getActiveHostActivities(),
        // 日志分类层的近期 bug 计数与最近摘要（P0/P1/P2）；近 1h 窗口
        bugWatch: getBugWatchSummary(),
        audiobookWarm: { ...audiobookWarmState },
        audiobookStats: audiobookStats.getStats()
      }))
      return
    }

    // 读取路径配置（每次请求都重新读取，保存后立刻生效）
    const normalizePath = (p: string) => (p || '').replace(/\/+$/, '')
    const playerPath = global.lx.config['player.path'] ?? '/'
    const adminPath = global.lx.config['admin.path'] ?? '/admin'
    // [修复] Subsonic 访问路径可配置；此前这里只排除写死的 /rest/，
    // 而本段判断先于下方的 Subsonic 路由执行，导致自定义 subsonic.path 会被当成播放器请求、后端接口整个失效。
    const subsonicPath = normalizePath(global.lx.config['subsonic.path'] || '/rest') || '/rest'
    const isSubsonicRequest = pathname === subsonicPath || pathname.startsWith(subsonicPath + '/')

    // [修复] 判断是否为 LX 同步客户端协议路由 (如 /hello, /id, /ah 以及 /<username>/hello, /<username>/ah 等)
    const isSyncProtocolRequest = /^\/([^/]+\/)?(hello|id|ah)$/.test(pathname)

    // 映射播放器逻辑 (无论是自定义路径还是前端硬编码的 /music/)
    const isPlayerRequest = (playerPath === '/' || playerPath === '')
      ? (pathname === '/' || (!pathname.startsWith('/api/') && !isSyncProtocolRequest && pathname !== '/js/config.js' && !isSubsonicRequest && (adminPath === '' || (pathname !== adminPath && !pathname.startsWith(adminPath + '/')))))
      : (pathname.startsWith(playerPath + '/') || pathname === playerPath)

    // [新增] 根静态资源 (icon.svg / favicon.ico / manifest.json)
    if (pathname === '/icon.svg' || pathname === '/favicon.ico' || pathname === '/manifest.json') {
      const filePath = path.join(global.lx.staticPath, pathname.slice(1))
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        serveStatic(req, res, filePath)
        return
      }
    }

    // [新增] 映射管理后台逻辑
    const isAdminRequest = adminPath && (pathname.startsWith(adminPath + '/') || pathname === adminPath)

    if (isAdminRequest) {
      if (pathname === adminPath) {
        res.writeHead(301, { 'Location': pathname + '/' })
        res.end()
        return
      }
      const subPath = pathname.slice(adminPath.length)
      let targetPath = ''
      if (subPath === '/' || subPath === '') {
        targetPath = 'index.html'
      } else {
        targetPath = subPath.startsWith('/') ? subPath.slice(1) : subPath
      }
      const filePath = path.join(global.lx.staticPath, targetPath)
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        serveStatic(req, res, filePath)
        return
      }
    }

    const isLegacyPlayerAsset = playerPath !== '/music' && (
      pathname.startsWith('/music/assets/') ||
      pathname.startsWith('/music/css/') ||
      pathname.startsWith('/music/js/') ||
      pathname.startsWith('/music/fonts/') ||
      pathname.startsWith('/music/img/') ||
      pathname === '/music/manifest.json' ||
      pathname === '/music/sw.js'
    )

    if (isPlayerRequest || isLegacyPlayerAsset) {
      const activePrefix = isPlayerRequest ? playerPath : '/music'
      const normalizedPrefix = (activePrefix === '/' || activePrefix === '') ? '' : activePrefix.replace(/\/+$/, '')
      // 白名单：登录页、静态资源无需认证
      const isLoginPage = pathname === `${normalizedPrefix}/login` || pathname === `${normalizedPrefix}/login.html`
      const isPublicAsset = pathname.startsWith(`${normalizedPrefix}/assets/`) ||
        pathname.startsWith(`${normalizedPrefix}/css/`) ||
        pathname.startsWith(`${normalizedPrefix}/js/`) ||
        pathname.startsWith(`${normalizedPrefix}/fonts/`) ||
        pathname.startsWith(`${normalizedPrefix}/img/`) ||
        pathname === `${normalizedPrefix}/manifest.json` ||
        pathname === `${normalizedPrefix}/sw.js` ||
        // 版本更新通知配置：前端 notification-engine 的本地优先源，需匿名可读
        pathname === '/notice/notification.json' ||
        isLegacyPlayerAsset

      // 认证检查
      if (!isLoginPage && !isPublicAsset && global.lx.config['player.enableAuth']) {
        if (!checkPlayerAuth(req)) {
          res.writeHead(302, { 'Location': `${normalizedPrefix}/login` })
          res.end()
          return
        }
      }

      // 规范化物理路径
      let targetPath = pathname
      // 将请求路径中的前缀映射到真实的 /music 物理目录
      if (pathname === activePrefix && activePrefix !== '/') {
        res.writeHead(301, { 'Location': pathname + '/' })
        res.end()
        return
      }
      const isLegacyPlayerRoot = (activePrefix === '/' || activePrefix === '') && (pathname === '/music' || pathname === '/music/')

      // [PWA 适配] 动态生成播放器的 manifest.json，自动匹配当前 playerPath
      if (pathname === `${normalizedPrefix}/manifest.json` || (isLegacyPlayerAsset && pathname === '/music/manifest.json')) {
        const manifestFilePath = path.join(global.lx.staticPath, 'music', 'manifest.json')
        try {
          const raw = fs.readFileSync(manifestFilePath, 'utf-8')
          const manifest = JSON.parse(raw)
          // 规范化当前播放器的 base URL（必须以 / 结尾）
          const effectivePlayerBase = (playerPath === '/' || playerPath === '') ? '/' : `${playerPath.replace(/\/+$/, '')}/`
          manifest.start_url = effectivePlayerBase
          manifest.scope = effectivePlayerBase
          // 图标使用相对于当前有效根路径或者播放器物理路径的地址
          if (Array.isArray(manifest.icons)) {
            manifest.icons = manifest.icons.map((icon: any) => ({
              ...icon,
              src: icon.src ? (icon.src.startsWith('http') ? icon.src : `${effectivePlayerBase}${icon.src.replace(/^\.\//, '')}`) : icon.src
            }))
          }
          res.writeHead(200, {
            'Content-Type': 'application/manifest+json; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          })
          res.end(JSON.stringify(manifest, null, 2))
          return
        } catch { }
      }

      // 播放器在根路径时，/music 301 到 /music/，/music/ 直接返回播放器首页
      if (isLegacyPlayerRoot && pathname === '/music') {
        res.writeHead(301, { 'Location': '/music/' })
        res.end()
        return
      }
      const subPath = isLegacyPlayerRoot ? '/' : pathname.slice(normalizedPrefix.length)
      if (subPath === '/' || subPath === '') {
        targetPath = 'music/index.html'
      } else if (isLoginPage) {
        targetPath = 'music/login.html'
      } else {
        // [优化] 如果根路径是播放器，且请求已经包含 /music/ 前缀，则不再重复叠加
        if ((activePrefix === '/' || activePrefix === '') && subPath.startsWith('/music/')) {
          targetPath = subPath.slice(1)
        } else {
          targetPath = path.posix.join('music', subPath.startsWith('/') ? subPath.slice(1) : subPath)
        }
      }

      const filePath = path.join(global.lx.staticPath, targetPath)
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        serveStatic(req, res, filePath)
        return
      }
    }

    // [动态配置注入] 优先拦截 /js/config.js 请求，确保后端配置能注入到前端 window.CONFIG
    if (pathname === '/js/config.js') {
      // 从静态文件读取版本号和构建哈希
      const staticConfigPath = path.join(global.lx.staticPath, 'js', 'config.js')
      let version = 'v1.0.0'
      let buildHash = 'unknown'
      try {
        const content = fs.readFileSync(staticConfigPath, 'utf-8')
        const matchVersion = content.match(/version:\s*['"]([^'"]+)['"]/)
        if (matchVersion) version = matchVersion[1]
        const matchHash = content.match(/buildHash:\s*['"]([^'"]+)['"]/)
        if (matchHash) buildHash = matchHash[1]
      } catch { }

      // 构造前端配置 暴露给前端
      const frontendConfig = {
        version,
        buildHash,
        serverName: global.lx.config.serverName,
        disableTelemetry: global.lx.config.disableTelemetry || false,
        'proxy.enabled': global.lx.config['proxy.enabled'],
        'user.enablePath': global.lx.config['user.enablePath'],
        'user.enableRoot': global.lx.config['user.enableRoot'],
        'user.enablePublicRestriction': global.lx.config['user.enablePublicRestriction'] || false,
        'user.enablePublicNonAdminBrowserDownload': global.lx.config['user.enablePublicNonAdminBrowserDownload'] ?? true,
        'user.enablePublicNonAdminServerCache': global.lx.config['user.enablePublicNonAdminServerCache'] ?? false,
        'user.enableLoginCacheRestriction': global.lx.config['user.enableLoginCacheRestriction'] || false,
        'user.enableCacheSizeLimit': global.lx.config['user.enableCacheSizeLimit'] || false,
        'user.cacheSizeLimit': global.lx.config['user.cacheSizeLimit'] || 2000,
        maxSnapshotNum: global.lx.config.maxSnapshotNum,
        'list.addMusicLocationType': global.lx.config['list.addMusicLocationType'],
        'player.name': global.lx.config['player.name'] || 'LX Music Web',
        'player.enableAuth': global.lx.config['player.enableAuth'] || false,
        port: global.lx.config.port,
        bindIP: global.lx.config.bindIP,
        'admin.path': global.lx.config['admin.path'] ?? '/admin',
        'player.path': global.lx.config['player.path'] ?? '/',
      }

      const configJs = `window.CONFIG = ${JSON.stringify(frontendConfig, null, 2)};`
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      })
      res.end(configJs)
      return
    }

    // [管理界面]
    const effectiveAdminPath = adminPath || '/'
    const isAdminPath = (pathname === effectiveAdminPath || pathname === effectiveAdminPath + '/' || pathname === effectiveAdminPath + '/index.html')

    if (isAdminPath) {
      const rootHtmlPath = path.join(global.lx.staticPath, 'index.html')
      if (fs.existsSync(rootHtmlPath)) {
        serveStatic(req, res, rootHtmlPath)
        return
      }
    }

    // 注意：如果设置了 adminPath，则不允许通过 / 直接访问后台资源文件，除非它是公共资源
    if (!pathname.startsWith('/api/')) {
      const generalFilePath = path.join(global.lx.staticPath, pathname)
      // 禁止绕过 adminPath 直接访问后台 index.html
      if (pathname === '/' || pathname === '/index.html') {
        if (adminPath !== '' && playerPath !== '/') {
          res.writeHead(404)
          res.end('Not Found')
          return
        }
      }

      if (fs.existsSync(generalFilePath) && fs.statSync(generalFilePath).isFile()) {
        serveStatic(req, res, generalFilePath)
        return
      }
    }

    // [Subsonic API]
    const subsonicEnable = global.lx.config['subsonic.enable']
    if (subsonicEnable && isSubsonicRequest) {
      const { subsonicHandler } = require('./subsonic')
      return subsonicHandler.handleRequest(req, res, urlObj)
    }


    if (pathname.startsWith('/api/')) {


      if (pathname === '/api/login' && req.method === 'POST') {
        void readBody(req).then(body => {
          try {
            const { password } = JSON.parse(body)
            if (password === global.lx.config['admin.password']) {
              loginLog.info(`Admin login success from ${ip}`)
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: true }))
            } else {
              loginLog.warn(`Admin login failed from ${ip}`)
              res.writeHead(401, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false }))
            }
          } catch (e) {
            res.writeHead(400)
            res.end('Bad Request')
          }
        })
        return
      }



      // [新增] 获取服务器状态
      if (pathname === '/api/status' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const totalMem = os.totalmem()
        const freeMem = os.freemem()

        // 重新实现更准确的 CPU 使用率计算（支持 Windows）
        const getSystemCpuUsage = () => {
          const cpus = os.cpus()
          let idle = 0; let total = 0
          cpus.forEach(cpu => {
            for (const type in cpu.times) { total += (cpu.times as any)[type] }
            idle += cpu.times.idle
          })
          const last = global.lx.lastCpuSample || { idle: 0, total: 0 }
          const deltaIdle = idle - last.idle
          const deltaTotal = total - last.total
          global.lx.lastCpuSample = { idle, total }
          if (deltaTotal === 0) return '0.00'
          return (100 * (1 - deltaIdle / deltaTotal)).toFixed(2)
        }

        const getProcessCpuUsage = () => {
          const currentUsage = process.cpuUsage()
          const currentTime = Date.now()
          const last = global.lx.lastProcessSample || { cpu: process.cpuUsage(), time: Date.now() - 100 }
          const deltaUsage = {
            user: currentUsage.user - last.cpu.user,
            system: currentUsage.system - last.cpu.system,
          }
          const deltaTime = (currentTime - last.time) * 1000 // microseconds
          global.lx.lastProcessSample = { cpu: currentUsage, time: currentTime }
          if (deltaTime === 0) return '0.00'
          return ((deltaUsage.user + deltaUsage.system) / deltaTime / os.cpus().length * 100).toFixed(2)
        }

        const status = {
          users: global.lx.config.users.length,
          devices: wss?.clients.size ?? 0,
          uptime: process.uptime(),
          memory: process.memoryUsage().rss,
          totalMemory: totalMem,
          freeMemory: freeMem,
          systemMemoryUsage: ((totalMem - freeMem) / totalMem * 100).toFixed(2),
          processMemoryUsage: (process.memoryUsage().rss / totalMem * 100).toFixed(2),
          cpuUsage: getSystemCpuUsage(),
          processCpuUsage: getProcessCpuUsage(),
          osUptime: os.uptime(),
          cpus: os.cpus().length,
          cpuModel: os.cpus()[0]?.model || 'Unknown',
          cpuSpeed: os.cpus()[0]?.speed || 0,
          isWebDAVConfigured: !!(global.lx.config['webdav.url'] && global.lx.config['webdav.url'].trim() !== '' && global.lx.config['webdav.enable']),
          sourcesCount: getLoadedApisCount ? getLoadedApisCount() : 0,
          nodeVersion: process.version,
          platform: `${os.type()} ${os.arch()}`,
        }

        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          'Expires': '0'
        })
        res.end(JSON.stringify(status))
        return
      }

      if (pathname === '/api/users') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }
        if (req.method === 'GET') {
          // 安全收紧：默认**不**回传明文密码。
          // 管理面板的「显示密码」按钮会在点击时额外带 `x-reveal-secrets: 1` 再请求一次，
          // 明文于是只在管理员显式索要时才出现在响应里，避免默认把全部用户密码一次性下发
          // （浏览器内存、扩展、日志、抓包等都会顺手拿到）。
          const revealSecrets = req.headers['x-reveal-secrets'] === '1'
          const users = global.lx.config.users.map(u => ({
            name: u.name,
            password: revealSecrets ? u.password : '',
            hasPassword: !!u.password,
            enableCustomMusicDir: u.enableCustomMusicDir ?? false,
            customMusicDir: u.customMusicDir || '',
            allowOperateCustomMusicDir: u.allowOperateCustomMusicDir ?? false,
            allowWriteCustomMusicDir: u.allowWriteCustomMusicDir ?? false,
            enableAutoDownload: u.enableAutoDownload ?? false,
          }))
          if (global.lx.config['user.enablePublicFavorites']) {
            users.unshift({ name: '_open', password: '', hasPassword: false, enableCustomMusicDir: false, customMusicDir: '', allowOperateCustomMusicDir: false, allowWriteCustomMusicDir: false, enableAutoDownload: false })
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          })
          res.end(JSON.stringify(users))
          return
        }
        if (req.method === 'POST') {
          void readBody(req).then(body => {
            try {
              const { name, password } = JSON.parse(body)
              if (!name || !password) {
                res.writeHead(400)
                res.end('Missing name or password')
                return
              }
              if (global.lx.config.users.some(u => u.name === name)) {
                res.writeHead(409)
                res.end('User already exists')
                return
              }

              // eslint-disable-next-line @typescript-eslint/no-var-requires
              const { getUserDirname } = require('@/user')
              const dataPath = path.join(global.lx.userPath, getUserDirname(name))
              checkAndCreateDir(dataPath)

              global.lx.config.users.push({
                name,
                password,
                dataPath,
              })
              saveUsers()

              res.writeHead(200)
              res.end(JSON.stringify({ success: true }))
            } catch (e) {
              res.writeHead(500)
              res.end('Server Error')
            }
          })
          return
        }
        if (req.method === 'PUT') {
          void readBody(req).then(async body => {
            try {
              const { name, newName, password, enableCustomMusicDir, customMusicDir, allowOperateCustomMusicDir, allowWriteCustomMusicDir, enableAutoDownload } = JSON.parse(body)
              if (!name) {
                res.writeHead(400)
                res.end('Missing required fields')
                return
              }
              const userIdx = global.lx.config.users.findIndex(u => u.name === name)
              if (userIdx === -1) {
                res.writeHead(404)
                res.end('User not found')
                return
              }

              const user = global.lx.config.users[userIdx]

              // 自定义音乐目录先在**落库之前**异步校验一次：
              // 这里是唯一会真正去建目录的地方，对 /proc 这类虚拟文件系统做同步 mkdir 会让进程进入
              // 不可中断等待（HTTP 与看门狗一起失效，只能重启容器，2026-10-30 实测）。
              // 校验放在重命名分支之前，避免「先改名成功、再报目录非法」的半完成状态。
              if (customMusicDir !== undefined) {
                const trimmedMusicDir = String(customMusicDir).trim()
                if (trimmedMusicDir) {
                  try {
                    // 保持老语义：只要求可读（不强制可写），其余交给下载链路自己报错
                    await ensureWritableDir(trimmedMusicDir, {
                      baseDir: global.lx.dataPath,
                      fieldName: '自定义音乐目录',
                      accessMode: 'r',
                    })
                  } catch (err: any) {
                    res.writeHead(422, { 'Content-Type': 'application/json' })
                    res.end(JSON.stringify({ success: false, error: err.message }))
                    return
                  }
                }
              }

              const handleFinalUpdate = () => {
                const oldEnabled = !!user.enableCustomMusicDir
                const oldCustomDir = (user.customMusicDir || '').trim()

                if (password) user.password = password
                if (enableCustomMusicDir !== undefined) user.enableCustomMusicDir = !!enableCustomMusicDir
                if (customMusicDir !== undefined) {
                  // 目录已在进入本函数之前用 ensureWritableDir 异步校验（含系统目录黑名单与超时兜底），
                  // 这里只负责落值 —— 别再在这里做任何同步 mkdir。
                  user.customMusicDir = String(customMusicDir).trim()
                }
                if (allowOperateCustomMusicDir !== undefined) user.allowOperateCustomMusicDir = !!allowOperateCustomMusicDir
                if (allowWriteCustomMusicDir !== undefined) user.allowWriteCustomMusicDir = !!allowWriteCustomMusicDir
                if (enableAutoDownload !== undefined) user.enableAutoDownload = !!enableAutoDownload
                saveUsers()

                // 检测是否需要自动迁移该用户的同步下载歌曲
                try {
                  const newEnabled = !!user.enableCustomMusicDir
                  const newCustomDir = (user.customMusicDir || '').trim()
                  const syncData = getSyncDownloadData(user.name)

                  if (syncData.storageLocation === 'custom') {
                    if (oldEnabled && !newEnabled) {
                      // 关闭了自定义目录：自动将文件从旧自定义目录迁回根目录 (root)
                      console.log(`[用户管理] 用户 ${user.name} 自定义目录已被禁用，正在将同步歌曲从 ${oldCustomDir} 迁回根目录...`)
                      migrateSyncStorage(user.name, 'root', { overrideOldCustomDir: oldCustomDir })
                    } else if (newEnabled && oldCustomDir && newCustomDir && oldCustomDir !== newCustomDir) {
                      // 更改了自定义目录路径：自动将文件从旧自定义目录迁移到新自定义目录
                      console.log(`[用户管理] 用户 ${user.name} 自定义目录路径发生变更 (${oldCustomDir} -> ${newCustomDir})，正在迁移同步歌曲...`)
                      migrateSyncStorage(user.name, 'custom', { overrideOldCustomDir: oldCustomDir, overrideNewCustomDir: newCustomDir })
                    }
                  }
                } catch (migErr: any) {
                  console.error(`[用户管理] 用户 ${user.name} 自动迁移同步歌曲失败:`, migErr.message || migErr)
                }

                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: true }))
              }

              if (newName && newName !== name) {
                if (global.lx.config.users.some(u => u.name === newName)) {
                  res.writeHead(409)
                  res.end('New username already exists')
                  return
                }

                console.log(`[用户管理] 正在重命名用户 ${name} 为 ${newName}...`)

                // 1. 断开该用户的连接
                if (wss) {
                  for (const client of wss.clients) {
                    if (client.userInfo?.name === name) client.close(SYNC_CLOSE_CODE.normal)
                  }
                }

                // 2. 释放内存中的用户空间 (清除缓存) 并锁定，防止重命名期间被重新初始化
                renameUserSpace(name)

                // 3. 稍作延迟等待 Socket 释放和可能的异步操作完成 (Windows 友好)
                // 增加到 500ms 以确保稳定性
                setTimeout(() => {
                  try {
                    // 4. 迁移物理数据
                    migrateUserData(name, newName)

                    // 5. 更新内存中的用户信息 (全局配置)
                    user.name = newName

                    handleFinalUpdate()
                  } catch (err: any) {
                    console.error(`[用户管理] 迁移用户数据失败: ${err.message}`)
                    res.writeHead(500)
                    res.end(err.message || 'Data Migration Failed')
                  } finally {
                    // 无论成功失败，都解除锁定
                    finishRenameUserSpace(name)
                  }
                }, 500)
              } else {
                handleFinalUpdate()
              }
            } catch (e) {
              console.error('[用户管理] 重命名用户发生异常:', e)
              res.writeHead(500)
              res.end('Server Error')
            }
          })
          return
        }
        if (req.method === 'DELETE') {
          void readBody(req).then(body => {
            try {
              // 修改：同时支持单个 name 和批量 names，以及 deleteData 参数
              const { name, names, deleteData } = JSON.parse(body)
              const targets = names || (name ? [name] : [])

              if (targets.length === 0) {
                res.writeHead(400)
                res.end('Missing name or names')
                return
              }

              let deletedCount = 0
              const deletedUsers: { name: string, dataPath: string }[] = []

              for (const targetName of targets) {
                const idx = global.lx.config.users.findIndex(u => u.name === targetName)
                if (idx !== -1) {
                  const user = global.lx.config.users[idx]

                  // 保存用户数据路径（如果需要删除）
                  console.log(`[用户管理] 删除数据选项: ${deleteData}, 用户数据路径: ${user.dataPath}`)
                  if (deleteData && user.dataPath) {
                    deletedUsers.push({ name: targetName, dataPath: user.dataPath })
                  } else {
                    console.log(`[用户管理] 跳过删除用户 ${targetName} 的数据目录 (deleteData=${deleteData}, 数据目录存在=${!!user.dataPath})`)
                  }

                  // 断开该用户的连接
                  if (wss) {
                    for (const client of wss.clients) {
                      if (client.userInfo?.name === targetName) client.close(SYNC_CLOSE_CODE.normal)
                    }
                  }
                  global.lx.config.users.splice(idx, 1)
                  deletedCount++
                }
              }

              if (deletedCount > 0) {
                saveUsers()

                // 如果需要删除数据文件夹
                if (deleteData && deletedUsers.length > 0) {
                  console.log(`[用户管理] 正在清理 ${deletedUsers.length} 个用户的数据目录...`)
                  for (const user of deletedUsers) {
                    try {
                      console.log(`[用户管理] 检查并清理目录: ${user.dataPath}`)
                      if (fs.existsSync(user.dataPath)) {
                        fs.rmSync(user.dataPath, { recursive: true, force: true })
                        console.log(`[用户管理] 已删除用户数据目录: ${user.dataPath}`)
                      } else {
                        console.log(`[用户管理] 数据目录不存在: ${user.dataPath}`)
                      }
                    } catch (err) {
                      console.error(`[用户管理] 删除用户 ${user.name} 的数据目录失败:`, err)
                      // 继续删除其他用户，不中断流程
                    }
                    // 上游 v2.2.0：自定义音源空间（users/source/<name>）不在 user.dataPath 内，
                    // 旧逻辑会永久残留脚本/顺序/状态/巡检记录。这里连带清理，
                    // 但绝不触碰 _open 公共空间与其他用户（见 userSourceCleanup.ts）。
                    try {
                      const sourceCleanup = cleanupUserSources(
                        process.env.DATA_PATH || path.join(process.cwd(), 'data'),
                        user.name,
                      )
                      if (sourceCleanup.removed) {
                        console.log(`[用户管理] 已清理用户 ${user.name} 的自定义音源空间: ${sourceCleanup.dir}`)
                      } else if (sourceCleanup.error) {
                        console.error(`[用户管理] 清理用户 ${user.name} 的自定义音源空间失败:`, sourceCleanup.error)
                      }
                    } catch (err) {
                      console.error(`[用户管理] 清理用户 ${user.name} 的自定义音源空间异常:`, err)
                    }
                  }
                } else {
                  console.log('[用户管理] 无需删除物理数据目录 (未勾选删除数据)')
                }

                res.writeHead(200)
                res.end(JSON.stringify({ success: true, deletedCount }))
              } else {
                res.writeHead(404)
                res.end('User not found')
              }
            } catch (e) {
              res.writeHead(500)
              res.end('Server Error')
            }
          })
          return
        }
      }

      if (pathname === '/api/data' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        const isAdminAuth = auth === global.lx.config['admin.password']
        const userParam = urlObj.searchParams.get('user')

        if (!userParam) {
          res.writeHead(400)
          res.end('Missing user param')
          return
        }

        // 鉴权逻辑：管理员 或 公共用户 或 具名用户(需 Token)
        let verifiedUser: string | null = null
        if (isAdminAuth) {
          verifiedUser = userParam // 管理员信任 userParam
        } else if (userParam === 'default' || userParam === '_open') {
          verifiedUser = '_open'
        } else {
          verifiedUser = verifyUserAuth(req)
          if (!verifiedUser || verifiedUser !== userParam) {
            res.writeHead(403)
            res.end('Forbidden: User mismatch or unauthorized')
            return
          }
        }

        const userSpace = getUserSpace(verifiedUser)
        void userSpace.listManage.getListData().then(async data => {
          let albums = []
          let artists = []
          let dislikeAlbums = []
          let dislikeArtists = []
          try {
            const userDirname = getUserDirname(verifiedUser)
            const libraryPath = path.join(global.lx.userPath, userDirname, 'library')
            const albumsPath = path.join(libraryPath, 'albums.json')
            const artistsPath = path.join(libraryPath, 'artists.json')

            const dislikeLibraryPath = path.join(global.lx.userPath, userDirname, 'dislike', 'library')
            const dislikeAlbumsPath = path.join(dislikeLibraryPath, 'albums.json')
            const dislikeArtistsPath = path.join(dislikeLibraryPath, 'artists.json')

            if (await fs.promises.stat(albumsPath).then(() => true).catch(() => false)) albums = JSON.parse(await fs.promises.readFile(albumsPath, 'utf8'))
            if (await fs.promises.stat(artistsPath).then(() => true).catch(() => false)) artists = JSON.parse(await fs.promises.readFile(artistsPath, 'utf8'))
            if (await fs.promises.stat(dislikeAlbumsPath).then(() => true).catch(() => false)) dislikeAlbums = JSON.parse(await fs.promises.readFile(dislikeAlbumsPath, 'utf8'))
            if (await fs.promises.stat(dislikeArtistsPath).then(() => true).catch(() => false)) dislikeArtists = JSON.parse(await fs.promises.readFile(dislikeArtistsPath, 'utf8'))
          } catch (err) {
            console.error(err)
          }

          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          })
          res.end(JSON.stringify({ ...data, albums, artists, dislikeAlbums, dislikeArtists }))
        }).catch(err => {
          res.writeHead(500)
          res.end(err.message)
        })
        return
      }
      // 获取快照列表
      if (pathname === '/api/data/snapshots' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        const isAdminAuth = auth === global.lx.config['admin.password']
        const userParam = urlObj.searchParams.get('user')

        if (!userParam) {
          res.writeHead(400)
          res.end('Missing user param')
          return
        }

        // 鉴权逻辑
        let verifiedUser: string | null = null
        if (isAdminAuth) {
          verifiedUser = userParam
        } else if (userParam === 'default' || userParam === '_open') {
          verifiedUser = '_open'
        } else {
          verifiedUser = verifyUserAuth(req)
          if (!verifiedUser || verifiedUser !== userParam) {
            res.writeHead(403)
            res.end('Forbidden')
            return
          }
        }

        const userSpace = getUserSpace(verifiedUser)
        try {
          const list = await userSpace.listManage.getSnapshotList()
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          })
          res.end(JSON.stringify(list))
        } catch (err: any) {
          res.writeHead(500)
          res.end(err.message)
        }
        return
      }

      // 下载快照数据
      if (pathname === '/api/data/snapshot' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        const isAdminAuth = auth === global.lx.config['admin.password']
        const userParam = urlObj.searchParams.get('user')

        if (!userParam) {
          res.writeHead(400)
          res.end('Missing user param')
          return
        }

        let verifiedUser: string | null = null
        if (isAdminAuth) {
          verifiedUser = userParam
        } else if (userParam === 'default' || userParam === '_open') {
          verifiedUser = '_open'
        } else {
          verifiedUser = verifyUserAuth(req)
          if (!verifiedUser || verifiedUser !== userParam) {
            res.writeHead(403)
            res.end('Forbidden')
            return
          }
        }

        const userSpace = getUserSpace(verifiedUser)
        const id = urlObj.searchParams.get('id')
        if (!id) {
          res.writeHead(400)
          res.end('Missing id')
          return
        }
        try {
          const data = await userSpace.listManage.getSnapshot(id)
          if (!data) {
            res.writeHead(404)
            res.end('Not Found')
            return
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          })
          res.end(JSON.stringify(data))
        } catch (err: any) {
          res.writeHead(500)
          res.end(err.message)
        }
        return
      }

      // 恢复快照
      if (pathname === '/api/data/restore-snapshot' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        const isAdminAuth = auth === global.lx.config['admin.password']
        const userParam = urlObj.searchParams.get('user')

        if (!userParam) {
          res.writeHead(400)
          res.end('Missing user param')
          return
        }

        let verifiedUser: string | null = null
        if (isAdminAuth) {
          verifiedUser = userParam
        } else if (userParam === 'default' || userParam === '_open') {
          verifiedUser = '_open'
        } else {
          verifiedUser = verifyUserAuth(req)
          if (!verifiedUser || verifiedUser !== userParam) {
            res.writeHead(403)
            res.end('Forbidden')
            return
          }
        }

        const userSpace = getUserSpace(verifiedUser)
        try {
          const body = await readBody(req)
          const { id } = JSON.parse(body)
          if (!id) throw new Error('Missing id')

          await userSpace.listManage.restoreSnapshot(id)

          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true }))
        } catch (err: any) {
          res.writeHead(500)
          res.end(err.message)
        }
        return
      }

      // [新增] Batch Remove Songs from List (User Auth)
      if (pathname === '/api/music/user/list/remove' && req.method === 'POST') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: '需要用户认证' }))
          return
        }

        void readBody(req).then(async body => {
          try {
            const { listId, songIds } = JSON.parse(body)

            if (!listId || !Array.isArray(songIds)) {
              res.writeHead(400)
              res.end('参数错误:需要listId和songIds数组')
              return
            }

            console.log(`[用户接口] 批量删除请求: 用户=${username}, 列表=${listId}, 删除歌曲数=${songIds.length}`)
            console.log(`[用户接口] 待删除歌曲ID:`, songIds)

            const userSpace = getUserSpace(username)

            // Get list before deletion
            const listBefore = await userSpace.listManage.listDataManage.getListMusics(listId)
            console.log(`[用户接口] 删除前列表歌曲数: ${listBefore.length}`)

            // Remove songs from the list
            const affectedLists = await userSpace.listManage.listDataManage.listMusicRemove(listId, songIds)
            console.log(`[用户接口] 受影响的列表:`, affectedLists)

            // Get list after deletion  
            const listAfter = await userSpace.listManage.listDataManage.getListMusics(listId)
            console.log(`[用户接口] 删除后列表歌曲数: ${listAfter.length}`)

            // Create new snapshot to persist changes
            const newSnapshotKey = await userSpace.listManage.createSnapshot()
            console.log(`[用户接口] 批量删除成功,已创建新快照: ${newSnapshotKey}`)

            res.writeHead(200)
            res.end('删除成功')
          } catch (err: any) {
            console.error('[用户接口] 批量删除失败:', err)
            res.writeHead(500)
            res.end(err.message || '删除失败')
          }
        })
        return
      }

      // [新增] Reorder Songs in List (User Auth)
      if (pathname === '/api/music/user/list/reorder' && req.method === 'POST') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: '需要用户认证' }))
          return
        }

        void readBody(req).then(async body => {
          try {
            const { listId, orderedSongIds } = JSON.parse(body)

            if (!listId || !Array.isArray(orderedSongIds)) {
              res.writeHead(400)
              res.end('参数错误:需要listId和orderedSongIds数组')
              return
            }

            console.log(`[用户接口] 歌单重排请求: 用户=${username}, 列表=${listId}, 歌曲数=${orderedSongIds.length}`)

            const userSpace = getUserSpace(username)

            // Get current full song objects
            const currentList = await userSpace.listManage.listDataManage.getListMusics(listId)

            // Build ordered list from IDs, preserving song objects
            const songMap = new Map<string, LX.Music.MusicInfo>()
            for (const song of currentList) songMap.set(song.id, song)

            const reorderedList = orderedSongIds
              .map((id: string) => songMap.get(id))
              .filter(Boolean) as LX.Music.MusicInfo[]

            // Append any songs not in orderedSongIds (safety net)
            const orderedSet = new Set<string>(orderedSongIds)
            for (const song of currentList) {
              if (!orderedSet.has(song.id)) reorderedList.push(song)
            }

            await userSpace.listManage.listDataManage.listMusicOverwrite(listId, reorderedList)

            // Create new snapshot to persist changes
            const newSnapshotKey = await userSpace.listManage.createSnapshot()
            console.log(`[用户接口] 歌单重排成功,已创建新快照: ${newSnapshotKey}`)

            res.writeHead(200)
            res.end('重排成功')
          } catch (err: any) {
            console.error('[用户接口] 歌单重排失败:', err)
            res.writeHead(500)
            res.end(err.message || '重排失败')
          }
        })
        return
      }

      // [新增] Batch Add Songs to List (User Auth)
      if (pathname === '/api/music/user/list/add' && req.method === 'POST') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: '需要用户认证' }))
          return
        }

        void readBody(req).then(async body => {
          try {
            const { listId, musicInfos, location } = JSON.parse(body)

            if (!listId || !Array.isArray(musicInfos)) {
              res.writeHead(400)
              res.end('参数错误:需要listId和musicInfos数组')
              return
            }

            console.log(`[用户接口] 批量添加请求: 用户=${username}, 列表=${listId}, 添加歌曲数=${musicInfos.length}`)

            const userSpace = getUserSpace(username)

            // Add songs to the list
            const addMusicLocationType = location === 'top' || location === 'bottom'
              ? location
              : getUserConfig(username)['list.addMusicLocationType']
            await userSpace.listManage.listDataManage.listMusicAdd(listId, musicInfos, addMusicLocationType)

            // Create new snapshot to persist changes
            const newSnapshotKey = await userSpace.listManage.createSnapshot()
            console.log(`[用户接口] 批量添加成功,已创建新快照: ${newSnapshotKey}`)

            res.writeHead(200)
            res.end('添加成功')
          } catch (err: any) {
            console.error('[用户接口] 批量添加失败:', err)
            res.writeHead(500)
            res.end(err.message || '添加失败')
          }
        })
        return
      }



      // [新增] 删除快照 API
      if (pathname === '/api/data/delete-snapshot' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        const isAdminAuth = auth === global.lx.config['admin.password']
        const userParam = urlObj.searchParams.get('user')

        if (!userParam) {
          res.writeHead(400)
          res.end('Missing user param')
          return
        }

        let verifiedUser: string | null = null
        if (isAdminAuth) {
          verifiedUser = userParam
        } else if (userParam === 'default' || userParam === '_open') {
          verifiedUser = '_open'
        } else {
          verifiedUser = verifyUserAuth(req)
          if (!verifiedUser || verifiedUser !== userParam) {
            res.writeHead(403)
            res.end('Forbidden')
            return
          }
        }

        const userSpace = getUserSpace(verifiedUser)
        try {
          const body = await readBody(req)
          const { id } = JSON.parse(body)
          if (!id) throw new Error('Missing id')

          // 调用刚刚在 ListManage 中添加的方法
          await userSpace.listManage.removeSnapshot(id)

          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true }))
        } catch (err: any) {
          res.writeHead(500)
          res.end(err.message)
        }
        return
      }
      // [新增] 上传快照 API
      if (pathname === '/api/data/upload-snapshot' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        const isAdminAuth = auth === global.lx.config['admin.password']
        const userParam = urlObj.searchParams.get('user')
        const time = parseInt(urlObj.searchParams.get('time') || '0')
        const filename = urlObj.searchParams.get('filename')

        if (!userParam) {
          res.writeHead(400)
          res.end('Missing user param')
          return
        }

        let verifiedUser: string | null = null
        if (isAdminAuth) {
          verifiedUser = userParam
        } else if (userParam === 'default' || userParam === '_open') {
          verifiedUser = '_open'
        } else {
          verifiedUser = verifyUserAuth(req)
          if (!verifiedUser || verifiedUser !== userParam) {
            res.writeHead(403)
            res.end('Forbidden')
            return
          }
        }

        if (!filename) {
          res.writeHead(400)
          res.end('Missing filename param')
          return
        }

        const userSpace = getUserSpace(verifiedUser)

        try {
          const body = await readBody(req)
          let finalData = body

          // [核心兼容性修复] 检测是否为落雪音乐离线备份格式 (playList_v2)
          try {
            const jsonData = JSON.parse(body)
            if (jsonData && jsonData.type === 'playList_v2' && Array.isArray(jsonData.data)) {
              startupLog.info(`[Snapshot] Detected LX Music backup format for user ${verifiedUser}, converting back to internal format...`)

              // 寻找默认列表
              const defaultList = jsonData.data.find((l: any) => l.id === 'default')?.list || []
              // 寻找收藏列表
              const loveList = jsonData.data.find((l: any) => l.id === 'love')?.list || []
              // 其他所有列表均作为用户列表
              const userList = jsonData.data.filter((l: any) => l.id !== 'default' && l.id !== 'love')

              // 拼装为服务器内部快照格式
              const internalFormat = {
                defaultList,
                loveList,
                userList
              }

              // 压缩为单行 JSON 以节省磁盘空间并保持与原生快照一致的大小
              finalData = JSON.stringify(internalFormat)
              startupLog.info(`[Snapshot] Conversion complete for user ${verifiedUser}.`)
            }
          } catch (parseErr) {
            // 解析失败说明不是标准的 JSON 格式或已经是原始快照，保持原样即可
          }

          // 处理文件名：如果以 snapshot_ 开头，则去掉（因为 saveSnapshotWithTime 会自动加）
          // 如果不以 snapshot_ 开头，则保持原样（saveSnapshotWithTime 会自动加 snapshot_ 前缀）
          let name = filename
          if (name.startsWith('snapshot_')) {
            name = name.substring(9)
          }

          // 调用 ListManage 中的 saveSnapshotWithTime 方法
          await userSpace.listManage.saveSnapshotWithTime(name, finalData, time)

          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true }))
        } catch (err: any) {
          res.writeHead(500)
          res.end(err.message)
        }
        return
      }

      // [新增] User Login Verification
      if (pathname === '/api/user/verify' && req.method === 'POST') {
        void readBody(req).then(body => {
          try {
            const { username, password } = JSON.parse(body)
            if (!username || !password) {
              res.writeHead(400)
              res.end('Missing username or password')
              return
            }
            const user = global.lx.config.users.find(u => u.name === username && u.password === password)
            if (user) {
              loginLog.info(`User login success: ${username} from ${ip}`)
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: true }))
            } else {
              loginLog.warn(`User login failed: ${username} from ${ip}`)
              res.writeHead(401, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: 'Invalid credentials' }))
            }
          } catch (e) {
            res.writeHead(400)
            res.end('Bad Request')
          }
        })
        return
      }

      // [新增] 用户登录 - 颁发 Token（替代明文密码传输）
      if (pathname === '/api/user/login' && req.method === 'POST') {
        void readBody(req).then(body => {
          try {
            const { username, password } = JSON.parse(body)
            if (!username || !password) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: 'Missing username or password' }))
              return
            }
            const user = global.lx.config.users.find((u: any) => u.name === username && u.password === password)
            if (user) {
              const token = generateSessionId()
              addUserSession(token, username)
              loginLog.info(`User token issued: ${username} from ${ip}`)
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: true, token, username }))
            } else {
              loginLog.warn(`User login failed: ${username} from ${ip}`)
              res.writeHead(401, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: 'Invalid credentials' }))
            }
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Bad Request' }))
          }
        })
        return
      }

      // [新增] 用户登出 - 注销 Token
      if (pathname === '/api/user/logout' && req.method === 'POST') {
        const token = req.headers['x-user-token'] as string
        if (token) removeUserSession(token)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true }))
        return
      }

      // [新增] Token 有效性检查
      if (pathname === '/api/user/auth/verify' && req.method === 'GET') {
        const username = verifyUserAuth(req)
        const valid = !!username
        let enableCustomMusicDir = false
        let allowOperateCustomMusicDir = false
        let enableAutoDownload = false
        if (username) {
          const user = global.lx.config.users.find(u => u.name === username)
          // 全局总开关 user.enableCustomMusicDir 必须为 true，才读取用户自身配置
          const globalSwitch = !!global.lx.config['user.enableCustomMusicDir']
          if (user && globalSwitch) {
            enableCustomMusicDir = !!user.enableCustomMusicDir
            allowOperateCustomMusicDir = !!user.allowOperateCustomMusicDir
          }
          if (user) {
            enableAutoDownload = !!user.enableAutoDownload
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ valid, username: username || null, enableCustomMusicDir, allowOperateCustomMusicDir, enableAutoDownload }))
        return
      }

      // [新增] Get User List (User Auth)
      // [新增] Get User List (User Auth)
      if (pathname === '/api/user/list' && req.method === 'GET') {
        const targetUserParam = urlObj.searchParams.get('user')
        const reqUsername = (req.headers['x-user-name'] as string) || targetUserParam || ''
        const auth = req.headers['x-frontend-auth']
        const isAdmin = !!(auth && auth === global.lx.config['admin.password'])
        const verified = verifyUserAuth(req)
        const canAccessOpen = !!global.lx.config['user.enablePublicFavorites'] && (
          global.lx.config['user.enablePublicNonAdminAccess'] || isAdmin || !!verified
        )
        const requested = targetUserParam === '_open' ? '_open' : reqUsername
        const username = resolveCollectionUser(requested, verified, isAdmin, canAccessOpen, false)

        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        const userSpace = getUserSpace(username)
        void userSpace.listManage.getListData().then(data => {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          })
          res.end(JSON.stringify(data))
        }).catch(err => {
          res.writeHead(500)
          res.end(err.message)
        })
        return
      }

      // [新增] Update User List (User Auth) - Full Restore/Overwrite
      if (pathname === '/api/user/list' && req.method === 'POST') {
        const targetUserParam = urlObj.searchParams.get('user')
        const reqUsername = (req.headers['x-user-name'] as string) || targetUserParam || ''
        const auth = req.headers['x-frontend-auth']
        const isAdmin = !!(auth && auth === global.lx.config['admin.password'])
        const verified = verifyUserAuth(req)
        const canAccessOpen = !!global.lx.config['user.enablePublicFavorites'] && (
          global.lx.config['user.enablePublicNonAdminAccess'] || isAdmin || !!verified
        )
        const requested = targetUserParam === '_open' ? '_open' : reqUsername
        const username = resolveCollectionUser(requested, verified, isAdmin, canAccessOpen, true)


        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        void readBody(req).then(async body => {
          try {
            const listData = JSON.parse(body)
            const userSpace = getUserSpace(username!)
            // Restore ensures consistency with the provided snapshot
            await userSpace.listManage.listDataManage.restore(listData)
            // Create a snapshot after update
            await userSpace.listManage.createSnapshot()

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (err: any) {
            res.writeHead(500)
            res.end(err.message)
          }
        })
        return
      }

      // [新增] 用户 Library API — 收藏歌手 & 收藏专辑
      const getLibUsername = (req: any): string | null => {
        const url = new URL(req.url || '', 'http://localhost')
        const userParam = url.searchParams.get('user') || ''
        const reqUsername = (req.headers['x-user-name'] as string) || userParam
        const auth = req.headers['x-frontend-auth']
        const isAdmin = !!(auth && auth === global.lx.config['admin.password'])

        const verified = verifyUserAuth(req)
        const canAccessOpen = !!global.lx.config['user.enablePublicFavorites'] && (
          global.lx.config['user.enablePublicNonAdminAccess'] || isAdmin || !!verified
        )
        const requested = userParam === '_open' ? '_open' : reqUsername
        return resolveCollectionUser(requested, verified, isAdmin, canAccessOpen, req.method !== 'GET')
      }

      // GET /api/user/library/artists  — 读取收藏歌手列表（自动补全缺失头像 picUrl）
      if (pathname === '/api/user/library/artists' && req.method === 'GET') {
        const username = getLibUsername(req)
        if (!username) { res.writeHead(401); res.end('Unauthorized'); return }
        const userDirname = getUserDirname(username)
        const libDir = path.join(global.lx.userPath, userDirname, 'library')
        if (!fs.existsSync(libDir)) fs.mkdirSync(libDir, { recursive: true })
        const filePath = path.join(libDir, 'artists.json')
        try {
          if (!fs.existsSync(filePath)) {
            res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('[]'); return
          }
          let arr: any[] = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
          if (!Array.isArray(arr)) arr = []
          // [修复] 对没有可用 picUrl 的歌手，实时从音源拉取头像并补全（带内存缓存，单条失败不影响整体）
          // [稳健] 进程级共享并发队列与 In-flight Promise 复用，避免多请求并发/重复击穿音源接口
          const needFetch = arr.filter((a: any) => a && a.id != null && a.source &&
            !(a.picUrl && /^https?:\/\//.test(String(a.picUrl))))
          let changed = false
          if (needFetch.length) {
            await Promise.all(needFetch.map(async (a: any) => {
              try {
                const pic = await fetchArtistPicShared(a.source, a.id)
                if (pic) { a.picUrl = pic; changed = true }
              } catch (e) { /* 忽略单个歌手的拉取失败 */ }
            }))
            // 将补全后的 picUrl 持久化回文件：每个歌手最多实时查一次，之后永久生效（重启也不再查询）
            if (changed) {
              try { fs.writeFileSync(filePath, JSON.stringify(arr, null, 2), 'utf-8') } catch { /* ignore */ }
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(arr))
        } catch (e: any) { res.writeHead(500); res.end(e.message) }
        return
      }

      // POST /api/user/library/artists  — 完整覆盖写入收藏歌手列表
      if (pathname === '/api/user/library/artists' && req.method === 'POST') {
        const username = getLibUsername(req)
        if (!username) { res.writeHead(401); res.end('Unauthorized'); return }
        void readBody(req).then(body => {
          try {
            const parsed = JSON.parse(body)
            if (!Array.isArray(parsed)) throw new Error('Expected an array')
            const userDirname = getUserDirname(username)
            const libDir = path.join(global.lx.userPath, userDirname, 'library')
            if (!fs.existsSync(libDir)) fs.mkdirSync(libDir, { recursive: true })
            const filePath = path.join(libDir, 'artists.json')
            // 反向同步：对比旧数据计算增量，回写 Subsonic 星标
            let oldArr: any[] = []
            try { if (fs.existsSync(filePath)) oldArr = JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { /* ignore */ }
            const keyOf = (x: any) => `${x.source}::${String(x.id)}`
            const oldKeys = new Set(oldArr.map(keyOf))
            const newKeys = new Set(parsed.map(keyOf))
            const added = parsed.filter((x: any) => !oldKeys.has(keyOf(x)))
            const removed = oldArr.filter((x: any) => !newKeys.has(keyOf(x)))
            fs.writeFileSync(filePath, JSON.stringify(parsed, null, 2), 'utf-8')

            // [Mutual Exclusivity] Remove newly liked artists from the dislike list
            const dislikeLibDir = path.join(global.lx.userPath, userDirname, 'dislike', 'library')
            const dislikeFilePath = path.join(dislikeLibDir, 'artists.json')
            if (added.length > 0 && fs.existsSync(dislikeFilePath)) {
              try {
                let dislikeArr: any[] = JSON.parse(fs.readFileSync(dislikeFilePath, 'utf8'))
                if (Array.isArray(dislikeArr)) {
                  const addedKeys = new Set(added.map(keyOf))
                  const newDislikeArr = dislikeArr.filter(x => !addedKeys.has(keyOf(x)))
                  if (newDislikeArr.length !== dislikeArr.length) {
                    fs.writeFileSync(dislikeFilePath, JSON.stringify(newDislikeArr, null, 2), 'utf-8')
                  }
                }
              } catch { /* ignore */ }
            }


            try {
              const { syncNativeLibraryToSubsonic } = require('./subsonic')
              syncNativeLibraryToSubsonic(username, 'artists',
                added.map((a: any) => ({ id: String(a.id), source: a.source, name: a.name })),
                removed.map((a: any) => ({ id: String(a.id), source: a.source, name: a.name })))
            } catch (e: any) { console.error('[音乐库] 反向同步 Subsonic 星标失败:', e) }
            res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: true }))
          } catch (e: any) { res.writeHead(400); res.end(e.message) }
        })
        return
      }

      // GET /api/user/library/albums  — 读取收藏专辑列表
      if (pathname === '/api/user/library/albums' && req.method === 'GET') {
        const username = getLibUsername(req)
        if (!username) { res.writeHead(401); res.end('Unauthorized'); return }
        const userDirname = getUserDirname(username)
        const libDir = path.join(global.lx.userPath, userDirname, 'library')
        if (!fs.existsSync(libDir)) fs.mkdirSync(libDir, { recursive: true })
        const filePath = path.join(libDir, 'albums.json')
        try {
          if (!fs.existsSync(filePath)) {
            res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('[]'); return
          }
          let arr: any[] = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
          if (!Array.isArray(arr)) arr = []
          // [修复] 对没有可用 picUrl 的专辑，实时从音源拉取封面并补全（best-effort，带内存缓存，单条失败不影响整体）
          // [稳健] 进程级共享并发队列与 In-flight Promise 复用，避免多请求并发/重复击穿音源接口
          const needFetch = arr.filter((a: any) => a && a.id != null && a.source &&
            !(a.picUrl && /^https?:\/\//.test(String(a.picUrl))))
          let changed = false
          if (needFetch.length) {
            await Promise.all(needFetch.map(async (a: any) => {
              try {
                const pic = await fetchAlbumPicShared(a.source, a.id)
                if (pic) { a.picUrl = pic; changed = true }
              } catch (e) { /* 忽略单个专辑的拉取失败 */ }
            }))
            // 将补全后的 picUrl 持久化回文件：每个专辑最多实时查一次，之后永久生效（重启也不再查询）
            if (changed) {
              try { fs.writeFileSync(filePath, JSON.stringify(arr, null, 2), 'utf-8') } catch { /* ignore */ }
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(arr))
        } catch (e: any) { res.writeHead(500); res.end(e.message) }
        return
      }

      // POST /api/user/library/albums  — 完整覆盖写入收藏专辑列表
      if (pathname === '/api/user/library/albums' && req.method === 'POST') {
        const username = getLibUsername(req)
        if (!username) { res.writeHead(401); res.end('Unauthorized'); return }
        void readBody(req).then(body => {
          try {
            const parsed = JSON.parse(body)
            if (!Array.isArray(parsed)) throw new Error('Expected an array')
            const userDirname = getUserDirname(username)
            const libDir = path.join(global.lx.userPath, userDirname, 'library')
            if (!fs.existsSync(libDir)) fs.mkdirSync(libDir, { recursive: true })
            const filePath = path.join(libDir, 'albums.json')
            // 反向同步：对比旧数据计算增量，回写 Subsonic 星标
            let oldArr: any[] = []
            try { if (fs.existsSync(filePath)) oldArr = JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { /* ignore */ }
            const keyOf = (x: any) => `${x.source}::${String(x.id)}`
            const oldKeys = new Set(oldArr.map(keyOf))
            const newKeys = new Set(parsed.map(keyOf))
            const added = parsed.filter((x: any) => !oldKeys.has(keyOf(x)))
            const removed = oldArr.filter((x: any) => !newKeys.has(keyOf(x)))
            fs.writeFileSync(filePath, JSON.stringify(parsed, null, 2), 'utf-8')

            // [Mutual Exclusivity] Remove newly liked albums from the dislike list
            const dislikeLibDir = path.join(global.lx.userPath, userDirname, 'dislike', 'library')
            const dislikeFilePath = path.join(dislikeLibDir, 'albums.json')
            if (added.length > 0 && fs.existsSync(dislikeFilePath)) {
              try {
                let dislikeArr: any[] = JSON.parse(fs.readFileSync(dislikeFilePath, 'utf8'))
                if (Array.isArray(dislikeArr)) {
                  const addedKeys = new Set(added.map(keyOf))
                  const newDislikeArr = dislikeArr.filter(x => !addedKeys.has(keyOf(x)))
                  if (newDislikeArr.length !== dislikeArr.length) {
                    fs.writeFileSync(dislikeFilePath, JSON.stringify(newDislikeArr, null, 2), 'utf-8')
                  }
                }
              } catch { /* ignore */ }
            }

            try {
              const { syncNativeLibraryToSubsonic } = require('./subsonic')
              syncNativeLibraryToSubsonic(username, 'albums',
                added.map((a: any) => ({ id: String(a.id), source: a.source, name: a.name })),
                removed.map((a: any) => ({ id: String(a.id), source: a.source, name: a.name })))
            } catch (e: any) { console.error('[音乐库] 反向同步 Subsonic 星标失败:', e) }
            res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: true }))
          } catch (e: any) { res.writeHead(400); res.end(e.message) }
        })
        return
      }

      // --- DISLIKE LIBRARY ENDPOINTS ---

      // GET /api/user/dislike/library/artists
      if (pathname === '/api/user/dislike/library/artists' && req.method === 'GET') {
        const username = getLibUsername(req)
        if (!username) { res.writeHead(401); res.end('Unauthorized'); return }
        const userDirname = getUserDirname(username)
        const libDir = path.join(global.lx.userPath, userDirname, 'dislike', 'library')
        if (!fs.existsSync(libDir)) fs.mkdirSync(libDir, { recursive: true })
        const filePath = path.join(libDir, 'artists.json')
        try {
          if (!fs.existsSync(filePath)) {
            res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('[]'); return
          }
          let arr: any[] = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
          if (!Array.isArray(arr)) arr = []
          res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(arr))
        } catch (e: any) { res.writeHead(500); res.end(e.message) }
        return
      }

      // POST /api/user/dislike/library/artists
      if (pathname === '/api/user/dislike/library/artists' && req.method === 'POST') {
        const username = getLibUsername(req)
        if (!username) { res.writeHead(401); res.end('Unauthorized'); return }
        void readBody(req).then(async (body) => {
          try {
            const parsed = JSON.parse(body)
            if (!Array.isArray(parsed)) throw new Error('Expected an array')
            const userDirname = getUserDirname(username)
            const libDir = path.join(global.lx.userPath, userDirname, 'dislike', 'library')
            if (!fs.existsSync(libDir)) fs.mkdirSync(libDir, { recursive: true })
            const filePath = path.join(libDir, 'artists.json')

            // Add dislikeRule if missing
            parsed.forEach((x: any) => {
              if (!x.dislikeRule) x.dislikeRule = `@${String(x.name)}`
            })

            let oldArr: any[] = []
            try { if (fs.existsSync(filePath)) oldArr = JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { /* ignore */ }
            const keyOf = (x: any) => `${x.source}::${String(x.id)}`
            const oldKeys = new Set(oldArr.map(keyOf))
            const newKeys = new Set(parsed.map(keyOf))
            const added = parsed.filter((x: any) => !oldKeys.has(keyOf(x)))
            const removed = oldArr.filter((x: any) => !newKeys.has(keyOf(x)))

            fs.writeFileSync(filePath, JSON.stringify(parsed, null, 2), 'utf-8')

            // [Mutual Exclusivity] Remove newly disliked artists from the liked list
            const likeLibDir = path.join(global.lx.userPath, userDirname, 'library')
            const likeFilePath = path.join(likeLibDir, 'artists.json')
            if (added.length > 0 && fs.existsSync(likeFilePath)) {
              try {
                let likeArr: any[] = JSON.parse(fs.readFileSync(likeFilePath, 'utf8'))
                if (Array.isArray(likeArr)) {
                  const addedKeys = new Set(added.map(keyOf))
                  const newLikeArr = likeArr.filter(x => !addedKeys.has(keyOf(x)))
                  if (newLikeArr.length !== likeArr.length) {
                    fs.writeFileSync(likeFilePath, JSON.stringify(newLikeArr, null, 2), 'utf-8')
                  }
                }
              } catch { /* ignore */ }
            }

            const { invalidateDislikeCache } = require('./utils/dislikeCache')
            invalidateDislikeCache(username)

            res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: true }))
          } catch (e: any) { res.writeHead(400); res.end(e.message) }
        })
        return
      }

      // GET /api/user/dislike/library/albums
      if (pathname === '/api/user/dislike/library/albums' && req.method === 'GET') {
        const username = getLibUsername(req)
        if (!username) { res.writeHead(401); res.end('Unauthorized'); return }
        const userDirname = getUserDirname(username)
        const libDir = path.join(global.lx.userPath, userDirname, 'dislike', 'library')
        if (!fs.existsSync(libDir)) fs.mkdirSync(libDir, { recursive: true })
        const filePath = path.join(libDir, 'albums.json')
        try {
          if (!fs.existsSync(filePath)) {
            res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('[]'); return
          }
          let arr: any[] = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
          if (!Array.isArray(arr)) arr = []
          res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(arr))
        } catch (e: any) { res.writeHead(500); res.end(e.message) }
        return
      }

      // POST /api/user/dislike/library/albums
      if (pathname === '/api/user/dislike/library/albums' && req.method === 'POST') {
        const username = getLibUsername(req)
        if (!username) { res.writeHead(401); res.end('Unauthorized'); return }
        void readBody(req).then(async (body) => {
          try {
            const parsed = JSON.parse(body)
            if (!Array.isArray(parsed)) throw new Error('Expected an array')
            const userDirname = getUserDirname(username)
            const libDir = path.join(global.lx.userPath, userDirname, 'dislike', 'library')
            if (!fs.existsSync(libDir)) fs.mkdirSync(libDir, { recursive: true })
            const filePath = path.join(libDir, 'albums.json')

            // Add dislikeRule if missing
            parsed.forEach((x: any) => {
              if (!x.dislikeRule) x.dislikeRule = `!${String(x.name)}@${String(x.artistName || '')}`
            })

            let oldArr: any[] = []
            try { if (fs.existsSync(filePath)) oldArr = JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { /* ignore */ }
            const keyOf = (x: any) => `${x.source}::${String(x.id)}`
            const oldKeys = new Set(oldArr.map(keyOf))
            const newKeys = new Set(parsed.map(keyOf))
            const added = parsed.filter((x: any) => !oldKeys.has(keyOf(x)))
            const removed = oldArr.filter((x: any) => !newKeys.has(keyOf(x)))

            fs.writeFileSync(filePath, JSON.stringify(parsed, null, 2), 'utf-8')

            // [Mutual Exclusivity] Remove newly disliked albums from the liked list
            const likeLibDir = path.join(global.lx.userPath, userDirname, 'library')
            const likeFilePath = path.join(likeLibDir, 'albums.json')
            if (added.length > 0 && fs.existsSync(likeFilePath)) {
              try {
                let likeArr: any[] = JSON.parse(fs.readFileSync(likeFilePath, 'utf8'))
                if (Array.isArray(likeArr)) {
                  const addedKeys = new Set(added.map(keyOf))
                  const newLikeArr = likeArr.filter(x => !addedKeys.has(keyOf(x)))
                  if (newLikeArr.length !== likeArr.length) {
                    fs.writeFileSync(likeFilePath, JSON.stringify(newLikeArr, null, 2), 'utf-8')
                  }
                }
              } catch { /* ignore */ }
            }

            const { invalidateDislikeCache } = require('./utils/dislikeCache')
            invalidateDislikeCache(username)

            res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: true }))
          } catch (e: any) { res.writeHead(400); res.end(e.message) }
        })
        return
      }

      // ─── 同步下载 API ─────────────────────────────────────────────────────
      // GET /api/user/sync-download/status  查询当前用户同步下载配置 + 歌单列表 + 进度
      if (pathname === '/api/user/sync-download/status' && req.method === 'GET') {
        const reqUsername = req.headers['x-user-name'] as string
        const isPublic = !reqUsername || reqUsername === 'default' || reqUsername === '_open'
        let username: string | null = null
        if (isPublic) {
          username = '_open'
        } else {
          username = verifyUserAuth(req)
        }
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        try {
          const userSpace = getUserSpace(username)
          const listData = await userSpace.listManage.getListData()
          const syncData = getSyncDownloadData(username)
          const progress = getUserSyncProgress(username)
          // 检查是否开启了自动更新网络歌单
          const settingsPath = path.join(userSpace.dataManage.userDir, File.userSettingsJSON)
          let autoUpdateNetworkList = false
          if (fs.existsSync(settingsPath)) {
            try { autoUpdateNetworkList = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')).autoUpdateNetworkList === true } catch { }
          }
          // 获取调度器网络歌单任务状态，以便提供准确的下次触发时间
          const taskStatus = scheduler.getSchedulerStatus()
          const networkTask = taskStatus.find(t => t.id === 'network_list_autocheck')
          const nextSyncTime = (autoUpdateNetworkList && networkTask?.enabled) ? (networkTask.nextRunTime || null) : null

          const getSongCoverUrl = (song: any): string => {
            if (!song) return ''
            return song.img ||
              song.pic ||
              song.picUrl ||
              song.meta?.picUrl ||
              song.meta?.pic ||
              song.meta?.albumPic ||
              song.meta?.cover ||
              song.album?.picUrl ||
              song.album?.pic ||
              song.album?.img ||
              song.otherSource?.meta?.picUrl ||
              ''
          }

          const playlists = (listData?.userList ?? []).map((l: any) => {
            let cover = l.Album || l.album || l.cover || l.pic || l.picUrl || ''
            if (!cover && Array.isArray(l.list) && l.list.length > 0) {
              for (const song of l.list) {
                const sCover = getSongCoverUrl(song)
                if (sCover) {
                  cover = sCover
                  break
                }
              }
            }
            return {
              id: l.id,
              name: l.name,
              cover: cover || null,
              source: l.source || null,
              songCount: Array.isArray(l.list) ? l.list.length : 0,
              isNetwork: !!l.sourceListId,
              syncConfig: syncData.playlists[l.id] ?? { enabled: false, lastSyncTime: null, failedSongs: [] },
            }
          })
          const storageLocation = getUserSyncStorageLocation(username)
          // 检查该用户是否启用了自定义音乐目录
          const globalCustSwitch = !!global.lx.config['user.enableCustomMusicDir']
          const userCustCfg = global.lx.config.users?.find((u: any) => u.name === username)
          const hasCustomDir = globalCustSwitch && !!userCustCfg?.enableCustomMusicDir && !!userCustCfg?.customMusicDir
          const availableLocations: string[] = ['root', 'data']
          if (hasCustomDir) availableLocations.push('custom')

          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            success: true,
            data: {
              autoUpdateNetworkList,
              nextSyncTime,
              storageLocation,
              availableLocations,
              syncDownload: {
                enabled: syncData.enabled,
                preferredQuality: syncData.preferredQuality || '320k',
                downloadLyric: syncData.downloadLyric !== false, // 默认 true
                embedLyric: syncData.embedLyric !== false,       // 默认 true
                lastSyncTime: syncData.lastSyncTime,
                lastSyncResult: syncData.lastSyncResult,
              },
              playlists,
              progress,
            }
          }))
        } catch (e: any) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, message: e.message })) }
        return
      }

      // PUT /api/user/sync-download/settings  保存同步下载配置
      if (pathname === '/api/user/sync-download/settings' && req.method === 'PUT') {
        const reqUsername = req.headers['x-user-name'] as string
        const isPublic = !reqUsername || reqUsername === 'default' || reqUsername === '_open'
        let username: string | null = null
        if (isPublic) {
          if (global.lx.config['user.enablePublicRestriction']) {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
              res.writeHead(403, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: '权限不足：公共用户受限模式下需要管理员权限' }))
              return
            }
          }
          username = '_open'
        } else {
          username = verifyUserAuth(req)
        }
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const payload = JSON.parse(body)
            const syncData = getSyncDownloadData(username!)
            if (typeof payload.enabled === 'boolean') syncData.enabled = payload.enabled
            if (typeof payload.preferredQuality === 'string' && ['128k', '320k', 'flac', 'flac24bit'].includes(payload.preferredQuality)) {
              syncData.preferredQuality = payload.preferredQuality
            }
            if (typeof payload.downloadLyric === 'boolean') syncData.downloadLyric = payload.downloadLyric
            if (typeof payload.embedLyric === 'boolean') syncData.embedLyric = payload.embedLyric
            if (payload.playlists && typeof payload.playlists === 'object') {
              for (const [id, cfg] of Object.entries(payload.playlists) as any) {
                if (!syncData.playlists[id]) {
                  syncData.playlists[id] = { enabled: false, lastSyncTime: null, failedSongs: [] }
                }
                if (typeof cfg.enabled === 'boolean') syncData.playlists[id].enabled = cfg.enabled
              }
            }
            saveSyncDownloadData(username!, syncData)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (e: any) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, message: e.message })) }
        })
        return
      }

      // POST /api/user/sync-download/trigger  手动触发同步
      if (pathname === '/api/user/sync-download/trigger' && req.method === 'POST') {
        const reqUsername = req.headers['x-user-name'] as string
        const isPublic = !reqUsername || reqUsername === 'default' || reqUsername === '_open'
        let username: string | null = null
        if (isPublic) {
          if (global.lx.config['user.enablePublicRestriction']) {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
              res.writeHead(403, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: '权限不足：公共用户受限模式下需要管理员权限' }))
              return
            }
          }
          username = '_open'
        } else {
          username = verifyUserAuth(req)
        }
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        try {
          const targetPlId = urlObj.searchParams.get('playlistId') || undefined
          const result = await triggerUserSync(username, targetPlId)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, ...result }))
        } catch (e: any) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, message: e.message })) }
        return
      }

      // POST /api/user/sync-download/cancel  取消/暂停当前同步
      if ((pathname === '/api/user/sync-download/cancel' || pathname === '/api/user/sync-download/pause') && req.method === 'POST') {
        const reqUsername = req.headers['x-user-name'] as string
        const isPublic = !reqUsername || reqUsername === 'default' || reqUsername === '_open'
        let username: string | null = null
        if (isPublic) {
          username = '_open'
        } else {
          username = verifyUserAuth(req)
        }
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const cancelled = cancelUserSync(username)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, cancelled, message: cancelled ? '已暂停同步' : '当前无正在进行的同步' }))
        return
      }

      // GET /api/user/sync-download/progress  轮询实时进度
      if (pathname === '/api/user/sync-download/progress' && req.method === 'GET') {
        const reqUsername = req.headers['x-user-name'] as string
        const isPublic = !reqUsername || reqUsername === 'default' || reqUsername === '_open'
        let username: string | null = null
        if (isPublic) {
          username = '_open'
        } else {
          username = verifyUserAuth(req)
        }
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: getUserSyncProgress(username) }))
        return
      }

      // POST /api/user/sync-download/migrate-storage  迁移存储位置
      if (pathname === '/api/user/sync-download/migrate-storage' && req.method === 'POST') {
        const reqUsername = req.headers['x-user-name'] as string
        const isPublic = !reqUsername || reqUsername === 'default' || reqUsername === '_open'
        let username: string | null = null
        if (isPublic) {
          username = '_open'
        } else {
          username = verifyUserAuth(req)
        }
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const { newLocation } = JSON.parse(body)
            if (!['root', 'data', 'custom'].includes(newLocation)) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: '无效的存储位置，仅支持 root / data / custom' }))
              return
            }
            // 同步运行中不允许切换
            if (isUserSyncRunning(username!)) {
              res.writeHead(409, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: '同步任务正在运行中，请先暂停同步再切换存储位置' }))
              return
            }
            // 如果选择 custom，验证该用户有自定义目录配置
            if (newLocation === 'custom') {
              const globalCustSwitch = !!global.lx.config['user.enableCustomMusicDir']
              const userCustCfg = global.lx.config.users?.find((u: any) => u.name === username)
              const hasCustomDir = globalCustSwitch && !!userCustCfg?.enableCustomMusicDir && !!userCustCfg?.customMusicDir
              if (!hasCustomDir) {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: '该用户未配置自定义音乐目录' }))
                return
              }
            }

            let migrateResult: { moved: number; skipped: number; errors: number; message: string }

            // migrateSyncStorage 已支持全部三种方向（root↔data、root/data↔custom）
            migrateResult = await migrateSyncStorage(username!, newLocation as 'root' | 'data' | 'custom')

            // 保存新 storageLocation 到 data.json
            const syncData = getSyncDownloadData(username!)
            syncData.storageLocation = newLocation as 'root' | 'data' | 'custom'
            saveSyncDownloadData(username!, syncData)

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, ...migrateResult }))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e.message }))
          }
        })
        return
      }
      // ─────────────────────────────────────────────────────────────────────


      // [新增] Get User Settings (User Auth)
      if (pathname === '/api/user/settings' && req.method === 'GET') {
        const reqUsername = req.headers['x-user-name'] as string
        const isPublic = !reqUsername || reqUsername === 'default'
        let resolvedUsername: string | null = null

        if (isPublic && global.lx.config['user.enablePublicRestriction']) {
          resolvedUsername = '_open' // 公开受限用户允许访问 _open 空间
        } else {
          resolvedUsername = verifyUserAuth(req)
          if (!resolvedUsername) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
        }

        const userSpace = getUserSpace(resolvedUsername)
        const settingsPath = path.join(userSpace.dataManage.userDir, File.userSettingsJSON)

        if (fs.existsSync(settingsPath)) {
          const settingsData = fs.readFileSync(settingsPath, 'utf8')
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(settingsData)
        } else {
          // Return empty object instead of 404 to avoid console error on fresh installs
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end('{}')
        }
        return
      }

      // [喜好电台-阶段2] 用户画像多端同步（仅登录用户）
      if (pathname === '/api/user/preference-profile') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(getPreferenceProfile(username)))
          return
        }
        if (req.method === 'POST') {
          void readBody(req).then(body => {
            try {
              const profile = setPreferenceProfile(username, JSON.parse(body))
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify(profile))
            } catch (e: any) {
              console.error('[喜好电台] 保存用户画像失败:', e)
              if (!res.headersSent) {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: 'Invalid profile' }))
              }
            }
          }).catch((e: any) => {
            // readBody 自身失败（客户端中断/socket error）：兜底响应，避免请求挂死或未处理拒绝
            console.error('[喜好电台] 读取画像请求体失败:', e)
            if (!res.headersSent) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: 'Bad request' }))
            }
          })
          return
        }
        res.writeHead(405); res.end('Method Not Allowed'); return
      }

      // [新增] Update User Settings (User Auth)
      if (pathname === '/api/user/settings' && req.method === 'POST') {
        const reqUsername = req.headers['x-user-name'] as string
        const isPublic = !reqUsername || reqUsername === 'default'
        let resolvedUsername: string | null = null

        if (isPublic) {
          // 公开用户：若开启了限制，需要管理员密码
          if (global.lx.config['user.enablePublicRestriction']) {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
              res.writeHead(403, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: '权限不足：公共用户保存设置受限，请先验证管理员身份。' }))
              return
            }
          }
          resolvedUsername = '_open'
        } else {
          resolvedUsername = verifyUserAuth(req)
          if (!resolvedUsername) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
        }

        void readBody(req).then(body => {
          try {
            const userSpace = getUserSpace(resolvedUsername!)
            const settingsPath = path.join(userSpace.dataManage.userDir, File.userSettingsJSON)

            let settings = JSON.parse(body)

            // [核心逻辑] 如果是受限的公开用户，仅允许保存特定的 3 项设置
            if (resolvedUsername === '_open' && global.lx.config['user.enablePublicRestriction']) {
              const restrictedSettings: any = {}
              const allowedKeys = ['enableServerCache', 'enableServerLyricCache', 'serverCacheLocation', 'serverCacheNamingPattern', 'downloadConcurrency', 'enableRemaster', 'preferredQuality', 'enableOnlyDownloadMode', 'enablePublicSources', 'embedLyricToFile', 'preferServerCache']
              allowedKeys.forEach(key => {
                if (settings[key] !== undefined) restrictedSettings[key] = settings[key]
              })
              settings = restrictedSettings
            }

            fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8')

            if (settings.serverCacheLocation !== undefined) {
              fileCache.setUserCacheLocation(resolvedUsername!, settings.serverCacheLocation)
            }
            if (settings.serverCacheNamingPattern !== undefined) {
              fileCache.setUserNamingPattern(resolvedUsername!, settings.serverCacheNamingPattern)
            }

            // 如果更新了网络歌单自动检测设置，同步更新后台任务调度器
            if (settings.networkListAutoCheckInterval !== undefined || settings.autoUpdateNetworkList !== undefined) {
              const taskConfig: { intervalMs?: number; enabled?: boolean } = {}
              if (settings.networkListAutoCheckInterval !== undefined) {
                const ms = scheduler.parseIntervalMs(settings.networkListAutoCheckInterval)
                if (ms) taskConfig.intervalMs = ms
              }
              if (settings.autoUpdateNetworkList !== undefined) {
                taskConfig.enabled = !!settings.autoUpdateNetworkList
              }
              scheduler.updateTaskConfig('network_list_autocheck', taskConfig)
            }

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (err: any) {
            res.writeHead(400)
            res.end('Invalid JSON data')
          }
        })
        return
      }

      // [核心路由记录] Token 管理相关 API
      // 1. 获取/更新 Token 配置 (开启状态及列表)
      if (pathname === '/api/user/token/config') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        if (req.method === 'GET') {
          const config = getUserTokenConfig(username)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            success: true,
            config: {
              enabled: config.enabled,
              tokens: config.tokens
            }
          }))
        } else if (req.method === 'POST') {
          void readBody(req).then(body => {
            try {
              const { enabled } = JSON.parse(body)
              const config = getUserTokenConfig(username)
              const newEnabled = !!enabled

              // 只有状态发生物理改变（从 True 到 False 或反之）时才处理
              if (config.enabled !== newEnabled) {
                config.enabled = newEnabled
                saveUserTokenConfig(username, config) // 这里内部会自动更新内存缓存逻辑
                tokenLog.info(`User ${username} ${newEnabled ? 'enabled' : 'disabled'} persistent token auth`)
              }

              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: true }))
            } catch (e) {
              res.writeHead(400)
              res.end('Invalid Body')
            }
          })
        }
        return
      }

      // 3. 生成新 Token
      if (pathname === '/api/user/token/add' && req.method === 'POST') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        void readBody(req).then(body => {
          try {
            const { name, expireDays, expiresAt } = JSON.parse(body)
            const config = getUserTokenConfig(username)
            const newTokenValue = `lx_tk_${crypto.randomBytes(16).toString('hex')}`
            const newToken: UserToken = {
              name: name || '未命名 Token',
              token: newTokenValue,
              createdAt: Date.now(),
              expiresAt: (expiresAt !== undefined && expiresAt !== null) ? expiresAt : (expireDays ? Date.now() + (expireDays * 24 * 60 * 60 * 1000) : null),
              lastUsed: undefined
            }
            config.tokens.push(newToken)
            saveUserTokenConfig(username, config)
            tokenLog.info(`User ${username} generated a new token: ${name}`)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, token: newTokenValue }))
          } catch (e: any) {
            res.writeHead(400)
            res.end(e.message)
          }
        })
        return
      }

      // 3. 删除 Token
      if (pathname === '/api/user/token/remove' && req.method === 'POST') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        void readBody(req).then(body => {
          try {
            const { token, tokenMasked } = JSON.parse(body)
            // 优先使用完整 Token 删除，兼容旧的 tokenMasked
            const target = token || tokenMasked
            if (!target) {
              res.writeHead(400)
              res.end('Missing token identifier')
              return
            }

            const config = getUserTokenConfig(username)
            const initialCount = config.tokens.length

            config.tokens = config.tokens.filter(t => {
              if (target.startsWith('lx_tk_')) {
                return t.token !== target
              }
              // 回退：使用脱敏串匹配
              const m = `${t.token.slice(0, 6)}...${t.token.slice(-4)}`
              return m !== target
            })

            if (config.tokens.length !== initialCount) {
              saveUserTokenConfig(username, config)
              tokenLog.info(`User ${username} removed a token identifier: ${target.length > 20 ? target.slice(0, 10) + '...' : target}`)
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: true }))
            } else {
              // 注意：这里返回 404 表明没找到，前端会显示删除失败
              res.writeHead(404, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: 'Token not found' }))
            }
          } catch (e: any) {
            res.writeHead(400)
            res.end(e.message)
          }
        })
        return
      }

      // 4. 更新 Token 信息 (名称/有效期)
      if (pathname === '/api/user/token/update' && req.method === 'POST') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        void readBody(req).then(body => {
          try {
            const { tokenMasked, name, expireDays, expiresAt } = JSON.parse(body)
            const config = getUserTokenConfig(username)
            const tokenItem = config.tokens.find(t => {
              const masked = `${t.token.slice(0, 6)}...${t.token.slice(-4)}`
              return masked === tokenMasked
            })

            if (tokenItem) {
              if (name !== undefined) tokenItem.name = name
              if (expiresAt !== undefined) {
                tokenItem.expiresAt = expiresAt
              } else if (expireDays !== undefined) {
                tokenItem.expiresAt = expireDays ? Date.now() + (expireDays * 24 * 60 * 60 * 1000) : null
              }
              saveUserTokenConfig(username, config)
              tokenLog.info(`User ${username} updated token config: ${tokenMasked}`)
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: true }))
            } else {
              res.writeHead(404)
              res.end('Token not found')
            }
          } catch (e: any) {
            res.writeHead(400)
            res.end(e.message)
          }
        })
        return
      }

      // 5. 切换 Token 启用/禁用状态
      if (pathname === '/api/user/token/toggle' && req.method === 'POST') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        void readBody(req).then(body => {
          try {
            const { tokenMasked, disabled } = JSON.parse(body)
            const config = getUserTokenConfig(username)
            const tokenItem = config.tokens.find(t => {
              const masked = `${t.token.slice(0, 6)}...${t.token.slice(-4)}`
              return masked === tokenMasked
            })

            if (tokenItem) {
              tokenItem.disabled = !!disabled
              saveUserTokenConfig(username, config)
              tokenLog.info(`User ${username} ${disabled ? 'disabled' : 'enabled'} token: ${tokenMasked}`)
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: true }))
            } else {
              res.writeHead(404, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: 'Token not found' }))
            }
          } catch (e: any) {
            res.writeHead(400)
            res.end(e.message)
          }
        })
        return
      }

      // 5. 获取特定 Token 的审计日志
      if (pathname === '/api/user/token/logs' && req.method === 'GET') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        const tokenMaskedRaw = urlObj.searchParams.get('tokenMasked')
        const tokenMasked = tokenMaskedRaw ? decodeURIComponent(tokenMaskedRaw).trim() : ''

        if (!tokenMasked) {
          res.writeHead(400)
          res.end('Missing tokenMasked')
          return
        }

        try {
          // 与写侧保持一致：token.log 由 utils/log4js.ts 的 createLogConfig 写到 `global.lx.logPath` 下
          // （容器内即 `LOG_PATH`，默认 /server/data/logs）。
          // 此前这里硬编码 `process.cwd()/logs/token.log`，与写侧不是同一目录，
          // 导致「按 tokenMasked 查 Token 日志」这个接口默认永远查不到内容。
          const logPath = path.join(global.lx.logPath, 'token.log')
          let logs: string[] = []
          if (fs.existsSync(logPath)) {
            const content = fs.readFileSync(logPath, 'utf8')
            logs = content.split('\n')
              .filter(line => line.trim().includes(tokenMasked))
              .reverse()
              .slice(0, 50)
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, logs }))
        } catch (e) {
          res.writeHead(500)
          res.end('Error reading logs')
        }
        return
      }

      // [新增] Get User Sound Effects (User Auth)
      if (pathname === '/api/user/sound-effects' && req.method === 'GET') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        const userSpace = getUserSpace(username)
        const soundEffectsPath = path.join(userSpace.dataManage.userDir, File.userSoundEffectsJSON)

        if (fs.existsSync(soundEffectsPath)) {
          const soundEffectsData = fs.readFileSync(soundEffectsPath, 'utf8')
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(soundEffectsData)
        } else {
          // Return empty object instead of 404 to avoid console error on fresh installs
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end('{}')
        }
        return
      }

      // [后台任务] 获取所有后台定时任务状态
      if ((pathname === '/api/tasks/status' || pathname === '/api/music/tasks/status') && req.method === 'GET') {
        const reqUsername = req.headers['x-user-name'] as string
        const isPublic = !reqUsername || reqUsername === 'default'

        if (!isPublic && !verifyUserAuth(req)) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        const tasks = scheduler.getSchedulerStatus()
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, tasks }))
        return
      }

      // [后台任务] 手动触发后台定时任务执行
      if ((pathname === '/api/tasks/trigger' || pathname === '/api/music/tasks/trigger') && req.method === 'POST') {
        const reqUsername = req.headers['x-user-name'] as string
        const isPublic = !reqUsername || reqUsername === 'default'

        if (isPublic) {
          if (global.lx.config['user.enablePublicRestriction']) {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
              res.writeHead(403, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: '权限不足：受限模式下需要管理员权限' }))
              return
            }
          }
        } else {
          if (!verifyUserAuth(req)) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
        }

        let taskId = urlObj.searchParams.get('id') || 'network_list_autocheck'
        if (taskId === 'sync_download') taskId = 'sync_download_task'
        void scheduler.executeTask(taskId).then(result => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        }).catch(err => {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: err.message }))
        })
        return
      }

      // [后台任务] 通用任务用户数据接口（内存临时，重启后自动清除）
      // GET  /api/tasks/user-data?task=<taskId>  → 返回当前用户该任务的状态数据
      // POST /api/tasks/user-data?task=<taskId>  → 更新（如清除红点）
      if ((pathname === '/api/tasks/user-data' || pathname === '/api/music/tasks/user-data') &&
        (req.method === 'GET' || req.method === 'POST')) {
        const reqUsername = req.headers['x-user-name'] as string
        const isPublic = !reqUsername || reqUsername === 'default'
        let targetUser = '_open'
        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (verified) targetUser = verified
        }

        const taskId = urlObj.searchParams.get('task') || ''

        // 目前支持的任务类型：network_list_autocheck, sync_download_task
        if (taskId === 'network_list_autocheck') {
          if (req.method === 'GET') {
            const updatedListIds = getUpdatedListIds(targetUser)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, updatedListIds }))
            return
          }

          if (req.method === 'POST') {
            void readBody(req).then(body => {
              try {
                let clearId = ''
                if (typeof body === 'string') {
                  try { clearId = JSON.parse(body).listId || JSON.parse(body).id || '' } catch { clearId = body.trim() }
                } else if (body && typeof body === 'object') {
                  clearId = (body as any).listId || (body as any).id || ''
                }
                if (clearId) removeUpdatedListId(targetUser, clearId)
                const updatedListIds = getUpdatedListIds(targetUser)
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: true, updatedListIds }))
              } catch (err: any) {
                res.writeHead(500, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: err.message }))
              }
            })
            return
          }
        }

        if (taskId === 'sync_download_task' || taskId === 'sync_download') {
          if (req.method === 'GET') {
            const syncData = getSyncDownloadData(targetUser)
            const progress = getUserSyncProgress(targetUser)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, syncData, progress }))
            return
          }

          if (req.method === 'POST') {
            void readBody(req).then(async body => {
              try {
                let action = ''
                if (typeof body === 'string') {
                  try { action = JSON.parse(body).action || '' } catch { }
                } else if (body && typeof body === 'object') {
                  action = (body as any).action || ''
                }
                if (action === 'trigger') {
                  const result = await triggerUserSync(targetUser)
                  res.writeHead(200, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify({ success: true, ...result }))
                } else {
                  res.writeHead(200, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify({ success: true }))
                }
              } catch (err: any) {
                res.writeHead(500, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: err.message }))
              }
            })
            return
          }
        }

        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, message: '未知任务或不支持的操作' }))
        return
      }

      // [新增] Update User Sound Effects (User Auth)
      if (pathname === '/api/user/sound-effects' && req.method === 'POST') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        void readBody(req).then(body => {
          try {
            const userSpace = getUserSpace(username)
            const soundEffectsPath = path.join(userSpace.dataManage.userDir, File.userSoundEffectsJSON)

            // Validate JSON
            JSON.parse(body)

            fs.writeFileSync(soundEffectsPath, body, 'utf8')
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (err: any) {
            res.writeHead(400)
            res.end('Invalid JSON data')
          }
        })
        return
      }

      // Local music remaster APIs use the same account access rules as other cache operations.
      if (pathname.startsWith('/api/music/remaster/')) {
        const username = getCacheRequestUsername(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        if (pathname === '/api/music/remaster/start' && req.method === 'POST') {
          try {
            const body = JSON.parse(await readBody(req))
            const explicitIsCustomDir = body?.isCustomDir === undefined ? undefined : Boolean(body?.isCustomDir)

            if (explicitIsCustomDir) {
              const userCfg = getUserConfig(username)
              if (!userCfg?.allowOperateCustomMusicDir) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: '管理员未允许操作自定义目录中的文件' }))
                return
              }
            }

            const data = await remasterQueue.start(username, String(body?.targetQuality || ''), body?.filenames, explicitIsCustomDir)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data }))
          } catch (err: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: err?.message || '启动洗版失败' }))
          }
          return
        }

        if (pathname === '/api/music/remaster/status' && req.method === 'GET') {
          const offset = Number(urlObj.searchParams.get('offset') || 0)
          const limit = Number(urlObj.searchParams.get('limit') || 200)
          const data = remasterQueue.getStatus(username, offset, limit)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data }))
          return
        }

        if (pathname === '/api/music/remaster/cancel' && req.method === 'POST') {
          const cancelled = remasterQueue.cancel(username)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: { cancelled } }))
          return
        }

        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, message: 'Not Found' }))
        return
      }

      // [新增] File Cache APIs
      // 1. Config Cache Location
      if (pathname === '/api/music/cache/config' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default'
        let username = '_open'

        // 具名用户必须通过 Token（或兼容密码）验证身份
        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }

        void readBody(req).then(async body => {
          try {
            const { location, namingPattern } = JSON.parse(body)
            let updated = false

            const userSpace = getUserSpace(username)
            const settingsPath = path.join(userSpace.dataManage.userDir, File.userSettingsJSON)
            let userSettings: any = {}
            if (fs.existsSync(settingsPath)) {
              try {
                userSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
              } catch (e) { }
            }

            if (location) {
              if (location !== fileCache.getUserCacheLocation(username)) {
                // 公开用户：需要管理员密码才能修改
                if (isPublic && global.lx.config['user.enablePublicRestriction']) {
                  const auth = req.headers['x-frontend-auth']
                  if (auth !== global.lx.config['admin.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' })
                    res.end(JSON.stringify({ success: false, error: '权限不足：公共用户修改缓存位置受限，请输入管理员密码。' }))
                    return
                  }
                }
                fileCache.setUserCacheLocation(username, location)
                userSettings.serverCacheLocation = location
                updated = true
              }
            }

            if (namingPattern) {
              const normalizedNamingPattern = fileCache.setUserNamingPattern(username, namingPattern)
              userSettings.serverCacheNamingPattern = normalizedNamingPattern
              updated = true
            }

            if (updated) {
              fs.writeFileSync(settingsPath, JSON.stringify(userSettings, null, 2), 'utf8')
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: true }))
            } else {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: true, message: 'No changes' }))
            }
          } catch (e) {
            res.writeHead(500)
            res.end('Error')
          }
        })
        return
      }

      // 1.05 Get Real Cache & Download Directories
      if (pathname === '/api/music/cache/directories' && req.method === 'GET') {
        const parsedUrl = url.parse(req.url || '', true)
        const locationQuery = (parsedUrl.query.location as string) || undefined
        const onlyDownloadQuery = parsedUrl.query.onlyDownload === 'true' || parsedUrl.query.onlyDownload === '1'

        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }

        const effectiveLocation = locationQuery || fileCache.getUserCacheLocation(username)
        const cacheDir = fileCache.getCacheDir(username, false, effectiveLocation)
        const downloadDir = fileCache.getCacheDir(username, true, effectiveLocation)

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          success: true,
          data: {
            username,
            location: effectiveLocation,
            isOnlyDownloadMode: onlyDownloadQuery,
            isSameDirectory: !onlyDownloadQuery,
            cacheDirectory: cacheDir,
            downloadDirectory: onlyDownloadQuery ? downloadDir : cacheDir,
            rawDownloadDirectory: downloadDir,
            rootType: effectiveLocation === 'data' ? 'DATA_PATH (WebDAV同步)' : '运行目录 (仅本地)',
            isWebDAVSynced: effectiveLocation === 'data'
          }
        }))
        return
      }

      // 1.1 Sync Cache Index
      if (pathname === '/api/music/cache/sync' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }

        try {
          await fileCache.syncCacheIndex(username)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, message: 'Sync completed' }))
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Sync failed: ' + (e as any).message }))
        }
        return
      }

      // 1.1-B Get Subdirectories
      if (pathname === '/api/music/cache/subdirs' && req.method === 'GET') {
        const reqUsername = (req.headers['x-user-name'] as string) || urlObj.searchParams.get('user') || ''
        const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        const folder = (urlObj.searchParams.get('folder') as 'cache' | 'music') || 'music'
        const subdirs = fileCache.getSubDirectories(username, folder)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: subdirs }))
        return
      }

      // 1.1-C Create Subdirectory
      if (pathname === '/api/music/cache/mkdir' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        void readBody(req).then(body => {
          try {
            const { folder, subPath } = JSON.parse(body)
            if (!folder || !subPath) {
              res.writeHead(400)
              res.end('Missing params')
              return
            }
            const success = fileCache.createSubDirectory(username, folder, subPath)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success }))
          } catch (e) {
            res.writeHead(500)
            res.end('Error')
          }
        })
        return
      }

      // 1.1-D Categorize Files
      if (pathname === '/api/music/cache/categorize' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        void readBody(req).then(async body => {
          try {
            const { filenames, subPath } = JSON.parse(body)
            if (!Array.isArray(filenames)) {
              res.writeHead(400)
              res.end('Missing params')
              return
            }
            const result = await fileCache.categorizeFiles(filenames, subPath, username)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, ...result }))
          } catch (e) {
            res.writeHead(500)
            res.end('Error')
          }
        })
        return
      }

      // 1.1-E Rename Subdirectory
      if (pathname === '/api/music/cache/subdirs/rename' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const auth = req.headers['x-frontend-auth']
        const isAdmin = !!(auth && auth === global.lx.config['admin.password'])
        const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default'
        let username = '_open'

        if (isPublic) {
          if (!isAdmin) {
            res.writeHead(403, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: '权限不足：修改公共本地分类需要验证管理员权限。' }))
            return
          }
        } else {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }

        void readBody(req).then(body => {
          try {
            const { folder = 'music', oldSubPath, newSubPath } = JSON.parse(body)
            if (!oldSubPath || !newSubPath) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: '缺少参数' }))
              return
            }
            const result = fileCache.renameSubDirectory(username, folder, oldSubPath.trim(), newSubPath.trim())
            res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e?.message || 'Server error' }))
          }
        })
        return
      }

      // 检查文件夹是否有效
      if (pathname === '/api/utils/check-dir' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(body => {
          try {
            const { dirPath } = JSON.parse(body)
            if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: '请输入路径' }))
              return
            }
            const absolutePath = path.resolve(dirPath.trim())
            if (!fs.existsSync(absolutePath)) {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: '目录不存在，请检查路径是否正确' }))
              return
            }
            const stat = fs.statSync(absolutePath)
            if (!stat.isDirectory()) {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: '指定路径不是一个有效的目录' }))
              return
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, message: '目录可用', path: absolutePath }))
          } catch (e: any) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e?.message || '检测目录发生错误' }))
          }
        })
        return
      }

      // 1.1-F Delete Subdirectory
      if (pathname === '/api/music/cache/subdirs/delete' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const auth = req.headers['x-frontend-auth']
        const isAdmin = !!(auth && auth === global.lx.config['admin.password'])
        const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default'
        let username = '_open'

        if (isPublic) {
          if (!isAdmin) {
            res.writeHead(403, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: '权限不足：删除公共本地分类需要验证管理员权限。' }))
            return
          }
        } else {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }

        void readBody(req).then(body => {
          try {
            const { folder = 'music', subPath, deleteSongs = false } = JSON.parse(body)
            if (!subPath) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: '缺少 subPath 参数' }))
              return
            }
            const result = fileCache.deleteSubDirectory(username, folder, subPath.trim(), !!deleteSongs)
            res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e?.message || 'Server error' }))
          }
        })
        return
      }

      // 1.2 Batch Rename Cache Files
      if (pathname === '/api/music/cache/rename' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }

        try {
          const result = await fileCache.batchRenameCacheFiles(username)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Rename failed: ' + (e as any).message }))
        }
        return
      }

      // 2. Check Cache
      if (pathname === '/api/music/cache/check' && req.method === 'GET') {
        const name = urlObj.searchParams.get('name')
        const singer = urlObj.searchParams.get('singer')
        const source = urlObj.searchParams.get('source')
        const songmid = urlObj.searchParams.get('songmid')
        const songId = urlObj.searchParams.get('songId')
        const quality = urlObj.searchParams.get('quality')
        const exactQuality = urlObj.searchParams.get('exactQuality') === '1' || urlObj.searchParams.get('exactQuality') === 'true'

        if (!name || !singer || !source || (!songmid && !songId)) {
          res.writeHead(400)
          res.end('Missing params')
          return
        }

        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }

        const result = fileCache.checkCache({ name, singer, source, songmid, songId, quality, exactQuality }, username)
        if (result && result.exists && username !== '_open' && username !== 'default') {
          const token = req.headers['x-user-token']
          if (token) {
            result.url += `&token=${encodeURIComponent(token as string)}`
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
        return
      }

      // 缓存来源体检：逐条核验缓存音频与曲目是不是同一首，专门识别「音源对失效 ID 兜底返回别曲」。
      // GET 永远是 dry-run（只出报告）；删除必须走 POST + {"confirm":true}。
      // 误删用户缓存不可逆，所以默认行为只能是「报告」，不能是「清理」。
      if (pathname === '/api/music/cache/audit' && (req.method === 'GET' || req.method === 'POST')) {
        const username = getCacheRequestUsername(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        if (cacheAuditRunning) {
          res.writeHead(409, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: '体检正在进行中，完成后再试' }))
          return
        }
        let payload: any = {}
        if (req.method === 'POST') {
          try { payload = JSON.parse((await readBody(req)) || '{}') } catch { payload = {} }
        }
        const rawLimit = req.method === 'POST' ? payload?.limit : urlObj.searchParams.get('limit')
        const limit = Math.max(0, Number(rawLimit) || 0)
        const apply = req.method === 'POST' && payload?.confirm === true

        // 全量 dry-run 的结果复用（启动时已跑过一次），避免每次刷新页面都重新解码几十个文件
        if (req.method === 'GET' && limit === 0 && lastCacheAudit && Date.now() - lastCacheAudit.at < 10 * 60 * 1000) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' })
          res.end(JSON.stringify({ success: true, cachedReport: true, ...lastCacheAudit.report }))
          return
        }

        cacheAuditRunning = true
        try {
          const report = await fileCache.auditCache({ username, limit, apply, intervalMs: 150 })
          // 明细只回非 clean 的：全绿时返回 37 条「没问题」对排查没有信息量
          const publicItems = report.items.filter(item => item.verdict !== 'clean')
          // 缓存用的也得是过滤后的版本，否则下次走 cachedReport 分支又会把全量明细吐出来
          if (!apply && limit === 0) lastCacheAudit = { at: Date.now(), report: { ...report, items: publicItems } }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' })
          res.end(JSON.stringify({
            success: true,
            ...report,
            items: publicItems,
          }))
        } catch (error: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: error?.message || '体检失败' }))
        } finally {
          cacheAuditRunning = false
        }
        return
      }

      // [P-1471] 前端音频诊断上报：「进度走但无声」这类问题只在浏览器里可观测，
      // 服务端 access.log/app.log 原本完全看不到。前端 audio-diag.js 采集
      // （audio error/stalled、ctx suspended-while-playing、静音/零音量、图残缺）并 POST 到这里，
      // 只写一条 app.log（syncLog.warn），不落库、不回传任何媒体内容。
      // 去重在前端做（60s 同事件限一条），这里不再限频——诊断通道宁可简单。
      if (pathname === '/api/music/diag/audio' && req.method === 'POST') {
        void readBody(req).then(body => {
          try {
            const payload = JSON.parse(body || '{}')
            const ev = typeof payload.ev === 'string' ? payload.ev.slice(0, 64) : 'unknown'
            const detail = JSON.stringify({
              data: payload.data ?? null,
              ctxState: payload.ctxState ?? null,
              srcNode: payload.srcNode ?? null,
              hasGraph: payload.hasGraph ?? null,
              audio: payload.audio ?? null,
              ua: typeof payload.ua === 'string' ? payload.ua.slice(0, 80) : '',
            })
            syncLog.warn(`[audio-diag] ${ev} ${detail.slice(0, 600)}`)
          } catch {
            /* 非法 payload 直接忽略：诊断通道不能反过来制造日志噪音 */
          }
          res.writeHead(204)
          res.end()
        }).catch(() => {
          res.writeHead(204)
          res.end()
        })
        return
      }

      // Persistent server download queue. These tasks continue after the browser closes.
      if (pathname === '/api/music/cache/queue' && req.method === 'GET') {
        const username = getCacheRequestUsername(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: serverDownloadQueue.list(username) }))
        return
      }

      if (pathname === '/api/music/cache/queue' && req.method === 'POST') {
        const username = getCacheRequestUsername(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const auth = req.headers['x-frontend-auth']
        const isPublic = username === '_open'
        const isAdmin = auth === global.lx.config['admin.password'] || username === 'admin'
        const enablePublicRestriction = global.lx.config['user.enablePublicRestriction']
        const isServerCacheAllowed = global.lx.config['user.enablePublicNonAdminServerCache'] !== false

        if (enablePublicRestriction && !isServerCacheAllowed && isPublic && !isAdmin) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: '权限限制：非管理员服务器缓存已被禁用' }))
          return
        }

        void readBody(req).then(body => {
          try {
            const { tasks, namingPattern, concurrency } = JSON.parse(body)
            if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('Missing tasks')
            if (concurrency !== undefined) serverDownloadQueue.setConcurrency(username, concurrency)
            if (namingPattern) {
              const auth = req.headers['x-frontend-auth']
              if (auth === global.lx.config['admin.password']) {
                const normalizedNamingPattern = fileCache.setNamingPattern(namingPattern)
                if (global.lx.config) global.lx.config['cache.namingPattern'] = normalizedNamingPattern
              }
            }
            const queued = serverDownloadQueue.enqueue(username, tasks)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data: queued }))
          } catch (err: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: err.message || 'Invalid queue request' }))
          }
        })
        return
      }

      if (pathname === '/api/music/cache/queue/concurrency' && req.method === 'POST') {
        const username = getCacheRequestUsername(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(body => {
          try {
            const { concurrency } = JSON.parse(body)
            const savedConcurrency = serverDownloadQueue.setConcurrency(username, concurrency)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data: { concurrency: savedConcurrency } }))
          } catch (err: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: err.message || 'Invalid concurrency' }))
          }
        })
        return
      }

      if (pathname === '/api/music/cache/queue/resume' && req.method === 'POST') {
        const username = getCacheRequestUsername(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(body => {
          try {
            const { id, all } = JSON.parse(body)
            if (all !== true && !id) throw new Error('Missing queue task id')
            serverDownloadQueue.resume(username, all ? undefined : id)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (err: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: err.message }))
          }
        })
        return
      }

      if (pathname === '/api/music/cache/queue/remove' && req.method === 'POST') {
        const username = getCacheRequestUsername(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(body => {
          try {
            const options = JSON.parse(body)
            if (!options || (options.all !== true && options.completed !== true && !options.id)) throw new Error('Missing queue removal option')
            serverDownloadQueue.remove(username, options)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (err: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: err.message }))
          }
        })
        return
      }

      // 3. Trigger Download
      if (pathname === '/api/music/cache/download' && req.method === 'POST') {
        void readBody(req).then(body => {
          try {
            const { songInfo, url, quality, enableOnlyDownloadMode, namingPattern, cacheLyric, embedLyric, requestedSource, downloadSource, sourceName } = JSON.parse(body)
            if (!songInfo || !url) {
              res.writeHead(400)
              res.end('Missing params')
              return
            }

            // Fire and forget (background download) with Abort support
            const reqUsername = (req.headers['x-user-name'] as string) || ''
            const isPublic = !reqUsername || reqUsername === 'default'
            let username = '_open'

            if (!isPublic) {
              const verified = verifyUserAuth(req)
              if (!verified) {
                res.writeHead(401, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
                return
              }
              username = verified
            }

            const auth = req.headers['x-frontend-auth']
            const isAdmin = auth === global.lx.config['admin.password'] || username === 'admin'
            const enablePublicRestriction = global.lx.config['user.enablePublicRestriction']
            const isServerCacheAllowed = global.lx.config['user.enablePublicNonAdminServerCache'] !== false

            if (enablePublicRestriction && !isServerCacheAllowed && isPublic && !isAdmin) {
              res.writeHead(403, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: '权限限制：非管理员服务器缓存已被禁用' }))
              return
            }
            if (namingPattern) {
              const auth = req.headers['x-frontend-auth']
              if (auth === global.lx.config['admin.password']) {
                const normalizedNamingPattern = fileCache.setNamingPattern(namingPattern)
                if (global.lx.config) global.lx.config['cache.namingPattern'] = normalizedNamingPattern
              }
            }
            const songKey = fileCache.normalizeSongId(songInfo) + '_' + (quality || 'unknown')

            console.log(`[文件缓存] 注册下载任务: ${songKey} (用户: "${username}")`)

            const controller = new AbortController()
            let userTasks = fileCache.activeTasks.get(username)
            if (!userTasks) {
              userTasks = []
              fileCache.activeTasks.set(username, userTasks)
            }
            userTasks.push({ songKey, controller })

            void fileCache.downloadAndCache(songInfo, url, quality, username, controller.signal, !!enableOnlyDownloadMode, cacheLyric !== false, embedLyric !== false, {
              requestedSource: requestedSource || songInfo.source,
              downloadSource,
              sourceName,
            })
              .then(() => console.log(`[文件缓存] 已成功下载 ${songInfo.name} (用户: ${username || '_open'})`))
              .catch((err: any) => {
                if (err.message === 'Aborted') {
                  console.log(`[文件缓存] 任务已取消: ${songInfo.name}`)
                } else {
                  console.error(`[文件缓存] 下载歌曲失败 (${songInfo.name}):`, err)
                }
              })
              .finally(() => {
                // Cleanup active task
                const tasks = fileCache.activeTasks.get(username)
                if (tasks) {
                  const idx = tasks.findIndex(t => t.songKey === songKey)
                  if (idx !== -1) {
                    tasks.splice(idx, 1)
                    console.log(`[文件缓存] 清理已完成任务: ${songKey} (用户: "${username}")`)
                  }
                }
              })

            res.writeHead(200)
            res.end(JSON.stringify({ success: true, message: 'Download started' }))
          } catch (e) {
            res.writeHead(500)
            res.end('Error')
          }
        })
        return
      }

      // [New] Stop Cache Task
      if (pathname === '/api/music/cache/stop' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        void readBody(req).then(body => {
          try {
            const { songKey, queueId, all } = JSON.parse(body)
            if (all) {
              fileCache.stopUserTasks(username)
              serverDownloadQueue.pause(username)
              console.log(`[文件缓存] 已停止用户 ${username} 的所有下载任务`)
            } else if (queueId) {
              serverDownloadQueue.pause(username, queueId)
              console.log(`[文件缓存] 已暂停队列任务 ${queueId} (用户: ${username})`)
            } else if (songKey) {
              fileCache.stopUserTasks(username, songKey)
              console.log(`[文件缓存] 已停止任务 ${songKey} (用户: ${username})`)
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (e: any) {
            res.writeHead(400)
            res.end(e.message)
          }
        })
        return
      }

      // 4. Serve Cached File
      if (pathname.startsWith('/api/music/cache/file/')) {
        const parts = pathname.replace('/api/music/cache/file/', '').split('/')
        const reqUsername = parts.length > 1 ? decodeURIComponent(parts[0]) : '_open'
        const filename = parts.length > 1 ? parts[1] : parts[0]

        if (filename) {
          let username = '_open'
          const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default'

          if (!isPublic) {
            const urlToken = urlObj.searchParams.get('token')
            if (urlToken && !req.headers['x-user-token']) {
              (req.headers as any)['x-user-token'] = urlToken
            }
            if (reqUsername && !req.headers['x-user-name']) {
              (req.headers as any)['x-user-name'] = reqUsername
            }
            const verified = verifyUserAuth(req)
            if (!verified) {
              res.writeHead(401)
              res.end('Unauthorized')
              return
            }
            username = verified
          }
          const folderParam = urlObj.searchParams.get('folder')
          const requestedFolder = folderParam === 'cache' || folderParam === 'music' || folderParam === 'preview' ? folderParam as fileCache.CacheFolder : undefined
          fileCache.serveCacheFile(req, res, decodeURIComponent(filename), username, requestedFolder)
          return
        }
      }

      // 5. Get Cache Statistics
      if (pathname === '/api/music/cache/stats' && req.method === 'GET') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        try {
          const stats = fileCache.getCacheStats(username)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: stats }))
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: e.message || 'Failed to get cache stats' }))
        }
        return
      }

      if (pathname === '/api/music/cache/clear' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        try {
          const result = fileCache.clearAllCache(username)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: result }))
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: e.message || 'Failed to clear cache' }))
        }
        return
      }

      if (pathname === '/api/music/cache/lyric/clear' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        try {
          const result = fileCache.clearLyricCache(username)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: result }))
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: e.message || 'Failed to clear lyric cache' }))
        }
        return
      }

      // 6.5 未引用歌词（孤儿 .lrc）扫描与删除
      if (pathname === '/api/music/cache/lyric/orphans' && req.method === 'GET') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        try {
          const data = fileCache.listOrphanLyrics(username)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data }))
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: e.message || 'Failed to list orphan lyrics' }))
        }
        return
      }

      if (pathname === '/api/music/cache/lyric/orphans/delete' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        void readBody(req).then(body => {
          try {
            const payload = JSON.parse(body)
            const rawItems = Array.isArray(payload.items) ? payload.items : []
            if (rawItems.length === 0) throw new Error('Missing items')
            const items = rawItems.map((item: any) => {
              if (typeof item === 'string') return { filename: item }
              if (!item || typeof item.filename !== 'string') throw new Error('Invalid item')
              if (item.folder !== undefined && item.folder !== 'cache' && item.folder !== 'music') throw new Error('Invalid folder')
              return { filename: item.filename, folder: item.folder }
            })
            const result = fileCache.deleteOrphanLyrics(items, username)
            accessLog.info(`orphan lyrics deleted user=${username} count=${result.deletedCount} failures=${result.failures.length}`)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: result.failures.length === 0, data: result }))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e.message || 'Bad Request' }))
          }
        })
        return
      }

      // 7. Get Cache Progress
      if (pathname === '/api/music/cache/progress' && req.method === 'GET') {
        const ids = urlObj.searchParams.get('ids')?.split(',') || []
        const progress: any = {}
        ids.forEach(id => {
          if (fileCache.cacheProgress.has(id)) {
            progress[id] = fileCache.cacheProgress.get(id)
          }
        })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: progress }))
        return
      }

      // 7. Get Detailed Cache List
      if (pathname === '/api/music/cache/list' && req.method === 'GET') {
        const targetUserParam = urlObj.searchParams.get('user')
        const reqUsername = targetUserParam || (req.headers['x-user-name'] as string) || ''
        const auth = req.headers['x-frontend-auth']
        const isAdmin = !!(auth && auth === global.lx.config['admin.password'])
        const isPublic = !reqUsername || reqUsername === 'default' || reqUsername === '_open' || targetUserParam === '_open'
        let username = '_open'

        if (isPublic) {
          const enablePublicNonAdminLocalMusic = !!global.lx.config['user.enablePublicNonAdminLocalMusic']
          const verified = verifyUserAuth(req)
          if (!enablePublicNonAdminLocalMusic && !isAdmin && !verified) {
            res.writeHead(403, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-cache, no-store, must-revalidate',
            })
            res.end(JSON.stringify({ success: false, message: '您没有权限查看此目录，请联系管理员设置' }))
            return
          }
          username = '_open'
        } else {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-cache, no-store, must-revalidate',
            })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        void fileCache.getCacheList(username).then(list => {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          })
          res.end(JSON.stringify({ success: true, data: list }))
        }).catch(err => {
          res.writeHead(500)
          res.end(err.message)
        })
        return
      }

      // 8. Get Cache Cover
      if (pathname === '/api/music/cache/cover' && req.method === 'GET') {
        const reqUsername = (req.headers['x-user-name'] as string) || urlObj.searchParams.get('user') || ''
        const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          // <img src> 无法携带自定义请求头，允许从 URL ?token= 参数读取 Token 作为补偿
          const urlToken = urlObj.searchParams.get('token')
          if (urlToken && !req.headers['x-user-token']) {
            (req.headers as any)['x-user-token'] = urlToken
          }
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401)
            res.end('Unauthorized')
            return
          }
          username = verified
        }
        const filename = urlObj.searchParams.get('filename')
        if (!filename) {
          res.writeHead(400)
          res.end('Missing filename')
          return
        }
        const cover = await fileCache.getCacheCover(filename, username) as any
        if (cover && cover.data) {
          res.writeHead(200, {
            'Content-Type': cover.mime || 'image/jpeg',
            'Cache-Control': 'public, max-age=86400'
          })
          res.end(cover.data)
        } else {
          // Fallback to logo or 404
          res.writeHead(404)
          res.end('Not Found')
        }
        return
      }

      // 9. Remove Cache File (Single or Batch)
      if (pathname === '/api/music/cache/remove' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const auth = req.headers['x-frontend-auth']
        const isAdmin = !!(auth && auth === global.lx.config['admin.password'])
        const isPublic = !reqUsername || reqUsername === 'default' || reqUsername === '_open'
        let username = '_open'

        if (isPublic) {
          if (!isAdmin) {
            res.writeHead(403, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: '权限不足：删除公共本地歌曲需要验证管理员权限。' }))
            return
          }
        } else {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        void readBody(req).then(body => {
          try {
            const payload = JSON.parse(body)
            const legacyFilenames = payload.filenames
            const rawItems = Array.isArray(payload.items)
              ? payload.items
              : (legacyFilenames ? (Array.isArray(legacyFilenames) ? legacyFilenames : [legacyFilenames]) : [])
            if (rawItems.length === 0) throw new Error('Missing items')

            const deleteItems: Array<{ filename: string; folder?: fileCache.CacheFolder }> = rawItems.map((item: any) => {
              if (typeof item === 'string') return { filename: item }
              if (!item || typeof item.filename !== 'string') throw new Error('Invalid delete item')
              if (item.folder !== undefined && item.folder !== 'cache' && item.folder !== 'music') {
                throw new Error('Invalid folder')
              }
              return { filename: item.filename, folder: item.folder }
            })

            let deletedCount = 0
            const failures: Array<{ filename: string; folder?: fileCache.CacheFolder; message: string }> = []
            for (const item of deleteItems) {
              try {
                const result = fileCache.removeCacheFile(item.filename, username, item.folder)
                if (result.deleted) {
                  deletedCount++
                  accessLog.info(`music file deleted user=${username} folder=${result.folder} filename=${JSON.stringify(item.filename)}`)
                } else {
                  failures.push({ ...item, message: 'File not found' })
                }
              } catch (error: any) {
                failures.push({ ...item, message: error?.message || 'Delete failed' })
                accessLog.warn(`music file delete rejected user=${username} folder=${item.folder || 'unspecified'} filename=${JSON.stringify(item.filename)} reason=${JSON.stringify(error?.message || 'Delete failed')}`)
              }
            }

            const success = failures.length === 0
            const statusCode = success ? 200 : (deletedCount > 0 ? 207 : 409)
            res.writeHead(statusCode, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              success,
              deletedCount,
              failedCount: failures.length,
              failures,
              message: success ? undefined : failures[0]?.message,
            }))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e.message }))
          }
        })
        return
      }

      // ===== [新增] Custom Music APIs (独立于 cache/music) =====
      // A. 获取自定义目录歌曲列表
      if (pathname === '/api/music/custom/list' && req.method === 'GET') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const userCfg = getUserConfig(verified)
        void customMusicManager.getCustomMusicList(verified).then(list => {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          })
          res.end(JSON.stringify({
            success: true,
            data: list,
            allowOperateCustomMusicDir: !!userCfg?.allowOperateCustomMusicDir,
            allowWriteCustomMusicDir: !!userCfg?.allowWriteCustomMusicDir
          }))
        }).catch(err => {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: err.message }))
        })
        return
      }

      // B. 强制重新同步自定义目录
      if (pathname === '/api/music/custom/sync' && req.method === 'POST') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void customMusicManager.syncCustomIndex(verified).then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, message: 'Sync completed' }))
        }).catch(err => {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: err.message }))
        })
        return
      }

      // C. 流式播放自定义音频文件（支持深层子目录相对路径）
      if (pathname === '/api/music/custom/file' || pathname.startsWith('/api/music/custom/file/')) {
        let rawFilename = urlObj.searchParams.get('filename')
        let reqUsername = urlObj.searchParams.get('user') || ''

        if (!rawFilename && pathname.startsWith('/api/music/custom/file/')) {
          const rest = pathname.substring('/api/music/custom/file/'.length)
          try {
            rawFilename = decodeURIComponent(rest)
          } catch (e) {
            rawFilename = rest
          }
        }

        if (rawFilename) {
          const urlToken = urlObj.searchParams.get('token')
          if (urlToken && !req.headers['x-user-token']) {
            (req.headers as any)['x-user-token'] = urlToken
          }
          if (reqUsername && !req.headers['x-user-name']) {
            (req.headers as any)['x-user-name'] = reqUsername
          }
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401)
            res.end('Unauthorized')
            return
          }
          customMusicManager.serveCustomFile(req, res, rawFilename, verified)
          return
        }
      }

      // D. 获取自定义目录封面
      if (pathname === '/api/music/custom/cover' && req.method === 'GET') {
        const reqUsername = (req.headers['x-user-name'] as string) || urlObj.searchParams.get('user') || ''
        const urlToken = urlObj.searchParams.get('token')
        if (urlToken && !req.headers['x-user-token']) {
          (req.headers as any)['x-user-token'] = urlToken
        }
        if (reqUsername && !req.headers['x-user-name']) {
          (req.headers as any)['x-user-name'] = reqUsername
        }
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }
        const filename = urlObj.searchParams.get('filename')
        if (!filename) {
          res.writeHead(400)
          res.end('Missing filename')
          return
        }
        const cover = await customMusicManager.getCustomCover(filename, verified)
        if (cover && cover.data) {
          res.writeHead(200, {
            'Content-Type': cover.mime || 'image/jpeg',
            'Cache-Control': 'public, max-age=86400',
          })
          res.end(cover.data)
        } else {
          res.writeHead(404)
          res.end('Not Found')
        }
        return
      }

      // E. 删除自定义目录中的歌曲（受 allowOperateCustomMusicDir 限制）
      if (pathname === '/api/music/custom/remove' && req.method === 'POST') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const userCfg = getUserConfig(verified)
        if (!userCfg?.allowOperateCustomMusicDir) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: '管理员未允许操作或删除自定义目录中的文件' }))
          return
        }

        void readBody(req).then(body => {
          try {
            const payload = JSON.parse(body)
            const rawItems = Array.isArray(payload.items)
              ? payload.items
              : (payload.filenames ? (Array.isArray(payload.filenames) ? payload.filenames : [payload.filenames]) : [])

            let deletedCount = 0
            for (const item of rawItems) {
              const filename = typeof item === 'string' ? item : item?.filename
              if (filename && customMusicManager.removeCustomFile(filename, verified)) {
                deletedCount++
              }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, deletedCount }))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e.message }))
          }
        })
        return
      }

      // F. 手动关联自定义目录歌曲
      if (pathname === '/api/music/custom/link' && req.method === 'POST') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const userCfg = getUserConfig(verified)
        if (!userCfg?.allowWriteCustomMusicDir) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: '管理员未允许操作自定义目录中的文件' }))
          return
        }

        void readBody(req).then(async body => {
          try {
            const { filename, songInfo } = JSON.parse(body)
            if (!filename || !songInfo) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: 'Missing params' }))
              return
            }

            const result = await customMusicManager.linkCustomSong(filename, songInfo, verified)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e.message || 'Linking failed' }))
          }
        })
        return
      }

      // G. 批量补全自定义目录元信息（封面与ID3）
      if (pathname === '/api/music/custom/updateMetadata' && req.method === 'POST') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        const userCfg = getUserConfig(verified)
        if (!userCfg?.allowWriteCustomMusicDir) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: '管理员未允许写入自定义目录中的歌曲文件' }))
          return
        }

        void readBody(req).then(async body => {
          try {
            const { filenames } = JSON.parse(body)
            if (!filenames) throw new Error('Missing filenames')
            const fileList = Array.isArray(filenames) ? filenames : [filenames]
            const result = await customMusicManager.batchUpdateMetadata(fileList, verified)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, ...result }))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e.message }))
          }
        })
        return
      }

      // H-GET. 读取自定义目录音频文件内嵌歌词（供播放时使用）
      if (pathname === '/api/music/custom/embedLyric' && req.method === 'GET') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const filename = urlObj.searchParams.get('filename') || ''
        if (!filename) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Missing filename' }))
          return
        }
        try {
          const customDir = customMusicManager.getCustomMusicDir(verified)
          if (!customDir) throw new Error('未配置自定义目录')
          const filePath = path.resolve(customDir, filename)
          // 安全检查：防止路径穿越
          if (!filePath.startsWith(path.resolve(customDir))) throw new Error('非法路径')
          if (!fs.existsSync(filePath)) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: '文件不存在' }))
            return
          }
          const { MusicTagger: MT } = require('music-tag-native')
          const tagger = new MT()
          tagger.loadPath(filePath)
          const lrc = tagger.lyrics || ''
          tagger.dispose()
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, lrc }))
        } catch (e: any) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: e.message || '读取内嵌歌词失败' }))
        }
        return
      }

      // H. 批量将歌词嵌入自定义目录音频标签 (USLT)
      if (pathname === '/api/music/custom/embedLyric' && req.method === 'POST') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        const userCfg = getUserConfig(verified)
        if (!userCfg?.allowWriteCustomMusicDir) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: '管理员未允许写入自定义目录中的歌曲文件' }))
          return
        }

        void readBody(req).then(async body => {
          try {
            const { filenames } = JSON.parse(body)
            if (!filenames || !Array.isArray(filenames)) throw new Error('Missing filenames')
            const result = await customMusicManager.batchEmbedLyric(filenames, verified)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, ...result }))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e.message }))
          }
        })
        return
      }
      // ===== [结束] Custom Music APIs =====

      // [New] Batch Move Files between folders
      if (pathname === '/api/music/cache/move' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401)
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }

        void readBody(req).then(async body => {
          try {
            const { filenames } = JSON.parse(body)
            if (!filenames) throw new Error('Missing filenames')
            const fileList = Array.isArray(filenames) ? filenames : [filenames]

            const result = await fileCache.switchFolder(fileList, username)

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, ...result }))
          } catch (e: any) {
            res.writeHead(400)
            res.end(e.message)
          }
        })
        return
      }

      // [New] WebDAV/Base Location switch
      if (pathname === '/api/music/cache/switch-base' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401)
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }

        void readBody(req).then(async body => {
          try {
            const { filenames } = JSON.parse(body)
            if (!filenames) throw new Error('Missing filenames')
            const fileList = Array.isArray(filenames) ? filenames : [filenames]

            const result = await fileCache.switchBaseLocation(fileList, username)

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, ...result }))
          } catch (e: any) {
            res.writeHead(400)
            res.end(e.message)
          }
        })
        return
      }



      // 10. Update Metadata (Batch)
      if (pathname === '/api/music/cache/updateMetadata' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        void readBody(req).then(async body => {
          try {
            const { filenames } = JSON.parse(body)
            if (!filenames) throw new Error('Missing filenames')

            const fileList = Array.isArray(filenames) ? filenames : [filenames]
            const result = await fileCache.batchUpdateMetadata(fileList, username)

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, ...result }))
          } catch (e: any) {
            res.writeHead(400)
            res.end(e.message)
          }
        })
        return
      }

      // [新增-GET] 读取本地缓存音频文件内嵌歌词（供播放时使用）
      if (pathname === '/api/music/cache/embedLyric' && req.method === 'GET') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'
        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }
        const filename = urlObj.searchParams.get('filename') || ''
        const folder = (urlObj.searchParams.get('folder') || 'cache') as 'cache' | 'music'
        if (!filename) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Missing filename' }))
          return
        }
        try {
          const dir = fileCache.getCacheDir(username, folder === 'music')
          const filePath = path.join(dir, filename)
          if (!fs.existsSync(filePath)) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: '文件不存在' }))
            return
          }
          const { MusicTagger: MT } = require('music-tag-native')
          const tagger = new MT()
          tagger.loadPath(filePath)
          const lrc = tagger.lyrics || ''
          tagger.dispose()
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, lrc }))
        } catch (e: any) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: e.message || '读取内嵌歌词失败' }))
        }
        return
      }

      // [新增] Embed Lyric into Audio File Tags (USLT)
      if (pathname === '/api/music/cache/embedLyric' && req.method === 'POST') {
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }

        void readBody(req).then(async body => {
          try {
            const { filenames } = JSON.parse(body)
            if (!filenames || !Array.isArray(filenames)) throw new Error('Missing filenames')

            let successCount = 0
            let skippedCount = 0
            let failCount = 0
            const details: any[] = []

            for (const filename of filenames) {
              let filePath = ''
              let folder: 'cache' | 'music' = 'cache'

              // 在 cache 和 music 两个目录中查找文件
              for (const f of ['cache', 'music'] as const) {
                const dir = fileCache.getCacheDir(username, f === 'music')
                const candidate = path.join(dir, filename)
                if (fs.existsSync(candidate)) {
                  filePath = candidate
                  folder = f
                  break
                }
              }

              if (!filePath) {
                details.push({ filename, status: 'fail', reason: '文件不存在' })
                failCount++
                continue
              }

              try {
                const indexItem = fileCache.getIndexItemByFilename(filename, username) as any
                if (indexItem?.metadataWritable === false) {
                  details.push({ filename, status: 'fail', reason: indexItem.embedLyricError || indexItem.metadataError || '当前音频容器不支持嵌入歌词，外置歌词文件仍可正常使用' })
                  failCount++
                  continue
                }

                // 检查是否已有 USLT 歌词（已有则跳过）
                const { MusicTagger: MT } = require('music-tag-native')
                let checkTagger: any
                let existingLyrics = ''
                try {
                  checkTagger = new MT()
                  checkTagger.loadPath(filePath)
                  existingLyrics = checkTagger.lyrics || ''
                } catch (checkError: any) {
                  const unsupportedStatus = fileCache.getAudioMetadataUnsupportedStatus(filePath)
                  fileCache.setIndexEmbedLyric(filename, username, false, {
                    audioContainer: unsupportedStatus.audioContainer,
                    metadataWritable: false,
                    metadataError: unsupportedStatus.error,
                    embedLyricError: unsupportedStatus.error,
                  })
                  details.push({ filename, status: 'fail', reason: unsupportedStatus.error || '当前音频容器不支持嵌入歌词，外置歌词文件仍可正常使用' })
                  failCount++
                  continue
                } finally {
                  try { if (checkTagger) checkTagger.dispose() } catch (e) { }
                }

                if (existingLyrics && existingLyrics.trim().length > 10) {
                  details.push({ filename, status: 'skipped', reason: '已有歌词标签' })
                  skippedCount++
                  continue
                }

                // 从索引中获取 songInfo（索引条目本身就包含 source/songmid 等字段）
                const songInfo = indexItem

                // 优先读同名 .lrc 文件
                const ext = path.extname(filename)
                const baseName = filename.slice(0, filename.length - ext.length)
                const lrcFilename = baseName + '.lrc'
                const dir = fileCache.getCacheDir(username, folder === 'music')
                const lrcPath = path.join(dir, lrcFilename)

                let lyricText: string | null = null

                if (fs.existsSync(lrcPath)) {
                  lyricText = fs.readFileSync(lrcPath, 'utf8')
                  console.log(`[嵌入歌词] 正在使用本地 .lrc 文件: ${filename}`)
                } else if (songInfo && songInfo.source && songInfo.source !== 'unknown' && songInfo.source !== 'local') {
                  // 没有 .lrc 文件，尝试通过 SDK 获取
                  const lyricFetcherFn = fileCache.getLyricFetcher()
                  if (lyricFetcherFn) {
                    lyricText = await lyricFetcherFn(songInfo)
                  }
                  if (lyricText) {
                    console.log(`[嵌入歌词] 从音源获取到歌词: ${filename}`)
                  }
                }

                if (!lyricText) {
                  details.push({ filename, status: 'fail', reason: '无法获取歌词' })
                  failCount++
                  continue
                }

                const embedResult = fileCache.embedLyricsIntoFile(filePath, lyricText)
                fileCache.setIndexEmbedLyric(filename, username, embedResult.hasEmbedLyric, {
                  audioContainer: embedResult.audioContainer,
                  metadataWritable: embedResult.metadataWritable,
                  metadataError: embedResult.metadataWritable ? undefined : embedResult.error,
                  embedLyricError: embedResult.error,
                })
                if (!embedResult.success) {
                  details.push({ filename, status: 'fail', reason: embedResult.error || '歌词标签写入后校验失败，外置歌词文件仍可正常使用' })
                  failCount++
                  continue
                }

                details.push({ filename, status: 'success' })
                successCount++
                console.log(`[嵌入歌词] 歌词已成功写入文件: ${filename}`)
              } catch (itemErr: any) {
                details.push({ filename, status: 'fail', reason: itemErr.message || '未知错误' })
                failCount++
              }
            }

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, successCount, skippedCount, failCount, details }))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e.message }))
          }
        })
        return
      }

      // 11. Link Unindexed Local File
      if (pathname === '/api/music/cache/link' && req.method === 'POST') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        void readBody(req).then(async body => {
          try {
            const { filename, songInfo } = JSON.parse(body)
            if (!filename || !songInfo) {
              res.writeHead(400)
              res.end('Missing params')
              return
            }

            const result = await fileCache.linkLocalFile(filename, songInfo, verified)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e.message || 'Linking failed' }))
          }
        })
        return
      }

      // 12. 在线指示（presence）：换取 WS 一次性票据 + 读取在线快照
      if (pathname === '/api/music/presence/ticket' && req.method === 'POST') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ success: true, ticket: issuePresenceTicket(verified), ttl: PRESENCE_TICKET_TTL }))
        return
      }

      if (pathname === '/api/music/presence') {
        const verified = verifyUserAuth(req)
        const auth = req.headers['x-frontend-auth']
        const isAdmin = !!(auth && auth === global.lx.config['admin.password'])
        if (!verified && !isAdmin) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ success: true, users: getPresenceSnapshot() }))
        return
      }

      // 13. Identify Local File (AcoustID)
      if (pathname === '/api/music/identify/batch' && req.method === 'POST') {        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        void readBody(req).then(async body => {
          try {
            const { folder, custom, offset, limit, threads: bodyThreads } = JSON.parse(body)
            const { identifyLocalSong } = require('./utils/identify')

            const dir = custom
              ? customMusicManager.getCustomMusicDir(verified)
              : fileCache.getCacheDir(verified, folder === 'music')
            if (!dir || !fs.existsSync(dir)) {
              res.writeHead(404, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: 'Directory not found' }))
              return
            }

            const exts = new Set(['.mp3', '.flac', '.m4a', '.wav', '.ogg', '.wma', '.ape'])
            // 递归收集音频文件（跳过隐藏目录，深度上限 4，防止软链环）
            const allFiles: { name: string, full: string }[] = []
            const walk = (d: string, depth: number) => {
              if (depth > 4) return
              let entries: fs.Dirent[]
              try {
                entries = fs.readdirSync(d, { withFileTypes: true })
              } catch {
                return
              }
              for (const ent of entries) {
                if (ent.name.startsWith('.')) continue
                const full = path.join(d, ent.name)
                if (ent.isDirectory()) walk(full, depth + 1)
                else if (exts.has(path.extname(ent.name).toLowerCase())) {
                  allFiles.push({ name: path.relative(dir, full).split(path.sep).join('/'), full })
                }
              }
            }
            walk(dir, 0)
            allFiles.sort((a, b) => a.name.localeCompare(b.name))

            // 分页：单次最多 50 首，避免长耗时请求把连接挂死
            const start = Math.max(0, Number(offset) || 0)
            const take = Math.min(50, Math.max(1, Number(limit) || 20))
            const batch = allFiles.slice(start, start + take)

            // 并发线程数（1~4，优先用请求体，其次落库配置，默认 2），对应上游 #462 的「识别并发线程」配置
            const threads = Math.min(4, Math.max(1, Number(bodyThreads) || Number(global.lx.config['localMusicIdentifyThreads']) || 2))

            const results: any[] = new Array(batch.length)
            let idx = 0
            async function worker() {
              while (idx < batch.length) {
                const i = idx++
                const f = batch[i]
                try {
                  const r = await identifyLocalSong(f.full)
                  results[i] = { filename: f.name, matched: !!(r && (r as any).length), results: r }
                } catch (e: any) {
                  results[i] = { filename: f.name, error: e.message }
                }
              }
            }
            await Promise.all(Array.from({ length: Math.min(threads, batch.length) }, () => worker()))

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              success: true,
              total: allFiles.length,
              offset: start,
              limit: take,
              done: start + batch.length,
              threads,
              results,
            }))
          } catch (e: any) {
            console.error('[歌曲识别] 批量识别发生异常:', e.message)
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e.message || 'Batch identification failed' }))
          }
        })
        return
      }

      if (pathname === '/api/music/identify' && req.method === 'POST') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        void readBody(req).then(async body => {
          try {
            const { filename, folder } = JSON.parse(body)
            if (!filename) {
              res.writeHead(400)
              res.end('Missing filename')
              return
            }

            const { identifyLocalSong } = require('./utils/identify')
            const username = verified

            const dir = folder === 'custom'
              ? customMusicManager.getCustomMusicDir(username)
              : fileCache.getCacheDir(username, folder === 'music')

            if (!dir) {
              res.writeHead(404, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: 'Directory not found' }))
              return
            }
            const filePath = path.join(dir, filename) // [Fix] Allow subfolders

            if (!fs.existsSync(filePath)) {
              throw new Error('文件不存在: ' + filename)
            }

            const results = await identifyLocalSong(filePath)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, results }))
          } catch (e: any) {
            console.error('[歌曲识别] 识别发生异常:', e.message)
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e.message || 'Identification failed' }))
          }
        })
        return
      }



      // [New] Fetch Lyrics
      if (pathname === '/api/music/lyric' && req.method === 'GET') {
        const source = urlObj.searchParams.get('source')
        // [Optimization] Accept multiple ID param names for better client compatibility
        let songmid = urlObj.searchParams.get('songmid') || urlObj.searchParams.get('songId') || urlObj.searchParams.get('id')

        if (!source || !songmid) {
          res.writeHead(400)
          res.end('Missing source or songmid')
          return
        }

        // [Fix] Normalize ID by stripping source prefix if present (e.g., "tx_001..." -> "001...")
        const sourcePrefix = `${source}_`
        if (songmid.startsWith(sourcePrefix)) {
          songmid = songmid.slice(sourcePrefix.length)
        }

        // [优化] 先检查本地 .lrc 文件缓存，命中则直接返回，无需网络请求（断网也可用）
        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let lyricUsername = '_open'
        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (verified) lyricUsername = verified
        }
        // [Fix] 汽水本地曲：前端给的 id 带 "soda_" 前缀（如 local + soda_7676..._d119c815），
        // 而缓存索引里存的是剥掉前缀的原生 ID，直接查必然 miss → 白跑一次网络再报错。
        const buildLyricSongInfo = (smid: string) => ({
          source,
          songmid: smid,
          id: urlObj.searchParams.get('songId') || urlObj.searchParams.get('id') || smid,
          name: urlObj.searchParams.get('name') || '',
          singer: urlObj.searchParams.get('singer') || '',
        })
        const checkLocalLyric = (smid: string) => {
          const hit = fileCache.checkLyricCache(buildLyricSongInfo(smid), lyricUsername)
          if (hit.exists) return hit
          const stripped = smid.replace(/^soda_/i, '')
          return stripped !== smid
            ? fileCache.checkLyricCache(buildLyricSongInfo(stripped), lyricUsername)
            : hit
        }
        const localLyricResult = checkLocalLyric(songmid)

        if (localLyricResult.exists && localLyricResult.content) {
          console.log(`[歌词服务] 命中本地 .lrc 缓存: ${source}_${songmid}`)
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' })
          res.end(JSON.stringify({ ...localLyricResult.content, _fromLocalCache: true }))
          return
        }

        // Construct complete songInfo object for SDK compatibility
        // KuGou (kg) needs: name, hash, interval
        // MiGu (mg) needs: copyrightId, lrcUrl, mrcUrl, trcUrl (优先，避免调用getMusicInfo API)
        // 放在 try 外面：catch 里的兜底与「平台报错后重试」也要用它。
        const songInfo = {
          songmid,
          name: urlObj.searchParams.get('name') || '',
          singer: urlObj.searchParams.get('singer') || '',
          hash: urlObj.searchParams.get('hash') || '',
          interval: urlObj.searchParams.get('interval') || '',
          copyrightId: urlObj.searchParams.get('copyrightId') || '',
          albumId: urlObj.searchParams.get('albumId') || '',
          lrcUrl: urlObj.searchParams.get('lrcUrl') || '',
          mrcUrl: urlObj.searchParams.get('mrcUrl') || '',
          trcUrl: urlObj.searchParams.get('trcUrl') || ''
        }

        try {
          // 先把目标信息攒成兜底链路认识的形状（平台接口失败/给空时要用）
          const lyricTarget = {
            source,
            songmid,
            name: songInfo.name,
            singer: songInfo.singer,
            interval: songInfo.interval,
            hash: songInfo.hash,
            albumId: songInfo.albumId,
            copyrightId: songInfo.copyrightId,
            lrcUrl: songInfo.lrcUrl,
            mrcUrl: songInfo.mrcUrl,
            trcUrl: songInfo.trcUrl,
          }
          let lyricInfo: any = null
          // 本地音乐（local）、B站兜底（bili）、汽水（soda）等来源没有内置在线歌词接口，
          // 直接交给兜底链路（汽水在兜底里读曲目详情自带的歌词）。
          if (musicSdk[source] && typeof musicSdk[source].getLyric === 'function') {
            const requestObj = musicSdk[source].getLyric(songInfo)
            lyricInfo = await requestObj.promise
          }

          if (!hasLyric(lyricInfo)) {
            const fallback = await getFallbackLyric(lyricTarget)
            if (fallback) {
              lyricInfo = fallback
              console.log(`[歌词服务] 平台无词，兜底命中 ${fallback._fallbackFrom}: ${source}_${songmid} ${songInfo.name}`)
            }
          }

          if (!hasLyric(lyricInfo)) {
            // 「没有歌词」不是故障：返回 200 + 空词，前端显示「暂无歌词」即可。
            // 旧版这里对不支持的音源也返回空词，对失败返回 500，前端会弹错误提示。
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            res.end(JSON.stringify({ lyric: '', tlyric: '', rlyric: '', klyric: '', lxlyric: '', _noOnlineLyric: true }))
            return
          }

          // 落盘成 .lrc：和音频同目录，跟着「歌曲缓存」一起被配额/清理管理。
          // 之前只在内存缓存 12 小时，容器重启就白搜一遍；而且用户离线播放时读不到词。
          // 只有音频确实在缓存里才写（严格同 basename，索引才配得上），否则下次播放时再落。
          try {
            const probe = fileCache.checkCache({ ...buildLyricSongInfo(songmid), quality: '' }, lyricUsername)
            const cachedQuality = probe?.exists ? String((probe as any).quality || '') : ''
            if (cachedQuality) {
              const saved = fileCache.saveLyricCache(
                { ...buildLyricSongInfo(songmid), quality: cachedQuality },
                lyricInfo,
                lyricUsername,
              )
              if (saved) console.log(`[歌词服务] 已落盘 .lrc：${source}_${songmid}（${cachedQuality}）`)
            }
          } catch (e: any) {
            // 落盘失败不影响这次返回
            console.warn(`[歌词服务] .lrc 落盘失败：${e?.message || e}`)
          }

          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=86400' // Cache lyrics for 1 day
          })
          res.end(JSON.stringify(lyricInfo))
        } catch (err: any) {
          console.error('[歌词服务] 获取歌词失败:', source, songmid, err.message || err)

          // [Fallback] 网络请求失败时，再次尝试本地 .lrc 文件（防止 Step2 miss 但物理文件存在的情况）
          const fallbackResult = checkLocalLyric(songmid)
          if (fallbackResult.exists && fallbackResult.content) {
            console.log(`[歌词服务] 网络获取失败，回退到本地 .lrc: ${source}_${songmid}`)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ...fallbackResult.content, _fromLocalCache: true }))
            return
          }

          // 跨平台兜底再试一次（抛错多半是单个平台抽风，别人家往往有词）
          try {
            const fb = await getFallbackLyric({
              source,
              songmid,
              name: songInfo.name,
              singer: songInfo.singer,
              interval: songInfo.interval,
              hash: songInfo.hash,
              albumId: songInfo.albumId,
              copyrightId: songInfo.copyrightId,
              lrcUrl: songInfo.lrcUrl,
              mrcUrl: songInfo.mrcUrl,
              trcUrl: songInfo.trcUrl,
            })
            if (fb && fb.lyric) {
              console.log(`[歌词服务] 平台报错后兜底命中 ${fb._fallbackFrom}: ${source}_${songmid}`)
              res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' })
              res.end(JSON.stringify(fb))
              return
            }
          } catch { /* 兜底也失败，走下面返回空词 */ }

          // 依然没有：同样按「暂无歌词」返回，不再把 500 抛给前端弹错误
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ lyric: '', tlyric: '', rlyric: '', klyric: '', lxlyric: '', _noOnlineLyric: true }))
        }
        return
      }

      // [新增] File Cache Lyric APIs
      if (pathname === '/api/music/cache/lyric' && req.method === 'GET') {
        const source = urlObj.searchParams.get('source')
        const songmid = urlObj.searchParams.get('songmid') || urlObj.searchParams.get('songId') || urlObj.searchParams.get('id')
        const songId = urlObj.searchParams.get('songId') || urlObj.searchParams.get('id')

        const reqUsername = (req.headers['x-user-name'] as string) || ''
        const isPublic = !reqUsername || reqUsername === 'default'
        let username = '_open'

        if (!isPublic) {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          username = verified
        }

        if (!source || (!songmid && !songId)) {
          res.writeHead(400)
          res.end('Missing source or songmid')
          return
        }

        const name = urlObj.searchParams.get('name') || ''
        const singer = urlObj.searchParams.get('singer') || ''
        const result = fileCache.checkLyricCache({ source, songmid, id: songId, name, singer }, username)
        if (result.exists) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: result.content }))
        } else {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Not found in cache' }))
        }
        return
      }

      if (pathname === '/api/music/cache/lyric' && req.method === 'POST') {
        void readBody(req).then(body => {
          try {
            const { songInfo, lyricsObj, enableOnlyDownloadMode } = JSON.parse(body)
            const reqUsername = (req.headers['x-user-name'] as string) || ''
            const isPublic = !reqUsername || reqUsername === 'default'
            let username = '_open'

            if (!isPublic) {
              const verified = verifyUserAuth(req)
              if (!verified) {
                res.writeHead(401, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
                return
              }
              username = verified
            }

            if (!songInfo || !lyricsObj) {
              res.writeHead(400)
              res.end('Missing parameters')
              return
            }

            let success = false
            if (songInfo?.folder === 'custom') {
              success = customMusicManager.saveCustomLyricCache(songInfo, lyricsObj, username)
            } else {
              success = fileCache.saveLyricCache(songInfo, lyricsObj, username, !!enableOnlyDownloadMode)
              if (!success) {
                // 如果在常规缓存没找到，尝试在自定义目录匹配
                success = customMusicManager.saveCustomLyricCache(songInfo, lyricsObj, username)
              }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success }))
          } catch (e: any) {
            res.writeHead(500)
            res.end('Server internal error')
          }
        })
        return
      }

      // [新增] Download Proxy API
      if (pathname === '/api/music/download' && req.method === 'GET') {
        const urlStr = urlObj.searchParams.get('url')
        const filename = urlObj.searchParams.get('filename') || 'download.mp3'
        const isInline = urlObj.searchParams.get('inline') === '1'

        if (!urlStr) {
          res.writeHead(400)
          res.end('Missing url param')
          return
        }

        try {
          const isTaggingMode = urlObj.searchParams.get('tag') === '1'
          const taskId = urlObj.searchParams.get('taskId')
          console.log(`[下载代理] 正在获取音频流: ${urlStr} (写入标签: ${isTaggingMode}, 任务ID: ${taskId})`)

          // 使用原生 http/https 模块以获得最高的流媒体转发性能
          const http = require('http')
          const https = require('https')

          // Manual redirect handling for maximum control and stability
          // originUrl 固定为首个地址：B站直链常 302 到 *.v.smtcdns.com，
          // 防盗链仍按 bilibili 来源判定，逐跳重算 Referer 会 403（见 utils/streamHeaders）。
          const proxyOriginUrl = urlStr
          const doFetch = (targetUrl: string, attempt: number) => {
            if (attempt > 5) {
              console.error('[下载代理] 触发过多重定向，已终止')
              if (!res.headersSent) {
                res.writeHead(502)
                res.end('Too Many Redirects')
              }
              return
            }

            try {
              const parsedUrl = new URL(targetUrl)
              const options: any = {
                method: 'GET',
                // Referer 必须按目标域名分流：B站 CDN 要 bilibili.com 来源，
                // 抖音系（汽水）反而不能带。见 utils/streamHeaders。
                headers: buildStreamHeaders(targetUrl, {}, proxyOriginUrl),
              }

              // 转发 Range 请求头，以支持播放器的快进和拖拽
              if (req.headers['range']) {
                options.headers['Range'] = req.headers['range']
              }

              const lib = parsedUrl.protocol === 'https:' ? https : http

              const proxyReq = lib.request(targetUrl, options, (proxyRes: any) => {
                // 处理重定向
                if ([301, 302, 303, 307, 308].includes(proxyRes.statusCode)) {
                  const location = proxyRes.headers.location
                  if (location) {
                    const nextUrl = location.startsWith('http') ? location : new URL(location, targetUrl).href
                    doFetch(nextUrl, attempt + 1)
                    return
                  }
                }

                // 处理最终响应
                let contentType = proxyRes.headers['content-type'] || 'application/octet-stream'
                if (contentType.includes('audio/') || contentType.includes('video/')) {
                  contentType = contentType.split(';')[0].trim()
                }

                const headers: Record<string, string | string[] | undefined> = {
                  'Content-Type': contentType,
                  'Access-Control-Allow-Origin': '*',
                }

                if (proxyRes.headers['content-length']) headers['Content-Length'] = proxyRes.headers['content-length']
                if (proxyRes.headers['accept-ranges']) headers['Accept-Ranges'] = proxyRes.headers['accept-ranges']
                if (proxyRes.headers['content-range']) headers['Content-Range'] = proxyRes.headers['content-range']

                if (!isInline) {
                  // 上游 issue #485：只写 filename="%E6%99%B4%E5%A4%A9.mp3"（百分号编码）时，
                  // 部分 Edge 版本会直接把下载判为失败（「无法下载 - 出现问题」）。
                  // 按 RFC6266 给 ASCII 兜底名 + filename*=UTF-8''（浏览器优先用后者，中文名可正常保存）。
                  const encodedName = encodeURIComponent(filename)
                  const extMatch = filename.match(/\.[a-z0-9]{2,5}$/i)
                  const asciiFallback = /[^\x20-\x7e]/.test(filename)
                    ? `download${extMatch ? extMatch[0] : '.mp3'}`
                    : filename.replace(/["\\]/g, '_')
                  headers['Content-Disposition'] = `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`
                }

                // [Unified metadata] Tagging support for browser download
                // NOTE: Local fetch from browser often sends Range: bytes=0- for full download
                const rangeHeader = req.headers['range']
                const isFullRange = rangeHeader === 'bytes=0-'

                if (isTaggingMode && (!rangeHeader || isFullRange)) {
                  const songName = urlObj.searchParams.get('name') || ''
                  const artist = urlObj.searchParams.get('singer') || ''
                  const album = urlObj.searchParams.get('album') || ''
                  const imageUrl = urlObj.searchParams.get('pic') || ''
                  // [新增] 浏览器下载歌词嵌入参数
                  const embedLyric = urlObj.searchParams.get('lyric') === '1'
                  const lyricSource = urlObj.searchParams.get('source') || ''
                  const lyricSongmid = urlObj.searchParams.get('songmid') || ''
                  const lyricHash = urlObj.searchParams.get('hash') || ''
                  const lyricInterval = urlObj.searchParams.get('interval') || ''

                  const chunks: any[] = []
                  let received = 0
                  const total = parseInt(proxyRes.headers['content-length'] as string || '0', 10)
                  let lastSpeedAt = Date.now()
                  let lastSpeedBytes = 0
                  let currentSpeed = 0

                  if (taskId) {
                    fileCache.cacheProgress.set(taskId, { progress: 0, status: 'downloading', total, received: 0, speed: 0, updatedAt: Date.now() })
                  }

                  proxyRes.on('data', (c: any) => {
                    chunks.push(c)
                    if (taskId) {
                      received += c.length
                      const now = Date.now()
                      if (now - lastSpeedAt >= 1000) {
                        currentSpeed = Math.max(0, (received - lastSpeedBytes) / ((now - lastSpeedAt) / 1000))
                        lastSpeedAt = now
                        lastSpeedBytes = received
                      }
                      const progress = total > 0 ? Math.round((received / total) * 100) : 0
                      fileCache.cacheProgress.set(taskId, { progress, status: 'downloading', total, received, speed: currentSpeed, updatedAt: now })
                    }
                  })
                  proxyRes.on('end', async () => {
                    if (taskId) {
                      fileCache.cacheProgress.set(taskId, { progress: 100, status: 'tagging', total, received, speed: 0, updatedAt: Date.now() })
                    }
                    const finishProgress = () => {
                      if (!taskId) return
                      fileCache.cacheProgress.set(taskId, { progress: 100, status: 'finished', total: total || received, received, speed: 0, updatedAt: Date.now() })
                      setTimeout(() => fileCache.cacheProgress.delete(taskId), 30000)
                    }
                    let tempPath = ''
                    let tagger: any = null
                    try {
                      const buffer = Buffer.concat(chunks)
                      if (buffer.length < 100) throw new Error('File too small, possibly invalid');

                      // Use filename extension for temp file so MusicTagger can identify container format
                      const ext = path.extname(filename) || '.mp3'
                      tempPath = path.join(os.tmpdir(), `lx_tag_${Date.now()}_${crypto.randomBytes(8).toString('hex')}${ext}`)
                      fs.writeFileSync(tempPath, new Uint8Array(buffer))

                      tagger = new MusicTagger()
                      tagger.loadPath(tempPath)
                      if (songName) tagger.title = songName
                      if (artist) tagger.artist = artist
                      if (album) tagger.album = album

                      if (imageUrl) {
                        try {
                          let imgBuf: Buffer | null = null;
                          if (imageUrl.startsWith('http')) {
                            const imgResp = await (global as any).fetch(imageUrl)
                            if (imgResp.ok) imgBuf = Buffer.from(await imgResp.arrayBuffer())
                          } else if (imageUrl.startsWith('/api')) {
                            // 内部 API 请求，使用请求头中的 host
                            const hostLabel = req.headers.host || '127.0.0.1:2026'
                            const internalUrl = `http://${hostLabel}${imageUrl}`
                            const imgResp = await (global as any).fetch(internalUrl)
                            if (imgResp.ok) imgBuf = Buffer.from(await imgResp.arrayBuffer())
                          }

                          if (imgBuf && imgBuf.length > 0) {
                            try {
                              // music-tag-native signature: (mime, data, type)
                              tagger.pictures = [new MetaPicture('image/jpeg', new Uint8Array(imgBuf), 'Cover')]
                            } catch (picErr) {
                              console.warn('[下载代理] 封面标签创建失败:', picErr)
                            }
                          }
                        } catch (e: any) {
                          console.warn('[下载代理] 获取或嵌入封面失败:', imageUrl, e.message)
                        }
                      }
                      // [新增] 嵌入歌词 USLT 标签：SDK 返回 { promise, cancel }，必须 await .promise
                      if (embedLyric && lyricSource && lyricSongmid && musicSdk[lyricSource]?.getLyric) {
                        try {
                          const lyricReqObj = musicSdk[lyricSource].getLyric({
                            songmid: lyricSongmid,
                            name: songName,
                            singer: artist,
                            hash: lyricHash,
                            interval: lyricInterval,
                          })
                          const lyricResult = await lyricReqObj.promise
                          const lyricText = lyricResult?.lyric || lyricResult?.lrc || ''
                          if (lyricText) tagger.lyrics = lyricText
                        } catch (e) { /* 歌词获取失败不影响下载 */ }
                      }
                      tagger.save()
                      console.log('[下载代理] 音频元数据标签保存成功:', songName)
                      tagger.dispose()
                      tagger = null

                      const tagged = fs.readFileSync(tempPath)
                      headers['Content-Length'] = tagged.length.toString()
                      if (!res.headersSent) {
                        res.writeHead(200, headers)
                        res.end(tagged)
                      }
                      finishProgress()
                    } catch (e: any) {
                      if (!res.headersSent) {
                        res.writeHead(200, headers)
                        res.end(Buffer.concat(chunks))
                      }
                      finishProgress()
                    } finally {
                      if (tagger) tagger.dispose()
                      if (tempPath) fs.unlink(tempPath, () => { })
                    }
                  })
                  return
                }

                if (!res.headersSent) {
                  res.writeHead(proxyRes.statusCode || 200, headers)
                  proxyRes.pipe(res)
                }
              })

              proxyReq.on('error', (err: any) => {
                console.error('[下载代理] 请求异常:', err)
                if (!res.headersSent) {
                  res.writeHead(502)
                  res.end('Request Error')
                }
              })

              // 如果客户端（浏览器）中止了请求（例如：用户拖拽进度条、切换歌曲等），应该立刻销毁上游的下载请求，防止持续占用服务器下行带宽
              req.on('close', () => {
                if (!proxyReq.destroyed) {
                  proxyReq.destroy()
                }
              })

              proxyReq.end()

            } catch (err: any) {
              console.error('[下载代理] 代理请求捕获异常:', err)
              if (!res.headersSent) {
                res.writeHead(500)
                res.end('Internal Server Error')
              }
            }
          }

          // Start the fetch process
          doFetch(urlStr, 0)

        } catch (err: any) {
          console.error('[下载代理] 发生错误:', err)
          res.writeHead(500)
          res.end('Server Error')
        }
        return
      }

      if (pathname === '/api/data/delete-playlist' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }


        void readBody(req).then(async body => {
          try {
            const { username, playlistId } = JSON.parse(body)

            // 检查用户是否存在
            if (!global.lx.config.users.some(u => u.name === username)) {
              res.writeHead(404)
              res.end('User not found')
              return
            }

            const userSpace = getUserSpace(username)
            const listManage = userSpace.listManage

            // 删除歌单
            await listManage.listDataManage.userListsRemove([playlistId])
            // 创建快照
            await listManage.createSnapshot()

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (err: any) {
            res.writeHead(500)
            res.end(err.message)
          }
        })
        return
      }

      // 删除歌曲
      if (pathname === '/api/data/delete-song' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        void readBody(req).then(async body => {
          try {
            const { username, playlistId, songIndex } = JSON.parse(body)

            // 检查用户是否存在
            if (!global.lx.config.users.some(u => u.name === username)) {
              res.writeHead(404)
              res.end('User not found')
              return
            }

            const userSpace = getUserSpace(username)
            const listManage = userSpace.listManage
            const listData = await listManage.getListData()

            // 获取歌单
            const playlist = listData.userList.find((list: any) => list.id === playlistId)

            if (!playlist) {
              res.writeHead(404)
              res.end('Playlist not found')
              return
            }

            if (!playlist.list || songIndex >= playlist.list.length) {
              res.writeHead(404)
              res.end('Song not found')
              return
            }

            const songInfo = playlist.list[songIndex]
            // 从歌单中删除歌曲
            await listManage.listDataManage.listMusicRemove(playlistId, [songInfo.id])
            // 创建快照
            await listManage.createSnapshot()

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (err: any) {
            res.writeHead(500)
            res.end(err.message)
          }
        })
        return
      }
      // 重命名歌单
      if (pathname === '/api/data/rename-playlist' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        void readBody(req).then(async body => {
          try {
            const { username, playlistId, newName } = JSON.parse(body)

            // 检查用户是否存在
            if (!global.lx.config.users.some(u => u.name === username)) {
              res.writeHead(404)
              res.end('User not found')
              return
            }

            const userSpace = getUserSpace(username)
            const listManage = userSpace.listManage
            const listData = await listManage.getListData()

            // 查找歌单
            const playlist = listData.userList.find((list: any) => list.id === playlistId)

            if (!playlist) {
              res.writeHead(404)
              res.end('Playlist not found')
              return
            }

            // 更新歌单信息
            await listManage.listDataManage.userListsUpdate([{
              id: playlist.id,
              name: newName,
              source: playlist.source,
              sourceListId: playlist.sourceListId,
              locationUpdateTime: playlist.locationUpdateTime
            }])
            // 创建快照
            await listManage.createSnapshot()

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (err: any) {
            res.writeHead(500)
            res.end(err.message)
          }
        })
        return
      }

      // 批量删除歌曲
      if (pathname === '/api/data/batch-delete-songs' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        void readBody(req).then(async body => {
          try {
            const { username, playlistId, songIndices } = JSON.parse(body)

            // 检查用户是否存在
            if (!global.lx.config.users.some(u => u.name === username)) {
              res.writeHead(404)
              res.end('User not found')
              return
            }

            const userSpace = getUserSpace(username)
            const listManage = userSpace.listManage
            const listData = await listManage.getListData()

            // 获取歌单
            const playlist = listData.userList.find((list: any) => list.id === playlistId)

            if (!playlist) {
              res.writeHead(404)
              res.end('Playlist not found')
              return
            }

            // 获取要删除的歌曲ID列表
            const songIds = songIndices.map((index: number) => {
              if (playlist.list && playlist.list[index]) {
                const id = playlist.list[index].id
                return id
              }
              return null
            }).filter((id: any) => id !== null)

            if (songIds.length === 0) {
              res.writeHead(400)
              res.end('No valid songs selected')
              return
            }

            // 批量删除
            await listManage.listDataManage.listMusicRemove(playlistId, songIds)
            // 创建快照
            await listManage.createSnapshot()

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (err: any) {
            res.writeHead(500)
            res.end(err.message)
          }
        })
        return
      }

      // [新增] Web播放器公共配置 API (无需鉴权)
      if (pathname === '/api/music/config' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache'
        })
        res.end(JSON.stringify({
          'player.name': global.lx.config['player.name'] || 'LX Music Web',
          'player.enableAuth': global.lx.config['player.enableAuth'] || false,
          'user.enablePublicRestriction': global.lx.config['user.enablePublicRestriction'] || false,
          'user.enablePublicFavorites': global.lx.config['user.enablePublicFavorites'] || false,
          'user.enablePublicNonAdminAccess': global.lx.config['user.enablePublicNonAdminAccess'] || false,
          'user.enablePublicNonAdminLocalMusic': global.lx.config['user.enablePublicNonAdminLocalMusic'] || false,
          'user.enablePublicNonAdminBrowserDownload': global.lx.config['user.enablePublicNonAdminBrowserDownload'] ?? true,
          'user.enablePublicNonAdminServerCache': global.lx.config['user.enablePublicNonAdminServerCache'] ?? false,
          // 播放层听歌时长上报：播放器读这两个值决定要不要计时/上报（阈值不硬编码在页面里）
          'playbackReport.enabled': global.lx.config['musicAccount.playbackReport.enabled'] !== false,
          'playbackReport.minSeconds': musicAccount.getPlaybackReportConfig().minSeconds,
          // 分平台开关：播放器据此判断本站开的平台（面板里关掉 wy 后，不刷新页面也能停）
          'playbackReport.sources': musicAccount.getPlaybackReportConfig().sources
        }))
        return
      }

      // [新增] Web播放器认证 API（颁发 HttpOnly Cookie Session，支持用户账号登录 / 播放器访问密码双模式）
      if (pathname === '/api/music/auth' && req.method === 'POST') {
        void readBody(req).then(body => {
          try {
            const { password, username, mode } = JSON.parse(body)
            const correctPlayerPassword = global.lx.config['player.password'] || ''
            const isPlayerMode = mode === 'player' || (!username && mode !== 'user')

            // 1. 播放器访问密码模式（无账号访客进入）
            if (isPlayerMode) {
              if (correctPlayerPassword && password === correctPlayerPassword) {
                const sessionId = generateSessionId()
                playerSessions.set(sessionId, { createdAt: Date.now(), user: null })
                loginLog.info(`Player guest login success from ${ip}`)
                res.writeHead(200, {
                  'Content-Type': 'application/json',
                  'Set-Cookie': buildSessionCookieHeader(req, sessionId, SESSION_TTL / 1000)
                })
                res.end(JSON.stringify({
                  success: true,
                  mode: 'player',
                  username: null,
                  token: null
                }))
                return
              } else {
                loginLog.warn(`Player guest login failed from ${ip}`)
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: '播放器访问密码错误' }))
                return
              }
            }

            // 2. 用户账号登录模式
            const matchedUser = (global.lx.config.users || []).find((u: any) => u.name === username && u.password === password)
            if (matchedUser) {
              const sessionId = generateSessionId()
              playerSessions.set(sessionId, { createdAt: Date.now(), user: matchedUser.name })
              loginLog.info(`Player login success (${matchedUser.name}) from ${ip}`)
              const userToken = generateSessionId()
              addUserSession(userToken, matchedUser.name)
              res.writeHead(200, {
                'Content-Type': 'application/json',
                'Set-Cookie': buildSessionCookieHeader(req, sessionId, SESSION_TTL / 1000)
              })
              res.end(JSON.stringify({
                success: true,
                mode: 'user',
                username: matchedUser.name,
                token: userToken
              }))
            } else {
              loginLog.warn(`Player user login failed (${username || 'unknown'}) from ${ip}`)
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: '账号或密码错误' }))
            }
          } catch (err: any) {
            res.writeHead(500)
            res.end(JSON.stringify({ success: false, error: err.message }))
          }
        })
        return
      }

      // [新增] Web播放器登出 API（清除 Session Cookie）
      if (pathname === '/api/music/auth/logout' && req.method === 'POST') {
        const cookies = parseCookies(req.headers['cookie'])
        const sessionId = cookies[SESSION_COOKIE_NAME]
        if (sessionId) playerSessions.delete(sessionId)
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': buildSessionCookieHeader(req, '', 0)
        })
        res.end(JSON.stringify({ success: true }))
        return
      }

      // [新增] Web播放器认证状态检查 API
      if (pathname === '/api/music/auth/verify' && req.method === 'GET') {
        const isValid = checkPlayerAuth(req)
        const responseHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache'
        }
        if (isValid) {
          // 若当前请求没有有效 Session Cookie（例如通过 x-user-token 凭据静默恢复），
          // 则立即补发 Session Cookie，确保随后跳转页面能够顺利通过文档级路由认证
          const cookies = parseCookies(req.headers['cookie'])
          const sessionId = cookies[SESSION_COOKIE_NAME]
          const existingSession = sessionId ? playerSessions.get(sessionId) : null
          if (!existingSession || Date.now() - existingSession.createdAt > SESSION_TTL) {
            const user = verifyUserAuth(req)
            const newSessionId = generateSessionId()
            playerSessions.set(newSessionId, { createdAt: Date.now(), user: user || null })
            responseHeaders['Set-Cookie'] = buildSessionCookieHeader(req, newSessionId, SESSION_TTL / 1000)
          }
        }
        res.writeHead(200, responseHeaders)
        res.end(JSON.stringify({ valid: isValid }))
        return
      }

      // [新增] 音乐搜索 API
      if (pathname === '/api/music/search' && req.method === 'GET') {
        const name = urlObj.searchParams.get('name') || ''
        const singer = urlObj.searchParams.get('singer') || ''
        const source = urlObj.searchParams.get('source') || 'kw'
        const type = urlObj.searchParams.get('type') || 'song' // 新增 type 参数: song, singer, album, playlist
        const limit = parseInt(urlObj.searchParams.get('limit') || '20')
        const page = parseInt(urlObj.searchParams.get('page') || '1')
        // 调用方显式要了 N 条时只取够 N 条（如本地音乐匹配一首歌），不传就是取该平台全量
        const requestedLimit = urlObj.searchParams.get('limit') ? parseInt(urlObj.searchParams.get('limit') || '0') : 0

        // [搜索分离] content=song|audiobook|all（默认 song）
        //   song      = 搜歌：剔除有声书条目（用户认可的「默认搜歌排除有声书」）
        //   audiobook = 搜有声书：只保留有声书条目
        //   all       = 不剔除，仅降权到末尾（旧行为，兼容第三方按数组解析）
        // 不传 content 时也按 song 处理，兑现「默认排除」约定。
        const contentMode = (urlObj.searchParams.get('content') || 'song').toLowerCase()

        if (!name) {
          res.writeHead(400); res.end('Missing name'); return
        }

        // 上游 v2.1.3 起把搜索返回从「数组」改成「{list,...}」，会打断 xiaomusic 这类按数组解析的第三方
        // （上游 issue #472）。这里保留对象结构不动，但给一个显式兼容出口：
        //   ?format=array  或 ?legacy=1  → 只返回 list 数组本体
        const wantArrayFormat = ['array', 'list'].includes((urlObj.searchParams.get('format') || '').toLowerCase())
          || urlObj.searchParams.get('legacy') === '1'
        // [有声书/口播分流] kw 等音源会把有声小说章节混进歌曲搜索（如《婚不由衷》里「一眼万年」8:48）。
        // 命中内容特征判据的条目标记 _isAudiobook；再按 content 决定剔除/只留/降权。
        // 判据经 600 条真实样本 + 13 条有声书栏目样本验证：抓全有声书、对正常歌曲零误伤；只看专辑名/歌名，不碰时长。
        const applyContentFilter = (list: any[]): void => {
          if (!Array.isArray(list) || !list.length) return
          const good: any[] = []       // 非有声书
          const bad: any[] = []        // 有声书
          for (const item of list) {
            if (!item || typeof item !== 'object') { good.push(item); continue }
            const albumName = item.albumName || item.meta?.albumName ||
              (typeof item.album === 'string' ? item.album : item.album?.name) || ''
            if (looksLikeAudiobook({ name: item.name, album: albumName })) {
              item._isAudiobook = true
              bad.push(item)
            } else {
              good.push(item)
            }
          }
          if (!bad.length && (contentMode === 'song' || contentMode === 'all')) return
          if (!good.length && contentMode === 'audiobook') return
          list.length = 0
          if (contentMode === 'audiobook') {
            list.push(...bad)
          } else if (contentMode === 'song') {
            list.push(...good)   // 剔除有声书
          } else {
            list.push(...good, ...bad)  // all：降权不删（旧行为）
          }
        }
        // 兼容 kglite 等旧调用点名称
        const demoteAudiobooks = applyContentFilter
        const sendSearchResult = (payload: any) => {
          // 上游音源偶发返回「丢反斜杠的 unicode 转义残留」歌名（u5b8cu6574u7248 = 完整版），
          // 音箱会直接显示脏名字，还会让缓存名守卫 409 误判。出口处统一修复。
          if (payload && Array.isArray(payload.list)) {
            fixTrackListNames(payload.list)
            applyContentFilter(payload.list)
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          const body = wantArrayFormat && payload && Array.isArray(payload.list) ? payload.list : payload
          res.end(JSON.stringify(body))
        }

        try {
          // 额外音源（Bilibili / 汽水）自带搜索实现，不经过 musicSdk（那个目录会被上游覆盖）
          if (extraSources.isExtraSource(source)) {
            // 歌手/专辑维度：汽水有真实体；B站没有，映射成「UP 主 / 关键词视频合集」（见 bilibili.ts）
            if (type === 'singer' || type === 'album') {
              // au 只实现了歌手搜索（audius.searchUsers），没有专辑实体（无 searchAlbums），
              // 所以只放行 singer 维度；用 isExtraSource 一刀切会误放行 album 导致 500。
              if (!(source === 'soda' || source === 'bili' || (source === 'au' && type === 'singer'))) {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({
                  success: false,
                  error: `${extraSources.displayName(source)} 暂不支持${type === 'singer' ? '歌手' : '专辑'}搜索，请切换到歌曲`,
                }))
                return
              }
              const data = type === 'singer'
                ? await extraSources.searchSingers(source, name, Math.max(1, page), Math.min(Math.max(requestedLimit || 20, 1), 50))
                : await extraSources.searchAlbums(source, name, Math.max(1, page), Math.min(Math.max(requestedLimit || 20, 1), 50))
              sendSearchResult({
                list: data.list,
                total: data.total,
                allPage: data.allPage,
                pageSize: requestedLimit || 20,
                fetchedPages: page,
                source,
              })
              return
            }
            if (type !== 'song') {
              // 歌单维度：汽水/B站/Audius 都实现了歌单搜索（extraSources.searchSongList）
              if (type === 'playlist') {
                const pageSize = requestedLimit > 0 ? Math.min(requestedLimit, 50) : 20
                const pageNo = Math.max(1, page)
                const d = await searchPlaylistBySource(source, name, pageNo, pageSize)
                sendSearchResult({
                  list: d.list,
                  total: d.total,
                  allPage: d.allPage,
                  pageSize,
                  fetchedPages: pageNo,
                  stopReason: 'extra-source',
                  hasMore: pageNo < d.allPage,
                  source,
                })
                return
              }
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({
                success: false,
                error: `${extraSources.displayName(source)} 暂不支持${type}搜索，请切换到歌曲`,
              }))
              return
            }
            const pageSize = requestedLimit > 0 ? Math.min(requestedLimit, 50) : 20
            const pageNo = requestedLimit > 0 ? Math.max(1, page) : 1
            // 不传 limit = 搜索界面用法：串行翻 3 页拼成 60 条，前端一次拿全量本地分页
            const data = requestedLimit > 0
              ? await extraSources.searchSongs(source, name, pageNo, pageSize)
              : await extraSources.searchAll(source, name)
            const list = requestedLimit > 0 ? data.list.slice(0, requestedLimit) : data.list
            sendSearchResult({
              list,
              total: data.total,
              allPage: data.allPage,
              pageSize,
              fetchedPages: (data as any).fetchedPages || pageNo,
              stopReason: 'extra-source',
              hasMore: requestedLimit > 0 ? pageNo < data.allPage : false,
              source,
            })
            return
          }

          // 酷狗概念版：自带搜索实现（与取链同签名体系），不进 musicSdk
          if (source === 'kglite') {
            if (type === 'playlist') {
              // 概念版没有独立歌单库：和歌单页/榜单一致，数据来自酷狗公共歌单（取链仍走概念版通道）
              const pageSize = requestedLimit > 0 ? Math.min(requestedLimit, 50) : 20
              const pageNo = Math.max(1, page)
              try {
                const d = await searchPlaylistBySource('kglite', name, pageNo, pageSize)
                sendSearchResult({
                  list: d.list,
                  total: d.total,
                  allPage: d.allPage,
                  pageSize,
                  fetchedPages: pageNo,
                  stopReason: 'kglite',
                  hasMore: pageNo < d.allPage,
                  source,
                })
              } catch (e: any) {
                res.writeHead(Number(e?.statusCode) === 400 ? 400 : 500, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: e?.message || '酷狗概念版歌单搜索失败' }))
              }
              return
            }
            const cookie = musicAccount.getCookie('kglite') || ''
            const pageSize = requestedLimit > 0 ? Math.min(requestedLimit, 50) : 20
            const pageNo = requestedLimit > 0 ? Math.max(1, page) : 1
            if (type === 'singer') {
              const data = await musicAccount.kglite.searchSinger(name, pageNo, pageSize, cookie)
              sendSearchResult({ list: data.list, total: data.total, allPage: data.allPage, pageSize, fetchedPages: pageNo, source })
              return
            }
            if (type === 'album') {
              const data = await musicAccount.kglite.searchAlbum(name, pageNo, pageSize, cookie)
              sendSearchResult({ list: data.list, total: data.total, allPage: data.allPage, pageSize, fetchedPages: pageNo, source })
              return
            }
            const data = requestedLimit > 0
              ? await musicAccount.kglite.searchSongs(name, pageNo, pageSize, cookie)
              : await musicAccount.kglite.searchKgliteAll(name, cookie)
            const list = requestedLimit > 0 ? data.list.slice(0, requestedLimit) : data.list
            // 概念版搜索接口本身不给封面：用同一关键词的酷狗主站搜索结果按 hash 回填
            // （酷狗与概念版共用 FileHash，命中率高）。失败不影响搜索本身。
            if (list.some((s: any) => !s.img)) {
              try {
                const kgList = await searchByPlatform('kg', name)
                const imgByHash = new Map<string, string>()
                for (const it of kgList) {
                  const h = String(it?.songmid || it?.hash || '').toLowerCase()
                  if (h && it?.img) imgByHash.set(h, String(it.img))
                }
                for (const s of list as any[]) {
                  if (s.img) continue
                  const h = String(s.hash || s.songmid || '').toLowerCase()
                  const img = imgByHash.get(h)
                  if (img) s.img = img
                }
              } catch { /* 回填失败就保持无封面，不阻塞搜索 */ }
            }
            // kglite 歌曲分支不走 sendSearchResult（它要按 hash 回填封面后直发），
            // 同样要在出口修复转义残留歌名
            fixTrackListNames(list)
            demoteAudiobooks(list)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              list,
              total: data.total,
              allPage: data.allPage,
              pageSize,
              fetchedPages: data.fetchedPages || pageNo,
              stopReason: 'kglite',
              hasMore: requestedLimit > 0 ? pageNo < data.allPage : false,
              source,
            }))
            return
          }

          // 聚合搜索：并行查多个源，合并列表并给每个条目打上来源标记
          if (source === 'all') {
            const pageSize = requestedLimit > 0 ? Math.min(requestedLimit, 50) : 20
            const pageNo = requestedLimit > 0 ? Math.max(1, page) : 1
            const cookie = musicAccount.getCookie('kglite') || ''
            const sources = ['wy', 'tx', 'kw', 'kg', 'mg', 'bili', 'soda', 'kglite', 'au']
            // au 的 Audius 搜索超时 15s，远长于其它聚合源；聚合用 allSettled 无单源闸，
            // 抽风时会拖住整批。这里给 au 单套一个 3s 软闸，超时按空结果处理。
            const auSearch = <T>(p: Promise<T>): Promise<T | null> => Promise.race([
              p,
              new Promise<null>(resolve => setTimeout(() => resolve(null), 3000)),
            ])
            const settled = await Promise.allSettled(sources.map(async (src) => {
              // 歌单维度：各平台用各自的歌单搜索（wy 专用 searchPlaylist，tx/kg/kw/mg 走 songList.search，
              // soda/bili/au 走 extraSources，kglite 取酷狗公共歌单）。au 沿用聚合的 3s 软闸。
              if (type === 'playlist') {
                try {
                  const p = searchPlaylistBySource(src, name, pageNo, pageSize)
                  const d = src === 'au' ? await auSearch(p) : await p
                  return d ? d.list : []
                } catch (e) {
                  return []
                }
              }
              // 歌手/专辑维度：musicSdk 源走 extendSearch，kglite 走专用实现，soda 走 extraSources；bili 无此维度
              if (type === 'singer' || type === 'album') {
                if (extraSources.isExtraSource(src)) {
                  if (src !== 'soda' && src !== 'bili' && !(src === 'au' && type === 'singer')) return []
                  const d = type === 'singer'
                    ? (src === 'au' ? await auSearch(extraSources.searchSingers(src, name, pageNo, pageSize)) : await extraSources.searchSingers(src, name, pageNo, pageSize))
                    : await extraSources.searchAlbums(src, name, pageNo, pageSize)
                  return d ? (d.list || []).map((it: any) => ({ ...it, source: src })) : []
                }
                if (src === 'kglite') {
                  const d = type === 'singer'
                    ? await musicAccount.kglite.searchSinger(name, pageNo, pageSize, cookie)
                    : await musicAccount.kglite.searchAlbum(name, pageNo, pageSize, cookie)
                  return d.list
                }
                const ext = musicSdk[src]?.extendSearch
                const fn = type === 'singer' ? ext?.searchSinger : ext?.searchAlbum
                if (typeof fn !== 'function') return []
                const d = await fn.call(ext, name, pageNo, pageSize)
                return (d.list || []).map((it: any) => ({ ...it, source: src }))
              }
              if (extraSources.isExtraSource(src)) {
                const d = src === 'au'
                  ? await auSearch(extraSources.searchSongs(src, name, pageNo, pageSize))
                  : await extraSources.searchSongs(src, name, pageNo, pageSize)
                return d ? (d.list || []).map((it: any) => ({ ...it, source: src })) : []
              }
              if (src === 'kglite') {
                const d = await musicAccount.kglite.searchSongs(name, pageNo, pageSize, cookie)
                return d.list
              }
              const api = musicSdk[src]?.musicSearch
              if (!api || typeof api.search !== 'function') return []
              const d = await api.search(name, pageNo, pageSize)
              return (d.list || []).map((it: any) => ({ ...it, source: src }))
            }))
            const merged: any[] = []
            let failed = 0
            for (const r of settled) {
              if (r.status === 'fulfilled') merged.push(...r.value)
              else failed++
            }
            sendSearchResult({
              list: merged,
              total: merged.length,
              allPage: 1,
              pageSize: merged.length,
              fetchedPages: 1,
              stopReason: 'aggregate',
              hasMore: false,
              source,
              failedSources: failed,
            })
            return
          }

          if (!musicSdk[source]) {
            throw new Error(`Source ${source} is not supported`)
          }

          // 搜索结果统一成对象返回：list 是去重后的条目，total/allPage 是平台自报值（可能不可信），
          // fetchedPages 是本次实际取到的页数，hasMore 表示被页数墙或预算截断、还有数据没取到。
          let result: any
          if (type === 'song') {
            const api = musicSdk[source].musicSearch
            // 调用方显式带了 limit 时，走「第 page 页、每页 limit 条」的传统分页（本地音乐的在线匹配靠它翻页）；
            // 不带 limit 才是搜索界面的用法：按各源 musicSearch.js 里实测出的 limit 取全量。
            const singlePage = requestedLimit > 0
            const startPage = singlePage ? page : 1
            const pageSize: number = singlePage
              ? Math.min(requestedLimit, api.limit || 20)
              : (api.limit || 20)
            // 前端「聚合搜索」是 8 个源同时扇出，每源都取全量会让首屏载荷到 1.3MB（kw 一家 482KB）。
            // 它只渲染前几页（本地分页 20 条/页），所以显式传 maxItems 收紧条数上限；
            // 单平台搜索/第三方调用不传，行为完全不变。
            const requestedMaxItems = urlObj.searchParams.has('maxItems')
              ? clampSearchMaxItems(urlObj.searchParams.get('maxItems'))
              : 0
            const startedAt = Date.now()
            const first: any = await searchWithRetry(`${source} 搜索`, () => api.search(name, startPage, pageSize))
            const firstList: any[] = (first && first.list) || []
            const rawTotal = first && typeof first.total === 'number' && first.total > 0 ? first.total : firstList.length
            const rawAllPage = first && typeof first.allPage === 'number' && first.allPage > 0
              ? first.allPage
              : Math.ceil(rawTotal / pageSize)
            // 平台自报的 total/allPage 不可全信（tx 报 45206 条 = 754 页，实测取不到那么多），
            // 所以取数上限是「allPage 推算 + 页数墙 + 条数预算 + 时间预算」四重收紧，而不是照 total 硬翻页。
            const SEARCH_PAGE_CAP = 60
            // 默认 1200（单平台搜索：用户明确选了某个平台，想要更长的可翻页列表）；
            // 聚合搜索由前端传 maxItems 收紧到 300 条，翻页预算同步减少，首屏载荷从 1.3MB 降到 ~850KB。
            const SEARCH_MAX_ITEMS = requestedMaxItems > 0 ? requestedMaxItems : 1200
            // 首屏搜索的时间预算。原来是 15000ms，实测「晴天」这种大词要串行翻十几到几十页：
            // wy 300 条 5.9s、tx 1000 条 8.0s、kw 3556 条 5.7s、mg 437 条 8.7s，
            // 而平台单页只要 0.1~0.7s —— 用户干等 6~9 秒才看到第一屏，代价太大。
            // 压到 3s 后各平台能拿 150~1800 条（前端本地分页每页 20~100 条，够翻很多页），
            // 没取完的部分按 hasMore 提示，功能语义不变。
            const SEARCH_MAX_MS = 3000
            const capPages = singlePage ? startPage : Math.max(1, Math.min(
              Number.isFinite(rawAllPage) ? rawAllPage : 1,
              SEARCH_PAGE_CAP
            ))

            const seen = new Set<string>()
            const allSongs: any[] = []
            const pushItems = (pageList: any[]): number => {
              // 返回本页贡献的新条目数（0 表示整页都是已见过的 → 平台已开始回绕）
              let fresh = 0
              for (const item of pageList) {
                const key = `${source}_${item.id ?? item.songmid ?? item.mid ?? item.hash ?? item.copyrightId ?? item.strMediaMid ?? `${item.name || ''}-${item.singer || ''}`}`
                if (seen.has(key)) continue
                seen.add(key)
                allSongs.push(item)
                fresh++
              }
              return fresh
            }
            pushItems(firstList)

            // 必须串行翻页：2026-10-09 实测并发（3 路）取 kw 同一关键词三次只拿回 3000/2000/2000 条
            // （串行是 3045 条），tx 并发 60 页只回 240 条 —— 平台在快速连发时会返回重复或漂移的页。
            let fetchedPages = startPage
            let stopReason = 'all-pages'
            for (let p = startPage + 1; p <= capPages; p++) {
              // 留 800ms 余量再判断：这个检查在「发请求之前」，若只剩不到 800ms 还发一页，
              // 单页 0.7~2.5s（mg 的 jadeite 实测）就会把总耗时拖到预算之外（实测首屏 3.5~8s）。
              if (Date.now() - startedAt > SEARCH_MAX_MS - 800) { stopReason = 'time-budget'; break }
              if (allSongs.length >= SEARCH_MAX_ITEMS) { stopReason = 'item-budget'; break }
              let pageData: any
              try {
                pageData = await api.search(name, p, pageSize)
              } catch (e) {
                // 平台自己的页数墙（kg 的 try max num 等）：撞到就到此为止
                stopReason = 'page-wall'
                break
              }
              const pageList: any[] = (pageData && pageData.list) || []
              fetchedPages = p
              if (pageList.length === 0) { stopReason = 'empty-page'; break }
              if (pushItems(pageList) === 0) { stopReason = 'repeat-page'; break }
            }
            if (singlePage) {
              stopReason = 'single-page'
            } else if (fetchedPages < capPages && stopReason === 'all-pages') {
              stopReason = 'page-cap'
            }

            const list = requestedLimit > 0 ? allSongs.slice(0, requestedLimit) : allSongs
            // 取完一整轮（empty-page/repeat-page/all-pages）就不算还有剩，别用「条数 < 平台报的 total」误判：
            // kw 报 3600 条里本身就含跨页重复，串行取到第 18 页也只有 3045 条新内容。
            const finished = stopReason === 'empty-page' || stopReason === 'repeat-page' || stopReason === 'all-pages'
            result = {
              list,
              total: rawTotal,
              allPage: rawAllPage,
              pageSize,
              fetchedPages,
              stopReason,
              hasMore: singlePage ? firstList.length >= pageSize : !finished,
              source,
            }
          } else if (type === 'singer') {
            if (!musicSdk[source].extendSearch || !musicSdk[source].extendSearch.searchSinger) {
              // 能力缺失属客户端问题：返回 400 + 中文提示，别用 500 让界面弹出「服务器错误」
              throw Object.assign(new Error(`音源 ${source} 暂不支持歌手搜索`), { statusCode: 400 })
            }
            const searchData: any = await searchWithRetry(`${source} 歌手搜索`, () => musicSdk[source].extendSearch.searchSinger(name, page, limit))
            result = { list: searchData.list || [], total: searchData.total || 0, allPage: searchData.allPage || 1, pageSize: limit, fetchedPages: page, source }
          } else if (type === 'album') {
            if (!musicSdk[source].extendSearch || !musicSdk[source].extendSearch.searchAlbum) {
              throw Object.assign(new Error(`音源 ${source} 暂不支持专辑搜索`), { statusCode: 400 })
            }
            const searchData: any = await searchWithRetry(`${source} 专辑搜索`, () => musicSdk[source].extendSearch.searchAlbum(name, page, limit))
            result = { list: searchData.list || [], total: searchData.total || 0, allPage: searchData.allPage || 1, pageSize: limit, fetchedPages: page, source }
          } else if (type === 'playlist') {
            const searchData = await searchWithRetry(`${source} 歌单搜索`, () => searchPlaylistBySource(source, name, page, limit))
            result = { list: searchData.list, total: searchData.total, allPage: searchData.allPage, pageSize: limit, fetchedPages: page, source }
          } else {
            throw Object.assign(new Error(`搜索类型不合法：${type}`), { statusCode: 400 })
          }

          // kg 风控兜底（r73 方案1.5）：Web 端点（songsearch.kugou.com）被风控秒回空列表
          // （实测 30min 216 次探测 83% 空返回，SDK 层退避重试见 kg/musicSearch.js）。
          // 这里再加一层同平台协议兜底——概念版端点（complexsearch.kugou.com，kglite 通道）
          // 是完全独立的端点+协议，实测 12 连打 0 空返回。结果标 source:'kglite'，取链走账号通道。
          if (source === 'kg' && type === 'song' && (!result.list || result.list.length === 0)) {
            try {
              const liteCookie = musicAccount.getCookie('kglite') || ''
              const liteData: any = requestedLimit > 0
                ? await musicAccount.kglite.searchSongs(name, Math.max(1, page), Math.min(requestedLimit, 50), liteCookie)
                : await musicAccount.kglite.searchKgliteAll(name, liteCookie)
              const liteList: any[] = Array.isArray(liteData?.list) ? liteData.list : []
              if (liteList.length > 0) {
                console.warn(`[搜索] kg Web端点空返回（疑似风控），已用概念版端点兜底：${name}（${liteList.length} 条）`)
                result = {
                  list: requestedLimit > 0 ? liteList.slice(0, requestedLimit) : liteList,
                  total: Number(liteData?.total) || liteList.length,
                  allPage: Number(liteData?.allPage) || 1,
                  pageSize: requestedLimit > 0 ? requestedLimit : 20,
                  fetchedPages: 1,
                  stopReason: 'kglite-fallback',
                  hasMore: false,
                  source: 'kglite',
                }
              }
            } catch (liteErr: any) {
              console.warn(`[搜索] kg 概念版兜底也失败：${liteErr?.message || liteErr}`)
            }
          }

          fs.appendFileSync(path.join(process.cwd(), 'debug.txt'), `[Search] Source: ${source}, Type: ${type}, Query: ${name}, FetchedPages: ${result.fetchedPages}, Returned: ${result.list.length}, PlatformTotal: ${result.total}\n`)
          sendSearchResult(result)
        } catch (err: any) {
          const msg = String(err?.message || '')
          // 平台侧超时不是「服务器错误」：给 504 + 能看懂的提示，别让界面弹红色 500
          const isTimeout = /timeout|timed out|ETIMEDOUT|请求超时|socket hang up/i.test(msg)
          const status = Number(err?.statusCode) === 400 ? 400 : (isTimeout ? 504 : 500)
          const friendly = isTimeout ? `搜索超时（${source} 暂时没有响应），请稍后重试或换个音源` : msg
          if (status >= 500) {
            fs.appendFileSync(path.join(process.cwd(), 'debug.txt'), `[Search Error] ${msg}\n${err.stack}\n`)
            console.error(err)
          } else {
            console.warn(`[搜索] 请求被拒绝（${status}）：${friendly}`)
          }
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: friendly, code: status }))
        }
        return
      }

      // [新增] 搜索提示 (TipSearch) API
      // P2-1（上游「聚合搜索关键词联想」）：source=all 时并发五个 musicSdk 源，
      // kglite 转 kg；bili/soda 无平台联想接口，诚实返回 []。不动前端键盘绑定。
      // 17 项加固：name 截断 100 字、全局并发上限、in-flight 单飞、异常记日志、no-store。
      if (pathname === '/api/music/tipSearch' && req.method === 'GET') {
        const name = (urlObj.searchParams.get('name') || '').slice(0, TIP_QUERY_MAX_LEN)
        const source = urlObj.searchParams.get('source') || 'kw'
        const empty = () => {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end('[]')
        }
        if (!name) { empty(); return }
        if (source === 'bili') {
          // B站联想走 s.search.bilibili.com/main/suggest（不依赖 musicSdk，自建带 10min 缓存）
          extraSources.bilibiliTips(name).then(tips => {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            res.end(JSON.stringify(tips))
          }).catch(() => empty())
          return
        }
        const providers = resolveTipProviders(source)
        if (providers.length === 0) { empty(); return }
        // 超限时快速失败：快速打字的旧请求本就该被前端 AbortController 丢弃，
        // 排队只会让慢请求越堆越多（musicSdk 的 tipSearch 没有 abort 入口）。
        if (!acquireTipGroupSlot()) { empty(); return }
        try {
          const groups = await Promise.all(providers.map(async provider => {
            const cached = getCachedTips(provider, name)
            if (cached) return cached
            const sdk = musicSdk[provider]
            if (!sdk || !sdk.tipSearch || typeof sdk.tipSearch.search !== 'function') return []
            const tips = await fetchTipsWithSingleFlight(provider, name, q => sdk.tipSearch.search(q))
            setCachedTips(provider, name, tips)
            return tips
          }))
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(mergeTipGroups(groups, name)))
        } catch (err: any) {
          console.warn(`[TipSearch] 聚合取词异常 source=${source} name=${name} err=${err?.message || err}`)
          empty()
        } finally {
          releaseTipGroupSlot()
        }
        return
      }

      // [新增] 获取歌手详情 API
      if (pathname === '/api/music/artistDetail' && req.method === 'GET') {
        const id = urlObj.searchParams.get('id')
        const source = urlObj.searchParams.get('source') || 'wy'
        if (!id) {
          res.writeHead(400); res.end('Missing id'); return
        }
        // 额外音源（汽水有真实艺人；B站映射成 UP 主名片；Audius 有 getUserCard）；
        // kglite 与酷狗同 ID 体系，转调 kg 的实现
        if (extraSources.isExtraSource(source)) {
          if (!(source === 'soda' || source === 'bili' || source === 'au')) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: `${extraSources.displayName(source)} 暂不支持歌手详情` }))
            return
          }
          try {
            const data = await extraSources.getArtistDetail(source, id)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(data))
          } catch (err: any) {
            res.writeHead(500); res.end(err.message)
          }
          return
        }
        const detailSource = source === 'kglite' ? 'kg' : source
        if (typeof musicSdk[detailSource]?.extendDetail?.getArtistDetail !== 'function') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: `音源 ${source} 暂不支持歌手详情` }))
          return
        }
        try {
          const data = await musicSdk[detailSource].extendDetail.getArtistDetail(id)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(data))
        } catch (err: any) {
          res.writeHead(500); res.end(err.message)
        }
        return
      }

      // [新增] 获取歌手专辑列表 API
      if (pathname === '/api/music/artistAlbums' && req.method === 'GET') {
        const id = urlObj.searchParams.get('id')
        const source = urlObj.searchParams.get('source') || 'wy'
        const page = parseInt(urlObj.searchParams.get('page') || '1')
        // B站只有 UP 主，没有 artist id 索引；带上名称可以直接用于展示/兜底
        const artistNameParam = urlObj.searchParams.get('name') || ''
        if (!id) {
          res.writeHead(400); res.end('Missing id'); return
        }
        if (extraSources.isExtraSource(source)) {
          if (source !== 'soda' && source !== 'bili') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: `${extraSources.displayName(source)} 暂不支持歌手专辑列表` }))
            return
          }
          try {
            const data = await extraSources.getArtistAlbums(source, id, Math.max(1, page), 30, artistNameParam)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(data))
          } catch (err: any) {
            res.writeHead(500); res.end(err.message)
          }
          return
        }
        const albumsSource = source === 'kglite' ? 'kg' : source
        if (typeof musicSdk[albumsSource]?.extendDetail?.getArtistAlbums !== 'function') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: `音源 ${source} 暂不支持歌手专辑列表` }))
          return
        }
        try {
          const data = await musicSdk[albumsSource].extendDetail.getArtistAlbums(id, page)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(data))
        } catch (err: any) {
          res.writeHead(500); res.end(err.message)
        }
        return
      }

      // [新增] 获取歌手歌曲 API（循环拉取全部，前端分页）
      if (pathname === '/api/music/artistSongs' && req.method === 'GET') {
        const id = urlObj.searchParams.get('id')
        const source = urlObj.searchParams.get('source') || 'wy'
        const order = urlObj.searchParams.get('order') || 'hot'
        // B站没有艺人 id 索引：必须拿 UP 主名当关键词去搜视频，再按 mid 过滤
        const artistName = urlObj.searchParams.get('name') || ''
        if (!id) {
          res.writeHead(400); res.end('Missing id'); return
        }
        try {
          const PAGE_SIZE = 100
          const configuredMaxPages = Number((global.lx.config as any)?.['artist.maxFetchPages'])
          const MAX_PAGES = Number.isFinite(configuredMaxPages) && configuredMaxPages > 0
            ? Math.min(Math.floor(configuredMaxPages), 100)
            : 20
        if (typeof musicSdk[source]?.extendDetail?.getArtistSongs !== 'function') {
          // 额外音源（汽水真实艺人 / B站 UP 主）；kglite 与酷狗同 ID 体系，转调 kg 的实现
          const detailSource = source === 'kglite' ? 'kg' : source
          const useExtra = extraSources.isExtraSource(source) && (source === 'soda' || source === 'bili' || source === 'au')
          if (!useExtra && typeof musicSdk[detailSource]?.extendDetail?.getArtistSongs !== 'function') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: `音源 ${source} 暂不支持歌手歌曲列表` }))
            return
          }
          try {
            let allSongs: any[] = []
            // 时间预算：kw/kg 的热门歌手有 1000+ 首，逐页拉完要 4~5 秒，界面一直转圈。
            // 前端本来就是本地分页，给 5 秒/最多这么多页已经够用，超了就带着已有结果返回。
            const songsStartedAt = Date.now()
            const ARTIST_SONGS_BUDGET_MS = 5000
            for (let p = 1; p <= MAX_PAGES; p++) {
              if (Date.now() - songsStartedAt > ARTIST_SONGS_BUDGET_MS) {
                console.log(`[歌手歌曲] ${source}/${id} 已取 ${allSongs.length} 首，超出时间预算提前返回`)
                break
              }
              const data = useExtra
                ? await extraSources.getArtistSongs(source, id, p, PAGE_SIZE, artistName)
                : await musicSdk[detailSource].extendDetail.getArtistSongs(id, p, PAGE_SIZE, order)
              const pageList: any[] = data.list || []
              allSongs = allSongs.concat(pageList)
              const total = Number(data.total) || 0
              if (pageList.length < PAGE_SIZE || (total > 0 && allSongs.length >= total)) break
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(allSongs))
          } catch (err: any) {
            res.writeHead(500); res.end(err.message)
          }
          return
        }
        let allSongs: any[] = []
        const songsStartedAt = Date.now()
        const ARTIST_SONGS_BUDGET_MS = 5000
        for (let p = 1; p <= MAX_PAGES; p++) {
          if (Date.now() - songsStartedAt > ARTIST_SONGS_BUDGET_MS) {
            console.log(`[歌手歌曲] ${source}/${id} 已取 ${allSongs.length} 首，超出时间预算提前返回`)
            break
          }
          const data = await musicSdk[source].extendDetail.getArtistSongs(id, p, PAGE_SIZE, order)
          const pageList: any[] = data.list || []
          allSongs = allSongs.concat(pageList)
          const total = Number(data.total) || 0
          if (pageList.length < PAGE_SIZE || (total > 0 && allSongs.length >= total)) break
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(allSongs))
        } catch (err: any) {
          res.writeHead(500); res.end(err.message)
        }
        return
      }

      // [新增] 获取专辑歌曲 API
      if (pathname === '/api/music/albumSongs' && req.method === 'GET') {
        const id = urlObj.searchParams.get('id')
        const source = urlObj.searchParams.get('source') || 'wy'
        if (!id) {
          res.writeHead(400); res.end('Missing id'); return
        }
        // 额外音源（汽水真实专辑 / B站关键词视频合集）；kglite 与酷狗同 ID 体系，转调 kg 的实现
        if (extraSources.isExtraSource(source)) {
          if (source !== 'soda' && source !== 'bili') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: `${extraSources.displayName(source)} 暂不支持专辑歌曲列表` }))
            return
          }
          try {
            const data = await extraSources.getAlbumSongs(source, id)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(data))
          } catch (err: any) {
            const raw = String(err?.message || '')
            const notFound = /不存在|已下架|not found|no such|get album list error/i.test(raw)
            res.writeHead(notFound ? 404 : 500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: notFound ? `这个专辑暂时取不到歌曲（${extraSources.displayName(source)} 可能已下架或不是标准专辑）` : raw }))
          }
          return
        }
        const albumSongsSource = source === 'kglite' ? 'kg' : source
        if (typeof musicSdk[albumSongsSource]?.extendDetail?.getAlbumSongs !== 'function') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: `音源 ${source} 暂不支持专辑歌曲列表` }))
          return
        }
        try {
          const data = await musicSdk[albumSongsSource].extendDetail.getAlbumSongs(id)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(data))
        } catch (err: any) {
          // 上游「专辑不存在/已下架」按 404 返回，别让界面弹出 500 + 英文原文（咪咕会报 Get album list error.）
          const raw = String(err?.message || '')
          const notFound = /不存在|已下架|not found|no such|get album list error|album not exist/i.test(raw)
          res.writeHead(notFound ? 404 : 500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: notFound ? `这个专辑暂时取不到歌曲（${source} 可能已下架或不是标准专辑）` : raw }))
        }
        return
      }

      // ===== 有声书栏目 API（2026-12）=====
      // 统一书→集模型，kw/bili/wy/tingreader 四源；取链复用 /api/music/url，本路由只做聚合。

      // ---- Ting Reader NAS 账号管理（管理员配置，全局共用；密码加密） ----
      // GET：登录用户可取脱敏列表（供有声书页下拉）；写操作/测试需管理员头。
      if (pathname === '/api/music/audiobook/tingreader/nas' && req.method === 'GET') {
        // 两种调用方：后台管理页带 x-frontend-auth（管理员）；播放器前台带 x-user-token（登录用户）。
        const isAdmin = req.headers['x-frontend-auth'] === global.lx.config['admin.password']
        const username = verifyUserAuth(req)
        if (!isAdmin && !username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, nas: tingAccounts.listNas() }))
        return
      }
      if (pathname === '/api/music/audiobook/tingreader/nas' && (req.method === 'POST' || req.method === 'PUT')) {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(body => {
          try {
            const parsed = JSON.parse(body || '{}')
            const n = tingAccounts.saveNas({
              id: parsed.id, name: parsed.name,
              internalUrl: parsed.internalUrl, publicUrl: parsed.publicUrl,
              username: parsed.username, password: parsed.password,
            })
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, nas: n }))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e?.message || '保存 NAS 失败' }))
          }
        })
        return
      }
      if (pathname === '/api/music/audiobook/tingreader/nas' && req.method === 'DELETE') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(body => {
          try {
            const parsed = JSON.parse(body || '{}')
            const ok = tingAccounts.deleteNas(String(parsed.id || ''))
            res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: ok, message: ok ? '已删除' : 'NAS 不存在' }))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e?.message || '删除失败' }))
          }
        })
        return
      }
      if (pathname === '/api/music/audiobook/tingreader/nas/test' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const parsed = JSON.parse(body || '{}')
            const nas = tingAccounts.getNasById(String(parsed.id || ''))
            if (!nas) throw new Error('NAS 不存在')
            // 遍历配置里有的地址（内网优先），任一可登录即算通过，回传命中的那条
            const candidates = [nas.internalUrl, nas.publicUrl].filter(Boolean)
            if (!candidates.length) throw new Error('该 NAS 未配置地址')
            let last: any = null
            for (const baseUrl of candidates) {
              const r = await tingAdapter.testConnection(nas, String(baseUrl))
              last = { ...r, baseUrl }
              if (r.ok) break
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(last || { ok: false, message: '测试失败' }))
          } catch (e: any) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, message: e?.message || '测试失败' }))
          }
        })
        return
      }
      // Ting Reader 封面代理：浏览器 img 直连第三方图床会被防盗链拦截，这里用 NAS 凭证服务端代取。
      // 公开路由（img 标签无鉴权头），但只允许代理已配置 NAS 的封面，且加缓存避免重复拉取。
      if (pathname === '/api/music/audiobook/tingreader/cover' && req.method === 'GET') {
        const nasId = urlObj.searchParams.get('nasId') || ''
        const coverPath = urlObj.searchParams.get('path') || ''
        const nas = tingAccounts.getNasById(nasId)
        if (!nas || !coverPath) {
          res.writeHead(404); res.end(); return
        }
        // 封面 path 既可能是第三方 http(s) 外链，也可能是 NAS 本地路径（/vol1/...），
        // 两者 Ting Reader /api/proxy/cover 都支持。校验在 checkTingCoverPath 里：
        // 本地只放行 NAS 书库卷前缀、外链只放行已登记封面域名，其余一律明确报错（不做开放代理）。
        const pathCheck = tingAdapter.checkTingCoverPath(coverPath)
        if (!pathCheck.ok) {
          res.writeHead(pathCheck.status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: pathCheck.message }))
          return
        }
        try {
          const img = await tingAdapter.fetchCover(nas, coverPath)
          if (!img) { res.writeHead(404); res.end(); return }
          // Ting Reader 对个别封面返回 application/octet-stream，但二进制其实是图片；按魔数纠正 content-type
          let ct = img.contentType
          if (!/^image\//i.test(ct)) {
            const b = img.buffer
            if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) ct = 'image/jpeg'
            else if (b.slice(0, 4).toString('ascii') === '\x89PNG') ct = 'image/png'
            else if (b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP') ct = 'image/webp'
            else ct = 'image/jpeg'
          }
          res.writeHead(200, {
            'Content-Type': ct,
            'Cache-Control': 'public, max-age=86400',
          })
          res.end(img.buffer)
        } catch {
          res.writeHead(404); res.end()
        }
        return
      }

      // 有声书裸封面同源代理兜底（C12）：酷我/QQ/咪咕等外链防盗链时前端 onerror 切到这里
      if (pathname === '/api/music/audiobook/cover' && (req.method === 'GET' || req.method === 'HEAD')) {
        const rawUrl = urlObj.searchParams.get('u') || ''
        abCoverProxy.proxyAudiobookCover(req, res, rawUrl)
        return
      }

      // zues-ting 网关封面代理：网关源封面（番茄 HEIC/部分图床防盗链）经网关 /cover 转 JPEG 并缓存。
      // 公开路由（<img> 带不了登录头）；只允许白名单域名，防开放代理。
      if (pathname === '/api/music/audiobook/gateway/cover' && (req.method === 'GET' || req.method === 'HEAD')) {
        const rawUrl = urlObj.searchParams.get('u') || ''
        gwAdapter.proxyGatewayCover(req, res, rawUrl)
        return
      }

      // zues-ting 网关本地流代理：插件解密后的缓存音频（/audio/stream?...）浏览器访问不到网关，
      // 由 lxserver 透传（Range 支持）。公开路由（<audio> 带签名参数，无需登录头）；
      // 只允许代理网关 /audio/stream 路径，签名校验在网关侧（HMAC+2h 过期）。
      if (pathname === '/api/music/audiobook/gateway/local-audio' && (req.method === 'GET' || req.method === 'HEAD')) {
        const upstreamPath = urlObj.searchParams.get('u') || ''
        gwAdapter.proxyGatewayLocalAudio(req, res, upstreamPath)
        return
      }

      // zues-ting 网关上游音频代理（/audio/proxy?...）：上游只认特定 UA（荔枝 FM CDN 只放行 okhttp UA）时，
      // 由网关带插件 headers 回源并透传 Range/206；这里再由 lxserver 同源转一次（浏览器访问不到网关）。
      if (pathname === '/api/music/audiobook/gateway/proxy-audio' && (req.method === 'GET' || req.method === 'HEAD')) {
        const upstreamPath = urlObj.searchParams.get('u') || ''
        gwAdapter.proxyGatewayProxyAudio(req, res, upstreamPath)
        return
      }

      // [有声书-断点续播] 分用户进度（仅登录用户；未登录前端降级）
      if (pathname === '/api/music/audiobook/progress') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        if (req.method === 'GET') {
          const source = urlObj.searchParams.get('source') || ''
          const bookId = urlObj.searchParams.get('bookId') || ''
          const data = source && bookId
            ? { book: getBookProgress(username, source, bookId) }
            : getAudiobookProgress(username)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(data))
          return
        }
        if (req.method === 'POST') {
          void readBody(req).then(body => {
            try {
              const b = JSON.parse(body)
              if (b.clear && b.source && b.bookId && b.chapterId) {
                clearChapterProgress(username, b.source, b.bookId, b.chapterId)
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: true }))
                return
              }
              // G7-06：试听片段不是整集，门禁掉进度（避免流结尾 95% 判据误标「已播完」并清零断点）
              if (b.isPreview === true) {
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: true, skipped: 'preview' }))
                return
              }
              // G7-06：声明时长（/detail）优先于流时长；无声明时长且流时长明显过短（<60s）时
              // 不把流时长当分母，避免高码率短试听被误判「已播完」。
              const declaredSec = Number(b.declaredSec)
              const streamSec = Number(b.duration)
              const dur = Number.isFinite(declaredSec) && declaredSec > 0
                ? declaredSec
                : (Number.isFinite(streamSec) && streamSec >= 60 ? streamSec : 0)
              const saved = setChapterProgress(username, {
                source: b.source, bookId: b.bookId, title: b.title,
                chapterId: b.chapterId, chapterTitle: b.chapterTitle,
                position: b.position, duration: dur,
              })
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: !!saved, book: saved }))
            } catch (e: any) {
              console.error('[有声书进度] 保存失败:', e)
              if (!res.headersSent) {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: 'Invalid progress' }))
              }
            }
          }).catch((e: any) => {
            console.error('[有声书进度] 读取请求体失败:', e)
            if (!res.headersSent) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: 'Bad request' }))
            }
          })
          return
        }
        res.writeHead(405); res.end('Method Not Allowed'); return
      }
      if (pathname === '/api/music/audiobook/sources' && req.method === 'GET') {
        try {
          const sources = await getAudiobookSources()
          const caps = musicAccount.getSourceCapabilities(verifyUserAuth(req) || undefined)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ sources, capabilities: caps }))
        } catch {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ sources: AUDIOBOOK_SOURCES, capabilities: {} }))
        }
        return
      }
      // Ting Reader 合集列表：全 NAS 的合集 + 未分组孤儿书（公开，与 recommend 一致）
      if (pathname === '/api/music/audiobook/tingreader/series' && req.method === 'GET') {
        try {
          const nasId = urlObj.searchParams.get('nasId') || ''
          const data = await getTingSeries(req, nasId)
          sendJson(req, res, 200, data)
        } catch (err: any) {
          console.error('[有声书] Ting Reader 合集加载失败:', err)
          sendJson(req, res, 500, { error: err?.message || '合集加载失败', groups: [], orphans: [] })
        }
        return
      }
      // Ting Reader 合集整组连播：一次拿齐合集内所有书的所有章节，组装成可播 songInfo + _abProgress
      // G7-03 / C6：30min 内存缓存 + inflight 去重 + 24h 磁盘缓存 + 分段加载（7MB/7473 集）
      const seriesCache = new Map<string, { at: number; data: any }>()
      const seriesInflight = new Map<string, Promise<any>>()
      const SERIES_DISK_DIR = path.join(global.lx.dataPath, 'audiobook', 'series-disk-cache')
      const SERIES_DISK_TTL = 24 * 60 * 60 * 1000
      const seriesDiskFile = (id: string) => {
        const hash = crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 24)
        return path.join(SERIES_DISK_DIR, `series_${hash}.json`)
      }
      const readSeriesDisk = (id: string): any | null => {
        try {
          const f = seriesDiskFile(id)
          if (!fs.existsSync(f)) return null
          const st = fs.statSync(f)
          if (Date.now() - st.mtimeMs > SERIES_DISK_TTL || st.size <= 2) return null
          return JSON.parse(fs.readFileSync(f, 'utf8'))
        } catch { return null }
      }
      const writeSeriesDisk = (id: string, data: any) => {
        try {
          fs.mkdirSync(SERIES_DISK_DIR, { recursive: true })
          const f = seriesDiskFile(id)
          const tmp = `${f}.tmp`
          fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
          fs.renameSync(tmp, f)
        } catch (e) { console.warn('[有声书] 合集磁盘缓存写入失败:', e) }
      }
      if (pathname === '/api/music/audiobook/tingreader/series/chapters' && req.method === 'GET') {
        const t0 = Date.now()
        const id = urlObj.searchParams.get('id') || '' // `${nasId}:${seriesId}`
        const offset = Math.max(0, parseInt(urlObj.searchParams.get('offset') || '0', 10) || 0)
        const limit = Math.min(5000, Math.max(1, parseInt(urlObj.searchParams.get('limit') || '0', 10) || 0))
        const hit = seriesCache.get(id)
        const cached = hit && Date.now() - hit.at < 30 * 60 * 1000 ? hit.data : readSeriesDisk(id)
        if (cached) {
          if (cached.list && cached.list.length) {
            if (!hit) seriesCache.set(id, { at: Date.now(), data: cached })
            audiobookStats.recordCache(true)
          } else audiobookStats.recordCache(false)
          const page = limit ? { ...cached, list: cached.list.slice(offset, offset + limit), offset, limit, total: cached.list.length } : cached
          audiobookStats.recordRequest('/tingreader/series/chapters', Date.now() - t0, true, 'tingreader')
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(page))
          return
        }
        audiobookStats.recordCache(false)
        const running = seriesInflight.get(id)
        if (running) {
          const data = await running
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(data))
          return
        }
        const task = (async () => {
          const sep = id.indexOf(':')
          if (sep <= 0) throw Object.assign(new Error('需要合法的合集 id'), { httpStatus: 400 })
          const nasId = id.slice(0, sep)
          const seriesId = id.slice(sep + 1)
          const ctx = getTingContext(nasId, req)
          const nas = tingAccounts.getNasById(nasId)
          if (!nas) throw Object.assign(new Error('Ting Reader NAS 不存在'), { httpStatus: 404 })
          const series = await tingAdapter.getSeries(nas, ctx.baseUrl, seriesId)
          if (!series) throw Object.assign(new Error('合集不存在'), { httpStatus: 404 })
          const list: any[] = []
          const books: any[] = []
          // 书按合集内顺序，逐本拉全章节（并发 4，批次间 150ms 控频）
          const finals: any[] = []
          for (const b of series.books) finals.push({ b })
          for (let i = 0; i < finals.length; i += 4) {
            if (i > 0) await new Promise(r => setTimeout(r, 150))
            const batch = finals.slice(i, i + 4)
            const results = await Promise.all(batch.map(async ({ b }) => {
              const chapters = await tingAdapter.getAllChapters(nas, ctx.baseUrl, b.id).catch(() => [])
              return { b, chapters }
            }))
            for (const { b, chapters } of results) {
              books.push(b)
              // 从封面代理 URL 里还原原始 cover_path，供取链时给播放器封面
              let coverPath = ''
              try { coverPath = new URL(b.cover, 'http://local').searchParams.get('path') || '' } catch { /* 无封面 */ }
              for (const c of chapters) {
                list.push({
                  id: `${nasId}:${c.id}`,
                  name: c.title,
                  source: 'tingreader',
                  nasId,
                  chapterId: c.id,
                  _tingChapterId: c.id,
                  _tingNasId: nasId,
                  _tingDuration: c.durationSec,
                  _tingCoverPath: coverPath,
                  _tingBookId: b.id,
                  _abProgress: {
                    source: 'tingreader', bookId: `${nasId}:${b.id}`, bookTitle: b.title,
                    // C8 决策：_abProgress.chapterId 保留裸 UUID（与老进度文件键一致），
                  // songInfo.id/list[].id 带 ${nasId}: 前缀；进度键已含 nasId 隔离，不做统一以免丢老进度。
                  chapterId: c.id, chapterTitle: c.title, cover: b.cover, nasId,
                  },
                })
              }
            }
          }
          const data = { books, list, total: list.length }
          if (data.list.length) {
            if (seriesCache.size >= 30) seriesCache.delete(seriesCache.keys().next().value!)
            seriesCache.set(id, { at: Date.now(), data })
            writeSeriesDisk(id, data)
          }
          return data
        })().finally(() => { seriesInflight.delete(id) })
        seriesInflight.set(id, task)
        try {
          const data = await task
          const page = limit ? { ...data, list: data.list.slice(offset, offset + limit), offset, limit, total: data.list.length } : data
          audiobookStats.recordRequest('/tingreader/series/chapters', Date.now() - t0, true, 'tingreader', { empty: !data.list.length })
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(page))
        } catch (err: any) {
          audiobookStats.recordRequest('/tingreader/series/chapters', Date.now() - t0, false, 'tingreader')
          console.error('[有声书] Ting Reader 合集章节加载失败:', err)
          res.writeHead(err?.httpStatus || 500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err?.message || '合集章节加载失败', books: [], list: [], total: 0 }))
        }
        return
      }
      // 真实分类树 / 书单（2026-12-23 平板抓包 + 匿名复测，酷我/咪咕/QQ 匿名可用）
      if (pathname === '/api/music/audiobook/catalog' && req.method === 'GET') {
        const t0 = Date.now()
        try {
          const platforms = await getAudiobookCatalog()
          sendJson(req, res, 200, { platforms })
          audiobookStats.recordRequest('/catalog', Date.now() - t0, true, undefined, { empty: !platforms.length })
        } catch (err: any) {
          audiobookStats.recordRequest('/catalog', Date.now() - t0, false)
          console.error('[有声书] 分类树加载失败:', err)
          sendJson(req, res, 500, { error: err?.message || '分类树加载失败', platforms: [] })
        }
        return
      }
      if (pathname === '/api/music/audiobook/catalog/shelf' && req.method === 'GET') {
        const source = urlObj.searchParams.get('source') || ''
        const nodeId = urlObj.searchParams.get('node') || ''
        if (!source || !nodeId) {
          sendJson(req, res, 400, { error: '需要合法的 source 和 node' })
          return
        }
        if (!['kw', 'bili', 'mg', 'qq', 'wy'].includes(source)) {
          sendJson(req, res, 400, { error: `不支持的分类来源: ${source}`, shelves: [] })
          return
        }
        try {
          sendJson(req, res, 200, { shelves: await getAudiobookShelf(source, nodeId), source, node: nodeId })
        } catch (err: any) {
          console.error(`[有声书] 分类书单加载失败 (${source} ${nodeId}):`, err)
          sendJson(req, res, 500, { error: err?.message || '分类书单加载失败', shelves: [] })
        }
        return
      }
      // 分类列表：供前端渲染分类 tab（分类=关键词搜索，非 App 栏目接口）
      if (pathname === '/api/music/audiobook/categories' && req.method === 'GET') {
        sendJson(req, res, 200, { categories: AUDIOBOOK_CATEGORIES, biliCategories: BILI_CATEGORIES })
        return
      }
      // 分类推荐：?category=儿童[&source=all] → 与 recommend 的 groups 结构一致，前端复用 renderAllGroups
      if (pathname === '/api/music/audiobook/category-recommend' && req.method === 'GET') {
        const t0 = Date.now()
        const category = urlObj.searchParams.get('category') || ''
        if (!isAudiobookCategory(category)) {
          audiobookStats.recordRequest('/category-recommend', Date.now() - t0, false)
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: '需要合法的 category', categories: AUDIOBOOK_CATEGORIES }))
          return
        }
        try {
          const onlySource = urlObj.searchParams.get('source') === 'bili' ? 'bili' : undefined
          const groups = await getCategoryRecommend(category, req, onlySource)
          sendJson(req, res, 200, { groups, category })
          audiobookStats.recordRequest('/category-recommend', Date.now() - t0, true, undefined, { empty: !Object.values(groups).some((v: any) => v?.length) })
        } catch (err: any) {
          audiobookStats.recordRequest('/category-recommend', Date.now() - t0, false)
          console.error(`[有声书] 分类推荐失败 (${category}):`, err)
          sendJson(req, res, 500, { error: err?.message || '分类推荐加载失败', groups: {} })
        }
        return
      }
      if (pathname === '/api/music/audiobook/recommend' && req.method === 'GET') {
        const t0 = Date.now()
        const sourceParam = urlObj.searchParams.get('source') || 'all'
        if (sourceParam === 'all') {
          try {
            const groups = await getRecommendAll(req)
            sendJson(req, res, 200, { groups })
            audiobookStats.recordRequest('/recommend', Date.now() - t0, true, 'all', { empty: !Object.values(groups).some((v: any) => v?.length) })
          } catch (err: any) {
            audiobookStats.recordRequest('/recommend', Date.now() - t0, false, 'all')
            console.error('[有声书] 三平台推荐失败:', err)
            sendJson(req, res, 500, { error: err?.message || '推荐加载失败', groups: {} })
          }
          return
        }
        const source = sourceParam as AudiobookSource
        if (!isAudiobookSource(source)) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: '需要合法的 source' }))
          return
        }
        try {
          const list = await getRecommendBooks(source, req)
          sendJson(req, res, 200, { list, source })
        } catch (err: any) {
          console.error(`[有声书] 推荐失败 (${source}):`, err)
          sendJson(req, res, 500, { error: err?.message || '推荐加载失败', list: [] })
        }
        return
      }
      if (pathname === '/api/music/audiobook/search' && req.method === 'GET') {
        const t0 = Date.now()
        const source = (urlObj.searchParams.get('source') || 'kw') as AudiobookSource
        const name = urlObj.searchParams.get('name') || ''
        const page = parseInt(urlObj.searchParams.get('page') || '1') || 1
        // tingreader 允许空关键词：搜索即列出整个 NAS 书库（分页），方便用户浏览查找
        if (!isAudiobookSource(source) || (!name && source !== 'tingreader')) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: '需要合法的 source 和 name' }))
          return
        }
        try {
          let ctx: any
          if (source === 'tingreader') {
            const nasId = urlObj.searchParams.get('nasId') || ''
            if (!nasId) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: '请选择 Ting Reader NAS' }))
              return
            }
            ctx = getTingContext(nasId, req)
          }
          const data = await searchAudiobooks(source, name, page, ctx)
          // C1：只计算同书多版本/同源数量，列表不自动合并（明确放弃自动合并）
          const norm = (s: string) => String(s || '').toLowerCase().replace(/[《》【】\[\]（）()\s·\-_|]+/g, '')
          const versionCount = new Map<string, number>()
          for (const b of (data.list || [])) {
            const k = `${norm(b.title)}|${norm(b.author || '')}`
            versionCount.set(k, (versionCount.get(k) || 0) + 1)
          }
          const enriched = (data.list || []).map((b) => ({
            ...b,
            versions: versionCount.get(`${norm(b.title)}|${norm(b.author || '')}`) || 1,
          }))
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ...data, list: enriched, source }))
          audiobookStats.recordRequest('/search', Date.now() - t0, true, source, { empty: !data.list.length })
        } catch (err: any) {
          audiobookStats.recordRequest('/search', Date.now() - t0, false, source)
          console.error(`[有声书] 搜索失败 (${source} ${name}):`, err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err?.message || '有声书搜索失败', list: [], total: 0 }))
        }
        return
      }
      if (pathname === '/api/music/audiobook/detail' && req.method === 'GET') {
        const t0 = Date.now()
        const source = (urlObj.searchParams.get('source') || 'kw') as AudiobookSource
        const id = urlObj.searchParams.get('id') || ''
        const page = parseInt(urlObj.searchParams.get('page') || '1') || 1
        if (!isAudiobookSource(source) || !id) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: '需要合法的 source 和 id' }))
          return
        }
        try {
          // 账号优先：wy 节目列表需要登录，注入主账号 cookie；tingreader 用 NAS 凭证+按网络解析的地址
          const cookie = source === 'wy' ? (musicAccount.getCookie('wy') || '') : ''
          let ctx: any
          if (source === 'tingreader') {
            const nasId = urlObj.searchParams.get('nasId') || (id.includes(':') ? id.slice(0, id.indexOf(':')) : '')
            if (!nasId) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: '请选择 Ting Reader NAS' }))
              return
            }
            ctx = getTingContext(nasId, req)
          }
          const data = await getAudiobookDetail(source, id, page, cookie, ctx)
          sendJson(req, res, 200, data)
          audiobookStats.recordRequest('/detail', Date.now() - t0, true, source, { empty: !(data.chapters || []).length })
        } catch (err: any) {
          const msg = String(err?.message || '有声书详情失败')
          // 客户端传入的书 ID 格式/实体类型不符（如把普通 BV 当合集），属于 400 参数错误而非服务端故障
          const isClientInputError = source === 'bili' && msg.includes('B站没有专辑实体')
          if (isClientInputError) {
            sendJson(req, res, 400, { error: msg })
          } else {
            audiobookStats.recordRequest('/detail', Date.now() - t0, false, source)
            console.error(`[有声书] 详情失败 (${source} ${id}):`, err)
            sendJson(req, res, 500, { error: msg })
          }
        }
        return
      }

      // ---------- 有声书服务端离线缓存（独立 audiobook/ 目录，不写歌曲缓存索引）----------
      if (pathname.startsWith('/api/music/audiobook/offline/')) {
        // 有声书离线缓存属于个人数据（含配额与删除操作），必须登录；不能走公共缓存的 _open 匿名兜底
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const sub = pathname.slice('/api/music/audiobook/offline/'.length)
        if (sub === 'enqueue' && req.method === 'POST') {
          void readBody(req).then(body => {
            try {
              const p = JSON.parse(body)
              const source = String(p.source || 'bili')
              const policy = cachePolicyOf(source)
              if (!policy.enabled) throw new Error(`该源暂未开放有声书离线缓存: ${source}`)
              const bookId = String(p.bookId || '')
              if (source === 'bili' && !/^bili-mp\|BV[0-9A-Za-z]{8,}$/.test(bookId)) throw new Error('B站有声书 bookId 不合法')
              if (source === 'kw' && !/^[A-Za-z0-9_-]{1,80}$/.test(bookId)) throw new Error('酷我有声书 bookId 不合法')
              if (source === 'mg' && !/^[A-Za-z0-9_-]{1,80}$/.test(bookId)) throw new Error('咪咕有声书 bookId 不合法')
              if (source === 'wy' && !/^\d{3,20}$/.test(bookId)) throw new Error('网易云有声书 bookId 不合法')
              if (source === 'qq' && !/^\d{3,20}$/.test(bookId)) throw new Error('QQ 有声书 bookId 不合法')
              if (source.startsWith('gateway:') && !/^[A-Za-z0-9_-]{1,60}:[A-Za-z0-9:._-]{1,160}$/.test(bookId)) throw new Error('网关有声书 bookId 不合法')
              if (source.startsWith('gateway:') && !/^[A-Za-z0-9_-]{1,40}$/.test(source.slice(8))) throw new Error('网关插件名不合法')
              const rawChapters: any[] = Array.isArray(p.chapters) ? p.chapters : []
              if (!rawChapters.length) throw new Error('没有可缓存的章节')
              const bookTitle = String(p.bookTitle || bookId).slice(0, 120)
              const author = String(p.author || '').slice(0, 120)
              const cover = String(p.cover || '').slice(0, 500)
              // 先 eligibility + hasChapter 去重，再按策略上限截断，避免「前 20 集已缓存导致 21~40 集全被截掉」
              const candidates: any[] = []
              const skipped = []
              let paidSkipped = 0
              for (let i = 0; i < rawChapters.length; i++) {
                const c = rawChapters[i]
                const chapterId = String(c.id || c.chapterId || '')
                if (!chapterId || !isOfflineEligible(c)) {
                  skipped.push({ chapterId, reason: '付费或试听章节不可离线缓存' })
                  paidSkipped++
                  continue
                }
                const meta = {
                  source, bookId, bookTitle, author, cover, chapterId,
                  chapterTitle: String(c.title || `第${i + 1}集`).slice(0, 200),
                  order: Number(c.order) > 0 ? Number(c.order) : i + 1,
                  durationSec: Number(c.durationSec || 0) || 0,
                }
                if (audiobookOfflineIndex.hasChapter(username, meta)) { skipped.push({ chapterId, reason: '已缓存' }); continue }
                candidates.push({ c, meta, chapterId })
              }
              const limit = policy.maxChaptersPerEnqueue > 0 ? policy.maxChaptersPerEnqueue : (policy.allowSingle ? 1 : 0)
              const truncated = Math.max(0, candidates.length - limit)
              const chapters = candidates.slice(0, limit)
              if (!chapters.length) throw new Error('没有可新增的章节')
              const estimateBytes = audiobookOfflineIndex.estimateSpaceBytes(chapters.map(({ c }) => Number(c.durationSec || 0)), chapters.length)
              // 配额检查必须在 enqueue 之前：否则 507 时任务已入队并照常下载，会突破 20GB 上限
              const usage = audiobookOfflineIndex.checkQuota(username, estimateBytes)
              if (!usage.ok) {
                sendJson(req, res, 507, { success: false, error: '有声书离线缓存空间不足', usedBytes: usage.usedBytes, limitBytes: usage.limitBytes, estimateBytes })
                return
              }
              const queued = chapters.map(({ c, meta, chapterId }) => {
                const songInfo = c.songInfo && typeof c.songInfo === 'object' ? c.songInfo : {
                  source, id: chapterId, name: meta.chapterTitle,
                }
                return {
                  songInfo: { ...songInfo, source, id: String(songInfo.id || songInfo.songmid || chapterId), _abOfflineChapter: true },
                  quality: '128k',
                  courseKind: 'audiobook' as const,
                  source,
                  groupKey: `${source}:${bookId}`,
                  minGapMs: policy.minGapMs,
                  offlineMeta: meta,
                }
              })
              const result = serverDownloadQueue.enqueue(username, queued)
              sendJson(req, res, 200, { success: true, queued: result, skipped, truncated, paidSkipped, estimateBytes, usage })
            } catch (err: any) {
              sendJson(req, res, 400, { success: false, error: err?.message || '离线缓存入队失败' })
            }
          })
          return
        }
        if (sub === 'books' && req.method === 'GET') {
          sendJson(req, res, 200, { success: true, books: audiobookOfflineIndex.getBooks(username), usage: audiobookOfflineIndex.checkQuota(username, 0) })
          return
        }
        if (sub === 'chapters' && req.method === 'GET') {
          const source = urlObj.searchParams.get('source') || 'bili'
          const bookId = urlObj.searchParams.get('bookId') || ''
          const chapters = audiobookOfflineIndex.getChapters(username, source, bookId)
          const base = '/api/music/audiobook/offline/file'
          sendJson(req, res, 200, {
            success: true,
            chapters: chapters.map(c => ({
              ...c,
              url: `${base}?username=${encodeURIComponent(username)}&source=${encodeURIComponent(c.source)}&bookId=${encodeURIComponent(c.bookId)}&chapterId=${encodeURIComponent(c.chapterId)}`,
            })),
          })
          return
        }
        if (sub === 'book' && req.method === 'DELETE') {
          const source = urlObj.searchParams.get('source') || 'bili'
          const bookId = urlObj.searchParams.get('bookId') || ''
          const bookTitle = urlObj.searchParams.get('bookTitle') || ''
          const removed = audiobookOfflineIndex.removeBook(username, source, bookId, bookTitle)
          sendJson(req, res, 200, { success: true, removed })
          return
        }
        if (sub === 'file' && (req.method === 'GET' || req.method === 'HEAD')) {
          const source = urlObj.searchParams.get('source') || ''
          const bookId = urlObj.searchParams.get('bookId') || ''
          const bookTitle = urlObj.searchParams.get('bookTitle') || ''
          const chapterId = urlObj.searchParams.get('chapterId') || ''
          const list = audiobookOfflineIndex.getChapters(username, source, bookId)
          const hit = list.find(c => c.chapterId === chapterId)
          if (!hit) { res.writeHead(404); res.end('Not found'); return }
          const file = path.join(audiobookOfflineIndex.bookDirPath(username, source, bookId, hit.bookTitle || bookTitle), hit.filename)
          if (!fs.existsSync(file)) { res.writeHead(404); res.end('Not found'); return }
          const stat = fs.statSync(file)
          const ext = path.extname(file).toLowerCase()
          const mime = ext === '.m4a' ? 'audio/mp4' : ext === '.mp3' ? 'audio/mpeg' : ext === '.flac' ? 'audio/flac' : 'application/octet-stream'
          const range = req.headers.range
          if (range) {
            const m = /^bytes=(\d*)-(\d*)$/.exec(String(range))
            if (m) {
              const start = m[1] ? parseInt(m[1], 10) : 0
              const end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1
              if (start <= end && start < stat.size) {
                res.writeHead(206, { 'Content-Type': mime, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 })
                if (req.method === 'HEAD') { res.end(); return }
                fs.createReadStream(file, { start, end }).pipe(res)
                return
              }
            }
          }
          res.writeHead(200, { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': stat.size })
          if (req.method === 'HEAD') { res.end(); return }
          fs.createReadStream(file).pipe(res)
          return
        }
        sendJson(req, res, 404, { error: '未知的有声书离线接口' })
        return
      }

      // G9-1：有声书纯内存统计（零上游请求，不需要登录）
      if (pathname === '/api/music/audiobook/stats' && req.method === 'GET') {
        sendJson(req, res, 200, audiobookStats.getStats())
        return
      }

      // [新增] 音乐解析进度 SSE 端点 (无需登录, 用 requestId 区分)
      if (pathname === '/api/music/progress' && req.method === 'GET') {
        const reqId = urlObj.searchParams.get('reqId')
        if (!reqId) {
          res.writeHead(400)
          res.end('Missing reqId')
          return
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'Access-Control-Allow-Origin': '*',
          'X-Accel-Buffering': 'no', // 关键：禁用 Nginx 等代理的缓冲
        })
        res.write('retry: 3000\n\n')
        musicProgressClients.set(reqId, res)
        req.on('close', () => {
          musicProgressClients.delete(reqId)
        })
        return
      }

      // ===== 小爱同学（米家云）投播 API =====
      // 播放流地址：音箱本身没有登录态，只能靠 URL 里的签名 token 授权，因此这里不做会话鉴权
      // 路径可能带音频后缀（/stream.mp3、/stream.m4a …）：音箱靠后缀判断解码方式，
      // 所以投送地址会按真实格式补后缀，这里两种写法都要认
      const isXiaoAiStreamPath =
        pathname === '/api/music/xiaoai/stream' ||
        /^\/api\/music\/xiaoai\/stream\.[a-z0-9]{2,5}$/i.test(pathname)
      if (isXiaoAiStreamPath && (req.method === 'GET' || req.method === 'HEAD')) {
        try {
          const streamPayload = parseStreamToken(urlObj.searchParams.get('token') || '')
          // DLNA 渲染器（小爱/电视）几乎都会先发 HEAD 探 Content-Type/长度，再决定要不要 GET。
          // 这里以前只认 GET，HEAD 落到后面的会话鉴权层直接 401 → 设备立刻放弃，表现就是
          // 「能投送、没声音、传输状态 STOPPED、音箱提示播放遇到问题」。
          // HEAD 只回头部，不参与流生命周期（不计重连次数、不算重拉）。
          if (req.method === 'HEAD') {
            const extMatch = pathname.toLowerCase().match(/\.[a-z0-9]{2,5}$/)
            const ext = extMatch ? extMatch[0] : ''
            const mime = ext === '.flac'
              ? 'audio/flac'
              : ext === '.m4a'
                ? 'audio/mp4'
                : ext === '.aac'
                  ? 'audio/aac'
                  : ext === '.ogg' || ext === '.opus'
                    ? 'audio/ogg'
                    : ext === '.wav'
                      ? 'audio/wav'
                      : streamPayload.format === 'mp3'
                        ? 'audio/mpeg'
                        : (String(streamPayload.contentType || '').split(';')[0].trim() || 'audio/mpeg')
            const headHeaders: Record<string, string> = {
              'Content-Type': mime,
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'no-store',
            }
            // 本地缓存文件能给出准确长度；远端中转给不出，宁可不写也不写错
            if (streamPayload.path) {
              try {
                headHeaders['Content-Length'] = String(fs.statSync(streamPayload.path).size)
              } catch {
                /* 文件不在就省略长度 */
              }
            }
            res.writeHead(200, headHeaders)
            res.end()
            return
          }
          // 音箱第一次来要这一路流的时间点：减去投送时刻就是「投送→开始拉流」的真实延迟。
          // 自动切歌的提前量必须覆盖它（还要加上设备起播缓冲），否则新歌总是慢半步，
          // 用户就会听到上一首被重头播了几秒。
          if (!streamPayload.cast && streamPayload.sid && streamPayload.sid === lastXiaoAiStreamSid) {
            // 投放流的重连是设备正常行为，不能算进米家云投送的「同一路流连接次数」
            lastXiaoAiStreamConns += 1
            if (!lastXiaoAiStreamAt) {
              lastXiaoAiStreamAt = Date.now()
              // 流转可视化：音箱第一次来拉这一路流 = 「已取流」证据
              const ctx = getSidContext(streamPayload.sid)
              if (ctx) {
                emitFlow(ctx.username, { sid: streamPayload.sid, stage: 'pulled', song: ctx.song, deviceId: ctx.deviceId })
              }
            }
          }
          void serveXiaoAiStream(req, res, streamPayload)
        } catch (error: any) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: error?.message || 'Invalid XiaoAi token' }))
        }
        return
      }

      if (pathname.startsWith('/api/music/xiaoai/')) {
        if (!isXiaoAiRequestAuthorized(req)) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        const sendJson = (data: any, status = 200) => {
          if (res.writableEnded) return
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' })
          res.end(JSON.stringify(data))
        }
        const readJsonBody = async (): Promise<any> => {
          const body = await readBody(req)
          try {
            return JSON.parse(body || '{}')
          } catch {
            return {}
          }
        }
        const failed = (error: any, fallback: string, level: 'error' | 'warn' = 'error') => {
          const msg = error?.message || fallback
          const line = `[XiaoAi] 接口失败（${fallback}）：${msg}`
          // 排障盲区：此前投送失败只回 400、不在服务端留任何痕迹（如 kg 源瞬态 400 无处可查）。
          // 但参数类错误（用户填了非法值）不算故障，记 WARN 即可——
          // 一律记 ERROR 会把真正的上游故障淹没在噪声里。
          if (level === 'warn') {
            console.warn(line)
            syncLog.warn(line)
          } else {
            console.error(line)
            syncLog.error(line)
          }
          sendJson({ success: false, message: msg }, 400)
        }

        // --- 配置读写 ---
        if (pathname === '/api/music/xiaoai/config' && req.method === 'GET') {
          // 带上请求来源，建议地址才能是「音箱可达的局域网地址+真实端口」
          sendJson({ success: true, config: xiaoAiService.getPublicConfig(getRequestOrigin(req)) })
          return
        }
        if (pathname === '/api/music/xiaoai/config' && req.method === 'POST') {
          void readJsonBody().then(payload => {
            try {
              sendJson({ success: true, config: xiaoAiService.updateConfig(payload, getRequestOrigin(req)) })
            } catch (error: any) {
              failed(error, '保存小爱配置失败')
            }
          })
          return
        }

        // --- 扫码登录 ---
        if (pathname === '/api/music/xiaoai/login/qrcode' && req.method === 'POST') {
          void xiaoAiService
            .startQrLogin()
            .then(info =>
              sendJson({
                success: true,
                qrcodeUrl: info.qrcodeUrl,
                qrcodeImage: info.qrcodeImage,
                loginUrl: info.loginUrl,
              })
            )
            .catch((error: any) => failed(error, '获取二维码失败'))
          return
        }
        if (pathname === '/api/music/xiaoai/login/qrcode/poll' && req.method === 'POST') {
          void xiaoAiService
            .pollQrLogin()
            .then(result =>
              sendJson({
                success: true,
                state: result.state,
                message: result.message,
                config: xiaoAiService.getPublicConfig(),
              })
            )
            .catch((error: any) => failed(error, '轮询扫码状态失败'))
          return
        }

        // --- 账号密码 / 图形验证码 / 二次验证 / Cookie 登录 ---
        if (pathname === '/api/music/xiaoai/login/password' && req.method === 'POST') {
          void readJsonBody().then(async payload => {
            try {
              const result = await xiaoAiService.loginWithPassword(
                String(payload.account || '').trim(),
                String(payload.password || '')
              )
              sendJson({
                success: result.state === 'success',
                state: result.state,
                message: result.error || '',
                captchaImage: result.captchaImage || '',
                verifyUrl: result.verifyUrl || '',
                verifyType: result.verifyType || '',
                config: xiaoAiService.getPublicConfig(),
              })
            } catch (error: any) {
              failed(error, '登录失败')
            }
          })
          return
        }
        if (pathname === '/api/music/xiaoai/login/captcha' && req.method === 'POST') {
          void readJsonBody().then(async payload => {
            try {
              const result = await xiaoAiService.loginWithCaptcha(String(payload.captcha || '').trim())
              sendJson({
                success: result.state === 'success',
                state: result.state,
                message: result.error || '',
                captchaImage: result.captchaImage || '',
                verifyUrl: result.verifyUrl || '',
                verifyType: result.verifyType || '',
                config: xiaoAiService.getPublicConfig(),
              })
            } catch (error: any) {
              failed(error, '验证码登录失败')
            }
          })
          return
        }
        if (pathname === '/api/music/xiaoai/login/verify' && req.method === 'POST') {
          void readJsonBody().then(async payload => {
            try {
              const result = await xiaoAiService.loginWithVerifyCode(String(payload.code || '').trim())
              sendJson({
                success: result.state === 'success',
                state: result.state,
                message: result.error || '',
                config: xiaoAiService.getPublicConfig(),
              })
            } catch (error: any) {
              failed(error, '二次验证失败')
            }
          })
          return
        }
        if (pathname === '/api/music/xiaoai/login/cookie' && req.method === 'POST') {
          void readJsonBody().then(async payload => {
            try {
              const result = await xiaoAiService.loginByCookie({
                passToken: String(payload.passToken || '').trim(),
                userId: String(payload.userId || '').trim(),
                cUserId: String(payload.cUserId || '').trim(),
              })
              sendJson({
                success: result.state === 'success',
                state: result.state,
                message: result.error || '',
                config: xiaoAiService.getPublicConfig(),
              })
            } catch (error: any) {
              failed(error, 'Cookie 登录失败')
            }
          })
          return
        }
        if (pathname === '/api/music/xiaoai/logout' && req.method === 'POST') {
          sendJson({ success: true, config: (xiaoAiService.logout(), xiaoAiService.getPublicConfig()) })
          return
        }

        // --- 设备列表 ---
        if (pathname === '/api/music/xiaoai/devices' && req.method === 'GET') {
          const refresh = ['1', 'true'].includes(String(urlObj.searchParams.get('refresh') || '').toLowerCase())
          void xiaoAiService
            .listDevices(refresh)
            .then(result => sendJson({ success: true, ...result, config: xiaoAiService.getPublicConfig() }))
            .catch((error: any) => failed(error, '获取小爱设备失败'))
          return
        }

        // --- 为「投放」（DLNA/UPnP 渲染器）签发带后缀的播放地址 ---
        //
        // 与「投送小爱」共用同一条流通道（token 签名 + serveXiaoAiStream），但**不碰任何
        // 小米设备**：只把地址签出来交给调用方（手机 App 会把它推给音箱/电视）。
        //
        // 为什么必须走这条而不是 /api/music/download：
        // 音箱/电视是**按 URL 后缀挑解码器**的（见 streamToken.buildStreamUrl 的注释），
        // 而 download 中转的路径恒为 /api/music/download、没有后缀 → 设备直接判成无法播放
        // （小爱实测提示「播放遇到问题，稍后再试」）。这里签出来的地址形如
        //   /api/music/xiaoai/stream.mp3?token=…
        // 后缀来自真实 Content-Type；要求 format=mp3 时走既有转码通道（源是 mp3 则不重复压）。
        if (pathname === '/api/music/xiaoai/stream-url' && req.method === 'POST') {
          void readJsonBody().then(async body => {
            try {
              const username = resolveXiaoAiUser(req) || '_open'
              const rawUrl = String(body.url || '').trim()
              if (!rawUrl) {
                failed(new Error('缺少 url'), '签发投放地址失败', 'warn')
                return
              }
              const wantMp3 = body.format === 'mp3'
              const title = String(body.title || '').trim()
              const artist = String(body.artist || '').trim()
              const durationMs = Number(body.durationMs) || 0
              const contentType = String(body.contentType || '').trim()
              const config = loadXiaoAiConfig()
              // 投放（DLNA）时优先用调用方给的地址：设备必须能访问「手机正在用的那个地址」。
              // config.serverBaseUrl 是给小米云投送用的（可能指向另一个端口/域名），
              // 测试容器共用生产 data 时会把它签成生产端口，排障极易误判。
              const requestedBase = String(body.baseUrl || '').trim().replace(/\/+$/, '')
              const baseUrl = /^https?:\/\//i.test(requestedBase)
                ? requestedBase
                : resolvePlayBaseUrl(req, config.serverBaseUrl)
              const streamPath = config.streamPath || '/api/music/xiaoai/stream'

              // 转码产物的缓存键：按歌名/歌手/来源地址稳定，同一首重投能命中上次的文件
              const songKey = {
                id: String(body.songId || rawUrl),
                name: title || 'track',
                singer: artist,
              }
              const streamTarget: {
                url: string
                filename: string
                contentType?: string
                durationMs?: number
                format?: 'mp3'
                mp3Path?: string
                title?: string
                artist?: string
                cast?: boolean
              } = {
                url: rawUrl,
                filename: `${title || 'track'}.mp3`,
                contentType,
                durationMs,
                title,
                artist,
                // 标记为「投放流」：设备多次重连属于正常行为，不能被米家云投送的
                // 「播完重拉 = 切歌」逻辑判成重放上一首而回 410。
                cast: true,
              }
              if (wantMp3) {
                streamTarget.format = 'mp3'
                streamTarget.mp3Path = mp3CachePath(username, songKey, '320k')
              }

              const streamUrl = buildStreamUrl(baseUrl, streamPath, streamTarget)
              syncLog.info(
                `[Cast] 签发投放地址：${title || '(未知曲目)'}${artist ? ' - ' + artist : ''}｜` +
                  `${wantMp3 ? 'mp3 转码' : contentType || '原格式'}｜${baseUrl}`,
              )
              sendJson({ success: true, data: { streamUrl, format: wantMp3 ? 'mp3' : contentType || '' } })
            } catch (error: any) {
              failed(error, '签发投放地址失败')
            }
          })
          return
        }

        // --- 投播 ---
        if (pathname === '/api/music/xiaoai/play' && req.method === 'POST') {
          void readJsonBody().then(async payload => {
            try {
              const verifiedUsername = resolveXiaoAiUser(req)
              if (verifiedUsername === null) {
                sendJson({ success: false, message: 'Unauthorized' }, 401)
                return
              }
              const songInfo = normalizeSongInfo(payload.songInfo || payload.song || {}) || {}
              const quality = String(payload.quality || songInfo.quality || '320k')
              const deviceIds = Array.isArray(payload.deviceIds) ? payload.deviceIds.map(String) : undefined
              // 参数校验前置：缺歌名/来源属于调用方问题，按 WARN 记一条就够了，
              // 不要走到深层解析再抛异常被记成 ERROR（会污染故障告警）。
              const hasSource = !!(songInfo.source || songInfo.url || songInfo.streamUrl || String(payload.streamUrl || '').trim())
              if (!hasSource) {
                failed(new Error('缺少可投送的歌曲信息（需要 source 或可播放地址）'), '投送小爱失败', 'warn')
                return
              }
              const config = loadXiaoAiConfig()
              const baseUrl = resolvePlayBaseUrl(req, config.serverBaseUrl)
              const streamPath = config.streamPath || '/api/music/xiaoai/stream'
              const songName = String(songInfo.name || songInfo.title || 'track')
              const singer = String(songInfo.singer || songInfo.artist || '')

              const target = await resolveXiaoAiTrack(req, songInfo, quality, verifiedUsername, payload.streamUrl)
              const streamUrl = buildStreamUrl(baseUrl, streamPath, target)
              // 队列线索写进 app.log（console 只进 stdout，容器外看不到）：
              // 自动续播出问题时，能直接从日志判断是「前端算错索引」还是「服务端投送了别的歌」
              const queueIndex = Number.isFinite(Number(payload.queueIndex)) ? Number(payload.queueIndex) : null
              const playMode = typeof payload.playMode === 'string' ? payload.playMode : ''
              const caller = typeof payload.caller === 'string' ? payload.caller : 'manual'
              const seconds = target.durationMs ? Math.round(target.durationMs / 1000) : 0
              const trace = `索引=${queueIndex === null ? '?' : queueIndex} 模式=${playMode || '?'} 调用=${caller}${seconds ? ` 时长=${seconds}s` : ''}`
              console.log(`[XiaoAi] 投送 ${songName}${singer ? ' - ' + singer : ''}（${target.via}｜${trace}）`)
              syncLog.info(`[XiaoAi] 投送 ${songName}${singer ? ' - ' + singer : ''}（${target.via}｜${trace}）`)
              // 投送新歌前，把上一首正在传输的连接作废旧连接：音箱播完一首会拿旧 URL
              // 重拉（songloft #437），否则它会真的把上一首从头再放，听起来就是「切歌前先响上一首」
              try {
                const killed = retireStreams()
                if (killed > 0) syncLog.info(`[XiaoAi] 切歌：已掐断上一首的 ${killed} 路旧流`)
              } catch {
                /* 无旧流可断时忽略 */
              }
              const result = await xiaoAiService.play({
                streamUrl,
                deviceIds,
                song: { name: songName, singer },
                // 换版本重投：跳过投送去重，确保新音源真的下发（普通点播不带此参数）
                force: payload.force === true,
              })
              // 记住本次投送的流标识：/status 会把「这一路被拉了几遍」带下去，
              // 前端据此判断音箱是否已经把这首放完（它播完会自己重拉同一个 URL）
              try {
                const tokenStr = decodeURIComponent(streamUrl.split('token=')[1] || '')
                lastXiaoAiStreamSid = parseStreamToken(tokenStr).sid || ''
              } catch {
                lastXiaoAiStreamSid = ''
              }
              if (result.success) {
                lastXiaoAiPushAt = Date.now()
                lastXiaoAiStreamAt = 0
                lastXiaoAiStreamConns = 0
                // 流转可视化：登记 sid 归属，并记一条「已下发」事件
                rememberSid(lastXiaoAiStreamSid, { username: verifiedUsername, song: songName, deviceId: deviceIds?.[0] })
                emitFlow(verifiedUsername, {
                  sid: lastXiaoAiStreamSid,
                  stage: 'pushed',
                  song: songName,
                  deviceId: deviceIds?.[0],
                  detail: `${target.via}｜${caller}`,
                })
                // 投播成功：这首歌若之前记进缺歌清单，现在视为「已补上」，清账
                clearMissing(verifiedUsername, songInfo)
                // 记下这次投送的音源，供后续拖动进度条复用（不重新取链）
                lastXiaoAiSeekSec = 0
                // 新的一次投送：之前那首歌的拖动记录作废，残留位置守卫重新生效
                lastXiaoAiSeekAt = 0
                lastXiaoAiTrack = {
                  songInfo,
                  quality,
                  username: verifiedUsername,
                  deviceIds: Array.isArray(deviceIds) ? [...deviceIds] : [],
                  target,
                  durationMs: Number(target.durationMs) || 0,
                  totalDurationMs: Number(target.durationMs) || 0,
                }
                // 定时关机（按曲数模式）：每成功投送一首扣一次
                try {
                  const consumed = sleepTimer.consumeSong()
                  if (consumed.fired) syncLog.info('[XiaoAi] 定时关机已触发（按曲数）')
                } catch {
                  /* 定时器异常不能影响投送结果 */
                }

                // 新的一次投送：先中止上一次的后台确认，避免旧 sid 的确认污染新歌
                if (confirmStop) {
                  confirmStop()
                  confirmStop = null
                }

                // ---- 拉流守门 ----
                // 带曲库 audioID 投送时，部分触屏固件会**改播小米曲库那一版**：曲库版是 VIP
                // 就只放一段试听、压根不来拉我们的流，放完还播报「当前歌单没有歌曲」。
                // 这时 ubus 是成功的，前端也显示「已投送」，用户却什么都听不到。
                // 守门在后台确认「设备在播另一版」后自动降级重发，不阻塞本次响应。
                const pushAt = lastXiaoAiPushAt
                const okItem = (Array.isArray(result.results) ? result.results : []).find((item: any) => item?.ok)
                const guardDeviceId = String(okItem?.deviceId || '')
                const guardAudioId = guardDeviceId ? (result as any).audioIds?.[guardDeviceId] || '' : ''
                if (guardDeviceId && guardAudioId) {
                  lastXiaoAiGuardAction = ''
                  // 拉流守门进行中：给前端一个「正在 fallback 重发」的明确信号，
                  // 否则 watchdog 会在此期间判 finished-without-progress 误跳歌（手册 P-1110 续）。
                  xiaoAiGuardBusyUntil = Date.now() + 35000
                // 服务端自主确认闭环：守门结束后启动，确认「音箱真的在播」。
                // 关掉浏览器页面后前端不再轮询 /status，这条后台确认是唯一还在跑的确认源。
                // 只读观测：不重投、不静音、不动音量；确认结果写进流转事件。
                const startServerConfirm = (guardNote: string) => {
                  if (confirmStop) confirmStop()
                  const sid = lastXiaoAiStreamSid
                  confirmStop = startConfirm({
                    sid,
                    deviceId: guardDeviceId,
                    getStatus: () => xiaoAiService.getStatus(guardDeviceId),
                    isPulled: () => lastXiaoAiStreamAt > pushAt,
                    isFailed: () => lastXiaoAiStreamFailedAt > pushAt,
                    isStale: () => lastXiaoAiPushAt !== pushAt,
                    markPlaying: (detail) => emitPlayingOnce(sid, detail),
                    markFailed: (detail) => emitFlow(verifiedUsername, {
                      sid, stage: 'failed', song: songName, deviceId: guardDeviceId, detail,
                    }),
                  }, (result) => {
                    if (confirmStop) {
                      confirmStop = null
                    }
                    if (result !== 'confirmed' && result !== 'stale') {
                      syncLog.warn(`[XiaoAi] 服务端确认未落地（${result}）：${songName}${guardNote}`)
                    }
                  })
                }

                  void runPullGuard({
                    isPulled: () => lastXiaoAiStreamAt > pushAt,
                    // 期间切歌 / 拖动进度都会改写 lastXiaoAiPushAt，那就别插手新的一次投送
                    isStale: () => lastXiaoAiPushAt !== pushAt,
                    getStatus: () => xiaoAiService.getStatus(guardDeviceId),
                    expectedDurationMs: Number(target.durationMs) || 0,
                    // 本次实际下发的曲库 audioID：设备若还在报别的 id，说明推送没落地
                    expectedAudioId: guardAudioId,
                    // 「拉了流但没播」判定需要两个额外信号（P-1131 实测：LX04 只拉 1MB 起播缓冲就断开）
                    isStreaming: () => Date.now() - lastXiaoAiSentAt < 6000,
                    // 反复重连是「设备拉了不播」的直接证据：每次重连服务端都会重新推字节，
                    // 单看「是否在推」会把这种死循环当成正常缓冲
                    getConnections: () => lastXiaoAiStreamConns,
                    pushedAt: pushAt,
                    retry: async mode => {
                      // 补救重发一律换「新的签名地址」：设备卡在预取死循环后，重发同一个 URL
                      // 它照旧不理（2026-11-05 23:57 实机对照：同 URL 的占位/直链重发都无效，
                      // 换新地址 3 秒起播）。换地址同时把旧流作废，免得它拿旧地址继续空转。
                      const freshUrl = (): string => {
                        const url = buildStreamUrl(baseUrl, streamPath, target)
                        try {
                          const tokenStr = decodeURIComponent(url.split('token=')[1] || '')
                          const sidNow = parseStreamToken(tokenStr).sid || ''
                          retireStreams(sidNow)
                          lastXiaoAiStreamSid = sidNow
                          lastXiaoAiStreamAt = 0
                          lastXiaoAiStreamConns = 0
                        } catch {
                          /* 记不上不影响重发 */
                        }
                        return url
                      }
                      if (mode === 'fresh') {
                        // 与正常投送同一条路径（曲库/歌词模式照旧），只是地址是新的
                        await xiaoAiService.play({
                          streamUrl: freshUrl(),
                          deviceIds: [guardDeviceId],
                          song: { name: songName, singer },
                        })
                      } else if (mode === 'placeholder') {
                        await xiaoAiService.replayWithPlaceholder({ deviceIds: [guardDeviceId], streamUrl: freshUrl() })
                      } else {
                        await xiaoAiService.replayWithUrlMode({ deviceIds: [guardDeviceId], streamUrl: freshUrl() })
                      }
                    },
                    log: message => {
                      console.warn(message)
                      syncLog.warn(message)
                    },
                  })
                    .then(action => {
                      if (action !== 'none' && lastXiaoAiPushAt === pushAt) lastXiaoAiGuardAction = action
                      xiaoAiGuardBusyUntil = 0
                      // 三级补救全失败：设备大概率停在「假播放态」（报 paused、pos=0、没有声音），
                      // 主动停一次把它放回干净状态，用户重新点播放就能起播，不用去拔电源。
                      if (action === 'failed' && lastXiaoAiPushAt === pushAt && Date.now() - lastGuardStopAt >= 10000) {
                        lastGuardStopAt = Date.now()
                        void xiaoAiService
                          .stop([guardDeviceId])
                          .then(() =>
                            syncLog.warn(
                              `[XiaoAi] 守门彻底失败，已主动停止设备（回到可重推状态）：${songName}${
                                singer ? ` - ${singer}` : ''
                              }`,
                            ),
                          )
                          .catch((error: any) =>
                            syncLog.warn(`[XiaoAi] 守门失败后停止设备也失败：${error?.message || error}`),
                          )
                      }
                      // 守门收尾后启动服务端自主确认（sid 此时已稳定）
                      if (lastXiaoAiPushAt === pushAt) startServerConfirm(action === 'failed' ? '（守门判失败）' : '')
                    })
                    .catch(error => {
                      syncLog.warn(`[XiaoAi] 拉流守门异常：${error?.message || error}`)
                      xiaoAiGuardBusyUntil = 0
                      // 守门异常也要确认一次（可能其实在播，只是守门采样出错）
                      if (lastXiaoAiPushAt === pushAt) startServerConfirm('（守门异常）')
                    })
                }
              }
              // 排障盲区：以前「所有设备投送失败」只是把原因塞进响应体，服务端一条痕迹都没有，
              // 用户反馈「点了没反应」时无从查起（catch 只覆盖抛异常，这类是正常返回的失败）。
              if (!result.success) {
                const detail = (Array.isArray(result.results) ? result.results : [])
                  .map((item: any) => `${item?.deviceId || '?'}: ${item?.error || item?.message || '失败'}`)
                  .join('；')
                syncLog.error(`[XiaoAi] 投送失败（${songName}${singer ? ' - ' + singer : ''}）：${detail || '所有设备均未成功'}｜目标设备 ${(Array.isArray(deviceIds) ? deviceIds : []).join(',') || '-'}`)
                // 流转可视化：设备侧投送失败
                emitFlow(verifiedUsername, {
                  sid: lastXiaoAiStreamSid,
                  stage: 'failed',
                  song: songName,
                  deviceId: deviceIds?.[0],
                  detail: detail || '所有设备均未成功',
                })
              }
              sendJson({
                success: result.success,
                streamUrl,
                cached: target.cached,
                via: target.via,
                // 真实音频时长：前端自动续播用它算「还剩几秒」，避免用不可靠的 interval 元数据
                audioDurationMs: target.durationMs || 0,
                // 非空表示「所有源都只有不完整版本，已投最长的一个」——前端只提示，不阻断
                incompleteReason: target.incompleteReason || '',
                device: result.results,
                message: result.success ? '' : '所有设备投送失败，请检查设备在线状态与登录态',
              })
            } catch (error: any) {
              // 取链/投送抛异常：也算一次流转失败（取链阶段，还没有 sid）
              try {
                const errUser = resolveXiaoAiUser(req) || '_open'
                const errMsg = String(error?.message || error || '投送小爱失败')
                emitFlow(errUser, {
                  sid: '',
                  stage: 'failed',
                  song: String(payload?.songInfo?.name || payload?.song?.name || 'track'),
                  detail: errMsg,
                })
                // 只有「全音源都拿不到可播版本」才记缺歌；设备侧失败/参数错误不记
                if (errMsg.includes('没有可用音源')) {
                  noteMissing(errUser, payload?.songInfo || payload?.song || {}, errMsg)
                }
              } catch { /* 流转/缺歌记录异常不影响主流程 */ }
              failed(error, '投送小爱失败')
            }
          })
          return
        }

        // --- 预解析下一首（自动续播用；失败不影响播放主流程）---
        if (pathname === '/api/music/xiaoai/prefetch' && req.method === 'POST') {
          void readJsonBody().then(async payload => {
            const verifiedUsername = resolveXiaoAiUser(req)
            if (verifiedUsername === null) {
              sendJson({ success: false, message: 'Unauthorized' }, 401)
              return
            }
            try {
              // 闸门：已有预热在跑 / 刚预热过（节流）→ 本次跳过。
              // 跳过不影响正确性：切歌时会照常现解析，只是回到没预热的耗时。
              const tooSoon = Date.now() - lastPrefetchAt < PREFETCH_MIN_INTERVAL_MS
              if (prefetchBusy || tooSoon) {
                console.log(`[XiaoAi] 预热跳过（${prefetchBusy ? '已有预热任务在跑' : '触发过密'}）`)
                sendJson({ success: true, ready: false, skipped: true, reason: prefetchBusy ? 'busy' : 'throttled' })
                return
              }
              prefetchBusy = true
              lastPrefetchAt = Date.now()
              const songInfo = normalizeSongInfo(payload.songInfo || payload.song || {}) || {}
              const quality = String(payload.quality || songInfo.quality || '320k')
              const target = await resolveXiaoAiTrack(req, songInfo, quality, verifiedUsername)
              sendJson({
                success: true,
                ready: !!(target.url || target.path),
                cached: target.cached,
                via: target.via,
                audioDurationMs: target.durationMs || 0,
              })
            } catch (error: any) {
              sendJson({ success: false, message: error?.message || '预解析失败' })
            } finally {
              prefetchBusy = false
            }
          })
          return
        }

        // --- 播放控制 ---
        if (pathname === '/api/music/xiaoai/pause' && req.method === 'POST') {
          void readJsonBody().then(async payload => {
            try {
              sendJson({ ...(await xiaoAiService.pause(payload.deviceIds)) })
            } catch (error: any) {
              failed(error, '暂停失败')
            }
          })
          return
        }
        if (pathname === '/api/music/xiaoai/resume' && req.method === 'POST') {
          void readJsonBody().then(async payload => {
            try {
              sendJson({ ...(await xiaoAiService.resume(payload.deviceIds)) })
            } catch (error: any) {
              failed(error, '继续播放失败')
            }
          })
          return
        }
        if (pathname === '/api/music/xiaoai/stop' && req.method === 'POST') {
          void readJsonBody().then(async payload => {
            try {
              sendJson({ ...(await xiaoAiService.stop(payload.deviceIds)) })
            } catch (error: any) {
              failed(error, '停止失败')
            }
          })
          return
        }
        // --- 切回本机播放：让音箱把手上这首放完就停 ---
        // 与 /stop 的区别：/stop 是立刻掐掉这首；这里只标记「放完即止」，
        // 当前这次传输照常走完，音箱播完重拉时回 410 停住（否则会一直重复同一首）
        if (pathname === '/api/music/xiaoai/detach' && req.method === 'POST') {
          void readJsonBody().then(payload => {
            try {
              const sid = String(payload.sid || lastXiaoAiStreamSid || '')
              const ok = markDrainOnly(sid)
              if (ok) {
                console.log(`[XiaoAi] 已切回本机播放：当前流标为放完即止（sid=${sid.slice(0, 8)}）`)
                syncLog.info(`[XiaoAi] 已切回本机播放：当前流标为放完即止（sid=${sid.slice(0, 8)}）`)
              }
              sendJson({ success: ok, sid })
            } catch (error: any) {
              failed(error, '切换本机播放失败')
            }
          })
          return
        }
        if (pathname === '/api/music/xiaoai/seek' && req.method === 'POST') {
          void readJsonBody().then(async payload => {
            try {
              // 和 /play 一样要求登录态：seek 会直接驱动音箱重新播放
              const verifiedUsername = resolveXiaoAiUser(req)
              if (verifiedUsername === null) {
                sendJson({ success: false, message: 'Unauthorized' }, 401)
                return
              }
              const track = lastXiaoAiTrack
              if (!track) {
                sendJson({ success: false, message: '还没有投送过歌曲，无法跳转' }, 400)
                return
              }
              // 断点续播（手册 P-1116）：前端「暂停→恢复」时复用本接口，用上次 /play 解析好的音源
              // 重签「从断点开头」的流，一次下发直接从断点续播——避免整首从头重投。
              // 但 lastXiaoAiTrack 可能是别的歌，必须由调用方声明期望歌名并校验，否则会投错歌。
              const expectName = typeof payload.expectSongName === 'string' ? payload.expectSongName.trim() : ''
              if (expectName) {
                const trackName = String(track.songInfo.name || track.songInfo.title || '').trim()
                // 两侧都先修转义残留再比对：历史缓存可能是脏名（u5b8cu6574u7248），
                // 而搜索出口已经修过的话新请求是净名，修复后二者相等即可免于重新投送
                const normalizedTrackName = fixBrokenUnicodeEscapes(trackName)
                const normalizedExpectName = fixBrokenUnicodeEscapes(expectName)
                if (normalizedTrackName && normalizedTrackName !== normalizedExpectName) {
                  sendJson(
                    {
                      success: false,
                      code: 'STALE_TRACK',
                      message: `缓存的音源是「${trackName}」，不是「${expectName}」，需要重新投送`,
                    },
                    409,
                  )
                  return
                }
              }
              const rawPosition = payload.positionSec
              // Number(null)=0、Number('')=0 都是「有限非负数」，会让 null/空串静默退化成「跳到 0 秒」
              const missingPosition = rawPosition === null || rawPosition === undefined || rawPosition === ''
              const requested = Number(rawPosition)
              if (missingPosition || !Number.isFinite(requested) || requested < 0) {
                sendJson({ success: false, message: 'positionSec 必须是非负数' }, 400)
                return
              }

              // 时长三档兜底 + 粘性锁定：逻辑收口在 resolveSeekKnownMs（单测按住）。
              // 整首时长以投送时锁定的 totalDurationMs 为准，不要用 track.durationMs：
              // 后者会被各种兜底路径写回残值（实测 225s 的歌「回到开头」时算出剩余 36s），
              // 而剩余时长直接决定平滑下发码率——码率放大数倍会把音箱缓冲灌爆，
              // 表现就是「拉流但不播放、连点屏幕播放键也起不来」（2026-11-05）。
              const resolved = resolveSeekKnownMs({
                lockedTotalMs: Number(track.totalDurationMs) || 0,
                trackDurationMs: Number(track.durationMs) || 0,
                // target.path 恒为投送时的整曲文件（切片只写进 nextTarget，不回写
                // track.target），所以探测值是整曲时长；远端中转无本地文件时为 0。
                probedMs: track.target.path ? probeLocalFileDuration(track.target.path) : 0,
                deviceDurationMs: lastXiaoAiDeviceDurationMs,
                // 设备上报只有「音箱还播着完整流」时才是整曲时长
                deviceOnFullStream: lastXiaoAiSeekSec === 0
                  && getStreamRounds(lastXiaoAiStreamSid).replay !== true,
              })
              const knownMs = resolved.knownMs
              // 粘性回写：整曲时长一旦从可信来源学到（投送探测/本地文件探测/完整流首次
              // 上报），就锁进 totalDurationMs——只放大不缩小。锁住之后，就算音箱随后
              // 播的是切片流、上报时长越拖越短，seek 也不再退回去信它，死亡螺旋从根上断掉。
              if (resolved.lockedTotalMs !== Number(track.totalDurationMs || 0)) {
                console.log(
                  `[XiaoAi] 跳转学到整曲时长 ${Math.round(resolved.lockedTotalMs / 1000)}s，锁定 totalDurationMs`
                  + `（原值 ${Math.round(Number(track.totalDurationMs || 0) / 1000)}s）`,
                )
                track.totalDurationMs = resolved.lockedTotalMs
              }
              const totalSec = knownMs > 0 ? knownMs / 1000 : 0
              // 贴到结尾会切出 0.5 秒碎片，夹到 duration-3（songloft 同款守卫）
              const maxSec = totalSec > 4 ? Math.floor(totalSec - 3) : Math.max(0, Math.floor(totalSec))
              let seekSec =
                totalSec > 0 ? Math.max(0, Math.min(Math.floor(requested), maxSec)) : Math.max(0, Math.floor(requested))
              const base = track.target

              let nextTarget: XiaoAiTrackTarget
              let how = ''
              // 切歌后位置未归零的兜底（手册 P-1110）：刚投完新歌就被发来一个远超本首已播时长的
              // positionSec，多半是上一首的残留位置；强制从头播，避免把上一首进度切进新歌。
              // 只对「投送后极短窗口」生效，超过该窗口则视为用户主动跳转（本地文件可任意拖），不拦。
              // 带 expectSongName 的是「断点续播」（P-1116）：调用方已校验是同一首歌，位置是用户暂停时
              // 的真实位置，不是残留，必须放行，否则刚投送不久暂停再恢复会被错误地打回开头。
              //
              // 另加一道「刚拖过就放行」：用户连拖两下时，第二次拖动同样满足
              // 「位置 > 已播 + 5 秒且投送后不足 8 秒」，会被误判成残留打回 0 秒。
              // 实测就是「拖到 100s、音箱从 0s 播、页面进度直接跑满」（2026-11-05）。
              const sincePushSec = (Date.now() - lastXiaoAiPushAt) / 1000
              const sinceSeekSec = lastXiaoAiSeekAt > 0 ? (Date.now() - lastXiaoAiSeekAt) / 1000 : Number.POSITIVE_INFINITY
              if (
                isStaleSeekPosition({
                  hasExpectName: !!expectName,
                  seekSec,
                  sincePushSec,
                  sinceSeekSec,
                })
              ) {
                seekSec = 0
                how = '位置过期，回到开头'
              }
              // 剩余时长必须在 seekSec 定稿之后再算：被守卫改成 0 后若沿用旧值，
              // 会按「只剩 N 秒」估算码率，而实际下发的是整首 —— 码率放大数倍照样灌爆音箱缓冲。
              const remainingMs = knownMs > 0 ? Math.max(1000, knownMs - seekSec * 1000) : 0
              if (base.path && seekSec > 0 && isMp3File(base.path)) {
                // 本地完整 mp3：切一段（`-ss` + copy，不重编码），走原来的本地直发链路
                const slicePath = seekSlicePath(track.username, track.songInfo, track.quality, seekSec)
                const sliced = await sliceMp3FromFile(base.path, seekSec, slicePath)
                if (!sliced.ok || !sliced.path) {
                  sendJson({ success: false, message: `切片失败：${sliced.error || '未知原因'}` })
                  return
                }
                pruneSeekSlices(track.username, track.songInfo, track.quality)
                nextTarget = {
                  ...base,
                  path: sliced.path,
                  contentType: 'audio/mpeg',
                  durationMs: remainingMs,
                  seekSec,
                  via: `${base.via}｜seek ${seekSec}s`,
                }
                how = sliced.reused ? '切片复用' : '切片'
              } else if (seekSec === 0) {
                // 拖回开头：直接用原音源重投，不留切片。时长必须是整首（knownMs），
                // 用残值会让平滑下发按错误码率灌流。
                nextTarget = { ...base, durationMs: knownMs || base.durationMs, seekSec: 0 }
                how = '回到开头'
              } else {
                // 远端源 / 本地非 mp3：只能边转边发（`-ss` 在 -i 前），同时 tee 到 seek 目录
                const seekPath = seekSlicePath(track.username, track.songInfo, track.quality, seekSec)
                nextTarget = {
                  ...base,
                  format: 'mp3',
                  seekSec,
                  durationMs: remainingMs,
                  mp3Path: seekPath,
                  via: `${base.via}｜seek ${seekSec}s（流式）`,
                }
                how = '流式 seek'
              }

              const config = loadXiaoAiConfig()
              const baseUrl = resolvePlayBaseUrl(req, config.serverBaseUrl)
              const streamPath = config.streamPath || '/api/music/xiaoai/stream'
              const streamUrl = buildStreamUrl(baseUrl, streamPath, nextTarget)
              try {
                retireStreams()
              } catch {
                /* 没有旧流可断时忽略 */
              }
              const result = await xiaoAiService.play({
                streamUrl,
                deviceIds: track.deviceIds,
                song: {
                  name: String(track.songInfo.name || track.songInfo.title || ''),
                  singer: String(track.songInfo.singer || ''),
                },
              })
              if (!result.success) {
                sendJson({ success: false, message: '跳转投送失败', seekSec })
                return
              }
              lastXiaoAiSeekSec = seekSec
              lastXiaoAiSeekAt = Date.now()
              lastXiaoAiPushAt = Date.now()
              lastXiaoAiStreamAt = 0
              lastXiaoAiStreamConns = 0
              // 跳转是新的一次投送：上一首的守门结论作废
              lastXiaoAiGuardAction = ''
              try {
                const tokenStr = decodeURIComponent(streamUrl.split('token=')[1] || '')
                lastXiaoAiStreamSid = parseStreamToken(tokenStr).sid || ''
              } catch {
                lastXiaoAiStreamSid = ''
              }
              const songLabel = `${track.songInfo.name || ''}${track.songInfo.singer ? ' - ' + track.songInfo.singer : ''}`
              // 带上总时长：连续拖动时靠它一眼看出 knownMs 是否被写成了残值
              const seekTrace = `${how}｜总 ${Math.round(knownMs / 1000)}s｜剩余 ${Math.round(remainingMs / 1000)}s`
              console.log(`[XiaoAi] 跳转 ${seekSec}s（${seekTrace}）：${songLabel}`)
              syncLog.info(`[XiaoAi] 跳转 ${seekSec}s（${seekTrace}）：${songLabel}`)
              sendJson({ success: true, seekSec, durationMs: remainingMs, streamUrl, via: how })
            } catch (error: any) {
              failed(error, '跳转失败')
            }
          })
          return
        }
        // 原 /next、/prev 已移除：音箱的播放上下文只有我们推的这一路流，没有队列，
        // 下发 player_next/prev 只会让当前这首从头重播（实测 position 由 5.5s 掉回 2.9s），
        // 而真正的切歌是前端 advanceToNext → playSong → /play 重新投送。
        // 留着这个接口只会让后来的调用方误以为它有用，所以直接删掉（未知接口会落到下面的 404）。
        if (pathname === '/api/music/xiaoai/volume' && req.method === 'POST') {
          void readJsonBody().then(async payload => {
            try {
              sendJson({ ...(await xiaoAiService.setVolume(payload.volume, payload.deviceIds)) })
            } catch (error: any) {
              failed(error, '设置音量失败')
            }
          })
          return
        }
        if (pathname === '/api/music/xiaoai/sleep-timer' && req.method === 'GET') {
          sendJson({ success: true, sleepTimer: sleepTimer.status() })
          return
        }
        if (pathname === '/api/music/xiaoai/sleep-timer' && req.method === 'POST') {
          void readJsonBody().then(payload => {
            try {
              const mode = String(payload.mode || 'off').toLowerCase()
              if (mode === 'off' || mode === 'cancel') {
                sendJson({ success: true, sleepTimer: sleepTimer.cancel('用户关闭') })
                return
              }
              const status = sleepTimer.start({
                mode,
                minutes: Number(payload.minutes) || 0,
                songs: Number(payload.songs) || 0,
              })
              sendJson({ success: true, sleepTimer: status })
            } catch (error: any) {
              // 这里抛的都是「参数不合法」（方式/分钟数/曲数），属用户输入问题，记 WARN
              failed(error, '设置定时关机失败', 'warn')
            }
          })
          return
        }
        if (pathname === '/api/music/xiaoai/status' && req.method === 'GET') {
          const deviceId = String(urlObj.searchParams.get('deviceId') || '')
          void xiaoAiService
            .getStatus(
              deviceId,
              // 时长标尺优先用锁定的整曲时长：durationMs 会被兜底路径写残，
              // 而设备上报在 seek 后是切片流时长（2026-11-07 实测同曲内 227s→133s）。
              // 标尺错了 progressRatio 就错，前端 watchdog 的「临近结尾自动切歌」
              // 永远等不到墙钟满——尾段放完只能重拉 → 按住 4s → 410 拒绝 →
              // 音箱 TTS「播放遇到问题」（同日 01:33 实测三连）。
              Number(lastXiaoAiTrack?.totalDurationMs) > 0
                ? Number(lastXiaoAiTrack?.totalDurationMs)
                : Number(lastXiaoAiTrack?.durationMs) || lastXiaoAiDeviceDurationMs,
            )
            .then(result => {
              // streamFull：本次投送这一路流被完整拉了几遍。
              // 音箱播完会自己重拉同一个 URL，所以 >=2 就等于「已经放完一遍」，
              // 走 player_play_music 的机型不报进度，这个信号比猜时长可靠。
              const rounds = getStreamRounds(lastXiaoAiStreamSid)
              // 流转可视化：设备确认在播（且这次确实拉了我们的流）→ 记一条 playing，每 sid 一次
              if ((result as any)?.playing === true && lastXiaoAiStreamAt > lastXiaoAiPushAt && lastXiaoAiStreamSid) {
                emitPlayingOnce(lastXiaoAiStreamSid, `进度 ${Math.round(Number((result as any)?.positionMs || 0) / 1000)}s`)
              }
              // 设备上报的曲目时长：本地探测失败时给 seek 兜底，避免「拖到哪都从头播」
              const reportedDuration = Number(
                (result as any)?.raw?.play_song_detail?.duration || (result as any)?.durationMs || 0,
              )
              // 只在完整流上吸收设备上报时长：seek 后音箱播切片流、上报跟着变短
              // （2026-11-07 实测同曲内 227s→133s），照单全收会污染 seek 兜底源；
              // 切歌时 lastXiaoAiSeekSec 会归零、流是新 sid（replay=false），正常吸收不受影响。
              if (
                reportedDuration > 0
                && (lastXiaoAiSeekSec === 0 && rounds.replay !== true
                  || lastXiaoAiDeviceDurationMs > 0 && reportedDuration > lastXiaoAiDeviceDurationMs * 1.5)
              ) {
                lastXiaoAiDeviceDurationMs = reportedDuration
              }
              sendJson({
                success: true,
                ...result,
                streamFull: rounds.full,
                streamBytes: rounds.bytes,
                // 音箱已经完整拉过一遍、现在又开始新一轮 → 这首确实播完了（最准的完成信号）
                streamReplay: rounds.replay === true,
                // 本次投送后音箱有没有真的来拉我们这一路流。
                // unplayableCode=2 只说明「曲库把该 audioID 标成 VIP」，不代表没声音：
                // 实测曲库命中 VIP 歌时音箱照样拉我们的直链、正常播放。
                // 前端据此区分「曲库版权标记」与「真的不出声」。
                streamPulled: lastXiaoAiStreamAt > lastXiaoAiPushAt,
                // 本次投送以来同一路流被设备请求了几次。
                // 正常播放一般只连 1 次；「拉了不播」会每 10 秒左右重连一次、位置恒 0，
                // 而每次重连都让服务端看起来仍在推字节，所以这个计数是判断设备卡死的可靠证据。
                streamConnections: lastXiaoAiStreamConns,
                // 服务端最近 5 秒内是否还在向下游写字节：等于「推流仍在进行」。
                // 设备上报「无进度 / 未播放」而服务端仍在发流时，多半是缓冲协商的瞬断，
                // 前端 watchdog 据此不要误判「放完了」→ 自动跳歌（手册 P-1110）。
                serverSending: Date.now() - lastXiaoAiSentAt < 5000,
                // 这路流转码彻底失败（源音频损坏）：设备拿不到音频只会播占位曲，
                // 前端据此提示失败并停守望，别再显示成「播放中 + 进度不动」（手册 P-1118）
                //
                // **必须绑定「本次投送」**：失败时刻要晚于本次投送时刻才算这一首的失败。
                // 原来只用一个 60 秒时间窗，结果上一首坏了、用户切到下一首时窗口还没过，
                // 下一首明明在正常出声却被前端判成「音源损坏」并停掉守望
                // （2026-11-06 00:07 实测：梦的翅膀转码 0B 失败 → 切 บักคนซั่ว 已播到 91s，
                // 界面仍弹「这首歌放不出来」，播放键还被置成暂停）。
                streamFailed: lastXiaoAiStreamFailedAt > lastXiaoAiPushAt,
                // 设备在线：status=-1 表示读不到播放状态（设备离线 / 登录态失效）。
                // 新增字段不影响既有语义，老前端忽略即可。
                online: Number((result as any)?.status) >= 0,
                // 当前这一路流从第几秒开始：设备上报的 position 是「流内偏移」，
                // 加上它才是曲内位置（songloft 的 streamSeekOffsetSec 同款，不加进度条会掉回 0）
                seekOffsetMs: lastXiaoAiSeekSec * 1000,
                // 实测「投送完成 → 音箱来拉流」的延迟：前端据此把切歌提前量调到真正够用
                startDelayMs: lastXiaoAiStreamAt && lastXiaoAiPushAt ? lastXiaoAiStreamAt - lastXiaoAiPushAt : 0,
                // 拉流守门做过哪一级补救（'' / placeholder / url）：
                // 非空说明「曲库那一版不可播，已自动改用直链重发」，前端据此解释封面变默认的原因
                streamGuardAction: lastXiaoAiGuardAction,
                // 拉流守门正在进行中（曲库 VIP 版不可播 → 自动改直链重发）：
                // 这段时间设备短暂无进度/暂停是正常协商期，前端 watchdog 据此不要误判「放完了」跳歌。
                streamGuardBusy: Date.now() < xiaoAiGuardBusyUntil,
              })
            })
            .catch((error: any) => failed(error, '查询小爱状态失败'))
          return
        }

        // --- 流转可视化：事件拉取 + SSE 实时流 ---
        // 只观测，不参与播放决策。按 username 隔离，与缺歌清单一样是用户私有数据。
        if (pathname === '/api/music/xiaoai/flow' && req.method === 'GET') {
          const username = resolveXiaoAiUser(req) || '_open'
          const since = Number(urlObj.searchParams.get('since') || 0)
          sendJson({ success: true, events: listFlow(username, Number.isFinite(since) ? since : 0) })
          return
        }
        if (pathname === '/api/music/xiaoai/flow/stream' && req.method === 'GET') {
          const username = resolveXiaoAiUser(req) || '_open'
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
          })
          res.write('retry: 3000\n\n')
          const unsubscribe = subscribeFlow(username, (event) => {
            if (res.writableEnded) return
            try {
              res.write(`data: ${JSON.stringify(event)}\n\n`)
            } catch { /* 客户端已断开 */ }
          })
          const heartbeat = setInterval(() => {
            if (res.writableEnded) return
            try {
              res.write(': heartbeat\n\n')
            } catch { /* 客户端已断开 */ }
          }, 15000)
          req.on('close', () => {
            clearInterval(heartbeat)
            unsubscribe()
          })
          return
        }

        // --- 缺歌清单：只记「全音源拿不到」的真失败，用户私有数据 ---
        if (pathname === '/api/music/xiaoai/missing-tracks' && req.method === 'GET') {
          const username = resolveXiaoAiUser(req) || '_open'
          sendJson({ success: true, list: listMissing(username) })
          return
        }
        if (pathname === '/api/music/xiaoai/missing-tracks/remove' && req.method === 'POST') {
          const username = resolveXiaoAiUser(req)
          if (username === null) {
            sendJson({ success: false, message: 'Unauthorized' }, 401)
            return
          }
          void readJsonBody().then(body => {
            const key = String(body?.key || '')
            if (!key) {
              sendJson({ success: false, message: '缺少 key' }, 400)
              return
            }
            removeMissing(username, key)
            sendJson({ success: true })
          }).catch(error => failed(error, '移除缺歌失败'))
          return
        }

        sendJson({ success: false, message: '未知的小爱接口' }, 404)
        return
      }

      // [新增] 音乐 URL API
      if (pathname === '/api/music/url' && req.method === 'POST') {
        const clientUsername = req.headers['x-user-name'] as string | undefined

        // 鉴权逻辑：如果提供了具名用户，必须通过 Token 或密码验证
        let verifiedUsername = 'open' // userApi 中公开用户标识为 'open'
        if (clientUsername && clientUsername !== 'default' && clientUsername !== 'open' && clientUsername !== '_open') {
          const verified = verifyUserAuth(req)
          if (!verified || verified !== clientUsername) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          verifiedUsername = verified
        }

        const clientId = req.headers['x-client-id'] as string | undefined
        const reqId = req.headers['x-req-id'] as string | undefined

        void readBody(req).then(async body => {
          // —— 同一首歌的并发取链合并（single-flight）——
          let flightKey = ''
          try {
            flightKey = buildMusicUrlFlightKey(JSON.parse(body || '{}'), verifiedUsername)
          } catch { flightKey = '' }

          if (flightKey) {
            const pending = inflightMusicUrls.get(flightKey)
            if (pending) {
              // 给等待设上限：先到的请求万一卡在慢源上，后来者也不能无限挂住（超时就自己走一遍）
              const shared = await Promise.race([
                pending.catch(() => null),
                new Promise<null>(resolve => {
                  const timer = setTimeout(() => resolve(null), 30000)
                  if (typeof (timer as any).unref === 'function') (timer as any).unref()
                }),
              ])
              if (shared) {
                console.log(`[歌曲播放] 合并并发取链请求（复用先到结果）: ${String(JSON.parse(body || '{}')?.songInfo?.name || '')}`)
                res.writeHead(shared.status, shared.headers)
                res.end(shared.body)
                return
              }
            } else {
              let resolveFlight!: (v: { status: number; headers: Record<string, any>; body: string }) => void
              const flight = new Promise<{ status: number; headers: Record<string, any>; body: string }>(resolve => {
                resolveFlight = resolve
              })
              inflightMusicUrls.set(flightKey, flight)
              // 捕获本请求最终写出的响应（状态码 + 头 + 体），供等待者原样复用
              let flightStatus = 200
              let flightHeaders: Record<string, any> = { 'Content-Type': 'application/json' }
              const rawWriteHead = (res as any).writeHead.bind(res) as (status: number, headers?: any) => any
              const rawEnd = (res as any).end.bind(res) as (chunk?: any, ...rest: any[]) => any
              ;(res as any).writeHead = (status: number, headers?: any) => {
                flightStatus = status
                if (headers && typeof headers === 'object') flightHeaders = headers
                return rawWriteHead(status, headers as any)
              }
              ;(res as any).end = (chunk?: any, ...rest: any[]) => {
                try {
                  const text = typeof chunk === 'string'
                    ? chunk
                    : (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '')
                  resolveFlight({ status: flightStatus, headers: flightHeaders, body: text })
                } catch { /* 捕获失败不能影响正常响应 */ }
                if (inflightMusicUrls.get(flightKey) === flight) inflightMusicUrls.delete(flightKey)
                return rawEnd(chunk, ...rest)
              }
            }
          }

          // 辅助：通过 SSE 推送进度（内置竞态重试，最多等 600ms 让 SSE 连接就绪）
          let sseFailed = false
          // 有声书章节禁止跨书换源：即使 JSON 解析或 ID 补全阶段提前抛错，也要给前端结构化 UNAVAILABLE
          let _abNoCrossBookSwitch = false
          let _abSongInfo: any = null
          const pushProgress = async (attempt: any, retries = 10): Promise<void> => {
            if (!reqId || sseFailed) return
            if (musicProgressClients.has(reqId)) {
              musicProgressClients.get(reqId)!.write(`data: ${JSON.stringify(attempt)}\n\n`)
              return
            }
            if (retries > 0) {
              await new Promise(r => setTimeout(r, 300))
              await pushProgress(attempt, retries - 1)
            } else {
              sseFailed = true
              console.warn(`[进度推送] 经过多次重试未找到 ReqId: ${reqId} (当前已注册 ${musicProgressClients.size} 个客户端)`)
            }
          }

          try {
            let { songInfo, quality, enableAutoSwitchApiSource, excludeApiSources, noCache } = JSON.parse(body)
            songInfo = normalizeSongInfo(songInfo)
            // console.log('[歌曲播放] 歌曲信息:', JSON.stringify(songInfo, null, 2))
            if (!songInfo || !songInfo.source) {
              throw new Error('Invalid songInfo')
            }
            const source = songInfo.source
            // 有声书章节禁止跨书换源：章节 songInfo 无 singer、name 多为「第X集」，
            // 按「歌名+歌手」全网匹配极易命中别书/别歌（#P1-5）。上游失败就如实报错，由前端标单章不可用。
            _abNoCrossBookSwitch = !!(songInfo && (songInfo._abProgress || songInfo._qqAudiobookAlbumId || songInfo._mgAudiobook || songInfo._gwChapterId || songInfo._tingChapterId || songInfo._abOfflineChapter || songInfo._abKwChapter))
            _abSongInfo = songInfo

            // 缺平台 ID 先补一次（歌单导入 / 本地文件 / 第三方同步的曲子只有名字）。（歌单导入 / 本地文件 / 第三方同步的曲子只有名字）。
            // 不补的话，公开自定义源和平台账号都会报「缺少 songId/songmid/rid」，
            // 日志看起来像音源全挂了，其实是请求里根本没有 ID 可给。
            // 补不到就照旧走下去（换源那条路还能救），只是最终报错会点明原因。
            let songIdMissing = false
            if (source !== 'tingreader' && source !== 'gateway' && !source.startsWith('gateway:') && !extraSources.isExtraSource(source) && !hasPlatformSongId(songInfo)) {
              songIdMissing = true
              const patched = await withHardBudget(
                backfillPlatformSongId(songInfo, verifiedUsername),
                SONG_ID_BACKFILL_BUDGET_MS,
                '歌曲ID补全',
              ).catch(() => null)
              if (patched) {
                songIdMissing = false
                songInfo = { ...patched, name: songInfo.name || patched.name, singer: songInfo.singer || patched.singer }
                console.log(`[歌曲ID补全] ${songInfo.name} / ${songInfo.singer} → ${source} id=${songInfo.songmid || songInfo.hash || songInfo.copyrightId || ''}`)
              }
            }

            let result: any
            // [A5 移植上游] custom（自定义目录）歌曲音频只存在于本站，没有可替换的外部音源。
            // 前端音频加载失败回退到本接口时，若按「平台源」处理会抛 PLATFORM_SOURCE_UNAVAILABLE，
            // 前端据此判定该曲无解并自动切歌（误判断流）。对已带本地直链的 custom 歌曲直接原样回传。
            // 我们的优势：判定同时覆盖 extraSources 本地挂载/自定义音源的 folder 标记，不限上游的 custom 一种。
            const customLocalUrl = (
              source === 'custom' || songInfo._isCustomDir || songInfo.folder === 'custom' ||
              songInfo.folder === 'local' || songInfo.isLocal
            ) && typeof songInfo.url === 'string' && songInfo.url.startsWith('/api/music/custom/file')
              ? songInfo.url
              : null
            if (customLocalUrl) {
              console.log(`[歌曲播放] custom/本地目录歌曲直接回传本地直链 (请求ID: ${reqId || '无'})`)
              result = { url: customLocalUrl, type: 'local', source, quality: quality || '320k' }
            }
            // Ting Reader 章节：音频是带 JWT 的直连 URL，token 短时效必须取链时现算。
            // 安全：baseUrl 一律由服务端按 nasId + 当前请求 IP 重新解析，绝不信任客户端传来的地址
            // （否则公开取链接口可拿 NAS 凭证登录任意地址 = 凭证泄露 + SSRF）；顺带让内外网切换实时生效。
            if (!result && source === 'tingreader' && songInfo._tingChapterId && songInfo._tingNasId) {
              try {
                const nas = tingAccounts.getNasById(String(songInfo._tingNasId))
                if (!nas) throw new Error('Ting Reader NAS 不存在')
                const baseUrl = tingAccounts.resolveNasBaseUrl(nas, req)
                if (!baseUrl) throw new Error('该 NAS 未配置可用地址')
                const seekSec = Number(songInfo._tingSeek || 0) || 0
                const streamUrl = await tingAdapter.streamUrl(nas, baseUrl, String(songInfo._tingChapterId), seekSec)
                const cover = songInfo._tingCoverPath
                  ? await tingAdapter.coverUrl(nas, baseUrl, String(songInfo._tingCoverPath), String(songInfo._tingBookId || '')).catch(() => '')
                  : ''
                result = {
                  url: streamUrl,
                  type: 'local',
                  source,
                  quality: '128k',
                  sourceName: 'Ting Reader',
                  cover: cover || undefined,
                  attempts: [{ name: 'Ting Reader 直连', status: 'success' }],
                }
              } catch (e: any) {
                result = { error: `Ting Reader 取链失败: ${e?.message || e}`, _abReason: 'UNAVAILABLE' }
              }
            }
            // 咪咕有声书章节：长音频取链走专用 download-url/by-songid 接口（明文 mp3，短时效现算）。
            // 只接受服务端 detail 生成的 _mgAudiobookSongId，不信任客户端任意 songId 去打内部接口。
            if (!result && source === 'mg' && songInfo._mgAudiobook && songInfo._mgAudiobookSongId) {
              try {
                const url = await miguAudiobookUrl(String(songInfo._mgAudiobookSongId))
                result = {
                  url,
                  type: 'local',
                  source,
                  quality: '128k',
                  sourceName: '咪咕有声书',
                  attempts: [{ name: '咪咕有声书匿名取链', status: 'success' }],
                }
              } catch (e: any) {
                result = { error: `咪咕有声书取链失败: ${e?.message || e}`, _abReason: /440001/.test(String(e?.message || e)) ? 'UNAVAILABLE' : 'UPSTREAM_ERROR' }
              }
            }
            // zues-ting 网关章节：调自建网关 /audio 拿直链（现取现用，不缓存）。
            // 网关地址/账号只在服务端环境变量里，前端无法覆盖（防 SSRF/凭证泄露）。
            if (!result && (source === 'gateway' || source.startsWith('gateway:')) && songInfo._gwChapterId) {
              try {
                const audio = await gwAdapter.gatewayAudio(String(songInfo._gwChapterId))
                const gwName = String(songInfo._gwPluginName || '')
                const sampleSec = Number(songInfo._abSampleDuration || 0) || 0
                const audioUrl = String(audio.url || '')
                const audioSize = Number(audio?.headers?.['content-length'] || 0) || 0
                const declaredSec = parseIntervalSeconds(songInfo.interval || songInfo._abDeclaredDuration || songInfo._gwDuration)
                const estKbps = audioSize > 0 && declaredSec > 0 ? (audioSize * 8) / declaredSec / 1000 : 0
                const urlPaySignal = /audiopay\/[^\s]*buy_key=|\/_preview_|\/trial|\/sample/i.test(decodeURIComponent(audioUrl))
                const isPreview = songInfo._abNeedPay === true || songInfo._abIsPreview === true || sampleSec > 0 || urlPaySignal || (estKbps > 0 && estKbps < 64)
                result = {
                  url: audioUrl,
                  type: 'local',
                  source,
                  quality: '128k',
                  sourceName: gwName || '网关',
                  attempts: [{ name: 'zues-ting 网关', status: 'success' }],
                  ...(isPreview ? {
                    isPreview: true,
                    // 修正 P0 公式：估算分支不能回填 declaredSec（整集时长），
                    // 低码率时按 64kbps 反推试听秒数，否则留给异步 ffprobe 后验
                    previewDurationSec: sampleSec || (estKbps > 0 && estKbps < 64 ? Math.round(audioSize * 8 / 64000) : 0),
                  } : {}),
                }
                // 无显式/URL/码率信号的高码率短试听：异步 ffprobe 时长后验（不阻塞首帧），
                // 命中后记入短时缓存，下一次点同一章直接带 isPreview。
                if (!isPreview && /^https?:\/\//i.test(audioUrl)) {
                  void audiobookPreviewProbe.judgePreview(audioUrl, declaredSec, urlPaySignal).then((v) => {
                    if (v.isPreview) {
                      audiobookPreviewHits.set(audioUrl, v.previewDurationSec)
                      console.warn(`[有声书] 异步试听后验命中: ${songInfo.name} 流时长 ${v.streamDurationSec}s / 声明 ${declaredSec}s`)
                    }
                  }).catch(() => {})
                } else if (!isPreview && audiobookPreviewHits.has(audioUrl)) {
                  result.isPreview = true
                  result.previewDurationSec = audiobookPreviewHits.get(audioUrl)
                }
              } catch (e: any) {
                result = { error: `网关取链失败: ${e?.message || e}`, _abReason: 'UPSTREAM_ERROR' }
              }
            }
            // 失败短缓存用的键：平台 + 曲目标识 + 音质（换音质/换平台视为新请求）
            const failKey = buildMusicUrlFailKey(songInfo, quality || '', verifiedUsername, enableAutoSwitchApiSource)
            // 首次点播给宽预算（别误杀慢源），进入失败重试态才收紧
            const budgetMs = pickMusicUrlBudget(failKey)

            // 本地缓存优先。
            // 这里原来完全没有缓存判定，已缓存的曲子也要把 30+ 个自定义源串行问一遍
            // （实测单曲耗时 45~90 秒，HYWmusic 这类源单个就要 20 秒超时），
            // 前端一旦没命中缓存就会「已缓存的歌也一直在全网找源」。
            // 判定口径与前端 checkServerCache 保持一致：允许音质回退，仅跳过命名冲突。
            if (!noCache) {
              try {
                const cached: any = fileCache.checkCache({ ...songInfo, quality: quality || '' }, verifiedUsername)
                if (cached && cached.exists && !cached.isCollision && cached.url) {
                  const token = req.headers['x-user-token'] as string | undefined
                  // <audio>/下载都走不了自定义请求头，鉴权 token 只能挂在 query 上
                  if (token && !String(cached.url).includes('token=')) {
                    cached.url += `&token=${encodeURIComponent(token)}`
                  }
                  result = {
                    url: cached.url,
                    type: 'local',
                    sourceName: '本地缓存',
                    sourceId: 'local-cache',
                    quality: cached.quality || quality,
                    folder: cached.folder,
                    attempts: [{ name: '本地缓存', status: 'success' }],
                  }
                  void pushProgress({ name: '本地缓存', status: 'success' })
                  console.log(`[歌曲播放] 命中本地缓存，直接返回: ${songInfo.name} (${cached.quality})`)
                }
              } catch (e: any) {
                console.warn(`[歌曲播放] 缓存查询异常（忽略，继续取链）: ${e?.message || e}`)
              }
            }

            // 失败短缓存：同一首歌 TTL 内重复请求直接复用上次的失败结论，
            // 不再把 30 多个自定义源重问一遍（这是「音源整体失效时请求风暴」的主要成本）。
            // noCache（智能换源重试）要跳过：用户明确要求重新解析，别拿上次的失败结论打发。
            if (!result && !noCache && MUSIC_URL_FAIL_TTL_MS) {
              const remembered = readMusicUrlFailure(failKey)
              if (remembered) {
                const waitSec = Math.max(1, Math.round(remembered.retryAfterMs / 1000))
                console.warn(`[歌曲播放] 命中失败短缓存（${waitSec}s 后可重试）: ${songInfo.name} — ${remembered.message}`)
                const err: any = new Error(remembered.message)
                err.attempts = remembered.attempts
                err.failureCached = true
                err.retryAfterMs = remembered.retryAfterMs
                err.reason = remembered.reason
                throw err
              }
            }

            // 汽水/B站（2026-11-06 定稿）：与五大平台完全同构 —— 不再在本层直连 extraSources，
            // 统一落 callUserApiGetMusicUrl：脚本声明 qs/bili 平台 → 与五大平台同一条脚本通道；
            // extraSources（服务端通道，= musicAccount 语义里的账号通道）按「首选自己的账号」
            // 决定优先/兜底，名单只控制 Cookie。CENC 解密落缓存在下方统一后处理（result.key）。

            // 账号通道独立于自定义源存在：即使一个自定义源都没装，
            // 只要管理员配了自己的平台 Cookie，也应该能播。所以这里放宽进入条件。
            // 使用权限：名单外的用户不算「账号可用」（名单为空=所有人可用），
            // 让下面「未找到支持平台的自定义源」的报错文案回到正确分支。
            const accountUsable = musicAccount.isEnabled() &&
              musicAccount.isSupportedSource(source) &&
              musicAccount.hasAccount(source) &&
              isUserAllowed(verifiedUsername)

            // 账号配了、总开关也开着，只是**这个用户在名单外**。
            // 必须单独识别：否则报错会退化成「未找到支持 X 平台的自定义源，请添加源」，
            // 而像 kglite（酷狗概念版）这种纯账号源根本不存在对应的自定义源，
            // 用户照着提示去装源只会白折腾，真正该做的是让管理员加白名单。
            const accountBlockedByPermission = !accountUsable &&
              musicAccount.isEnabled() &&
              musicAccount.isSupportedSource(source) &&
              musicAccount.hasAccount(source)

            const sourceName = musicAccount.getPlatform(source)?.name || source

            let customSourceError: string | null = null
            let attempts: any[] = []
            // 「允许试听」兜底候选（soda.allowPreview=true 时由 R75-1 preview 判定填充；
            // 换源全失败后才投放——完整版永远优先）
            let sodaTrialFallback: { url: string; quality: string; previewDurationSec: number } | null = null
            // 试听候选被门禁持有时置 true：阻止该候选被当成功转正，改由换源/兜底链路接管
            let previewHeldForFallback = false
            if (!result && (isSourceSupported(source, verifiedUsername) || accountUsable)) {
              try {
                console.log(`[歌曲播放] 使用自定义源解析: ${source} (请求ID: ${reqId || '无'}, 用户: ${verifiedUsername})`)

                const userApiResult = await withHardBudget(
                  callUserApiGetMusicUrl(
                    source, songInfo, quality || '128k', verifiedUsername,
                    (attempt) => { void pushProgress(attempt) },
                    enableAutoSwitchApiSource !== false,
                    excludeApiSources,
                    // 留 400ms 给响应收尾：复核环节按这个截止点收缩自己的超时，
                    // 避免「链接已拿到、却被整体预算掐断」变成假的取链超时
                    Date.now() + budgetMs - 400,
                  ),
                  budgetMs,
                  '自定义源取链',
                )
                if (!userApiResult) {
                  // 预算内没有任何源返回地址：抛出去走统一的「解析失败」分支（会写失败短缓存）
                  throw new Error(`取链超时：${Math.round(budgetMs / 1000)} 秒内没有任何源返回可用地址`)
                }
                // [R75 修复] 后处理（解密/加密拦截/可播性门禁）可能 throw；若先把结果赋给
                // result，catch 后 result 仍残留被拦截的坏直链，外层 if (!result) 判非空 →
                // 跳过换源、跳过报错，坏直链被当成功结果 200 返回（r73/r75 审计中 100 条
                // 乱序/加密直链漏给前端的根因）。改为先在局部变量上完成后处理，全部通过
                // 才赋给 result —— 拦截 throw 时 result 保持空，换源/失败分支正常接管。
                const candidate: any = userApiResult
                attempts = userApiResult.attempts || []

                // 汽水/B站统一后处理（脚本通道 + 服务端通道都落这里）：
                // ① 登录态复核：服务端通道的 via 透出（匿名明文通道 → 复核账号是否过期）
                if (source === 'soda') musicAccount.noteSodaAnonymousLink(candidate.via)
                // ② 汽水 CENC 加密流：服务端通道随链下发 AES 密钥（result.key，spade_a）——
                //    走「下载 → 本地解密落缓存 → 返回明文缓存地址」，让首播即可播。
                const sodaKey = source === 'soda' ? candidate.key : ''
                if (source === 'soda' && sodaKey) {
                  let cached = fileCache.checkCache({ ...songInfo, quality: quality || '' }, verifiedUsername)
                  if (!(cached && cached.exists && !cached.isCollision && cached.url)) {
                    await fileCache.downloadAndCache(
                      songInfo, candidate.url, quality || '128k', verifiedUsername, undefined,
                      false, false, false,
                      { requestedSource: source, downloadSource: source, sourceName: candidate.sourceName, decryptKey: sodaKey },
                    )
                    cached = fileCache.checkCache({ ...songInfo, quality: quality || '' }, verifiedUsername)
                  }
                  if (!cached || !cached.exists || !cached.url) {
                    throw new Error('汽水加密曲下载/解密失败，无法生成可播放地址')
                  }
                  console.log(`[汽水解密] 返回已解密缓存地址: ${songInfo.name} (${cached.quality || quality})`)
                  result = {
                    ...candidate,
                    url: cached.url,
                    type: 'local',
                    sourceName: `${candidate.sourceName}（已解密）`,
                    quality: cached.quality || quality || candidate.type,
                    folder: cached.folder,
                  } as any
                } else if (source === 'soda' || source === 'bili') {
                  // 无密钥（脚本通道直链 / 非加密曲）：仍做加密流兜底拦截 —— 脚本拿不到
                  // CENC 密钥，加密流浏览器播不了，必须显式失败让位给换源。
                  if (await isEncryptedRemoteStream(candidate.url)) {
                    throw new Error(
                      `${source === 'soda' ? '汽水' : 'B站'} 该曲返回的是加密流（DRM），浏览器无法播放，请改用它源或其他平台播放`
                    )
                  }
                  // [R75-1] 汽水直链「可播性门禁」：乱序流 + 试听片段拦截。
                  // 2026-11-07 任素汐 140 次取链审计：49% 漏网直链是「容器元数据明文、
                  // 音频数据乱序」的流（无 enca CENC 特征，上面的探测抓不到，与 UA 无关），
                  // 17% 是 60/45 秒试听片段（明文可解码）。判据与实现见 remoteStreamGate.ts。
                  if (source === 'soda' && /^https?:\/\//i.test(String(candidate.url || ''))) {
                    const expectedSec = parseIntervalSeconds(songInfo.interval || (songInfo as any)?.meta?.interval)
                    const gate = await probeRemoteStream(String(candidate.url), expectedSec)
                    // [B 修正] via 强标记兜底：ffprobe 探测失败放行（宁可漏杀不误杀）时，
                    // 只要 via 明确带 :preview（实测版权曲稳定标记），仍按试听拦截，避免 60s 试听
                    // 被当完整版投放。仅在 viaPreviewGuard 开时生效（默认关=现状不变）；
                    // 正则严格 /:preview/i，不放宽到 preview/试听，避免误伤 B站 audio:q…(试听)。
                    const viaIsPreview = /:preview/i.test(String(candidate.via || ''))
                    const viaGuardOn = (global.lx && global.lx.config as any)?.['customSource.viaPreviewGuard'] === true
                    const effectiveGate = gate.ok && viaGuardOn && viaIsPreview
                      ? { ok: false, kind: 'preview' as const, reason: 'via 标记 :preview（ffprobe 探测未捕获）', streamDurationSec: 0 }
                      : gate
                    if (!effectiveGate.ok) {
                      if (effectiveGate.kind === 'preview') {
                        // 「允许试听」兜底（2026-11-13 方案）：完整版永远优先 —— 这里不直接投放，
                        // 只把试听候选记下来，且**不当成功转正**；换源（五平台+B站）仍照常执行，
                        // 全都没有时才投试听。记负缓存会挡住后续重试，所以兜底开启时不记。
                        if (fileCache.previewCacheEnabled()) {
                          sodaTrialFallback = {
                            url: String(candidate.url),
                            quality: String(quality || '128k'),
                            previewDurationSec: (effectiveGate as any).streamDurationSec || 0,
                          }
                          console.log(`[歌曲播放] 汽水试听候选已记录（不当成功转正，换源失败后兜底用）: ${songInfo.name} — ${effectiveGate.reason}`)
                          // 不转正：跳过下方 result = candidate，让换源与试听兜底链路接管
                          previewHeldForFallback = true
                        } else {
                          noteSodaPreviewVerdict(songInfo, effectiveGate.reason || '')
                          console.warn(`[歌曲播放] 汽水直链可播性门禁拦截: ${songInfo.name} — ${effectiveGate.reason}`)
                          throw new Error(`汽水 ${effectiveGate.reason}，请改用它源或其他平台播放`)
                        }
                      } else {
                        console.warn(`[歌曲播放] 汽水直链可播性门禁拦截: ${songInfo.name} — ${effectiveGate.reason}`)
                        throw new Error(`汽水 ${effectiveGate.reason}，请改用它源或其他平台播放`)
                      }
                    }
                  }
                  // 后处理全部通过：此刻才把候选结果转正（试听候选被兜底持有时不转正）
                  if (!previewHeldForFallback) result = candidate
                } else {
                  // 其余平台无后处理，直接转正
                  result = candidate
                }
              } catch (userApiError: any) {
                // 兜底：userApi 层已把 undefined / 非 Error 抛出品归一化，这里再防一次，
                // 避免任何意外抛出品把「取链失败」放大成无提示的 500
                const message = describeError(userApiError)
                console.error(`[歌曲播放] 自定义源解析失败:`, message)
                customSourceError = message
                attempts = (userApiError && userApiError.attempts) || []
                // [R75 修复] 双保险：后处理 throw 时若 result 已被中途赋值（历史遗留路径），
                // 必须清空，否则坏直链会在这里漏给成功响应
                result = undefined
                // 不抛出错误，继续尝试内置源
              }
              } else if (!result) {
                // isSourceSupported = false: 无任何自定义源支持此平台，立即通知前端
                // [PATCH-C2] SSE 文案同步：纯账号源匿名取链点名「平台账号/管理员」，保留「未找到支持」关键词。
                const why = accountBlockedByPermission
                ? `${sourceName} 只能通过平台账号取链，但当前用户「${verifiedUsername}」不在使用权限名单内`
                : source === 'kglite' && !accountUsable
                  ? `未找到支持 ${source} 平台的自定义源（${source} 为纯账号源）；此平台取链需管理员在「平台账号」里配置账号并开启总开关`
                  : musicAccount.isSupportedSource(source)
                    ? `未找到支持 ${source} 平台的自定义源；如已在「平台账号」里填写 Cookie，请确认总开关已打开`
                    : `未找到支持 ${source} 平台的自定义源，请在设置中添加或启用相关源`
              void pushProgress({ name: '系统', status: 'fail', message: why })
            }

            // 额外音源（汽水/B站/Audius）失败时先换源（保持既有行为 —— 全通道失败也让歌有声明），
            // 其余平台直接报错（内置 SDK 无独立解析能力，回退无意义）。
            // 用 isExtraSource 而非硬编码枚举，兼容 au 及 audius 等别名。
            if (!result && extraSources.isExtraSource(source)) {
              const switchReason = customSourceError || `${extraSources.displayName(source)} 所有取链通道均失败`
              try {
                const switched = await switchToOtherSource(songInfo, quality || '128k', verifiedUsername, undefined, (attempt) => { void pushProgress(attempt) })
                if (switched?.url) {
                  // [R75-1] 换源结果同样过「可播性门禁」：换源目标若也是汽水系（如 lx-animemusic
                  // 脚本直连抖音 CDN），拿到的直链同样可能是乱序流/试听片段，不检就等于把
                  // 拦截过的坏流换个通道再漏一次。
                  const switchedUrl = String(switched.url || '')
                  if (switchedUrl.startsWith('/') || !/^https?:\/\//i.test(switchedUrl)) {
                    // 本地缓存地址 / 非直链：无需门禁
                  } else {
                    const expectedSecSwitch = parseIntervalSeconds(songInfo.interval || (songInfo as any)?.meta?.interval)
                    const gateSwitch = await probeRemoteStream(switchedUrl, expectedSecSwitch)
                    if (!gateSwitch.ok) {
                      console.warn(`[换源] 换源结果未过可播性门禁（${switched.sourceName}）: ${songInfo.name} — ${gateSwitch.reason}`)
                      throw new Error(`换源结果不可播（${gateSwitch.reason}）`)
                    }
                  }
                  removePendingAfterSwitch(songInfo)
                  result = {
                    url: switched.url,
                    type: switched.quality,
                    sourceName: switched.sourceName,
                    sourceId: `extra-switch:${switched.songInfo?.source || ''}`,
                    attempts: [{ name: switched.sourceName, status: 'success' }],
                    // 汽水「仅 60 秒试听」这类降级会静默换到别的平台，必须让用户知情，
                    // 否则只是缓冲完发现音源变了，根本不知道发生了什么。
                    switched: {
                      from: sourceDisplayName(source),
                      to: switched.sourceName,
                      reason: switchReasonForUser(switchReason),
                    },
                  }
                  void pushProgress({ name: switched.sourceName, status: 'success' })
                  // 整曲已可用：清同曲试听缓存，防止试听片段残留误导后续播放
                  fileCache.clearPreviewCacheForSong(verifiedUsername, String(songInfo?.songmid || songInfo?.id || ''))
                  console.log(`[换源] ${source} 失败后已换到 ${switched.sourceName}：${songInfo.name}`)
                }
              } catch (switchErr: any) {
                console.warn(`[换源] ${source} 失败后换源也未命中: ${switchErr?.message || switchErr}`)
              }
              // 「允许试听」最后兜底（2026-11-13 方案）：完整版全都没有时才投试听片段。
              // 优先 preview/ 缓存（TTL 内直接复用），否则用本次门禁记下的候选并异步写缓存。
              // 投放结果显式带 switched 提示，用户不会误以为听到的是完整版。
              if (!result && sodaTrialFallback && fileCache.previewCacheEnabled()) {
                const cachedPreview = fileCache.getPreviewCacheItem(verifiedUsername, songInfo, sodaTrialFallback.quality)
                if (cachedPreview?.filename) {
                  result = {
                    // 与 checkCache 同口径：URL 用户段必须用 normalizeUsername 归一（匿名一律 _open，
                    // 公共免鉴权），否则匿名客户端拿到带自己命名空间的地址会 401
                    url: `/api/music/cache/file/${encodeURIComponent(fileCache.normalizeUsername(verifiedUsername))}/${encodeURIComponent(cachedPreview.filename)}?folder=preview`,
                    type: 'local',
                    sourceName: '汽水试听（缓存）',
                    sourceId: 'soda-preview-cache',
                    isPreview: true,
                    previewDurationSec: cachedPreview.previewDurationSec || sodaTrialFallback.previewDurationSec || 0,
                    quality: cachedPreview.quality || sodaTrialFallback.quality,
                    attempts: [{ name: '汽水试听（缓存）', status: 'success' }],
                    switched: {
                      from: sourceDisplayName(source),
                      to: '汽水试听片段',
                      reason: '完整版各通道与全平台换源均未命中，已按「允许试听」设置投放试听片段',
                    },
                  } as any
                  void pushProgress({ name: '汽水试听（缓存）', status: 'success' })
                  console.log(`[试听兜底] 命中试听缓存: ${songInfo.name} (${cachedPreview.previewDurationSec || '?'}s)`)
                } else {
                  result = {
                    url: sodaTrialFallback.url,
                    type: sodaTrialFallback.quality,
                    sourceName: '汽水试听',
                    sourceId: 'soda-preview-live',
                    isPreview: true,
                    previewDurationSec: sodaTrialFallback.previewDurationSec || 0,
                    quality: sodaTrialFallback.quality,
                    attempts: [{ name: '汽水试听', status: 'success' }],
                    switched: {
                      from: sourceDisplayName(source),
                      to: '汽水试听片段',
                      reason: '完整版各通道与全平台换源均未命中，已按「允许试听」设置投放试听片段',
                    },
                  } as any
                  void pushProgress({ name: '汽水试听', status: 'success' })
                  console.log(`[试听兜底] 投放实时试听流: ${songInfo.name} (${sodaTrialFallback.previewDurationSec || '?'}s)`)
                  // 异步写试听缓存（不阻塞投放；解码抽检不过就不落盘）
                  void fileCache.savePreviewCache(songInfo, sodaTrialFallback.url, sodaTrialFallback.quality, verifiedUsername, sodaTrialFallback.previewDurationSec)
                }
              }

              // 换源也没成，才把失败写进短缓存（避免把「其实能换到」的曲子也一起缓存掉）
              // 注意：试听兜底已投放（result 非空）时也不写失败缓存——下次播放完整链路照常先试完整版。
              if (!result) rememberMusicUrlFailure(failKey, switchReason)
            }

            if (!result) {
              // [PATCH-C2] 纯账号源（如 kglite）匿名取链时，原本落到「请在设置中添加或启用相关源」，
              // 误导用户去装并不存在的自定义源。kglite 无账号时不可播是设计，文案应点名需管理员配置平台账号。
              // 保留「未找到支持」关键词（前端 app.js 靠它分类换源/降级），不含「请在设置中添加或启用相关源」。
              const PURE_ACCOUNT_SOURCES = new Set(['kglite'])
              const fallbackMsg = accountUsable
                ? `自定义源与你配置的账号都未能取到链接（账号见 /health 日志里的 [平台账号] 记录）`
                : accountBlockedByPermission
                  ? `${sourceName} 只能通过平台账号取链，但当前用户「${verifiedUsername}」不在使用权限名单内；请联系管理员在「平台账号 → 使用权限」里加入该用户`
                  : PURE_ACCOUNT_SOURCES.has(source)
                    ? `未找到支持 ${source} 平台的自定义源（${source} 为纯账号源）；此平台取链需管理员在「平台账号」里配置账号并开启总开关`
                    : `未找到支持 ${source} 平台的自定义源，请在设置中添加或启用相关源`
              const rawMsg = customSourceError || fallbackMsg
              // 缺 ID 的请求必须点名原因：日志里那一排「缺少 songId」不是音源坏了，
              // 而是这首歌没带平台 ID，用户照提示去换音源只会白折腾。
              const errMsg = songIdMissing
                ? `这首歌没有携带 ${sourceName} 平台的歌曲 ID（多来自歌单导入 / 本地文件 / 第三方同步），按「${songInfo.name} ${songInfo.singer || ''}」重新匹配也没找到，因此所有音源都取不到链。原始原因：${rawMsg}`
                : rawMsg
              const err: any = new Error(errMsg)
              err.attempts = attempts
              rememberMusicUrlFailure(failKey, errMsg, attempts)
              throw err
            }

            // 有 result 却没有可用地址。
            // 实测出现过三种：① 上游返回 200 但字段为空（url:null）；
            // ② 酷我账号通道把上游的 Python None 原样当字符串 "None" 返回来；
            // ③ 自定义源把占位串拼进地址，凑出一个「形似合法」的 http://host/None。
            // 后两种以前都被当成取链成功，前端拿它当 src 必然播放失败，
            // 于是触发「播不出来 → 换源 → 再失败」的循环，还查不到原因。
            const resolvedUrl = String(result?.url || '').trim()
            const placeholder = /(?:^|[/=&#?])(?:None|undefined)(?:[/=&#?]|$)/.test(resolvedUrl)
            const urlUsable = !!resolvedUrl
              && (/^https?:\/\//i.test(resolvedUrl) || resolvedUrl.startsWith('/'))
              && !placeholder
            if (!urlUsable) {
              const upstreamErr = result && result.error ? String(result.error) : ''
              const errMsg = upstreamErr || (!resolvedUrl
                ? '音源未返回播放地址（上游返回为空）'
                : `音源返回的地址不可用（${resolvedUrl.slice(0, 60)}）`)
              const abReason = result && result._abReason ? String(result._abReason) : ''
              const err: any = new Error(errMsg)
              err.attempts = attempts
              if (abReason) err.reason = abReason
              rememberMusicUrlFailure(failKey, errMsg, attempts, abReason)
              throw err
            }

            // 解析成功：把这首歌的失败记录清掉（上一轮失败可能是临时抖动）
            if (MUSIC_URL_FAIL_TTL_MS) {
              musicUrlFailures.delete(failKey)
              musicUrlRecentFails.delete(failKey)
            }

            // 合并解析尝试记录到响应（前端可用于诊断）
            if (attempts.length > 0) result.attempts = attempts

            // [Fix] Server-side Mixed Content handling & Redirect Resolution
            // If the upstream URL is HTTP, rewrite it to use our secure proxy OR resolve it if it's a redirect
            if (result && result.url) {
              // 1. Resolve Redirects (301, 302, 307, etc.) to get direct link
              try {
                // Only try to resolve if it looks like a remote URL and is not already resolved
                if (result.url.startsWith('http')) {
                  // console.log(`[歌曲播放] 正在解析重定向: ${songInfo.name} (${quality})`);

                  const checkRedirect = async (u: string, depth: number = 0, originUrl: string = result.url): Promise<string> => {
                    if (depth > 3) return u // Max depth 3
                    try {
                      // 音源直链常把中文歌名拼进路径，needle（url.parse）遇到未编码字符直接 throw，
                      // 以前这里被 catch 掉，看起来只是「重定向解析失败」，实际中文链接的 302 全没解析。
                      const resp = await needle('head', encodeRequestUrl(u), null, {
                        follow_max: 0,
                        response_timeout: 4000, // Increase timeout slightly
                        read_timeout: 4000,
                        // 解析的是音乐平台链接，归 music 分类
                        agent: await getProxyAgent(u, 'music'),
                        // 带上整条跳转链的首个地址：B站 302 到 smtcdns 后仍要 bilibili 来源
                        headers: buildStreamHeaders(u, {}, originUrl),
                      })
                      if (resp.statusCode && [301, 302, 303, 307, 308].includes(resp.statusCode) && resp.headers.location) {
                        let nextUrl = resp.headers.location
                        if (!nextUrl.startsWith('http')) {
                          try { nextUrl = new URL(nextUrl, u).href } catch (e) { }
                        }
                        // B站直链 302 到第三方 PCDN 边缘（yirujs.com / nexitech.cn / mountaintoys.cn 等）时
                        // 落地域仍只认 bilibili Referer：换成落地域后下游按落地域名生成 Referer → 403 →
                        // 被误判成「不可播」。跨出原 Referer 归属域就不替换，保留原链让下游逐跳跟随。
                        if (!canAdoptRedirectTarget(originUrl, nextUrl)) {
                          console.log(`[歌曲播放] 重定向跳出租户域（${u.substring(0, 60)} → ${nextUrl.substring(0, 60)}），保留原始链接`)
                          return originUrl
                        }
                        // console.log(`[歌曲播放] 解析重定向 [${resp.statusCode}]: ${u.substring(0, 50)}... -> ${nextUrl.substring(0, 50)}...`)
                        return checkRedirect(nextUrl, depth + 1, originUrl)
                      }
                      // If error status but not redirect, return original
                      if (resp.statusCode !== undefined && resp.statusCode >= 400) {
                        console.warn(`[歌曲播放] 重定向探测返回异常状态码 ${resp.statusCode}，使用原始链接`);
                        return u;
                      }
                    } catch (e: any) {
                      // 证书类错误（酷狗 CDN 发错误共享证书，altnames 不匹配，2026-11-08 实测）：
                      // 每首 kg 歌都会触发一条，且链接照常返回、行为正确——降级为普通日志并
                      // 不打印 URL，避免刷屏淹没真正的 warn。其余错误保持 warn。
                      const ecode = String(e?.code || '')
                      if (/CERT|ALTNAME|LEAF_SIGNATURE|ISSUER|SSL/i.test(ecode)) {
                        console.log(`[歌曲播放] HEAD 校验跳过（CDN 证书不匹配 ${ecode}，链接照常返回）`)
                      } else {
                        console.warn(`[歌曲播放] HEAD 校验重定向失败: ${e.message}`);
                      }
                    }
                    return u
                  }

                  const finalUrl = await checkRedirect(result.url)
                  if (finalUrl !== result.url) {
                    result.url = finalUrl
                  }
                  // console.log(`[歌曲播放] 最终解析音频链接: ${result.url.substring(0, 100)}...`);
                }
              } catch (e) {
                console.error('[歌曲播放] 解析重定向发生异常:', e)
              }

              // 3. 可播性校验：取链成功 ≠ 能播。
              //    B站直链常 302 到 *.v.smtcdns.com，落地域名不带 bilibili Referer 会 403；
              //    以前把这种地址直接返给前端 → 播放失败 → 换源 → 又拿回同一条 → 界面死循环。
              //    这里只探 1 字节：明确 4xx 才判死，超时/网络错误一律放行（别误杀慢 CDN）。
              //
              //    只对「确实会返回假地址」的源开启：额外音源（B站/汽水）+ 需要特殊回源头的 CDN。
              //    wy/tx/kw/kg/mg 的直链验签很稳，给每一首点播都加一次探测 RTT 不值得（2026-11-02 收窄）。
              const probeUrl = String(result.url || '')
              const fragileStream = extraSources.isExtraSource(String(source))
                || extraSources.isExtraSource(String(result.songInfo?.source || ''))
                || needsBilibiliReferer(probeUrl)
                || forbidsReferer(probeUrl)
              if (MUSIC_URL_PROBE_TIMEOUT_MS > 0 && fragileStream && /^https?:\/\//i.test(probeUrl)) {
                let probe = await probePlayableUrl(result.url, MUSIC_URL_PROBE_TIMEOUT_MS)
                // 3a. 备用镜像：B站 playurl 一次给多台 CDN（baseUrl + backupUrl），
                //     单台节点 403/567 不代表这条音轨不能播（社区 mygo/listen1 通行做法）。
                //     主链被拒时按 host 去重依次探备份，第一个能播的就换上去，不惊动换源。
                if (!probe.ok && Array.isArray((result as any).backupUrls) && (result as any).backupUrls.length) {
                  for (const mirror of (result as any).backupUrls as string[]) {
                    if (!mirror || mirror === result.url) continue
                    const mp = await probePlayableUrl(mirror, MUSIC_URL_PROBE_TIMEOUT_MS)
                    if (mp.ok) {
                      console.log(`[歌曲播放] 主链被 CDN 拒（${probe.reason} ${probe.status}），换备份镜像 ${new URL(mirror).hostname} 可播：${songInfo.name}`)
                      result.url = mirror
                      probe = mp
                      break
                    }
                  }
                }
                // 3b. 临时性拒绝（567 EdgeOne WAF / 412 风控）不是「曲目不可播」：
                //     链接本身没坏，只是这一次被节点/风控拒了；重取一次链（B站会分到新节点/新签名）往往就好。
                //     只重取一次：社区实测硬刷 567 会升级成 403，不能无限重试。
                if (!probe.ok && isProbeRateLimited(probe) && extraSources.isExtraSource(String(source))) {
                  console.warn(`[歌曲播放] 地址被 CDN 限流（${probe.reason} ${probe.status}），原地重取一次链：${songInfo.name}`)
                  try {
                    const refetched: any = await withHardBudget(
                      extraSources.getMusicUrl(String(source), songInfo, quality || '128k', verifiedUsername),
                      Math.min(MUSIC_SWITCH_BUDGET_MS, 6000),
                      '限流后重取链',
                    )
                    const refetchCandidates = [refetched?.url, ...((refetched?.backupUrls as string[]) || [])].filter(Boolean) as string[]
                    for (const cand of refetchCandidates) {
                      if (!/^https?:\/\//i.test(String(cand))) continue
                      const rp = await probePlayableUrl(cand, MUSIC_URL_PROBE_TIMEOUT_MS)
                      if (rp.ok) {
                        console.log(`[歌曲播放] 限流后重取链可播：${songInfo.name} → ${new URL(cand).hostname}`)
                        result.url = cand
                        probe = rp
                        break
                      }
                    }
                  } catch (refetchErr: any) {
                    console.warn(`[歌曲播放] 限流后重取链失败: ${refetchErr?.message || refetchErr}`)
                  }
                }
                if (!probe.ok) {
                  const failedName = result.sourceName || sourceDisplayName(source)
                  console.warn(`[歌曲播放] 地址拉不动（${probe.reason} ${probe.status}）：${songInfo.name} via ${failedName}`)
                  let switchedOk = false
                  if (enableAutoSwitchApiSource !== false) {
                    try {
                      const switched = await switchToOtherSource(songInfo, quality || '128k', verifiedUsername, undefined, (attempt) => { void pushProgress(attempt) })
                      if (switched?.url) {
                        const verify = await probePlayableUrl(switched.url, MUSIC_URL_PROBE_TIMEOUT_MS)
                        if (verify.ok) {
                          removePendingAfterSwitch(songInfo)
                          result = {
                            url: switched.url,
                            type: switched.quality,
                            sourceName: switched.sourceName,
                            sourceId: `probe-switch:${switched.songInfo?.source || ''}`,
                            attempts: [{ name: switched.sourceName, status: 'success' }],
                            switched: {
                              from: failedName,
                              to: switched.sourceName,
                              reason: '原链接拉不动（403/已失效）',
                            },
                          }
                          attempts = result.attempts
                          switchedOk = true
                          console.log(`[换源] ${failedName} 链接不可播，已换到 ${switched.sourceName}：${songInfo.name}`)
                          void pushProgress({ name: switched.sourceName, status: 'success' })
                        } else {
                          console.warn(`[换源] 备选源 ${switched.sourceName} 也拉不动（${verify.reason} ${verify.status}）`)
                        }
                      }
                    } catch (switchErr: any) {
                      console.warn(`[换源] 地址不可播后换源失败: ${switchErr?.message || switchErr}`)
                    }
                  }
                  if (!switchedOk) {
                    // 探测结论分两类，判决权不同（2026-11-05 修正）：
                    //   ① 确定拉不动 —— not-audio（200 却拿到 text/html / json 错误页）、http-4xx、
                    //      重定向环。这是硬结论，**不能把死链交出去**。实测：汽水《诀爱》换源到 wy 后
                    //      回避聚合 返回 https://music.163.com/404，前端「解析成功 → 播放失败 → 换源 →
                    //      又拿回同一条」死循环，界面卡在 00:00；更糟的是因为「返回了结果」不会写进
                    //      失败缓存，每次都按首次点播的 25 秒宽预算重跑一遍（日志里连刷「超出 25 秒预算」）。
                    //      这里直接抛错：前端走正常失败流程换平台/跳下一首，失败也会被记住，
                    //      下次重试收紧到 9 秒。
                    //   ② 超时 / 网络错误 / 5xx —— 仍不判死，照旧返回原地址（可能是慢 CDN 抽风）。
                    //   ③ 限流（567/412）—— 重取一次仍被拒：明确告知「节点暂时拒绝，稍后重试」，
                    //      并写失败短缓存让前端退避/换平台；不要再把被拒链接丢给 <audio> 空转。
                    if (isDefinitelyUnplayable(probe)) {
                      // 显式记一次失败：这条路径已经拿到 result 了，走不到下面按"没结果"记失败的 branch，
                      // 不记的话同一首歌会一直按首次点播的 25 秒宽预算重跑。
                      rememberMusicUrlFailure(
                        failKey,
                        `${failedName} 返回的地址不是音频（${probe.reason} ${probe.status}）`,
                        attempts,
                      )
                      throw new Error(`${failedName} 返回的地址不是音频（${probe.reason} ${probe.status}），已跳过该源`)
                    }
                    if (isProbeRateLimited(probe)) {
                      const limitMsg = `${failedName} 的播放节点暂时拒绝访问（${probe.reason} ${probe.status}，限流/风控），请稍后重试或换其他平台`
                      rememberMusicUrlFailure(failKey, limitMsg, attempts)
                      const limitErr: any = new Error(limitMsg)
                      limitErr.attempts = attempts
                      throw limitErr
                    }
                    console.warn(`[歌曲播放] 地址探测不可用但换源也没命中，仍返回原地址：${songInfo.name}（${failedName}）`)
                  }
                }
              }

              // 2. Mixed Content Handling (Optional Proxy) implementation details handled by frontend now
              // But we can keep the log for debugging
              if (result.url.startsWith('http://')) {
                // console.log(`[歌曲播放] 提示: 音频链接为 HTTP 协议: ${result.url}`)
              }

              result.requestedSource = songInfo.source
              result.downloadSource = fileCache.detectDownloadSource(result.url, songInfo.source)
            }

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
            if (_abNoCrossBookSwitch && result.isPreview) audiobookStats.recordPreview()
          } catch (err: any) {
            // err 可能是 undefined / 字符串（自定义源透传），统一经 describeError 归一，
            // 保证响应体里 error 一定是有内容的字符串，前端能直接弹提示
            const errText = describeError(err)
            console.error('[歌曲播放] 音频地址解析失败:', errText)
            const reason = err && err.reason ? String(err.reason) : (_abNoCrossBookSwitch ? 'UNAVAILABLE' : '')
            // 有声书章节取链失败：给前端结构化错误码，用于单章标 unavailable / VIP_REQUIRED，
            // 而不是把整页标成加载失败；不额外打上游。
            // D9：purchase 第四态需 QQ 绿钻/酷我听书 VIP 账号做 2×2 对照，当前保守兜底：
            // 不产 purchase，付费统一归 vip + 保守文案；取链后结构化错误码区分 VIP_REQUIRED/UNAVAILABLE。
            const isAbChapter = !!_abNoCrossBookSwitch
            const isKugouRestricted = _abSongInfo?.source === 'kg' && (err?.kugouReason === 'HQ_VIP_ONLY' || err?.kugouReason === 'PREVIEW_ONLY')
            const abReason = isAbChapter
              ? (reason === 'VIP_REQUIRED' || reason === 'UNAVAILABLE'
                ? reason
                : /104003|needPay|buy_key|VIP/i.test(errText)
                  ? 'VIP_REQUIRED'
                  : 'UNAVAILABLE')
              : ''
            // G9-1：有声书章节取链失败回填统计（不新增上游请求）
            if (abReason) audiobookStats.recordUrlFail(abReason)
            // 酷我有声书章节 VIP_REQUIRED：走登录态复查 + 30min 节流后按业务域触发 cyp 按需领取
            // （放在返回 500 之前，不打断原有错误响应，内部永不抛错）
            if (abReason === 'VIP_REQUIRED' && _abSongInfo?.source === 'kw') {
              try {
                musicAccount.probeAccountAfterFailure('kw', { category: 'audiobook' })
              } catch { /* 忽略，不影响错误返回 */ }
            }
            // 酷狗标准版受限提示：仅 HQ_VIP_ONLY/PREVIEW_ONLY 时异步旁路查已对拍的 trial 权益，
            // 3s 超时、失败静默、不改 audiobookReason/error 主字段，不进主链。
            let kugouTrialHint = ''
            if (_abSongInfo?.source === 'kg' && isKugouRestricted) {
              try {
                const _kgCookie = musicAccount.getCookie('kg')
                if (_kgCookie) kugouTrialHint = await Promise.race([
                  musicAccount.fetchKugouTrialHint(_kgCookie),
                  new Promise<string>(resolve => setTimeout(() => resolve(''), 3000)),
                ])
              } catch { /* 旁路失败静默 */ }
            }
            // [Fix] Return 500 but with specific error JSON to let frontend show detailed toast
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              error: errText,
              code: 500,
              ...(reason ? { reason } : {}),
              ...(abReason ? { audiobookReason: abReason } : {}),
              ...(kugouTrialHint ? { hint: kugouTrialHint } : {}),
              attempts: err && err.attempts,
              // 命中失败短缓存时告诉前端「多久后可重试」，前端据此退避而不是立刻重来
              failureCached: err && err.failureCached === true,
              retryAfterMs: err && err.retryAfterMs,
            }))
          }
        })
        return
      }

      // [新增] 音质真实大小 API
      if (pathname === '/api/music/quality/size' && req.method === 'POST') {
        const clientUsername = req.headers['x-user-name'] as string | undefined

        let verifiedUsername = 'open'
        if (clientUsername && clientUsername !== 'default' && clientUsername !== 'open' && clientUsername !== '_open') {
          const verified = verifyUserAuth(req)
          if (!verified || verified !== clientUsername) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          verifiedUsername = verified
        }

        void readBody(req).then(async body => {
          try {
            let { songInfo, quality } = JSON.parse(body)
            songInfo = normalizeSongInfo(songInfo)
            if (!songInfo || !songInfo.source || !quality) {
              throw new Error('Invalid quality size request')
            }

            const result = await resolveServerSong(songInfo, quality, verifiedUsername, false)
            const bytes = await getAudioRemoteSize(result.url)
            if (!bytes) throw new Error('无法读取真实文件大小')

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              success: true,
              quality,
              bytes,
              size: formatBytes(bytes),
              type: result.quality,
              source: fileCache.detectDownloadSource(result.url, result.downloadSource || result.songInfo?.source),
              sourceName: result.sourceName,
            }))
          } catch (err: any) {
            console.error('[音质探测] 获取文件大小失败:', err.message)
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: err.message, code: 500 }))
          }
        })
        return
      }

      // [新增] 歌词 API
      if (pathname === '/api/music/lyric' && req.method === 'POST') {
        void readBody(req).then(async body => {
          try {
            let { songInfo } = JSON.parse(body)
            songInfo = normalizeSongInfo(songInfo)
            if (!songInfo || !songInfo.source) {
              throw new Error('Invalid songInfo')
            }
            const source = songInfo.source
            if (!musicSdk[source] || !musicSdk[source].getLyric) {
              throw new Error(`Source ${source} not supported`)
            }
            const result = await musicSdk[source].getLyric(songInfo)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
          } catch (err: any) {
            console.error(err)
            res.writeHead(500)
            res.end(err.message)
          }
        })
        return
      }

      // [新增] 热搜 API
      if (pathname === '/api/music/hotSearch' && req.method === 'GET') {
        const source = urlObj.searchParams.get('source') || 'mg'

        try {
          // 检查是否支持热搜
          if (!musicSdk[source] || !musicSdk[source].hotSearch) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: '该音源不支持热搜功能' }))
            return
          }

          // 热搜是「顺带看看」的功能，不该被单个平台的超时拖住、更不该因此空着。
          // 单平台超时实测会遇到 Request Timeout（2026-11-04 246 日志），原来直接返回 [],
          // 用户在界面上就是「热搜一片空白」。改为：首选平台 → 依次兜底其它支持热搜的平台
          // → 全挂则用 30 分钟内最近一次成功结果（标 stale）。
          const HOT_SEARCH_TIMEOUT_MS = 6000
          const HOT_SEARCH_CACHE_MS = 30 * 60 * 1000
          type HotCache = { at: number; list: any }
          const hotCache: Map<string, HotCache> = ((global as any).__lxHotSearchCache ??= new Map())

          const withTimeout = async <T>(p: Promise<T>, ms: number, label: string): Promise<T> => {
            let timer: NodeJS.Timeout | undefined
            try {
              return await Promise.race([
                p,
                new Promise<T>((_, reject) => {
                  timer = setTimeout(() => reject(new Error(`${label} 超时 (${ms}ms)`)), ms)
                  timer.unref?.()
                }),
              ])
            } finally {
              if (timer) clearTimeout(timer)
            }
          }

          const candidates = [source, ...Object.keys(musicSdk).filter(k => k !== source && musicSdk[k]?.hotSearch?.getList)]
          const failures: string[] = []
          let payload: any = null
          let usedSource = ''
          for (const cand of candidates) {
            const getter = musicSdk[cand]?.hotSearch?.getList
            if (!getter) continue
            try {
              const list = await withTimeout(Promise.resolve(getter.call(musicSdk[cand].hotSearch)), HOT_SEARCH_TIMEOUT_MS, cand)
              // SDK 六个平台都返回 `{ source, list }` 对象（前端按 data.list 消费），
              // 这里必须用兼容判定；早先用 Array.isArray 会把每个平台都误判成空结果，
              // 兜底跑满 5 个平台仍返回 []（2026-11-05 test-r42 实机回归）。
              if (hasHotSearchItems(list)) {
                payload = list
                usedSource = cand
                hotCache.set(cand, { at: Date.now(), list })
                if (cand !== source) console.warn(`[热搜服务] ${source} 不可用（${failures.join('；') || '无数据'}），已兜底到 ${cand}`)
                break
              }
              failures.push(`${cand}: 空结果`)
            } catch (e: any) {
              failures.push(`${cand}: ${e?.message || e}`)
            }
          }

          if (!payload) {
            // 全平台都拿不到：退回最近 30 分钟的成功结果，避免界面直接空掉
            const stale = [...hotCache.entries()].sort((a, b) => b[1].at - a[1].at)[0]
            if (stale && Date.now() - stale[1].at <= HOT_SEARCH_CACHE_MS) {
              console.warn(`[热搜服务] 全部平台失败（${failures.join('；')}），返回 ${stale[0]} 的缓存结果`)
              res.writeHead(200, {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
                'X-Hot-Search-Stale': '1',
              })
              res.end(JSON.stringify(stale[1].list))
              return
            }
            console.error('[热搜服务] 获取热搜失败:', failures.join('；'))
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify([]))
            return
          }

          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=300', // 5分钟缓存
            ...(usedSource !== source ? { 'X-Hot-Search-Source': usedSource } : {}),
          })
          res.end(JSON.stringify(payload))
        } catch (err: any) {
          console.error('[热搜服务] 获取热搜失败:', err.message)
          // Return empty array instead of 500 to keep UI stable
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify([]))
        }
        return
      }

      // ---- 喜好电台（首启喜好向导 → 按喜好搜歌单取歌随机播放）----
      // 纯新增，不改现有歌单/榜单/取链逻辑；tags 接口只返回静态选项，radio 接口低频联网并缓存。
      if (pathname === '/api/music/preference/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ tags: PREFERENCE_TAGS }))
        return
      }
      if (pathname === '/api/music/preference/radio') {
        try {
          const tagsParam = urlObj.searchParams.get('tags') || ''
          const artistsParam = urlObj.searchParams.get('artists') || ''
          // 艺人作为种子：名字直接当关键词走同一条「关键词→真实歌单→取歌」链路
          const tags = [tagsParam, artistsParam]
            .flatMap(s => s.split(','))
            .map(s => s.trim()).filter(Boolean)
          const round = Math.max(0, parseInt(urlObj.searchParams.get('round') || '0', 10) || 0)
          const excludeParam = urlObj.searchParams.get('excludeKeys') || ''
          const excludeKeys = excludeParam
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
            .slice(0, 500) // 请求体上限：前端只传已播/已 dislike 的 songKey，超量截断防滥用
          const result = await withRouteTimeout(
            fetchPreferenceRadio(tags, '', { round, excludeKeys }),
            SONG_LIST_ROUTE_TIMEOUT_MS * 3, // 跨源取池串行最多 6 个平台 × 每源 2 次外查，放宽到读列表超时的 3 倍
            '喜好电台取池',
          )
          // 与歌单详情端点一致地归一歌曲字段
          if (result && Array.isArray(result.list)) {
            result.list = result.list.map(normalizeSongInfo)
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(result))
        } catch (err: any) {
          console.error('[喜好电台] 请求失败:', err)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ tags: [], list: [], total: 0 }))
        }
        return
      }

      // ---- 3.2 随心听续拉：队列尾部快见底时按画像再拉一批（排除已播/已 dislike）----
      // 与 /preference/radio 同一取池链路，只是 round 换平台起点+页码、带 excludeKeys 去重；
      // 前端收到空列表就停手（说明该轮画像已覆盖全，等下一轮或换画像）。
      if (pathname === '/api/music/preference/more') {
        try {
          const tagsParam = urlObj.searchParams.get('tags') || ''
          const artistsParam = urlObj.searchParams.get('artists') || ''
          const tags = [tagsParam, artistsParam]
            .flatMap(s => s.split(','))
            .map(s => s.trim()).filter(Boolean)
          const round = Math.max(1, parseInt(urlObj.searchParams.get('round') || '1', 10) || 1)
          const excludeKeys = (urlObj.searchParams.get('excludeKeys') || '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
            .slice(0, 500)
          const result = await withRouteTimeout(
            fetchPreferenceRadio(tags, '', { round, excludeKeys }),
            SONG_LIST_ROUTE_TIMEOUT_MS * 3,
            '喜好电台续拉',
          )
          if (result && Array.isArray(result.list)) {
            result.list = result.list.map(normalizeSongInfo)
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ ...result, round }))
        } catch (err: any) {
          console.error('[喜好电台] 续拉失败:', err)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ tags: [], list: [], total: 0, round: 0 }))
        }
        return
      }

      // ---- 3.3 红心反推口味：拿前端传来的红心歌手名单 → 反向推出口味标签 ----
      // 前端只传歌手名（不传歌单/账号数据），服务端匿名搜公开歌单后统计歌单名命中的曲风词。
      if (pathname === '/api/music/preference/taste') {
        try {
          const artistsParam = urlObj.searchParams.get('artists') || ''
          const artists = artistsParam.split(',').map(s => s.trim()).filter(Boolean).slice(0, 6)
          const result = await withRouteTimeout(
            inferTasteFromLovedArtists(artists),
            SONG_LIST_ROUTE_TIMEOUT_MS * 2,
            '红心反推口味',
          )
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, artists: result.artists, tags: result.tags, list: result.tags.map(t => t.id) }))
        } catch (err: any) {
          console.error('[喜好电台] 红心反推失败:', err)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, artists: [], tags: [], list: [] }))
        }
        return
      }

      // [新增] 歌单分类标签 API
      // ---- 歌单 / 排行榜 的前置分发 ----
      // musicSdk 里没有 kglite（酷狗概念版）和 soda（汽水）这两个来源，直接走
      // musicSdk[source].songList / .leaderboard 必然抛「does not support」。
      // 这里在进入各端点前统一处理：
      //   - kglite：与酷狗共用同一份歌单/榜单数据（概念版只是取链通道不同，取链仍优先
      //     走 kglite），所以取数据时映射回 kg；
      //   - soda  ：不在 musicSdk 里，整体转给 extraSources/soda 的实现。
      {
        const rawSource = urlObj.searchParams.get('source') || ''
        const songListPaths = [
          '/api/music/songList/tags',
          '/api/music/songList/list',
          '/api/music/songList/detail',
          '/api/music/songList/search',
          '/api/music/songList/userPlaylist',
          '/api/music/leaderboard/boards',
          '/api/music/leaderboard/list',
        ]
        if (songListPaths.includes(pathname)) {
          if (rawSource === 'kglite') {
            urlObj.searchParams.set('source', 'kg')
            // 概念版没有独立的歌单/榜单接口：数据来自酷狗公共接口。
            // 用响应头如实标注，前端要展示时可以读；不改 body 里的 source，
            // 因为歌曲的 source 仍必须是 kg（取链走 kg，概念版只是另一条取链通道）。
            res.setHeader('x-lx-data-source', 'kg')
            res.setHeader('x-lx-data-source-note', 'kugou-public')
          } else if (rawSource === 'soda') {
            try {
              let result: any = null
              if (pathname === '/api/music/songList/tags') {
                result = await extraSources.getSongListTags('soda')
              } else if (pathname === '/api/music/songList/list') {
                result = await extraSources.getSongListList(
                  'soda',
                  urlObj.searchParams.get('tagId') || '',
                  parseInt(urlObj.searchParams.get('page') || '1'),
                )
              } else if (pathname === '/api/music/songList/detail') {
                result = await extraSources.getSongListDetail('soda', urlObj.searchParams.get('id') || '')
              } else if (pathname === '/api/music/songList/search') {
                result = await extraSources.searchSongList(
                  'soda',
                  urlObj.searchParams.get('text') || '',
                  parseInt(urlObj.searchParams.get('page') || '1'),
                )
              } else if (pathname === '/api/music/leaderboard/boards') {
                result = await extraSources.getLeaderboardBoards('soda')
              } else {
                result = await extraSources.getLeaderboardList('soda', urlObj.searchParams.get('bangid') || '')
              }
              // 只有返回歌曲的端点需要归一（歌单列表 / 标签返回的是歌单对象，不是歌曲）
              if (result && Array.isArray(result.list)
                && (pathname === '/api/music/songList/detail' || pathname === '/api/music/leaderboard/list')) {
                result.list = result.list.map(normalizeSongInfo)
              }
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify(result))
            } catch (err: any) {
              console.error(`[汽水歌单/榜单] 请求失败 (${pathname}):`, err)
              res.writeHead(500, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: err?.message || '汽水歌单/榜单请求失败' }))
            }
            return
          } else if (rawSource === 'bili') {
            try {
              let result: any = null
              if (pathname === '/api/music/songList/tags') {
                result = await extraSources.getSongListTags('bili')
              } else if (pathname === '/api/music/songList/list') {
                result = await extraSources.getSongListList('bili', urlObj.searchParams.get('tagId') || '', parseInt(urlObj.searchParams.get('page') || '1'))
              } else if (pathname === '/api/music/songList/detail') {
                result = await extraSources.getSongListDetail('bili', urlObj.searchParams.get('id') || '')
              } else if (pathname === '/api/music/songList/search') {
                result = await extraSources.searchSongList('bili', urlObj.searchParams.get('text') || '', parseInt(urlObj.searchParams.get('page') || '1'))
              } else if (pathname === '/api/music/leaderboard/boards') {
                result = await extraSources.getLeaderboardBoards('bili')
              } else {
                result = await extraSources.getLeaderboardList('bili', urlObj.searchParams.get('bangid') || '')
              }
              // 只有返回歌曲的端点需要归一（歌单列表 / 标签返回的是歌单对象，不是歌曲）
              if (result && Array.isArray(result.list)
                && (pathname === '/api/music/songList/detail' || pathname === '/api/music/leaderboard/list')) {
                result.list = result.list.map(normalizeSongInfo)
              }
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify(result))
            } catch (err: any) {
              console.error(`[B站歌单/榜单] 请求失败 (${pathname}):`, err)
              res.writeHead(500, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: err?.message || 'B站歌单/榜单请求失败' }))
            }
            return
          } else if (rawSource === 'au') {
            try {
              let result: any = null
              if (pathname === '/api/music/songList/tags') {
                result = await extraSources.getSongListTags('au')
              } else if (pathname === '/api/music/songList/list') {
                result = await extraSources.getSongListList('au', urlObj.searchParams.get('tagId') || '', parseInt(urlObj.searchParams.get('page') || '1'))
              } else if (pathname === '/api/music/songList/detail') {
                result = await extraSources.getSongListDetail('au', urlObj.searchParams.get('id') || '')
              } else if (pathname === '/api/music/songList/search') {
                result = await extraSources.searchSongList('au', urlObj.searchParams.get('text') || '', parseInt(urlObj.searchParams.get('page') || '1'))
              } else if (pathname === '/api/music/leaderboard/boards') {
                result = await extraSources.getLeaderboardBoards('au')
              } else {
                result = await extraSources.getLeaderboardList('au', urlObj.searchParams.get('bangid') || '')
              }
              if (result && Array.isArray(result.list)
                && (pathname === '/api/music/songList/detail' || pathname === '/api/music/leaderboard/list')) {
                result.list = result.list.map(normalizeSongInfo)
              }
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify(result))
            } catch (err: any) {
              console.error(`[Audius歌单/榜单] 请求失败 (${pathname}):`, err)
              res.writeHead(500, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: err?.message || 'Audius歌单/榜单请求失败' }))
            }
            return
          }
        }
      }

      if (pathname === '/api/music/songList/tags' && req.method === 'GET') {
        const source = urlObj.searchParams.get('source') || 'wy'
        try {
          if (!musicSdk[source] || !musicSdk[source].songList) {
            throw new Error(`Source ${source} does not support songList`)
          }
          const result = await musicSdk[source].songList.getTags()
          const sortList = musicSdk[source].songList.sortList
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ...result, sortList }))
        } catch (err: any) {
          console.error(`[歌单服务] 获取歌单分类标签失败:`, err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err.message || '获取歌单标签失败' }))
        }
        return
      }
      // [新增] 歌单列表 API
      if (pathname === '/api/music/songList/list' && req.method === 'GET') {
        const source = urlObj.searchParams.get('source') || 'wy'
        const tagId = urlObj.searchParams.get('tagId') || ''
        const sortId = urlObj.searchParams.get('sortId') || 'hot'
        const page = parseInt(urlObj.searchParams.get('page') || '1')
        try {
          if (!musicSdk[source] || !musicSdk[source].songList) {
            throw new Error(`Source ${source} does not support songList`)
          }
          const result = await withRouteTimeout(
            Promise.resolve(musicSdk[source].songList.getList(sortId, tagId, page)),
            SONG_LIST_ROUTE_TIMEOUT_MS,
            `歌单列表 ${source}`,
          )
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (err: any) {
          if (isRouteTimeout(err)) {
            console.warn(`[歌单服务] 获取歌单列表超时，降级返回空列表:`, err?.message)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              source,
              list: [],
              total: 0,
              degraded: true,
              message: `歌单列表接口超时（${SONG_LIST_ROUTE_TIMEOUT_MS}ms），已降级返回空列表`,
            }))
            return
          }
          console.error(`[歌单服务] 获取歌单列表失败:`, err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err.message || '获取歌单列表失败' }))
        }
        return
      }
      // B站多P真实页数批量查询：视频搜索返回字段不含分P数，前端拿到列表后批量回填「多P」角标
      if (pathname === '/api/music/bili/multipart-counts' && req.method === 'POST') {
        void readBody(req).then(async (body) => {
          let bvids: string[] = []
          try {
            const parsed = JSON.parse(body || '{}')
            if (Array.isArray(parsed?.bvids)) bvids = parsed.bvids.map((v: any) => String(v || '')).slice(0, 50)
          } catch { /* 非法 JSON 按空列表处理 */ }
          try {
            const counts = bvids.length ? await biliExtra.fetchMultipartCounts(bvids) : {}
            sendJson(req, res, 200, { counts })
          } catch (err: any) {
            sendJson(req, res, 200, { counts: {}, error: err?.message || '探测失败' })
          }
        }).catch(() => {
          if (!res.writableEnded) sendJson(req, res, 200, { counts: {} })
        })
        return
      }
      // [新增] 歌单详情 API
      if (pathname === '/api/music/songList/detail' && req.method === 'GET') {
        const source = urlObj.searchParams.get('source') || 'wy'
        const id = urlObj.searchParams.get('id')
        const page = parseInt(urlObj.searchParams.get('page') || '1')
        if (!id) {
          res.writeHead(400)
          res.end('Missing id')
          return
        }
        try {
          if (!musicSdk[source] || !musicSdk[source].songList) {
            throw new Error(`Source ${source} does not support songList`)
          }
          const result = await withRouteTimeout(
            Promise.resolve(musicSdk[source].songList.getListDetail(id, page)),
            SONG_LIST_ROUTE_TIMEOUT_MS,
            `歌单详情 ${source}`,
          )
          if (result && result.list) {
            result.list = result.list.map(normalizeSongInfo)
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (err: any) {
          if (isRouteTimeout(err)) {
            console.warn(`[歌单服务] 获取歌单详情超时，降级返回空列表:`, err?.message)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              source,
              list: [],
              total: 0,
              degraded: true,
              message: `歌单详情接口超时（${SONG_LIST_ROUTE_TIMEOUT_MS}ms），已降级返回空列表`,
            }))
            return
          }
          console.error(`[歌单服务] 获取歌单详情失败:`, err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err.message || '获取歌单详情失败' }))
        }
        return
      }
      // [新增] 歌单搜索 API
      if (pathname === '/api/music/songList/search' && req.method === 'GET') {
        const source = urlObj.searchParams.get('source') || 'wy'
        const text = urlObj.searchParams.get('text')
        const page = parseInt(urlObj.searchParams.get('page') || '1')
        if (!text) {
          res.writeHead(400)
          res.end('Missing text')
          return
        }
        try {
          if (!musicSdk[source] || !musicSdk[source].songList) {
            throw new Error(`Source ${source} does not support songList`)
          }
          const result = await withRouteTimeout(
            Promise.resolve(musicSdk[source].songList.search(text, page)),
            SONG_LIST_ROUTE_TIMEOUT_MS,
            `歌单搜索 ${source}`,
          )
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (err: any) {
          if (isRouteTimeout(err)) {
            console.warn(`[歌单服务] 搜索歌单超时，降级返回空列表:`, err?.message)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              source,
              list: [],
              total: 0,
              degraded: true,
              message: `歌单搜索接口超时（${SONG_LIST_ROUTE_TIMEOUT_MS}ms），已降级返回空列表`,
            }))
            return
          }
          console.error(`[歌单服务] 搜索歌单失败:`, err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err.message || '搜索歌单失败' }))
        }
        return
      }

      // 在线收藏（登录账号的个人歌单）—— 2026-12 第一期
      // 只回「该登录用户此刻是否有可用的平台账号」的布尔，前端据此决定整块显示/隐藏。
      if (pathname === '/api/music/onlineFavorites/status' && req.method === 'GET') {
        const username = verifyUserAuth(req)
        const enabled = !!username && musicAccount.isEnabled()
        const sources = getOnlineFavStatus((s) => enabled && musicAccount.isSupportedSource(s) && isUserAllowed(username))
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ success: true, loggedIn: !!username, enabled, sources }))
        return
      }

      // 在线收藏 - 个人歌单列表（未登录 401；前端收到 401 整块隐藏）
      if (pathname === '/api/music/onlineFavorites/list' && req.method === 'GET') {
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized', list: [] }))
          return
        }
        const source = urlObj.searchParams.get('source') || ''
        if (!isOnlineFavSource(source)) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: '不支持的来源' }))
          return
        }
        if (!musicAccount.isEnabled() || !musicAccount.isSupportedSource(source) || !isUserAllowed(username) || !hasOnlineFavAccount(source)) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, available: false, source, list: [] }))
          return
        }
        try {
          const data = await withRouteTimeout(getOnlineFavList(source), SONG_LIST_ROUTE_TIMEOUT_MS, `在线收藏 ${source}`)
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, available: true, ...data }))
        } catch (err: any) {
          console.error(`[在线收藏] 获取个人歌单失败 (${source}):`, err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, available: true, source, list: [], message: err?.message || '获取在线收藏失败' }))
        }
        return
      }

      // 网易云电台（djRadio）—— 2026-12 第一期
      // 分类 / 分类下热门 / 电台节目列表：匿名可用（节目列表带账号 cookie 能多拿受限节目）。
      if (pathname === '/api/music/radio/categories' && req.method === 'GET') {
        try {
          const data = await withRouteTimeout(getRadioCategories(), SONG_LIST_ROUTE_TIMEOUT_MS, '电台分类')
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, ...data }))
        } catch (err: any) {
          console.error('[电台] 获取分类失败:', err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, list: [], message: err?.message || '获取电台分类失败' }))
        }
        return
      }
      if (pathname === '/api/music/radio/hot' && req.method === 'GET') {
        const categoryId = urlObj.searchParams.get('categoryId') || ''
        const limit = Math.min(60, Math.max(1, parseInt(urlObj.searchParams.get('limit') || '24') || 24))
        const offset = Math.max(0, parseInt(urlObj.searchParams.get('offset') || '0') || 0)
        try {
          const data = await withRouteTimeout(getRadioHot(categoryId, limit, offset), SONG_LIST_ROUTE_TIMEOUT_MS, '电台热门')
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, source: 'wy', ...data }))
        } catch (err: any) {
          console.error('[电台] 获取热门电台失败:', err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, source: 'wy', list: [], total: 0, message: err?.message || '获取热门电台失败' }))
        }
        return
      }
      if (pathname === '/api/music/radio/programs' && req.method === 'GET') {
        const rid = urlObj.searchParams.get('id') || ''
        if (!rid) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Missing id' }))
          return
        }
        const page = Math.max(1, parseInt(urlObj.searchParams.get('page') || '1') || 1)
        const limit = Math.min(100, Math.max(1, parseInt(urlObj.searchParams.get('limit') || '50') || 50))
        try {
          const cookie = musicAccount.isEnabled() ? (musicAccount.getCookie('wy') || '') : ''
          const data = await withRouteTimeout(getRadioPrograms(rid, page, limit, cookie), SONG_LIST_ROUTE_TIMEOUT_MS, '电台节目')
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, source: 'wy', ...data }))
        } catch (err: any) {
          console.error('[电台] 获取节目列表失败:', err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, source: 'wy', list: [], total: 0, message: err?.message || '获取节目列表失败' }))
        }
        return
      }
      if (pathname === '/api/music/radio/subed' && req.method === 'GET') {
        // 我的订阅电台：未登录 401（前端据此隐藏整块）；登录但没配网易账号/没权限 → available:false
        const username = verifyUserAuth(req)
        if (!username) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized', list: [] }))
          return
        }
        const enabled = musicAccount.isEnabled() && isUserAllowed(username) && musicAccount.isSupportedSource('wy')
        const cookie = enabled ? (musicAccount.getCookie('wy') || '') : ''
        if (!enabled || !cookie) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, available: false, source: 'wy', list: [], total: 0 }))
          return
        }
        try {
          const data = await withRouteTimeout(getRadioSubed(cookie), SONG_LIST_ROUTE_TIMEOUT_MS, '我的订阅电台')
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, available: true, source: 'wy', ...data }))
        } catch (err: any) {
          console.error('[电台] 获取订阅电台失败:', err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, available: true, source: 'wy', list: [], total: 0, message: err?.message || '获取订阅电台失败' }))
        }
        return
      }
      if (pathname === '/api/music/radio/search' && req.method === 'GET') {
        const text = urlObj.searchParams.get('text') || ''
        if (!text) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Missing text' }))
          return
        }
        const page = Math.max(1, parseInt(urlObj.searchParams.get('page') || '1') || 1)
        const limit = Math.min(50, Math.max(1, parseInt(urlObj.searchParams.get('limit') || '20') || 20))
        try {
          const data = await withRouteTimeout(searchRadios(text, page, limit), SONG_LIST_ROUTE_TIMEOUT_MS, '电台搜索')
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, source: 'wy', ...data }))
        } catch (err: any) {
          console.error('[电台] 搜索电台失败:', err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, source: 'wy', list: [], total: 0, message: err?.message || '搜索电台失败' }))
        }
        return
      }

      // [新增] 获取用户歌单 API
      if (pathname === '/api/music/songList/userPlaylist' && req.method === 'GET') {
        const source = urlObj.searchParams.get('source') || 'tx'
        const uid = urlObj.searchParams.get('uid')
        const page = parseInt(urlObj.searchParams.get('page') || '1')
        if (!uid) {
          res.writeHead(400)
          res.end('Missing uid')
          return
        }
        try {
          if (!musicSdk[source] || !musicSdk[source].userPlaylist) {
            throw new Error(`Source ${source} does not support userPlaylist`)
          }
          const result = await musicSdk[source].userPlaylist.getList(uid, page)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (err: any) {
          console.error(`[用户歌单] 获取用户歌单失败:`, err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err.message || '获取用户歌单失败' }))
        }
        return
      }

      // 固定排行榜 - 获取用户固定的榜单（未登录返回 401）
      if (pathname === '/api/music/leaderboard/pins' && req.method === 'GET') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        try {
          const list = getPinnedLeaderboards(verified)
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, list }))
        } catch (err: any) {
          console.error('[排行榜] 获取固定榜单失败:', err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: err.message || '获取固定榜单失败' }))
        }
        return
      }

      // 固定排行榜 - 固定/取消固定榜单（未登录返回 401）
      if (pathname === '/api/music/leaderboard/pin' && req.method === 'POST') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(body => {
          try {
            const payload = JSON.parse(body || '{}')
            const source = String(payload.source || '').trim()
            const bangid = String(payload.bangid || '').trim()
            const name = String(payload.name || '').trim()
            if (!source || !bangid) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: 'Missing source or bangid' }))
              return
            }
            const current = getPinnedLeaderboards(verified)
            const idx = current.findIndex(item => item.source === source && String(item.bangid) === bangid)
            const shouldPin = typeof payload.pinned === 'boolean' ? payload.pinned : idx === -1
            let next = [...current]
            if (shouldPin) {
              const entry = { source, bangid, name: name || (idx >= 0 ? current[idx].name : bangid), pinnedAt: Date.now() }
              if (idx >= 0) next[idx] = entry
              else next.unshift(entry)
            } else if (idx >= 0) {
              next.splice(idx, 1)
            }
            savePinnedLeaderboards(verified, next)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, pinned: shouldPin, list: next }))
          } catch (err: any) {
            console.error('[排行榜] 更新固定榜单失败:', err)
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: err.message || '更新固定榜单失败' }))
            }
          }
        }).catch((err: any) => {
          console.error('[排行榜] 读取固定榜单请求体失败:', err)
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: '请求体读取失败' }))
          }
        })
        return
      }

      // [A1] 汽水漫游 - 安全画像（绝不含 token/凭据）
      if (pathname === '/api/music/qishui/roam/profile' && req.method === 'GET') {
        const verified = verifyUserAuth(req)
        const preference = verified ? getQishuiRoamPreference(verified) : 'familiar'
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ success: true, profile: safeRoamProfile(preference) }))
        return
      }

      // [A1] 汽水漫游 - 保存熟悉/尝鲜偏好（未登录返回 401）
      if (pathname === '/api/music/qishui/roam/preference' && req.method === 'POST') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(body => {
          try {
            const payload = JSON.parse(body || '{}')
            const preference = payload.preference === 'fresh' ? 'fresh' : 'familiar'
            saveQishuiRoamPreference(verified, preference)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, preference }))
          } catch (err: any) {
            console.error('[汽水漫游] 保存偏好失败:', err)
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, message: err.message || '保存偏好失败' }))
            }
          }
        }).catch((err: any) => {
          console.error('[汽水漫游] 读取请求体失败:', err)
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: '请求体读取失败' }))
          }
        })
        return
      }

      // [A1] 汽水漫游 - 熟悉/尝鲜曲目（低频取数；dislike 过滤交由前端现有 DislikeManager）
      if (pathname === '/api/music/qishui/roam/feed' && req.method === 'GET') {
        const verified = verifyUserAuth(req)
        const rawPref = urlObj.searchParams.get('preference')
        const preference: 'familiar' | 'fresh' = rawPref === 'fresh' || rawPref === 'familiar'
          ? rawPref
          : (verified ? getQishuiRoamPreference(verified) : 'familiar')
        const scene = urlObj.searchParams.get('scene') || ''
        const count = Math.min(Math.max(parseInt(urlObj.searchParams.get('count') || '20', 10) || 20, 1), 30)
        try {
          const list = await fetchQishuiRoam({ preference, scene, count })
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, preference, list, total: list.length }))
        } catch (err: any) {
          console.error('[汽水漫游] 取漫游曲目失败:', err)
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: err.message || '汽水漫游失败' }))
        }
        return
      }

      // [A1] 汽水漫游 - 场景模式列表
      if (pathname === '/api/music/qishui/roam/scenes' && req.method === 'GET') {
        try {
          const list = await fetchQishuiScenes()
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, list }))
        } catch (err: any) {
          console.error('[汽水漫游] 取场景列表失败:', err)
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: err.message || '取场景失败' }))
        }
        return
      }

      // ---- 平台模式（借用各平台云端推荐算法；「随心听」是 lxserver 独有入口，不在此列）----
      // 只回布尔可用性，不泄露任何 Cookie；显隐按「模式」而非平台一刀切。
      if (pathname === '/api/music/modes/availability' && req.method === 'GET') {
        const username = verifyUserAuth(req)
        const enabled = !!username && musicAccount.isEnabled() && isUserAllowed(username)
        const cap = enabled ? musicAccount.getSourceCapabilities(username) : {}
        const can = (src: string) => !!cap[src]?.account && musicAccount.isSupportedSource(src)
        // 咪咕畅听强依赖 pacmtoken（mg 的 essentialKey）：只按 loginKeys 结构判会放行进
        // 只有 migu-utoken-sessionid 之类会话字段的 Cookie，点进去才报「需要先配置咪咕账号」。
        const mgEssential = musicAccount.getPlatform('mg')?.essentialKey || ''
        const canMiguListenFreely = can('mg') && !!mgEssential
          && (() => {
            try { return !!pickPacmToken(musicAccount.getCookie('mg') || '') }
            catch { return false }
          })()
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({
          success: true,
          modes: {
            qishui_roam: true, // 匿名车机协议，永久可用
            netease_heartbeat: can('wy'),
            migu_listen_freely: canMiguListenFreely,
            qq_radio: can('tx'), // 个性电台（猜你喜欢 id=99），需 tx 账号 uin
          },
          // 只读能力说明（不含 Cookie/昵称）：供前端在无可用模式时提示去绑定哪个账号
          hints: {
            netease_heartbeat: '需配置网易云账号',
            migu_listen_freely: '需配置咪咕账号（pacmtoken）',
            qq_radio: '需配置 QQ 音乐账号',
          },
        }))
        return
      }

      // QQ 音乐个性电台（猜你喜欢 id=99）：需 tx 账号（comm.uid 必须是真实 uin 才有个性化结果）
      if (pathname === '/api/music/modes/qq/radio' && req.method === 'GET') {
        const username = verifyUserAuth(req)
        const cap = username && musicAccount.isEnabled() && isUserAllowed(username) ? musicAccount.getSourceCapabilities(username) : {}
        if (!cap?.tx?.account) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: false, available: false, list: [], message: '未配置 QQ 音乐账号' }))
          return
        }
        const num = Math.min(Math.max(parseInt(urlObj.searchParams.get('num') || '5', 10) || 5, 1), 5)
        const from = Math.min(Math.max(parseInt(urlObj.searchParams.get('from') || '0', 10) || 0, 0), 2)
        try {
          const list = await withRouteTimeout(
            fetchQqRadio({ num, from }),
            SONG_LIST_ROUTE_TIMEOUT_MS,
            `QQ 个性电台 from=${from}`,
          )
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, available: true, from, list, total: list.length }))
        } catch (err: any) {
          console.error('[QQ 个性电台] 取歌失败:', err)
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, available: true, from, list: [], message: err?.message || 'QQ 个性电台失败' }))
        }
        return
      }

      // 咪咕畅听：模式/场景列表
      // 永久用 App 内已确认的 17 项静态表：匿名 tab 接口返回旧文案 + 30 场景（与 App 内 3 固定 + 14 场景不一致），
      // 直接换成在线列表会颠覆前端 MIGU_MAP 与已确认 modelId 白名单，故不接线在线 tab。
      if (pathname === '/api/music/modes/migu/scenes' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ success: true, list: MIGU_LISTEN_MODES }))
        return
      }

      // 咪咕畅听：按 modelId 取歌（必须 mg 账号，每次 5 首，队列尾部反复调用成无限流）
      if (pathname === '/api/music/modes/migu/feed' && req.method === 'GET') {
        const username = verifyUserAuth(req)
        const cap = username && musicAccount.isEnabled() && isUserAllowed(username) ? musicAccount.getSourceCapabilities(username) : {}
        if (!cap?.mg?.account) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: false, available: false, list: [], message: '未配置咪咕账号' }))
          return
        }
        const modelId = urlObj.searchParams.get('modelId') || '701000'
        const queryDataId = urlObj.searchParams.get('dataId') || ''
        try {
          const cookie = musicAccount.getCookie('mg') || ''
          // 取票与 resolvers/migu.authHeaders 同口径：个别导入的 Cookie 把 pacmtoken
          // 挤在别的字段值里，只按分号切会漏票（120 实测：明明有票却回「需要先配置咪咕账号」）
          const token = pickPacmToken(cookie)
          const onNewPacmtoken = (newToken: string) => {
            // 咪咕每次响应可能续一张新 pacmtoken，立刻写回账号存储（复用保活口径：
            // 只替换 pacmtoken 项、保留 LTToken 等设备/会话字段，绝不拼坏 Cookie）
            try {
              const cur = musicAccount.getCookie('mg') || ''
              const next = musicAccount.mergePacmToken(cur, newToken)
              if (next !== cur) musicAccount.setCookie('mg', next)
            } catch (e) { console.warn('[咪咕畅听] 新票写回失败:', e) }
          }
          // App 真机口径：优先 dataId 拉推荐流（曲目池与音质档位优于 modelId 直查）
          let dataId = queryDataId
          if (!dataId) {
            try {
              const scenes = await withRouteTimeout(fetchMiguListeningScenes(token), SONG_LIST_ROUTE_TIMEOUT_MS, '咪咕畅听场景表')
              if (scenes.newPacmtoken) onNewPacmtoken(scenes.newPacmtoken)
              dataId = (scenes.list.find((s: any) => s.sceneId === modelId) || {}).dataId || ''
            } catch (e) { console.warn('[咪咕畅听] 场景表解析失败，回退 modelId:', e) }
          }
          const list = await withRouteTimeout(
            dataId
              ? fetchMiguListenFreelyByDataId(token, dataId, onNewPacmtoken)
              : fetchMiguListenFreely(token, modelId, onNewPacmtoken),
            SONG_LIST_ROUTE_TIMEOUT_MS,
            `咪咕畅听 ${dataId ? 'dataId=' + dataId : modelId}`,
          )
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, available: true, modelId, list, total: list.length }))
        } catch (err: any) {
          console.error('[咪咕畅听] 取歌失败:', err)
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, available: true, modelId, list: [], message: err?.message || '咪咕畅听失败' }))
        }
        return
      }

      // 网易云心动：传当前 wy 歌曲 id，返回相似无限流的一批
      if (pathname === '/api/music/modes/netease/heartbeat' && req.method === 'GET') {
        const username = verifyUserAuth(req)
        const cap = username && musicAccount.isEnabled() && isUserAllowed(username) ? musicAccount.getSourceCapabilities(username) : {}
        if (!cap?.wy?.account) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: false, available: false, list: [], message: '未配置网易云账号' }))
          return
        }
        const id = urlObj.searchParams.get('id') || ''
        // 非 wy 来源的当前歌没有 wy id：前端把歌名/歌手带过来，后端去网易搜同名曲当种子，
        // 搜不到就退回账号红心画像流（songId:0），不再要求「先切到网易云源播一首歌」
        const seedName = urlObj.searchParams.get('name') || ''
        const seedSinger = urlObj.searchParams.get('singer') || ''
        const count = Math.min(Math.max(parseInt(urlObj.searchParams.get('count') || '10', 10) || 10, 1), 30)
        try {
          const list = await withRouteTimeout(
            fetchNeteaseHeartbeat(id, count, { name: seedName, singer: seedSinger }),
            SONG_LIST_ROUTE_TIMEOUT_MS,
            `网易云心动 ${id || seedName}`,
          )
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, available: true, list, total: list.length }))
        } catch (err: any) {
          console.error('[网易云心动] 取歌失败:', err)
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, available: true, list: [], message: err?.message || '网易云心动失败' }))
        }
        return
      }

      // 播放层听歌时长上报：播放器按真实已播秒数回调；服务端只认「账号取链」的播放
      if (pathname === '/api/music/playback/report' && req.method === 'POST') {
        const username = verifyUserAuth(req)
        if (!username) {
          console.warn('[平台账号] 播放上报拒绝｜source=-｜reason=unauthorized｜401 未认证')
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const parsed = body ? JSON.parse(body) : {}
            const result = await musicAccount.reportPlayback({ ...parsed, username })
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            res.end(JSON.stringify({
              success: true,
              data: {
                accepted: result.accepted,
                reported: result.reported,
                seconds: result.seconds,
                deduped: result.deduped,
                reason: result.reason,
              },
            }))
          } catch (err: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }))
          }
        })
        return
      }

      // [新增] 排行榜 - 获取榜单列表 API
      if (pathname === '/api/music/leaderboard/boards' && req.method === 'GET') {
        const source = urlObj.searchParams.get('source') || 'kg'
        try {
          if (!musicSdk[source] || !musicSdk[source].leaderboard) {
            throw new Error(`Source ${source} does not support leaderboard`)
          }
          const result = await musicSdk[source].leaderboard.getBoards()
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=600'
          })
          res.end(JSON.stringify(result))
        } catch (err: any) {
          console.error(`[排行榜] 获取排行榜列表失败:`, err)
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err.message || '获取排行榜列表失败' }))
        }
        return
      }

      // [新增] 排行榜 - 获取榜单内歌曲 API
      if (pathname === '/api/music/leaderboard/list' && req.method === 'GET') {
        const source = urlObj.searchParams.get('source') || 'kg'
        const bangid = urlObj.searchParams.get('bangid')
        const page = parseInt(urlObj.searchParams.get('page') || '1')
        if (!bangid) {
          res.writeHead(400); res.end('Missing bangid'); return
        }
        try {
          if (!musicSdk[source] || !musicSdk[source].leaderboard) {
            throw new Error(`Source ${source} does not support leaderboard`)
          }
          const result = await withRouteTimeout(
            Promise.resolve(musicSdk[source].leaderboard.getList(bangid, page)),
            SONG_LIST_ROUTE_TIMEOUT_MS,
            `排行榜歌曲 ${source}`,
          )
          if (result && result.list) {
            result.list = result.list.map(normalizeSongInfo)
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        } catch (err: any) {
          const message = err?.message || '获取排行榜歌曲失败'
          if (isRouteTimeout(err)) {
            console.warn(`[排行榜] 获取榜单歌曲超时，降级返回空列表: source=${source} bangid=${bangid}（${message}）`)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              source,
              list: [],
              total: 0,
              degraded: true,
              message: `排行榜歌曲接口超时（${SONG_LIST_ROUTE_TIMEOUT_MS}ms），已降级返回空列表`,
            }))
            return
          }
          // 上游 SDK 拿到不认识的 bangid 时会直接读 undefined.total，抛 TypeError。
          // 这是**调用参数**问题（例如把榜单的 id 当成 bangid 传，kg 的 id 是 `kg__8888`
          // 而 bangid 是 `8888`），不是服务故障，没必要报 500 并打整段堆栈。
          const badParams = err instanceof TypeError || /undefined \(reading '[^']+'\)/.test(message)
          if (badParams) {
            console.warn(`[排行榜] 榜单参数无效: source=${source} bangid=${bangid}（${message}）`)
          } else {
            console.error(`[排行榜] 获取排行榜歌曲失败:`, message)
          }
          res.writeHead(badParams ? 400 : 500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            error: badParams ? '榜单参数无效，请用 /api/music/leaderboard/boards 返回的 bangid' : message,
            paramInvalid: badParams,
            list: [],
            total: 0,
          }))
        }
        return
      }

      // [新增] 评论 API
      if (pathname === '/api/music/comment' && req.method === 'POST') {
        void readBody(req).then(async body => {
          try {
            let { songInfo, type, page, limit } = JSON.parse(body)
            songInfo = normalizeSongInfo(songInfo)
            if (!songInfo || !songInfo.source) {
              console.warn('[评论服务] 无效的请求参数:', body)
              throw new Error('Invalid songInfo')
            }
            const source = songInfo.source
            console.log(`[评论服务] 请求评论: ${source} - ${songInfo.name} - ${type} - 第 ${page} 页`)

            // B站/汽水这类「额外音源」不在 musicSdk 里，先由 extraSources 分发。
            // 之前 B站评论弹窗报 500 就是卡在这句「Source bili not supported」。
            const extraComments = await extraSources.getComments(
              source,
              songInfo,
              Number(page) || 1,
              Number(limit) || 20,
              type === 'hot',
            )
            if (extraComments) {
              console.log(`[评论服务] 获取成功(额外音源): ${source} - 共找到 ${extraComments.comments?.length} 条评论`)
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify(extraComments))
              return
            }

            if (!musicSdk[source] || !musicSdk[source].comment) {
              console.warn(`[评论服务] 音源 ${source} 不支持评论功能`)
              throw new Error(`Source ${source} not supported for comments`)
            }

            const method = type === 'hot' ? 'getHotComment' : 'getComment'
            console.log(`[评论服务] 歌曲: ${songInfo.name}, ID: ${songInfo.songmid}, 音源: ${source}`)

            if (!musicSdk[source].comment[method]) {
              console.warn(`[评论服务] 方法 ${method} 不被音源 ${source} 支持`)
              throw new Error(`Method ${method} not supported for source ${source}`)
            }

            const result = await musicSdk[source].comment[method](songInfo, page, limit)
            console.log(`[评论服务] 获取成功: ${source} - 共找到 ${result.comments?.length} 条评论`)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
          } catch (err: any) {
            console.error('[评论服务] 获取评论发生异常:', err.message)
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: err.message, code: 500 }))
          }
        })
        return
      }

      // [新增] dislike 规则 API
      // 与 Subsonic 评分联动共用同一份 lx-music 原生规则，保证各端一致：
      //   GET  /api/music/dislike        返回已解析的规则集（歌曲 / 歌手 / 专辑）
      //   POST /api/music/dislike/add     body: { type, name?, singer?, source?, albumId? }
      //   POST /api/music/dislike/remove  body: 同上
      if (pathname === '/api/music/dislike' && req.method === 'GET') {
        const verified = verifyUserAuth(req)
        if (!verified) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void getUserSpace(verified).dislikeManage.getDislikeRules().then(rules => {
          const dm = getUserSpace(verified).dislikeManage
          const rulesString = dm.dislikeDataManage.getDislikeRulesString()
          const data: any = serializeDislikeRules(rulesString, verified)
          data.dislikeList = dm.dislikeDataManage.dislikeRules.dislikeList || []
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: true, data, options: dislikeMatchOptions() }))
        }).catch((err: any) => {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: err.message }))
        })
        return
      }

      if ((pathname === '/api/music/dislike/add' || pathname === '/api/music/dislike/remove') && req.method === 'POST') {
        void readBody(req).then(async body => {
          const verified = verifyUserAuth(req)
          if (!verified) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
            return
          }
          try {
            const isAdd = pathname === '/api/music/dislike/add'
            const payload = JSON.parse(body || '{}')
            const type = String(payload.type || 'song')
            const name = String(payload.name || '')
            const singer = String(payload.singer || '')
            const source = String(payload.source || '')
            const id = String(payload.id || '')
            const albumId = String(payload.albumId || '')
            const pic = String(payload.pic || '')
            const interval = String(payload.interval || '')
            const meta = payload.meta || {}

            const dm = getUserSpace(verified).dislikeManage

            let removeKeys: Set<string> = new Set()
            if (type === 'album') {
              const albumName = String(payload.albumName || '')
              if (!albumName) {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: 'Missing albumName' }))
                return
              }
              const singers = splitSingers(singer)
              if (isAdd) await dm.dislikeDataManage.addDislikeAlbums(singers.map(s => ({ albumName, singer: s })))
              else for (const s of singers) {
                removeKeys.add(encodeAlbumRule(normalizeText(albumName), s))
                removeKeys.add(normalizeText(encodeAlbumRule(albumName, s)))
              }
            } else if (type === 'singer') {
              if (!singer) {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: 'Missing singer' }))
                return
              }
              if (isAdd) await dm.dislikeDataManage.addDislikeInfo([{ name: '', singer, dislikeRule: '' }])
              else removeKeys.add(`@${normalizeText(singer)}`)
            } else {
              if (!name) {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: 'Missing name' }))
                return
              }
              if (isAdd) {
                const { type, ...songData } = payload
                songData.dislikeRule = ''
                await dm.dislikeDataManage.addDislikeInfo([songData])
              } else {
                if (singer) {
                  removeKeys.add(`${name}@${singer}`.toLowerCase())
                  removeKeys.add(`${normalizeText(name)}@${normalizeText(singer)}`.toLowerCase())
                }
                removeKeys.add(name.toLowerCase())
                removeKeys.add(normalizeText(name).toLowerCase())
              }
            }

            const dislikeRatingThreshold = global.lx.config['subsonic.dislikeRating'] ?? 1
            if (global.lx.config['subsonic.linkDislikeToRating'] && dislikeRatingThreshold > 0 && id && source) {
              const subId = id.startsWith(`${source}_`) ? id : `${source}_${id}`
              try {
                const { syncDislikeToRating } = require('./subsonic')
                await syncDislikeToRating(verified, subId, isAdd ? 1 : 0)
              } catch (e) {
                console.error('[黑名单 API] 评分回写失败:', e)
              }
            }

            if (!isAdd && removeKeys.size > 0) {
              const rulesString = dm.dislikeDataManage.getDislikeRulesString()
              const lines = rulesString.split('\n').filter((l: string) => l.trim())
              const remain = lines.filter((l: string) => {
                const trimmed = l.trim().toLowerCase()
                if (removeKeys.has(trimmed)) return false
                // Also check without spaces or with alias
                return true
              })
              if (remain.length !== lines.length) {
                await dm.dislikeDataManage.overwirteDislikeInfo(remain.join('\n'))
              }
            }

            await dm.createSnapshot()
            invalidateDislikeCache(verified)
            const rules = await dm.getDislikeRules()
            const finalRulesString = dm.dislikeDataManage.getDislikeRulesString()
            const data: any = serializeDislikeRules(finalRulesString, verified)
            data.dislikeList = dm.dislikeDataManage.dislikeRules.dislikeList || []
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            res.end(JSON.stringify({ success: true, data, options: dislikeMatchOptions() }))
          } catch (err: any) {
            console.error('[黑名单 API] 处理异常:', err?.message)
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: err.message }))
          }
        })
        return
      }

      // [新增] 封面 API (备用)

      // [新增] 自定义源管理 API
      // 注：此处不再进行全局强制鉴权，鉴权逻辑已下放到 customSourceHandlers 中，
      // 以便根据请求体中的 username 字段判断是否需要校验管理员密码。

      // [新增] 管理员身份验证接口
      if (pathname === '/api/admin/verify' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth === global.lx.config['admin.password']) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true }))
        } else {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: '管理员密码验证失败' }))
        }
        return
      }

      if (pathname === '/api/custom-source/validate' && req.method === 'POST') {
        return customSourceHandlers.handleValidate(req, res)
      }

      // 所有自定义源修改接口通用鉴权 (如果是公开访问限制模式，则必须登录)
      if (pathname.startsWith('/api/custom-source/') && req.method === 'POST' && pathname !== '/api/custom-source/validate') {
        if (global.lx.config['user.enablePublicRestriction']) {
          const auth = req.headers['x-frontend-auth']
          const isAdmin = auth === global.lx.config['admin.password']
          const user = verifyUserAuth(req)
          if (!isAdmin && !user) {
            res.writeHead(403, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: '当前系统已开启访问限制，管理操作请登录后重试。' }))
            return
          }
        }
      }

      if (pathname === '/api/custom-source/import' && req.method === 'POST') {
        return customSourceHandlers.handleImport(req, res)
      }
      if (pathname === '/api/custom-source/upload' && req.method === 'POST') {
        return customSourceHandlers.handleUpload(req, res)
      }
      if (pathname === '/api/custom-source/list' && req.method === 'GET') {
        const username = urlObj.searchParams.get('username') || 'default'

        // 鉴权逻辑：如果开启了页面公开访问限制
        if (global.lx.config['user.enablePublicRestriction']) {
          const auth = req.headers['x-frontend-auth']
          const isAdmin = auth === global.lx.config['admin.password']
          const user = verifyUserAuth(req)
          if (!isAdmin && !user) {
            res.writeHead(403, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: '当前系统已开启公开访问限制，请登录后重试。' }))
            return
          }
        }

        return customSourceHandlers.handleList(req, res, username)
      }
      if (pathname === '/api/custom-source/toggle' && req.method === 'POST') {
        return customSourceHandlers.handleToggle(req, res)
      }
      if (pathname === '/api/custom-source/delete' && req.method === 'POST') {
        return customSourceHandlers.handleDelete(req, res)
      }

      if (pathname === '/api/custom-source/reorder' && req.method === 'POST') {
        return customSourceHandlers.handleReorder(req, res)
      }
      if (pathname === '/api/custom-source/update-platforms' && req.method === 'POST') {
        return customSourceHandlers.handleUpdatePlatforms(req, res)
      }

      // ===== 音源回收站 =====
      // 删除/巡检移除都只是把脚本挪进 .trash/，没有这三个接口用户就永远看不到也恢复不了。
      if (pathname === '/api/custom-source/trash' && req.method === 'GET') {
        const username = urlObj.searchParams.get('username') || 'default'
        return customSourceHandlers.handleTrashList(req, res, username)
      }
      if (pathname === '/api/custom-source/trash/restore' && req.method === 'POST') {
        return customSourceHandlers.handleTrashRestore(req, res)
      }
      if (pathname === '/api/custom-source/trash/purge' && req.method === 'POST') {
        return customSourceHandlers.handleTrashPurge(req, res)
      }

      // ===== 手动触发一轮音源巡检 =====
      // 巡检默认 6 小时一轮，改完音源想立刻确认平台的真实可用性时没法等。
      // 这个入口只「触发一次已有巡检」，不增加任何处置能力（关闭/移除仍由巡检自身判据决定），
      // 因此只要管理员权限；同步等待会挂几分钟（实测 90~225 秒）把 HTTP 拖超时，
      // 所以后台起轮次、立刻返回 202，由前端轮询 /health 的 sourceProbe.running 收尾。
      if (pathname === '/api/custom-source/probe-now' && req.method === 'POST') {
        void (async () => {
          try {
            if (req.headers['x-frontend-auth'] !== global.lx.config['admin.password']) {
              res.writeHead(403, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: '权限不足：手动巡检需要管理员身份。' }))
              return
            }
            const status = getSourceProbeStatus()
            if (!status.enabled) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: '音源巡检当前是关闭状态，请先开启 customSource.probe.enabled。' }))
              return
            }
            if (status.running) {
              res.writeHead(409, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: '上一轮巡检仍在进行，请等它结束后再触发。' }))
              return
            }
            const raw = await readBody(req)
            const body = raw ? JSON.parse(raw) : {}
            const owner = body && body.owner && body.owner !== 'default' ? String(body.owner) : undefined
            void runSourceProbe(owner ? { owner } : {}).catch((e: any) => {
              console.error(`[音源巡检] 手动触发失败: ${(e && e.message) || e}`)
            })
            res.writeHead(202, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              success: true,
              started: true,
              message: owner ? `已开始巡检 ${owner} 空间的音源，约需 1~4 分钟` : '已开始巡检全部音源，约需 1~4 分钟',
            }))
          } catch (e: any) {
            if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: (e && e.message) || '手动巡检失败' }))
          }
        })()
        return
      }

      // ===== 自检护栏：隔离记录总览（只读）=====
      // 之前只能逐个在卡片上点开，隔离多了不知道一共关了几个、还剩几次复核机会。
      if (pathname === '/api/source-guard/isolations' && req.method === 'GET') {
        if (req.headers['x-frontend-auth'] !== global.lx.config['admin.password']) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: '权限不足：查看隔离记录需要管理员身份。' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          success: true,
          maxAutoRelease: ISOLATION_MAX_AUTO_RELEASE,
          list: listIsolations(),
        }))
        return
      }

      // ===== 自检护栏：可疑音源的手动处置 =====
      // 静态特征只是「可疑」不是「恶意」，自动禁用会误杀混淆过的正常音源，
      // 所以这里只提供处置接口，由用户在面板上决定信任还是隔离。
      if (pathname.startsWith('/api/source-guard/') && req.method === 'POST') {
        const action = pathname.slice('/api/source-guard/'.length).split('?')[0]
        void (async () => {
          try {
            if (req.headers['x-frontend-auth'] !== global.lx.config['admin.password']) {
              res.writeHead(403, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: '权限不足：处置自定义源需要管理员身份。' }))
              return
            }
            const { owner, id, name } = JSON.parse(await readBody(req))
            if (!id) throw new Error('缺少音源ID')
            const targetOwner = (owner && owner !== 'default' && owner !== 'open') ? owner : 'open'

            let payload: Record<string, unknown> = { success: true }
            if (action === 'trust') {
              trustSource(targetOwner, id)
            } else if (action === 'untrust') {
              payload = { success: untrustSource(targetOwner, id) }
            } else if (action === 'isolate') {
              payload = { success: isolateManually(targetOwner, id, name || id) }
            } else if (action === 'release') {
              payload = { success: clearIsolation(targetOwner, id) }
            } else {
              res.writeHead(404, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: `未知操作: ${action}` }))
              return
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ...payload, id, owner: targetOwner }))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })()
        return
      }

      // elFinder 文件管理器连接器
      if (pathname === '/api/elfinder/connector') {
        // [修改] 优先从 Header 获取，如果没有则尝试从 URL 参数获取 (用于支持下载和预览)
        const auth = req.headers['x-frontend-auth'] || urlObj.searchParams.get('auth')

        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        // 处理GET请求
        if (req.method === 'GET') {
          void (async () => {
            try {
              const params: any = {}
              const url = new URL(req.url || '', `http://${req.headers.host}`)
              url.searchParams.forEach((value, key) => {
                params[key] = value
              })

              const connector = new ElFinderConnector(getSystemRoot())
              const cmd = params.cmd || 'open'
              const result = await connector.handle(cmd, params)

              // [新增] 处理文件下载 (file) 和 打包下载 (zipdl)
              if ((cmd === 'file' || cmd === 'zipdl') && result.path && !result.error) {
                if (fs.existsSync(result.path)) {
                  const mime = getMime(result.path)
                  const headers: any = { 'Content-Type': mime }

                  // 如果是下载请求，或者是打包下载，强制添加附件头
                  if (params.download === '1' || cmd === 'zipdl') {
                    headers['Content-Disposition'] = `attachment; filename="${encodeURIComponent(path.basename(result.path))}"`
                  }

                  res.writeHead(200, headers)
                  fs.createReadStream(result.path).pipe(res)
                  return
                } else {
                  res.writeHead(404)
                  res.end('Not Found')
                  return
                }
              }

              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify(result))
            } catch (err: any) {
              res.writeHead(500)
              res.end(JSON.stringify({ error: [err.message] }))
            }
          })()
          return
        }

        // 处理POST请求
        if (req.method === 'POST') {
          const contentType = req.headers['content-type'] || ''

          // 处理文件上传
          if (contentType.includes('multipart/form-data')) {
            const form = formidable({ multiples: true, uploadDir: require('os').tmpdir() })

            form.parse(req, async (err: any, fields: any, files: any) => {
              if (err) {
                res.writeHead(500)
                res.end(JSON.stringify({ error: ['Upload error'] }))
                return
              }

              const params = { ...fields }
              // formidable v3 返回的值可能是数组，需要转换
              for (const key in params) {
                if (Array.isArray(params[key]) && params[key].length === 1) {
                  params[key] = params[key][0]
                }
              }
              console.log('[文件管理] 接收到上传文件列表:', Object.keys(files))
              console.log('[文件管理] 接收到文件详情:', files)
              try {
                // 获取上传的文件（字段名可能是 upload, upload[] 等）
                const uploadedFiles = files.upload || files['upload[]'] || Object.values(files)[0]

                if (params.cmd === 'upload' && uploadedFiles) {
                  const connector = new ElFinderConnector(getSystemRoot())
                  const uploadFiles = Array.isArray(uploadedFiles) ? uploadedFiles : [uploadedFiles]
                  const added: any[] = []

                  for (const file of uploadFiles) {
                    const target = (connector as any).decode(params.target)
                    const destPath = require('path').join(target, file.originalFilename || file.newFilename)
                    await require('fs').promises.copyFile(file.filepath, destPath)
                    await require('fs').promises.unlink(file.filepath)

                    const fileInfo = await (connector as any).getFileInfo(destPath)
                    if (fileInfo) added.push(fileInfo)
                  }

                  res.writeHead(200, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify({ added }))
                } else {
                  const connector = new ElFinderConnector(getSystemRoot())
                  const cmd = params.cmd || 'open'
                  const result = await connector.handle(cmd, params)

                  res.writeHead(200, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify(result))
                }
              } catch (err: any) {
                res.writeHead(500)
                res.end(JSON.stringify({ error: [err.message] }))
              }
            })
            return
          } else {
            // 普通POST数据
            void readBody(req).then(async body => {
              try {
                // 修改开始：兼容 JSON 和 x-www-form-urlencoded
                let params: any = {}
                try {
                  params = JSON.parse(body || '{}')
                } catch (e) {
                  // 如果 JSON 解析失败，尝试解析为 URL 查询参数格式
                  const urlParams = new URLSearchParams(body)
                  urlParams.forEach((value, key) => {
                    // 处理数组情况 (例如 targets[])
                    if (params[key]) {
                      if (Array.isArray(params[key])) {
                        params[key].push(value)
                      } else {
                        params[key] = [params[key], value]
                      }
                    } else {
                      params[key] = value
                    }
                  })
                }
                // 修改结束

                const connector = new ElFinderConnector(getSystemRoot())
                const cmd = params.cmd || 'open'
                const result = await connector.handle(cmd, params)

                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify(result))
              } catch (err: any) {
                res.writeHead(500)
                res.end(JSON.stringify({ error: [err.message] }))
              }
            })
            return
          }
        }

        return
      }


      // Configuration API
      if (pathname === '/api/config') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        if (req.method === 'GET') {
          const config = {
            serverName: global.lx.config.serverName,
            'debug.enabled': global.lx.config['debug.enabled'] || false,
            // 日志级别：把「debug.enabled（音源详细日志）」与「subsonic.enableDebug（Subsonic 请求日志）」
            // 两个重叠开关合成一个视图；底层仍写回原来的两个 key，兼容旧 config.js
            'log.level': (() => {
              const audioDebug = !!global.lx.config['debug.enabled']
              const subsonicDebug = !!global.lx.config['subsonic.enableDebug']
              if (audioDebug && subsonicDebug) return 'verbose'
              if (audioDebug) return 'debug'
              if (subsonicDebug) return 'subsonic'
              return 'off'
            })(),
            maxSnapshotNum: global.lx.config.maxSnapshotNum,
            'list.addMusicLocationType': global.lx.config['list.addMusicLocationType'],
            'proxy.enabled': global.lx.config['proxy.enabled'],
            'proxy.header': global.lx.config['proxy.header'],
            'user.enablePath': global.lx.config['user.enablePath'],
            'user.enableRoot': global.lx.config['user.enableRoot'],
            'user.enablePublicRestriction': global.lx.config['user.enablePublicRestriction'],
            'user.enablePublicNonAdminLocalMusic': global.lx.config['user.enablePublicNonAdminLocalMusic'],
            'user.enablePublicNonAdminBrowserDownload': global.lx.config['user.enablePublicNonAdminBrowserDownload'] ?? true,
            'user.enablePublicNonAdminServerCache': global.lx.config['user.enablePublicNonAdminServerCache'] ?? false,
            'user.enablePublicFavorites': global.lx.config['user.enablePublicFavorites'],
            'user.enablePublicNonAdminAccess': global.lx.config['user.enablePublicNonAdminAccess'],
            'user.enableCustomMusicDir': global.lx.config['user.enableCustomMusicDir'] ?? false,
            'user.enableLoginCacheRestriction': global.lx.config['user.enableLoginCacheRestriction'],
            'user.enableCacheSizeLimit': global.lx.config['user.enableCacheSizeLimit'],
            'user.cacheSizeLimit': global.lx.config['user.cacheSizeLimit'],
            'cache.maxAgeDays': typeof global.lx.config['cache.maxAgeDays'] !== 'undefined' ? global.lx.config['cache.maxAgeDays'] : 14,
            // 密码类字段一律不回传明文：只告诉前端「是否已设置」，留空即不修改
            'admin.password': '',
            adminPasswordSet: !!global.lx.config['admin.password'],
            'player.name': global.lx.config['player.name'] || 'LX Music Web',
            'player.enableAuth': global.lx.config['player.enableAuth'] || false,
            'player.password': '',
            playerPasswordSet: !!global.lx.config['player.password'],
            'webdav.enable': global.lx.config['webdav.enable'] ?? false,
            'webdav.url': global.lx.config['webdav.url'] || '',
            'webdav.username': global.lx.config['webdav.username'] || '',
            'webdav.password': '',
            webdavPasswordSet: !!global.lx.config['webdav.password'],
            'webdav.syncPath': global.lx.config['webdav.syncPath'] || '/lx-sync',
            'webdav.backupPath': global.lx.config['webdav.backupPath'] || '/lx-sync-backups',
            'sync.interval': global.lx.config['sync.interval'] || 60,
            'sync.backupInterval': global.lx.config['sync.backupInterval'] || 24,
            'webdav.excludeCache': global.lx.config['webdav.excludeCache'] ?? false,
            'webdav.excludeMusic': global.lx.config['webdav.excludeMusic'] ?? false,
            'proxy.all.enabled': global.lx.config['proxy.all.enabled'] || false,
            'proxy.all.address': global.lx.config['proxy.all.address'] || '',
            // 三类细分代理：enabled 为 undefined 表示「沿用上面的统一开关」
            'proxy.music.enabled': global.lx.config['proxy.music.enabled'],
            'proxy.music.address': global.lx.config['proxy.music.address'] || '',
            'proxy.customSource.enabled': global.lx.config['proxy.customSource.enabled'],
            'proxy.customSource.address': global.lx.config['proxy.customSource.address'] || '',
            'proxy.app.enabled': global.lx.config['proxy.app.enabled'],
            'proxy.app.address': global.lx.config['proxy.app.address'] || '',
            'admin.path': global.lx.config['admin.path'] ?? '/music',
            'player.path': global.lx.config['player.path'] ?? '/',
            'subsonic.enable': global.lx.config['subsonic.enable'] ?? true,
            'subsonic.path': global.lx.config['subsonic.path'] ?? '/rest',
            'subsonic.port': global.lx.config['subsonic.port'] ?? 0,
            'subsonic.enableDebug': global.lx.config['subsonic.enableDebug'] ?? false,
            'subsonic.onlineSearch': global.lx.config['subsonic.onlineSearch'] ?? true,
            'subsonic.onlineSearchMode': global.lx.config['subsonic.onlineSearchMode'] ?? 'fallback',
            'subsonic.onlineSearchSources': global.lx.config['subsonic.onlineSearchSources'] ?? 'wy,tx,kw,kg,mg',
            'subsonic.publicLeaderboards': global.lx.config['subsonic.publicLeaderboards'] ?? false,
            'subsonic.leaderboardSource': global.lx.config['subsonic.leaderboardSource'] ?? 'tx',
            'subsonic.sharedListMode': global.lx.config['subsonic.sharedListMode'] ?? 'leaderboard',
            'subsonic.sharedListSort': global.lx.config['subsonic.sharedListSort'] ?? 'hot',
            'subsonic.dislikeRating': global.lx.config['subsonic.dislikeRating'] ?? 1,
            'subsonic.linkRatingToDislike': global.lx.config['subsonic.linkRatingToDislike'] ?? false,
            'subsonic.linkDislikeToRating': global.lx.config['subsonic.linkDislikeToRating'] ?? false,
            'subsonic.hideDisliked': global.lx.config['subsonic.hideDisliked'] ?? true,
            'subsonic.dislikeCrossSource': global.lx.config['subsonic.dislikeCrossSource'] ?? false,
            'subsonic.dislikeNoRecommend': global.lx.config['subsonic.dislikeNoRecommend'] ?? true,
            'subsonic.dislikeDuetMode': global.lx.config['subsonic.dislikeDuetMode'] ?? 'any',
            'subsonic.dislikeNormalizeName': global.lx.config['subsonic.dislikeNormalizeName'] ?? true,
            'subsonic.dislikeRequireSinger': global.lx.config['subsonic.dislikeRequireSinger'] ?? true,
            'subsonic.lyricTranslation': global.lx.config['subsonic.lyricTranslation'] ?? true,
            'subsonic.cacheOnPlay': global.lx.config['subsonic.cacheOnPlay'] ?? false,
            'subsonic.playCacheFirst': global.lx.config['subsonic.playCacheFirst'] ?? true,
            'subsonic.playCacheAnyQuality': global.lx.config['subsonic.playCacheAnyQuality'] ?? true,
            'subsonic.quality.enabled': global.lx.config['subsonic.quality.enabled'] ?? true,
            'subsonic.quality.priority': global.lx.config['subsonic.quality.priority'] ?? 'flac,320k,128k',
            'subsonic.quality.clientCapMode': global.lx.config['subsonic.quality.clientCapMode'] ?? 'soft',
            'subsonic.source.priority': global.lx.config['subsonic.source.priority'] ?? 'kw,tx,wy,mg,kg',
            'subsonic.source.crossPlatform': global.lx.config['subsonic.source.crossPlatform'] ?? true,
            'subsonic.source.autoSwitchCustom': global.lx.config['subsonic.source.autoSwitchCustom'] ?? true,
            'singer.sourcePriority': (global.lx.config['singer.sourcePriority'] || ['tx', 'wy']).join(','),
            'artist.maxFetchPages': global.lx.config['artist.maxFetchPages'] ?? 20,
            'system.allowUnsafeVM': global.lx.config['system.allowUnsafeVM'] || false,
            // 音源平台可用性巡检：此前只能手改 config.js，改完还要重启才生效
            'customSource.probe.enabled': global.lx.config['customSource.probe.enabled'] !== false,
            'customSource.probe.intervalMinutes': Number(global.lx.config['customSource.probe.intervalMinutes']) || 360,
            'customSource.probe.failThreshold': Number(global.lx.config['customSource.probe.failThreshold']) || 2,
            // 0 是合法值（判定当轮即移除），不能用 || 兜底
            'customSource.probe.allDownDays': Number.isFinite(Number(global.lx.config['customSource.probe.allDownDays']))
              ? Number(global.lx.config['customSource.probe.allDownDays']) : 3,
            // 0 是合法值（关闭降权档），不能用 || 兜底
            'customSource.probe.demoteThreshold': (() => {
              const v = Number(global.lx.config['customSource.probe.demoteThreshold'])
              return Number.isFinite(v) && v >= 0 ? v : 1
            })(),
            'customSource.probe.concurrency': Math.min(8, Math.max(1, Number(global.lx.config['customSource.probe.concurrency']) || 6)),
            'customSource.probe.autoDisablePlatform': global.lx.config['customSource.probe.autoDisablePlatform'] !== false,
            'customSource.probe.autoRemoveSource': global.lx.config['customSource.probe.autoRemoveSource'] !== false,
            'customSource.probe.removeMode': global.lx.config['customSource.probe.removeMode'] === 'delete' ? 'delete' : 'trash',
            // 回收站保留天数：0 是合法值（永不清理），不能用 || 兜底
            'customSource.trash.retentionDays': Number.isFinite(Number(global.lx.config['customSource.trash.retentionDays']))
              ? Number(global.lx.config['customSource.trash.retentionDays']) : 3,
            // 快速复检 / 节流 / 单轮预算：0 是合法值（关闭），不能用 || 兜底
            'customSource.probe.restoreIntervalMinutes': Number.isFinite(Number(global.lx.config['customSource.probe.restoreIntervalMinutes']))
              ? Number(global.lx.config['customSource.probe.restoreIntervalMinutes']) : 180,
            'customSource.probe.restoreBatch': Number(global.lx.config['customSource.probe.restoreBatch']) || 32,
            'customSource.probe.throttleMs': Number.isFinite(Number(global.lx.config['customSource.probe.throttleMs']))
              ? Number(global.lx.config['customSource.probe.throttleMs']) : 250,
            'customSource.probe.maxDurationMs': Number(global.lx.config['customSource.probe.maxDurationMs']) || 480000,
            // 取链期的三个运行期账本开关。以前只写在 defaultConfig 里，接口既不回也不收，
            // 等于「代码里有开关、面板和 API 都够不着」，只能改 config.js 再重启。
            // 三个都是「只改尝试顺序、不动启停」的软策略，给出口才能让用户按体感自己关。
            'customSource.playRank.enabled': global.lx.config['customSource.playRank.enabled'] !== false,
            'customSource.playSink.enabled': global.lx.config['customSource.playSink.enabled'] !== false,
            'customSource.qualityLedger.enabled': global.lx.config['customSource.qualityLedger.enabled'] !== false,
            'configBackup.enable': global.lx.config['configBackup.enable'] ?? true,
            'configBackup.retentionDays': global.lx.config['configBackup.retentionDays'] ?? 7,
            'configBackup.dir': global.lx.config['configBackup.dir'] ?? '',
            'snapshot.backupPath': global.lx.config['snapshot.backupPath'] ?? '',
            'musicAccount.enabled': global.lx.config['musicAccount.enabled'] ?? false,
            'musicAccount.priority': global.lx.config['musicAccount.priority'] !== false,
            'musicAccount.timeoutMs': global.lx.config['musicAccount.timeoutMs'] ?? 15000,
            // 统一告警（pushplus）：token 不回传明文，回「是否已设置」哨兵
            'notify.enabled': global.lx.config['notify.enabled'] !== false,
            'notify.pushplus.tokenSet': !!global.lx.config['notify.pushplus.token'],
            'notify.categories': Array.isArray(global.lx.config['notify.categories'])
              ? global.lx.config['notify.categories'].join(',')
              : '',
            'musicAccount.kglite.autoClaim': global.lx.config['musicAccount.kglite.autoClaim'] !== false,
            'musicAccount.kglite.startHour': global.lx.config['musicAccount.kglite.startHour'] ?? 6,
            'musicAccount.kglite.gapMinSeconds': musicAccount.getKugouLiteAutoClaimConfig().gapMinSeconds,
            'musicAccount.kglite.gapMaxSeconds': musicAccount.getKugouLiteAutoClaimConfig().gapMaxSeconds,
            'musicAccount.kglite.minRemainHours': global.lx.config['musicAccount.kglite.minRemainHours'] ?? 0,
            'musicAccount.kglite.rounds': global.lx.config['musicAccount.kglite.rounds'] ?? 3,
            // 播放层听歌时长上报（一期 wy）
            'musicAccount.playbackReport.enabled': global.lx.config['musicAccount.playbackReport.enabled'] !== false,
            'musicAccount.playbackReport.minSeconds': musicAccount.getPlaybackReportConfig().minSeconds,
            'musicAccount.playbackReport.minIntervalSeconds': musicAccount.getPlaybackReportConfig().minIntervalSeconds,
            'musicAccount.playbackReport.sameSongCooldownMinutes': musicAccount.getPlaybackReportConfig().sameSongCooldownMinutes,
            'musicAccount.playbackReport.dailyLimit': musicAccount.getPlaybackReportConfig().dailyLimit,
            // 分平台开关（只含已接通上报的平台）：面板/接口都能看见「哪个平台在报」
            'musicAccount.playbackReport.sources': musicAccount.getPlaybackReportConfig().sources,
            // 登录态续期：每账号 6~8 天随机一次，账号之间自动错开
            'musicAccount.kglite.tokenRefresh': musicAccount.getKugouLiteTokenRefreshConfig().enabled,
            'musicAccount.kglite.tokenRefreshMinDays': musicAccount.getKugouLiteTokenRefreshConfig().minDays,
            'musicAccount.kglite.tokenRefreshMaxDays': musicAccount.getKugouLiteTokenRefreshConfig().maxDays,
            // 酷我免费畅听：三本账 + 唯一闸门（有免费时长就停）
            'musicAccount.kw.freeMode.enabled': global.lx.config['musicAccount.kw.freeMode.enabled'] === true,
            'musicAccount.kw.freeMode.lane': musicAccount.getKuwoFreeModeConfig().lane,
            'musicAccount.kw.freeMode.lanes': musicAccount.getKuwoFreeModeConfig().lanes,
            'musicAccount.kw.freeMode.mode': musicAccount.getKuwoFreeModeConfig().mode,
            'musicAccount.kw.freeMode.dailyMax': musicAccount.getKuwoFreeModeConfig().dailyMax,
            'musicAccount.kw.freeMode.minGapSeconds': musicAccount.getKuwoFreeModeConfig().minGapSeconds,
            'musicAccount.kw.freeMode.targetHours': musicAccount.getKuwoFreeModeConfig().targetHours,
            'musicAccount.kw.freeMode.startHour': musicAccount.getKuwoFreeModeConfig().startHour,
            // 酷狗标准版签到 / 咪咕 AI豆自动兑换
            'musicAccount.kg.checkIn.enabled': musicAccount.getKugouStdCheckInConfig().enabled,
            'musicAccount.kg.checkIn.minRemainHours': musicAccount.getKugouStdCheckInConfig().minRemainHours,
            'musicAccount.mg.aiBean.enabled': musicAccount.getMiguAiBeanConfig().enabled,
            'musicAccount.mg.aiBean.minBeans': musicAccount.getMiguAiBeanConfig().minBeans,
            'musicAccount.mg.aiBean.aheadHours': musicAccount.getMiguAiBeanConfig().aheadHours,
            'musicAccount.kg.h5Claim.enabled': musicAccount.getKugouH5ClaimConfig().enabled,
            'musicAccount.kw.freeMode.minRemainHours': musicAccount.getKuwoFreeModeConfig().minRemainHours,
            subsonicPortConflict: global.lx.subsonicPortConflict || null,
            localMusicIdentifyThreads: global.lx.config['localMusicIdentifyThreads'] ?? 2,
            'customSource.viaPreviewGuard': global.lx.config['customSource.viaPreviewGuard'] === true,
            'soda.allowPreview': global.lx.config['soda.allowPreview'] === true,
            'soda.previewTtlHours': (() => {
              const raw = global.lx.config['soda.previewTtlHours']
              const h = parseInt(String(raw ?? ''))
              return Number.isFinite(h) && h >= 1 ? Math.min(8760, h) : 168
            })(),
            configFilePath: global.lx.configPath || process.env.CONFIG_PATH || path.join(global.lx.dataPath, 'config.js'),
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          })
          res.end(JSON.stringify(config))
          return
        }

        if (req.method === 'POST') {
          void readBody(req).then(async body => {
            let restoreConfigSnapshot: (() => void) | null = null
            try {
              const newConfig = JSON.parse(body)
              // 原子性守卫：路径合法性必须在写入任何内存配置之前校验，避免 422 返回失败却已污染内存。
              if (newConfig['admin.path'] !== undefined || newConfig['player.path'] !== undefined) {
                const adminPath = String(newConfig['admin.path'] !== undefined ? newConfig['admin.path'] : (global.lx.config['admin.path'] ?? '/admin'))
                const playerPath = String(newConfig['player.path'] !== undefined ? newConfig['player.path'] : (global.lx.config['player.path'] ?? '/'))
                const normalizedAdmin = adminPath.replace(/\/+$/, '')
                const normalizedPlayer = playerPath.replace(/\/+$/, '')
                const failPath = (error: string) => {
                  res.writeHead(422, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify({ success: false, error }))
                }
                if (normalizedPlayer !== '' && !normalizedPlayer.startsWith('/')) {
                  failPath('播放器路径必须以 / 开头或为空（代表根路径）')
                  return
                }
                if (normalizedAdmin !== '' && !normalizedAdmin.startsWith('/')) {
                  failPath('后台路径必须以 / 开头或为空')
                  return
                }
                if ((normalizedAdmin || '/') === (normalizedPlayer || '/')) {
                  failPath('后台管理路径与播放器路径不能相同')
                  return
                }
                if (normalizedAdmin.startsWith('/api') || normalizedPlayer.startsWith('/api')) {
                  failPath('路径不能以 /api 开头')
                  return
                }
              }
              // 兜底快照：后续备份目录校验失败（422）或异常（500）时恢复 global.lx.config，保证报错即未生效。
              const configBeforeUpdate: Record<string, any> = Object.assign(Object.create(Object.getPrototypeOf(global.lx.config)), global.lx.config)
              restoreConfigSnapshot = () => {
                for (const k of Object.keys(global.lx.config)) delete (global.lx.config as any)[k]
                Object.assign(global.lx.config, configBeforeUpdate)
              }
              // 「允许 VM 模式运行脚本」总闸由关转开时，需要重载「已加白但当前失败」的源。
              // 保存配置本身只改 global.lx.config，不会让已加载的源重新走一次原生VM/vm2 判定，
              // 否则「先加白（总闸没开 → 仍走 vm2 失败）→ 后开总闸」会一直卡在 failed。
              let vmGateTurnedOn = false
              if (newConfig.serverName !== undefined) global.lx.config.serverName = newConfig.serverName
              if (newConfig['debug.enabled'] !== undefined) global.lx.config['debug.enabled'] = newConfig['debug.enabled']
              if (newConfig.maxSnapshotNum !== undefined) global.lx.config.maxSnapshotNum = parseInt(newConfig.maxSnapshotNum)
              if (newConfig['list.addMusicLocationType'] !== undefined) global.lx.config['list.addMusicLocationType'] = newConfig['list.addMusicLocationType']
              if (newConfig['proxy.enabled'] !== undefined) global.lx.config['proxy.enabled'] = newConfig['proxy.enabled']
              if (newConfig['proxy.header'] !== undefined) global.lx.config['proxy.header'] = newConfig['proxy.header']
              if (newConfig['user.enablePath'] !== undefined) global.lx.config['user.enablePath'] = newConfig['user.enablePath']
              // 新增：处理 user.enableRoot
              if (newConfig['user.enableRoot'] !== undefined) global.lx.config['user.enableRoot'] = newConfig['user.enableRoot']
              if (newConfig['user.enablePublicRestriction'] !== undefined) global.lx.config['user.enablePublicRestriction'] = newConfig['user.enablePublicRestriction']
              if (newConfig['user.enablePublicNonAdminLocalMusic'] !== undefined) global.lx.config['user.enablePublicNonAdminLocalMusic'] = newConfig['user.enablePublicNonAdminLocalMusic']
              if (newConfig['user.enablePublicNonAdminBrowserDownload'] !== undefined) global.lx.config['user.enablePublicNonAdminBrowserDownload'] = newConfig['user.enablePublicNonAdminBrowserDownload']
              if (newConfig['user.enablePublicNonAdminServerCache'] !== undefined) global.lx.config['user.enablePublicNonAdminServerCache'] = newConfig['user.enablePublicNonAdminServerCache']
              if (newConfig['user.enablePublicFavorites'] !== undefined) global.lx.config['user.enablePublicFavorites'] = newConfig['user.enablePublicFavorites']
              if (newConfig['user.enablePublicNonAdminAccess'] !== undefined) global.lx.config['user.enablePublicNonAdminAccess'] = newConfig['user.enablePublicNonAdminAccess']
              if (newConfig['user.enableCustomMusicDir'] !== undefined) global.lx.config['user.enableCustomMusicDir'] = newConfig['user.enableCustomMusicDir']
              if (newConfig['user.enableLoginCacheRestriction'] !== undefined) global.lx.config['user.enableLoginCacheRestriction'] = newConfig['user.enableLoginCacheRestriction']
              if (newConfig['user.enableCacheSizeLimit'] !== undefined) global.lx.config['user.enableCacheSizeLimit'] = newConfig['user.enableCacheSizeLimit']
              if (newConfig['user.cacheSizeLimit'] !== undefined) global.lx.config['user.cacheSizeLimit'] = parseInt(newConfig['user.cacheSizeLimit']) || 2000
              if (newConfig['cache.maxAgeDays'] !== undefined) global.lx.config['cache.maxAgeDays'] = Math.max(0, parseInt(newConfig['cache.maxAgeDays']) || 0)
              if (newConfig['system.allowUnsafeVM'] !== undefined) {
                const vmWasEnabled = !!global.lx.config['system.allowUnsafeVM']
                global.lx.config['system.allowUnsafeVM'] = newConfig['system.allowUnsafeVM']
                vmGateTurnedOn = !vmWasEnabled && !!newConfig['system.allowUnsafeVM']
              }
              // 本地音乐识别并发线程数（1~4，默认 2），对应上游 #462
              if (newConfig['localMusicIdentifyThreads'] !== undefined) global.lx.config['localMusicIdentifyThreads'] = Math.min(4, Math.max(1, parseInt(newConfig['localMusicIdentifyThreads']) || 2))
              // [B 修正] via:preview 兜底门禁（默认 false=现状不变）
              if (newConfig['customSource.viaPreviewGuard'] !== undefined)
                global.lx.config['customSource.viaPreviewGuard'] = !!newConfig['customSource.viaPreviewGuard']
              // 汽水试听兜底：开关 + 试听缓存 TTL（小时）
              if (newConfig['soda.allowPreview'] !== undefined)
                global.lx.config['soda.allowPreview'] = !!newConfig['soda.allowPreview']
              // 统一告警（pushplus）：token 留空 = 不修改；哨兵值不落配置
              if (newConfig['notify.enabled'] !== undefined)
                global.lx.config['notify.enabled'] = !!newConfig['notify.enabled']
              if (newConfig['notify.pushplus.token'] !== undefined && String(newConfig['notify.pushplus.token']).trim() !== '')
                global.lx.config['notify.pushplus.token'] = String(newConfig['notify.pushplus.token']).trim()
              if (newConfig['notify.categories'] !== undefined) {
                const valid = ['risk', 'dailyFail', 'device', 'ticket', 'kgActivate', 'dailyReport']
                const cats = String(newConfig['notify.categories']).split(',').map((s: string) => s.trim()).filter(s => valid.includes(s))
                global.lx.config['notify.categories'] = cats.length ? cats : valid.slice(0, 4)
              }
              if (newConfig['soda.previewTtlHours'] !== undefined)
                global.lx.config['soda.previewTtlHours'] = Math.min(8760, Math.max(1, parseInt(newConfig['soda.previewTtlHours']) || 168))

              // 音源平台可用性巡检
              if (newConfig['customSource.probe.enabled'] !== undefined) {
                global.lx.config['customSource.probe.enabled'] = !!newConfig['customSource.probe.enabled']
              }
              if (newConfig['customSource.probe.intervalMinutes'] !== undefined) {
                global.lx.config['customSource.probe.intervalMinutes'] = Math.max(5, parseInt(newConfig['customSource.probe.intervalMinutes']) || 360)
              }
              if (newConfig['customSource.probe.failThreshold'] !== undefined) {
                global.lx.config['customSource.probe.failThreshold'] = Math.max(1, parseInt(newConfig['customSource.probe.failThreshold']) || 2)
              }
              // 降权阈值：0 是合法值（关闭降权档），不能用 || 兜底成 1
              if (newConfig['customSource.probe.demoteThreshold'] !== undefined) {
                const demote = parseInt(newConfig['customSource.probe.demoteThreshold'])
                global.lx.config['customSource.probe.demoteThreshold'] = Number.isFinite(demote) && demote >= 0 ? demote : 1
              }
              // 全平台失效满几天移除：0 = 判定当轮即移除；上限 90 天
              if (newConfig['customSource.probe.allDownDays'] !== undefined) {
                const allDown = parseInt(newConfig['customSource.probe.allDownDays'])
                global.lx.config['customSource.probe.allDownDays'] = Number.isFinite(allDown)
                  ? Math.min(90, Math.max(0, allDown)) : 3
              }
              if (newConfig['customSource.probe.concurrency'] !== undefined) {
                global.lx.config['customSource.probe.concurrency'] = Math.min(8, Math.max(1, parseInt(newConfig['customSource.probe.concurrency']) || 6))
              }
              if (newConfig['customSource.probe.autoDisablePlatform'] !== undefined) {
                global.lx.config['customSource.probe.autoDisablePlatform'] = !!newConfig['customSource.probe.autoDisablePlatform']
              }
              if (newConfig['customSource.probe.autoRemoveSource'] !== undefined) {
                global.lx.config['customSource.probe.autoRemoveSource'] = !!newConfig['customSource.probe.autoRemoveSource']
              }
              if (newConfig['customSource.probe.removeMode'] !== undefined) {
                global.lx.config['customSource.probe.removeMode'] = newConfig['customSource.probe.removeMode'] === 'delete' ? 'delete' : 'trash'
              }
              // 回收站保留天数：0 = 永不清理；非法输入回落到默认 30，别因为手滑变成「永久留档」
              if (newConfig['customSource.trash.retentionDays'] !== undefined) {
                const days = parseInt(newConfig['customSource.trash.retentionDays'])
                global.lx.config['customSource.trash.retentionDays'] = Number.isFinite(days)
                  ? Math.min(3650, Math.max(0, days))
                  : 30
              }
              // 已关闭平台快速复检：间隔 0 = 关闭该功能（下限 0、上限 10080 分钟 = 7 天）
              // 上限放到 7 天是为了跟「巡检间隔」解耦：主巡检可以设很久，复检单独调
              if (newConfig['customSource.probe.restoreIntervalMinutes'] !== undefined) {
                global.lx.config['customSource.probe.restoreIntervalMinutes'] =
                  Math.min(10080, Math.max(0, parseInt(newConfig['customSource.probe.restoreIntervalMinutes']) || 0))
              }
              if (newConfig['customSource.probe.restoreBatch'] !== undefined) {
                global.lx.config['customSource.probe.restoreBatch'] =
                  Math.min(200, Math.max(1, parseInt(newConfig['customSource.probe.restoreBatch']) || 32))
              }
              // 同平台探测最小间隔：0 = 不节流，上限 5000ms
              if (newConfig['customSource.probe.throttleMs'] !== undefined) {
                global.lx.config['customSource.probe.throttleMs'] =
                  Math.min(5000, Math.max(0, parseInt(newConfig['customSource.probe.throttleMs']) || 0))
              }
              // 单轮总时长预算：最少 60 秒，默认 8 分钟
              if (newConfig['customSource.probe.maxDurationMs'] !== undefined) {
                global.lx.config['customSource.probe.maxDurationMs'] =
                  Math.max(60000, parseInt(newConfig['customSource.probe.maxDurationMs']) || 480000)
              }
              // 取链期的三个运行期软策略：只改尝试顺序，不动任何启停，关掉即退回 order.json 固定顺序
              for (const key of ['customSource.playRank.enabled', 'customSource.playSink.enabled', 'customSource.qualityLedger.enabled'] as const) {
                if (newConfig[key] !== undefined) global.lx.config[key] = !!newConfig[key]
              }

              // 巡检开关与间隔改动后立即重排任务。
              // 不能指望配置文件热重载：那边的 hash 判定会把「本次保存自己触发的
              // fs.watch 事件」当成无实质变化跳过，改完要等重启才生效。
              if (Object.keys(newConfig).some(k => k.startsWith('customSource.probe.'))) {
                const probeEnabled = global.lx.config['customSource.probe.enabled'] !== false
                try {
                  scheduler.updateTaskConfig(PROBE_TASK_ID, {
                    enabled: probeEnabled,
                    intervalMs: (Number(global.lx.config['customSource.probe.intervalMinutes']) || 360) * 60 * 1000,
                  })
                  // 复检任务跟随总开关与自己的间隔：间隔 0 视为关闭（任务仍注册，面板可见）
                  const restoreMin = Math.max(0, Number(global.lx.config['customSource.probe.restoreIntervalMinutes']) || 0)
                  scheduler.updateTaskConfig(PROBE_RESTORE_TASK_ID, {
                    enabled: probeEnabled && restoreMin > 0,
                    intervalMs: Math.max(1, restoreMin) * 60 * 1000,
                  })
                } catch { /* 调度器尚未启动时忽略 */ }
              }

              let warning = ''

              // 校验：至少开启一种模式
              if (!global.lx.config['user.enablePath'] && !global.lx.config['user.enableRoot']) {
                // 如果都关闭了，强制开启根路径（或者报错，这里建议强制开启并警告）
                global.lx.config['user.enableRoot'] = true
                warning = '必须至少开启一种连接方式，已自动开启“根路径”模式。'
              }

              // 校验：如果开启了根路径，检查密码重复
              if (global.lx.config['user.enableRoot']) {
                const passwords = global.lx.config.users.map(u => u.password)
                if (new Set(passwords).size !== passwords.length) {
                  warning = warning ? warning + '\n' : ''
                  warning += '检测到重复密码！开启“根路径”模式要求所有用户密码唯一，否则可能导致连接错误。'
                }
              }
              // 密码类字段：前端不再回填明文（GET 只返回「是否已设置」），
              // 因此提交空值一律视为「保持原值」，避免一次保存把密码清空。
              const nextAdminPassword = typeof newConfig['admin.password'] === 'string' ? newConfig['admin.password'] : ''
              if (nextAdminPassword !== '') global.lx.config['admin.password'] = nextAdminPassword

              // Web播放器配置
              if (newConfig['player.name'] !== undefined) global.lx.config['player.name'] = newConfig['player.name']
              if (newConfig['player.enableAuth'] !== undefined) global.lx.config['player.enableAuth'] = newConfig['player.enableAuth']
              const nextPlayerPassword = typeof newConfig['player.password'] === 'string' ? newConfig['player.password'] : ''
              if (nextPlayerPassword !== '') global.lx.config['player.password'] = nextPlayerPassword

              // WebDAV 配置
              if (newConfig['webdav.enable'] !== undefined) global.lx.config['webdav.enable'] = newConfig['webdav.enable']
              if (newConfig['webdav.url'] !== undefined) global.lx.config['webdav.url'] = newConfig['webdav.url']
              if (newConfig['webdav.username'] !== undefined) global.lx.config['webdav.username'] = newConfig['webdav.username']
              const nextWebdavPassword = typeof newConfig['webdav.password'] === 'string' ? newConfig['webdav.password'] : ''
              if (nextWebdavPassword !== '') global.lx.config['webdav.password'] = nextWebdavPassword
              if (newConfig['webdav.syncPath'] !== undefined) global.lx.config['webdav.syncPath'] = newConfig['webdav.syncPath']
              if (newConfig['webdav.backupPath'] !== undefined) global.lx.config['webdav.backupPath'] = newConfig['webdav.backupPath']
              if (newConfig['sync.interval'] !== undefined) global.lx.config['sync.interval'] = parseInt(newConfig['sync.interval'])
              if (newConfig['sync.backupInterval'] !== undefined) global.lx.config['sync.backupInterval'] = parseInt(newConfig['sync.backupInterval']) || 24
              if (newConfig['webdav.excludeCache'] !== undefined) global.lx.config['webdav.excludeCache'] = !!newConfig['webdav.excludeCache']
              if (newConfig['webdav.excludeMusic'] !== undefined) global.lx.config['webdav.excludeMusic'] = !!newConfig['webdav.excludeMusic']
              const validateAndCleanProxy = (addr: any) => {
                if (!addr || typeof addr !== 'string') return ''
                const trimmed = addr.trim()
                if (!trimmed) return ''
                try {
                  const parsed = new URL(trimmed)
                  if (['http:', 'https:', 'socks:', 'socks4:', 'socks5:'].includes(parsed.protocol)) return trimmed
                  return ''
                } catch {
                  return ''
                }
              }

              if (newConfig['proxy.all.enabled'] !== undefined) global.lx.config['proxy.all.enabled'] = newConfig['proxy.all.enabled']
              if (newConfig['proxy.all.address'] !== undefined) global.lx.config['proxy.all.address'] = validateAndCleanProxy(newConfig['proxy.all.address'])
                // 细分代理：null 表示「沿用统一开关」(写回 undefined，序列化时省略)
                ; (['music', 'customSource', 'app'] as const).forEach(cat => {
                  const cfg: any = global.lx.config
                  const kEnabled = `proxy.${cat}.enabled`
                  const kAddress = `proxy.${cat}.address`
                  if (newConfig[kEnabled] !== undefined) {
                    cfg[kEnabled] = newConfig[kEnabled] === null ? undefined : !!newConfig[kEnabled]
                  }
                  if (newConfig[kAddress] !== undefined) {
                    cfg[kAddress] = newConfig[kAddress] === null ? '' : validateAndCleanProxy(newConfig[kAddress])
                  }
                })

              if (newConfig['admin.path'] !== undefined || newConfig['player.path'] !== undefined) {
                const adminPath = (newConfig['admin.path'] !== undefined ? newConfig['admin.path'] : (global.lx.config['admin.path'] ?? '/admin'))
                const playerPath = (newConfig['player.path'] !== undefined ? newConfig['player.path'] : (global.lx.config['player.path'] ?? '/'))
                const normalizedAdmin = adminPath.replace(/\/+$/, '')
                const normalizedPlayer = playerPath.replace(/\/+$/, '')

                if (normalizedPlayer !== '' && !normalizedPlayer.startsWith('/')) {
                  res.writeHead(422, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify({ success: false, error: '播放器路径必须以 / 开头或为空（代表根路径）' }))
                  return
                }
                if (normalizedAdmin !== '' && !normalizedAdmin.startsWith('/')) {
                  res.writeHead(422, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify({ success: false, error: '后台路径必须以 / 开头或为空' }))
                  return
                }
                if ((normalizedAdmin || '/') === (normalizedPlayer || '/')) {
                  res.writeHead(422, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify({ success: false, error: '后台管理路径与播放器路径不能相同' }))
                  return
                }
                if (normalizedAdmin.startsWith('/api') || normalizedPlayer.startsWith('/api')) {
                  res.writeHead(422, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify({ success: false, error: '路径不能以 /api 开头' }))
                  return
                }
                global.lx.config['admin.path'] = normalizedAdmin
                global.lx.config['player.path'] = normalizedPlayer
              }

              // [路径合法性校验] 校验配置备份目录与歌单快照路径
              // 注意：这里**不能**用 fs.mkdirSync。对 /proc 之类的虚拟文件系统同步 mkdir 会让
              // 进程进入不可中断等待，HTTP 与看门狗一起失效，只能重启容器（2026-10-30 实测）。
              // 统一走 ensureWritableDir：黑名单 → 异步 mkdir + access → 超时兜底。
              if (newConfig['configBackup.dir'] !== undefined) {
                try {
                  global.lx.config['configBackup.dir'] = await ensureWritableDir(String(newConfig['configBackup.dir']), {
                    baseDir: global.lx.dataPath,
                    fieldName: '配置备份目录',
                  })
                } catch (err: any) {
                  restoreConfigSnapshot?.()
                  res.writeHead(422, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify({ success: false, error: err.message }))
                  return
                }
              }

              if (newConfig['snapshot.backupPath'] !== undefined) {
                try {
                  global.lx.config['snapshot.backupPath'] = await ensureWritableDir(String(newConfig['snapshot.backupPath']), {
                    baseDir: global.lx.dataPath,
                    fieldName: '歌单快照备份路径',
                  })
                } catch (err: any) {
                  restoreConfigSnapshot?.()
                  res.writeHead(422, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify({ success: false, error: err.message }))
                  return
                }
              }

              // 新增：Subsonic 配置保存逻辑
              if (newConfig['subsonic.enable'] !== undefined) global.lx.config['subsonic.enable'] = newConfig['subsonic.enable']
              if (newConfig['subsonic.path'] !== undefined) {
                global.lx.config['subsonic.path'] = newConfig['subsonic.path'].replace(/\/+$/, '') || '/rest'
              }
              if (newConfig['subsonic.port'] !== undefined) {
                const port = parseInt(newConfig['subsonic.port'], 10)
                global.lx.config['subsonic.port'] = !isNaN(port) && port >= 0 ? port : 0
              }
              if (newConfig['subsonic.enableDebug'] !== undefined) global.lx.config['subsonic.enableDebug'] = newConfig['subsonic.enableDebug']
              // 日志级别（四档）→ 反写两个旧开关。放在上面两处之后，保证以后者为准。
              if (newConfig['log.level'] !== undefined) {
                const level = String(newConfig['log.level'])
                global.lx.config['debug.enabled'] = level === 'debug' || level === 'verbose'
                global.lx.config['subsonic.enableDebug'] = level === 'subsonic' || level === 'verbose'
              }
              // [本地配置备份] configBackup 配置
              // 平台账号（Cookie 本体不在这里保存，只存开关；Cookie 走 /api/music/accounts）
              if (newConfig['musicAccount.enabled'] !== undefined) global.lx.config['musicAccount.enabled'] = !!newConfig['musicAccount.enabled']
              if (newConfig['musicAccount.priority'] !== undefined) global.lx.config['musicAccount.priority'] = !!newConfig['musicAccount.priority']
              if (newConfig['musicAccount.timeoutMs'] !== undefined) {
                const tm = Number(newConfig['musicAccount.timeoutMs'])
                global.lx.config['musicAccount.timeoutMs'] = Number.isFinite(tm) ? Math.min(60000, Math.max(3000, Math.floor(tm))) : 15000
              }
              // 酷狗概念版自动领 VIP：开关 / 开始时间 / 账号间隔 / 补领阈值
              // 这几个改完要立刻重排定时器，否则用户改了「6 点」还得重启进程才生效
              let kgliteScheduleDirty = false
              if (newConfig['musicAccount.kglite.autoClaim'] !== undefined) {
                global.lx.config['musicAccount.kglite.autoClaim'] = !!newConfig['musicAccount.kglite.autoClaim']
                kgliteScheduleDirty = true
              }
              if (newConfig['musicAccount.kglite.startHour'] !== undefined) {
                const h = Number(newConfig['musicAccount.kglite.startHour'])
                global.lx.config['musicAccount.kglite.startHour'] = Number.isFinite(h) ? Math.min(23, Math.max(0, Math.floor(h))) : 6
                kgliteScheduleDirty = true
              }
              if (newConfig['musicAccount.kglite.rounds'] !== undefined) {
                const r = Number(newConfig['musicAccount.kglite.rounds'])
                global.lx.config['musicAccount.kglite.rounds'] = Number.isFinite(r) ? Math.min(24, Math.max(1, Math.floor(r))) : 3
                kgliteScheduleDirty = true
              }
              // 账号间隔从「固定 N 秒」改成「区间内随机」：两个新键 + 旧键兼容
              // （老版本前端仍可能只传 gapSeconds，那就按它展开成「半值~原值」）
              const gapLo = Number(newConfig['musicAccount.kglite.gapMinSeconds'])
              const gapHi = Number(newConfig['musicAccount.kglite.gapMaxSeconds'])
              const gapLegacy = Number(newConfig['musicAccount.kglite.gapSeconds'])
              if (Number.isFinite(gapLo)) {
                global.lx.config['musicAccount.kglite.gapMinSeconds'] = Math.min(3600, Math.max(5, Math.floor(gapLo)))
              }
              if (Number.isFinite(gapHi)) {
                global.lx.config['musicAccount.kglite.gapMaxSeconds'] = Math.min(3600, Math.max(5, Math.floor(gapHi)))
              }
              if (!Number.isFinite(gapLo) && !Number.isFinite(gapHi) && Number.isFinite(gapLegacy)) {
                const hi = Math.min(3600, Math.max(5, Math.floor(gapLegacy)))
                global.lx.config['musicAccount.kglite.gapMaxSeconds'] = hi
                global.lx.config['musicAccount.kglite.gapMinSeconds'] = Math.max(5, Math.floor(hi / 2))
              }
              if (newConfig['musicAccount.kglite.minRemainHours'] !== undefined) {
                const m = Number(newConfig['musicAccount.kglite.minRemainHours'])
                global.lx.config['musicAccount.kglite.minRemainHours'] = Number.isFinite(m) ? Math.min(720, Math.max(0, Math.floor(m))) : 0
              }
              // 播放层听歌时长上报（一期 wy）：总开关 + 四个限流阈值
              if (newConfig['musicAccount.playbackReport.enabled'] !== undefined) {
                global.lx.config['musicAccount.playbackReport.enabled'] = !!newConfig['musicAccount.playbackReport.enabled']
              }
              if (newConfig['musicAccount.playbackReport.minSeconds'] !== undefined) {
                const m = Number(newConfig['musicAccount.playbackReport.minSeconds'])
                if (Number.isFinite(m)) global.lx.config['musicAccount.playbackReport.minSeconds'] = Math.min(600, Math.max(5, Math.floor(m)))
              }
              if (newConfig['musicAccount.playbackReport.minIntervalSeconds'] !== undefined) {
                const m = Number(newConfig['musicAccount.playbackReport.minIntervalSeconds'])
                if (Number.isFinite(m)) global.lx.config['musicAccount.playbackReport.minIntervalSeconds'] = Math.min(600, Math.max(0, Math.floor(m)))
              }
              if (newConfig['musicAccount.playbackReport.sameSongCooldownMinutes'] !== undefined) {
                const m = Number(newConfig['musicAccount.playbackReport.sameSongCooldownMinutes'])
                if (Number.isFinite(m)) global.lx.config['musicAccount.playbackReport.sameSongCooldownMinutes'] = Math.min(1440, Math.max(0, Math.floor(m)))
              }
              if (newConfig['musicAccount.playbackReport.dailyLimit'] !== undefined) {
                const m = Number(newConfig['musicAccount.playbackReport.dailyLimit'])
                if (Number.isFinite(m)) global.lx.config['musicAccount.playbackReport.dailyLimit'] = Math.min(5000, Math.max(1, Math.floor(m)))
              }
              // 分平台开关：只认已接通上报的平台与布尔值，未提到的平台保持原值
              if (newConfig['musicAccount.playbackReport.sources'] !== undefined) {
                global.lx.config['musicAccount.playbackReport.sources'] = musicAccount.mergePlaybackReportSources(
                  newConfig['musicAccount.playbackReport.sources'],
                  global.lx.config['musicAccount.playbackReport.sources'],
                )
              }
              if (kgliteScheduleDirty) musicAccount.rescheduleKugouLiteVipAutoClaim()
              // 酷我免费畅听：任意一个键变了就重排（定时路径只在开关+模式都满足时才真的挂定时器）
              if (
                newConfig['musicAccount.kw.freeMode.enabled'] !== undefined
                || newConfig['musicAccount.kw.freeMode.lane'] !== undefined
                || newConfig['musicAccount.kw.freeMode.mode'] !== undefined
                || newConfig['musicAccount.kw.freeMode.startHour'] !== undefined
                || newConfig['musicAccount.kw.freeMode.dailyMax'] !== undefined
                || newConfig['musicAccount.kw.freeMode.minGapSeconds'] !== undefined
                || newConfig['musicAccount.kw.freeMode.targetHours'] !== undefined
              ) {
                if (newConfig['musicAccount.kw.freeMode.enabled'] !== undefined) {
                  global.lx.config['musicAccount.kw.freeMode.enabled'] = !!newConfig['musicAccount.kw.freeMode.enabled']
                }
                if (newConfig['musicAccount.kw.freeMode.lane'] !== undefined) {
                  const l = String(newConfig['musicAccount.kw.freeMode.lane']).toLowerCase()
                  global.lx.config['musicAccount.kw.freeMode.lane'] = (l === 'cyp' || l === 'music') ? l : 'freemium'
                }
                if (newConfig['musicAccount.kw.freeMode.mode'] !== undefined) {
                  const m = String(newConfig['musicAccount.kw.freeMode.mode']).toLowerCase()
                  global.lx.config['musicAccount.kw.freeMode.mode'] = (m === 'schedule' || m === 'both') ? m : 'ondemand'
                }
                if (newConfig['musicAccount.kw.freeMode.dailyMax'] !== undefined) {
                  const n = Number(newConfig['musicAccount.kw.freeMode.dailyMax'])
                  if (Number.isFinite(n)) global.lx.config['musicAccount.kw.freeMode.dailyMax'] = Math.min(99, Math.max(0, Math.floor(n)))
                }
                if (newConfig['musicAccount.kw.freeMode.minGapSeconds'] !== undefined) {
                  const n = Number(newConfig['musicAccount.kw.freeMode.minGapSeconds'])
                  if (Number.isFinite(n)) global.lx.config['musicAccount.kw.freeMode.minGapSeconds'] = Math.min(3600, Math.max(5, Math.floor(n)))
                }
                if (newConfig['musicAccount.kw.freeMode.targetHours'] !== undefined) {
                  const n = Number(newConfig['musicAccount.kw.freeMode.targetHours'])
                  if (Number.isFinite(n)) global.lx.config['musicAccount.kw.freeMode.targetHours'] = Math.min(720, Math.max(0, Math.floor(n)))
                }
                if (newConfig['musicAccount.kw.freeMode.startHour'] !== undefined) {
                  const n = Number(newConfig['musicAccount.kw.freeMode.startHour'])
                  if (Number.isFinite(n)) global.lx.config['musicAccount.kw.freeMode.startHour'] = Math.min(23, Math.max(0, Math.floor(n)))
                }
                musicAccount.rescheduleKuwoFreeMode()
              }
              // 酷狗标准版签到：改完立即重排
              if (newConfig['musicAccount.kg.checkIn.enabled'] !== undefined) {
                global.lx.config['musicAccount.kg.checkIn.enabled'] = !!newConfig['musicAccount.kg.checkIn.enabled']
                musicAccount.rescheduleKugouStdCheckIn()
              }

              // 咪咕 AI豆自动兑换
              if (
                newConfig['musicAccount.mg.aiBean.enabled'] !== undefined
                || newConfig['musicAccount.mg.aiBean.minBeans'] !== undefined
                || newConfig['musicAccount.mg.aiBean.aheadHours'] !== undefined
                || newConfig['musicAccount.mg.aiBean.minGapSeconds'] !== undefined
                || newConfig['musicAccount.mg.aiBean.startHour'] !== undefined
                || newConfig['musicAccount.mg.aiBean.accountGapMinSeconds'] !== undefined
                || newConfig['musicAccount.mg.aiBean.accountGapMaxSeconds'] !== undefined
              ) {
                if (newConfig['musicAccount.mg.aiBean.enabled'] !== undefined) {
                  global.lx.config['musicAccount.mg.aiBean.enabled'] = !!newConfig['musicAccount.mg.aiBean.enabled']
                }
                if (newConfig['musicAccount.mg.aiBean.minBeans'] !== undefined) {
                  const n = Number(newConfig['musicAccount.mg.aiBean.minBeans'])
                  if (Number.isFinite(n)) global.lx.config['musicAccount.mg.aiBean.minBeans'] = Math.min(100, Math.max(1, Math.floor(n)))
                }
                if (newConfig['musicAccount.mg.aiBean.aheadHours'] !== undefined) {
                  const n = Number(newConfig['musicAccount.mg.aiBean.aheadHours'])
                  if (Number.isFinite(n)) global.lx.config['musicAccount.mg.aiBean.aheadHours'] = Math.min(720, Math.max(0, Math.floor(n)))
                }
                if (newConfig['musicAccount.mg.aiBean.minGapSeconds'] !== undefined) {
                  const n = Number(newConfig['musicAccount.mg.aiBean.minGapSeconds'])
                  if (Number.isFinite(n)) global.lx.config['musicAccount.mg.aiBean.minGapSeconds'] = Math.min(3600, Math.max(30, Math.floor(n)))
                }
                if (newConfig['musicAccount.mg.aiBean.startHour'] !== undefined) {
                  const n = Number(newConfig['musicAccount.mg.aiBean.startHour'])
                  if (Number.isFinite(n)) global.lx.config['musicAccount.mg.aiBean.startHour'] = Math.min(23, Math.max(0, Math.floor(n)))
                }
                if (newConfig['musicAccount.mg.aiBean.accountGapMinSeconds'] !== undefined) {
                  const n = Number(newConfig['musicAccount.mg.aiBean.accountGapMinSeconds'])
                  if (Number.isFinite(n)) global.lx.config['musicAccount.mg.aiBean.accountGapMinSeconds'] = Math.min(3600, Math.max(5, Math.floor(n)))
                }
                if (newConfig['musicAccount.mg.aiBean.accountGapMaxSeconds'] !== undefined) {
                  const n = Number(newConfig['musicAccount.mg.aiBean.accountGapMaxSeconds'])
                  if (Number.isFinite(n)) global.lx.config['musicAccount.mg.aiBean.accountGapMaxSeconds'] = Math.min(3600, Math.max(5, Math.floor(n)))
                }
                musicAccount.rescheduleMiguAiBean()
              }

              if (newConfig['musicAccount.netease.accountOverrides'] !== undefined) {
                global.lx.config['musicAccount.netease.accountOverrides'] = normalizeNeteaseAccountOverrides(newConfig['musicAccount.netease.accountOverrides'])
              }

              // 网易云每日签到领奖：开关 / 开始时间 / 账号间隔（改完立即重排）
              let neteaseBenefitsDirty = false
              if (newConfig['musicAccount.netease.benefitsEnabled'] !== undefined) {
                global.lx.config['musicAccount.netease.benefitsEnabled'] = !!newConfig['musicAccount.netease.benefitsEnabled']
                neteaseBenefitsDirty = true
              }
              if (newConfig['musicAccount.netease.startHour'] !== undefined) {
                const h = Number(newConfig['musicAccount.netease.startHour'])
                global.lx.config['musicAccount.netease.startHour'] = Number.isFinite(h) ? Math.min(23, Math.max(0, Math.floor(h))) : 8
                neteaseBenefitsDirty = true
              }
              {
                const lo = Number(newConfig['musicAccount.netease.gapMinSeconds'])
                const hi = Number(newConfig['musicAccount.netease.gapMaxSeconds'])
                if (Number.isFinite(lo)) {
                  global.lx.config['musicAccount.netease.gapMinSeconds'] = Math.min(3600, Math.max(5, Math.floor(lo)))
                  neteaseBenefitsDirty = true
                }
                if (Number.isFinite(hi)) {
                  global.lx.config['musicAccount.netease.gapMaxSeconds'] = Math.min(3600, Math.max(5, Math.floor(hi)))
                  neteaseBenefitsDirty = true
                }
                const cLo = Number(global.lx.config['musicAccount.netease.gapMinSeconds'])
                const cHi = Number(global.lx.config['musicAccount.netease.gapMaxSeconds'])
                if (Number.isFinite(cLo) && Number.isFinite(cHi) && cLo > cHi) {
                  global.lx.config['musicAccount.netease.gapMinSeconds'] = cHi
                }
              }
              if (neteaseBenefitsDirty) musicAccount.rescheduleNeteaseBenefits()

              // 网易云自动听歌刷等级：开关 / 开始时间 / 首数 / 时长 / 间隔 / 歌单 / 复查等待（改完立即重排）
              let neteaseListeningDirty = false
              if (newConfig['musicAccount.netease.listeningEnabled'] !== undefined) {
                global.lx.config['musicAccount.netease.listeningEnabled'] = newConfig['musicAccount.netease.listeningEnabled'] === true
                neteaseListeningDirty = true
              }
              if (newConfig['musicAccount.netease.listeningStartHour'] !== undefined) {
                const h = Number(newConfig['musicAccount.netease.listeningStartHour'])
                global.lx.config['musicAccount.netease.listeningStartHour'] = Number.isFinite(h) ? Math.min(23, Math.max(0, Math.floor(h))) : 9
                neteaseListeningDirty = true
              }
              if (newConfig['musicAccount.netease.listeningDailyTarget'] !== undefined) {
                const n = Number(newConfig['musicAccount.netease.listeningDailyTarget'])
                if (Number.isFinite(n)) global.lx.config['musicAccount.netease.listeningDailyTarget'] = Math.min(100, Math.max(1, Math.floor(n)))
                neteaseListeningDirty = true
              }
              if (newConfig['musicAccount.netease.listeningPlaySeconds'] !== undefined) {
                const n = Number(newConfig['musicAccount.netease.listeningPlaySeconds'])
                if (Number.isFinite(n)) global.lx.config['musicAccount.netease.listeningPlaySeconds'] = Math.min(600, Math.max(30, Math.floor(n)))
                neteaseListeningDirty = true
              }
              if (newConfig['musicAccount.netease.listeningGapMinSeconds'] !== undefined) {
                const n = Number(newConfig['musicAccount.netease.listeningGapMinSeconds'])
                if (Number.isFinite(n)) global.lx.config['musicAccount.netease.listeningGapMinSeconds'] = Math.min(3600, Math.max(5, Math.floor(n)))
                neteaseListeningDirty = true
              }
              if (newConfig['musicAccount.netease.listeningGapMaxSeconds'] !== undefined) {
                const n = Number(newConfig['musicAccount.netease.listeningGapMaxSeconds'])
                if (Number.isFinite(n)) global.lx.config['musicAccount.netease.listeningGapMaxSeconds'] = Math.min(3600, Math.max(5, Math.floor(n)))
                neteaseListeningDirty = true
              }
              if (newConfig['musicAccount.netease.listeningPlaylistId'] !== undefined) {
                global.lx.config['musicAccount.netease.listeningPlaylistId'] = String(newConfig['musicAccount.netease.listeningPlaylistId'] || '').replace(/\D/g, '').slice(0, 20) || '3988682'
                neteaseListeningDirty = true
              }
              if (newConfig['musicAccount.netease.listeningCheckWaitSeconds'] !== undefined) {
                const n = Number(newConfig['musicAccount.netease.listeningCheckWaitSeconds'])
                if (Number.isFinite(n)) global.lx.config['musicAccount.netease.listeningCheckWaitSeconds'] = Math.min(180, Math.max(10, Math.floor(n)))
                neteaseListeningDirty = true
              }
              if (neteaseListeningDirty) musicAccount.rescheduleNeteaseListening()

              if (newConfig['configBackup.enable'] !== undefined) global.lx.config['configBackup.enable'] = !!newConfig['configBackup.enable']
              if (newConfig['configBackup.retentionDays'] !== undefined) {
                const rd = Number(newConfig['configBackup.retentionDays'])
                global.lx.config['configBackup.retentionDays'] = Number.isFinite(rd) && rd > 0 ? Math.floor(rd) : 7
              }
              if (newConfig['subsonic.onlineSearch'] !== undefined) global.lx.config['subsonic.onlineSearch'] = newConfig['subsonic.onlineSearch']
              if (newConfig['subsonic.onlineSearchMode'] !== undefined) global.lx.config['subsonic.onlineSearchMode'] = newConfig['subsonic.onlineSearchMode']
              if (newConfig['subsonic.onlineSearchSources'] !== undefined) global.lx.config['subsonic.onlineSearchSources'] = newConfig['subsonic.onlineSearchSources']
              if (newConfig['subsonic.publicLeaderboards'] !== undefined) global.lx.config['subsonic.publicLeaderboards'] = newConfig['subsonic.publicLeaderboards']
              if (newConfig['subsonic.leaderboardSource'] !== undefined) {
                const s = String(newConfig['subsonic.leaderboardSource']).trim().toLowerCase()
                if (['tx', 'wy', 'kg', 'kw', 'mg'].includes(s)) global.lx.config['subsonic.leaderboardSource'] = s
              }
              if (newConfig['subsonic.sharedListMode'] !== undefined) {
                const m = String(newConfig['subsonic.sharedListMode']).trim().toLowerCase()
                if (['leaderboard', 'playlist', 'both'].includes(m)) global.lx.config['subsonic.sharedListMode'] = m as any
              }
              if (newConfig['subsonic.sharedListSort'] !== undefined) {
                const st = String(newConfig['subsonic.sharedListSort']).trim().toLowerCase()
                if (['hot', 'new'].includes(st)) global.lx.config['subsonic.sharedListSort'] = st as any
              }
              if (newConfig['subsonic.dislikeRating'] !== undefined) global.lx.config['subsonic.dislikeRating'] = Number(newConfig['subsonic.dislikeRating'])
              if (newConfig['subsonic.hideDisliked'] !== undefined) global.lx.config['subsonic.hideDisliked'] = !!newConfig['subsonic.hideDisliked']
              if (newConfig['subsonic.dislikeCrossSource'] !== undefined) global.lx.config['subsonic.dislikeCrossSource'] = !!newConfig['subsonic.dislikeCrossSource']
              if (newConfig['subsonic.dislikeNoRecommend'] !== undefined) global.lx.config['subsonic.dislikeNoRecommend'] = !!newConfig['subsonic.dislikeNoRecommend']
              if (newConfig['subsonic.dislikeDuetMode'] !== undefined) {
                const dm = String(newConfig['subsonic.dislikeDuetMode']).trim().toLowerCase()
                if (['any', 'all', 'primary'].includes(dm)) global.lx.config['subsonic.dislikeDuetMode'] = dm as any
              }
              if (newConfig['subsonic.dislikeNormalizeName'] !== undefined) global.lx.config['subsonic.dislikeNormalizeName'] = !!newConfig['subsonic.dislikeNormalizeName']
              if (newConfig['subsonic.dislikeRequireSinger'] !== undefined) global.lx.config['subsonic.dislikeRequireSinger'] = !!newConfig['subsonic.dislikeRequireSinger']
              if (newConfig['subsonic.linkRatingToDislike'] !== undefined) global.lx.config['subsonic.linkRatingToDislike'] = !!newConfig['subsonic.linkRatingToDislike']
              if (newConfig['subsonic.linkDislikeToRating'] !== undefined) global.lx.config['subsonic.linkDislikeToRating'] = !!newConfig['subsonic.linkDislikeToRating']
              if (newConfig['subsonic.recommendPoolSize'] !== undefined) global.lx.config['subsonic.recommendPoolSize'] = Number(newConfig['subsonic.recommendPoolSize'])
              if (newConfig['subsonic.lyricTranslation'] !== undefined) global.lx.config['subsonic.lyricTranslation'] = newConfig['subsonic.lyricTranslation']
              if (newConfig['subsonic.cacheOnPlay'] !== undefined) global.lx.config['subsonic.cacheOnPlay'] = newConfig['subsonic.cacheOnPlay']
              if (newConfig['subsonic.playCacheFirst'] !== undefined) global.lx.config['subsonic.playCacheFirst'] = newConfig['subsonic.playCacheFirst']
              if (newConfig['subsonic.playCacheAnyQuality'] !== undefined) global.lx.config['subsonic.playCacheAnyQuality'] = newConfig['subsonic.playCacheAnyQuality']
              if (newConfig['subsonic.quality.enabled'] !== undefined) global.lx.config['subsonic.quality.enabled'] = !!newConfig['subsonic.quality.enabled']
              if (newConfig['subsonic.quality.priority'] !== undefined) global.lx.config['subsonic.quality.priority'] = String(newConfig['subsonic.quality.priority'])
              if (newConfig['subsonic.quality.clientCapMode'] !== undefined && ['hard', 'soft'].includes(newConfig['subsonic.quality.clientCapMode'])) global.lx.config['subsonic.quality.clientCapMode'] = newConfig['subsonic.quality.clientCapMode']
              if (newConfig['subsonic.source.priority'] !== undefined) global.lx.config['subsonic.source.priority'] = String(newConfig['subsonic.source.priority'])
              if (newConfig['subsonic.source.crossPlatform'] !== undefined) global.lx.config['subsonic.source.crossPlatform'] = !!newConfig['subsonic.source.crossPlatform']
              if (newConfig['subsonic.source.autoSwitchCustom'] !== undefined) global.lx.config['subsonic.source.autoSwitchCustom'] = !!newConfig['subsonic.source.autoSwitchCustom']
              if (newConfig['singer.sourcePriority'] !== undefined) {
                const priority = String(newConfig['singer.sourcePriority']).split(',').filter(s => s === 'tx' || s === 'wy') as Array<'tx' | 'wy'>
                if (priority.length > 0) global.lx.config['singer.sourcePriority'] = priority
              }
              if (newConfig['artist.maxFetchPages'] !== undefined) {
                const maxPages = Number(newConfig['artist.maxFetchPages'])
                global.lx.config['artist.maxFetchPages'] = Number.isFinite(maxPages) && maxPages > 0
                  ? Math.min(Math.floor(maxPages), 100)
                  : 20
              }

              // 更新 WebDAVSync 配置
              if (global.lx.webdavSync && (newConfig['webdav.enable'] !== undefined || newConfig['webdav.url'] || newConfig['webdav.username'] || newConfig['webdav.password'] || newConfig['webdav.syncPath'] || newConfig['webdav.backupPath'] || newConfig['sync.interval'] || newConfig['sync.backupInterval'] || newConfig['webdav.excludeCache'] !== undefined || newConfig['webdav.excludeMusic'] !== undefined)) {
                global.lx.webdavSync.updateConfig({
                  enable: global.lx.config['webdav.enable'],
                  url: global.lx.config['webdav.url'],
                  username: global.lx.config['webdav.username'],
                  password: global.lx.config['webdav.password'],
                  syncPath: global.lx.config['webdav.syncPath'],
                  backupPath: global.lx.config['webdav.backupPath'],
                  interval: global.lx.config['sync.interval'],
                  backupInterval: global.lx.config['sync.backupInterval'],
                  excludeCache: global.lx.config['webdav.excludeCache'],
                  excludeMusic: global.lx.config['webdav.excludeMusic'],
                })
              }

              const configPath = global.lx.configPath || process.env.CONFIG_PATH || path.join(global.lx.dataPath, 'config.js')
              const configContent = `module.exports = ${JSON.stringify({
                serverName: global.lx.config.serverName,
                bindIP: global.lx.config.bindIP,
                port: global.lx.config.port,
                'proxy.enabled': global.lx.config['proxy.enabled'],
                'proxy.header': global.lx.config['proxy.header'],
                'user.enablePath': global.lx.config['user.enablePath'],
                'user.enableRoot': global.lx.config['user.enableRoot'],
                'user.enablePublicRestriction': global.lx.config['user.enablePublicRestriction'],
                'user.enablePublicNonAdminLocalMusic': global.lx.config['user.enablePublicNonAdminLocalMusic'],
                'user.enablePublicNonAdminBrowserDownload': global.lx.config['user.enablePublicNonAdminBrowserDownload'],
                'user.enablePublicNonAdminServerCache': global.lx.config['user.enablePublicNonAdminServerCache'],
                'user.enablePublicFavorites': global.lx.config['user.enablePublicFavorites'],
                'user.enablePublicNonAdminAccess': global.lx.config['user.enablePublicNonAdminAccess'],
                'user.enableCustomMusicDir': global.lx.config['user.enableCustomMusicDir'],
                'user.enableLoginCacheRestriction': global.lx.config['user.enableLoginCacheRestriction'],
                'user.enableCacheSizeLimit': global.lx.config['user.enableCacheSizeLimit'],
                'user.cacheSizeLimit': global.lx.config['user.cacheSizeLimit'],
                'cache.maxAgeDays': typeof global.lx.config['cache.maxAgeDays'] !== 'undefined' ? global.lx.config['cache.maxAgeDays'] : 14,
                maxSnapshotNum: global.lx.config.maxSnapshotNum,
                'list.addMusicLocationType': global.lx.config['list.addMusicLocationType'],
                'debug.enabled': global.lx.config['debug.enabled'] || false,
                disableTelemetry: global.lx.config.disableTelemetry,
                'admin.password': global.lx.config['admin.password'],
                'player.name': global.lx.config['player.name'],
                'player.enableAuth': global.lx.config['player.enableAuth'],
                'player.password': global.lx.config['player.password'],
                'webdav.enable': global.lx.config['webdav.enable'],
                'webdav.url': global.lx.config['webdav.url'],
                'webdav.username': global.lx.config['webdav.username'],
                'webdav.password': global.lx.config['webdav.password'],
                'webdav.syncPath': global.lx.config['webdav.syncPath'],
                'webdav.backupPath': global.lx.config['webdav.backupPath'],
                'sync.interval': global.lx.config['sync.interval'],
                'sync.backupInterval': global.lx.config['sync.backupInterval'],
                'webdav.excludeCache': global.lx.config['webdav.excludeCache'],
                'webdav.excludeMusic': global.lx.config['webdav.excludeMusic'],
                'proxy.all.enabled': global.lx.config['proxy.all.enabled'],
                'proxy.all.address': global.lx.config['proxy.all.address'],
                // undefined 会被序列化省略 -> 下次启动仍为「沿用统一开关」
                'proxy.music.enabled': global.lx.config['proxy.music.enabled'],
                'proxy.music.address': global.lx.config['proxy.music.address'] || '',
                'proxy.customSource.enabled': global.lx.config['proxy.customSource.enabled'],
                'proxy.customSource.address': global.lx.config['proxy.customSource.address'] || '',
                'proxy.app.enabled': global.lx.config['proxy.app.enabled'],
                'proxy.app.address': global.lx.config['proxy.app.address'] || '',
                'admin.path': global.lx.config['admin.path'] ?? '/admin',
                'player.path': global.lx.config['player.path'] ?? '/',
                'subsonic.enable': global.lx.config['subsonic.enable'],
                'subsonic.path': global.lx.config['subsonic.path'],
                'subsonic.port': global.lx.config['subsonic.port'] ?? 0,
                'subsonic.enableDebug': global.lx.config['subsonic.enableDebug'],
                'subsonic.onlineSearch': global.lx.config['subsonic.onlineSearch'],
                'subsonic.onlineSearchMode': global.lx.config['subsonic.onlineSearchMode'],
                'subsonic.onlineSearchSources': global.lx.config['subsonic.onlineSearchSources'],
                'subsonic.publicLeaderboards': global.lx.config['subsonic.publicLeaderboards'],
                'subsonic.leaderboardSource': global.lx.config['subsonic.leaderboardSource'],
                'subsonic.sharedListMode': global.lx.config['subsonic.sharedListMode'],
                'subsonic.sharedListSort': global.lx.config['subsonic.sharedListSort'],
                'subsonic.dislikeRating': global.lx.config['subsonic.dislikeRating'],
                'subsonic.linkRatingToDislike': global.lx.config['subsonic.linkRatingToDislike'],
                'subsonic.linkDislikeToRating': global.lx.config['subsonic.linkDislikeToRating'],
                'subsonic.hideDisliked': global.lx.config['subsonic.hideDisliked'],
                'subsonic.dislikeCrossSource': global.lx.config['subsonic.dislikeCrossSource'],
                'subsonic.dislikeNoRecommend': global.lx.config['subsonic.dislikeNoRecommend'],
                'subsonic.dislikeDuetMode': global.lx.config['subsonic.dislikeDuetMode'],
                'subsonic.dislikeNormalizeName': global.lx.config['subsonic.dislikeNormalizeName'],
                'subsonic.dislikeRequireSinger': global.lx.config['subsonic.dislikeRequireSinger'],
                'subsonic.recommendPoolSize': global.lx.config['subsonic.recommendPoolSize'],
                'subsonic.lyricTranslation': global.lx.config['subsonic.lyricTranslation'],
                'subsonic.cacheOnPlay': global.lx.config['subsonic.cacheOnPlay'],
                'subsonic.playCacheFirst': global.lx.config['subsonic.playCacheFirst'],
                'subsonic.playCacheAnyQuality': global.lx.config['subsonic.playCacheAnyQuality'],
                'subsonic.quality.enabled': global.lx.config['subsonic.quality.enabled'],
                'subsonic.quality.priority': global.lx.config['subsonic.quality.priority'],
                'subsonic.quality.clientCapMode': global.lx.config['subsonic.quality.clientCapMode'],
                'subsonic.source.priority': global.lx.config['subsonic.source.priority'],
                'subsonic.source.crossPlatform': global.lx.config['subsonic.source.crossPlatform'],
                'subsonic.source.autoSwitchCustom': global.lx.config['subsonic.source.autoSwitchCustom'],
                'configBackup.enable': global.lx.config['configBackup.enable'],
                'configBackup.retentionDays': global.lx.config['configBackup.retentionDays'],
                'configBackup.dir': global.lx.config['configBackup.dir'],
                'snapshot.backupPath': global.lx.config['snapshot.backupPath'] || '',
                'singer.sourcePriority': global.lx.config['singer.sourcePriority'],
                'artist.maxFetchPages': global.lx.config['artist.maxFetchPages'],
                'cache.namingPattern': global.lx.config['cache.namingPattern'],
                'system.allowUnsafeVM': global.lx.config['system.allowUnsafeVM'],
                users: global.lx.config.users.map(u => ({
                  name: u.name,
                  password: u.password,
                  maxSnapshotNum: u.maxSnapshotNum,
                  'list.addMusicLocationType': u['list.addMusicLocationType'],
                  enableCustomMusicDir: u.enableCustomMusicDir,
                  customMusicDir: u.customMusicDir,
                  allowOperateCustomMusicDir: u.allowOperateCustomMusicDir,
                })),
              }, null, 2)}`
              if (typeof global.lx?.saveConfig === 'function') {
                global.lx.saveConfig()
              }

              // 动态热迁移所有活跃用户空间的快照目录
              if (newConfig['snapshot.backupPath'] !== undefined) {
                updateAllUserSnapshotDirs(global.lx.config['snapshot.backupPath'])
              }

              // 触发一次 WebDAV 同步检查（如果已配置）
              if (global.lx.webdavSync && global.lx.webdavSync.isConfigured()) {
                void global.lx.webdavSync.syncChangedFiles()
              }

              // 总闸由关转开：把这之前「已加白但走 vm2 失败」的源重载一遍，让加白即时生效。
              // 放在响应前 await，保证前端保存成功后拉列表就能看到成功状态。
              let vmReloaded = 0
              if (vmGateTurnedOn) {
                try {
                  const r = await reloadWhitelistedFailedSources()
                  vmReloaded = r.reloaded
                } catch (e: any) {
                  console.warn('[自定义源] 总闸开启后重载已加白源失败:', e?.message || e)
                }
              }

              res.writeHead(200)
              res.end(JSON.stringify({ success: true, warning, vmReloaded }))
            } catch (e) {
              try { restoreConfigSnapshot?.() } catch { /* 快照尚未建立时忽略 */ }
              res.writeHead(500)
              res.end('Server Error')
            }
          })
          return
        }
      }

      // [配置备份管理 API] 获取备份列表及状态
      if (pathname === '/api/config/backups' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: 'Unauthorized' }))
          return
        }

        try {
          const backupDir = global.lx.getConfigBackupDir ? global.lx.getConfigBackupDir() : path.join(global.lx.dataPath, 'backups')
          const list: Array<{ name: string, size: number, time: number, type: 'auto' | 'manual' }> = []

          if (fs.existsSync(backupDir)) {
            const files = fs.readdirSync(backupDir)
            for (const file of files) {
              if (!/^config-.*\.js$/.test(file)) continue
              const fp = path.join(backupDir, file)
              try {
                const stat = fs.statSync(fp)
                const isManual = file.startsWith('config-manual-')

                // 优先从文件名解析精确时间戳
                let timestamp = 0
                const manualMatch = file.match(/^config-manual-(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})\.js$/)
                const autoMatch = file.match(/^config-(\d{4})-(\d{2})-(\d{2})\.js$/)

                if (manualMatch) {
                  const [, y, m, d, h, min, s] = manualMatch
                  timestamp = new Date(Number(y), Number(m) - 1, Number(d), Number(h), Number(min), Number(s)).getTime()
                } else if (autoMatch) {
                  // 自动备份若与 mtime/birthtime 在同一天，优先使用文件修改时间以展示具体时刻；否则取日期当天 00:00
                  timestamp = stat.mtimeMs || stat.birthtimeMs || 0
                }

                if (!timestamp) {
                  timestamp = Math.max(stat.birthtimeMs || 0, stat.mtimeMs || 0)
                }

                list.push({
                  name: file,
                  size: stat.size,
                  time: timestamp,
                  type: isManual ? 'manual' : 'auto',
                })
              } catch { }
            }
          }

          // 按时间倒序排序（从新到旧）
          list.sort((a, b) => b.time - a.time)

          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          })
          res.end(JSON.stringify({
            success: true,
            backupDir,
            autoBackupEnabled: global.lx.config['configBackup.enable'] !== false,
            retentionDays: global.lx.config['configBackup.retentionDays'] || 7,
            list,
          }))
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: err.message }))
        }
        return
      }

      // [配置备份管理 API] 手动立即备份
      if (pathname === '/api/config/backup-now' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: 'Unauthorized' }))
          return
        }

        try {
          if (typeof global.lx.backupConfigNow === 'function') {
            const result = global.lx.backupConfigNow()
            if (result.success) {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: true, filename: result.filename }))
            } else {
              res.writeHead(500, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: result.error || 'Backup failed' }))
            }
          } else {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: 'backupConfigNow is not available' }))
          }
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: err.message }))
        }
        return
      }

      // [配置备份管理 API] 下载指定备份文件
      if (pathname === '/api/config/backups/download' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const fileName = urlObj.searchParams.get('file')
        if (!fileName || !/^config-.*\.js$/.test(fileName) || fileName.includes('/') || fileName.includes('\\')) {
          res.writeHead(400)
          res.end('Invalid file name')
          return
        }

        const backupDir = global.lx.getConfigBackupDir ? global.lx.getConfigBackupDir() : path.join(global.lx.dataPath, 'backups')
        const filePath = path.join(backupDir, fileName)

        if (!fs.existsSync(filePath)) {
          res.writeHead(404)
          res.end('File not found')
          return
        }

        try {
          const content = fs.readFileSync(filePath)
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Content-Disposition': `attachment; filename="${fileName}"`,
            'Content-Length': content.length,
          })
          res.end(content)
        } catch (err: any) {
          res.writeHead(500)
          res.end(err.message)
        }
        return
      }

      // [配置备份管理 API] 删除指定备份文件
      if (pathname.startsWith('/api/config/backups/') && req.method === 'DELETE') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: 'Unauthorized' }))
          return
        }

        const fileName = decodeURIComponent(pathname.replace('/api/config/backups/', '')).trim()
        if (!fileName || !/^config-.*\.js$/.test(fileName) || fileName.includes('/') || fileName.includes('\\')) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: 'Invalid file name' }))
          return
        }

        const backupDir = global.lx.getConfigBackupDir ? global.lx.getConfigBackupDir() : path.join(global.lx.dataPath, 'backups')
        const filePath = path.join(backupDir, fileName)

        if (!fs.existsSync(filePath)) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: 'File not found' }))
          return
        }

        try {
          fs.unlinkSync(filePath)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true }))
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: err.message }))
        }
        return
      }

      // [配置备份管理 API] 从备份文件还原配置
      if (pathname === '/api/config/backups/restore' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: 'Unauthorized' }))
          return
        }

        void readBody(req).then(async body => {
          try {
            const { fileName } = JSON.parse(body)
            if (!fileName || !/^config-.*\.js$/.test(fileName) || fileName.includes('/') || fileName.includes('\\')) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: 'Invalid file name' }))
              return
            }

            const backupDir = global.lx.getConfigBackupDir ? global.lx.getConfigBackupDir() : path.join(global.lx.dataPath, 'backups')
            const filePath = path.join(backupDir, fileName)

            if (!fs.existsSync(filePath)) {
              res.writeHead(404, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: 'Backup file not found' }))
              return
            }

            // 先自动备份一份当前的 config.js 防止回滚失误
            if (typeof global.lx.backupConfigNow === 'function') {
              global.lx.backupConfigNow()
            }

            // 复制备份文件覆盖当前 config.js
            const activeConfigPath = global.lx.configPath || path.join(global.lx.dataPath, 'config.js')
            fs.copyFileSync(filePath, activeConfigPath)

            // 执行服务器热重载数据
            await reloadServerData()

            // 同步 snapshot 目录更新
            if (global.lx.config['snapshot.backupPath'] !== undefined) {
              updateAllUserSnapshotDirs(global.lx.config['snapshot.backupPath'])
            }

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, message: `已成功从 ${fileName} 还原配置并热加载生效！` }))
          } catch (err: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: err.message }))
          }
        })
        return
      }

      // Test Proxy API
      // ==================== 平台账号（用自己的会员账号听歌） ====================

      // 换源能力探测（**普通用户**接口，不要求管理员）：前端换源时据此决定
      // 汽水/酷狗概念版要不要进候选池。只回布尔值，不含任何账号内容。
      if (pathname === '/api/music/account-capabilities' && req.method === 'GET') {
        const username = verifyUserAuth(req)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          success: true,
          data: {
            enabled: musicAccount.isEnabled(),
            sources: musicAccount.getSourceCapabilities(username || undefined),
          },
        }))
        return
      }

      // 播放端失效提示（**普通用户**接口）：只回「哪个平台的账号已失效」，
      // 不带 Cookie/昵称，游客也能看到（提示管理员去更新账号）。
      if (pathname === '/api/music/account-hints' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: { hints: musicAccount.getAccountHints() } }))
        return
      }

      // 全部要求管理员身份：Cookie 是登录凭证，绝不能让普通用户读写。
      if (pathname === '/api/music/accounts' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          success: true,
          data: {
            enabled: musicAccount.isEnabled(),
            priority: musicAccount.isPriority(),
            timeoutMs: global.lx.config['musicAccount.timeoutMs'] ?? 15000,
            allowedUsers: getAllowedUsers(),
            accounts: musicAccount.getAccounts(),
            health: musicAccount.getAccountHealth(),
            healthCheck: musicAccount.getHealthCheckState(),
            checking: musicAccount.isHealthChecking(),
            autoSwitch: global.lx.config['musicAccount.autoSwitch'] || {},
            storePath: musicAccount.getStoreFilePath(),
            // 汽水账号体检：最近一次「只有试听」的判定（只读、不发请求）。
            // 面板上「账号正常」和「只能播 60 秒」是两件事——签名器在线但权益不被认可时，
            // Cookie 校验照样是绿的，用户却听不到整曲，这里把结论透出来。
            sodaEntitlement: extraSources.sodaEntitlementVerdict(),
            // 网易云自动听歌刷等级（默认关，显式开启）：前端设置区回填用
            neteaseListening: musicAccount.getNeteaseListeningConfig(),
            neteaseBenefits: musicAccount.getNeteaseBenefitsConfig(),
            // 网易云账号悬停提示：听歌刷等级 / 每日签到的账本视图（只读，供账号行气泡用）。
            // 数据来自各自账本文件，不发任何外部请求；无记录时对应字段为 null。
            neteaseListeningReport: musicAccount.getNeteaseListeningReport(),
            neteaseListeningState: musicAccount.getNeteaseListeningManualState(),
            neteaseBenefitsReport: musicAccount.getNeteaseBenefitsReport(),
            neteaseBenefitsState: musicAccount.getNeteaseBenefitsManualState(),
            // 酷我免费畅听：配置 + 今日账本（供面板回填，只读、不发领取请求）
            kwFreeMode: musicAccount.getKuwoFreeModeConfig(),
            kwFreeModeReport: musicAccount.getKuwoFreeModeReport(),
            // 酷狗标准版签到：配置 + 资格/账本（供账号悬停气泡）
            kgCheckIn: musicAccount.getKugouStdCheckInConfig(),
            kgCheckInState: await musicAccount.getKugouStdCheckInState(),
            // 酷狗标准版积分档位领奖：配置（供面板设置区回填）
            kgH5Claim: musicAccount.getKugouH5ClaimConfig(),
            // 酷狗标准版福利红卡 2238：配置 + 今日状态（供面板回填/悬停气泡）
            kgRedCard: musicAccount.getKugouStdRedCardConfig(),
            kgRedCardState: await musicAccount.getKugouStdRedCardState(),
            // 咪咕日常任务：配置 + 四组窗口（供面板设置区回填）
            mgDailyTask: {
              enabled: musicAccount.getDailyTaskConfig().enabled,
              noonWindowStart: global.lx.config['musicAccount.mg.dailyTask.noonWindowStart'] ?? '12:10',
              noonWindowEnd: global.lx.config['musicAccount.mg.dailyTask.noonWindowEnd'] ?? '12:50',
              nightWindowStart: global.lx.config['musicAccount.mg.dailyTask.nightWindowStart'] ?? '22:10',
              nightWindowEnd: global.lx.config['musicAccount.mg.dailyTask.nightWindowEnd'] ?? '22:50',
              freeWindowStart: global.lx.config['musicAccount.mg.dailyTask.freeWindowStart'] ?? '09:00',
              freeWindowEnd: global.lx.config['musicAccount.mg.dailyTask.freeWindowEnd'] ?? '20:00',
              catchupWindowStart: global.lx.config['musicAccount.mg.dailyTask.catchupWindowStart'] ?? '21:00',
              catchupWindowEnd: global.lx.config['musicAccount.mg.dailyTask.catchupWindowEnd'] ?? '21:30',
            },
            // 咪咕 AI豆兑换：配置 + 攒豆/账本（供账号悬停气泡）
            mgAiBean: musicAccount.getMiguAiBeanConfig(),
            mgPipe: musicAccount.getMiguPipeStatus(),
            mgAiBeanState: await musicAccount.getMiguAiBeanState(),
            // 播放层听歌时长上报（一期 wy）：面板回填 + 当天计数
            playbackReport: { ...musicAccount.getPlaybackReportConfig(), txKeepaliveHours: musicAccount.getQqKeepaliveIntervalHours() },
            playbackReportSummary: musicAccount.getPlaybackReportSummary(),
            // QQ 音乐 App 长期凭证状态（脱敏，不发请求）
            qqAppSession: musicAccount.getQqAppSessionStatus(),
          },
        }))
        return
      }

      // QQ 音乐 App 长期凭证：导入 / 删除（与取链 Cookie 完全解耦，绝不影响取链）
      if (pathname === '/api/music/accounts/qq-app-session' && (req.method === 'POST' || req.method === 'DELETE')) {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        if (req.method === 'DELETE') {
          const u = new URL(req.url || '', 'http://localhost')
          const r = musicAccount.clearQqAppSession(u.searchParams.get('itemId') || undefined)
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ success: r.success, data: musicAccount.getQqAppSessionStatus() }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const parsed = JSON.parse(body || '{}')
            const result = await musicAccount.importQqAppSession(parsed || {})
            res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            res.end(JSON.stringify({ success: result.success, data: result, message: result.error }))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: e?.message || String(e) }))
          }
        })
        return
      }

      // 设置（或清空）某平台 Cookie
      if (pathname === '/api/music/accounts' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const parsed = JSON.parse(body)
            const { platform, cookie, itemId, label, primary, append } = parsed
            // 记一条「请求到达」日志：用户反馈「同步了但后台没有」时，
            // 先看日志区分「插件根本没送到」和「送到了但平台/字段不对」
            console.log(`[平台账号] 收到保存请求：platform=${platform || '(空)'}，${String(cookie || '').length} 字符`
              + `${append ? '，显式追加新账号' : itemId ? `，更新账号 ${itemId}` : '，按 Cookie 身份自动认号'}`)
            // 用户粘进来的可能是 Cookie 头 / cURL / Netscape 文件 / JSON，
            // 统一在保存时归一化，避免「填了却播不了」
            const result = await musicAccount.saveAccount(String(platform || ''), String(cookie || ''), {
              itemId: itemId ? String(itemId) : undefined,
              label: label !== undefined ? String(label) : undefined,
              primary: primary === undefined ? undefined : !!primary,
              append: !!append,
            })
            if (!result.success) {
              console.log(`[平台账号] 保存被拒：${result.error || '未知原因'}`)
            }
            res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
          } catch (e: any) {
            console.log(`[平台账号] 保存异常：${e?.message || e}`)
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // 删除某平台账号：带 itemId 只删这一个，不带则清空该平台全部账号
      if (pathname === '/api/music/accounts' && req.method === 'DELETE') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const { platform, itemId } = JSON.parse(body || '{}')
            const result = itemId
              ? musicAccount.removeAccountItem(String(platform || ''), String(itemId))
              : musicAccount.removeAccount(String(platform || ''))
            console.log(`[平台账号] 删除 ${platform}${itemId ? ` 的账号 ${itemId}` : ' 全部账号'}：${result.success ? '成功' : result.error}`)
            res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // 设为主账号：取链只走主账号，其余账号只参与领 VIP
      if (pathname === '/api/music/accounts/primary' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const { platform, itemId } = JSON.parse(body || '{}')
            const result = musicAccount.setPrimaryAccount(String(platform || ''), String(itemId || ''))
            if (result.success) console.log(`[平台账号] ${platform} 主账号已切换为 ${itemId}`)
            res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // 改账号备注名（多账号时靠它区分「小号 A / 家人的号」）
      if (pathname === '/api/music/accounts/label' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const { platform, itemId, label } = JSON.parse(body || '{}')
            const result = musicAccount.renameAccount(
              String(platform || ''),
              String(itemId || ''),
              String(label ?? ''),
            )
            if (result.success) console.log(`[平台账号] ${platform} 账号 ${itemId} 备注改为「${String(label ?? '').slice(0, 32)}」`)
            res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // 验证某平台 Cookie（探测登录态与会员状态）
      if (pathname === '/api/music/accounts/verify' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const { platform, itemId } = JSON.parse(body)
            const info = await musicAccount.verifyAccount(String(platform || ''), itemId ? String(itemId) : undefined)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data: info }))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // 账号健康度汇总（只读、不发外部请求）：前端用来在列表顶部挂一条失效提示
      if (pathname === '/api/music/accounts/health' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: musicAccount.getAccountHealth() }))
        return
      }

      // 手动触发一次全量巡检（会真的去各家接口确认登录态）。
      // 走 manual 节奏：定时巡检是 1~60 秒随机间隔，但用户在这里等结果，压到秒级。
      if (pathname === '/api/music/accounts/check' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        // 异步执行：手动巡检的账号间隔已放宽到 5~60 秒（用户 2026-10-30 要求，
        // 为的是不让平台侧看起来像脚本），一轮十几个号要几分钟。
        // 挂在一个长连接上等，浏览器和反代都会先超时断开，用户只看到「失败」。
        // 改成：立刻返回「已开始」，前端轮询 /api/music/accounts 看每个账号的校验时间更新。
        if (musicAccount.isHealthChecking()) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: { started: false, running: true, message: '已有一轮巡检在进行' } }))
          return
        }
        res.writeHead(202, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: { started: true, running: true, message: '巡检已在后台开始，页面会自动刷新' } }))
        void musicAccount.runAccountHealthCheck({ force: true, manual: true })
          .then(data => console.log(`[平台账号] 手动巡检完成：已查 ${data.checked} 个账号`))
          .catch((e: any) => console.log(`[平台账号] 手动巡检出错（忽略）：${e?.message || String(e)}`))
        return
      }

      // 抓取引导：把平台定义里的域名/步骤/收益下发给前端，前端不内置平台清单，避免两处维护
      if (pathname === '/api/music/accounts/guide' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const plat = new URL(req.url || '', 'http://localhost').searchParams.get('platform') || ''
        const info = musicAccount.getPlatform(String(plat))
        if (!info) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: `不支持的平台：${plat}` }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          success: true,
          data: {
            ...info,
            // 支持扫码的平台，引导里先提一句「扫码更快」，避免用户上来就去 F12 抄 Cookie
            guide: info.qrLogins?.length
              ? [
                `这个平台支持扫码登录：直接点「${info.qrLogins.map(q => q.label).join(' / ')}」用手机扫一下就完成，不需要手工复制 Cookie。下面是手工填写的方式：`,
                ...info.guide,
              ]
              : info.guide,
          },
        }))
        return
      }

      // 浏览器扩展包：每次请求按 public/ext/cookie-sync 的当前内容现打 zip，
      // 源码改了立刻生效，不会出现「下载到的扩展和服务器版本不一致」
      if (pathname === '/api/music/accounts/extension.zip' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        try {
          const buf = musicAccount.buildExtensionZip()
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': 'attachment; filename="lx-cookie-sync.zip"',
            'Content-Length': buf.length,
            'Cache-Control': 'no-store',
          })
          res.end(buf)
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
        }
        return
      }

      // 更新账号功能开关
      if (pathname === '/api/music/accounts/config' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const patch = JSON.parse(body || '{}')
            if (typeof patch.enabled === 'boolean') global.lx.config['musicAccount.enabled'] = patch.enabled
            if (typeof patch.priority === 'boolean') global.lx.config['musicAccount.priority'] = patch.priority
            if (patch.allowedUsers !== undefined) {
              // 使用权限名单：只收字符串，修剪去重；空数组=恢复「所有人可用」
              if (!Array.isArray(patch.allowedUsers)) throw new Error('allowedUsers 必须是字符串数组')
              const allowedList: string[] = (patch.allowedUsers as unknown[])
                .filter((u): u is string => typeof u === 'string' && !!u.trim())
                .map((u) => u.trim())
              global.lx.config['musicAccount.allowedUsers'] = [...new Set(allowedList)]
            }
            if (typeof patch.timeoutMs === 'number' && patch.timeoutMs >= 3000) {
              global.lx.config['musicAccount.timeoutMs'] = patch.timeoutMs
            }
            // 主号失效自动切换：按平台存 map（默认空 = 全部关闭）。
            // 这是唯一会「自己动账号」的开关，所以必须显式勾选才生效。
            if (patch.autoSwitch && typeof patch.autoSwitch === 'object' && !Array.isArray(patch.autoSwitch)) {
              const prev = global.lx.config['musicAccount.autoSwitch']
              const map: Record<string, boolean> = (prev && typeof prev === 'object') ? { ...(prev as Record<string, boolean>) } : {}
              for (const [pid, on] of Object.entries(patch.autoSwitch as Record<string, unknown>)) {
                if (!musicAccount.getPlatform(pid)) continue
                if (on === true) map[pid] = true
                else delete map[pid]
              }
              global.lx.config['musicAccount.autoSwitch'] = map
            }
            // 巡检节奏：定点小时 + 最小间隔（改完立刻重排，不必重启）
            let healthDirty = false
            if (typeof patch.healthCheckEnabled === 'boolean') {
              global.lx.config['musicAccount.healthCheckEnabled'] = patch.healthCheckEnabled
              healthDirty = true
            }
            if (typeof patch.checkHours === 'number' && Number.isFinite(patch.checkHours)) {
              global.lx.config['musicAccount.checkHours'] = Math.min(24 * 7, Math.max(1, Math.round(patch.checkHours)))
              healthDirty = true
            }
            if (typeof patch.checkHour === 'number' && Number.isFinite(patch.checkHour)) {
              global.lx.config['musicAccount.checkHour'] = Math.min(23, Math.max(0, Math.floor(patch.checkHour)))
              healthDirty = true
            }
            if (healthDirty) musicAccount.rescheduleAccountHealthCheck()
            // 酷狗概念版自动领 VIP：改完立刻重排定时器（否则用户改了开始时间得重启才生效）
            let kgliteDirty = false
            if (typeof patch.kgliteAutoClaim === 'boolean') {
              global.lx.config['musicAccount.kglite.autoClaim'] = patch.kgliteAutoClaim
              kgliteDirty = true
            }
            if (typeof patch.kgliteStartHour === 'number' && Number.isFinite(patch.kgliteStartHour)) {
              global.lx.config['musicAccount.kglite.startHour'] = Math.min(23, Math.max(0, Math.floor(patch.kgliteStartHour)))
              kgliteDirty = true
            }
            if (typeof patch.kgliteGapMinSeconds === 'number' && Number.isFinite(patch.kgliteGapMinSeconds)) {
              global.lx.config['musicAccount.kglite.gapMinSeconds'] = Math.min(3600, Math.max(5, Math.floor(patch.kgliteGapMinSeconds)))
            }
            if (typeof patch.kgliteGapMaxSeconds === 'number' && Number.isFinite(patch.kgliteGapMaxSeconds)) {
              global.lx.config['musicAccount.kglite.gapMaxSeconds'] = Math.min(3600, Math.max(5, Math.floor(patch.kgliteGapMaxSeconds)))
            }
            // 用户可能把「最短」填得比「最长」还大，落库前自己纠正，别指望前端保证顺序
            {
              const lo = Number(global.lx.config['musicAccount.kglite.gapMinSeconds'])
              const hi = Number(global.lx.config['musicAccount.kglite.gapMaxSeconds'])
              if (Number.isFinite(lo) && Number.isFinite(hi) && lo > hi) {
                global.lx.config['musicAccount.kglite.gapMinSeconds'] = hi
                global.lx.config['musicAccount.kglite.gapMaxSeconds'] = lo
              }
            }
            if (typeof patch.kgliteMinRemainHours === 'number' && Number.isFinite(patch.kgliteMinRemainHours)) {
              global.lx.config['musicAccount.kglite.minRemainHours'] = Math.min(720, Math.max(0, Math.floor(patch.kgliteMinRemainHours)))
            }
            // 酷我免费畅听：enabled / lane / mode / dailyMax / minGapSeconds / targetHours / startHour
            let kwFreeDirty = false
            if (typeof patch.kwFreeModeEnabled === 'boolean') {
              global.lx.config['musicAccount.kw.freeMode.enabled'] = patch.kwFreeModeEnabled
              kwFreeDirty = true
            }
            if (typeof patch.kwFreeModeLane === 'string') {
              const l = patch.kwFreeModeLane.toLowerCase()
              global.lx.config['musicAccount.kw.freeMode.lane'] = (l === 'cyp' || l === 'music') ? l : 'freemium'
            }
            if (patch.kwFreeModeLanes && typeof patch.kwFreeModeLanes === 'object' && !Array.isArray(patch.kwFreeModeLanes)) {
              const prev = global.lx.config['musicAccount.kw.freeMode.lanes'] || {}
              const next: Record<string, boolean> = { ...prev }
              for (const lane of ['freemium', 'cyp', 'music']) {
                if (typeof patch.kwFreeModeLanes[lane] === 'boolean') next[lane] = patch.kwFreeModeLanes[lane]
              }
              global.lx.config['musicAccount.kw.freeMode.lanes'] = next
            }
            if (typeof patch.kwFreeModeMode === 'string') {
              const m = patch.kwFreeModeMode.toLowerCase()
              global.lx.config['musicAccount.kw.freeMode.mode'] = (m === 'schedule' || m === 'both') ? m : 'ondemand'
              kwFreeDirty = true
            }
            if (typeof patch.kwFreeModeDailyMax === 'number' && Number.isFinite(patch.kwFreeModeDailyMax)) {
              global.lx.config['musicAccount.kw.freeMode.dailyMax'] = Math.min(99, Math.max(0, Math.floor(patch.kwFreeModeDailyMax)))
            }
            if (typeof patch.kwFreeModeMinGapSeconds === 'number' && Number.isFinite(patch.kwFreeModeMinGapSeconds)) {
              global.lx.config['musicAccount.kw.freeMode.minGapSeconds'] = Math.min(3600, Math.max(5, Math.floor(patch.kwFreeModeMinGapSeconds)))
            }
            if (typeof patch.kwFreeModeTargetHours === 'number' && Number.isFinite(patch.kwFreeModeTargetHours)) {
              global.lx.config['musicAccount.kw.freeMode.targetHours'] = Math.min(720, Math.max(0, Math.floor(patch.kwFreeModeTargetHours)))
            }
            if (typeof patch.kwFreeModeMinRemainHours === 'number' && Number.isFinite(patch.kwFreeModeMinRemainHours)) {
              global.lx.config['musicAccount.kw.freeMode.minRemainHours'] = Math.min(720, Math.max(0, Math.floor(patch.kwFreeModeMinRemainHours)))
            }
            if (typeof patch.kwFreeModeStartHour === 'number' && Number.isFinite(patch.kwFreeModeStartHour)) {
              global.lx.config['musicAccount.kw.freeMode.startHour'] = Math.min(23, Math.max(0, Math.floor(patch.kwFreeModeStartHour)))
              kwFreeDirty = true
            }
            if (typeof patch.kwFreeModeStartJitterMaxSeconds === 'number' && Number.isFinite(patch.kwFreeModeStartJitterMaxSeconds)) {
              global.lx.config['musicAccount.kw.freeMode.startJitterMaxSeconds'] = Math.min(3600, Math.max(0, Math.floor(patch.kwFreeModeStartJitterMaxSeconds)))
              kwFreeDirty = true
            }
            if (typeof patch.kwFreeModeClaimsPerRun === 'number' && Number.isFinite(patch.kwFreeModeClaimsPerRun)) {
              global.lx.config['musicAccount.kw.freeMode.claimsPerRun'] = Math.min(20, Math.max(1, Math.floor(patch.kwFreeModeClaimsPerRun)))
            }
            if (typeof patch.kwFreeModeAccountGapMinSeconds === 'number' && Number.isFinite(patch.kwFreeModeAccountGapMinSeconds)) {
              global.lx.config['musicAccount.kw.freeMode.accountGapMinSeconds'] = Math.min(3600, Math.max(5, Math.floor(patch.kwFreeModeAccountGapMinSeconds)))
            }
            if (typeof patch.kwFreeModeAccountGapMaxSeconds === 'number' && Number.isFinite(patch.kwFreeModeAccountGapMaxSeconds)) {
              global.lx.config['musicAccount.kw.freeMode.accountGapMaxSeconds'] = Math.min(3600, Math.max(5, Math.floor(patch.kwFreeModeAccountGapMaxSeconds)))
            }
            if (kwFreeDirty) musicAccount.rescheduleKuwoFreeMode()

            // 咪咕 AI豆自动兑换：开关 / 阈值 / 间隔 / 起跑时间 / 多号错峰，改完立即重排
            let mgAiBeanDirty = false
            if (typeof patch.mgAiBeanEnabled === 'boolean') {
              global.lx.config['musicAccount.mg.aiBean.enabled'] = patch.mgAiBeanEnabled
              mgAiBeanDirty = true
            }
            if (typeof patch.mgAiBeanMinBeans === 'number' && Number.isFinite(patch.mgAiBeanMinBeans)) {
              global.lx.config['musicAccount.mg.aiBean.minBeans'] = Math.min(100, Math.max(1, Math.floor(patch.mgAiBeanMinBeans)))
            }
            if (typeof patch.mgAiBeanAheadHours === 'number' && Number.isFinite(patch.mgAiBeanAheadHours)) {
              global.lx.config['musicAccount.mg.aiBean.aheadHours'] = Math.min(720, Math.max(0, Math.floor(patch.mgAiBeanAheadHours)))
            }
            if (typeof patch.mgAiBeanMinGapSeconds === 'number' && Number.isFinite(patch.mgAiBeanMinGapSeconds)) {
              global.lx.config['musicAccount.mg.aiBean.minGapSeconds'] = Math.min(3600, Math.max(30, Math.floor(patch.mgAiBeanMinGapSeconds)))
            }
            if (typeof patch.mgAiBeanStartHour === 'number' && Number.isFinite(patch.mgAiBeanStartHour)) {
              global.lx.config['musicAccount.mg.aiBean.startHour'] = Math.min(23, Math.max(0, Math.floor(patch.mgAiBeanStartHour)))
              mgAiBeanDirty = true
            }
            if (typeof patch.mgAiBeanAccountGapMinSeconds === 'number' && Number.isFinite(patch.mgAiBeanAccountGapMinSeconds)) {
              global.lx.config['musicAccount.mg.aiBean.accountGapMinSeconds'] = Math.min(3600, Math.max(5, Math.floor(patch.mgAiBeanAccountGapMinSeconds)))
            }
            if (typeof patch.mgAiBeanAccountGapMaxSeconds === 'number' && Number.isFinite(patch.mgAiBeanAccountGapMaxSeconds)) {
              global.lx.config['musicAccount.mg.aiBean.accountGapMaxSeconds'] = Math.min(3600, Math.max(5, Math.floor(patch.mgAiBeanAccountGapMaxSeconds)))
            }
            if (mgAiBeanDirty) musicAccount.rescheduleMiguAiBean()

            // 酷狗标准版签到：enabled / minRemainHours / minGapSeconds / startHour，改完立即重排
            let kgCheckInDirty = false
            if (typeof patch.kgCheckInEnabled === 'boolean') {
              global.lx.config['musicAccount.kg.checkIn.enabled'] = patch.kgCheckInEnabled
              kgCheckInDirty = true
            }
            if (typeof patch.kgCheckInMinRemainHours === 'number' && Number.isFinite(patch.kgCheckInMinRemainHours)) {
              global.lx.config['musicAccount.kg.checkIn.minRemainHours'] = Math.min(720, Math.max(0, Math.floor(patch.kgCheckInMinRemainHours)))
            }
            if (typeof patch.kgCheckInMinGapSeconds === 'number' && Number.isFinite(patch.kgCheckInMinGapSeconds)) {
              global.lx.config['musicAccount.kg.checkIn.minGapSeconds'] = Math.min(3600, Math.max(30, Math.floor(patch.kgCheckInMinGapSeconds)))
            }
            if (typeof patch.kgCheckInStartHour === 'number' && Number.isFinite(patch.kgCheckInStartHour)) {
              global.lx.config['musicAccount.kg.checkIn.startHour'] = Math.min(23, Math.max(0, Math.floor(patch.kgCheckInStartHour)))
              kgCheckInDirty = true
            }
            if (kgCheckInDirty) musicAccount.rescheduleKugouStdCheckIn()

            // 酷狗标准版积分档位领奖（h5_act_claim）：enabled / minGapSeconds / maxLevelsPerRun，改完立即重排
            let kgH5ClaimDirty = false
            if (typeof patch.kgH5ClaimEnabled === 'boolean') {
              global.lx.config['musicAccount.kg.h5Claim.enabled'] = patch.kgH5ClaimEnabled
              kgH5ClaimDirty = true
            }
            if (typeof patch.kgH5ClaimMinGapSeconds === 'number' && Number.isFinite(patch.kgH5ClaimMinGapSeconds)) {
              global.lx.config['musicAccount.kg.h5Claim.minGapSeconds'] = Math.min(3600, Math.max(30, Math.floor(patch.kgH5ClaimMinGapSeconds)))
            }
            if (typeof patch.kgH5ClaimMaxLevelsPerRun === 'number' && Number.isFinite(patch.kgH5ClaimMaxLevelsPerRun)) {
              global.lx.config['musicAccount.kg.h5Claim.maxLevelsPerRun'] = Math.min(12, Math.max(1, Math.floor(patch.kgH5ClaimMaxLevelsPerRun)))
            }
            if (kgH5ClaimDirty) musicAccount.rescheduleKugouStdH5Claim()

            // 酷狗标准版福利红卡 2238：enabled / startHour / accountGap / submitInterval，改完立即重排
            let kgRedCardDirty = false
            if (typeof patch.kgRedCardEnabled === 'boolean') {
              global.lx.config['musicAccount.kg.redCard.enabled'] = patch.kgRedCardEnabled
              kgRedCardDirty = true
            }
            if (typeof patch.kgRedCardStartHour === 'number' && Number.isFinite(patch.kgRedCardStartHour)) {
              global.lx.config['musicAccount.kg.redCard.startHour'] = Math.min(23, Math.max(0, Math.floor(patch.kgRedCardStartHour)))
              kgRedCardDirty = true
            }
            if (typeof patch.kgRedCardAccountGapMinSeconds === 'number' && Number.isFinite(patch.kgRedCardAccountGapMinSeconds)) {
              global.lx.config['musicAccount.kg.redCard.accountGapMinSeconds'] = Math.min(3600, Math.max(5, Math.floor(patch.kgRedCardAccountGapMinSeconds)))
            }
            if (typeof patch.kgRedCardAccountGapMaxSeconds === 'number' && Number.isFinite(patch.kgRedCardAccountGapMaxSeconds)) {
              global.lx.config['musicAccount.kg.redCard.accountGapMaxSeconds'] = Math.min(7200, Math.max(5, Math.floor(patch.kgRedCardAccountGapMaxSeconds)))
            }
            if (typeof patch.kgRedCardSubmitIntervalSec === 'number' && Number.isFinite(patch.kgRedCardSubmitIntervalSec)) {
              global.lx.config['musicAccount.kg.redCard.submitIntervalSec'] = Math.min(60, Math.max(3, Math.floor(patch.kgRedCardSubmitIntervalSec)))
            }
            if (kgRedCardDirty) musicAccount.rescheduleKugouStdRedCard()

            // 咪咕日常任务（dailyTask）：开关 + 四组窗口（noon/night 打卡窗、free/catchup 补试窗），改完立即重排
            let mgDailyTaskDirty = false
            if (typeof patch.mgDailyTaskEnabled === 'boolean') {
              global.lx.config['musicAccount.mg.dailyTask.enabled'] = patch.mgDailyTaskEnabled
              mgDailyTaskDirty = true
            }
            const winPairs: Array<[keyof typeof patch, string]> = [
              ['mgDailyTaskNoonWindowStart', 'musicAccount.mg.dailyTask.noonWindowStart'],
              ['mgDailyTaskNoonWindowEnd', 'musicAccount.mg.dailyTask.noonWindowEnd'],
              ['mgDailyTaskNightWindowStart', 'musicAccount.mg.dailyTask.nightWindowStart'],
              ['mgDailyTaskNightWindowEnd', 'musicAccount.mg.dailyTask.nightWindowEnd'],
              ['mgDailyTaskFreeWindowStart', 'musicAccount.mg.dailyTask.freeWindowStart'],
              ['mgDailyTaskFreeWindowEnd', 'musicAccount.mg.dailyTask.freeWindowEnd'],
              ['mgDailyTaskCatchupWindowStart', 'musicAccount.mg.dailyTask.catchupWindowStart'],
              ['mgDailyTaskCatchupWindowEnd', 'musicAccount.mg.dailyTask.catchupWindowEnd'],
            ]
            for (const [pk, ck] of winPairs) {
              const v = patch[pk]
              if (typeof v === 'string' && /^\d{1,2}:\d{2}$/.test(v.trim())) {
                ;(global.lx.config as any)[ck] = v.trim()
                mgDailyTaskDirty = true
              }
            }
            if (mgDailyTaskDirty) musicAccount.rescheduleDailyTask()

            // 咪咕每日任务流水线：独立开关 + 可手动修改时间窗口（留空表示跟随主阶段），改完立即重排
            let mgPipeDirty = false
            const pipeBoolMap: Array<[string, string]> = [
              ['mgPipeEnabled', 'musicAccount.mg.pipe.enabled'],
              ['mgPipeNightMainEnabled', 'musicAccount.mg.pipe.nightMainEnabled'],
              ['mgPipeGfSongEnabled', 'musicAccount.mg.pipe.gfSongEnabled'],
              ['mgPipeGfVideoEnabled', 'musicAccount.mg.pipe.gfVideoEnabled'],
              ['mgPipeQsqEnabled', 'musicAccount.mg.pipe.qsqEnabled'],
              ['mgPipeCommentEnabled', 'musicAccount.mg.pipe.commentEnabled'],
              ['mgPipeSignEnabled', 'musicAccount.mg.pipe.signEnabled'],
              ['mgPipeMorningCatchupEnabled', 'musicAccount.mg.pipe.morningCatchupEnabled'],
              ['mgPipeSongCatchupEnabled', 'musicAccount.mg.pipe.songCatchupEnabled'],
              ['mgPipeRedeemEnabled', 'musicAccount.mg.pipe.redeemEnabled'],
              ['mgPipeEveningClaimEnabled', 'musicAccount.mg.pipe.eveningClaimEnabled'],
            ]
            for (const [pk, ck] of pipeBoolMap) {
              if (typeof patch[pk] === 'boolean') { ;(global.lx.config as any)[ck] = patch[pk]; mgPipeDirty = true }
            }
            const pipeWinMap: Array<[string, string]> = [
              ['mgPipeNightMainWindowStart', 'musicAccount.mg.pipe.nightMainWindowStart'],
              ['mgPipeNightMainWindowEnd', 'musicAccount.mg.pipe.nightMainWindowEnd'],
              ['mgPipeGfVideoWindowStart', 'musicAccount.mg.pipe.gfVideoWindowStart'],
              ['mgPipeGfVideoWindowEnd', 'musicAccount.mg.pipe.gfVideoWindowEnd'],
              ['mgPipeDailyWindowStart', 'musicAccount.mg.pipe.dailyWindowStart'],
              ['mgPipeDailyWindowEnd', 'musicAccount.mg.pipe.dailyWindowEnd'],
              ['mgPipeSignWindowStart', 'musicAccount.mg.pipe.signWindowStart'],
              ['mgPipeSignWindowEnd', 'musicAccount.mg.pipe.signWindowEnd'],
              ['mgPipeMorningCatchupFallbackTime', 'musicAccount.mg.pipe.morningCatchupFallbackTime'],
              ['mgPipeEveningClaimWindowStart', 'musicAccount.mg.pipe.eveningClaimWindowStart'],
              ['mgPipeEveningClaimWindowEnd', 'musicAccount.mg.pipe.eveningClaimWindowEnd'],
            ]
            for (const [pk, ck] of pipeWinMap) {
              const v = patch[pk]
              if (typeof v === 'string') {
                const t = v.trim()
                if (t === '' || /^\d{1,2}:\d{2}$/.test(t)) { ;(global.lx.config as any)[ck] = t; mgPipeDirty = true }
              }
            }
            if (typeof patch.mgPipeQlPassword === 'string' && patch.mgPipeQlPassword.trim()) {
              global.lx.config['musicAccount.mg.pipe.qlPassword'] = patch.mgPipeQlPassword.trim()
            }
            if (mgPipeDirty) musicAccount.rescheduleMiguPipe()

            // 播放层听歌时长上报（一期 wy）：总开关 + 阈值
            if (typeof patch.playbackReportEnabled === 'boolean') {
              global.lx.config['musicAccount.playbackReport.enabled'] = patch.playbackReportEnabled
            }
            if (typeof patch.playbackReportMinSeconds === 'number' && Number.isFinite(patch.playbackReportMinSeconds)) {
              global.lx.config['musicAccount.playbackReport.minSeconds'] = Math.min(600, Math.max(5, Math.floor(patch.playbackReportMinSeconds)))
            }
            // 分平台开关（只含已接通上报的平台）：与总闸一样可就地开关，未提到的平台保持原值
            if (patch.playbackReportSources && typeof patch.playbackReportSources === 'object' && !Array.isArray(patch.playbackReportSources)) {
              global.lx.config['musicAccount.playbackReport.sources'] = musicAccount.mergePlaybackReportSources(
                patch.playbackReportSources,
                global.lx.config['musicAccount.playbackReport.sources'],
              )
            }
            if (typeof patch.kgliteRounds === 'number' && Number.isFinite(patch.kgliteRounds)) {
              global.lx.config['musicAccount.kglite.rounds'] = Math.min(24, Math.max(1, Math.floor(patch.kgliteRounds)))
              kgliteDirty = true
            }

            // 登录态续期：开关与天数区间。改完立即重排（否则要等下次重启才生效）
            let refreshDirty = false
            if (typeof patch.kgliteTokenRefresh === 'boolean') {
              global.lx.config['musicAccount.kglite.tokenRefresh'] = patch.kgliteTokenRefresh
              refreshDirty = true
            }
            if (typeof patch.kgliteTokenRefreshMinDays === 'number' && Number.isFinite(patch.kgliteTokenRefreshMinDays)) {
              global.lx.config['musicAccount.kglite.tokenRefreshMinDays'] = Math.min(30, Math.max(1, patch.kgliteTokenRefreshMinDays))
              refreshDirty = true
            }
            if (typeof patch.kgliteTokenRefreshMaxDays === 'number' && Number.isFinite(patch.kgliteTokenRefreshMaxDays)) {
              global.lx.config['musicAccount.kglite.tokenRefreshMaxDays'] = Math.min(60, Math.max(1, patch.kgliteTokenRefreshMaxDays))
              refreshDirty = true
            }
            {
              const lo = Number(global.lx.config['musicAccount.kglite.tokenRefreshMinDays'])
              const hi = Number(global.lx.config['musicAccount.kglite.tokenRefreshMaxDays'])
              if (Number.isFinite(lo) && Number.isFinite(hi) && lo > hi) {
                global.lx.config['musicAccount.kglite.tokenRefreshMinDays'] = hi
                global.lx.config['musicAccount.kglite.tokenRefreshMaxDays'] = lo
              }
            }
            if (typeof patch.qqKeepaliveHours === 'number' && Number.isFinite(patch.qqKeepaliveHours)) {
              global.lx.config['musicAccount.tx.keepaliveHours'] = Math.min(720, Math.max(1, Math.round(patch.qqKeepaliveHours)))
              musicAccount.rescheduleAccountKeepalive()
            }
            if (refreshDirty) musicAccount.rescheduleKugouLiteTokenRefresh()
            if (kgliteDirty) musicAccount.rescheduleKugouLiteVipAutoClaim()
            // 网易云每日签到领奖：开关/开始时间/账号间隔，改完立即重排
            let neteaseBenefitsDirty = false
            if (typeof patch.neteaseBenefitsEnabled === 'boolean') {
              global.lx.config['musicAccount.netease.benefitsEnabled'] = patch.neteaseBenefitsEnabled
              neteaseBenefitsDirty = true
            }
            if (typeof patch.neteaseBenefitsStartHour === 'number' && Number.isFinite(patch.neteaseBenefitsStartHour)) {
              global.lx.config['musicAccount.netease.startHour'] = Math.min(23, Math.max(0, Math.floor(patch.neteaseBenefitsStartHour)))
              neteaseBenefitsDirty = true
            }
            if (typeof patch.neteaseBenefitsGapMin === 'number' && Number.isFinite(patch.neteaseBenefitsGapMin)) {
              global.lx.config['musicAccount.netease.gapMinSeconds'] = Math.min(3600, Math.max(5, Math.floor(patch.neteaseBenefitsGapMin)))
              neteaseBenefitsDirty = true
            }
            if (typeof patch.neteaseBenefitsGapMax === 'number' && Number.isFinite(patch.neteaseBenefitsGapMax)) {
              global.lx.config['musicAccount.netease.gapMaxSeconds'] = Math.min(3600, Math.max(5, Math.floor(patch.neteaseBenefitsGapMax)))
              neteaseBenefitsDirty = true
            }
            if (typeof patch.neteaseYunbeiListenEnabled === 'boolean') {
              global.lx.config['musicAccount.netease.yunbeiListenEnabled'] = patch.neteaseYunbeiListenEnabled
            }
            if (typeof patch.neteaseVipHeartEnabled === 'boolean') {
              global.lx.config['musicAccount.netease.vipHeartEnabled'] = patch.neteaseVipHeartEnabled
            }
            {
              const nLo = Number(global.lx.config['musicAccount.netease.gapMinSeconds'])
              const nHi = Number(global.lx.config['musicAccount.netease.gapMaxSeconds'])
              if (Number.isFinite(nLo) && Number.isFinite(nHi) && nLo > nHi) global.lx.config['musicAccount.netease.gapMinSeconds'] = nHi
            }
            if (neteaseBenefitsDirty) musicAccount.rescheduleNeteaseBenefits()
            // 网易云自动听歌刷等级：开关/开始时间/首数/时长/间隔/歌单/复查等待
            let neteaseListeningDirty = false
            if (typeof patch.neteaseListeningEnabled === 'boolean') {
              global.lx.config['musicAccount.netease.listeningEnabled'] = patch.neteaseListeningEnabled
              neteaseListeningDirty = true
            }
            if (typeof patch.neteaseListeningStartHour === 'number' && Number.isFinite(patch.neteaseListeningStartHour)) {
              global.lx.config['musicAccount.netease.listeningStartHour'] = Math.min(23, Math.max(0, Math.floor(patch.neteaseListeningStartHour)))
              neteaseListeningDirty = true
            }
            if (typeof patch.neteaseListeningDailyTarget === 'number' && Number.isFinite(patch.neteaseListeningDailyTarget)) {
              global.lx.config['musicAccount.netease.listeningDailyTarget'] = Math.min(100, Math.max(1, Math.floor(patch.neteaseListeningDailyTarget)))
              neteaseListeningDirty = true
            }
            if (typeof patch.neteaseListeningPlaySeconds === 'number' && Number.isFinite(patch.neteaseListeningPlaySeconds)) {
              global.lx.config['musicAccount.netease.listeningPlaySeconds'] = Math.min(600, Math.max(30, Math.floor(patch.neteaseListeningPlaySeconds)))
              neteaseListeningDirty = true
            }
            if (typeof patch.neteaseListeningPlayMin === 'number' && Number.isFinite(patch.neteaseListeningPlayMin)) {
              global.lx.config['musicAccount.netease.listeningPlayMinSeconds'] = Math.min(600, Math.max(30, Math.floor(patch.neteaseListeningPlayMin)))
              neteaseListeningDirty = true
            }
            if (typeof patch.neteaseListeningPlayMax === 'number' && Number.isFinite(patch.neteaseListeningPlayMax)) {
              global.lx.config['musicAccount.netease.listeningPlayMaxSeconds'] = Math.min(600, Math.max(30, Math.floor(patch.neteaseListeningPlayMax)))
              neteaseListeningDirty = true
            }
            {
              const pLo = Number(global.lx.config['musicAccount.netease.listeningPlayMinSeconds'])
              const pHi = Number(global.lx.config['musicAccount.netease.listeningPlayMaxSeconds'])
              if (Number.isFinite(pLo) && Number.isFinite(pHi) && pLo > pHi) global.lx.config['musicAccount.netease.listeningPlayMaxSeconds'] = pLo
            }
            if (typeof patch.neteaseListeningGapMin === 'number' && Number.isFinite(patch.neteaseListeningGapMin)) {
              global.lx.config['musicAccount.netease.listeningGapMinSeconds'] = Math.min(3600, Math.max(5, Math.floor(patch.neteaseListeningGapMin)))
              neteaseListeningDirty = true
            }
            if (typeof patch.neteaseListeningGapMax === 'number' && Number.isFinite(patch.neteaseListeningGapMax)) {
              global.lx.config['musicAccount.netease.listeningGapMaxSeconds'] = Math.min(3600, Math.max(5, Math.floor(patch.neteaseListeningGapMax)))
              neteaseListeningDirty = true
            }
            if (typeof patch.neteaseListeningPlaylistId === 'string') {
              global.lx.config['musicAccount.netease.listeningPlaylistId'] = patch.neteaseListeningPlaylistId.replace(/\D/g, '').slice(0, 20) || '3988682'
              neteaseListeningDirty = true
            }
            if (typeof patch.neteaseListeningCheckWaitSeconds === 'number' && Number.isFinite(patch.neteaseListeningCheckWaitSeconds)) {
              global.lx.config['musicAccount.netease.listeningCheckWaitSeconds'] = Math.min(180, Math.max(10, Math.floor(patch.neteaseListeningCheckWaitSeconds)))
              neteaseListeningDirty = true
            }
            {
              const lLo = Number(global.lx.config['musicAccount.netease.listeningGapMinSeconds'])
              const lHi = Number(global.lx.config['musicAccount.netease.listeningGapMaxSeconds'])
              if (Number.isFinite(lLo) && Number.isFinite(lHi) && lLo > lHi) global.lx.config['musicAccount.netease.listeningGapMinSeconds'] = lHi
            }
            if (patch.neteaseAccountOverrides !== undefined) {
              global.lx.config['musicAccount.netease.accountOverrides'] = normalizeNeteaseAccountOverrides(patch.neteaseAccountOverrides)
            }
            if (neteaseListeningDirty) musicAccount.rescheduleNeteaseListening()
            if (typeof global.lx?.saveConfig === 'function') global.lx.saveConfig()
            const kgliteCfg = musicAccount.getKugouLiteAutoClaimConfig()
            const neteaseBenefitsCfg = musicAccount.getNeteaseBenefitsConfig()
            const neteaseListeningCfg = musicAccount.getNeteaseListeningConfig()
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data: {
              enabled: musicAccount.isEnabled(),
              priority: musicAccount.isPriority(),
              timeoutMs: global.lx.config['musicAccount.timeoutMs'],
              allowedUsers: getAllowedUsers(),
              kgliteAutoClaim: global.lx.config['musicAccount.kglite.autoClaim'] !== false,
              kgliteStartHour: global.lx.config['musicAccount.kglite.startHour'] ?? 6,
              kgliteGapMinSeconds: kgliteCfg.gapMinSeconds,
              kgliteGapMaxSeconds: kgliteCfg.gapMaxSeconds,
              kgliteMinRemainHours: global.lx.config['musicAccount.kglite.minRemainHours'] ?? 0,
              kgliteRounds: global.lx.config['musicAccount.kglite.rounds'] ?? 3,
              kgliteTokenRefresh: musicAccount.getKugouLiteTokenRefreshConfig().enabled,
              kgliteTokenRefreshMinDays: musicAccount.getKugouLiteTokenRefreshConfig().minDays,
              kgliteTokenRefreshMaxDays: musicAccount.getKugouLiteTokenRefreshConfig().maxDays,
              // 酷我免费畅听
              kwFreeModeEnabled: musicAccount.getKuwoFreeModeConfig().enabled,
              kwFreeModeLane: musicAccount.getKuwoFreeModeConfig().lane,
              kwFreeModeLanes: musicAccount.getKuwoFreeModeConfig().lanes,
              kwFreeModeMode: musicAccount.getKuwoFreeModeConfig().mode,
              kwFreeModeDailyMax: musicAccount.getKuwoFreeModeConfig().dailyMax,
              kwFreeModeMinGapSeconds: musicAccount.getKuwoFreeModeConfig().minGapSeconds,
              kwFreeModeTargetHours: musicAccount.getKuwoFreeModeConfig().targetHours,
              kwFreeModeStartHour: musicAccount.getKuwoFreeModeConfig().startHour,
              kwFreeModeStartJitterMaxSeconds: musicAccount.getKuwoFreeModeConfig().startJitterMaxSeconds,
              kwFreeModeClaimsPerRun: musicAccount.getKuwoFreeModeConfig().claimsPerRun,
              kwFreeModeAccountGapMinSeconds: musicAccount.getKuwoFreeModeConfig().accountGapMinSeconds,
              kwFreeModeAccountGapMaxSeconds: musicAccount.getKuwoFreeModeConfig().accountGapMaxSeconds,
              kgCheckIn: musicAccount.getKugouStdCheckInConfig(),
              mgAiBean: musicAccount.getMiguAiBeanConfig(),
              kgH5Claim: musicAccount.getKugouH5ClaimConfig(),
              mgDailyTask: {
                enabled: musicAccount.getDailyTaskConfig().enabled,
                noonWindowStart: global.lx.config['musicAccount.mg.dailyTask.noonWindowStart'] ?? '12:10',
                noonWindowEnd: global.lx.config['musicAccount.mg.dailyTask.noonWindowEnd'] ?? '12:50',
                nightWindowStart: global.lx.config['musicAccount.mg.dailyTask.nightWindowStart'] ?? '22:10',
                nightWindowEnd: global.lx.config['musicAccount.mg.dailyTask.nightWindowEnd'] ?? '22:50',
                freeWindowStart: global.lx.config['musicAccount.mg.dailyTask.freeWindowStart'] ?? '09:00',
                freeWindowEnd: global.lx.config['musicAccount.mg.dailyTask.freeWindowEnd'] ?? '20:00',
                catchupWindowStart: global.lx.config['musicAccount.mg.dailyTask.catchupWindowStart'] ?? '21:00',
                catchupWindowEnd: global.lx.config['musicAccount.mg.dailyTask.catchupWindowEnd'] ?? '21:30',
              },
              mgPipe: musicAccount.getMiguPipeStatus(),
              neteaseBenefitsEnabled: neteaseBenefitsCfg.enabled,
              neteaseBenefitsStartHour: neteaseBenefitsCfg.startHour,
              neteaseBenefitsGapMin: neteaseBenefitsCfg.gapMinSeconds,
              neteaseBenefitsGapMax: neteaseBenefitsCfg.gapMaxSeconds,
              neteaseYunbeiListenEnabled: neteaseBenefitsCfg.yunbeiListenEnabled,
              neteaseVipHeartEnabled: neteaseBenefitsCfg.vipHeartEnabled,
              neteaseListening: neteaseListeningCfg,
              playbackReportEnabled: global.lx.config['musicAccount.playbackReport.enabled'] !== false,
              playbackReportMinSeconds: musicAccount.getPlaybackReportConfig().minSeconds,
              playbackReportSources: musicAccount.getPlaybackReportConfig().sources,
              txKeepaliveHours: musicAccount.getQqKeepaliveIntervalHours(),
              autoSwitch: global.lx.config['musicAccount.autoSwitch'] || {},
              healthCheck: musicAccount.getHealthCheckState(),
            } }))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // 扫码登录：取二维码（每种扫码方式一个 session，状态只留在服务端内存）
      if (pathname === '/api/music/accounts/qr/start' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const { platform, driver, append } = JSON.parse(body || '{}')
            const payload = await musicAccount.qrLoginStart(
              String(platform || ''),
              driver ? String(driver) : undefined,
              { append: !!append },
            )
            res.writeHead(payload.ok ? 200 : 400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              success: payload.ok,
              data: payload,
              error: payload.ok ? undefined : payload.error,
            }))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // 扫码登录：查询扫码结果（前端定时轮询，成功时后端已把 Cookie 保存好）
      if (pathname === '/api/music/accounts/qr/poll' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const session = new URL(req.url || '', 'http://localhost').searchParams.get('session') || ''
        try {
          const payload = await musicAccount.qrLoginPoll(session)
          // 轮询一律 200：失败状态也要让前端读到 status 文案，而不是被当成网络错误
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: payload }))
        } catch (e: any) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: { ok: false, status: 'failed', message: e?.message || String(e) } }))
        }
        return
      }

      // 扫码登录：关闭弹窗时释放会话
      if (pathname === '/api/music/accounts/qr/close' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const { session } = JSON.parse(body || '{}')
            musicAccount.qrLoginClose(String(session || ''))
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // QQ App 上报票手动刷新（用于诊断验证，走 access_token/refresh_token 主通道）
      if (pathname === '/api/music/accounts/qq-credential/refresh' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(body => {
          let itemId: string | undefined
          try { itemId = JSON.parse(body || '{}')?.itemId || undefined } catch {}
          musicAccount.runQqCredentialRefresh({ force: true, itemId }).then(r => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, ...r }))
          }).catch(e => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          })
        })
        return
      }

      // 手机验证码登录：取图形验证码（咪咕这类每次都要答算术题的平台）
      if (pathname === '/api/music/accounts/sms/captcha' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const { platform, append } = JSON.parse(body || '{}')
            const payload = await musicAccount.qrLoginSmsCaptcha(String(platform || ''), { append: !!append })
            res.writeHead(payload.ok ? 200 : 400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: payload.ok, data: payload, error: payload.ok ? undefined : payload.message }))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // 手机验证码登录：发码（目前仅酷狗概念版）
      if (pathname === '/api/music/accounts/sms/send' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const { platform, mobile, append, captcha, session } = JSON.parse(body || '{}')
            const payload = await musicAccount.qrLoginSendSms(String(platform || ''), String(mobile || ''), {
              append: !!append,
              captcha: captcha === undefined ? undefined : String(captcha),
              sessionId: session === undefined ? undefined : String(session),
            })
            res.writeHead(payload.ok ? 200 : 400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: payload.ok, data: payload, error: payload.ok ? undefined : payload.message }))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // 手机验证码登录：提交验证码（成功后服务端直接保存凭据）
      if (pathname === '/api/music/accounts/sms/login' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const { session, code } = JSON.parse(body || '{}')
            const payload = await musicAccount.qrLoginLoginSms(String(session || ''), String(code || ''))
            res.writeHead(payload.ok ? 200 : 400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: payload.ok, data: payload, error: payload.ok ? undefined : payload.message }))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // 酷狗标准版免费听资格/到期：只读 GET，不发领取请求
      if (pathname === '/api/music/accounts/kg/free-mode' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void musicAccount.probeKugouStdFreeMode(musicAccount.getCookie('kg'))
          .then(data => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data }))
          })
          .catch((e: any) => {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          })
        return
      }

      // 播放上报事件聚合（只读 events.jsonl，脱敏，供面板今日拒绝原因摘要）
      if (pathname === '/api/music/accounts/playback-report/events' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: musicAccount.getPlaybackReportEventStats() }))
        return
      }

      // 酷我免费畅听：读三本账现状 + 生效配置 + 今日账本（GET 只读，不发领取请求）
      if (pathname === '/api/music/accounts/kw/free-mode' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void musicAccount.getKuwoFreeModeState()
          .then(data => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data }))
          })
          .catch((e: any) => {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          })
        return
      }

      // 酷我免费畅听：手动批量领取（body 可 {itemId}；按勾选账本 × 连领次数跑，走同一道闸）
      if (pathname === '/api/music/accounts/kw/free-mode/claim' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async raw => {
          let body: any = {}
          try { body = raw ? JSON.parse(raw) : {} } catch { body = {} }
          const data = await musicAccount.runKuwoFreeModeManual({
            itemId: body.itemId ? String(body.itemId) : undefined,
          })
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data }))
        }).catch((e: any) => {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
        })
        return
      }

      // 统一告警：配置读取（GET）+ 测试发送（POST /test）+ 脚本侧事件上报（POST /report）
      // report 供青龙脚本调：带 x-frontend-auth 头即放行，走服务端 token 发 pushplus，
      // 脚本本身不存任何凭据。
      if (pathname === '/api/music/accounts/notify' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: musicAccount.getNotifyConfigPublic() }))
        return
      }
      if (pathname === '/api/music/accounts/notify/test' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void musicAccount.sendTestNotify().then(r => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: r.ok, message: r.message }))
        })
        return
      }
      // 告警中心：当前冷却/计数/静默条目（只读）
      if (pathname === '/api/music/accounts/notify/agg' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: musicAccount.getNotifyAggState() }))
        return
      }
      // 告警中心：标记已阅 → 同类静默至次日 08:00
      if (pathname === '/api/music/accounts/notify/mute' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(raw => {
          let body: any = {}
          try { body = raw ? JSON.parse(raw) : {} } catch { /* 忽略 */ }
          const r = musicAccount.muteAlreadyRead(String(body.category || ''), String(body.title || ''))
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: r }))
        })
        return
      }
      if (pathname === '/api/music/accounts/notify/report' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(raw => {
          let body: any = {}
          try { body = raw ? JSON.parse(raw) : {} } catch { body = {} }
          const ok = musicAccount.reportScriptEvent(body)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: ok }))
        })
        return
      }

      // 酷狗标准版签到：读资格 + 配置 + 今日账本（GET 只读）
      if (pathname === '/api/music/accounts/kg/check-in' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void musicAccount.getKugouStdCheckInState()
          .then(data => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: true, data })) })
          .catch((e: any) => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: e?.message || String(e) })) })
        return
      }

      // 酷狗标准版签到：手动签到一次（仍过资格闸门）
      if (pathname === '/api/music/accounts/kg/check-in/claim' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void musicAccount.claimKugouStdCheckInOnce({ source: 'manual' })
          .then(data => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: true, data })) })
          .catch((e: any) => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: e?.message || String(e) })) })
        return
      }

      // 酷狗标准版积分档位领奖（h5_act_claim）：读状态（GET 只读，不发领取请求）
      if (pathname === '/api/music/accounts/kg/h5-claim' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void musicAccount.getKugouH5ClaimState()
          .then(data => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: true, data })) })
          .catch((e: any) => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: e?.message || String(e) })) })
        return
      }

      // 酷狗标准版积分档位领奖（h5_act_claim）：手动领一次（只领已达标且未领的档）
      if (pathname === '/api/music/accounts/kg/h5-claim/claim' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void musicAccount.claimKugouH5ActOnce({ source: 'manual' })
          .then(data => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: true, data })) })
          .catch((e: any) => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: e?.message || String(e) })) })
        return
      }

      // 酷狗标准版福利红卡 2238：读状态（GET 只读，不发任何领取/兑换请求）
      if (pathname === '/api/music/accounts/kg/red-card-2238' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void musicAccount.getKugouStdRedCardState()
          .then(data => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: true, data })) })
          .catch((e: any) => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: e?.message || String(e) })) })
        return
      }
      // 酷狗标准版福利红卡 2238：手动领一次（body 可选 {itemId}，缺省遍历全账号）
      if (pathname === '/api/music/accounts/kg/red-card-2238/claim' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        let bodyItemId: string | undefined
        try {
          const chunks: Buffer[] = []
          req.on('data', (c: Buffer) => chunks.push(c))
          req.on('end', () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}')
              if (body && typeof body.itemId === 'string' && body.itemId) bodyItemId = body.itemId
            } catch { /* 空 body 或非 JSON：走全账号遍历 */ }
            void musicAccount.claimKugouStdRedCardOnce({ source: 'manual', itemId: bodyItemId })
              .then(data => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: true, data })) })
              .catch((e: any) => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: e?.message || String(e) })) })
          })
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
        }
        return
      }

      // 咪咕 AI豆兑换：读任务表 + 配置 + 今日账本（GET 只读，不发兑换请求）
      // ?itemId= 指定账号读数（多账号对账用；缺省仍读主账号）
      if (pathname === '/api/music/accounts/mg/ai-bean' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const u = new URL(req.url || '', 'http://localhost')
        const itemId = u.searchParams.get('itemId') || undefined
        void musicAccount.getMiguAiBeanState(itemId)
          .then(data => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data }))
          })
          .catch((e: any) => {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          })
        return
      }

      // 咪咕 AI豆兑换：手动兑换一次（仍过 aiBeanNum 余额闸门）
      if (pathname === '/api/music/accounts/mg/ai-bean/claim' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const { itemId } = JSON.parse(body || '{}')
            const result = await musicAccount.claimMiguAiBean({ source: 'manual', itemId: String(itemId || '') })
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data: result }))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // 咪咕每日流水线：只读状态 / 手动触发阶段 / 青龙 worker 回调
      if (pathname === '/api/music/accounts/mg/pipe/status' && req.method === 'GET') {
        if (req.headers['x-frontend-auth'] !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, message: 'Unauthorized' })); return
        }
        const u = new URL(req.url || '', 'http://localhost')
        const mgIds = u.searchParams.get('gaps') === '1' ? musicAccount.getMiguPipeAccounts() : []
        const gaps = mgIds.length
          ? Promise.all(mgIds.map(id => musicAccount.fetchMiguAccountGaps(id)))
          : Promise.resolve(undefined)
        void gaps.then(g => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: { ...musicAccount.getMiguPipeStatus(), gaps: g } }))
        }).catch(e => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: e?.message || String(e) })) })
        return
      }
      if (pathname === '/api/music/accounts/mg/pipe/run' && req.method === 'POST') {
        if (req.headers['x-frontend-auth'] !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, message: 'Unauthorized' })); return
        }
        void readBody(req).then(body => {
          const parsed = JSON.parse(body || '{}')
          const action = String(parsed.action || '')
          const itemId = parsed.itemId ? String(parsed.itemId) : undefined
          if (action !== 'claimAll') {
            // 含设备播放的动作异步后台跑，立即返回已受理（前端轮询 status 看进度），避免 HTTP 超时
            void musicAccount.runMiguPipeManual(action, { itemId })
              .catch(e => console.log(`[任务][咪咕][pipeline] 手动触发 ${action} 失败：${e?.message || e}`))
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data: { accepted: true, message: '已受理，后台按顺序执行中（可在面板刷新看进度）' } }))
            return
          }
          void musicAccount.runMiguPipeManual(action, { itemId })
            .then(data => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: true, data })) })
            .catch(e => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: e?.message || String(e) })) })
        })
        return
      }
      if (pathname === '/api/music/accounts/mg/pipe/callback' && req.method === 'POST') {
        // 青龙 worker 回调：校验 x-frontend-auth（worker 内嵌同一 LX_AUTH）
        if (req.headers['x-frontend-auth'] !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, message: 'Unauthorized' })); return
        }
        void readBody(req).then(body => {
          try {
            const r = musicAccount.reportPipeCallback(JSON.parse(body || '{}'))
            res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: r.ok }))
          } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false })) }
        })
        return
      }

      // 咪咕每日签到两件套：手动触发一轮（呢喃日签 + AI豆签到，全部账号）
      if (pathname === '/api/music/accounts/mg/ai-bean/sign' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const { itemId } = JSON.parse(body || '{}')
            const data = await musicAccount.runMiguDailySigns({ source: 'manual', itemId: String(itemId || '') || undefined })
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data }))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // 酷狗概念版 VIP：查询剩余时长与今日额度（GET 只读，不发领取请求）
      if (pathname === '/api/music/accounts/kglite/vip' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void musicAccount.getKugouLiteVip()
          .then(data => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data }))
          })
          .catch((e: any) => {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          })
        return
      }

      // 酷狗概念版 VIP：立即领取一次（听歌 + 看广告，通常各 3 小时）
      // body 三种用法：{itemId} 领指定账号 / {all:true} 给所有账号都领一次（忽略阈值）/ {} 领主账号
      if (pathname === '/api/music/accounts/kglite/claim' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async raw => {
          let body: any = {}
          try { body = raw ? JSON.parse(raw) : {} } catch { body = {} }
          if (body.all) {
            // 整轮可能跑几十分钟（账号之间 300~1200 秒错峰），不能挂在请求上等：
            // 交给后台跑，立刻返回 202，前端轮询 kglite/vip 的 claimAll 状态出结果。
            const started = musicAccount.startKugouLiteClaimAll()
            res.writeHead(started.started ? 202 : 409, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data: started }))
            return
          }
          const data = await musicAccount.claimKugouLiteVip(body.itemId ? String(body.itemId) : undefined)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data }))
        }).catch((e: any) => {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
        })
        return
      }

      // 酷狗概念版：立即续期登录态（body: {itemId} 只续一个 / {all:true} 全部续一次）
      // 自动续期是「每账号每周随机一次」，这里只是手动兜底：刚重登完想立刻确认链路是否通，
      // 或某个号提示需要重登、想先探一探 token 到底死没死。
      if (pathname === '/api/music/accounts/kglite/refresh-token' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async raw => {
          let body: any = {}
          try { body = raw ? JSON.parse(raw) : {} } catch { body = {} }
          if (body.jobKey) {
            const job = musicAccount.getKugouLiteTokenRefreshJob(String(body.jobKey))
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data: job || { running: false, accounts: [], halted: '续期任务记录已过期' } }))
            return
          }
          if (body.async && !body.itemId) {
            const r = musicAccount.startKugouLiteTokenRefreshBackground({ all: !!body.all, due: !!body.due })
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data: r }))
            return
          }
          const data = await musicAccount.runKugouLiteTokenRefresh({
            itemId: body.itemId ? String(body.itemId) : undefined,
            all: !!body.all,
            due: !!body.due,
          })
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data }))
        }).catch((e: any) => {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
        })
        return
      }

      // 网易云自动听歌刷等级：后台异步跑一轮 + 查询进度（避免 20~30 首 × 数分钟挂在 HTTP 上被反代掐断）
      if (pathname === '/api/music/accounts/netease/listening/run' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        try {
          const r = musicAccount.startNeteaseListeningManual()
          res.writeHead(r.started ? 202 : 200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: r }))
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
        }
        return
      }
      if (pathname === '/api/music/accounts/netease/listening/state' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: musicAccount.getNeteaseListeningManualState() }))
        return
      }

      // 网易云每日福利任务：手动后台跑一轮 + 查询进度（避免请求被反代掐断）
      if (pathname === '/api/music/accounts/netease/benefits/run' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        try {
          const r = musicAccount.startNeteaseBenefitsManual()
          res.writeHead(r.started ? 202 : 409, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, data: r }))
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
        }
        return
      }
      if (pathname === '/api/music/accounts/netease/benefits/state' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: musicAccount.getNeteaseBenefitsManualState() }))
        return
      }

      // ===== 汽水签名器地址（傻瓜化：后台填一次即可，不用改环境变量） =====
      if (pathname === '/api/music/prefetch/signer' && (req.method === 'GET' || req.method === 'POST')) {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        const reply = async (issuedToken = '') => {
          const st = await extraSources.signer.status(true)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            success: true,
            data: {
              url: st.url,
              source: extraSources.signer.signerSource(),
              configured: st.configured,
              online: st.online,
              message: st.message,
              // 只在 POST 登记时回给签名器；GET 不返回，避免管理页顺手把 token 读走
              ...(issuedToken ? { signerToken: issuedToken } : {}),
            },
          }))
        }

        if (req.method === 'GET') { void reply(); return }

        void readBody(req).then(async body => {
          try {
            const patch = JSON.parse(body || '{}')
            const raw = String(patch.url || '').trim()
            if (raw && !/^https?:\/\//i.test(raw)) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: '地址必须以 http:// 或 https:// 开头' }))
              return
            }
            // Config 类型里没有这个键（它属于额外音源的可选项），用 any 断言写入即可
            ;(global.lx.config as any)['qishui.signerUrl'] = raw ? raw.replace(/\/+$/, '') : ''
            // 登记成功才签发 token；清空地址时同时吊销，避免留下无主凭证
            const issuedToken = raw ? extraSources.signer.ensureSignerToken() : ''
            if (!raw) (global.lx.config as any)['qishui.signerToken'] = ''
            if (typeof global.lx?.saveConfig === 'function') global.lx.saveConfig()
            extraSources.signer.resetStatusCache()
            await reply(issuedToken)
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // ===== zues-ting 网关配置（后台平台账号页填一次，密码加密不回显） =====
      // 生效优先级：后台保存值 > 容器环境变量。GET 只给脱敏视图，密码永不回明文。
      if (pathname === '/api/admin/gateway-config' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const data: any = gatewayStore.toPublic()
        // 带上当前连通状态（不阻塞页面：失败也只是 status 字段，不影响配置读取）
        try {
          const t = await gwAdapter.testGatewayConnection()
          data.status = { ok: t.ok, message: t.message, sources: t.sources }
        } catch { data.status = null }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data }))
        return
      }
      if (pathname === '/api/admin/gateway-config' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const patch = JSON.parse(body || '{}')
            // password 留空 = 沿用旧密码 / env 密码；地址允许清空（清空即回退 env）
            const saved = gatewayStore.saveGatewayConfig({
              url: patch.url, user: patch.user, password: patch.password || undefined,
            })
            gwAdapter.invalidateGatewayCache()
            const t = await gwAdapter.testGatewayConnection()
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              success: true,
              data: { ...saved, status: { ok: t.ok, message: t.message, sources: t.sources } },
            }))
          } catch (e: any) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || '保存网关配置失败' }))
          }
        })
        return
      }
      if (pathname === '/api/admin/gateway-config/test' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        try {
          const t = await gwAdapter.testGatewayConnection()
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, ok: t.ok, message: t.message, sources: t.sources }))
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, ok: false, message: e?.message || String(e) }))
        }
        return
      }

      // ===== 汽水取链代理地址（与签名器同一处配置，后台填一次即可） =====
      if (pathname === '/api/music/prefetch/proxy' && (req.method === 'GET' || req.method === 'POST')) {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        const reply = async () => {
          const st = await extraSources.sodaProxy.status(true)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            success: true,
            data: {
              url: st.url,
              source: extraSources.sodaProxy.proxySource(),
              configured: st.configured,
              online: st.online,
              message: st.message,
            },
          }))
        }

        if (req.method === 'GET') { void reply(); return }

        void readBody(req).then(async body => {
          try {
            const patch = JSON.parse(body || '{}')
            const raw = String(patch.url || '').trim()
            if (raw && !/^https?:\/\//i.test(raw)) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: '地址必须以 http:// 或 https:// 开头' }))
              return
            }
            ;(global.lx.config as any)['qishui.proxyUrl'] = raw ? raw.replace(/\/+$/, '') : ''
            if (typeof global.lx?.saveConfig === 'function') global.lx.saveConfig()
            extraSources.sodaProxy.resetStatusCache()
            await reply()
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      // ===== 额外音源取流诊断（排障用：整曲/试听、走了哪条通道、签名链路缺哪一环） =====
      if (pathname === '/api/music/extra/diagnose' && (req.method === 'GET' || req.method === 'POST')) {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }

        const run = async (raw: string) => {
          let payload: any = {}
          if (raw) {
            try {
              payload = JSON.parse(raw)
            } catch {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: '请求体不是合法 JSON' }))
              return
            }
          }
          const source = String(payload.source || 'soda').trim()
          const trackId = String(payload.track_id || payload.id || '').trim()
          if (!trackId) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: '缺少 track_id' }))
            return
          }
          try {
            const data = await extraSources.diagnoseStream(source, { id: trackId, songmid: trackId, source }, String(payload.quality || '320k'))
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data }))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        }

        if (req.method === 'GET') {
          // GET 走查询串：?track_id=xxx&quality=320k&source=soda
          const u = new URL(req.url || '/', 'http://localhost')
          void run(JSON.stringify({
            source: u.searchParams.get('source') || 'soda',
            track_id: u.searchParams.get('track_id') || u.searchParams.get('id') || '',
            quality: u.searchParams.get('quality') || '320k',
          }))
          return
        }

        void readBody(req).then(body => run(body || '{}')).catch((e: any) => {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
        })
        return
      }

      // ===== 汽水待补清单 / 签名器（L2 骨架） =====
      if (pathname === '/api/music/prefetch/status' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const force = urlObj.searchParams.get('force') === '1'
        void (async () => {
          try {
            const signerStatus = await extraSources.signer.status(force)
            const items = extraSources.pending.list()
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              success: true,
              data: {
                signer: signerStatus,
                pending: {
                  count: items.length,
                  // 已失败到顶、自动补传不再尝试的条数（count 全为 exhausted 时就等于「都在空转」）
                  exhausted: items.filter(i => extraSources.pending.isExhausted(i)).length,
                  maxTries: extraSources.pending.MAX_TRIES,
                  items: items.slice(0, 50).map(i => ({
                    key: i.key,
                    name: i.song.name,
                    singer: i.song.singer,
                    reason: i.reason,
                    tries: i.tries,
                    exhausted: extraSources.pending.isExhausted(i),
                    lastError: i.lastError,
                    at: i.at,
                    // 补传会落回这个用户的缓存目录；空 = 匿名 _open
                    username: i.username || '',
                  })),
                },
                running: extraSources.prefetch.isRunning(),
                lastRun: extraSources.prefetch.lastResult(),
                // 自动补传：签名器在线且有清单时，每几分钟自己补 3 首
                auto: extraSources.prefetch.autoStatus(),
              },
            }))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })()
        return
      }

      if (pathname === '/api/music/prefetch/flush' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        void readBody(req).then(async body => {
          try {
            const patch = JSON.parse(body || '{}')
            const result = await extraSources.prefetch.flush({
              username: String(patch.username || '_open'),
              quality: String(patch.quality || '320k'),
              limit: Number(patch.limit) || 10,
              force: patch.force === true,
              // 管理页「重试全部」：连已放弃的条目也再试一次
              retryExhausted: patch.retryExhausted === true,
            })
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, data: result }))
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: e?.message || String(e) }))
          }
        })
        return
      }

      if (pathname === '/api/music/prefetch/clear' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, message: 'Unauthorized' }))
          return
        }
        const removed = extraSources.pending.clear()
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, data: { removed } }))
        return
      }

      if (pathname === '/api/config/test-proxy' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        void readBody(req).then(async body => {
          try {
            const { address } = JSON.parse(body)
            if (!address) throw new Error('Missing address')

            const url = new URL(address)
            const options: any = {
              timeout: 10000,
              headers: {
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0.0.0 Safari/537.36'
              }
            }

            if (url.protocol === 'http:' || url.protocol === 'https:') {
              options.proxy = address
            } else if (url.protocol.startsWith('socks')) {
              const { SocksProxyAgent } = await import('socks-proxy-agent')
              options.agent = new SocksProxyAgent(address)
            } else {
              throw new Error('Unsupported protocol: ' + url.protocol)
            }

            console.log(`[代理测试] 正在通过代理 ${address} 测试连接 baidu.com...`)
            const startTime = Date.now()
            needle.get('https://www.baidu.com', options, (err: Error | null, resp: any) => {
              const duration = Date.now() - startTime
              if (err) {
                console.error('[代理测试] 连接失败:', err.message)
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, message: err.message }))
              } else {
                console.log(`[代理测试] 测试成功: 状态码 ${resp.statusCode} (耗时 ${duration}ms)`)
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: true, message: `连接成功 (状态码: ${resp.statusCode}, 耗时: ${duration}ms)` }))
              }
            })
          } catch (err: any) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, message: err.message }))
          }
        })
        return
      }

      // Logs API
      if (pathname === '/api/logs' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const logType = urlObj.searchParams.get('type') || 'app'
        const lines = parseInt(urlObj.searchParams.get('lines') || '100')
        const logFile = path.join(global.lx.logPath, `${logType}.log`)

        fs.readFile(logFile, 'utf-8', (err, content) => {
          if (err) {
            res.writeHead(404)
            res.end('Log file not found')
            return
          }
          const logLines = content.split('\n').slice(-lines)
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          })
          res.end(JSON.stringify({ logs: logLines }))
        })
        return
      }

      // [新增] 后台看板数据聚合（P2-2，对标上游「后台仪表盘与明/暗主题重构」的数据口）
      // 只读；本轮前端不接线。日志正则按本地 log4js 格式，见 utils/dashboardOverview.ts。
      if (pathname === '/api/dashboard/overview' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }
        const requested = parseInt(urlObj.searchParams.get('lines') || '500', 10)
        const lines = Math.min(2000, Math.max(50, Number.isFinite(requested) ? requested : 500))
        const logs: Record<string, ReturnType<typeof aggregateLogLines>> = {}
        for (const type of ['app', 'stdout']) {
          // stdout.log 是 stdoutBridge 的 `[时间] [级别] 消息` 格式，必须用另一套解析器，
          // 否则 parsed 恒 0（14:00 长周期采样 139/139 全 0）。
          const format: 'app' | 'stdout' = type === 'stdout' ? 'stdout' : 'app'
          try {
            // 流式 tail：只读末尾 2MB，不再整文件 readFile + split('\n')
            const tail = await readLogTail(path.join(global.lx.logPath, `${type}.log`), lines)
            logs[type] = aggregateLogLines(tail, 20, format)
          } catch {
            logs[type] = aggregateLogLines([], 20, format)
          }
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        })
        res.end(JSON.stringify({
          generatedAt: new Date().toISOString(),
          // 日志时间是本地墙上时间，generatedAt 是 UTC ISO；明确标注时区避免运维误读 8 小时
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          timezoneOffsetMinutes: -new Date().getTimezoneOffset(),
          version: getAppVersion(),
          nodeVersion: process.version,
          uptimeSeconds: Math.round(process.uptime()),
          memory: {
            totalMB: Math.round(os.totalmem() / 1048576),
            freeMB: Math.round(os.freemem() / 1048576),
            rssMB: Math.round(process.memoryUsage().rss / 1048576),
          },
          users: global.lx.config.users.length,
          connectedDevices: status.devices.length,
          logs,
        }))
        return
      }

      // Stats API
      if (pathname === '/api/stats' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const stats = {
          users: global.lx.config.users.length,
          connectedDevices: status.devices.length,
          serverStatus: status.status,
          uptime: process.uptime(),
          memoryUsage: process.memoryUsage(),
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        })
        res.end(JSON.stringify(stats))
        return
      }

      // WebDAV Test Connection API
      if (pathname === '/api/webdav/test' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const webdavSync = global.lx.webdavSync
        if (!webdavSync) {
          res.writeHead(500)
          res.end(JSON.stringify({ success: false, message: 'WebDAV not initialized' }))
          return
        }

        void webdavSync.testConnection().then((result: any) => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        })
        return
      }

      // WebDAV Sync File API
      if (pathname === '/api/webdav/sync-file' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        void readBody(req).then(async body => {
          try {
            const { action, path: filePath } = JSON.parse(body)
            const webdavSync = global.lx.webdavSync

            if (!webdavSync) {
              res.writeHead(500)
              res.end(JSON.stringify({ success: false, message: 'WebDAV not initialized' }))
              return
            }

            let success = false
            if (action === 'upload') {
              success = await webdavSync.uploadFile(filePath)
            } else if (action === 'download') {
              success = await webdavSync.downloadFile(filePath)
            }

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success }))
          } catch (err: any) {
            res.writeHead(500)
            res.end(JSON.stringify({ success: false, message: err.message }))
          }
        })
        return
      }

      // WebDAV Backup API
      if (pathname === '/api/webdav/backup' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const webdavSync = global.lx.webdavSync
        if (!webdavSync) {
          res.writeHead(500)
          res.end(JSON.stringify({ success: false, message: 'WebDAV not initialized' }))
          return
        }

        void readBody(req).then((body) => {
          const { force } = JSON.parse(body || '{}')
          void webdavSync.uploadBackup(force).then((success: boolean) => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success }))
          })
        })
        return
      }
      // WebDAV Sync All Files API
      if (pathname === '/api/webdav/sync' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const webdavSync = global.lx.webdavSync
        if (!webdavSync) {
          res.writeHead(500)
          res.end(JSON.stringify({ success: false, message: 'WebDAV not initialized' }))
          return
        }

        void webdavSync.syncAllFiles().then((success: boolean) => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success }))
        })
        return
      }

      // WebDAV Backups List API
      if (pathname === '/api/webdav/backups' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const webdavSync = global.lx.webdavSync
        if (!webdavSync) {
          res.writeHead(500)
          res.end(JSON.stringify({ success: false, message: 'WebDAV not initialized', backups: [] }))
          return
        }

        void webdavSync.getBackupList().then((backups: any[]) => {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          })
          res.end(JSON.stringify({ success: true, backups }))
        }).catch((err: any) => {
          res.writeHead(500)
          res.end(JSON.stringify({ success: false, message: err.message, backups: [] }))
        })
        return
      }

      // WebDAV Delete Backup API
      if (pathname === '/api/webdav/backup' && req.method === 'DELETE') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const webdavSync = global.lx.webdavSync
        if (!webdavSync) {
          res.writeHead(500)
          res.end(JSON.stringify({ success: false, message: 'WebDAV not initialized' }))
          return
        }

        let body = ''
        req.on('data', chunk => {
          body += chunk.toString()
        })
        req.on('end', () => {
          try {
            const data = body ? JSON.parse(body) : {}
            const filename = data.filename
            if (!filename) {
              res.writeHead(400)
              res.end(JSON.stringify({ success: false, message: 'Filename is required' }))
              return
            }

            void webdavSync.deleteBackupFile(filename).then((success: boolean) => {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success }))
            }).catch((err: any) => {
              res.writeHead(500)
              res.end(JSON.stringify({ success: false, message: err.message }))
            })
          } catch (err: any) {
            res.writeHead(400)
            res.end(JSON.stringify({ success: false, message: 'Invalid JSON' }))
          }
        })
        return
      }

      // WebDAV Restore API
      if (pathname === '/api/webdav/restore' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const webdavSync = global.lx.webdavSync
        if (!webdavSync) {
          res.writeHead(500)
          res.end(JSON.stringify({ success: false, message: 'WebDAV not initialized' }))
          return
        }

        void readBody(req).then((body) => {
          let payload: any = {}
          try {
            payload = JSON.parse(body || '{}')
          } catch (e) { }

          const mode = payload.mode || 'auto'
          const targetFilename = payload.targetFilename

          void webdavSync.restoreFromRemote({ mode, targetFilename }).then(async (success: boolean) => {
            if (success) {
              await reloadServerData()
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success }))
          }).catch((err: any) => {
            res.writeHead(500)
            res.end(JSON.stringify({ success: false, message: err.message }))
          })
        })
        return
      }

      // WebDAV Logs API
      if (pathname === '/api/webdav/logs' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const webdavSync = global.lx.webdavSync
        if (!webdavSync) {
          res.writeHead(404)
          res.end(JSON.stringify({ logs: [] }))
          return
        }

        const logs = webdavSync.getSyncLogs()
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        })
        res.end(JSON.stringify({ logs }))
        return
      }
      // WebDAV Progress SSE API
      if (pathname === '/api/webdav/progress' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth'] || urlObj.searchParams.get('auth')
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        })
        res.write('retry: 5000\n\n')

        const client = res
        sseClients.add(client)

        // 定时发送 SSE 心跳保活
        const heartbeatTimer = setInterval(() => {
          try {
            client.write(': heartbeat\n\n')
          } catch {
            clearInterval(heartbeatTimer)
          }
        }, 15000)

        req.on('close', () => {
          clearInterval(heartbeatTimer)
          sseClients.delete(client)
        })
        return
      }
      // [新增] 本地备份下载 API
      if (pathname === '/api/backup/download' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth'] || urlObj.searchParams.get('auth')
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401); res.end('Unauthorized'); return
        }

        try {
          const webdavSync = global.lx.webdavSync
          if (!webdavSync) throw new Error('Backup system not initialized')

          const zipName = await webdavSync.createBackup()
          if (!zipName) throw new Error('Backup creation failed')

          const zipPath = path.join(global.lx.dataPath, zipName)
          if (!fs.existsSync(zipPath)) throw new Error('ZIP file not found')

          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="${zipName}"`,
          })
          const readStream = fs.createReadStream(zipPath)
          readStream.pipe(res)
          readStream.on('finish', () => {
            // 延时删除本地临时ZIP文件
            setTimeout(() => {
              if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath)
            }, 5000)
          })
        } catch (err: any) {
          res.writeHead(500); res.end(err.message)
        }
        return
      }

      // [新增] 本地备份还原 API
      if (pathname === '/api/backup/upload' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401); res.end('Unauthorized'); return
        }

        const form = formidable({ multiples: false, uploadDir: os.tmpdir() })
        form.parse(req, async (err: any, fields: any, files: any) => {
          if (err) {
            res.writeHead(500); res.end('Upload failed: ' + err.message); return
          }
          // formidable v3 字段返回可能是数组
          let file = files.backup || files.file || Object.values(files)[0]
          if (Array.isArray(file)) file = file[0]

          if (!file || !file.filepath) {
            res.writeHead(400); res.end('No ZIP file uploaded'); return
          }

          try {
            const webdavSync = global.lx.webdavSync
            if (!webdavSync) throw new Error('Restore system not initialized')

            await webdavSync.extractZip(file.filepath, global.lx.dataPath)

            // 删除临时上传的文件
            if (fs.existsSync(file.filepath)) fs.unlinkSync(file.filepath)

            // [新增] 还原后自动触发重载
            await reloadServerData()

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, message: 'Restore from local ZIP success and reloaded' }))
          } catch (restoreErr: any) {
            console.error('[数据备份] 本地还原异常:', restoreErr)
            res.writeHead(500); res.end('Restore failed: ' + restoreErr.message)
          }
        })
        return
      }

      // [新增] 管理重载 API
      if (pathname === '/api/admin/reload' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401); res.end('Unauthorized'); return
        }

        try {
          await reloadServerData()
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, message: 'Server data reloaded from disk' }))
        } catch (err: any) {
          res.writeHead(500); res.end(err.message)
        }
        return
      }

      // Restart Server API
      if (pathname === '/api/restart' && req.method === 'POST') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, message: 'Server restarting...' }))

        // 延迟1秒后重启
        setTimeout(() => {
          console.log('[系统管理] 收到管理员指令，服务正在重启...')
          // 尝试通过更新文件时间戳触发 nodemon 重启
          const entryFile = path.join(process.cwd(), 'src', 'index.ts')
          try {
            if (fs.existsSync(entryFile)) {
              const time = new Date()
              fs.utimesSync(entryFile, time, time)
            } else {
              process.exit(0)
            }
          } catch (err) {
            console.error('[系统管理] 触发热重启失败，正在强制退出进程:', err)
            process.exit(0)
          }
        }, 1000)

        return
      }
      // File Management - List Files
      if (pathname === '/api/files' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const dirPath = urlObj.searchParams.get('path') || ''
        const fullPath = path.join(global.lx.dataPath, dirPath)

        // 安全检查：确保路径在 dataPath 内
        if (!fullPath.startsWith(global.lx.dataPath)) {
          res.writeHead(403)
          res.end('Forbidden')
          return
        }

        try {
          const items = fs.readdirSync(fullPath).map(name => {
            const itemPath = path.join(fullPath, name)
            const stat = fs.statSync(itemPath)
            return {
              name,
              path: path.relative(global.lx.dataPath, itemPath),
              isDirectory: stat.isDirectory(),
              size: stat.size,
              mtime: stat.mtime.getTime(),
            }
          })
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
          })
          res.end(JSON.stringify({ items }))
        } catch (err: any) {
          res.writeHead(500)
          res.end(JSON.stringify({ error: err.message }))
        }
        return
      }

      // File Management - Download File
      if (pathname === '/api/files/download' && req.method === 'GET') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        const filePath = urlObj.searchParams.get('path') || ''
        const fullPath = path.join(global.lx.dataPath, filePath)

        if (!fullPath.startsWith(global.lx.dataPath)) {
          res.writeHead(403)
          res.end('Forbidden')
          return
        }

        try {
          const content = fs.readFileSync(fullPath)
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${path.basename(fullPath)}"`,
          })
          res.end(content)
        } catch (err) {
          res.writeHead(404)
          res.end('File not found')
        }
        return
      }

      // File Management - Create/Update File
      if (pathname === '/api/files' && (req.method === 'POST' || req.method === 'PUT')) {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        void readBody(req).then(body => {
          try {
            const { path: filePath, content, isDirectory } = JSON.parse(body)
            const fullPath = path.join(global.lx.dataPath, filePath)

            if (!fullPath.startsWith(global.lx.dataPath)) {
              res.writeHead(403)
              res.end('Forbidden')
              return
            }

            if (isDirectory) {
              fs.mkdirSync(fullPath, { recursive: true })
            } else {
              const dir = path.dirname(fullPath)
              if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true })
              }
              fs.writeFileSync(fullPath, content || '')
            }

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (err: any) {
            res.writeHead(500)
            res.end(JSON.stringify({ success: false, message: err.message }))
          }
        })
        return
      }

      // File Management - Delete File
      if (pathname === '/api/files' && req.method === 'DELETE') {
        const auth = req.headers['x-frontend-auth']
        if (auth !== global.lx.config['admin.password']) {
          res.writeHead(401)
          res.end('Unauthorized')
          return
        }

        void readBody(req).then(body => {
          try {
            const { path: filePath } = JSON.parse(body)
            const fullPath = path.join(global.lx.dataPath, filePath)

            if (!fullPath.startsWith(global.lx.dataPath)) {
              res.writeHead(403)
              res.end('Forbidden')
              return
            }

            const stat = fs.statSync(fullPath)
            if (stat.isDirectory()) {
              fs.rmSync(fullPath, { recursive: true })
            } else {
              fs.unlinkSync(fullPath)
            }

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))
          } catch (err: any) {
            res.writeHead(500)
            res.end(JSON.stringify({ success: false, message: err.message }))
          }
        })
        return
      }

    }

    const endUrl = `/${req.url?.split('/').at(-1) ?? ''}`
    let code
    let msg
    switch (endUrl) {
      case '/hello':
        // 新增：如果禁用了根路径，且当前访问的是根路径 (例如 /hello 而不是 /user/hello)，则拒绝
        if (!global.lx.config['user.enableRoot']) {
          const parts = pathname.split('/').filter(p => p)
          // parts.length <= 1 说明没有用户名部分，只有 'hello'
          if (parts.length <= 1) {
            code = 403
            msg = 'Root access disabled'
            break
          }
        }
        code = 200
        msg = SYNC_CODE.helloMsg
        break
      case '/id':
        // 新增：同上，对 /id 接口也进行同样的检查
        if (!global.lx.config['user.enableRoot']) {
          const parts = pathname.split('/').filter(p => p)
          if (parts.length <= 1) {
            code = 403
            msg = 'Root access disabled'
            break
          }
        }

        code = 200
        msg = SYNC_CODE.idPrefix + getServerId()
        break
      case '/ah':
        let targetUserName

        // 1. 尝试匹配用户路径 /<userName>/ah
        if (global.lx.config['user.enablePath']) {
          const parts = pathname.split('/').filter(p => p)
          // parts 应该是 ['username', 'ah']
          if (parts.length > 1 && parts[parts.length - 1] === 'ah') {
            targetUserName = decodeURIComponent(parts[parts.length - 2])
          }
        }

        // 2. 如果没有匹配到用户名（说明是访问的根路径 /ah，或者 URL 格式不对）
        if (!targetUserName) {
          // 如果未开启根路径模式，则拒绝访问
          if (!global.lx.config['user.enableRoot']) {
            res.writeHead(403)
            res.end('Access denied: Root path access is disabled. Please use /<username>/ah')
            return
          }
          // 如果开启了根路径，targetUserName 保持 undefined，authCode 会遍历尝试所有用户
        }

        // 将 targetUserName 传递给 authCode
        void authCode(req, res, global.lx.config.users, targetUserName)
        break
      default:
        // 如果设置了独立后台路径，兜底拦截根目录访问请求
        if (global.lx.config['admin.path'] && (pathname === '/' || pathname === '/index.html')) {
          code = 404
          msg = 'Not Found'
          break
        }

        // Serve static files
        // If root, serve index.html
        let filePath = path.join(process.cwd(), 'public', pathname === '/' ? 'index.html' : pathname)
        // Prevent directory traversal
        if (!filePath.startsWith(path.join(process.cwd(), 'public'))) {
          code = 403
          msg = 'Forbidden'
          break
        }

        // Check if file exists, if not fall back to 404 handled by serveStatic or check original logic
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          serveStatic(req, res, filePath)
          return
        }

        code = 404
        msg = 'Not Found'
        break
    }
    if (!code) return
    res.writeHead(code)
    res.end(msg)
    })
  })

  wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
  }) as unknown as LX.SocketServer

  // 在线指示通道：独立 WebSocketServer，不参与同步协议
  presenceWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
  })

  // WebDAV Sync Progress & Log Broadcast
  if (global.lx.webdavSync) {
    // 移除旧的监听器以防重复添加
    global.lx.webdavSync.removeAllListeners('progress')
    global.lx.webdavSync.removeAllListeners('log')

    global.lx.webdavSync.on('progress', (data: any) => {
      // Broadcast to WebSocket clients
      if (wss) {
        const msg = JSON.stringify({ type: 'webdav_progress', data })
        for (const client of wss.clients) {
          if (client.readyState === WebSocket.OPEN) {
            client.send(msg)
          }
        }
      }
      // Broadcast to SSE clients
      const sseMsg = `data: ${JSON.stringify(data)}\n\n`
      for (const client of sseClients) {
        client.write(sseMsg)
      }
    })

    global.lx.webdavSync.on('log', (log: any) => {
      const data = { type: 'sync_log', log }
      if (wss) {
        const msg = JSON.stringify({ type: 'webdav_log', data })
        for (const client of wss.clients) {
          if (client.readyState === WebSocket.OPEN) {
            client.send(msg)
          }
        }
      }
      const sseMsg = `data: ${JSON.stringify(data)}\n\n`
      for (const client of sseClients) {
        client.write(sseMsg)
      }
    })
  }

  wss.on('connection', function (socket: any, request) {
    socket.isReady = false
    socket.moduleReadys = {
      list: false,
      dislike: false,
    }
    socket.feature = {
      list: false,
      dislike: false,
    }
    socket.on('pong', () => {
      socket.isAlive = true
    })

    // const events = new Map<keyof ActionsType, Array<(err: Error | null, data: LX.Sync.ActionSyncType[keyof LX.Sync.ActionSyncType]) => void>>()
    // const events = new Map<keyof LX.Sync.ActionSyncType, Array<(err: Error | null, data: LX.Sync.ActionSyncType[keyof LX.Sync.ActionSyncType]) => void>>()
    // let events: Partial<{ [K in keyof LX.Sync.ActionSyncType]: Array<(data: LX.Sync.ActionSyncType[K]) => void> }> = {}
    let closeEvents: Array<(err: Error) => (void | Promise<void>)> = []
    let disconnected = false
    const msg2call = createMsg2call<LX.Sync.ClientSyncActions>({
      funcsObj: callObj,
      timeout: 120 * 1000,
      sendMessage(data: any) {
        if (disconnected) throw new Error('disconnected')
        void encryptMsg(socket.keyInfo, JSON.stringify(data)).then((data: string) => {
          // console.log('sendData', eventName)
          socket.send(data)
        }).catch(err => {
          syncLog.error('encrypt message error:', err)
          syncLog.error(err.message)
          socket.close(SYNC_CLOSE_CODE.failed)
        })
      },
      onCallBeforeParams(rawArgs: any[]) {
        return [socket, ...rawArgs]
      },
      onError(error: Error, path: string[], groupName: string | null) {
        const name = groupName ?? ''
        const userName = socket.userInfo?.name ?? ''
        const deviceName = socket.keyInfo?.deviceName ?? ''
        syncLog.error(`sync call ${userName} ${deviceName} ${name} ${path.join('.')} error:`, error)
        // if (groupName == null) return
        // // TODO
        // socket.close(SYNC_CLOSE_CODE.failed)
      },
    })
    socket.remote = msg2call.remote
    socket.remoteQueueList = msg2call.createQueueRemote('list')
    socket.remoteQueueDislike = msg2call.createQueueRemote('dislike')
    socket.addEventListener('message', ({ data }: any) => {
      if (typeof data != 'string') return
      void decryptMsg(socket.keyInfo, data).then((data) => {
        let syncData: any
        try {
          syncData = JSON.parse(data)
        } catch (err) {
          syncLog.error('parse message error:', err)
          socket.close(SYNC_CLOSE_CODE.failed)
          return
        }
        msg2call.message(syncData)
      }).catch(err => {
        syncLog.error('decrypt message error:', err)
        syncLog.error(err.message)
        socket.close(SYNC_CLOSE_CODE.failed)
      })
    })
    socket.addEventListener('close', () => {
      const err = new Error('closed')
      try {
        for (const handler of closeEvents) void handler(err)
      } catch (err: any) {
        syncLog.error(err?.message)
      }
      closeEvents = []
      disconnected = true
      msg2call.destroy()
      if (socket.isReady) {
        accessLog.info('deconnection', socket.userInfo.name, socket.keyInfo.deviceName)
        // events = {}
        if (!status.devices.map(d => getUserName(d.clientId)).filter(n => n == socket.userInfo.name).length) handleUnconnection(socket.userInfo.name)
      } else {
        const queryData = new URL(request.url as string, host).searchParams
        accessLog.info('deconnection', queryData.get('i'))
      }
    })
    socket.onClose = function (handler: typeof closeEvents[number]) {
      closeEvents.push(handler)
      return () => {
        closeEvents.splice(closeEvents.indexOf(handler), 1)
      }
    }
    socket.broadcast = function (handler: any) {
      if (!wss) return
      for (const client of wss.clients) handler(client)
    }

    void handleConnection(socket, request)
  })

  httpServer.on('upgrade', function upgrade(request, socket, head) {
    // ── 在线指示通道（独立于 lx 同步协议）──
    if ((request.url || '').startsWith('/ws/presence')) {
      const ticket = new URL(request.url || '/', 'http://localhost').searchParams.get('ticket') || ''
      const user = consumePresenceTicket(ticket)
      if (!user) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
        socket.destroy()
        return
      }
      delete request.headers['sec-websocket-extensions']
      presenceWss?.handleUpgrade(request, socket, head, ws => {
        presenceClients.set(ws, user)
        ws.on('close', () => {
          presenceClients.delete(ws)
          broadcastPresence()
        })
        ws.on('error', () => {
          presenceClients.delete(ws)
          try { ws.terminate() } catch { /* ignore */ }
        })
        // 客户端保活：收到任意消息回 pong 文本，忽略内容
        ws.on('message', () => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'presence', data: getPresenceSnapshot() }))
        })
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'presence', data: getPresenceSnapshot() }))
        }
        broadcastPresence()
      })
      return
    }

    socket.addListener('error', onSocketError)

    // 调用全局定义的 authConnection (在文件顶部约113行已经定义过)
    authConnection(request, (err, success) => {
      // 如果报错或者 success 为 false，则拒绝连接
      if (err || !success) {
        // console.log('Auth failed', err)
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
        socket.destroy()
        return
      }

      socket.removeListener('error', onSocketError)

      // 鉴权通过，升级协议
      // 强制删除压缩扩展头，防止 permessage-deflate 协商导致 "RSV1 must be clear" 错误
      delete request.headers['sec-websocket-extensions']
      wss?.handleUpgrade(request, socket, head, function done(ws) {
        wss?.emit('connection', ws, request)
      })
    })
  })

  const interval = setInterval(() => {
    wss?.clients.forEach(socket => {
      if (socket.isAlive == false) {
        syncLog.info('alive check false:', socket.userInfo.name, socket.keyInfo.deviceName)
        socket.terminate()
        return
      }

      socket.isAlive = false
      socket.ping(noop)
      if (socket.keyInfo.isMobile) socket.send('ping', noop)
    })
  }, 30000)

  wss?.on('close', function close() {
    clearInterval(interval)
  })

  httpServer.on('error', error => {
    console.log(error)
    reject(error)
  })

  httpServer.on('listening', () => {
    const addr = httpServer.address()
    // console.log(addr)
    if (!addr) {
      reject(new Error('address is null'))
      return
    }
    const bind = typeof addr == 'string' ? `pipe ${addr}` : `port ${addr.port}`
    startupLog.info(`Listening on ${ip} ${bind}`)
    // 启动自检：缓存/下载目录若未挂载到独立卷，会写进容器可写层（宿主看不到、重建即丢）
    try {
      checkPersistentVolumes()
    } catch (e: any) {
      console.warn('[挂载自检] 检查失败（不影响服务运行）:', e?.message || e)
    }
    resolve(null)
    // 播放侧账本落盘：把排序/沉底/冷却/档位短路的证据存下来，
    // 重启（换版本、容器自愈）后第一次取链直接用上次结论，不必重新踩坑
    try {
      startSourceLedgerPersist(global.lx.dataPath)
    } catch (e: any) {
      console.warn('[账本] 落盘初始化失败（不影响服务运行）:', e?.message || e)
    }
    void registerLocalSyncEvent(wss as LX.SocketServer)
    // 启动 21 分钟后跑一次缓存来源体检（dry-run）：老缓存可能混着音源兜底返回的别曲
    // （延迟值见 scheduleCacheAuditOnStartup 里的 1260000，与启动巡检错开）
    scheduleCacheAuditOnStartup()
    // 有声书推荐预热：别让用户第一次点「有声书」等一轮上游
    scheduleAudiobookWarmOnStartup()
    // 汽水待补：签名器在线且有清单时自己补，不用去后台点「补传」
    try {
      extraSources.prefetch.startAuto()
    } catch (e: any) {
      console.warn('[汽水待补] 自动补传启动失败（不影响服务运行）:', e?.message || e)
    }
    // 平台账号巡检：Cookie 过期是静默的，靠定时复查把它摆到界面上
    try {
      musicAccount.startAccountHealthCheck()
    } catch (e: any) {
      console.warn('[平台账号] 账号巡检启动失败（不影响服务运行）:', e?.message || e)
    }
    // 短期凭证主动保温：咪咕 pacmtoken 只有 2h，72h 巡检保不住，按表做 60 分钟心跳
    try {
      musicAccount.startAccountKeepalive()
    } catch (e: any) {
      console.warn('[平台账号] 短期凭证保温启动失败（不影响服务运行）:', e?.message || e)
    }
    // 酷狗概念版 VIP 自动补领：剩余不足阈值才领，避免把每日额度攒成「会员到 2027 年」
    try {
      musicAccount.startKugouLiteVipAutoClaim()
    } catch (e: any) {
      console.warn('[平台账号] 概念版自动补领启动失败（不影响服务运行）:', e?.message || e)
    }
    // 概念版登录态静默续期：App token 约 60 天过期，每账号每周随机续一次（过期只能重登）
    try {
      musicAccount.startKugouLiteTokenRefresh()
    } catch (e: any) {
      console.warn('[平台账号] 概念版登录态续期启动失败（不影响服务运行）:', e?.message || e)
    }
    // 酷我免费畅听：定时路径默认关（「有免费时长就停」的闸门），开了才排程
    try {
      musicAccount.scheduleNextKuwoFreeMode()
    } catch (e: any) {
      console.warn('[平台账号] 酷我畅听定时路径启动失败（不影响服务运行）:', e?.message || e)
    }
    // 酷狗标准版签到自动任务（默认关，开了才排程）
    try {
      musicAccount.scheduleNextKugouStdCheckIn()
    } catch (e: any) {
      console.warn('[平台账号] 酷狗标准版签到启动失败（不影响服务运行）:', e?.message || e)
    }
    // 酷狗标准版积分档位领奖（h5_act_claim，默认关，开了才排程）
    try {
      musicAccount.scheduleNextKugouH5Claim()
    } catch (e: any) {
      console.warn('[平台账号] 酷狗标准版积分领奖启动失败（不影响服务运行）:', e?.message || e)
    }
    // 酷狗标准版福利红卡 2238（默认开，开了才排程；风控/凭据熔断模块内自管）
    try {
      musicAccount.scheduleNextKugouStdRedCard()
    } catch (e: any) {
      console.warn('[平台账号] 酷狗标准版红卡启动失败（不影响服务运行）:', e?.message || e)
    }
    // 咪咕 AI豆自动兑换（默认关，开了才排程）
    try {
      musicAccount.scheduleNextMiguAiBean()
    } catch (e: any) {
      console.warn('[平台账号] 咪咕 AI豆自动兑换启动失败（不影响服务运行）:', e?.message || e)
    }
    // 咪咕日常任务定时轮：qsq/评论/饭点晚安打卡（默认开、幂等，北京时间 12:05/22:05）
    try {
      musicAccount.scheduleNextDailyTask()
    } catch (e: any) {
      console.warn('[平台账号] 咪咕日常任务启动失败（不影响服务运行）:', e?.message || e)
    }
    // 咪咕每日任务流水线（凌晨主体 → 早上签到联动补缺口 → 自动兑换；接管国风/日常/补领排程）
    try {
      musicAccount.scheduleNextMiguPipe()
    } catch (e: any) {
      console.warn('[平台账号] 咪咕每日流水线启动失败（不影响服务运行）:', e?.message || e)
    }
    // 统一告警聚合 flush 定时器（pushplus 推送窗口汇总）
    try {
      musicAccount.startNotifyFlush()
    } catch (e: any) {
      console.warn('[平台账号] 告警 flush 启动失败（不影响服务运行）:', e?.message || e)
    }
    // 网易云每日签到领奖：云贝签到/连签奖励/黑胶乐签/成长值/任务领奖（默认开、幂等）
    try {
      musicAccount.startNeteaseBenefits()
    } catch (e: any) {
      console.warn('[平台账号] 网易云每日签到领奖启动失败（不影响服务运行）:', e?.message || e)
    }
    // 网易云自动听歌刷等级（默认关，显式开启；有风控风险）
    try {
      musicAccount.startNeteaseListening()
    } catch (e: any) {
      console.warn('[平台账号] 网易云自动听歌启动失败（不影响服务运行）:', e?.message || e)
    }
  })

  host = `http://${ip.includes(':') ? `[${ip}]` : ip}:${port}`
  httpServer.listen(port, ip)
})

// [Subsonic 独立端口] 在独立监听端口上只暴露 Subsonic API。
// 鉴权复用 subsonic 自身 verifyAuth（subsonic.ts 内部实现）——只有携带合法 Subsonic 凭据(用户/密码/token)的请求才会被处理，
// 未通过鉴权的请求一律返回错误，从而实现「只允许 Subsonic 用户通过」。
const startSubsonicStandaloneServer = () => {
  const subEnabled = global.lx.config['subsonic.enable'] !== false
  const subPort = global.lx.config['subsonic.port']
  if (!subEnabled || !(typeof subPort === 'number' && subPort > 0)) return

  // 不绑定特定 IP：监听所有网卡，访问控制交由防火墙处理
  const subBindIP = '0.0.0.0'
  const subServer = http.createServer(async (req, res) => {
    // 与主端口一致的 CORS 头，兼容跨域 Subsonic 客户端
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', '*')
    res.setHeader('Access-Control-Allow-Private-Network', 'true')

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    try {
      const { subsonicHandler } = require('./subsonic')
      const urlObj = new URL(req.url ?? '', `http://${req.headers.host}`)

      // [路由守卫] 仅允许 /rest/{method} 形式的 Subsonic API 调用，其余路径一律 404。
      // 真正的 Subsonic 客户端请求形如 /rest/ping.view，会正常进入处理方法；
      // 浏览器裸访问（/、/rest、/rest/ 等）及爬虫请求返回「像资源不存在」的 404：
      // 只给状态码、不附带任何服务器说明文案，避免暴露「这是一个服务器 / 服务在响应」的特征。
      if (!/^\/rest\/.+/.test(urlObj.pathname)) {
        res.writeHead(404)
        res.end()
        return
      }

      // 直接交给 subsonic 处理；handleRequest 内部 verifyAuth 只会放行通过 Subsonic 鉴权的用户
      await subsonicHandler.handleRequest(req, res, urlObj)
    } catch (err: any) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Internal Server Error')
      }
    }
  })

  subServer.on('error', (err: any) => {
    global.lx.subsonicPortConflict = {
      port: subPort,
      error: err.code === 'EADDRINUSE' ? `端口 ${subPort} 已被占用` : (err.message || '端口绑定失败'),
      time: Date.now(),
    }
    startupLog.error(`Subsonic standalone server failed on ${subBindIP}:${subPort}: ${err.message}`)
    console.error('[Subsonic] 独立服务发生异常:', err)
  })

  subServer.listen(subPort, subBindIP, () => {
    global.lx.subsonicPortConflict = undefined
    startupLog.info(`Subsonic standalone server listening on ${subBindIP}:${subPort}`)
    console.log(`[Subsonic] 独立服务已监听: http://${subBindIP}:${subPort}`)
  })
}

// const handleStopServer = async() => new Promise<void>((resolve, reject) => {
//   if (!wss) return
//   for (const client of wss.clients) client.close(SYNC_CLOSE_CODE.normal)
//   unregisterLocalSyncEvent()
//   wss.close()
//   wss = null
//   httpServer.close((err) => {
//     if (err) {
//       reject(err)
//       return
//     }
//     resolve()
//   })
// })

// export const stopServer = async() => {
//   codeTools.stop()
//   if (!status.status) {
//     status.status = false
//     status.message = ''
//     status.address = []
//     status.code = ''
//     sendStatus(status)
//     return
//   }
//   console.log('stoping sync server...')
//   await handleStopServer().then(() => {
//     console.log('sync server stoped')
//     status.status = false
//     status.message = ''
//     status.address = []
//     status.code = ''
//   }).catch(err => {
//     console.log(err)
//     status.message = err.message
//   }).finally(() => {
//     sendStatus(status)
//   })
// }

export const startServer = async (port: number, ip: string) => {
  // Initialize file cache settings from global config
  if (global.lx.config) {
    if (global.lx.config.serverCacheLocation) fileCache.setCacheLocation(global.lx.config.serverCacheLocation)
    global.lx.config['cache.namingPattern'] = fileCache.setNamingPattern(global.lx.config['cache.namingPattern'])

    // Background sync cache index for active users
    if (global.lx.config.users) {
      for (const user of global.lx.config.users) {
        void fileCache.syncCacheIndex(user.name)
      }
    }
  }

  // [新增] 注入歌词获取钩子：用于服务器缓存时自动嵌入 USLT 标签
  // SDK 的 getLyric() 返回 { promise, cancel }，必须 await .promise
  fileCache.setLyricFetcher(async (songInfo: any) => {
    try {
      const source = songInfo.source
      // 额外音源（汽水 / B站）不在 musicSdk 里：以前一律落到下面「不支持的音源」，
      // 汽水歌永远没有歌词。汽水自己带逐字歌词端点（H5 → SEO 兜底），这里分发过去。
      if (source && extraSources.isExtraSource(source)) {
        const lx = await extraSources.getLyric(source, songInfo).catch(() => null)
        const text = lx?.lyric || null
        console.log(`[歌词抓取] ${extraSources.displayName(source)}: ${text ? text.length + ' 字符' : '无歌词'}（${songInfo.name || ''}）`)
        return text
      }
      if (!source || !musicSdk[source] || !musicSdk[source].getLyric) {
        console.log(`[歌词抓取] 跳过: 不支持的音源 "${source}"`)
        return null
      }
      // [Fix] Strip source prefix from songmid (e.g. "tx_004bd0..." -> "004bd0...")
      // 归一化为字符串：网易云等平台的 songmid 是纯数字（如 1903149553），
      // 直接调用 .startsWith 会抛 "songmid.startsWith is not a function"，导致歌词抓取整体失败。
      // 少数平台把 id 包在对象里（{ songmid }），这里一并展平。
      let rawId: any = songInfo.songmid ?? songInfo.id ?? ''
      if (rawId && typeof rawId === 'object') rawId = rawId.songmid ?? rawId.id ?? ''
      let songmid: string = String(rawId)
      const sourcePrefix = `${source}_`
      if (songmid.startsWith(sourcePrefix)) songmid = songmid.slice(sourcePrefix.length)
      if (!songmid) {
        console.log(`[歌词抓取] 跳过: 歌曲 songmid 为空`)
        return null
      }
      console.log(`[歌词抓取] 正在获取歌词: ${source}_${songmid} (${songInfo.name})`)
      const requestObj = musicSdk[source].getLyric({
        songmid,
        name: songInfo.name || '',
        singer: songInfo.singer || '',
        hash: songInfo.hash || '',
        interval: songInfo.interval || '',
      })
      const result = await requestObj.promise
      const lyricText = result?.lyric || result?.lrc || null
      console.log(`[歌词抓取] 获取结果: ${lyricText ? lyricText.length + ' 字符' : '无歌词'}`)
      return lyricText
    } catch (e: any) {
      console.warn(`[歌词抓取] 抓取失败 (${songInfo.name}):`, e.message || e)
      return null
    }
  })

  // if (status.status) await handleStopServer()

  startupLog.info(`starting sync server in ${process.env.NODE_ENV == 'production' ? 'production' : 'development'}`)
  const proxyEnabled = global.lx.config['proxy.all.enabled']
  const proxyAddress = global.lx.config['proxy.all.address']
  console.log(`[网络代理] 音乐 SDK 代理状态: ${proxyEnabled ? `已启用 (${proxyAddress})` : '未启用'}`)
  startupLog.info(`Music SDK Proxy: ${proxyEnabled ? `Enabled (${proxyAddress})` : 'Disabled'}`)
  try {
    await musicSdk.init()
    startupLog.info('musicSdk initialized')
  } catch (err) {
    startupLog.error('musicSdk init failed:', err)
  }

  // 初始化自定义源
  try {
    console.log('[服务] 正在初始化自定义源...')
    // 先读回上次运行的慢源记录：加载完音源后会按它把已知慢源预置进独立线程，
    // 避免重启后第一次搜索又把主线程卡十几秒（246 实测 11934ms）
    loadGovernorState()
    // 读回已学到的「响应体上限」：否则重启后第一轮健康探测又会拿到 4.26MB 卡 8 秒
    // （豆包定制[聚合音源] 实测，2026-11-13）。必须在 initUserApis 之前，加载期就可能发请求。
    loadPersistedAdaptiveLimits()
    // 修改：不传参数，默认加载 open + 所有用户源
    await initUserApis()
    console.log('[服务] 自定义源初始化完成')
  } catch (err: any) {
    console.error('[服务] 初始化自定义源失败:', err.message)
  }

  // [Fix] 服务启动时从 _open 用户 settings.json 读取 serverCacheLocation 并预初始化 fileCache，
  // 避免前端初始化同步时因服务端内存状态（默认 'root'）与持久化设置不一致而触发权限检查返回 403
  try {
    const openUserSpace = getUserSpace('_open')
    const settingsPath = path.join(openUserSpace.dataManage.userDir, File.userSettingsJSON)
    if (fs.existsSync(settingsPath)) {
      const savedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
      if (savedSettings.serverCacheLocation) {
        fileCache.setUserCacheLocation('_open', savedSettings.serverCacheLocation)
        console.log(`[缓存] 从配置恢复服务器缓存路径: ${savedSettings.serverCacheLocation}`)
      }
      if (savedSettings.serverCacheNamingPattern) {
        const normalizedNamingPattern = fileCache.setUserNamingPattern('_open', savedSettings.serverCacheNamingPattern)
        console.log(`[缓存] 从配置恢复缓存文件命名模式: ${normalizedNamingPattern}`)
      }
    }
  } catch (err: any) {
    console.warn('[缓存] 恢复缓存设置失败:', err.message)
  }

  // 恢复登录会话：容器重启后用户不必重新登录（否则前端会拿着失效 token 一路 401，
  // 表现为「已缓存的歌也播不了 + 一直在智能换源 + 菜单点不动」）
  try {
    const restored = loadPersistedSessions(USER_SESSION_TTL)
    let count = 0
    for (const [token, session] of restored) {
      userSessions.set(token, session)
      count++
    }
    if (count > 0) {
      console.log(`[会话] 已恢复 ${count} 个登录会话（重启不再踢人下线）`)
      startupLog.info(`Restored ${count} user session(s) from disk`)
    }
  } catch (err: any) {
    console.warn('[会话] 恢复登录会话失败:', err?.message || err)
  }

  serverDownloadQueue.initialize(async task => {
    audiobookOfflineIndex.reconcileAll()
    // 有声书离线章节：按源策略直调取链器，禁跨源换源/音质降级，避免把别书写入离线缓存
    if (task.courseKind === 'audiobook' && task.offlineMeta) {
      const policy = cachePolicyOf(task.source || '')
      if (!policy.enabled) throw new Error(`该源暂未开放有声书离线缓存: ${task.source || ''}`)
      if (policy.resolverKind === 'bili') {
        const songInfo = task.songInfo || {}
        const url = await biliExtra.getAudioUrl(songInfo, '128k', musicAccount.getCookie('bili') || '')
        return { url: url.url, quality: '128k', songInfo, requestedSource: 'bili', downloadSource: 'bili' }
      }
      if (policy.resolverKind === 'kw') {
        // 酷我离线章节：只走原曲 kw 通道，禁跨源/跨书换源；不命中则显式报错而不是拿别书顶替
        const songInfo = task.songInfo || {}
        const resolved = await resolveServerSong(songInfo, '128k', task.username === '_open' ? 'open' : task.username, false)
        if (resolved.requestedSource !== 'kw' || resolved.songInfo?.source !== 'kw') {
          throw new Error('酷我章节原源取链失败，禁止跨源换书缓存')
        }
        return { url: resolved.url, quality: resolved.quality, songInfo: resolved.songInfo, requestedSource: 'kw', downloadSource: resolved.downloadSource }
      }
      if (policy.resolverKind === 'mg') {
        // 咪咕长音频：匿名 download-url/by-songid 现算明文 mp3，不碰音乐账号 pacmtoken 通道
        const songInfo = task.songInfo || {}
        const songId = String(songInfo._mgAudiobookSongId || songInfo.songId || songInfo.id || '')
        if (!songId) throw new Error('咪咕有声书章节缺少 songId')
        const url = await miguAudiobook.miguAudiobookUrl(songId)
        return { url, quality: '128k', songInfo, requestedSource: 'mg', downloadSource: 'mg' }
      }
      if (policy.resolverKind === 'wy') {
        // 网易云电台节目：只走原曲 wy 通道，禁跨源换书；取链前查一次节目付费标记
        const songInfo = task.songInfo || {}
        const wy = require('../modules/utils/musicSdk/wy').default || require('../modules/utils/musicSdk/wy')
        const radio = await wy.djRadio.getPrograms(String(task.offlineMeta?.bookId || ''), 1, 100, musicAccount.getCookie('wy') || '').catch(() => null)
        const program = (radio?.list || []).find((p: any) => String(p.id) === String(songInfo.id || songInfo.songmid))
        if (program?.needPay) throw new Error('网易云该节目需黑胶 VIP，禁止离线缓存')
        const resolved = await resolveServerSong(songInfo, '128k', task.username === '_open' ? 'open' : task.username, false)
        if (resolved.requestedSource !== 'wy' || resolved.songInfo?.source !== 'wy') {
          throw new Error('网易云章节原源取链失败，禁止跨源换书缓存')
        }
        return { url: resolved.url, quality: resolved.quality, songInfo: resolved.songInfo, requestedSource: 'wy', downloadSource: resolved.downloadSource }
      }
      if (policy.resolverKind === 'qq') {
        // QQ 有声书免费章：仅走原曲 tx 通道，禁跨源换书；付费/试听章由入队闸门拒绝
        const songInfo = task.songInfo || {}
        if (Number(songInfo._qqPriceTrack) > 0 || Number(songInfo._qqSizeTry) > 0 || songInfo._abNeedPay === true) {
          throw new Error('QQ 该章节需会员/单购或仅试听，禁止离线缓存')
        }
        // detailQQ 生成 songInfo.source='tx'，离线入队归一成 'qq'；tx 账号通道只认 'tx'，
        // 此处还原为 'tx' 再取链，避免误报「未找到支持 qq 平台」。
        const txSongInfo = { ...songInfo, source: 'tx' }
        const resolved = await resolveServerSong(txSongInfo, '128k', task.username === '_open' ? 'open' : task.username, false)
        if (resolved.requestedSource !== 'tx' || resolved.songInfo?.source !== 'tx') {
          throw new Error('QQ 章节原源取链失败，禁止跨源换书缓存')
        }
        return { url: resolved.url, quality: resolved.quality, songInfo: resolved.songInfo, requestedSource: 'qq', downloadSource: resolved.downloadSource }
      }
      if (policy.resolverKind === 'gateway') {
        // 网关白名单插件：全部经 /audio 现取现用（同源代理化），禁跨源换书；
        // 试听/付费信号由 detailGateway 的 permission 与 /audio 二次判定双重把关。
        const songInfo = task.songInfo || {}
        if (songInfo._abNeedPay === true || songInfo._abIsPreview === true || songInfo._abSampleDuration) {
          throw new Error('网关该章节需付费或仅试听，禁止离线缓存')
        }
        const audio = await gwAdapter.gatewayAudio(String(songInfo._gwChapterId || songInfo.id || ''))
        if (!audio?.url) throw new Error('网关取链为空')
        // 取链后二次试听护栏：audiopay/buy_key、_preview_/trial/sample、
        // 或 388KB 级试听（时长已知且估算码率 <64kbps）一律拒落盘，避免「假整集」长期留在 NAS。
        const audioUrl = String(audio.url || '')
        if (/audiopay\/[^\s]*buy_key=|\/_preview_|\/trial|\/sample/i.test(decodeURIComponent(audioUrl))) {
          throw new Error('网关返回试听/付费片段，禁止离线缓存')
        }
        const declaredSec = Number(songInfo._abDeclaredDuration || songInfo._gwDuration || 0) || 0
        const contentLen = Number(audio?.headers?.['content-length'] || 0) || 0
        if (declaredSec > 60 && contentLen > 0 && (contentLen * 8) / declaredSec / 1000 < 64) {
          throw new Error('网关返回低码率试听片段，禁止离线缓存')
        }
        return { url: audioUrl, quality: '128k', songInfo, requestedSource: 'gateway', downloadSource: 'gateway' }
      }
      throw new Error(`未实现的离线取链策略: ${policy.resolverKind}`)
    }
    const songInfo = normalizeSongInfo(task.songInfo)
    const apiUsername = task.username === '_open' ? 'open' : task.username
    const resolved = await resolveServerSong(songInfo, task.requestedQuality, apiUsername, true)
    return {
      url: resolved.url,
      quality: resolved.quality,
      songInfo: resolved.songInfo,
      requestedSource: resolved.requestedSource,
      downloadSource: resolved.downloadSource,
      sourceName: resolved.sourceName,
    }
  })

  // 注入同步下载引擎的 resolver（低耦合：由此处唯一注入）
  setSongResolver(async (songInfo, quality, username) => {
    const apiUsername = username === '_open' ? 'open' : username
    const resolved = await resolveServerSong(normalizeSongInfo(songInfo), quality, apiUsername, true)
    return {
      url: resolved.url,
      quality: resolved.quality,
      songInfo: resolved.songInfo,
    }
  })

  remasterQueue.initialize(async (songInfo, requestedQuality, username) => {
    const apiUsername = username === '_open' ? 'open' : username
    const resolved = await resolveServerSong(songInfo, requestedQuality, apiUsername, true)
    return {
      url: resolved.url,
      quality: resolved.quality,
    }
  })

  await handleStartServer(port, ip).then(async () => {
    // console.log('sync server started')
    status.status = true
    status.message = ''
    scheduler.startScheduler()
    status.address = ip == '0.0.0.0' ? getAddress() : [ip]

    // [Subsonic 独立端口] 主端口就绪后启动（独立端口失败不影响主服务）
    startSubsonicStandaloneServer()



    // void generateCode()
    // codeTools.start()
  }).catch(err => {
    console.error('[服务] 启动同步服务异常:', err)
    status.status = false
    status.message = err.message
    status.address = []
    // status.code = ''
  })
  // .finally(() => {
  //   sendStatus(status)
  // })
}

export const getStatus = (): LX.Sync.Status => status

// export const generateCode = async() => {
//   status.code = handleGenerateCode()
//   sendStatus(status)
//   return status.code
// }

export const getDevices = async (userName: string) => {
  const userSpace = getUserSpace(userName)
  return userSpace.getDecices()
}

export const removeDevice = async (userName: string, clientId: string) => {
  if (wss) {
    for (const client of wss.clients) {
      if (client.userInfo?.name == userName && client.keyInfo?.clientId == clientId) client.close(SYNC_CLOSE_CODE.normal)
    }
  }
  const userSpace = getUserSpace(userName)
  await userSpace.removeDevice(clientId)
}

// ===== 缓存生命周期自动过期清理任务 (支持 0 永久保留) =====
const getCacheRetentionMs = () => {
  const daysConfig = global.lx.config && typeof global.lx.config['cache.maxAgeDays'] !== 'undefined'
    ? Number(global.lx.config['cache.maxAgeDays'])
    : 14
  if (isNaN(daysConfig) || daysConfig <= 0) return 0 // 0 表示永久保留，不清理
  return daysConfig * 24 * 60 * 60 * 1000
}

const cleanExpiredCacheFiles = async () => {
  try {
    const retentionMs = getCacheRetentionMs()
    if (retentionMs === 0) {
      // 设置为 0，永久保留缓存
      return
    }

    const cacheDirs = [
      path.join(process.cwd(), 'cache'),
      path.join(global.lx.dataPath, 'cache'),
    ]
    const now = Date.now()
    let totalCleaned = 0
    let totalBytesFreed = 0

    const scanAndCleanAsync = async (dir: string) => {
      try {
        const exists = await fs.promises.access(dir).then(() => true).catch(() => false)
        if (!exists) return
        const entries = await fs.promises.readdir(dir, { withFileTypes: true })
        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name)
          if (entry.isDirectory()) {
            await scanAndCleanAsync(fullPath)
            await new Promise(resolve => setImmediate(resolve))
          } else if (entry.isFile()) {
            if (entry.name === 'cache_index.json' || entry.name.endsWith('.json')) continue
            try {
              const stats = await fs.promises.stat(fullPath)
              const fileTime = Math.max(stats.atimeMs || 0, stats.mtimeMs || 0)
              if (now - fileTime > retentionMs) {
                await fs.promises.unlink(fullPath)
                totalCleaned++
                totalBytesFreed += stats.size
              }
            } catch (e) { }
          }
        }
      } catch (e) { }
    }

    const uniqueDirs = Array.from(new Set(cacheDirs))
    for (const d of uniqueDirs) {
      await scanAndCleanAsync(d)
    }
    if (totalCleaned > 0) {
      const retentionDays = Math.round(retentionMs / (24 * 60 * 60 * 1000))
      console.log(`[文件缓存] [${retentionDays}天过期清理] 成功清理 ${totalCleaned} 个过期缓存音频/歌词文件 (释放 ${(totalBytesFreed / 1024 / 1024).toFixed(2)} MB)`)
    }
  } catch (err) {
    console.error('[文件缓存] 自动清理异常:', err)
  }
}

setTimeout(() => void cleanExpiredCacheFiles(), 10000)
setInterval(() => void cleanExpiredCacheFiles(), 12 * 60 * 60 * 1000)
