/**
 * 平台账号取链 —— 对外入口
 *
 * 职责边界：
 *   - 只负责「用自己的账号能不能拿到更好的链接」，拿到就交给播放链路；
 *   - 拿不到就返回 null，由自定义音源继续兜底，绝不在这里抛错打断取链。
 *
 * 之所以做成「独立模块 + 单一入口」，是为了不侵入内置 musicSdk：
 * 上游 musicSdk 需要经常被原作者的新版本覆盖，任何改动都会在覆盖时丢失。
 */

import * as netease from './resolvers/netease'
import { syncLog } from '../../utils/log4js'
import * as qq from './resolvers/qq'
import * as kuwo from './resolvers/kuwo'
import * as kugou from './resolvers/kugou'
import * as migu from './resolvers/migu'
import * as bilibili from './resolvers/bilibili'
import * as soda from './resolvers/soda'
import * as kglite from './resolvers/kglite'
import { PLATFORMS, isSupportedSource, getPlatform } from './platforms'
import { hasLoginKey, parseCookie, withCookieRotation } from './http'
import { normalizeCookieInput, formatLabel } from './cookieParse'
import * as store from './store'
import { recordKugouLiteClaim, getKugouLiteClaimReport, markKugouLiteAdExhausted, isKugouLiteAdExhaustedToday, saveKugouLiteLastRound, getKugouLiteLastRound } from './kgliteLedger'
import type { KugouLiteClaimReport } from './kgliteLedger'
import { extractAccountIdentity } from './identity'
import { classifyQqCookie } from './qqCookieKind'
import * as qrLogin from './qrLogin'
import { summarize, isSnapshotFromOtherVersion } from './health'
import type { HealthSummary, AccountHealth } from './health'
import { getAppVersion } from '../../utils/version'
import { isUserAllowed } from './permission'
import { maybeClaimKuwoFreeModeOnDemand } from './kuwoFreeMode'
import { maybeRedeemMiguAiBeanOnDemand } from './miguAiBeanSchedule'
import type { AccountResolveResult, AccountInfo, PlatformResolver } from './types'

export { PLATFORMS, getPlatform, isSupportedSource } from './platforms'
/** 概念版搜索直接复用 resolver 的实现（与取链同签名体系） */
export { kglite }
export { pickPacmTokenFromHeaders, mergePacmToken } from './resolvers/migu'
/** 取主账号 Cookie（搜索用，与取链同凭据） */
export const getCookie = store.getCookie
/** 写回主账号 Cookie（短期凭证轮换用，如咪咕 pacmtoken） */
export const setCookie = store.setCookie
export type { AccountResolveResult, AccountInfo } from './types'

/** 平台 id → 解析器。新增平台时在这里补一行即可。 */
const RESOLVERS: Record<string, PlatformResolver> = {
  // 网易 resolver 会给网络异常加 verified:'network_error'（公共 AccountInfo 类型未含该值），
  // 这里局部断言放行；健康分类只按标记分流，不影响其他平台。
  wy: netease as unknown as PlatformResolver,
  tx: qq,
  kw: kuwo,
  kg: kugou,
  kglite: kglite,
  mg: migu,
  bili: bilibili,
  soda: soda,
}

/**
 * 一个 source 可以走多个账号通道，按顺序尝试。
 *
 * 酷狗特例：概念版（kglite）与标准版（kg）是同一套曲库、两套登录态与两套取链协议。
 * 概念版能拿 OGG 320k 与 16/24bit 无损（标准版自定义源最高只有 320k 有损），
 * 所以放在前面优先尝试；失败再退回标准版账号，最后才交给自定义源。
 * 两个通道各自独立配置，互不影响。
 */
const CHANNEL_CHAIN: Record<string, string[]> = {
  kg: ['kglite', 'kg'],
}

/** 该 source 的账号通道尝试顺序 */
export function channelIdsFor(source: string): string[] {
  const chain = CHANNEL_CHAIN[source]
  return chain && chain.length ? chain : [source]
}

/** 会员状态缓存：避免每首歌都去探一次会员接口 */
const vipCache = new Map<string, { at: number; isVip: boolean }>()
const VIP_CACHE_TTL = 10 * 60 * 1000

function config(): any {
  return global.lx?.config || {}
}

/** 总开关：未开启时整条账号通道不参与取链 */
export function isEnabled(): boolean {
  return config()['musicAccount.enabled'] === true
}

/**
 * 定时巡检开关（默认开）。
 *
 * 用户 2026-10-30 明确：账号每天被自动探测太频繁，希望能自己决定要不要自动巡检。
 * 关掉后**启动首查与定时巡检都不跑**，失效发现只剩两条路：
 *   ① 取链失败时的当场单账号复核（probeAccountAfterFailure）
 *   ② 面板上的手动「立即检查」
 * 手动检查走 force，不受这个开关影响 —— 用户点了按钮就应该真的去查。
 */
export function isHealthCheckEnabled(): boolean {
  return config()['musicAccount.healthCheckEnabled'] !== false
}

/** 是否有一轮巡检正在跑（前端据此轮询刷新，而不是干等一个长连接） */
let healthRunning = false

export function isHealthChecking(): boolean {
  return healthRunning
}

/**
 * 该 source 当前能否走账号通道（开关开 + 平台受支持 + 已配置账号）。
 * 供上层路由判断「没有自定义源时还要不要试账号」。
 *
 * 按通道链判断：酷狗配了概念版账号也算「有账号」，
 * 否则会出现「明明配了概念版却提示没账号」的误判。
 */
export function hasAccount(source: string): boolean {
  return channelIdsFor(source).some(id => store.hasAccount(id))
}

/** 是否「首选自己账号」；关闭则退化为「自定义源失败后才尝试账号」 */
export function isPriority(): boolean {
  return config()['musicAccount.priority'] !== false
}

/** 取链超时上限 */
function timeoutMs(): number {
  const n = Number(config()['musicAccount.timeoutMs'])
  return Number.isFinite(n) && n >= 3000 ? n : 15000
}

/**
 * 尝试用已配置的平台账号取播放链接。
 *
 * @returns 成功返回结果；「未启用 / 未配置 / 不支持 / 失败」一律返回 null，
 *          由调用方继续走自定义音源。
 */
export async function tryResolveByAccount(
  source: string,
  songInfo: any,
  quality: string,
  opts: { allowPromote?: boolean } = {},
): Promise<AccountResolveResult | null> {
  if (!isEnabled()) return null
  if (!isSupportedSource(source)) return null

  const ids = channelIdsFor(source).filter(id => RESOLVERS[id] && store.getCookie(id))
  if (!ids.length) return null

  // 通道链上可能有多个平台，各分一份预算，避免第一个卡住把整首歌的取链预算吃干
  const total = timeoutMs()
  const perChannel = ids.length > 1 ? Math.max(5000, Math.floor(total / ids.length)) : total

  for (const id of ids) {
    const resolver = RESOLVERS[id]
    const cookie = store.getCookie(id)
    const name = getPlatform(id)?.name ?? id
    try {
      // 取链期间顺带采集「平台在响应头里轮换的 Cookie 字段」（会话/设备标识），
      // 成功后写回 —— 这是除咪咕外各平台唯一正确的保活方式：零额外请求。
      const rot = await withCookieRotation(
        cookie,
        getPlatform(id)?.cookieDomain ?? '',
        () => withDeadline(resolver.resolve(songInfo, quality, cookie), perChannel),
      )
      const result = rot.result
      if (result?.ok && result.url) {
        // 取链过程中平台续了新证：立刻写回主账号，下次播放就不用再换票。
        // 优先用解析器显式换来的票（咪咕 pacmtoken），其次用响应头里轮换的字段。
        const fresh = result.refreshedCookie || (rot.changed.length ? rot.cookie : '')
        if (fresh) {
          store.setCookie(id, fresh)
        }
        // 汽水特有：签名器通道（signer:*）才是「真的用上了账号」。
        // 命中 h5/seo 明文通道说明账号没起作用 —— 要么这首歌本来就免费，
        // 要么账号已经过期。交给 noteSodaAnonymousLink 统一判断并复核（30 分钟冷却）。
        if (id === 'soda') noteSodaAnonymousLink(result.via)
        console.log(`[平台账号] ✓ ${name} 取链成功（通道 ${result.via ?? '-'}，音质 ${result.quality ?? quality}${result.isVip ? '，会员' : ''}）`)
        // 让上层显示实际命中的平台（概念版 vs 标准版），而不是拿 source 反查
        return { ...result, accountName: name }
      }
      if (result?.error) {
        console.log(`[平台账号] ${name} 未取到链接：${result.error}`)
        probeAccountAfterFailure(id)
      }
    } catch (e: any) {
      const msg = e?.message || String(e)
      console.log(`[平台账号] ${name} 取链异常：${msg}`)
      probeAccountAfterFailure(id)
    }
  }

  // 所有通道都失败：若用户为该平台开了「主号失效自动切换」，再给自己一次机会。
  // 只在 allowPromote 时尝试，且内部有 10 分钟冷却 + 「先确认主号真的坏了」两道闸，
  // 避免唱到一首没版权的歌就把账号换掉（那会让后续播放整体漂移）。
  if (opts.allowPromote !== false) {
    let promoted = false
    for (const id of ids) {
      const res = await autoPromotePrimary(id)
      if (res.promoted) promoted = true
    }
    if (promoted) {
      return tryResolveByAccount(source, songInfo, quality, { allowPromote: false })
    }
  }
  return null
}

// ---- 主号失效自动切换 ----
//
// 为什么默认关：多账号之间来回漂移会让「同一首歌这次能播下次不能播」，排查成本极高。
// 所以只有用户给某个平台显式勾了「主号失效自动切换」才生效，且必须确认主号真的失效
// （调一次需登录接口），不能因为「这首歌没版权」就换号。

const lastPromoteAt = new Map<string, number>()
const PROMOTE_COOLDOWN_MS = 10 * 60 * 1000

export interface PromoteResult {
  promoted: boolean
  from?: string
  to?: string
}

export async function autoPromotePrimary(id: string): Promise<PromoteResult> {
  if (!store.isAutoSwitchEnabled(id)) return { promoted: false }
  if (!store.hasAccount(id)) return { promoted: false }

  const last = lastPromoteAt.get(id) ?? 0
  if (Date.now() - last < PROMOTE_COOLDOWN_MS) return { promoted: false }
  lastPromoteAt.set(id, Date.now())

  const items = store.listAccountItems(id)
  const primary = items.find(i => i.primary)
  if (!primary || items.length < 2) return { promoted: false }

  const name = getPlatform(id)?.name ?? id
  // 第一道闸：先确认主号是不是真的失效。主号正常还换号，属于把好号换掉。
  // 每次校验都给 6 秒上限 —— 这段跑在「取链失败」的路径上，不能让它把整首歌的等待时间拖长。
  const info = await withDeadline(verifyAccount(id, primary.id), 6000).catch(() => null)
  if (info?.ok) return { promoted: false }

  // 候选：已配置、没有明确坏掉（结构不对/已失效的不选），有 VIP 的排前面
  const candidates = items
    .filter(i => !i.primary && i.configured && i.health !== 'expired' && i.health !== 'structural')
    .sort((a, b) => {
      const vip = Number(!!b.lastVerify?.isVip) - Number(!!a.lastVerify?.isVip)
      if (vip) return vip
      return Number(b.health === 'ok') - Number(a.health === 'ok')
    })

  // 第二道闸：候选也必须现场验证通过才晋升，避免把另一个坏号扶正。
  // 最多试 2 个、每个 6 秒，避免「全平台都坏」时在这一步耗掉几十秒。
  for (const c of candidates.slice(0, 2)) {
    const ci = await withDeadline(verifyAccount(id, c.id), 6000).catch(() => null)
    if (!ci?.ok) continue
    const ok = store.setPrimaryAccount(id, c.id)
    if (!ok.success) return { promoted: false }
    // 会员缓存是按平台存的，换号后必须清掉，否则会拿旧号的 VIP 状态去判断音质
    vipCache.delete(id)
    console.log(`[平台账号] 自动切换｜${name}：主账号「${primary.label}」已失效，改用「${c.label}」`)
    return { promoted: true, from: primary.label, to: c.label }
  }
  console.log(`[平台账号] 自动切换｜${name}：主账号「${primary.label}」可能已失效，但没有可用的备号`)
  return { promoted: false }
}

/**
 * 取链失败后，后台复核一次账号登录态。
 *
 * 为什么不用「报错文案里有没有『失效』」来判断：各平台 resolver 的兜底文案是**含糊**的，
 * 比如酷我是「多为版权受限、需要会员或 Cookie 失效」、QQ 是「多为付费/版权受限曲目…
 * 或 Cookie 已过期」——同一句话既可能是歌的问题也可能是账号的问题。按关键词标记，
 * 唱一首没版权的歌就能把好账号标成「已失效」，比不提示更糟。
 *
 * 所以改成「让平台自己的接口说话」：调一次 getAccountInfo（需登录态的接口），
 * 它说没登录才是真失效；说正常就顺手把校验时间刷新成现在。
 * 加 30 分钟冷却，避免连播几十首失败曲把各家接口打成扫描。
 */
const lastAuthProbeAt = new Map<string, number>()
const AUTH_PROBE_COOLDOWN_MS = 30 * 60 * 1000

/**
 * 记录一次「汽水这次没走账号签名器」的取链结果，并按需复核登录态。
 *
 * 为什么需要由外部（server.ts）回调进来：汽水的实际取链走的是 extraSources 分支 ——
 * `/api/music/url` 里 `extraSources.isExtraSource('soda')` 会先命中并直接返回，
 * **根本不会进入 tryResolveByAccount**。所以把复核写在那里等于死代码（v1.5.46 就是这样，
 * 实测停掉签名器走匿名通道时，日志里连一条 [平台账号] 汽水 记录都没有）。
 *
 * 现在改为：extraSources 把 `via` 透出 → server.ts 取链成功后调本函数。
 */
export function noteSodaAnonymousLink(via?: string): void {
  if (!isEnabled()) return
  const channel = String(via || '').trim()
  // 没有 via 说明不是汽水的通道信息（或老版本 resolver），不做判断
  if (!channel || channel.startsWith('signer')) return
  console.log(`[平台账号] 汽水本次命中匿名通道（${channel}），未用上账号签名器；已触发登录态复核（30 分钟内不重复）`)
  probeAccountAfterFailure('soda')
}

export function probeAccountAfterFailure(id: string, opts?: { category?: 'song' | 'audiobook'; itemId?: string }): void {
  const laneKey = `${id}|${opts?.category || 'song'}|${opts?.itemId || ''}`
  const last = lastAuthProbeAt.get(laneKey) ?? 0
  if (Date.now() - last < AUTH_PROBE_COOLDOWN_MS) return
  lastAuthProbeAt.set(laneKey, Date.now())

  void verifyAccount(id, opts?.itemId)
    .then(info => {
      const name = getPlatform(id)?.name ?? id
      if (info.ok) {
        // 登录态是好的 —— 那是「非会员」还是「这首没版权」？只能如实区分到这一步：
        // 会员状态明确为 false 时给一条「非会员」提示（不进失效红标、不触发自动换号），
        // 否则什么也不说（一首没版权的歌不该留下任何账号痕迹）。
        if (info.isVip === false) {
          notVipHintAt.set(id, Date.now())
          console.log(`[平台账号] ${name} 取链失败，但登录态正常且为非会员 —— 按「会员权益不足」提示，不标失效、不换号`)
          // 酷我：无听歌权限时按需触发一次「免费畅听」领取（有免费时长就停，不重复领）
          // 按业务域选账本：有声书章节 → cyp（听书会员）；会员歌曲 → freemium。
          if (id === 'kw') maybeClaimKuwoFreeModeOnDemand(id, opts?.category === 'audiobook' ? 'cyp' : 'freemium')
          // 咪咕：明确非会员 → 异步兜底检查 AI豆兑换（豆够且无会员才真兑，不阻塞取链）
          if (id === 'mg') maybeRedeemMiguAiBeanOnDemand(opts?.itemId)
        }
        return
      }
      if (info.verified === 'structural') {
        console.log(`[平台账号] ${name} 取链失败，但本平台只能做结构校验，无法判断登录态：${info.message || ''}`)
        return
      }
      console.log(`[平台账号] ⚠ ${name} 登录态复查失败，已标记为失效：${info.message || ''}`)
    })
    .catch((e: any) => {
      console.log(`[平台账号] 取链失败后的账号复核出错（忽略）：${e?.message || e}`)
    })
}

/**
 * 验证某平台账号：先做结构校验，再做（有把握的）在线校验。
 *
 * @param itemId 指定具体账号（多账号平台用）；省略时校验主账号
 */
export async function verifyAccount(id: string, itemId?: string): Promise<AccountInfo> {
  const resolver = RESOLVERS[id]
  const platform = getPlatform(id)
  if (!resolver || !platform) return { ok: false, message: `不支持的平台：${id}` }

  const cookie = itemId ? store.getCookieOf(id, itemId) : store.getCookie(id)
  if (!cookie) return { ok: false, message: '尚未配置 Cookie' }

  // 结构校验：Cookie 里必须含该平台的登录字段。
  // 这一步挡掉「粘了半截 Cookie」「粘了别家 Cookie」这类最常见的手误，
  // 而且所有平台都能做，不依赖各家接口是否提供用户信息端点。
  if (!hasLoginKey(cookie, platform.loginKeys)) {
    // 把「实际有哪些字段」一并回显：用户不必截图问人，自己就能看出
    // 是没登录、还是平台换了新字段名（我们认不出来）
    const present = Object.keys(parseCookie(cookie))
    const names = present.slice(0, 14).join(', ') + (present.length > 14 ? ' …' : '')
    return {
      ok: false,
      verified: 'structural',
      message: `没有识别到登录字段（期望 ${platform.loginKeys.join(' / ')}）。当前 Cookie 里的字段是：${names || '（空）'}。`
        + '如果你确认已经登录，请把这段字段名发我，我按新字段名适配。',
    }
  }

  let info: AccountInfo
  try {
    const rot = await withCookieRotation(
      cookie,
      platform.cookieDomain ?? '',
      () => withDeadline(resolver.getAccountInfo(cookie), 12000),
    )
    info = rot.result
    // 平台在校验过程中轮换了 Cookie 字段：只有**校验通过**才认。
    // 校验失败时那份新值可能是「降级成游客」的，写回会把还好用的账号弄坏。
    if (info.ok && rot.changed.length) {
      info = { ...info, refreshedCookie: info.refreshedCookie || rot.cookie }
    }
  } catch (e: any) {
    // 超时 / 网络异常：没拿到平台判定，不能沿用默认 online 落盘（会被判「已失效」）。
    info = { ok: false, verified: 'network_error', message: `校验超时或网络异常：${e?.message || e}` } as unknown as AccountInfo
  }

  // 会员缓存只记主账号的：它服务于「取链时判断能不能上无损」，多账号平台的副账号不参与取链
  if (!itemId && info.ok && typeof info.isVip === 'boolean') {
    vipCache.set(id, { at: Date.now(), isVip: info.isVip })
  }
  // 平台在校验过程中顺带续了新证（目前只有咪咕 pacmtoken）：必须立刻落库，
  // 否则这次续期等于白续 —— 下次请求还在用旧票，3 小时后照样失效。
  if (info.refreshedCookie && info.refreshedCookie !== cookie) {
    // 同上：这是平台续的票，不是重新登录，不能把校验结果清掉
    store.refreshCookie(id, info.refreshedCookie, itemId)
    console.log(`[平台账号] ${platform.name} 短期凭证已自动续期并写回（${platform.name}账号「${itemId || '主账号'}」）`)
  }
  // 平台顺带把「这是哪个号」也答了（咪咕 queryUserInfo 的 userId）：
  // 老数据 / 浏览器 Cookie 存的号本来没有 uid，认过一次就落库，
  // 下次一键同步才能按号认领，而不是又变成「认不出 → 覆盖主账号」。
  if (info.ok && info.uid) {
    if (store.setAccountUid(id, itemId, info.uid)) {
      console.log(`[平台账号] ${platform.name}账号「${itemId || '主账号'}」已补记身份 uid（以后一键同步能按号认领）`)
    }
  }
  store.saveVerifyResult(id, {
    at: Date.now(),
    ok: info.ok,
    isVip: info.isVip,
    message: info.message,
    nickname: info.nickname,
    verified: (info.verified ?? 'online') as AccountInfo['verified'],
  }, itemId)
  return info
}

/** 取缓存的会员状态（无缓存返回 undefined） */
export function cachedIsVip(id: string): boolean | undefined {
  const hit = vipCache.get(id)
  if (!hit) return undefined
  if (Date.now() - hit.at > VIP_CACHE_TTL) { vipCache.delete(id); return undefined }
  return hit.isVip
}

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`超过 ${ms}ms 未完成`)), ms)
    p.then(v => { clearTimeout(timer); resolve(v) })
      .catch(e => { clearTimeout(timer); reject(e) })
  })
}

export interface SaveAccountResult {
  success: boolean
  error?: string
  /** 识别到的格式：cookie-header / curl / netscape / json / kv */
  format?: string
  /** 格式的中文名，前端直接展示 */
  formatText?: string
  /** 有效 Cookie 条数 */
  count?: number
  /** 解析出的字段名（前 30 个），前端可展示，便于用户判断有没有抄对 */
  keys?: string[]
  /** 归一化后的长度 */
  cookieLength?: number
  /** 关键字段缺失等提示，不阻断保存 */
  warnings?: string[]
  /** 被丢弃的条目（多为已过期） */
  dropped?: string[]
  /** 落库后的账号 id（多账号界面用它定位） */
  itemId?: string
  /** 是否新建了账号（false = 覆盖已有账号） */
  created?: boolean
  /** 该平台当前账号总数 */
  total?: number
  /** 命中已有账号的依据（uid 同号 / 同一份 Cookie），用于界面提示「已更新」 */
  matchedBy?: 'itemId' | 'uid' | 'cookie'
  /** 落库方式：updated 更新已有账号 / created 新增账号（冷备） / replaced 覆盖主账号 */
  action?: SaveAccountAction
  /** 一句给用户看的结论（插件、后台提示直接显示） */
  message?: string
}

export type SaveAccountAction = 'updated' | 'created' | 'replaced'

const ACTION_LOG: Record<SaveAccountAction, string> = {
  updated: '更新已有账号',
  created: '新增账号（默认不抢主账号）',
  replaced: '覆盖主账号',
}

function actionMessage(
  action: SaveAccountAction,
  label: string | undefined,
  total: number | undefined,
  becamePrimary: boolean,
): string {
  if (action === 'updated') {
    // 同一份 Cookie（同 uid / 同指纹）又存了一次：账号数不会变。
    // 用户点的是「添加备号」，看到「已保存」却找不到新行，会以为没生效 ——
    // 必须说清「就是原来那个号、已原地更新、要真正加号得换一个号登」。
    return `这份 Cookie 属于已有账号「${label || '主账号'}」（与它同一个号），已原地更新那一条，没有新建账号（共 ${total ?? 1} 个）；要再加一个号，请先登录另一个账号再取它的 Cookie`
  }
  if (action === 'created') {
    // 第一个号（或显式设为主账号）会成为主账号，这时不能说成「冷备」，否则用户以为没生效
    if (becamePrimary) return '已保存为该平台主账号的 Cookie'
    return `识别为一个新账号，已追加为冷备（共 ${total ?? 1} 个）；要用它取链请到后台点「设为主账号」`
  }
  return '已更新主账号的 Cookie'
}

// ---- 账号身份识别 ----
// 实现放在 identity.ts（qrLogin 也要用，放在这里会形成循环依赖），这里只做透传。
export { extractAccountIdentity } from './identity'
export type { AccountIdentity } from './identity'

/** 保存链路问平台要账号身份的预算：用户正在界面上等结果，不能为了认号把人卡住 */
const REMOTE_UID_TIMEOUT_MS = 6000
/** 顺手确认「没有身份的老条目」用的预算：纯迁移路径，值不值得多等这几秒要掂量 */
const ORPHAN_UID_TIMEOUT_MS = 3000

/**
 * 问平台「这份 Cookie 是哪个号」，取不到返回空串。
 *
 * 只有实现了 `resolveUid` 的 resolver 才会真发请求（目前只有咪咕）。
 * 不抛错 —— 认号是**优化**，不是保存的硬前置；失败由调用方决定怎么兜底。
 */
async function probeUid(platform: string, cookie: string, ms: number): Promise<string> {
  const fn = RESOLVERS[platform]?.resolveUid
  if (!fn) return ''
  try {
    return String(await withDeadline(fn(cookie), ms) || '').trim()
  } catch (e: any) {
    console.log(`[平台账号] ${getPlatform(platform)?.name ?? platform}：账号身份查询失败（${e?.message || e}）`)
    return ''
  }
}

/** 日志里露一半：uid 是账号标识，不是凭据，但没必要整串上日志 */
function maskUid(uid: string): string {
  return uid.length <= 8 ? uid : `${uid.slice(0, 4)}…${uid.slice(-4)}`
}

/**
 * 保存账号：先把用户粘进来的任意内容归一化成 Cookie 头再落库。
 *
 * 这一步必须放在保存侧而不是取链侧 —— 用户粘错的格式（cURL、Netscape 文件）
 * 也能保存成功，但取链时整串会被当成一个 Cookie，表现为「填了却播不了」，
 * 排查成本极高。保存时就识别并回显，问题当场就能看见。
 *
 * 多账号（2026-10-29 起改为自动认号）：
 *   不传 itemId / append 时，按 Cookie 里的稳定 uid 判断「这是不是存过的号」：
 *   同号更新那一条，新号追加为冷备（不抢主账号），平台没有稳定 uid 才覆盖主账号。
 *   显式传 `append: true`（界面「添加账号」）或 `itemId`（编辑某一条）时按调用方说的做。
 *   这样插件一键同步不用再问用户「要不要追加」，也不会一推就把主号覆盖掉。
 *
 * 2026-10-30 补：**「Cookie 里没有稳定 uid」不等于「平台认不出号」**。
 * 咪咕浏览器登录的 Cookie 只有会话字段（idmpauth / pacmtoken / migu-utoken-sessionid），
 * 没有 userid，于是老逻辑一律走 setCookie 覆盖主账号 —— 用户就踩到了这个数据损失。
 * 现在改为先问一次平台（resolver.resolveUid），问到 userId 就正常认号。
 */
export async function saveAccount(
  platform: string,
  rawCookie: string,
  opts: { itemId?: string; label?: string; primary?: boolean; append?: boolean } = {},
): Promise<SaveAccountResult> {
  const p = getPlatform(platform)
  if (!p) return { success: false, error: `不支持的平台：${platform}` }

  const text = String(rawCookie ?? '').trim()
  if (!text) {
    // 指定了账号 → 只删这一个；否则保持老语义「清空该平台全部账号」
    if (opts.itemId) return store.removeAccountItem(platform, opts.itemId) as SaveAccountResult
    return store.setCookie(platform, '') as SaveAccountResult
  }

  const parsed = normalizeCookieInput(text)
  if (!parsed.ok) {
    return {
      success: false,
      error: '没有从内容里解析出任何 Cookie。请粘贴「网络」面板里的 Cookie 请求头，或直接选择导出的 cookie.txt 文件',
    }
  }

  const forcedItemLike = (o: { itemId?: string; append?: boolean }): boolean => !!(o.append || o.itemId)
  // QQ 两类 Cookie 分治（2026-12-27 实测）：
  //   网页 qm_keyst/musickey（约 95 位，前缀同样 Q_H_L_）负责 UrlGetVkey 取链；App 长票（约 159 位，带 authst）负责最近播放/行为上报。
  //   若用户把 App Cookie 粘进取链框，直接写进主账号会把好用的网页 qm_keyst 覆盖掉（App key 过期较快）。
  //   这里改为：已有网页取链 Cookie 时，App Cookie 不覆盖取链 Cookie，只提取到该号的 appSession（若有长期 token 或明确匹配）并返回清晰提示；
  //   若账号列表为空则允许先存下（保证能取链），但给 warning 说明。
  const qqKind = platform === 'tx' ? classifyQqCookie(parsed.cookie) : null
  const warnings: string[] = []
  if (qqKind && qqKind.kind === 'app') {
    warnings.push(
      `检测到这是${qqKind.label}（musickey ${qqKind.keyLength} 位），不是网页 qm_keyst（约 95 位）。`
      + '它适合听歌行为/最近播放上报，不适合长期取链（过期较快）；请在 QQ 音乐取链卡片的「App 凭证（听歌上报）」入口导入 App token。',
    )
    if (!forcedItemLike(opts) && store.listAccountItems('tx').length > 0) {
      return {
        success: false,
        error: '这是 App 级 Cookie（Q_H_L_ 长票），为保护现有网页取链 Cookie 不被覆盖，未写入取链 Cookie。'
          + '如需开启 QQ 听歌上报，请使用「App 凭证导入」导入 openid + access_token + refresh_token。',
        warnings,
      } as SaveAccountResult
    }
  }
  const hasLogin = hasLoginKey(parsed.cookie, p.loginKeys)
  if (!hasLogin) {
    warnings.push(`未发现登录字段（应为 ${p.loginKeys.join(' / ')} 之一），可能只复制到游客 Cookie`)
  }
  // 登录判据命中、但「决定音质的那一个字段」缺失时单独提醒。
  // 这种情况最容易被忽略：状态显示已登录，实际权益一点没吃到（酷我锁 128k 就是这么来的）
  if (hasLogin && p.essentialKey && !hasLoginKey(parsed.cookie, [p.essentialKey])) {
    warnings.push(p.essentialHint || `缺少 ${p.essentialKey}，可能拿不到该账号的音质权益`)
  }
  // 只有 1 个 Cookie 基本不可能是正常登录态（网易云最少也要 MUSIC_U + __csrf），
  // 2~3 个就不再提示了 —— 各平台精简登录确实可能就只有两三个，报多了是噪音
  if (parsed.count === 1) {
    warnings.push('只解析出 1 个 Cookie，几乎肯定不完整，建议用浏览器扩展一键同步')
  }
  if (parsed.dropped.length) {
    warnings.push(`已自动丢弃 ${parsed.dropped.length} 个过期 Cookie`)
  }

  // 自动认号（2026-10-29）：
  // 以前「插件推上来的是新号还是旧号」要用户自己勾「追加为新账号」，
  // 勾了怕多出账号、不勾怕覆盖主号。现在把这个判断交给 Cookie 本身：
  //   1. Cookie 里的稳定 uid / 指纹命中已有条目 → 只更新那一条（重推同一个号，列表不变长）
  //   2. 有稳定 uid 但没命中 = 没见过的号 → 追加为冷备，不动主账号
  //   3. Cookie 里没有稳定 uid 时**先问平台**（咪咕：queryUserInfo 的 userId），
  //      问到了就按第 1/2 条走；真问不出来才算「认不出」——
  //      此时若已有账号就拒收（否则覆盖主账号等于拿坏 Cookie 换掉好号），一个号都没有才照老语义存
  // 显式传 itemId / append 时仍按调用方说的做（后台「添加账号」「编辑账号」走这条）。
  const forcedItem = !!(opts.append || opts.itemId)
  const ident = extractAccountIdentity(platform, parsed.cookie)
  // 平台能不能「问出这是哪个号」—— 能问的平台才有后面那套保护
  const canIdentify = !!RESOLVERS[platform]?.resolveUid
  // Cookie 里没有稳定 uid 时，先问一次平台「这是哪个号」。
  // 这一步是「覆盖主账号」这个老问题的正解：认不出号才会走 setCookie，
  // 而 setCookie 会直接改写主账号的 Cookie —— 推一个别的号上来就是数据损失。
  let uidFromPlatform = ''
  if (!ident.uid && canIdentify) {
    uidFromPlatform = await probeUid(platform, parsed.cookie, REMOTE_UID_TIMEOUT_MS)
    if (uidFromPlatform) {
      ident.uid = uidFromPlatform
      console.log(`[平台账号] ${p.name}：Cookie 里没有稳定 uid，已向平台确认账号身份（${maskUid(uidFromPlatform)}）`)
    }
  }
  let matched = forcedItem ? null : store.findItemByIdentity(platform, ident)
  // 认出了号、但列表里没有 → 回头确认一次「没有身份记录的老条目」（最多 1 条，优先主账号）。
  // 不补这一步的后果：咪咕主账号本来就是用浏览器 Cookie 存的（没有 userid），
  // 再同步同一个号时按 uid 找不到人，就会平白多出一个一模一样的冷备号。
  if (!matched && !forcedItem && ident.uid) {
    const orphans = store.getCookies(platform).filter(c => !c.uid)
    const orphan = orphans.find(c => c.primary) || orphans[0]
    if (orphan) {
      const uid = await probeUid(platform, orphan.cookie, ORPHAN_UID_TIMEOUT_MS)
      if (uid && uid === ident.uid) {
        matched = { id: orphan.id, label: orphan.label, primary: orphan.primary }
        console.log(`[平台账号] ${p.name}：老条目「${orphan.label}」原来没有身份记录，已确认是同一个号，按更新处理`)
      }
    }
  }
  // 认不出号 + 没匹配 = 下一步必然走 setCookie 覆盖主账号。
  // 对能问出身份的平台，这基本意味着 Cookie 已失效（咪咕票过期就回 299999），
  // 拿一份坏 Cookie 换掉手上的号不划算：宁可拒收，让用户重新登录。
  // 平台一个号都没有时不拦 —— 没有可保护的对象，先存下来再说。
  if (!forcedItem && !matched && !ident.uid && canIdentify && store.listAccountItems(platform).length > 0) {
    console.log(`[平台账号] 保存 ${platform} 被拒：无法确认账号身份，为避免覆盖主账号`)
    return {
      success: false,
      error: `无法确认这份 Cookie 属于哪个号（${p.name}接口没有返回用户信息，通常是登录凭证已过期）。`
        + '为避免覆盖主账号，本次没有保存：请重新登录后再同步；如果确认这是另一个号，可以用「添加账号」显式追加',
    }
  }
  const res = forcedItem
    ? store.addCookie(platform, parsed.cookie, { itemId: opts.itemId, label: opts.label, primary: opts.primary, ...ident })
    : matched
      ? store.addCookie(platform, parsed.cookie, { itemId: matched.id, label: opts.label, primary: opts.primary, ...ident })
      : ident.uid
        ? store.addCookie(platform, parsed.cookie, { label: opts.label, primary: opts.primary, ...ident })
        : store.setCookie(platform, parsed.cookie, ident)

  const action: SaveAccountAction = (forcedItem || matched)
    ? ((res as any).created === false ? 'updated' : 'created')
    : (ident.uid ? 'created' : 'replaced')

  // 这次落库的条目是不是主账号（第一次存某个平台时就是它，界面文案要跟着变）
  // setCookie 不返回 total，统一在这里补齐，前端提示「共 N 个」才不会是空的
  const savedItems = store.listAccountItems(platform)
  if ((res as any).total === undefined) (res as any).total = savedItems.length
  const savedItemId = String((res as any).itemId || '')
  const savedItem = savedItems.find(i => i.id === savedItemId)
  const becamePrimary = !!savedItem && savedItem.primary
  // 显式「添加备号」时外层认号被绕过，matched 是 null，但 store 里仍可能按 uid/指纹
  // 认到了同一条（同一份 Cookie 存两次）—— 日志与文案都要说得出命中的是哪条。
  const hitLabel = matched?.label || savedItem?.label
  const hitMatchedBy = (res as any).matchedBy as 'itemId' | 'uid' | 'cookie' | undefined

  // 覆盖主账号时 setCookie 不认 label，补一次改名；
  // 其余分支的 label 已经在 addCookie 里落库了。
  if (action === 'replaced' && opts.label) {
    const primary = store.listAccountItems(platform).find(i => i.primary)
    if (primary) store.renameAccount(platform, primary.id, opts.label)
  }

  // 留一条可追溯的日志：用户反馈「同步了但后台没有」时，
  // 看日志就能分清「没送到」还是「送到了但平台/字段不对」
  console.log(
    `[平台账号] 保存 ${platform}：识别为${formatLabel(parsed.format)}，${parsed.count} 个字段`
    + `（${parsed.keys.slice(0, 14).join(', ')}${parsed.keys.length > 14 ? ' …' : ''}），`
    + `${parsed.cookie.length} 字符`
    + `，${ACTION_LOG[action]}`
    + (uidFromPlatform ? '，账号身份取自平台接口（Cookie 里没有 userid）' : '')
    + ((res as any).total !== undefined ? `（共 ${(res as any).total} 个账号）` : '')
    + (hitLabel ? `，命中${savedItem?.primary ? '主账号' : '已有账号'}「${hitLabel}」` : '')
    + (hitMatchedBy && !matched ? `（按 ${hitMatchedBy === 'uid' ? 'uid 同号' : hitMatchedBy === 'cookie' ? '同一份 Cookie' : '指定条目'} 认领）` : '')
    + (warnings.length ? `；提示：${warnings.join('；')}` : ''),
  )

  return {
    ...res,
    action,
    message: actionMessage(action, hitLabel, (res as any).total, becamePrimary),
    format: parsed.format,
    formatText: formatLabel(parsed.format),
    count: parsed.count,
    keys: parsed.keys.slice(0, 30),
    cookieLength: parsed.cookie.length,
    warnings,
    dropped: parsed.dropped,
  }
}

// ---- 账号健康巡检 ----
//
// 为什么要有巡检：Cookie 失效是静默的。用户配置当天看到过一次绿色「已登录」，
// 之后不会再去点校验；等它过期，表现是「某些歌突然只能试听」——看着像音源坏了。
// 定时复查能把「过期」这个事实提前摆到界面上，而不是等用户来报「播不了」。

/**
 * 巡检间隔（小时）：默认 72h，可用 MUSIC_ACCOUNT_CHECK_HOURS 覆盖，范围 1 小时 ~ 7 天。
 *
 * 默认值取 72 而不是更短，是因为每轮巡检都要拿 Cookie 去打各平台「需要登录态」的接口，
 * 打得太勤容易被平台风控盯上（反而把正常账号搞成异常）。Cookie 失效本身不是分钟级事件，
 * 三天一次足够在用户察觉「怎么只能试听了」之前把红标摆到界面上。
 */
function checkIntervalHours(): number {
  const n = Number(config()['musicAccount.checkHours'])
  if (Number.isFinite(n) && n > 0) return Math.max(1, Math.min(24 * 7, Math.round(n)))
  const env = Number(process.env.MUSIC_ACCOUNT_CHECK_HOURS)
  if (!Number.isFinite(env) || env <= 0) return 72
  return Math.max(1, Math.min(24 * 7, Math.round(env)))
}

/**
 * 巡检在每天的几点执行（0-23，默认 03:00）。
 *
 * 为什么改成「定点」而不是「固定间隔」：固定间隔会在启动后 72 小时整再跑，
 * 时间点跟着重启漂移；落到凌晨固定小时，既能和「领 VIP」等任务错峰，
 * 也不会在用户白天听歌时去打各家接口（风控最容易被触发的就是「边播边扫」）。
 */
function checkHourOfDay(): number {
  const n = Number(config()['musicAccount.checkHour'])
  if (!Number.isFinite(n)) return 3
  return Math.min(23, Math.max(0, Math.floor(n)))
}

/** 当前账号健康度汇总（只读，不发请求） */
export function getAccountHealth(): HealthSummary {
  return summarize(store.listAccounts())
}

/**
 * 巡检两个账号之间的等待。
 *
 * 三种节奏，按「谁在等结果」区分：
 *   - 定时/启动巡检：10~120 秒随机。用户 2026-10-30 明确要求放宽到这一档（原 1~60 秒），
 *     理由是巡检本来就是低频兜底，没必要把请求打得那么密。一轮十几个号约 5~20 分钟，
 *     凌晨跑完没人感知。
 *   - 手动复查：5~60 秒随机。用户同样要求放宽（原 0.8~2.2 秒），宁可多等几分钟也不愿
 *     让平台侧看起来像脚本。代价是手动巡检一轮要几分钟 —— 所以 /accounts/check 改成了
 *     后台异步执行、前端轮询刷新，不再让浏览器干等一个长连接。
 *   - 上一次失败：120~300 秒。失败多半是限流或风控，此时继续按原节奏打只会越打越严；
 *     这个值必须明显大于正常间隔，否则「退避」等于没退。
 *
 * 全部用随机而不是固定值，因为「严格等间隔」的请求序列比人类操作更像脚本。
 */
const HEALTH_PAUSE = {
  scheduled: { base: 10000, span: 110000 },  // 10 ~ 120 秒
  manual: { base: 5000, span: 55000 },       // 5 ~ 60 秒
  backoff: { base: 120000, span: 180000 },   // 120 ~ 300 秒
}

/** 导出只为自测能断言区间，业务代码不要直接调 */
export const HEALTH_PAUSE_FOR_TEST = HEALTH_PAUSE

function healthCheckPause(lastFailed: boolean, manual: boolean): Promise<void> {
  const p = lastFailed ? HEALTH_PAUSE.backoff : manual ? HEALTH_PAUSE.manual : HEALTH_PAUSE.scheduled
  return new Promise(r => setTimeout(r, p.base + Math.floor(Math.random() * p.span)))
}

/**
 * 立即巡检所有已配置账号。
 *
 * @param opts.force  为 true 时忽略总开关（手动触发用；总开关关掉时定时巡检会跳过）
 * @param opts.manual 为 true 时用手动节奏（5~60 秒随机），默认走定时节奏（10~120 秒随机）
 * @param opts.boot   为 true 时只查「陈旧」账号（距上次校验 ≥ 巡检间隔）。启动首查用：
 *                    测试容器频繁重建时，刚查过的账号不再重复探测，避免每次重启都把
 *                    全平台账号重新打一遍（风控敏感平台尤其吃亏）。
 */
export async function runAccountHealthCheck(opts: { force?: boolean; manual?: boolean; boot?: boolean } = {}): Promise<
  HealthSummary & { checkedAt: number; checked: number }
> {
  const rows = store.listAccounts().filter(a => a.configured || a.accounts.some(i => i.configured))
  const checkedAt = Date.now()

  if (!rows.length) return { ...getAccountHealth(), checkedAt, checked: 0 }
  // 失活检测与「启用账号取链」解耦（用户 2026-10-31 明确）：
  // 关掉账号取链只是「不用账号去取链播放」，不代表不关心账号死没死 —— 账号失效了没人知道，
  // 等哪天重新打开取链就是一片红。所以巡检不再看 isEnabled，只由「定时巡检」开关与手动 force 决定。
  // 非手动（启动/定时）且巡检开关关着：什么都不做。手动走 force，用户点了就该真查。
  if (!opts.force && !isHealthCheckEnabled()) {
    return { ...getAccountHealth(), checkedAt, checked: 0 }
  }

  // 同一时刻只允许一轮巡检：定时器与用户点「立即检查」可能撞在一起。
  if (healthRunning) {
    console.log('[平台账号] 已有一轮巡检在进行，本次跳过')
    return { ...getAccountHealth(), checkedAt, checked: 0 }
  }
  healthRunning = true
  try {
    return await runHealthCheckLoop(opts, rows, checkedAt)
  } finally {
    healthRunning = false
  }
}

async function runHealthCheckLoop(
  opts: { force?: boolean; manual?: boolean; boot?: boolean },
  rows: ReturnType<typeof store.listAccounts>,
  checkedAt: number,
): Promise<HealthSummary & { checkedAt: number; checked: number }> {
  // 启动巡检的「陈旧」门槛：距上次校验不足一个巡检间隔的账号直接跳过。
  const boot = !!opts.boot
  const staleMs = checkIntervalHours() * 3600_000
  const ver = getAppVersion()
  const isStale = (item: { lastVerify?: { at?: number; byVersion?: string } | null }): boolean => {
    if (!boot) return true
    // 上一版写下的结论直接作废重查：校验口径会随版本变（1.5.49 才给 QQ/酷我/咪咕
    // 加了在线会员判定），沿用旧快照就会出现「升级后会员徽章退回结构校验」的假象。
    if (isSnapshotFromOtherVersion(item.lastVerify, ver)) return true
    const at = item.lastVerify?.at
    return !at || Date.now() - at >= staleMs
  }

  // 逐账号巡检：多账号平台（酷狗概念版）每个号都要单独确认登录态，
  // 只查主账号会出现「主号绿着，副号早失效了却没人知道」。
  //
  // 并发策略：**串行**，一个号查完再查下一个。这里刻意不做并发 ——
  // 巡检只是「确认登录态」，慢几分钟没有代价；而并发打同一平台的鉴权接口，
  // 恰恰是风控最容易识别成「批量扫号」的形态。间隔见 healthCheckPause：
  // 定时 10~120 秒随机，手动 5~60 秒，失败后统一退避 120~300 秒。
  const manual = !!opts.manual
  let checked = 0
  let lastFailed = false
  for (const a of rows) {
    const items = (a.accounts || []).filter(i => i.configured && isStale(i))
    // boot 模式下整平台都是新鲜的就整平台跳过（连间隔等待也省了）
    if (boot && !items.length) continue
    if (!items.length) {
      // 单账号平台（老数据形态，没有 accounts 细分）：用平台级 lastVerify 判陈旧
      if (!isStale(a)) continue
      try {
        await verifyAccount(a.id)
        checked++
        lastFailed = false
      } catch (e: any) {
        lastFailed = true
        console.log(`[平台账号] 巡检 ${a.name} 出错（忽略）：${e?.message || e}`)
      }
      await healthCheckPause(lastFailed, manual)
      continue
    }
    for (const item of items) {
      try {
        await verifyAccount(a.id, item.id)
        checked++
        lastFailed = false
      } catch (e: any) {
        lastFailed = true
        console.log(`[平台账号] 巡检 ${a.name}（${item.label}）出错（忽略）：${e?.message || e}`)
      }
      // 平台之间留点间隔：几个平台连打容易被各自的风控当成扫描
      await healthCheckPause(lastFailed, manual)
    }
  }

  const summary = getAccountHealth()
  console.log(
    `[平台账号] 巡检完成：已配置 ${summary.configured} 个，正常 ${summary.healthy}`
    + `，失效 ${summary.expired}${summary.expiredNames.length ? `（${summary.expiredNames.join('、')}）` : ''}`
    + `，待复查 ${summary.stale}，未校验 ${summary.unchecked}，字段待确认 ${summary.structural}`,
  )
  return { ...summary, checkedAt, checked }
}

let healthTimer: ReturnType<typeof setTimeout> | null = null
let healthNextRunAt = 0
let healthLastRunAt = 0

/**
 * 算出下一次巡检时间：下一个 checkHour 整点，且距上次巡检不少于 checkHours 小时。
 *
 * 单独导出便于单测：跨天与「间隔未到就顺延」这两处最容易算错，
 * 算错的表现是「再也不巡检了」或「每小时都在打接口」，都很难从界面看出来。
 */
export function nextHealthCheckAt(
  hour: number,
  intervalHours: number,
  lastRunAt: number,
  now = Date.now(),
): number {
  const h = Math.min(23, Math.max(0, Math.floor(Number.isFinite(hour) ? hour : 3)))
  const base = new Date(now)
  base.setHours(h, 0, 0, 0)
  let at = base.getTime()
  if (at <= now) at += 24 * 3600_000
  const earliest = lastRunAt > 0 ? lastRunAt + Math.max(1, intervalHours) * 3600_000 : 0
  // 间隔没到就一天一天往后推，直到既落在整点、又满足最小间隔
  let guard = 0
  while (at < earliest && guard++ < 400) at += 24 * 3600_000
  return at
}

/** 当前巡检排程状态（前端回填表单用） */
export function getHealthCheckState(): {
  intervalHours: number
  hour: number
  nextRunAt: number
  lastRunAt: number
  enabled: boolean
  running: boolean
} {
  return {
    intervalHours: checkIntervalHours(),
    hour: checkHourOfDay(),
    nextRunAt: healthNextRunAt,
    lastRunAt: healthLastRunAt,
    enabled: isHealthCheckEnabled(),
    running: healthRunning,
  }
}

function scheduleHealthCheck(): void {
  if (healthTimer) {
    clearTimeout(healthTimer)
    healthTimer = null
  }
  // 开关关着就不排程（下次打开时由 rescheduleAccountHealthCheck 重新拉起）
  if (!isHealthCheckEnabled()) {
    healthNextRunAt = 0
    console.log('[平台账号] 自动巡检已关闭，不再排程（失效靠取链失败复核与手动检查发现）')
    return
  }
  const at = nextHealthCheckAt(checkHourOfDay(), checkIntervalHours(), healthLastRunAt)
  healthNextRunAt = at
  const timer = setTimeout(() => {
    healthTimer = null
    healthNextRunAt = 0
    void runAccountHealthCheck()
      .catch(e => console.log(`[平台账号] 巡检出错（忽略）：${e?.message || e}`))
      .finally(() => {
        healthLastRunAt = Date.now()
        scheduleHealthCheck()
      })
  }, Math.max(1000, at - Date.now()))
  if (typeof timer.unref === 'function') timer.unref()
  healthTimer = timer

  const when = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  console.log(
    `[平台账号] 账号巡检已排程：候选点每天 ${pad(checkHourOfDay())}:00，`
    + `且距上次不少于 ${checkIntervalHours()} 小时（间隔才是真实频率）；`
    + `下一轮 ${when.getMonth() + 1}/${when.getDate()} ${pad(when.getHours())}:${pad(when.getMinutes())}`,
  )
}

/** 配置改动（巡检间隔/时间点/开关）后重排定时器，不必重启进程 */
export function rescheduleAccountHealthCheck(): void {
  // 开关可能刚从「关」变「开」，此时没有 timer 也要重新排上
  scheduleHealthCheck()
}

/** 所有已配置账号里最早的一次校验时间；没有任何校验记录时回 0（=从未巡检） */
function oldestVerifiedAt(): number {
  const times: number[] = []
  const ver = getAppVersion()
  // 上一版写的快照不算「已验证」：它已经会被 isStale 判成需要重查，
  // 时间轴也不该拿它当基准，否则界面上「上次巡检」会一直停在旧版本的时间。
  const usable = (v: { at?: number; byVersion?: string } | null | undefined): number | null =>
    v && v.at && !isSnapshotFromOtherVersion(v, ver) ? v.at : null
  for (const a of store.listAccounts()) {
    const items = (a.accounts || []).filter(i => i.configured)
    if (items.length) {
      for (const i of items) {
        const at = usable(i.lastVerify)
        if (at) times.push(at)
      }
    } else {
      const at = usable(a.lastVerify)
      if (at) times.push(at)
    }
  }
  return times.length ? Math.min(...times) : 0
}

/**
 * 启动定时巡检（受 musicAccount.healthCheckEnabled 控制，默认开）：
 * 启动后等 90 秒再跑第一次，且只查「陈旧」账号（距上次校验 ≥ 巡检间隔）。
 * 启动瞬间音源巡检、会话恢复都在抢网络，别在这时候再加一堆外部请求。
 */
export function startAccountHealthCheck(): void {
  if (healthTimer) return
  if (!isHealthCheckEnabled()) {
    console.log('[平台账号] 自动巡检已关闭（musicAccount.healthCheckEnabled=false），启动不巡检')
    return
  }
  const boot = setTimeout(() => {
    // boot 模式：只补查陈旧的，刚查过的不重复探测
    void runAccountHealthCheck({ boot: true })
      .then(r => {
        // 一个都没查（全都很新）时不能把「上次巡检」记成现在 —— 那等于每次重启
        // 都把定时巡检往后推一个间隔，反复重建容器会让定时巡检永远不到点。
        // 这种情况把锚点回填成「最陈旧账号的实际校验时间」，排程继续按真实节奏走。
        healthLastRunAt = r.checked > 0 ? Date.now() : oldestVerifiedAt()
      })
      .catch(e => console.log(`[平台账号] 启动巡检出错（忽略）：${e?.message || e}`))
      .finally(() => {
        scheduleHealthCheck()
      })
  }, 90_000)
  if (typeof boot.unref === 'function') boot.unref()
  console.log(
    `[平台账号] 账号巡检已安排：启动 90 秒后补查陈旧账号，之后每天 ${String(checkHourOfDay()).padStart(2, '0')}:00 候选`
    + `且距上次不少于 ${checkIntervalHours()} 小时才真跑`,
  )
}

// ---- 短期凭证主动保温（保活）----
//
// 根因（2026-10-31 实测）：咪咕 pacmtoken 有效期仅约 2 小时（平台每次响应续一张、签发 +2h），
// 而平台账号巡检默认 72 小时，保温（写回新 pacmtoken）只在「取链成功」或「72h 巡检」时发生。
// 账号只要空闲超过 2 小时（没在听歌 / 随机测试没抽到 mg），票就过期，下次取链回 440006「请先登录」，
// 被误判为账号失效 —— 即便用户刚登录过。
//
// 用户同日追问「除了咪咕还有哪些平台需要保活」，逐个核对后的结论是**只有咪咕**：
//   网易 MUSIC_U / QQ qm_keyst / 酷我 kw_token / 酷狗 t / 概念版 App token / 汽水 Cookie /
//   B站 SESSDATA 都是长效登录态（周~月级），且这些平台**没有换票接口**，
//   主动打接口不会延寿，只会白白增加风控暴露。
// 它们的「保活」由 http.ts 的轮换 Cookie 被动接住覆盖（平台下发新值就写回，零额外请求）。
//
// 所以这里做成一张表：以后哪个平台出现短期票，只要在它的 resolver 里实现 keepalive()，
// 再往表里加一行即可，不用再写一套定时器。
//
// 与开关的关系（用户 2026-10-31 明确）：
//   - 不受「启用账号取链」开关影响 —— 关掉它只是「不用账号去取链」，
//     不等于想让账号掉线；
//   - 不受「定时巡检」开关影响 —— 巡检是探测（可以等 72h），保活是维生（2h 的票等不了）。
const DEFAULT_TX_KEEPALIVE_HOURS = 48
/** QQ 网页票保活间隔（小时，1~720，默认 48）：可在 QQ 音乐卡片手动设置，改完立即重排定时器 */
export function getQqKeepaliveIntervalHours(): number {
  const raw = Number(config()['musicAccount.tx.keepaliveHours'])
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TX_KEEPALIVE_HOURS
  return Math.min(720, Math.max(1, Math.round(raw)))
}

const KEEPALIVE_PLAN: Array<{ id: string; intervalMs: number; why: string }> = [
  { id: 'mg', intervalMs: 60 * 60_000, why: 'pacmtoken 仅约 2 小时有效，平台每次响应续一张' },
  { id: 'tx', intervalMs: 0, why: '网页 qm_keyst 实测 60 天以上长效（不换票），按设定间隔一次轻量搜索请求维持会话活跃即可' },
]

function planIntervalMs(plan: { id: string; intervalMs: number }): number {
  if (plan.id === 'tx') return getQqKeepaliveIntervalHours() * 60 * 60_000
  return plan.intervalMs
}

let keepaliveTimer: ReturnType<typeof setTimeout> | null = null
const keepaliveLastAt = new Map<string, number>()
/** 记录每个「平台:子账号」上一次实际发出保温请求的时刻，只给真发请求的号之间加随机停顿 */
const keepaliveLastSentAt = new Map<string, number>()

export function startAccountKeepalive(): void {
  if (keepaliveTimer) return
  const entries = KEEPALIVE_PLAN.filter(p => !!RESOLVERS[p.id]?.keepalive)
  if (!entries.length) return
  const tick = (): void => {
    void runAccountKeepalive()
      .catch(e => console.log(`[平台账号] 短期凭证保温心跳出错（忽略）：${e?.message || e}`))
      .finally(() => {
        const minMs = Math.min(...entries.map(p => planIntervalMs(p)))
        keepaliveTimer = setTimeout(tick, minMs)
        if (keepaliveTimer && typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref()
      })
  }
  // 启动后 2 分钟先跑一次（避开启动期的网络抢占），之后按表里的间隔各自节流
  keepaliveTimer = setTimeout(tick, 2 * 60_000)
  if (keepaliveTimer && typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref()
  const desc = entries
    .map(p => `${getPlatform(p.id)?.name ?? p.id} 每 ${Math.round(planIntervalMs(p) / 60_000)} 分钟（${p.why}）`)
    .join('、')
  console.log(`[平台账号] 短期凭证主动保温已排程：${desc}一次轻量心跳（独立于 72h 巡检）`)
}

/** 改完 QQ 保活间隔后调用：立即清掉旧定时器重排，不等原周期走完 */
export function rescheduleAccountKeepalive(): void {
  if (keepaliveTimer) { clearTimeout(keepaliveTimer); keepaliveTimer = null }
  startAccountKeepalive()
}

async function runAccountKeepalive(): Promise<void> {
  // 与「启用账号取链」「定时巡检」两个开关都无关：只要配了对应账号就保活，没配自然什么都不做。
  const rows = store.listAccounts()
  const now = Date.now()
  for (const plan of KEEPALIVE_PLAN) {
    if (!RESOLVERS[plan.id]?.keepalive) continue
    const row = rows.find(a => a.id === plan.id)
    if (!row || !row.configured) continue
    // 单一定时器按最小间隔走，各平台用自己的间隔节流（QQ 支持手动设置间隔）
    if (now - (keepaliveLastAt.get(plan.id) ?? 0) < planIntervalMs(plan)) continue
    keepaliveLastAt.set(plan.id, now)
    await keepaliveOne(plan.id)
    let prevSent = true
    for (const it of row.accounts) {
      // 主账号已由上面无 itemId 的 keepaliveOne 统一保活（记「主账号」）；
      // 这里若再把 primary 迭代一遍，会让同一个主账号被续期两次（日志凭空多一条「子账号 <主号id>」）。
      if (it.primary || !it.configured) continue
      // 多号之间随机停顿 10~45 秒：避免到点瞬间主备号背靠背整齐连发被平台风控识别成批量脚本。
      // 咪咕票寿命约 2h、QQ 默认 48h，多等几十秒不影响保温；网络异常无请求时不拉长等待。
      if (prevSent) {
        await new Promise(r => setTimeout(r, 10_000 + Math.floor(Math.random() * 35_001)))
      }
      const before = keepaliveLastSentAt.get(`${plan.id}:${it.id}`) || 0
      await keepaliveOne(plan.id, it.id)
      prevSent = (keepaliveLastSentAt.get(`${plan.id}:${it.id}`) || 0) > before
    }
  }
}

async function keepaliveOne(id: string, itemId?: string): Promise<void> {
  const resolver = RESOLVERS[id]
  if (!resolver?.keepalive) return
  const name = getPlatform(id)?.name ?? id
  const cookie = itemId ? store.getCookieOf(id, itemId) : store.getCookie(id)
  if (!cookie || !cookie.trim()) return
  keepaliveLastSentAt.set(`${id}:${itemId || ''}`, Date.now())
  try {
    const r = await resolver.keepalive(cookie)
    if (r.renewed && r.cookie !== cookie) {
      // 必须用 refreshCookie 而不是 addCookie：后者按「重新登录」语义会清掉 lastVerify，
      // 一清就会让账号在界面上每小时变回「未校验」（实测踩过）。
      store.refreshCookie(id, r.cookie, itemId)
      console.log(`[平台账号] ${name}短期凭证已主动保温续期（${itemId ? '子账号 ' + itemId : '主账号'}）`)
    }
    // 续期请求能被平台正常应答，本身就是「这个号还活着」的证据。
    // 单独记 lastSeenAt（不动 lastVerify 快照）：否则面板/监控只能看 72h 巡检的时间戳，
    // 咪咕这类 2 小时票的平台会一直显示「快照很久以前」= 假掉线（实测 136 分钟误报）。
    if (r.online !== false) {
      store.touchAccountSeen(id, itemId)
      // 成功一次就把失败计数清零：保温是「票还有效」的证据，不需要连续成功
      store.noteKeepaliveResult(id, itemId, true)
    } else {
      // 平台明确说没登录态（咪咕 299999）：这是「票死了」，不是网络抖动。
      // 连续多次就把它记成需重新登录，否则面板会一直显示正常，用户只能从播放失败倒推。
      const res = store.noteKeepaliveResult(id, itemId, false)
      if (res.justFlagged) {
        const msg = `[平台账号] ${name}短期凭证连续 ${res.failCount} 次无法续期，已标记为「需重新登录」，请到后台更新 Cookie`
        console.warn(msg)
        syncLog.warn(msg)
        // 票据过期推送：justFlagged 只在跨过失败阈值时为 true，天然去重
        import('./notify.js').then(m => m.notify('ticket', `${name}账号需重新登录`,
          `${name} ${itemId ? '子账号 ' + itemId : '主账号'} 短期凭证连续 ${res.failCount} 次无法续期，<br>已标记「需重新登录」，任务会静默空转，请尽快更新 Cookie。`)).catch(() => {})
      }
    }
  } catch (e: any) {
    // 网络异常/超时不代表平台拒绝了 Cookie，不计入「需重新登录」失败次数，避免断网误报
    console.log(`[平台账号] ${name}保温心跳请求网络异常（忽略，不计掉线）：${e?.message || e}`)
  }
}

// ---- 供接口层使用的 store 再导出，避免 API 直接依赖内部文件 ----
export const getAccounts = store.listAccounts
export const removeAccount = store.removeCookie
export const removeAccountItem = store.removeAccountItem
export const setPrimaryAccount = store.setPrimaryAccount
export const getStoreFilePath = store.getStoreFilePath
export const renameAccount = store.renameAccount
export const setAutoSwitchEnabled = store.setAutoSwitchEnabled
export const isAutoSwitchEnabled = store.isAutoSwitchEnabled

// ---- 换源能力探测 / 播放端失效提示 ----
//
// 跨平台换源是**前端**在决策（public/music/app.js），但「这个用户到底能不能用账号」
// 只有后端知道（总开关、是否配了号、是否在白名单里）。所以这里提供一个纯读接口，
// 前端据此动态决定汽水/酷狗概念版要不要进候选池。
//
// 安全边界：只回布尔值，绝不带 Cookie、昵称等任何账号内容。

/**
 * 匿名（不登录）也能拿到可播直链的源。
 *   soda  ：h5/seo 明文通道，非版权曲给整曲、版权曲只给 60 秒；
 *   bili  ：视频音轨，公开可播（但有 412 风控）；
 *   kglite：纯账号源（概念版 App token），没账号必然取不到链。
 */
const ANONYMOUS_CAPABLE: Record<string, boolean> = {
  soda: true,
  bili: true,
  kglite: false,
  // 有声书源：匿名可用（受限于免费/会员章，付费章由章节级权限提示处理）
  kw: true,
  wy: true,
  mg: true,
  tx: true,
  qq: true,
  tingreader: true,
  gateway: true,
}

export interface SourceCapability {
  /** 此刻能否走「自己的账号」取链（总开关 + 平台受支持 + 已配账号 + 该用户在白名单内） */
  account: boolean
  /** 是否匿名也能取到链（无需账号） */
  anonymous: boolean
  /**
   * 该平台账号当前是否会员（决定换源时是否给「音质加权」）。
   * 只有 account=true 才会为真 —— 没权限的用户拿不到这个信号，
   * 换源顺序自然退化成固定平台序，不会泄露账号状态。
   */
  member?: boolean
  /** G5-3/4：只读布尔——该平台账号是否失效（expired），供有声书付费弹窗区分「需重登」与「权益不足」 */
  expired?: boolean
  /** G2-1：只读布尔——该平台账号是否健康（非 expired），供前端按账号状态分组提示；绝不带 Cookie/昵称 */
  health?: boolean
}

/** 任一账号的最后一次校验里标了会员就算会员（多账号时取「至少一个会员」） */
function platformIsMember(platformId: string): boolean {
  try {
    const acc = store.listAccounts().find(a => a.id === platformId)
    const items = acc?.accounts || []
    return items.some(i => i?.lastVerify?.isVip === true)
  } catch {
    return false
  }
}

export function getSourceCapabilities(username?: string): Record<string, SourceCapability> {
  const allowed = isUserAllowed(username)
  const enabled = isEnabled()
  const out: Record<string, SourceCapability> = {}
  for (const p of PLATFORMS) {
    let account = false
    try {
      account = enabled && allowed && isSupportedSource(p.id) && hasAccount(p.id)
    } catch {
      account = false
    }
    out[p.id] = {
      account,
      anonymous: ANONYMOUS_CAPABLE[p.id] === true,
      // 没账号/没权限一律 false：换源端拿不到会员信号，就按固定平台顺序走
      member: account && platformIsMember(p.id),
      expired: account && platformHealthExpired(p.id),
      health: account && !platformHealthExpired(p.id),
    }
  }
  // 有声书栏目有独立源 id（kw/wy/mg/qq/tingreader/gateway）：只回布尔能力位，
  // 供 /api/music/audiobook/sources 按账号状态分组，绝不带 Cookie/昵称等账号内容。
  for (const [id, anonymous] of Object.entries(ANONYMOUS_CAPABLE)) {
    if (out[id]) continue
    const platformId = id === 'qq' ? 'tx' : id
    let account = false
    try {
      account = enabled && allowed && isSupportedSource(platformId) && hasAccount(platformId)
    } catch {
      account = false
    }
    out[id] = { account, anonymous, member: account && platformIsMember(platformId), expired: account && platformHealthExpired(platformId), health: account && !platformHealthExpired(platformId) }
  }
  return out
}

/** 只读布尔：平台主账号 health 是否 expired（不做低频刷新/不触发任何上游请求） */
function platformHealthExpired(platformId: string): boolean {
  try {
    return store.listAccounts().find(a => a.id === platformId)?.health === 'expired'
  } catch {
    return false
  }
}

export interface AccountHint {
  platform: string
  name: string
  health: AccountHealth
  text: string
  /**
   * expired=登录态失效；notVip=登录正常但不是会员（取会员歌失败时记下）；
   * keepaliveFailed=短期凭证保温连续失败（票过期且换票也没成功，必须重新登录）
   */
  kind?: 'expired' | 'notVip' | 'keepaliveFailed'
}

/**
 * 记录「某平台取链失败且当场复核确认是登录正常但非会员」的时刻。
 * 只用于提示，不影响健康度（非会员不是故障，标红会让用户白折腾重新登录）。
 */
const notVipHintAt = new Map<string, number>()
const NOT_VIP_HINT_TTL = 2 * 3600_000

/**
 * 播放端要主动提示的账号问题。
 *
 * 两类混在一起会让用户白忙：失效要「重新登录」，非会员「重新登录也没用」。
 *   - expired：Cookie 过期/被顶掉 —— 指引重新登录
 *   - notVip：登录正常但没会员权益 —— 指引开会员/换号（仅记录 2 小时内真实触发过的）
 * 待复查/未校验属于提醒，不该在播放时打断用户，不在此列。
 */
export function getAccountHints(): AccountHint[] {
  const hints: AccountHint[] = []
  for (const r of store.listAccounts()) {
    if (!r.configured) continue
    // 保温连续失败优先报：这时 health 已被置为 expired，但原因与「Cookie 失效」不同 ——
    // 号可能还是好的，只是短期票过期且换票失败，重新登录最省事。
    const failed = r.accounts.find(a => a.needsRelogin)
    if (failed) {
      hints.push({
        platform: r.id,
        name: r.name,
        health: r.health,
        kind: 'keepaliveFailed',
        text: `${r.name}账号（${failed.label}）短期凭证已连续 ${failed.keepaliveFailCount} 次无法续期，票已过期 — 请到后台「平台账号」重新登录或更新 Cookie`,
      })
      continue
    }
    if (r.health === 'expired') {
      hints.push({
        platform: r.id,
        name: r.name,
        health: r.health,
        kind: 'expired',
        text: `${r.name}账号已失效，高音质会退回试听或匿名通道，请到后台「平台账号」重新登录或更新 Cookie`,
      })
      continue
    }
    const at = notVipHintAt.get(r.id) ?? 0
    if (at && Date.now() - at < NOT_VIP_HINT_TTL) {
      hints.push({
        platform: r.id,
        name: r.name,
        health: r.health,
        kind: 'notVip',
        text: `${r.name}账号登录正常，但当前不是会员 —— 会员歌曲取不到高音质（重新登录无效；需开通会员，或在后台把有会员的冷备号设为「主账号」）`,
      })
    }
  }
  return hints
}

// ---- 扫码登录（网易云 / QQ / 微信 / 酷狗 / 酷狗概念版） ----
export const qrLoginStart = qrLogin.start
export const qrLoginPoll = qrLogin.poll
export const qrLoginClose = qrLogin.close

// ---- 手机验证码登录（酷狗概念版 / 咪咕） ----
// 咪咕多发一步：通行证每次都要先答一道图形验证码，所以有 qrLoginSmsCaptcha。
export const qrLoginSmsCaptcha = qrLogin.smsCaptcha
export const qrLoginSendSms = qrLogin.sendSms
export const qrLoginLoginSms = qrLogin.loginSms

// ---- 酷狗概念版：VIP 领取（多账号） ----
//
// 概念版是唯一需要「一个平台挂多个号」的场景：每个号每天看广告能领 8×3 小时会员，
// 多开几个号能把会员时长叠起来、也更耐得住某个号被风控。所以这里的语义是：
//   · 取链只走**主账号**（store.getCookie 的定义），避免多号之间来回漂移导致播放失败；
//   · 领 VIP 走**所有账号**，账号之间错峰，一个号失败不影响其他号。

/** 单个账号的会员状态（前端按账号逐行展示） */
export interface LiteAccountVip {
  id: string
  label: string
  primary: boolean
  ok: boolean
  isVip: boolean
  expireAt: number
  remainHours: number
  error?: string
}

/** 概念版状态汇总：主账号字段与旧版一致，另附每个账号的明细与自动领取配置 */
export type KugouLiteVipState = kglite.LiteVipInfo & {
  configured: boolean
  accounts: LiteAccountVip[]
  /** 以下为自动领取配置的生效值，前端表单直接回填 */
  autoClaim: boolean
  startHour: number
  /** 账号之间的错峰间隔（秒），每次随机落在 [gapMinSeconds, gapMaxSeconds] 内 */
  gapMinSeconds: number
  gapMaxSeconds: number
  minRemainHours: number
  /** 每天自动领取跑几轮（每轮都把当日额度领满，所以 1 轮就够） */
  rounds: number
  /** 下一轮自动领取的时间戳（毫秒），没有排程时为 0 */
  nextRunAt: number
  /** 登录态静默续期的排程与最近结果（每账号每周随机一次） */
  tokenRefresh: ReturnType<typeof getKugouLiteTokenRefreshState>
  /** 手动「立即全部领取」的进度：running=true 时前端继续轮询 */
  claimAll: { running: boolean; startedAt: number; finishedAt: number; lastRound: LiteAutoClaimRound | null }
  /**
   * 每日领取账本（落盘）：昨天/今天各账号累计新增了多少会员时长。
   * 领取跑在凌晨的定时任务里，第二天打开面板靠它提示「昨天新增了多久」。
   */
  claimReport: KugouLiteClaimReport
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 概念版账号列表，主账号排在最前面（界面与日志都按这个顺序看） */
function liteAccounts(): Array<{ id: string; label: string; primary: boolean; cookie: string }> {
  const list = store.getCookies('kglite')
  return [...list].sort((a, b) => Number(b.primary) - Number(a.primary))
}

function findLiteAccount(itemId?: string) {
  const list = liteAccounts()
  if (!list.length) return undefined
  if (!itemId) return list[0] // 已按主账号优先排序
  return list.find(a => a.id === itemId)
}

const vipInflight = new Set<string>()

/**
 * 当天额度已领满的账号（itemId → 日期串）。
 *
 * 目的：8 轮定时任务里，第 1 轮就把 8 次额度领完了，后面 7 轮不该再去打平台接口
 * （空转也要 1 次 play_report + 1 次听歌上报，纯属给风控添素材）。
 * 只放内存：重启后忘掉不要紧，下一轮第一次请求返回 30002 会重新记上。
 * ⚠️ 上面这句在 2026-11-16 被证伪并修正：30002 时 `adDone` 根本没赋值，
 * `done>=total` 那一路永远不成立，「重新记上」从未发生。现在改为
 * 「内存 Map（快）+ 账本 adExhausted（准，跨重启）」，见 kgliteLedger。
 */
const liteAdExhaustedAt = new Map<string, string>()

function liteDayKey(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * 立即给某个账号领一次概念版 VIP（听歌 + 看广告）。
 * @param itemId 指定账号；省略时用主账号
 * @param opts.internal 自动连领模式（定时任务）：跳过 90 秒手动冷却、按额度连领
 */
export async function claimKugouLiteVip(
  itemId?: string,
  opts: { internal?: boolean; maxAdTimes?: number } = {},
): Promise<kglite.ClaimVipResult> {
  const acct = findLiteAccount(itemId)
  if (!acct) {
    return { ok: false, gainedHours: 0, steps: [], error: '尚未配置酷狗概念版账号，请先扫码或短信登录' }
  }
  // 防连点：界面上的按钮很容易被按两下，连发会把当日额度白白吃掉。
  // 按账号加锁，A 号在领的时候手动去领 B 号不该被挡。
  if (vipInflight.has(acct.id)) {
    return { ok: false, gainedHours: 0, steps: [], error: `${acct.label} 的上次领取还在进行中，请稍候` }
  }
  vipInflight.add(acct.id)
  try {
    // 今日额度是否已到底：先看进程内 Map，再回落到账本 —— 容器重启后内存会丢，
    // 只有账本记得住，否则重启后每账号又要空打 8 次（见 kgliteLedger 的 adExhausted 注释）
    const adExhausted = liteAdExhaustedAt.get(acct.id) === liteDayKey()
      || isKugouLiteAdExhaustedToday(acct.id)
    const res = await kglite.claimVip(acct.cookie, {
      internal: opts.internal,
      maxAdTimes: opts.maxAdTimes,
      adExhausted: opts.internal ? adExhausted : false,
      // 日志里带上账号名：否则「广告领取中止：错误码 30000」看不出是哪个号
      label: acct.label,
    })
    // 今天领满 / 平台回 30002 → 落账（内存 + 磁盘）。原先只认 adDone>=adTotal，
    // 而 30002 时 adDone 是 undefined，这条分支永远走不到，等于从没记住过。
    if (res.adExhausted) {
      liteAdExhaustedAt.set(acct.id, liteDayKey())
      markKugouLiteAdExhausted({ id: acct.id, label: acct.label, adDone: res.adDone })
    }
    // 记进每日账本：领取发生在凌晨的定时任务里，第二天面板要靠这份记录告诉用户
    // 「昨天一共新增了多少会员时长」，所以这里是唯一的落账点（手动/全部领取/定时都走它）。
    if (res.gainedHours > 0) {
      recordKugouLiteClaim({
        id: acct.id,
        label: acct.label,
        gainedHours: res.gainedHours,
        remainHours: res.remainHours,
      })
    }
    await refreshKugouLiteStatus(acct.cookie, acct.primary ? undefined : acct.id)
    // 非内部调用的手动单号领取：记下分步结果供卡片常驻展示（刷新/重启不丢）
    if (!opts.internal) {
      saveKugouLiteLastRound({
        mode: 'single',
        item: {
          id: acct.id,
          label: acct.label,
          gainedHours: res.gainedHours,
          remainHours: res.remainHours,
          error: res.ok ? undefined : res.error,
          steps: (res.steps || []).map((s: any) => ({ name: s.name, ok: !!s.ok, message: String(s.message || '') })),
        },
      })
    }
    return res
  } finally {
    vipInflight.delete(acct.id)
  }
}

/** 查所有账号的会员信息（供接口直接展示剩余时长） */
export async function getKugouLiteVip(): Promise<KugouLiteVipState> {
  const cfg = getKugouLiteAutoClaimConfig()
  const list = liteAccounts()
  const base = {
    configured: list.length > 0,
    autoClaim: cfg.autoClaim,
    startHour: cfg.startHour,
    gapMinSeconds: cfg.gapMinSeconds,
    gapMaxSeconds: cfg.gapMaxSeconds,
    minRemainHours: cfg.minRemainHours,
    rounds: cfg.rounds,
    nextRunAt: vipNextRunAt,
    tokenRefresh: getKugouLiteTokenRefreshState(),
    claimAll: getKugouLiteClaimAllState(),
    claimReport: getKugouLiteClaimReport(),
    lastRound: getKugouLiteLastRound(),
  }
  if (!list.length) {
    return { ok: false, isVip: false, expireAt: 0, remainHours: 0, error: '尚未配置账号', ...base, accounts: [] }
  }

  const accounts: LiteAccountVip[] = []
  for (const a of list) {
    const info = await kglite.getVipInfo(a.cookie)
    accounts.push({
      id: a.id,
      label: a.label,
      primary: a.primary,
      ok: info.ok,
      isVip: info.isVip,
      expireAt: info.expireAt,
      remainHours: info.remainHours,
      error: info.error,
    })
  }
  const main = accounts[0]
  return {
    ok: main.ok,
    isVip: main.isVip,
    expireAt: main.expireAt,
    remainHours: main.remainHours,
    error: main.ok ? undefined : main.error,
    ...base,
    accounts,
  }
}

/** 把最新会员状态写进缓存与校验记录，界面刷新后立刻能看到 */
async function refreshKugouLiteStatus(cookie: string, itemId?: string): Promise<void> {
  try {
    const info = await kglite.getAccountInfo(cookie)
    if (!itemId && info.ok && typeof info.isVip === 'boolean') {
      vipCache.set('kglite', { at: Date.now(), isVip: info.isVip })
    }
    store.saveVerifyResult('kglite', {
      at: Date.now(),
      ok: info.ok,
      isVip: info.isVip,
      message: info.message,
      nickname: info.nickname,
      verified: info.verified ?? 'online',
    }, itemId)
  } catch (e: any) {
    console.log(`[平台账号] 刷新酷狗概念版状态失败（忽略）：${e?.message || e}`)
  }
}

// ---- 酷狗概念版：每日自动领取（多账号 · 自定义开始时间 · 错峰） ----
//
// 为什么不做「到点就把额度领满」：一次领取给 3 小时，每天 8 次额度刚好覆盖 24 小时，
// 领满会让到期时间一路累加到几个月后——用户看到「VIP 到 2027 年」只会怀疑是不是出错了，
// 而且一旦平台调整规则，攒下的天数未必作数。所以按需续期：剩余不足一天才补，
// 既不断档，也把额度留在真正要紧的时候。
//
// 排程方式：不是「固定间隔的 setInterval」，而是每轮结束后按「开始时间 + 3 小时 × N」
// 重算下一次。这样进程重启也不会漂移，用户把开始时间从 6 点改到 22 点就真的 22 点跑。

/** 每天从开始时间起跑几轮（默认值；实际轮数读 musicAccount.kglite.rounds） */
const AUTO_CLAIM_ROUNDS = 8

/** 读到一份「钳过范围」的自动领取配置，防止手改配置文件把定时器打死 */
export function getKugouLiteAutoClaimConfig(): {
  autoClaim: boolean
  startHour: number
  gapMinSeconds: number
  gapMaxSeconds: number
  minRemainHours: number
  rounds: number
} {
  const c = config()
  const num = (key: string, def: number, min: number, max: number) => {
    const v = Number(c[key])
    if (!Number.isFinite(v)) return def
    return Math.min(max, Math.max(min, Math.floor(v)))
  }
  const gap = liteGapRange(c)
  return {
    autoClaim: c['musicAccount.kglite.autoClaim'] !== false,
    startHour: num('musicAccount.kglite.startHour', 6, 0, 23),
    gapMinSeconds: gap.min,
    gapMaxSeconds: gap.max,
    // 0 = 不限阈值：不管还剩多久，每轮都补（填 0 是合法值，别再钳成 1）。未配置时的默认值也是 0。
    minRemainHours: num('musicAccount.kglite.minRemainHours', 0, 0, 24 * 30),
    // 每天跑几轮：每轮都领满当日额度，所以 1 轮就够；多留几轮只是防容器重启错过那一轮（默认 3）
    rounds: num('musicAccount.kglite.rounds', 3, 1, 24),
  }
}

/** 间隔允许的范围：下限 5 秒（再短就等于连打），上限 1 小时 */
const GAP_LIMIT = { min: 5, max: 3600 }

/**
 * 账号间的错峰间隔，从「固定值」改成「区间内随机」。
 *
 * 固定 N 秒意味着 4 个号在 N、2N、3N 秒的整点依次请求，时间戳摆出来是一条等差数列，
 * 比人工操作更像脚本。区间随机就好得多。
 *
 * 旧键 `musicAccount.kglite.gapSeconds`（v1.5.48 及以前）已由这一对键取代：
 * defaultConfig 会给新键兜底，所以即使老配置文件里还留着旧键，读到的是新默认值（60~600 秒），
 * 不需要写盘迁移。
 */
function liteGapRange(c: Record<string, any>): { min: number; max: number } {
  const read = (key: string): number | null => {
    const v = Number(c[key])
    if (!Number.isFinite(v)) return null
    return Math.min(GAP_LIMIT.max, Math.max(GAP_LIMIT.min, Math.floor(v)))
  }

  let lo = read('musicAccount.kglite.gapMinSeconds')
  let hi = read('musicAccount.kglite.gapMaxSeconds')

  if (lo === null && hi === null) return { min: 60, max: 600 }
  if (lo === null) lo = Math.max(GAP_LIMIT.min, Math.floor((hi as number) / 2))
  if (hi === null) hi = Math.max(lo, 600)
  if (lo > hi) [lo, hi] = [hi, lo]
  return { min: lo, max: hi }
}

/**
 * 在 [min, max] 闭区间里取一个整数秒。min === max 时退化成固定值。
 * 单独导出是为了能写单测：区间取值的边界最容易写错（差一、倒序、负数）。
 */
export function pickGapSeconds(min: number, max: number, rand: () => number = Math.random): number {
  const lo = Math.max(0, Math.floor(Number.isFinite(min) ? min : 0))
  const hi = Math.max(lo, Math.floor(Number.isFinite(max) ? max : lo))
  if (hi === lo) return lo
  return lo + Math.floor(rand() * (hi - lo + 1))
}

let vipTimer: ReturnType<typeof setTimeout> | null = null
let vipNextRunAt = 0

/**
 * 算出下一次该跑的时间（毫秒时间戳）。
 *
 * 每天「startHour 起共 rounds 轮」，但**轮与轮之间是不等额（随机）间隔**——
 * 用当天日期做种子生成随机权重，把 24 小时切成 rounds 段随机长度，所以同一天内的排程稳定
 * （重启不漂移），跨天自然变化，且不会出现「每 3 小时整点」这种一看就像脚本的固定节奏
 * （和账号之间随机错峰是同一套思路）。
 *
 * 每天第一轮固定在 startHour（当天锚点），24 小时被切成 rounds 段，
 * 最后一轮落在「次日锚点之前」，之后留一段间隔回到第二天第一轮——
 * 所以跨过 0 点后的轮次属于「上一天周期」，
 * 必须把昨天、今天、明天三个周期的刻度一起算进去取最小值，否则进程在凌晨重启会跳过
 * 上一天的最后一轮，会员就可能断档。
 *
 * 单独导出是为了能写单测：时区与跨天边界最容易错，而错了只会表现为「会员莫名其妙到期」。
 */
export function seedForDate(d: Date): number {
  // FNV-1a 32 位，把 YYYY-M-D 化成稳定整数种子
  const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  let h = 2166136261
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 某一天（以 startHour 为当天第一轮锚点）的 rounds 轮时间戳：第一轮 = baseMs，
 * 之后 rounds-1 个随机不等额间隔。
 *
 * 关键：24 小时要切成 **rounds 段**（不是 rounds-1 段）。切 rounds-1 段时最后一段合计
 * 正好 24h，最后一轮会落在「次日锚点」上被去重，结果设 3 轮/天实际只跑 2 次。
 * 切成 rounds 段后，最后一轮之后还留着到次日锚点的一段，轮数与实际执行次数才对得上。
 * 导出是为了单测能直接复算、断言「下一次」一定落在这些点上。
 */
export function dayRoundTimes(baseMs: number, rounds: number, seed: number): number[] {
  const n = Math.max(1, Math.floor(rounds))
  if (n <= 1) return [baseMs]
  const rnd = mulberry32(seed)
  // 权重 [0.5, 1.5)：均值 1，段长在「平均间隔的 50%~150%」之间波动，
  // 既明显不等额，又不会出现 24 轮时某两轮只隔几分钟这种极端值。
  const weights: number[] = []
  for (let i = 0; i < n; i++) weights.push(0.5 + rnd())
  const sum = weights.reduce((a, b) => a + b, 0)
  const dayMs = 24 * 3600_000
  const times: number[] = [baseMs]
  let acc = 0
  for (let i = 0; i < n - 1; i++) {
    acc += (dayMs * weights[i]) / sum
    times.push(baseMs + acc)
  }
  return times
}

export function nextAutoClaimAt(startHour: number, now = Date.now(), rounds = AUTO_CLAIM_ROUNDS): number {
  const hour = Math.min(23, Math.max(0, Math.floor(Number.isFinite(startHour) ? startHour : 6)))
  const n = Math.max(1, Math.floor(rounds))
  let next = Number.POSITIVE_INFINITY
  for (let dayOffset = -1; dayOffset <= 1; dayOffset++) {
    const base = new Date(now)
    base.setDate(base.getDate() + dayOffset)
    base.setHours(hour, 0, 0, 0)
    const seed = seedForDate(base)
    for (const t of dayRoundTimes(base.getTime(), n, seed)) {
      if (t > now && t < next) next = t
    }
  }
  // 正常不会走到这里（三个周期足以覆盖前后各一天），留个安全值免得定时器变成 0 延迟狂转
  return Number.isFinite(next) ? next : now + 3600_000
}

export interface LiteAutoClaimAccount {
  id: string
  label: string
  primary: boolean
  skipped: boolean
  reason?: string
  gainedHours?: number
  remainHours?: number
  error?: string
}

export interface LiteAutoClaimRound {
  startedAt: number
  /** 整轮没跑的原因（总开关关 / 自动领取关 / 没账号） */
  halted?: string
  accounts: LiteAutoClaimAccount[]
}

/**
 * 手动「立即全部领取」的进度状态。
 *
 * 一轮最多可能跑几十分钟（账号之间要按 300~1200 秒错峰），挂在 HTTP 请求上等必然被
 * 浏览器/反代掐断，用户看到的是「领取失败」而后台其实还在跑 —— 所以改成后台跑、前端轮询。
 */
let claimAllRunning = false
let claimAllStartedAt = 0
let claimAllFinishedAt = 0
let claimAllLastRound: LiteAutoClaimRound | null = null

export function getKugouLiteClaimAllState(): {
  running: boolean
  startedAt: number
  finishedAt: number
  lastRound: LiteAutoClaimRound | null
} {
  return {
    running: claimAllRunning,
    startedAt: claimAllStartedAt,
    finishedAt: claimAllFinishedAt,
    lastRound: claimAllLastRound,
  }
}

/** 手动「立即全部领取」：后台开跑，立刻返回，结果靠轮询 claimAll 状态拿 */
export function startKugouLiteClaimAll(): { started: boolean; running: boolean; message: string } {
  if (claimAllRunning) {
    return { started: false, running: true, message: '上一轮「全部领取」还在进行中，完成后再点' }
  }
  claimAllRunning = true
  claimAllStartedAt = Date.now()
  claimAllFinishedAt = 0
  void runKugouLiteAutoClaim({ force: true })
    .then(round => {
      claimAllLastRound = round
    })
    .catch((e: any) => {
      console.log(`[平台账号] 概念版全部领取出错（忽略）：${e?.message || e}`)
      claimAllLastRound = { startedAt: claimAllStartedAt, halted: `出错：${e?.message || e}`, accounts: [] }
    })
    .finally(() => {
      claimAllRunning = false
      claimAllFinishedAt = Date.now()
    })
  return {
    started: true,
    running: true,
    message: '已在后台逐个领取（账号之间有错峰间隔），完成后自动出结果',
  }
}

/**
 * 跑一轮自动补领：逐个账号判定剩余时长，够用就跳过，不够就领。
 *
 * @param opts.force 忽略「剩余时长阈值」，无条件给每个账号领一次（手动「全部领取」用）
 */
export async function runKugouLiteAutoClaim(opts: { force?: boolean } = {}): Promise<LiteAutoClaimRound> {
  const startedAt = Date.now()
  // 与「启用账号取链」开关解耦（用户 2026-10-31 明确）：那个开关只表示「要不要用账号去取链播放」，
  // 不等于「不管账号权益了」。领取 VIP 属于账号自身的权益维护（和咪咕保温同一性质），
  // 关掉取链也应照常领 —— 否则关了取链再打开，会员早断了。
  // 这里只认「自动领取」自己的开关（或用户手动点的 force）。
  const cfg = getKugouLiteAutoClaimConfig()
  if (!cfg.autoClaim && !opts.force) return { startedAt, halted: '自动领取已关闭', accounts: [] }

  const list = liteAccounts()
  if (!list.length) return { startedAt, halted: '未配置酷狗概念版账号', accounts: [] }

  const accounts: LiteAutoClaimAccount[] = []
  for (let i = 0; i < list.length; i++) {
    const acct = list[i]
    // 账号之间错峰：多个号连着打同一个接口，很容易被平台按设备/网络维度风控。
    // 间隔在配置的区间里随机取，不要固定值（等间隔的请求序列更像脚本）。
    if (i > 0 && cfg.gapMaxSeconds > 0) {
      const gap = pickGapSeconds(cfg.gapMinSeconds, cfg.gapMaxSeconds)
      if (gap > 0) {
        console.log(`[平台账号] 概念版自动补领｜下一个账号等 ${gap} 秒（区间 ${cfg.gapMinSeconds}~${cfg.gapMaxSeconds} 秒随机）`)
        await sleep(gap * 1000)
      }
    }

    // 今日额度已确认到底就整轮跳过（2026-11-16）：零成本判断，只读账本、不发任何请求。
    // 原先只在 claimVip 内部跳过「广告」那一段、听歌上报照样发，而且内存 Map 重启即忘
    // —— 同一天两轮 5 个账号合计 0 小时就是这么来的。
    // force（手动「全部领取」）照打，尊重用户明确意图。
    if (!opts.force && isKugouLiteAdExhaustedToday(acct.id)) {
      console.log(`[平台账号] 概念版自动补领｜${acct.label}：今日额度已领满，本轮跳过（不再请求平台）`)
      accounts.push({ id: acct.id, label: acct.label, primary: acct.primary, skipped: true, reason: '今日额度已领满' })
      continue
    }

    const vip = await kglite.getVipInfo(acct.cookie)
    if (!vip.ok) {
      // 查不到会员状态时不动手：盲领可能把额度浪费在已经垫了很多天的情况下
      console.log(`[平台账号] 概念版自动补领｜${acct.label}：会员状态查询失败，本轮跳过（${vip.error || '未知原因'}）`)
      accounts.push({ id: acct.id, label: acct.label, primary: acct.primary, skipped: true, reason: `会员信息查询失败：${vip.error || '未知原因'}` })
      continue
    }
    // minRemainHours = 0 表示用户主动关掉了「够用就跳过」：不看剩余，每轮都补。
    if (!opts.force && cfg.minRemainHours > 0 && vip.remainHours >= cfg.minRemainHours) {
      // 跳过也要留一行：否则定时器到底有没有在跑，只能靠猜
      console.log(`[平台账号] 概念版自动补领｜${acct.label}：剩余 ${vip.remainHours} 小时（≥${cfg.minRemainHours}），本轮跳过`)
      accounts.push({ id: acct.id, label: acct.label, primary: acct.primary, skipped: true, reason: `剩余 ${vip.remainHours} 小时，暂不需要补领` })
      continue
    }

    // 一轮内把当天额度领满（平台 8 次 × 3 小时 = 24 小时，刚好覆盖一天）；
    // 之后的轮次会被本轮开头的账本判断直接跳过，一个请求都不发。
    const res = await claimKugouLiteVip(acct.id, { internal: true, maxAdTimes: kglite.DAILY_CLAIM_LIMIT })
    const quota = res.adDone !== undefined ? `，今日额度 ${res.adDone}/${res.adTotal ?? kglite.DAILY_CLAIM_LIMIT}` : ''
    console.log(
      `[平台账号] 概念版自动补领｜${acct.label}（领取前剩余 ${vip.remainHours} 小时）：`
      + `${res.ok ? `获得 ${res.gainedHours} 小时` : '未获得'}${quota}`
      + `${res.remainHours !== undefined ? `，现剩余 ${res.remainHours} 小时` : ''}`
      + `${res.ok ? '' : `（${res.error || ''}）`}`,
    )
    accounts.push({
      id: acct.id,
      label: acct.label,
      primary: acct.primary,
      skipped: false,
      gainedHours: res.gainedHours,
      remainHours: res.remainHours,
      error: res.ok ? undefined : res.error,
    })
  }

  const gained = accounts.reduce((sum, a) => sum + (a.gainedHours || 0), 0)
  console.log(`[平台账号] 概念版自动补领本轮结束：${accounts.filter(a => !a.skipped).length} 个账号执行领取，合计 ${gained} 小时`)
  saveKugouLiteLastRound({
    mode: opts.force ? 'manual' : 'auto',
    items: accounts.map(a => ({
      id: a.id,
      label: a.label,
      skipped: a.skipped,
      reason: a.reason,
      gainedHours: a.gainedHours,
      remainHours: a.remainHours,
      error: a.error,
    })),
  })
  return { startedAt, accounts }
}

/** 按「开始时间 + 3 小时」重算并挂上下一次定时器 */
function scheduleNextAutoClaim(): void {
  if (vipTimer) return
  const cfg = getKugouLiteAutoClaimConfig()
  if (!cfg.autoClaim) {
    vipNextRunAt = 0
    console.log('[平台账号] 酷狗概念版 VIP 自动领取处于关闭状态（后台开启后会自动排程，无需重启）')
    return
  }
  const at = nextAutoClaimAt(cfg.startHour, Date.now(), cfg.rounds)
  vipNextRunAt = at
  const delay = Math.max(1000, at - Date.now())
  const timer = setTimeout(() => {
    vipTimer = null
    vipNextRunAt = 0
    void runKugouLiteAutoClaim()
      .catch(e => console.log(`[平台账号] 概念版自动领取出错（忽略）：${e?.message || e}`))
      .finally(() => scheduleNextAutoClaim())
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()
  vipTimer = timer

  const pad = (n: number) => String(n).padStart(2, '0')
  const when = new Date(at)
  console.log(
    `[平台账号] 酷狗概念版 VIP 自动领取已排程：每天 ${pad(cfg.startHour)}:00 起共 ${cfg.rounds} 轮，轮间随机不等额间隔（当天稳定、跨天变化，铺满 24h）；每轮把当日额度连领到满；`
    + `${cfg.minRemainHours > 0 ? `剩余不足 ${cfg.minRemainHours} 小时才领` : '不看剩余、每轮都补'}，账号间隔 ${cfg.gapMinSeconds}~${cfg.gapMaxSeconds} 秒随机；`
    + `下一轮 ${when.getMonth() + 1}/${when.getDate()} ${pad(when.getHours())}:${pad(when.getMinutes())}`,
  )
}

/** 启动概念版 VIP 自动领取（按开始时间排第一轮） */
export function startKugouLiteVipAutoClaim(): void {
  scheduleNextAutoClaim()
}

/** 配置改动（开始时间 / 开关 / 间隔）后重排定时器，不必重启进程 */
export function rescheduleKugouLiteVipAutoClaim(): void {
  if (vipTimer) {
    clearTimeout(vipTimer)
    vipTimer = null
  }
  vipNextRunAt = 0
  scheduleNextAutoClaim()
}

// ---- 酷狗概念版：登录态静默续期（每账号每周随机一次 · 账号之间错开） ----
//
// 为什么需要：概念版是「App token」登录态，大约 60 天过期。过期后取链/领 VIP 全线 35005，
// 只能让用户重新扫码或收短信 —— 而有续期接口时，这件事可以完全静默完成。
//
// 为什么不是「每周日统一刷一次」（上游 KGM-AUTO-CHECKIN 的做法）：
//   所有账号在同一时刻打同一个登录接口，时间戳摆出来就是一条竖线，风控最喜欢这种形状；
//   而且一旦那一次网络抖动，全体一起等一周。这里改成：
//     · 每个账号自己的下一次时间 = 6~8 天随机（连 token 续期日都在漂移，不是固定星期几）；
//     · 首次排程按账号数把一周切成等份，均匀铺开（新号不会全挤在同一天）；
//     · 任意两个账号的续期时刻至少隔开 minSep（账号越多间隔越短，但不少于 4 小时）；
//     · 同一轮里真的有多个账号到期时，账号之间仍按「领取」那套 60~600 秒随机错峰。
// 排程落盘（store 的 tokenRefreshAt），所以容器重建不会把「每周一次」推成「每次重启一次」。
const TOKEN_REFRESH_TICK_MS = 30 * 60_000
const DAY_MS = 24 * 3600_000

export interface KugouLiteTokenRefreshConfig {
  enabled: boolean
  minDays: number
  maxDays: number
}

export function getKugouLiteTokenRefreshConfig(): KugouLiteTokenRefreshConfig {
  const c = config()
  const num = (key: string, def: number, min: number, max: number) => {
    const v = Number(c[key])
    if (!Number.isFinite(v)) return def
    return Math.min(max, Math.max(min, v))
  }
  const minDays = num('musicAccount.kglite.tokenRefreshMinDays', 6, 1, 30)
  const maxDays = Math.max(minDays, num('musicAccount.kglite.tokenRefreshMaxDays', 8, 1, 60))
  return {
    enabled: c['musicAccount.kglite.tokenRefresh'] !== false,
    minDays,
    maxDays,
  }
}

/**
 * 账号之间的最小间隔：按「一周分给每个账号的份额」的 80% 算，夹在 [4h, 36h]。
 *
 * 取 80% 而不是 100%：留一点余量，否则 N 个号刚好把一周除尽，每周都落在同一批时刻上，
 * 又变回「固定日历」了。36 小时上限保证 1~2 个号时也不会隔出好几天；
 * 4 小时下限保证号再多也不会在同一小时里连打（那和「一起刷」没区别）。
 */
export function tokenRefreshSeparationMs(accountCount: number): number {
  const n = Math.max(1, Math.floor(accountCount))
  const share = (7 * DAY_MS) / n
  return Math.min(36 * 3600_000, Math.max(4 * 3600_000, Math.round(share * 0.8)))
}

/**
 * 算「这个账号下一次续期」的时刻：在 [minDays, maxDays] 天里随机，
 * 与其它账号的已排时刻至少隔开 minSep；连续撞车就按最小间隔顺延。
 *
 * 导出是为了单测：区间/边界/撞车顺延这三处最容易写错，
 * 写错的表现分别是「永远不续」「天天续」「几个号又挤到一起」，都很难从界面看出来。
 */
export function planTokenRefreshAt(
  now: number,
  opts: {
    minDays: number
    maxDays: number
    others?: number[]
    minSepMs?: number
    rand?: () => number
  },
): number {
  const rand = opts.rand || Math.random
  const lo = Math.max(0.5, Number.isFinite(opts.minDays) ? opts.minDays : 6)
  const hi = Math.max(lo, Number.isFinite(opts.maxDays) ? opts.maxDays : 8)
  const others = (opts.others || []).filter(t => Number.isFinite(t) && t > 0)
  const minSep = Math.max(0, opts.minSepMs ?? tokenRefreshSeparationMs(others.length + 1))

  let at = 0
  for (let i = 0; i < 12; i++) {
    at = now + Math.floor((lo + rand() * (hi - lo)) * DAY_MS)
    if (!others.some(o => Math.abs(o - at) < minSep)) return at
  }
  // 一直撞车（账号很多、区间又窄）：直接按最小间隔往后排，保证彼此不重叠
  for (const o of others) {
    if (Math.abs(o - at) < minSep) at = o + minSep
  }
  return at
}

/**
 * 首次排程：把未来一周切成 count 等份，第 i 个账号落在第 i 份的中间并带 ±25% 抖动。
 *
 * 为什么不直接对每个号各随机一个 6~8 天：那样 3 个号有相当概率全挤在头两天，
 * 「间隔开」这件事就名存实亡了。等份 + 抖动既保证铺开，又不会变成固定星期几。
 */
export function seedTokenRefreshAt(
  now: number,
  index: number,
  count: number,
  rand: () => number = Math.random,
): number {
  const n = Math.max(1, count)
  const slot = (7 * DAY_MS) / n
  const base = now + (index + 0.5) * slot
  const jitter = (rand() - 0.5) * slot * 0.5
  return Math.round(base + jitter)
}

let tokenRefreshTimer: ReturnType<typeof setTimeout> | null = null
let tokenRefreshBoot: ReturnType<typeof setTimeout> | null = null
let tokenRefreshRunning = false
let tokenRefreshLastAt = 0

export interface KugouLiteTokenRefreshAccountState {
  id: string
  label: string
  primary: boolean
  /** 下一次计划续期时刻（0 = 未排程） */
  nextAt: number
  /** 上一次续期成功时刻（0 = 从未成功） */
  lastAt: number
  /** 上一次续期结果说明 */
  note: string
}

export function getKugouLiteTokenRefreshState(): {
  enabled: boolean
  minDays: number
  maxDays: number
  running: boolean
  lastRunAt: number
  accounts: KugouLiteTokenRefreshAccountState[]
} {
  const cfg = getKugouLiteTokenRefreshConfig()
  const views = new Map(store.listAccountItems('kglite').map(v => [v.id, v]))
  const accounts = store.getCookies('kglite')
    .map(a => {
      const v = views.get(a.id)
      return {
        id: a.id,
        label: a.label,
        primary: a.primary,
        nextAt: Number(v?.tokenRefreshAt || 0),
        lastAt: Number(v?.tokenRefreshedAt || 0),
        note: v?.tokenRefreshNote || '',
      }
    })
    .sort((a, b) => Number(b.primary) - Number(a.primary))
  return {
    enabled: cfg.enabled,
    minDays: cfg.minDays,
    maxDays: cfg.maxDays,
    running: tokenRefreshRunning,
    lastRunAt: tokenRefreshLastAt,
    accounts,
  }
}

/**
 * 给还没有排程的账号补一个首次时间：把未来一周按账号数切成等份，一个号占一份。
 * 已排过的账号不动：那是它自己摇出来的时间，重排等于把「随机」变成「跟着别人变」。
 *
 * 为什么首次不用 planTokenRefreshAt（在 6~8 天里随机）：3 个号各自随机有很大概率
 * 全挤在头两天，「账号之间错开」就名存实亡。等份 + 抖动既铺满一周，又不是固定星期几。
 */
function ensureTokenRefreshSchedules(now = Date.now()): number {
  const cfg = getKugouLiteTokenRefreshConfig()
  const list = liteAccounts()
  if (!list.length) return 0
  const views = new Map(store.listAccountItems('kglite').map(v => [v.id, v]))
  const minSep = tokenRefreshSeparationMs(list.length)
  const known = list
    .map(a => Number(views.get(a.id)?.tokenRefreshAt || 0))
    .filter(t => t > 0)
  const missing = list.filter(a => Number(views.get(a.id)?.tokenRefreshAt || 0) <= 0)
  if (!missing.length) return 0

  let added = 0
  for (const a of missing) {
    // 用它在完整列表里的序号定位：账号增删后新号会落在空档附近，而不是全挤到一起
    const index = list.findIndex(x => x.id === a.id)
    let at = seedTokenRefreshAt(now, index, list.length)
    // 与已排时刻撞车（< minSep）就顺延，保证「至少隔开」这条硬约束
    for (let guard = 0; guard < 30 && known.some(o => Math.abs(o - at) < minSep); guard++) {
      at += minSep
    }
    known.push(at)
    store.setTokenRefreshState('kglite', a.id, { at })
    added++
  }
  if (added) {
    console.log(
      `[平台账号] 概念版登录态续期已排程：${added} 个账号（每 ${cfg.minDays}~${cfg.maxDays} 天随机一次，`
      + `账号之间至少隔 ${Math.round(minSep / 3600_000)} 小时）`,
    )
  }
  return added
}

export interface KugouLiteTokenRefreshAccountResult {
  id: string
  label: string
  primary: boolean
  ok: boolean
  changed?: boolean
  nextAt: number
  message: string
}

/**
 * 执行一轮续期。
 *
 * 三种入口共用一套逻辑：
 *   - 定时心跳：`{dueOnly:true}` —— 只处理已到期的账号（绝大多数轮次什么都不做）
 *   - 定时心跳：`{ dueOnly: true }` —— 只处理已到期的账号（受自动续期开关控制）
 *   - 界面「续期到期账号」：`{ due: true }` —— 与定时同口径处理所有到期账号（主+备），手动触发故不受自动开关限制
 *   - 界面「全部强制续期」：`{ all: true }` —— 所有已配置账号各续一次（号间随机错峰）
 *   - 默认不传参 / `{ itemId }` —— 只续主账号 / 指定某一个账号
 *
 * @param opts.itemId 只续这一个账号
 */
export async function runKugouLiteTokenRefresh(
  opts: { itemId?: string; all?: boolean; dueOnly?: boolean; due?: boolean } = {},
): Promise<{ accounts: KugouLiteTokenRefreshAccountResult[]; halted?: string }> {
  const cfg = getKugouLiteTokenRefreshConfig()
  const manual = !opts.dueOnly
  if (!cfg.enabled && !manual) return { accounts: [], halted: '登录态续期已关闭' }
  if (tokenRefreshRunning) return { accounts: [], halted: '上一轮续期还在进行中' }

  const list = liteAccounts()
  if (!list.length) return { accounts: [], halted: '未配置酷狗概念版账号' }

  const now = Date.now()
  ensureTokenRefreshSchedules(now)
  const views = new Map(store.listAccountItems('kglite').map(v => [v.id, v]))
  const gapCfg = getKugouLiteAutoClaimConfig()
  const isDue = (a: { id: string }) => {
    const at = Number(views.get(a.id)?.tokenRefreshAt || 0)
    return at > 0 && at <= now
  }

  let targets = list
  if (opts.itemId) targets = list.filter(a => a.id === opts.itemId)
  else if (opts.all) {
    // 手动「全部强制续期」：所有已配置账号各续一次（含未到排程期的备号）
    targets = list
  } else if (opts.dueOnly || opts.due) {
    // 定时心跳与界面「续期到期账号」共用同一到期口径：主号与备号一视同仁
    targets = list.filter(isDue)
  } else {
    // 不传参默认：只续主账号（列表已按主账号优先排序）
    targets = list.slice(0, 1)
  }
  if (!targets.length) return { accounts: [] }

  tokenRefreshRunning = true
  tokenRefreshLastAt = now
  const results: KugouLiteTokenRefreshAccountResult[] = []
  try {
    const manualBatch = !opts.dueOnly && !opts.due
    for (let i = 0; i < targets.length; i++) {
      const acct = targets[i]
      // 手动批量续期是用户守着点的操作：号间 12~28 秒随机错峰即可，不套用每日领取的 60~600s 长间隔；
      // 定时到期续期（dueOnly/due）仍用长间隔（或由后台手动任务分批）。
      const gapMin = manualBatch ? 12 : gapCfg.gapMinSeconds
      const gapMax = manualBatch ? 28 : gapCfg.gapMaxSeconds
      if (i > 0 && gapMax > 0) {
        const gap = pickGapSeconds(gapMin, gapMax)
        if (gap > 0) {
          console.log(`[平台账号] 概念版续期｜下一个账号等 ${gap} 秒（账号之间错峰）`)
          await sleep(gap * 1000)
        }
      }
      const res = await kglite.refreshLoginToken(acct.cookie)
      const doneAt = Date.now()
      // 其它账号的下次续期时刻（每轮重新读：本轮前面已经续过的号时间已经变了）
      const viewNow = new Map(store.listAccountItems('kglite').map(v => [v.id, v]))
      const others = store.getCookies('kglite')
        .filter(a => a.id !== acct.id)
        .map(a => Number(viewNow.get(a.id)?.tokenRefreshAt || 0))
        .filter(t => t > 0)
      if (res.ok && res.cookie) {
        const saved = store.refreshCookie('kglite', res.cookie, acct.id)
        // 续期成功本身也是「平台刚刚接受了这个号」的硬证据
        store.touchAccountSeen('kglite', acct.id)
        const nextAt = planTokenRefreshAt(doneAt, {
          minDays: cfg.minDays,
          maxDays: cfg.maxDays,
          others,
          minSepMs: tokenRefreshSeparationMs(list.length),
        })
        store.setTokenRefreshState('kglite', acct.id, {
          at: nextAt,
          refreshedAt: doneAt,
          note: saved.success ? res.message : `续期成功但写回失败：${saved.error || '未知'}`,
        })
        console.log(
          `[平台账号] 概念版续期｜${acct.label}：${res.message}`
          + `${saved.success ? '' : `（写回失败：${saved.error || '未知'}）`}`
          + `，下次 ${new Date(nextAt).toLocaleString('zh-CN')}`,
        )
        results.push({
          id: acct.id, label: acct.label, primary: acct.primary, ok: true,
          changed: res.changed, nextAt, message: res.message || '续期成功',
        })
        continue
      }

      // 失败：登录态真失效（20017/20018）重试也没用，等一周后再试并让用户去重登；
      // 其余（网络/风控）第二天再来一次，别把一个瞬时失败拖成一周。
      const dead = res.errorCode === 20017 || res.errorCode === 20018
      const retryAt = doneAt + (dead ? Math.max(1, cfg.minDays) * DAY_MS : DAY_MS)
      const note = `${dead ? '登录态已失效，需要重新登录' : '续期失败'}：${res.message || '未知原因'}`
      store.setTokenRefreshState('kglite', acct.id, { at: retryAt, note })
      console.log(`[平台账号] 概念版续期｜${acct.label}：${note}（下次 ${new Date(retryAt).toLocaleString('zh-CN')}）`)
      results.push({ id: acct.id, label: acct.label, primary: acct.primary, ok: false, nextAt: retryAt, message: res.message || '未知原因' })
    }
  } finally {
    tokenRefreshRunning = false
  }
  return { accounts: results }
}

const manualRefreshJobs = new Map<string, {
  running: boolean
  startedAt: number
  finishedAt: number
  accounts: KugouLiteTokenRefreshAccountResult[]
  halted?: string
}>()

/**
 * 后台异步手动续期（用于「全部续期 / 续期到期账号」多号批量操作）：
 * 多号错开动则几分钟，同步挂 HTTP 必超时；立即返回 jobKey 供前端轮询进度。
 */
export function startKugouLiteTokenRefreshBackground(opts: { all?: boolean; due?: boolean } = {}): { started: boolean; jobKey: string; halted?: string } {
  if (tokenRefreshRunning) return { started: false, jobKey: '', halted: '上一轮续期还在进行中' }
  // 先按过滤口径预检有没有目标，避免空跑一个后台任务
  const jobKey = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const job = { running: true, startedAt: Date.now(), finishedAt: 0, accounts: [] as KugouLiteTokenRefreshAccountResult[], halted: undefined as string | undefined }
  manualRefreshJobs.set(jobKey, job)
  // 只保留最近 20 条任务记录
  if (manualRefreshJobs.size > 20) {
    const firstKey = manualRefreshJobs.keys().next().value
    if (firstKey) manualRefreshJobs.delete(firstKey)
  }
  void runKugouLiteTokenRefresh({ all: !!opts.all, due: !!opts.due })
    .then(r => { job.accounts = r.accounts; job.halted = r.halted })
    .catch(e => { job.halted = e?.message || String(e) })
    .finally(() => { job.running = false; job.finishedAt = Date.now() })
  return { started: true, jobKey }
}

export function getKugouLiteTokenRefreshJob(jobKey: string): { running: boolean; startedAt: number; finishedAt: number; accounts: KugouLiteTokenRefreshAccountResult[]; halted?: string } | null {
  return manualRefreshJobs.get(jobKey) || null
}

/** 心跳：每 30 分钟看一眼有没有到期的账号（没到期就只查内存，不发任何请求） */
export function startKugouLiteTokenRefresh(): void {
  if (tokenRefreshTimer || tokenRefreshBoot) return
  const cfg = getKugouLiteTokenRefreshConfig()
  if (!cfg.enabled) {
    console.log('[平台账号] 概念版登录态续期已关闭（musicAccount.kglite.tokenRefresh=false）')
    return
  }
  const boot = setTimeout(() => {
    tokenRefreshBoot = null
    try {
      ensureTokenRefreshSchedules()
    } catch (e: any) {
      // 首次排程失败不能把进程带走（定时器里抛异常是未捕获异常）；
      // 下一轮心跳还会再试，账号按「未排程」静置，不会误发请求。
      console.log(`[平台账号] 概念版续期首次排程失败（忽略）：${e?.message || e}`)
    }
    void runKugouLiteTokenRefresh({ dueOnly: true })
      .then(r => {
        if (r.accounts.length) console.log(`[平台账号] 概念版续期本轮完成：${r.accounts.length} 个账号`)
      })
      .catch(e => console.log(`[平台账号] 概念版续期出错（忽略）：${e?.message || e}`))
      .finally(() => tick())
  }, 5 * 60_000)
  tokenRefreshBoot = boot
  if (typeof boot.unref === 'function') boot.unref()

  const tick = (): void => {
    // 跑到一半被关掉（配置里取消勾选）时不再续心跳，否则「关掉」只生效到下一轮
    if (!getKugouLiteTokenRefreshConfig().enabled) {
      tokenRefreshTimer = null
      console.log('[平台账号] 概念版登录态续期已关闭，心跳停止')
      return
    }
    tokenRefreshTimer = setTimeout(() => {
      tokenRefreshTimer = null
      void runKugouLiteTokenRefresh({ dueOnly: true })
        .catch(e => console.log(`[平台账号] 概念版续期出错（忽略）：${e?.message || e}`))
        .finally(() => tick())
    }, TOKEN_REFRESH_TICK_MS)
    if (tokenRefreshTimer && typeof tokenRefreshTimer.unref === 'function') tokenRefreshTimer.unref()
  }
  console.log(
    `[平台账号] 概念版登录态续期已排程：每账号 ${cfg.minDays}~${cfg.maxDays} 天随机一次，`
    + `账号之间至少隔 ${Math.round(tokenRefreshSeparationMs(Math.max(1, liteAccounts().length)) / 3600_000)} 小时；`
    + '启动 5 分钟后补排首次时间',
  )
}

/** 配置改动（开关 / 天数区间）后重排：只清定时器，不改已落盘的到期时间 */
export function rescheduleKugouLiteTokenRefresh(): void {
  if (tokenRefreshBoot) {
    clearTimeout(tokenRefreshBoot)
    tokenRefreshBoot = null
  }
  if (tokenRefreshTimer) {
    clearTimeout(tokenRefreshTimer)
    tokenRefreshTimer = null
  }
  if (getKugouLiteTokenRefreshConfig().enabled) startKugouLiteTokenRefresh()
}

// ---- 酷我免费畅听时长（三本账：freemium / freeMode cyp / freeMode music） ----
export {
  claimKuwoFreeMode,
  runKuwoFreeModeManual,
  maybeClaimKuwoFreeModeOnDemand,
  getKuwoFreeModeConfig,
  getKuwoFreeModeState,
  getKuwoFreeModeReport,
  runKuwoFreeModeRound,
  scheduleNextKuwoFreeMode,
  rescheduleKuwoFreeMode,
  shouldClaimByTime,
  recommendKuwoLane,
} from './kuwoFreeMode'
export type { KuwoFreeModeConfig, KuwoFreeModeState, KuwoFreeClaimOutcome, KuwoFreeRoundReport, KuwoFreeManualResult } from './kuwoFreeMode'
export type { KuwoFreeLane } from './resolvers/kuwoFreeMode'
export { probeKugouStdFreeMode } from './resolvers/kugouStdFreeMode'

// ---- 酷狗标准版签到领免费听时长 ----
export { claimKugouStdCheckInOnce, getKugouStdCheckInState, runKugouStdCheckInRound, scheduleNextKugouStdCheckIn, rescheduleKugouStdCheckIn, getKugouStdCheckInConfig } from './kugouStdFreeCheckIn'
export type { KugouStdCheckInConfig, KugouStdCheckInState } from './kugouStdFreeCheckIn'

// ---- 酷狗标准版免听积分档位领奖（h5_act_claim，默认关） ----
export { claimKugouH5ActOnce, getKugouH5ClaimState, runKugouH5ClaimRound, scheduleNextKugouH5Claim, rescheduleKugouStdH5Claim, getKugouH5ClaimConfig } from './kugouStdH5Claim'
export type { KugouH5ClaimConfig, KugouH5ClaimState } from './kugouStdH5Claim'
export { pickClaimableLevels } from './kugouStdH5ActPick'
// ---- 酷狗标准版福利红卡 2238（看视频领 1 天豪华 VIP，纯协议） ----
export { getKugouStdRedCardConfig, claimKugouStdRedCardOnce, runKugouStdRedCardRound, scheduleNextKugouStdRedCard, rescheduleKugouStdRedCard, getKugouStdRedCardState } from './kugouStdRedCard'
export type { KugouStdRedCardConfig } from './kugouStdRedCard'
export { getNotifyConfigPublic, sendTestNotify, reportScriptEvent, startNotifyFlush, notify } from './notify'
// ---- 告警中心：降噪/已阅静默 ----
export { notifyMuteUntil, muteAlreadyRead, getNotifyAggState } from './notify'
export { fetchKugouH5ActList, claimKugouH5ActLevel, kgH5AuthSign, kgH5UrlSignature } from './resolvers/kugouStdH5Act'
export type { KugouH5ActList, KugouH5ClaimResult } from './resolvers/kugouStdH5Act'


// ---- 咪咕 AI豆兑换 1 天天籁体验会员 ----
export { claimMiguAiBean, getMiguAiBeanState, runMiguAiBeanRound, scheduleNextMiguAiBean, rescheduleMiguAiBean, getMiguAiBeanConfig, maybeRedeemMiguAiBeanOnDemand, runMiguDailySigns } from './miguAiBeanSchedule'
export type { MiguAiBeanConfig, MiguAiBeanState } from './miguAiBeanSchedule'
export { fetchMiguAiBeanTasks, redeemMiguAiBean } from './miguAiBean'
export { runDailyTaskRound, scheduleNextDailyTask, rescheduleDailyTask, getDailyTaskConfig } from './dailyTask'
export { getMiguPipeConfig, getMiguPipeStatus, getMiguPipeAccounts, scheduleNextMiguPipe, rescheduleMiguPipe, runMiguPipeManual, reportPipeCallback, claimAllClaimable, fetchMiguAccountGaps } from './miguDailyPipeline'
export type { DailyTaskLedgerEntry, DailyTaskKind } from './dailyTask'

// ---- 浏览器扩展包（一键同步 Cookie） ----
export { buildExtensionZip } from './extensionZip'

// ---- 网易云每日签到领奖（低风险权益维护） ----
export { startNeteaseBenefits, rescheduleNeteaseBenefits, runNeteaseBenefits, getNeteaseBenefitsConfig, getNeteaseBenefitsReport, startNeteaseBenefitsManual, getNeteaseBenefitsManualState } from './neteaseBenefits'
export { startNeteaseListening, rescheduleNeteaseListening, runNeteaseListening, startNeteaseListeningManual, getNeteaseListeningManualState, getNeteaseListeningConfig, getNeteaseListeningReport } from './neteaseListening'
// ---- 播放层听歌时长上报（一期 wy）：用户正常播放时由前端回调上报 ----
export { reportPlayback, getPlaybackReportConfig, getPlaybackReportSummary, getPlaybackReportEventStats, mergePlaybackReportSources, PLAYBACK_REPORT_SOURCES } from './playbackReport'
export { fetchKugouTrialHint, fetchKugouRemainQuota } from './kugouTrialHint'
// ---- QQ 音乐 App 长期凭证导入 / 查询 / 清除（与取链 Cookie 解耦） ----
export { importQqAppSession, clearQqAppSession, getQqAppSessionStatus, runQqCredentialRefresh } from './qqListeningReport'
