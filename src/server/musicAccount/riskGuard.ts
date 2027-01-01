/**
 * 刷任务风控自护（2026-01-02 接入，首发咪咕）。
 *
 * 背景：保护机制框架保留（平台级熔断/线级闸/探测），但 mg 当前无登记实锤风控码——
 * 2027-01-01 实测确认国风 inner-task-report 返回 200011 属单次领奖接口拒绝而非封号，已从 hard 移除。
 * 此前只有 gfClaim 里一处 gfBannedSince 内存硬编码；本模块把它推广成统一机制：
 *
 *   1. 信号登记表 RISK_CODES：按平台登记 hard（实锤风控码，收到即封线）/ suspect
 *      （疑似码，当日同线累计 N 次升级为 hard）。新平台实测出风控码后一行注册即接入。
 *   2. 三层闸门：
 *      - 线级当日跳过：某账号某任务线收到风控码 → 当日不再打该线（riskLineGate）。
 *      - 账号级熔断：同账号当日 ≥2 条不同任务线出风控 → 整账号暂停所有写操作，
 *        次日北京时间 00:00 + 随机 0~2h 自动恢复（错峰）；恢复后 24h 内再犯 →
 *        冷却升到 level*24h（上限 5 级），并写显式日志。
 *      - 恢复探测：熔断到期后首轮先跑只读探测（riskRunProbe，由调用方提供只读请求），
 *        探测通过才恢复写；探测再出风控码则按 level+1 续封。绝不自动重试绕过。
 *   3. 事件账本 migu-risk-events.json（14 天滚动，按北京日分桶）：结构化落账，
 *      给后期 AI 归因检测预留数据接口。
 *
 * 闸门状态持久化在 migu-risk-guard.json（重启不丢当日封禁）；疑似码计数在内存。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { getMusicAccountDataDir } from './store'
import { notify } from './notify'

const GUARD_FILE = 'migu-risk-guard.json'
const EVENTS_FILE = 'migu-risk-events.json'
const KEEP_DAYS = 14

/** 风控信号登记表：hard=实锤风控码；suspect=疑似码（当日同线累计达阈值升级为 hard） */
const RISK_CODES: Record<string, { hard: string[]; suspect: string[]; suspectThreshold: number }> = {
  // 2027-01-01 晚纠偏：200011 降级为「单次领奖接口拒绝码」，不再作为封号实锤码。
  // 依据：当日 21:25/21:33 两个号 inner-task-report 国风领奖回 200011，但同一 Cookie 的
  // qsq 浏览、评论上报均 000000 成功，用户手机 App 手动领豆也正常——账号并未被平台风控封禁。
  // 此前把 200011 计入 hard 导致 2 号连坐触发平台级熔断，误停了晚安打卡等全部协议写操作。
  // 200011 现在只走通用失败分支（单次未领到、detail 记平台原始 info），不封线、不熔断、不连坐。
  // 299999 同理不登记：在 gfClaim 语境它是「任务已下架」信号。
  mg: { hard: [], suspect: [], suspectThreshold: 3 },
}

/** 平台级熔断：当日该平台 ≥N 个不同账号出实锤风控码 → 整平台写操作暂停到次日
 *  （同出口 IP 多号连坐特征，m_9e103411：继续跑只会把其余账号也带进风控）。 */
const PLATFORM_BREAKER_THRESHOLD = 2

export interface RiskGateResult { blocked: boolean; reason?: string; until?: number; probePending?: boolean }

interface LineBan { day: string; code: string; endpoint: string; itemId?: string; at: number }
interface Breaker { from: number; until: number; level: number; code: string; clearedAt?: number }
interface PlatformBreaker { platform: string; day: string; until: number; accounts: string[] }
interface GuardFile { version: number; lines: Record<string, LineBan>; breakers: Record<string, Breaker>; platformBreaker?: PlatformBreaker; updatedAt: number }
interface RiskEvent { at: number; platform: string; itemId: string; kind: string; endpoint: string; code: string; info?: string }
interface EventsFile { version: number; days: Record<string, RiskEvent[]> }

const guardPath = (): string => path.join(getMusicAccountDataDir(), GUARD_FILE)
const eventsPath = (): string => path.join(getMusicAccountDataDir(), EVENTS_FILE)

function bjDayKey(now: number = Date.now()): string {
  const d = new Date(now + 8 * 3600_000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/** 北京时间次日 00:00 的绝对毫秒 */
function nextBjDayStart(now: number = Date.now()): number {
  const d = new Date(now + 8 * 3600_000)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0) - 8 * 3600_000
}

function loadGuard(): GuardFile {
  try {
    const raw = JSON.parse(fs.readFileSync(guardPath(), 'utf8'))
    if (raw && raw.lines && raw.breakers) return raw
  } catch { /* 首次无文件 */ }
  return { version: 1, lines: {}, breakers: {}, updatedAt: 0 }
}

function saveGuard(g: GuardFile): void {
  try {
    g.updatedAt = Date.now()
    fs.writeFileSync(guardPath(), JSON.stringify(g, null, 2))
  } catch (e: any) {
    console.log(`[平台账号][风控] 闸门状态写入失败（不影响任务）：${e?.message || e}`)
  }
}

function appendEvent(ev: RiskEvent): void {
  try {
    let f: EventsFile
    try {
      const raw = JSON.parse(fs.readFileSync(eventsPath(), 'utf8'))
      if (raw && raw.days) f = raw
      else throw new Error('bad')
    } catch { f = { version: 1, days: {} } }
    const day = bjDayKey(ev.at)
    f.days[day] = f.days[day] || []
    f.days[day].push(ev)
    const cutoff = bjDayKey(Date.now() - KEEP_DAYS * 86400_000)
    for (const k of Object.keys(f.days)) { if (k < cutoff) delete f.days[k] }
    fs.writeFileSync(eventsPath(), JSON.stringify(f, null, 2))
  } catch (e: any) {
    console.log(`[平台账号][风控] 事件账本写入失败（不影响任务）：${e?.message || e}`)
  }
}

/** 从错误文案里抠风控码（账本 reason 形如 "status=200 code=200001 info=…"） */
export function extractRiskCode(text?: string | null): string | undefined {
  if (!text) return undefined
  const m = String(text).match(/code[=:]\s*['"]?(\d{4,6})/)
  return m ? m[1] : undefined
}

/**
 * 上报一次任务结果的风控观察。code 为实锤/疑似风控码时：封该任务线（当日）、
 * 记事件账本；同账号当日 ≥2 条不同任务线出风控 → 账号熔断。
 * endpoint 缺省用 kind；gfdd-song/video 这类同端点任务应传共享 endpoint。
 */
export function riskObserve(
  platform: string,
  itemId: string,
  kind: string,
  code: string | undefined | null,
  info?: string,
  endpoint?: string,
): void {
  const reg = RISK_CODES[platform]
  const ep = endpoint || kind
  if (!reg || !code) return
  const isHard = reg.hard.includes(code)
  if (!isHard && reg.suspect.includes(code)) {
    const key = `${bjDayKey()}|${itemId}|${ep}`
    const n = (suspectCounts.get(key) || 0) + 1
    suspectCounts.set(key, n)
    if (n < reg.suspectThreshold) return
    console.log(`[平台账号][风控] 疑似码 ${code} 当日累计 ${n} 次，升级为风控处理 platform=${platform} itemId=${itemId} endpoint=${ep}`)
  } else if (!isHard) {
    return
  }
  const g = loadGuard()
  // 线级封禁：当日生效（跨日自然失效）；itemId 留存供平台级熔断统计连坐账号
  g.lines[`${itemId}|${ep}`] = { day: bjDayKey(), code, endpoint: ep, itemId, at: Date.now() }
  // 账号级熔断：当日 distinct endpoint 数 ≥2 且当前没有生效中的熔断
  const todayEps = new Set(Object.values(g.lines).filter(l => l.day === bjDayKey()).map(l => l.endpoint))
  const cur = g.breakers[itemId]
  if (!cur || Date.now() >= cur.until) {
    const recent = cur && Date.now() - cur.until < 24 * 3600_000
    const level = recent ? Math.min((cur?.level || 1) + 1, 5) : 1
    const until = level === 1
      ? nextBjDayStart() + Math.floor(Math.random() * 2 * 3600_000)
      : Date.now() + level * 24 * 3600_000
    g.breakers[itemId] = { from: Date.now(), until, level, code }
    console.log(`[平台账号][风控] 账号熔断 platform=${platform} itemId=${itemId} level=${level} ` +
      `至=${new Date(until).toLocaleString('zh-CN', { hour12: false })} 触发线=${[...todayEps].join(',')} code=${code}`)
    notify('risk', `账号熔断 ${platform}/${itemId}`,
      `账号 ${itemId} 触发账号级熔断（level=${level}，code=${code}），<br>触发线：${[...todayEps].join('、')}<br>写操作暂停至 ${new Date(until).toLocaleString('zh-CN', { hour12: false })}`)
  }
  // 先做平台级熔断判定（可能再改 g），再统一落盘
  maybePlatformBreaker(platform, g)
  saveGuard(g)
  appendEvent({ at: Date.now(), platform, itemId, kind, endpoint: ep, code, info: info?.slice(0, 300) })
  console.log(`[平台账号][风控] 线级封禁（当日）platform=${platform} itemId=${itemId} endpoint=${ep} code=${code} info=${info?.slice(0, 120) || '-'}`)
  notify('risk', `风控封线 ${platform}/${ep}`,
    `账号 ${itemId} 任务线 ${ep} 收到风控码 ${code}，当日该线已跳过。<br>info: ${info?.slice(0, 200) || '-'}`)
}

const suspectCounts = new Map<string, number>()

/** 平台级熔断：当日出实锤风控码的不同账号数 ≥2 → 全平台写操作暂停到次日 00:00+随机 0~2h。
 *  依据：同出口 IP 多号连坐特征（单账号被封后继续跑会连累其余账号）。 */
function maybePlatformBreaker(platform: string, g: GuardFile): void {
  const today = bjDayKey()
  const hitAccounts = new Set(Object.values(g.lines)
    .filter(l => l.day === today && l.itemId).map(l => l.itemId as string))
  if (hitAccounts.size < PLATFORM_BREAKER_THRESHOLD) return
  if (g.platformBreaker?.platform === platform && g.platformBreaker.day === today) return
  const until = nextBjDayStart() + Math.floor(Math.random() * 2 * 3600_000)
  g.platformBreaker = { platform, day: today, until, accounts: [...hitAccounts] }
  console.warn(`[平台账号][风控] 平台级熔断 platform=${platform} 当日风控账号数=${hitAccounts.size}（${hitAccounts.size >= PLATFORM_BREAKER_THRESHOLD ? [...hitAccounts].join(',') : ''}），` +
    `全平台写操作暂停至 ${new Date(until).toLocaleString('zh-CN', { hour12: false })}（次日 00:00 + 随机 0~2h 错峰恢复）`)
  appendEvent({ at: Date.now(), platform, itemId: '*', kind: 'platform_breaker', endpoint: '*', code: 'platform_breaker' })
  notify('risk', `平台级熔断 ${platform}`,
    `${platform} 当日 ${hitAccounts.size} 个账号连坐出风控码（${[...hitAccounts].join('、')}），<br>全平台写操作暂停至 ${new Date(until).toLocaleString('zh-CN', { hour12: false })}`)
}

/** 账号级闸门：熔断生效中 → 全部写操作跳过；刚到期未探测 → probePending=true。
 *  平台级熔断（多账号连坐）优先于账号级：触发时对全平台所有账号返回 blocked。 */
export function riskAccountGate(platform: string, itemId: string): RiskGateResult {
  const reg = RISK_CODES[platform]
  if (!reg) return { blocked: false }
  const g = loadGuard()
  // 平台级熔断：当日多账号群发风控码 → 全平台写停（跨日自然失效）
  const pb = g.platformBreaker
  if (pb && pb.platform === platform && pb.day === bjDayKey()) {
    if (Date.now() < pb.until) {
      return {
        blocked: true,
        until: pb.until,
        reason: `平台级熔断（${pb.accounts.join(',')} 连坐），全平台写操作暂停至 ${new Date(pb.until).toLocaleString('zh-CN', { hour12: false })}`,
      }
    }
  }
  const b = g.breakers[itemId]
  if (!b) return { blocked: false }
  if (Date.now() < b.until) {
    return {
      blocked: true,
      until: b.until,
      reason: `账号熔断 level=${b.level} 至 ${new Date(b.until).toLocaleString('zh-CN', { hour12: false })}（${b.code}），写操作全部暂停`,
    }
  }
  if (!b.clearedAt) return { blocked: false, probePending: true, reason: `熔断已到期（${b.code}），恢复写前先只读探测` }
  return { blocked: false }
}

/** 线级闸门：该账号该任务线当日是否已被风控标记 */
export function riskLineGate(platform: string, itemId: string, endpoint: string): RiskGateResult {
  const reg = RISK_CODES[platform]
  if (!reg) return { blocked: false }
  const ban = loadGuard().lines[`${itemId}|${endpoint}`]
  if (ban && ban.day === bjDayKey()) {
    return { blocked: true, reason: `任务线 ${endpoint} 当日已被 ${ban.code} 风控标记，跳过` }
  }
  return { blocked: false }
}

/**
 * 恢复探测：熔断到期后由调用方提供一条只读请求跑一次。通过 → 标记恢复；
 * 探测响应里带实锤风控码 → 按 level+1 续封。返回探测是否通过。
 */
export async function riskRunProbe(
  platform: string,
  itemId: string,
  probe: () => Promise<{ ok: boolean; code?: string }>,
): Promise<boolean> {
  let r: { ok: boolean; code?: string }
  try {
    r = await probe()
  } catch (e: any) {
    console.log(`[平台账号][风控] 恢复探测异常（按未通过处理）platform=${platform} itemId=${itemId} error=${e?.message || e}`)
    return false
  }
  const g = loadGuard()
  const b = g.breakers[itemId]
  if (r.ok && !r.code) {
    if (b) { b.clearedAt = Date.now(); saveGuard(g) }
    console.log(`[平台账号][风控] 恢复探测通过，恢复写操作 platform=${platform} itemId=${itemId}`)
    appendEvent({ at: Date.now(), platform, itemId, kind: 'probe', endpoint: 'probe', code: 'probe_ok' })
    return true
  }
  const reg = RISK_CODES[platform]
  const stillRisk = r.code && reg && reg.hard.includes(r.code)
  console.log(`[平台账号][风控] 恢复探测未通过 platform=${platform} itemId=${itemId} code=${r.code || '-'} ` +
    `${stillRisk ? '仍是风控码，续封' : '读态异常，本轮跳过（不续封，下轮再探）'}`)
  if (stillRisk && b) {
    b.level = Math.min(b.level + 1, 5)
    b.until = Date.now() + b.level * 24 * 3600_000
    b.code = r.code!
    b.clearedAt = undefined
    saveGuard(g)
    appendEvent({ at: Date.now(), platform, itemId, kind: 'probe', endpoint: 'probe', code: r.code! })
    notify('risk', `熔断续封 ${platform}/${itemId}`,
      `恢复探测仍是风控码（${r.code}），${platform} 账号 ${itemId} 续封 level=${b.level} 至 ${new Date(b.until).toLocaleString('zh-CN', { hour12: false })}`)
  }
  return false
}

/** 面板/端点读取：账号当前闸门状态 + 最近事件 */
export function getRiskState(platform: string, itemId?: string): any {
  const reg = RISK_CODES[platform]
  if (!reg) return { supported: false }
  const g = loadGuard()
  const lineList = Object.entries(g.lines)
    .filter(([k]) => !itemId || k.startsWith(`${itemId}|`))
    .map(([k, v]) => ({ key: k, itemId: k.split('|')[0], ...v, active: v.day === bjDayKey() }))
  const breakers = Object.entries(g.breakers)
    .filter(([k]) => !itemId || k === itemId)
    .map(([k, v]) => ({
      itemId: k, ...v,
      active: Date.now() < v.until,
      probePending: Date.now() >= v.until && !v.clearedAt,
      untilText: new Date(v.until).toLocaleString('zh-CN', { hour12: false }),
    }))
  // 平台级熔断暴露给面板：active 判断当日生效
  const pb = g.platformBreaker
  const platformBreaker = pb ? {
    ...pb,
    active: pb.platform === platform && pb.day === bjDayKey() && Date.now() < pb.until,
    untilText: new Date(pb.until).toLocaleString('zh-CN', { hour12: false }),
  } : undefined
  let events: RiskEvent[] = []
  try {
    const f = JSON.parse(fs.readFileSync(eventsPath(), 'utf8'))
    events = (Object.values(f.days || {}) as RiskEvent[][]).flat()
      .filter((e: RiskEvent) => !itemId || e.itemId === itemId)
      .sort((a: RiskEvent, b: RiskEvent) => b.at - a.at).slice(0, 20)
  } catch { /* 无账本 */ }
  return { supported: true, lines: lineList, breakers, platformBreaker, events }
}
