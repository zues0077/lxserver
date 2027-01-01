/**
 * 统一告警推送（pushplus）—— 2027-01-01 接入。
 *
 * 用户定案（2027-01-01）：
 *   - 渠道 pushplus（http 协议），token 存 lxserver 配置 `notify.pushplus.token`；
 *   - 事件类目面板可勾选，默认开四类：risk（风控/熔断）、dailyFail（每日轮失败）、
 *     device（设备侧异常）、ticket（账号票据过期）；
 *   - 酷狗激活失败（kgActivate）、每日完成播报（dailyReport）类目预留、默认关；
 *   - 同类事件 10 分钟窗口聚合（key=类目+标题，首个立即发，窗口内只计数，
 *     窗口结束补一条「另有 N 条」），避免风控连击刷屏；
 *   - AI 检测机制作为二期挂事件流，本期不做（用户定案）。
 *
 * 设计：
 *   - notifyEnabled(category)：查配置开关；
 *   - notify(category, title, body)：开关关闭直接跳过；失败只记日志不影响业务；
 *   - pushplus 接口：POST http://www.pushplus.plus/send {token,title,content,template}。
 */
import * as path from 'node:path'
import * as fs from 'node:fs'
import http from 'node:http'
import { getMusicAccountDataDir } from './store'

const AGG_FILE = 'notify-agg.json'
const AGG_WINDOW_MS = 10 * 60_000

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

/** 窗口聚合状态（内存即可：重启丢一条聚合尾巴，无伤大雅） */
const agg = new Map<string, { until: number; count: number; title: string }>()

/** 同窗口同类事件：只计数不发；窗口结束由 flushAgg 补一条汇总 */
export function notify(category: NotifyCategory, title: string, body: string): void {
  if (!notifyEnabled(category)) return
  const key = `${category}|${title}`
  const cur = agg.get(key)
  if (cur && Date.now() < cur.until) {
    cur.count++
    return
  }
  agg.set(key, { until: Date.now() + AGG_WINDOW_MS, count: 0, title })
  void sendPushplus(title, body)
}

function flushAgg(): void {
  for (const [key, v] of [...agg]) {
    if (Date.now() < v.until) continue
    if (v.count > 0) {
      void sendPushplus(`[汇总] ${v.title}（+${v.count} 条同类）`, `10 分钟窗口内另有 ${v.count} 条同类告警，未逐条推送。`)
    }
    agg.delete(key)
  }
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
