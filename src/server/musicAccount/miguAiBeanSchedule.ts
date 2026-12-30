/**
 * 咪咕 AI豆兑换编排层（沿用酷我免费畅听的账本/定时/详细日志口径）。
 *
 * 业务闸门：先读 /act-jbzx/song-task/v2.0 的 aiBeanNum，够 5 豆再读
 * /act-xyhlhythree-public/prize-and-status 看 newGift，最后才打 member/redeem。
 *  Manual（面板「立即兑换一次」）绕过总开关与最小间隔，但仍走余额闸门，
 *  避免没豆时白扣/报错。
 */
import fs from 'node:fs'
import path from 'node:path'
import * as store from './store'
import { getMusicAccountDataDir } from './store'
import { request, withTimeout } from './http'
import { fetchMiguAiBeanTasks, redeemMiguAiBean, type MiguAiBeanRedeemResult, type MiguAiBeanState as MiguTaskState } from './miguAiBean'
import { mergePacmToken } from './resolvers/migu'
import { pickPacmTokenFromHeaders } from './resolvers/migu'
import { phoneFromLabel } from './miguAiBean'

export interface MiguAiBeanConfig {
  enabled: boolean
  /** 攒够几颗 AI豆才自动兑换（真机兑 1 天天籁体验会员对应 5 豆） */
  minBeans: number
  /** 会员剩余时长小于等于这个小时数才兑换（0 = 不限制；类似概念版 minRemainHours） */
  aheadHours: number
  /** 自动路径两次兑换之间的最短间隔（秒），只防循环打接口 */
  minGapSeconds: number
  /** 自动任务每天几点起跑（0-23） */
  startHour: number
  /** 多账号之间的随机错峰区间（秒） */
  accountGapMinSeconds: number
  accountGapMaxSeconds: number
}

function config(): any { return (global as any).lx?.config || {} }
function num(key: string, def: number, min: number, max: number): number {
  const v = Number(config()[key])
  if (!Number.isFinite(v)) return def
  return Math.min(max, Math.max(min, Math.floor(v)))
}

export function getMiguAiBeanConfig(): MiguAiBeanConfig {
  return {
    enabled: config()['musicAccount.mg.aiBean.enabled'] === true,
    minBeans: num('musicAccount.mg.aiBean.minBeans', 5, 1, 100),
    aheadHours: num('musicAccount.mg.aiBean.aheadHours', 24, 0, 720),
    minGapSeconds: num('musicAccount.mg.aiBean.minGapSeconds', 300, 30, 3600),
    startHour: num('musicAccount.mg.aiBean.startHour', 8, 0, 23),
    accountGapMinSeconds: num('musicAccount.mg.aiBean.accountGapMinSeconds', 60, 5, 3600),
    accountGapMaxSeconds: num('musicAccount.mg.aiBean.accountGapMaxSeconds', 600, 5, 3600),
  }
}

const LEDGER_FILE = 'migu-ai-bean-ledger.json'
const KEEP_DAYS = 14
const TIMEOUT = 10000
const UA = 'Mozilla/5.0 (Linux; U; Android 9; zh-cn; sp1099x Build/PPR1.180610.011) AppleWebKit/533.1 (KHTML, like Gecko) Version/5.0 Mobile Safari/533.1'

export interface MiguAiBeanLedgerEntry {
  at: number
  source: 'manual' | 'schedule' | 'ondemand'
  ok: boolean
  /** 条目类型：缺省/undefined = 兑换；sign-* = 每日签到两件套（2026-12-30 起） */
  kind?: 'redeem' | 'sign-ninan' | 'sign-aibean'
  prizeName?: string
  aiBeanNum?: number
  uid?: string
  itemId?: string
  skipped?: string
  reason?: string
  /** 实际通道：V005 native 签名 / H5 pacmtoken 降级 */
  channel?: 'v005' | 'h5-pacmtoken'
}

interface DayBucket { date: string; entries: MiguAiBeanLedgerEntry[]; updatedAt: number }
interface LedgerFile { version: number; days: Record<string, DayBucket> }

function dayKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function ledgerPath(): string { return path.join(getMusicAccountDataDir(), LEDGER_FILE) }
function readLedger(): LedgerFile {
  const file = ledgerPath()
  if (!fs.existsSync(file)) return { version: 1, days: {} }
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf-8'))
    if (!p || typeof p !== 'object' || !p.days) return { version: 1, days: {} }
    return { version: 1, days: p.days }
  } catch { return { version: 1, days: {} } }
}
function writeLedger(data: LedgerFile): void {
  const file = ledgerPath()
  try {
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (e: any) {
    console.log(`[平台账号] 咪咕 AI豆账本写入失败（忽略）：${e?.message || e}`)
  }
}
function appendEntry(entry: MiguAiBeanLedgerEntry): void {
  const data = readLedger()
  const key = dayKey()
  const day = data.days[key] || { date: key, entries: [], updatedAt: 0 }
  day.entries = Array.isArray(day.entries) ? day.entries : []
  day.entries.push(entry)
  day.updatedAt = Date.now()
  data.days[key] = day
  const keys = Object.keys(data.days).sort()
  for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_DAYS))) delete data.days[k]
  writeLedger(data)
}
function todayEntries(): MiguAiBeanLedgerEntry[] { return readLedger().days[dayKey()]?.entries || [] }

export interface MiguAiBeanState {
  config: MiguAiBeanConfig
  task: MiguTaskState | null
  today: { count: number; okCount: number; entries: MiguAiBeanLedgerEntry[] }
  nextRunAt: number | null
}

let nextTimer: ReturnType<typeof setTimeout> | null = null

/** 读状态（GET 只读，不触发任何兑换请求）；itemId 指定账号（缺省主账号） */
export async function getMiguAiBeanState(itemId?: string): Promise<MiguAiBeanState> {
  const cfg = getMiguAiBeanConfig()
  let task: MiguTaskState | null = null
  console.log(`[平台账号][咪咕][AI豆] 读状态入口 enabled=${cfg.enabled} minBeans=${cfg.minBeans} hasAccount=${store.hasAccount('mg')} itemId=${itemId || '主账号'}`)
  if (store.hasAccount('mg')) {
    const items = store.getCookies('mg')
    const prim = itemId ? items.find(i => i.id === itemId) : (items.find(i => i.primary) || items[0])
    const primaryCookie = prim ? store.getCookieOf('mg', prim.id) : store.getCookie('mg')
    task = await fetchMiguAiBeanTasks(primaryCookie, undefined, phoneFromLabel(prim?.label))
    console.log(
      `[平台账号][咪咕][AI豆] 任务表 ok=${task.ok} aiBeanNum=${task.aiBeanNum} songTime=${task.songTime} `
      + `currentTaskId=${task.currentTaskId} allCompleted=${task.allCompleted} 已完成档位=${task.tasks.filter(t => t.status >= 1).map(t => t.id).join(',') || '无'} `
      + `uid=${task.uid} newPacmtoken=${task.newPacmtoken ? '已续票' : '无'} error=${task.error || '-'}`,
    )
    if (task.newPacmtoken) {
      try {
        const cur = primaryCookie || ''
        const next = mergePacmToken(cur, task.newPacmtoken)
        if (next !== cur && prim) store.refreshCookie('mg', next, prim.id)
      } catch { /* 续票写回失败不阻断读 */ }
    }
  }
  const entries = todayEntries()
  const okCount = entries.filter(e => e.ok).length
  console.log(`[平台账号][咪咕][AI豆] 今日账本 记录=${entries.length} 成功=${okCount} 下次排程=${nextTimer ? new Date((nextTimer as any)._miguAiBeanAt).toLocaleString('zh-CN', { hour12: false }) : '无'}`)
  return {
    config: cfg,
    task,
    today: { count: entries.length, okCount, entries: entries.slice(-20).reverse() },
    nextRunAt: nextTimer ? (nextTimer as any)._miguAiBeanAt || null : null,
  }
}

/** 兑换一次（三条路径的唯一入口：manual 面板 / schedule 定时轮 / ondemand 取链兜底） */
export async function claimMiguAiBean(opts: {
  source: 'manual' | 'schedule' | 'ondemand'
  itemId?: string
}): Promise<MiguAiBeanRedeemResult> {
  const cfg = getMiguAiBeanConfig()
  console.log(`[平台账号] 咪咕 AI豆｜入口 source=${opts.source} enabled=${cfg.enabled} minBeans=${cfg.minBeans} aheadHours=${cfg.aheadHours} minGap=${cfg.minGapSeconds}s`)
  // ondemand 与 manual 一样绕过总开关与最小间隔（闸门自证），schedule 仍受两者约束
  if (!cfg.enabled && opts.source === 'schedule') {
    console.log('[平台账号] 咪咕 AI豆｜跳过：总开关未开')
    return { ok: false, skipped: 'no_account', error: '总开关未开' }
  }
  if (!store.hasAccount('mg')) return { ok: false, skipped: 'no_account', error: '未配置咪咕账号' }
  const cookie = opts.itemId ? store.getCookieOf('mg', opts.itemId) : store.getCookie('mg')
  if (!cookie) return { ok: false, skipped: 'no_account', error: '未配置咪咕账号 Cookie' }
  // 多账号：ce 里的手机号必须用这个账号自己的（取不到就省略，按登录票据归属），
  // 不能用主号手机号兜底 —— 那样备号会被读成主号的数据。
  const items = store.getCookies('mg')
  const target = opts.itemId ? items.find(i => i.id === opts.itemId) : (items.find(i => i.primary) || items[0])
  const msisdnHint = phoneFromLabel(target?.label)
  if (opts.source === 'schedule') {
    const last = [...todayEntries()].reverse().find(e => e.source === 'schedule')
    if (last && Date.now() - last.at < cfg.minGapSeconds * 1000) {
      return { ok: false, skipped: 'busy', error: `距上次自动兑换不足 ${cfg.minGapSeconds} 秒` }
    }
  }
  // ondemand 加跨 source 节流：任一路径 5 分钟内动过就不重复打，防取链风暴叠请求
  if (opts.source === 'ondemand') {
    const last = [...todayEntries()].reverse().find(e => e.source === 'ondemand')
    if (last && Date.now() - last.at < cfg.minGapSeconds * 1000) {
      return { ok: false, skipped: 'busy', error: `距上次按需兑换不足 ${cfg.minGapSeconds} 秒` }
    }
  }
  try {
    console.log(`[平台账号][咪咕][AI豆] 发兑换请求前 source=${opts.source} minBeans=${cfg.minBeans} itemId=${opts.itemId || '主账号'} msisdn=${msisdnHint ? '已带' : '省略（按票据归属）'}`)
    const result = await redeemMiguAiBean({ cookie, msisdnHint, minBeans: cfg.minBeans, aheadHours: cfg.aheadHours })
    console.log(
      `[平台账号][咪咕][AI豆] 兑换结果 ok=${result.ok} prize=${result.prizeName || '-'} prizeId=${result.prizeId || '-'} `
      + `prizeLogId=${result.prizeLogId || '-'} aiBeanNum=${result.aiBeanNum ?? '-'} skipped=${result.skipped || '-'} uid=${result.uid || '-'} error=${result.error || '-'}`,
    )
    appendEntry({
      at: Date.now(), source: opts.source, ok: result.ok,
      prizeName: result.prizeName, aiBeanNum: result.aiBeanNum,
      uid: result.uid, itemId: opts.itemId,
      skipped: result.skipped, reason: result.error, channel: result.channel,
    })
    console.log(
      `[平台账号] 咪咕 AI豆｜${result.ok ? '兑换成功' : '未兑换'} `
      + `source=${opts.source} prize=${result.prizeName || '-'} beans=${result.aiBeanNum ?? '-'} `
      + `skipped=${result.skipped || '-'} reason=${result.error || '-'}`,
    )
    return result
  } catch (e: any) {
    const msg = e?.message || String(e)
    appendEntry({ at: Date.now(), source: opts.source, ok: false, reason: msg })
    console.log(`[平台账号] 咪咕 AI豆｜异常 source=${opts.source} error=${msg}`)
    return { ok: false, error: msg }
  }
}

/**
 * 定时轮：只兑当前主账号（2026-12-30 定案：主账号在线且会员仍有效时，冷备账号
 * 不拿豆兑换；冷备号只攒豆。切主账号的冷备号由定时轮自然接管）。
 */
export async function runMiguAiBeanRound(): Promise<{ accounts: Array<{ itemId: string; result: MiguAiBeanRedeemResult }> }> {
  const cfg = getMiguAiBeanConfig()
  const items = store.getCookies('mg')
  const primary = items.find(i => i.primary) || items[0]
  if (!primary) return { accounts: [] }
  console.log(`[平台账号][咪咕][AI豆] 定时轮 兑换候选=当前主账号 id=${primary.id} label=${primary.label}（共 ${items.length} 个账号，其余只攒豆不兑换）`)
  // 每日签到两件套（T2+T3）先跑：全部账号都做，当日成功即跳过；失败不影响兑换
  void runMiguDailySigns({ source: 'schedule' }).catch((e: any) => {
    console.log(`[平台账号] 咪咕每日签到轮出错（忽略）：${e?.message || e}`)
  })
  const result = await claimMiguAiBean({ source: 'schedule', itemId: primary.id })
  return { accounts: [{ itemId: primary.id, result }] }
}

/**
 * 按需兜底（取链失败且登录态正常、明确非会员时挂钩，对齐酷我 maybeClaimKuwoFreeModeOnDemand）：
 * 该账号无畅听权限且豆 ≥5 → 后台发兑换，不阻塞取链；失败下次取链自动重试。
 * 闸门自证：绕过总开关（与 manual 同权），保留豆数/会员窗口闸与 ondemand 节流。
 */
export function maybeRedeemMiguAiBeanOnDemand(itemId?: string): void {
  const cfg = getMiguAiBeanConfig()
  console.log(`[平台账号] 咪咕 AI豆｜按需兜底入口 itemId=${itemId || '主账号'} minBeans=${cfg.minBeans} aheadHours=${cfg.aheadHours}`)
  void claimMiguAiBean({ source: 'ondemand', itemId: itemId || undefined }).catch((e: any) => {
    console.log(`[平台账号] 咪咕 AI豆按需兑换出错（忽略）：${e?.message || e}`)
  })
}

// ─────────────────────────────────────────────────────────────────
// 每日签到两件套（2026-12-30 接入）：T2 呢喃日签 + T3 AI豆签到。
// 纯 pacmtoken Cookie 通道（无 V005），规则口径见 migu_daily_rules.md：
//   T2 GET  https://c.musicapp.migu.cn/MIGUM2.0/v2.0/user/sign-reward
//      「GET 查询即签到」（过零点实测 isSign 2→1 无 POST），头 location-data + channel。
//   T3 POST https://app.c.nf.migu.cn/act-jbzx/sign
//      头 activityId: MAC_KF_CBH_JBZX + channel: 0146921 + location-data
//      （Domdkw/miguMusic-api-enhanced src/modules/ai-bean.ts 2026-12-30 逐字核对）。
// 两者响应都可能在 Set-Cookie 下发新 pacmtoken，统一 pickPacmTokenFromHeaders
// + mergePacmToken + store.refreshCookie 续票写回。
// 刷豆是全部账号都做的事（2026-12-30 定案），不分主备；schedule 源当日成功即跳过。
// ─────────────────────────────────────────────────────────────────

const NINAN_SIGN_URL = 'https://c.musicapp.migu.cn/MIGUM2.0/v2.0/user/sign-reward'
const AIBEAN_SIGN_URL = 'https://app.c.nf.migu.cn/act-jbzx/sign'
const LOCATION_DATA = '30.6698676660,104.1229614820'

export interface MiguSignResult {
  ok: boolean
  kind: 'sign-ninan' | 'sign-aibean'
  uid?: string
  skipped?: 'no_account' | 'already_done' | 'busy'
  /** 平台侧的口径：already（今日已签）/ triggered（本次触发）/ other */
  status?: string
  detail?: string
  newPacmtoken?: string
}

function signHeaders(cookie: string): Record<string, string> {
  return {
    'User-Agent': UA,
    Cookie: cookie,
    'location-data': LOCATION_DATA,
    channel: '0146921',
    Referer: 'https://h5.nf.migu.cn',
  }
}

/** 呢喃日签：GET 查询即签到。isSign=1 已签（或本次查询触发成功），2=未签（查询本应触发） */
async function signNinan(cookie: string): Promise<MiguSignResult> {
  const res = await withTimeout(request(NINAN_SIGN_URL, {
    method: 'get',
    timeout: TIMEOUT,
    headers: signHeaders(cookie),
  }), TIMEOUT, '咪咕呢喃日签')
  const newToken = pickPacmTokenFromHeaders(res?.headers)
  const body = res?.body || {}
  const d = body.data || {}
  const isSign = Number(d.isSign ?? body.isSign ?? 0)
  const code = String(body.code ?? '')
  return {
    ok: res?.statusCode === 200 && (code === '000000' || isSign === 1),
    kind: 'sign-ninan',
    status: isSign === 1 ? 'already_or_triggered' : isSign === 2 ? 'pending' : 'other',
    detail: `status=${res?.statusCode} code=${code} isSign=${isSign} continuousDays=${d.continuousDays ?? '-'} lottery=${d.lottery ?? '-'}`,
    newPacmtoken: newToken || undefined,
  }
}

/** AI豆签到：POST act-jbzx/sign，空 body，活动头携带 */
async function signAiBean(cookie: string): Promise<MiguSignResult> {
  const res = await withTimeout(request(AIBEAN_SIGN_URL, {
    method: 'post',
    timeout: TIMEOUT,
    headers: {
      ...signHeaders(cookie),
      activityId: 'MAC_KF_CBH_JBZX',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
  }), TIMEOUT, '咪咕AI豆签到')
  const newToken = pickPacmTokenFromHeaders(res?.headers)
  const body = res?.body || {}
  const code = String(body.code ?? '')
  return {
    ok: res?.statusCode === 200 && code === '000000',
    kind: 'sign-aibean',
    status: code === '000000' ? 'triggered' : 'other',
    detail: `status=${res?.statusCode} code=${code} info=${body.info ?? '-'}`,
    newPacmtoken: newToken || undefined,
  }
}

function renewToken(itemId: string | undefined, cookie: string, result: MiguSignResult): void {
  if (!result.newPacmtoken) return
  try {
    const next = mergePacmToken(cookie, result.newPacmtoken)
    if (next !== cookie) store.refreshCookie('mg', next, itemId)
  } catch { /* 续票写回失败不阻断签到 */ }
}

/**
 * 每日签到一轮：全部咪咕账号各做 T2+T3（schedule 当日成功即跳过，manual 强制重跑）。
 * 单账号内先 T2 后 T3，互相独立、单项失败不影响另一项。
 */
export async function runMiguDailySigns(opts: {
  source: 'schedule' | 'manual'
  itemId?: string
} = { source: 'schedule' }): Promise<Array<{ itemId: string; results: MiguSignResult[] }>> {
  const cfg = getMiguAiBeanConfig()
  const items = store.getCookies('mg').filter(i => !opts.itemId || i.id === opts.itemId)
  if (!items.length) {
    console.log('[平台账号] 咪咕每日签到｜跳过：未配置咪咕账号')
    return []
  }
  const out: Array<{ itemId: string; results: MiguSignResult[] }> = []
  for (const item of items) {
    const results: MiguSignResult[] = []
    // schedule 源当日已成功过就不再打（幂等闸：平台重复签到也会被拒，白打）
    const doneKinds = new Set(
      todayEntries()
        .filter(e => e.itemId === item.id && e.ok && (e.kind === 'sign-ninan' || e.kind === 'sign-aibean'))
        .map(e => e.kind),
    )
    for (const kind of ['sign-ninan', 'sign-aibean'] as const) {
      if (opts.source === 'schedule' && doneKinds.has(kind)) {
        results.push({ ok: true, kind, skipped: 'already_done', status: 'already' })
        continue
      }
      const cookie = store.getCookieOf('mg', item.id)
      if (!cookie) {
        results.push({ ok: false, kind, skipped: 'no_account' })
        continue
      }
      try {
        const r = kind === 'sign-ninan' ? await signNinan(cookie) : await signAiBean(cookie)
        renewToken(item.id, cookie, r)
        console.log(`[平台账号] 咪咕每日签到｜${kind === 'sign-ninan' ? '呢喃日签' : 'AI豆签到'} `
          + `ok=${r.ok} itemId=${item.id} label=${item.label} status=${r.status || '-'} ${r.detail || ''}`)
        appendEntry({
          at: Date.now(), source: opts.source, ok: r.ok, kind: r.kind,
          itemId: item.id, skipped: r.skipped, reason: r.detail,
        })
        results.push(r)
      } catch (e: any) {
        const msg = e?.message || String(e)
        console.log(`[平台账号] 咪咕每日签到｜${kind === 'sign-ninan' ? '呢喃日签' : 'AI豆签到'} 异常 itemId=${item.id} error=${msg}`)
        appendEntry({ at: Date.now(), source: opts.source, ok: false, kind, itemId: item.id, reason: msg })
        results.push({ ok: false, kind, detail: msg })
      }
    }
    // 账号间随机错峰（沿用 accountGap 配置），同出口 IP 连坐风险对齐兑换轮口径
    if (item !== items[items.length - 1]) {
      await new Promise(r => setTimeout(r, (cfg.accountGapMinSeconds + Math.random() * Math.max(0, cfg.accountGapMaxSeconds - cfg.accountGapMinSeconds)) * 1000))
    }
    out.push({ itemId: item.id, results })
  }
  return out
}

function msUntilHour(startHour: number, now: Date = new Date()): number {
  const target = new Date(now)
  target.setHours(startHour, 0, 0, 0)
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1)
  return target.getTime() - now.getTime()
}

/** 排下一次自动任务（到点跑一轮，然后按 30 分钟复查，没豆就安静跳过） */
export function scheduleNextMiguAiBean(): void {
  if (nextTimer) { clearTimeout(nextTimer); nextTimer = null }
  const cfg = getMiguAiBeanConfig()
  if (!cfg.enabled) {
    console.log('[平台账号] 咪咕 AI豆自动兑换已关闭')
    return
  }
  const delay = msUntilHour(cfg.startHour)
  const timer = setTimeout(() => {
    nextTimer = null
    void runMiguAiBeanRound()
      .then(r => {
        const ok = r.accounts.filter(a => a.result.ok).length
        if (ok) console.log(`[平台账号] 咪咕 AI豆本轮兑换成功 ${ok}/${r.accounts.length} 个账号`)
      })
      .catch(e => console.log(`[平台账号] 咪咕 AI豆轮次出错（忽略）：${e?.message || e}`))
      .finally(() => {
        // 短复查：攒够豆 / 新一天可兑时能及时接住，不会真等 24 小时
        nextTimer = setTimeout(() => scheduleNextMiguAiBean(), 30 * 60_000)
        if (nextTimer && typeof nextTimer.unref === 'function') nextTimer.unref()
      })
  }, delay)
  ;(timer as any)._miguAiBeanAt = Date.now() + delay
  nextTimer = timer
  if (typeof timer.unref === 'function') timer.unref()
  console.log(`[平台账号] 咪咕 AI豆自动兑换已排程：每天 ${String(cfg.startHour).padStart(2, '0')}:00 起，阈值 ${cfg.minBeans} 豆`)
}

export function rescheduleMiguAiBean(): void { scheduleNextMiguAiBean() }
