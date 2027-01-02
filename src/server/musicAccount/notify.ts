/**
 * 统一告警推送（pushplus）—— 2027-01-01 接入。
 *
 * 用户定案（2027-01-01）：
 *   - 渠道 pushplus（http 协议），token 存 lxserver 配置 `notify.pushplus.token`；
 *   - 事件类目面板可勾选，默认开四类：risk（风控/熔断）、dailyFail（每日轮失败）、
 *     device（设备侧异常）、ticket（账号票据过期）；
 *   - 酷狗激活失败（kgActivate）、每日完成播报（dailyReport）类目预留、默认关；
 *   - 同类事件 30 分钟冷却（key=类目+标题，首个立即发，冷却期内只计数，
 *     冷却结束补一条「另有 N 条」），避免风控连击刷屏；
 *   - AI 检测机制作为二期挂事件流，本期不做（用户定案）。
 *
 * 设计：
 *   - notifyEnabled(category)：查配置开关；
 *   - notify(category, title, body)：开关关闭直接跳过；失败只记日志不影响业务；
 *   - pushplus 接口：POST http://www.pushplus.plus/send {token,title,content,template}。
 */
import * as path from 'node:path'
import * as fs from 'node:fs'
import crypto from 'node:crypto'
import http from 'node:http'
import { getMusicAccountDataDir } from './store'

const AGG_FILE = 'notify-agg.json'
/** 同类告警冷却期：窗口内只计数不推送，结束后由 flushAgg 补一条汇总（2027-01-02 由 10min 窗口改为 30min 冷却） */
const AGG_COOLDOWN_MS = 30 * 60_000

function config(): any { return (global as any).lx?.config || {} }

export const NOTIFY_CATEGORIES = ['risk', 'dailyFail', 'device', 'ticket', 'kgActivate', 'dailyReport'] as const
export type NotifyCategory = typeof NOTIFY_CATEGORIES[number]

/** 面板未配置时的默认开启类目 */
export const NOTIFY_DEFAULT_ON: NotifyCategory[] = ['risk', 'dailyFail', 'device', 'ticket']

/** 类目中文标签（面板展示用） */
export const NOTIFY_CATEGORY_LABELS: Record<NotifyCategory, string> = {
  risk: '风控/熔断事件',
  dailyFail: '每日轮失败',
  device: '设备侧异常',
  ticket: '账号票据过期',
  kgActivate: '酷狗激活失败',
  dailyReport: '每日完成播报',
}

export interface NotifyConfig {
  enabled: boolean
  token: string
  categories: NotifyCategory[]
}

export function getNotifyConfig(): NotifyConfig {
  const cats = config()['notify.categories']
  return {
    enabled: config()['notify.enabled'] !== false,
    token: String(config()['notify.pushplus.token'] || ''),
    categories: Array.isArray(cats) && cats.length
      ? cats.filter((c: string) => (NOTIFY_CATEGORIES as readonly string[]).includes(c)) as NotifyCategory[]
      : [...NOTIFY_DEFAULT_ON],
  }
}

export function notifyEnabled(category: NotifyCategory): boolean {
  const cfg = getNotifyConfig()
  if (!cfg.enabled || !cfg.token) return false
  return cfg.categories.includes(category)
}

/** 冷却窗口状态（内存即可：重启丢一条聚合尾巴，无伤大雅） */
const agg = new Map<string, { until: number; count: number; title: string; category?: string; pushed?: number; muted?: boolean; firstAt?: number }>()

/** 静默表（落 /server/data/notify-mute.json，bind mount，不碰 config.js；内存兜底） */
const MUTE_FILE = '/server/data/notify-mute.json'
const muteCache: Record<string, { until: number; title: string; category?: string; reason?: string; at?: number }> = {}
function mutes(): Record<string, { until: number; title: string; category?: string; reason?: string; at?: number }> { return muteCache }
function loadMutes(): typeof muteCache {
  try {
    const d = JSON.parse(fs.readFileSync(MUTE_FILE, 'utf8'))
    if (d && typeof d === 'object' && !Array.isArray(d)) {
      for (const k of Object.keys(muteCache)) delete muteCache[k]
      Object.assign(muteCache, d)
    }
  } catch { /* 首次运行无文件，沿用内存 */ }
  return muteCache
}
function saveMutes(m: Record<string, any>): void {
  const snapshot: Record<string, any> = { ...m }
  try {
    const tmp = MUTE_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, MUTE_FILE)
  } catch (e: any) {
    console.warn(`[告警] 静默表落盘失败（仅内存生效）：${e?.message || e}`)
  }
  for (const k of Object.keys(muteCache)) delete muteCache[k]
  Object.assign(muteCache, snapshot)
}
loadMutes()
function muteKey(category: string, title: string): string {
  return crypto.createHash('md5').update(`${category}|${title}`, 'utf8').digest('hex').slice(0, 16)
}
function isMuted(key: string, now = Date.now()): boolean {
  const m = mutes()
  return !!(m[key] && Number(m[key].until || 0) > now)
}
/** 已阅静默：点「已阅，今日不再提醒」；默认静默至次日北京时间 08:00 */
export function muteAlreadyRead(category: string, title: string, hours = 0): { key: string; until: number } {
  const key = muteKey(category, title)
  const m = mutes()
  const until = hours > 0 ? Date.now() + hours * 3600_000 : nextBjMorning8()
  m[key] = { until, title: String(title).slice(0, 120), category, reason: 'alreadyRead', at: Date.now() }
  saveMutes({ ...m })
  return { key, until }
}
/** 修复静音：本轮热补丁部署时调用，避免正在修的故障刷屏；修复彻底后自然不再触发 */
export function notifyMuteUntil(category: string, titleMatch: string, hours = 24, reason = 'fixing'): { key: string; until: number } {
  const now = Date.now()
  const m = mutes()
  const key = `fix:${category}:${String(titleMatch).slice(0, 40)}`
  m[key] = { until: now + hours * 3600_000, title: String(titleMatch), category, reason, at: now }
  saveMutes(m)
  return { key, until: now + hours * 3600_000 }
}
function nextBjMorning8(): number {
  const bj = new Date(Date.now() + 8 * 3600_000)
  bj.setUTCHours(8, 0, 0, 0)
  let t = bj.getTime() - 8 * 3600_000
  if (t <= Date.now()) t += 86400_000
  return t
}
function fixMutes(now = Date.now()): [string, { until?: number; title?: string; category?: string }][] {
  return Object.entries(mutes()).filter(([k, v]) => k.startsWith('fix:') && Number(v.until || 0) > now)
}
/** 当日推送计数（内存，重启清零） */
let _dayPush = { day: '', count: 0 }
function dayPushCount(): { count: number; bump: () => void } {
  const d = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  if (_dayPush.day !== d) _dayPush = { day: d, count: 0 }
  return { get count() { return _dayPush.count }, bump() { _dayPush.count++ } }
}

/** 同冷却窗口同类事件：只计数不发；窗口结束由 flushAgg 补一条汇总；静默/日上限命中则只计数 */
export function notify(category: NotifyCategory, title: string, body: string): void {
  if (!notifyEnabled(category)) return
  const key = `${category}|${title}`
  const now = Date.now()
  const mKey = muteKey(category, title)
  const fixHit = fixMutes(now).some(([, v]) => v.category === category && title.includes(String(v.title || '')))
  const muted = isMuted(mKey, now) || fixHit
  const cur = agg.get(key)
  if (cur && now < cur.until) {
    cur.count++
    if (muted) console.log(`[告警] 已静默（${fixHit ? '修复中' : '已阅'}），仅计数：${title}`)
    return
  }
  const entry = { until: now + AGG_COOLDOWN_MS, count: 0, title, category: category as string, pushed: 0, muted, firstAt: now }
  agg.set(key, entry)
  if (muted) {
    console.log(`[告警] 已静默（${fixHit ? '修复中' : '已阅'}），不推送：${title}`)
    return
  }
  // 同类当日推送上限：首条 + 汇总算 2 条，达到 3 条后转入静默至次日 08:00
  const dayState = dayPushCount()
  if (dayState.count >= 3) {
    const m = { ...mutes(), [mKey]: { until: nextBjMorning8(), title: String(title).slice(0, 120), category, reason: 'dailyCap', at: now } }
    saveMutes(m)
    entry.muted = true
    console.log(`[告警] 当日推送已达上限（${dayState.count} 条），转入静默至次日 08:00：${title}`)
    return
  }
  dayState.bump()
  entry.pushed = 1
  void sendPushplus(title, body)
}

/** 面板「告警中心」：当前冷却/计数/静默条目 */
export function getNotifyAggState(): { items: any[]; dailyPushCount: number; cooldownMinutes: number } {
  const now = Date.now()
  const items: any[] = []
  for (const [key, v] of [...agg]) {
    if (now >= v.until) continue
    const mKey = muteKey(v.category || '', v.title)
    const muted = isMuted(mKey, now) || fixMutes(now).some(([, x]) => x.category === v.category && v.title.includes(String(x.title || '')))
    items.push({ key, category: v.category, title: v.title, count: v.count, muted, until: v.until })
  }
  for (const [k, v] of Object.entries(mutes())) {
    if (Number(v.until || 0) <= now) continue
    if (k.startsWith('fix:')) continue
    items.push({ key: k, category: v.category, title: v.title, muted: true, until: v.until, reason: v.reason })
  }
  return { items, dailyPushCount: dayPushCount().count, cooldownMinutes: AGG_COOLDOWN_MS / 60000 }
}

function flushAgg(): void {
  const now = Date.now()
  for (const [key, v] of [...agg]) {
    if (now < v.until) continue
    if (v.count > 0 && !v.muted) {
      void sendPushplus(`[汇总] ${v.title}（+${v.count} 条同类）`, `${AGG_COOLDOWN_MS / 60000} 分钟冷却窗口内另有 ${v.count} 条同类告警，未逐条推送。`)
    } else if (v.count > 0 && v.muted) {
      console.log(`[告警] 冷却窗口内静默 ${v.count} 条同类，不发汇总：${v.title}`)
    }
    agg.delete(key)
  }
  // 清理过期静默项，避免配置无限膨胀
  const m = mutes()
  let dirty = false
  for (const [k, v] of Object.entries(m)) {
    if (Number(v.until || 0) <= now) {
      delete m[k]
      dirty = true
    }
  }
  if (dirty) saveMutes(m)
}

/** 周期 flush（server.ts 启动块调一次，内部自持 interval） */
export function startNotifyFlush(): void {
  setInterval(flushAgg, 60_000)
}

/** pushplus 发送：仅日志失败，绝不抛出影响业务 */
async function sendPushplus(title: string, body: string): Promise<void> {
  const token = getNotifyConfig().token
  if (!token) return
  const data = JSON.stringify({ token, title: `[lxserver] ${title}`, content: body, template: 'html' })
  await new Promise<void>(resolve => {
    const req = http.request({
      host: 'www.pushplus.plus', port: 80, path: '/send', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: 15000,
    }, res => {
      let buf = ''
      res.on('data', (c: Buffer) => { buf += c.toString() })
      res.on('end', () => {
        console.log(`[告警] pushplus 已发送 title=${title} status=${res.statusCode} resp=${buf.slice(0, 120)}`)
        resolve()
      })
    })
    req.on('timeout', () => { req.destroy(); resolve() })
    req.on('error', (e: any) => {
      console.log(`[告警] pushplus 发送失败（不影响业务）：${e?.message || e}`)
      resolve()
    })
    req.end(data)
  })
}

/** 面板测试按钮：不走开关与聚合，直接发一条 */
export async function sendTestNotify(): Promise<{ ok: boolean; message: string }> {
  const cfg = getNotifyConfig()
  if (!cfg.token) return { ok: false, message: '未配置 pushplus token' }
  await sendPushplus('lxserver 告警测试', '收到此条说明 pushplus 通道配置成功。')
  return { ok: true, message: '已发送，请查收微信' }
}

/** 配置回显（面板 GET）：token 不回传明文，只回是否已设置 */
export function getNotifyConfigPublic(): any {
  const cfg = getNotifyConfig()
  return {
    enabled: cfg.enabled,
    tokenSet: !!cfg.token,
    categories: cfg.categories,
    categoryLabels: NOTIFY_CATEGORY_LABELS,
    allCategories: NOTIFY_CATEGORIES,
    defaultOn: NOTIFY_DEFAULT_ON,
  }
}

/**
 * 青龙脚本事件上报（POST /notify/report）：映射到对应类目推送。
 * body: { kind: 'device'|'dailyFail'|'ticket'|'kgActivate'|'risk'|'custom',
 *         title, detail?, platform?, itemId? }
 * 未配置 token / 类目开关关闭时静默跳过（返回 true，脚本侧不重试）。
 */
export function reportScriptEvent(body: any): boolean {
  const kind = String(body?.kind || 'custom')
  const allowed = (NOTIFY_CATEGORIES as readonly string[]).includes(kind) ? kind as NotifyCategory : 'device'
  const title = String(body?.title || '脚本上报事件').slice(0, 80)
  const detail = String(body?.detail || '').slice(0, 800)
  const platform = body?.platform ? String(body.platform) : ''
  const itemId = body?.itemId ? String(body.itemId) : ''
  const head = [platform, itemId].filter(Boolean).join(' / ')
  notify(allowed, head ? `${title}（${head}）` : title,
    head ? `<b>${head}</b><br>${detail}` : detail)
  return true
}
