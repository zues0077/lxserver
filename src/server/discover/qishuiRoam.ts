/**
 * 汽水「熟悉 / 尝鲜」漫游（A1 移植上游车机协议，按我们的 soda 音源体系适配）。
 *
 * 关键事实（2026-12-03 实测）：
 *  - 网页端 /luna/pc/discover/mix、/luna/pc/charts 已 404（我们现有 soda.ts 注释）；
 *  - 车机开放平台 /api/luna/v1/platform/feed/song-tab/ 匿名可用（err_no=0，返回真实曲目）。
 *  - 因此只移植匿名 token + feed 的最小集；不搬上游的扫码登录 / P-256 guard / access_ticket
 *    刷新那一整套（那是账号模式才需要，我们已有 musicAccount/store.ts 的汽水 Cookie 体系）。
 *
 * 我们的适配：曲目 source 用 'soda'（不是上游的 'qishui'）、id 用 `soda_<纯数字>`，
 * 与 extraSources/index.ts 的 normalizeExtraSourceId 和 fileCache 索引口径一致，
 * 这样漫游结果能直接被我们现有的全音源取链链路播放。
 */
import { randomBytes } from 'node:crypto'
import { httpFetch } from '../../modules/utils/request'

const UA = 'LunaOpenSDK/1.0.10'
const PREFIX = '/api/luna/v1/platform'
const COMMON: Record<string, string> = {
  aid: '765213',
  app_id: '765213',
  app_name: 'byte_autoservice_lite',
  version_code: '100010',
  version_name: '1.0.10',
  channel: 'bydSong',
  sdk_aid: '753999',
  caller_name: 'luna_open_sdk',
  sdk_version_code: '100000100',
  sdk_version_name: '0.0.1',
  sdk_channel: 'Test',
  vehicle_type: 'BYD',
  device_brand: 'BYD',
}

const TIMEOUT = 10000
// 匿名设备 id：19 位、首位非 0（与上游 createDeviceId 同口径），进程内固定
const DEVICE_ID = '1' + Array.from(randomBytes(18), b => String(b % 10)).join('')
let tokenCache: { value: string; expiresAt: number } | null = null

function carQuery(extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    ...COMMON,
    device_id: DEVICE_ID,
    did: DEVICE_ID,
    iid: DEVICE_ID,
    vehicle_id: `qishui-${DEVICE_ID}`,
    _timestamp: String(Math.floor(Date.now() / 1000)),
    _nonce: String(randomBytes(2).readUInt16BE()),
    ...extra,
  })
  return params.toString()
}

async function jsonPost(url: string, body: any, headers: Record<string, string> = {}): Promise<any> {
  const res: any = await (httpFetch(url, {
    method: 'POST',
    timeout: TIMEOUT,
    headers: { 'user-agent': UA, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  } as any) as any).promise
  const parsed = typeof res?.body === 'string' ? JSON.parse(res.body) : res?.body
  return parsed || {}
}

async function getClientToken(force = false): Promise<string> {
  if (!force && tokenCache && tokenCache.expiresAt > Date.now() + 60_000) return tokenCache.value
  const url = `https://open.qishui.com${PREFIX}/client/token/get/?${carQuery({ trigger_type: 'cold_start' })}`
  const res: any = await (httpFetch(url, { method: 'GET', timeout: TIMEOUT, headers: { 'user-agent': UA } } as any) as any).promise
  const data = typeof res?.body === 'string' ? JSON.parse(res.body) : res?.body
  const token = String(data?.client_token || '')
  if (!token) throw new Error('汽水漫游 token 获取失败')
  tokenCache = { value: token, expiresAt: Date.now() + (Number(data?.expires_time) > 1e9 ? 3600_000 : 3600_000) }
  return token
}

function resolveImage(urlInfo: any): string {
  if (!urlInfo) return ''
  if (typeof urlInfo === 'string') return urlInfo
  const urls: string[] = Array.isArray(urlInfo.urls) ? urlInfo.urls : []
  const uri = String(urlInfo.uri || '')
  if (urls.length && uri) {
    const base = urls[0].endsWith('/') ? urls[0] : `${urls[0]}/`
    const prefix = String(urlInfo.template_prefix || '').trim()
    const suffix = prefix ? `~${prefix}-resize:300:300.webp` : '~c5_300x300.webp'
    return `${base}${uri}${suffix}`
  }
  return urls[0] || ''
}

export function normalizeTrack(raw: any): any | null {
  const track = raw?.track_entity || raw?.entity?.track_wrapper?.track ||
    raw?.entity?.media?.track_entity || raw?.entity?.track || raw?.track || raw
  const base = track?.base_info || track
  const id = String(base?.id || track?.id || '').trim()
  const name = String(base?.name || track?.name || '').trim()
  if (!id || !name) return null
  const artists: any[] = track?.related_info?.artist_links || track?.artists || []
  const singer = artists.map((a: any) => String(a?.name || '').trim()).filter(Boolean).join('、') || '未知歌手'
  const albumName = String(track?.related_info?.album_link?.name || track?.album?.name || '').trim()
  const img = resolveImage(track?.display_info?.cover_url || track?.album?.url_cover || track?.album?.cover_url || track?.cover_url)
  const durationMs = Number(base?.duration_ms ?? track?.duration_ms ?? track?.duration ?? 0)
  const interval = durationMs > 0 ? `${Math.floor(durationMs / 60000)}:${String(Math.floor((durationMs % 60000) / 1000)).padStart(2, '0')}` : ''
  return {
    id: `soda_${id}`,
    songId: id,
    name,
    singer,
    albumName,
    interval,
    img,
    source: 'soda',
    _discoverSource: 'qishui_roam',
    meta: { songId: id, qishuiTrackId: id, albumName, picUrl: img },
  }
}

/** 熟悉 / 尝鲜漫游曲目。preference 缺省 familiar；scene 为数字场景 id（场景优先于熟悉/尝鲜）。 */
export async function fetchQishuiRoam(options: {
  preference?: 'familiar' | 'fresh'
  scene?: string
  count?: number
  requestCount?: number
} = {}): Promise<any[]> {
  const { preference = 'familiar', scene, count = 20, requestCount = 1 } = options
  const hasScene = Boolean(scene && /^\d+$/.test(String(scene)))
  const token = await getClientToken()
  const body = {
    played_media: [],
    is_first_request: requestCount <= 1,
    with_client_cache: requestCount > 1,
    is_did_first_request: false,
    count: Math.min(Math.max(count, 1), 30),
    feed_preference: {
      scene_mode_id: hasScene ? Number(scene) : null,
      scene_mode_select_time: hasScene ? Date.now() : null,
      preference_mode: hasScene ? null : (preference === 'fresh' ? 'fresh' : 'familiar'),
      total_request_count: requestCount,
      preference_mode_request_count: requestCount,
      current_mode_request_count: requestCount,
    },
  }
  const url = `https://open.douyin.com${PREFIX}/feed/song-tab/?${carQuery()}`
  const data = await jsonPost(url, body, { 'access-token': token })
  const code = Number(data?.err_no ?? data?.data?.error_code ?? 0)
  if (code) {
    if (code === 28001008) { tokenCache = null; throw new Error('汽水漫游 token 已过期，请重试') }
    throw new Error(`汽水漫游失败：${data?.err_msg || data?.data?.error_msg || code}`)
  }
  const payload = data?.data || data || {}
  const items: any[] = Array.isArray(payload.items) ? payload.items : []
  return items
    .filter(item => !item?.type || item.type === 'track')
    .map(normalizeTrack)
    .filter((t): t is any => t !== null)
}

/** 场景模式列表（可选，用于前端展示场景入口）。 */
export async function fetchQishuiScenes(): Promise<any[]> {
  const token = await getClientToken()
  const url = `https://open.douyin.com${PREFIX}/feed/mode/?${carQuery()}`
  const data = await jsonPost(url, {}, { 'access-token': token })
  const blocks: any[] = Array.isArray(data?.data?.feed_mode_block) ? data.data.feed_mode_block : (Array.isArray(data?.feed_mode_block) ? data.feed_mode_block : [])
  const scenes: any[] = []
  for (const block of blocks) {
    for (const item of block?.feed_mode || []) {
      const mode = item?.entity?.feed_mode
      const id = mode?.scene_mode?.scene_mode_id
      if (id == null) continue
      scenes.push({ id: String(id), name: String(mode.text || ''), group: String(block?.title || '场景音乐'), img: resolveImage(mode.url_info) })
    }
  }
  return scenes
}

/** 安全画像：只回前端需要的开关状态，绝不含 token / 凭据。 */
export function safeRoamProfile(preference: 'familiar' | 'fresh' = 'familiar') {
  return { enabled: true, preference, mode: 'anonymous', hasAccount: false }
}
