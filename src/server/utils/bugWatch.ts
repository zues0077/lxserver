/**
 * 日志分类层 + 分级告警入口（消费端，不改采集层）。
 * 输入一行日志/一个事件，输出 BUG | NOISE | INFO；BUG 再分 P0/P1/P2。
 * 原则：只提示重要异常；业务噪声、普遍结论、一切正常只写日志。
 */
import { syncLog } from '@/utils/log4js'

export type BugCategory = 'BUG' | 'NOISE' | 'INFO'
export type BugLevel = 'P0' | 'P1' | 'P2'

export interface BugEvent {
  key: string; level: BugLevel; signal: string
  message: string; at: number; count: number
}

/* 业务噪声词表：命中即 NOISE（含 undefined 误判陷阱） */
const NOISE_RE = /无可用播放链接|响应为 HTML|content-type=text\/html|请求限流|限流|版权限制|无直链|无播放权限|socket hang up|NETWORK_ERROR|PATCH-A|静默期抑制|已关闭平台解析|已降权观察|疑似平台侧异常|已拦截内网请求|取链超时|429|403|404|code=undefined|undefined（副本|每日上限|试听片段|\[自定义源-/
/** 音源脚本自己的栈帧 → 归 NOISE，不算宿主真 bug */
const SCRIPT_FRAME_RE = /\/users\/source\/|vm\.js|vm:|\(vm\)/i
/** 真 bug 特征（且栈帧不指向音源脚本） */
const BUG_RE = /uncaughtException|未捕获的同步异常|主事件循环心跳超时|Worker 异常|TypeError:|ReferenceError:|Cannot read properties|is not a function|out of memory|内存泄漏|主线程卡顿/

const DEDUPE_MS = 10 * 60 * 1000          // 同 key 10min 内只记 1 次事件
const USER_NOTIFY_MS = 24 * 60 * 60 * 1000 // P1 提示 24h 内同 key 只弹 1 次
const WINDOW_MS = 60 * 60 * 1000           // /health 摘要取近 1h
const MAX_EVENTS = 100

const events = new Map<string, BugEvent>()
const lastNotify = new Map<string, number>()
let alerter: ((e: BugEvent) => void) | null = null
/** 由 server.ts 注入：把 P0/P1 广播到管理后台 SSE */
export const setBugAlerter = (fn: (e: BugEvent) => void): void => { alerter = fn }

/** 分类纯函数（可单测）。ctx.probeQuiet 为真时音源相关一律 NOISE。 */
export function classify(
  input: string | { message?: string; stack?: string },
  ctx?: { probeQuiet?: boolean },
): BugCategory {
  const text = typeof input === 'string'
    ? input
    : `${input?.message ?? ''}\n${input?.stack ?? ''}`
  if (ctx?.probeQuiet) return 'NOISE'
  const isBug = BUG_RE.test(text)
  const isScriptFrame = SCRIPT_FRAME_RE.test(text)
  if (isBug && isScriptFrame) return 'NOISE'   // 报错来自音源脚本自身，不算宿主 bug
  if (NOISE_RE.test(text) && !isBug) return 'NOISE'
  if (isBug) return 'BUG'
  return 'INFO'
}

const levelOf = (signal: string): BugLevel => {
  if (signal === 'S1' || signal === 'S4' || signal === 'PROBE_ARG_REJECTED') return 'P0'
  if (signal === 'S3' || signal === 'S5' || signal === 'S6' || signal === 'PROBE_DEGRADED') return 'P1'
  return 'P2'
}

/** 统一入口：分类 → 去重 → 落日志 → P0/P1 提示。返回 null 表示被归为 NOISE/INFO。 */
export function report(
  signal: string, message: string,
  opts?: { stack?: string; forceLevel?: BugLevel; probeQuiet?: boolean },
): BugEvent | null {
  // 传入 stack 让 classify 能识别音源脚本栈帧（归 NOISE 不误报）；
  // forceLevel 由调用方明确指定（如参数自检 P0），视为已确认的 BUG，跳过词表判定。
  const category = opts?.forceLevel
    ? 'BUG'
    : classify({ message, stack: opts?.stack }, { probeQuiet: opts?.probeQuiet })
  if (category !== 'BUG') {
    syncLog.info(`[bugWatch][${category}] ${message.slice(0, 200)}`)
    return null
  }
  const level = opts?.forceLevel || levelOf(signal)
  const frame = (opts?.stack || '').split('\n').slice(1).find(l => l.trim())?.trim().slice(0, 120) || ''
  const key = `${signal}|${frame}|${message.slice(0, 80)}`
  const now = Date.now()
  const exist = events.get(key)
  if (exist && now - exist.at < DEDUPE_MS) { exist.count++; exist.at = now; return exist }
  const evt: BugEvent = { key, level, signal, message: message.slice(0, 200), at: now, count: 1 }
  events.set(key, evt)
  if (events.size > MAX_EVENTS) events.delete(events.keys().next().value as string)
  const line = `[bugWatch][${level}][${signal}] ${evt.message}${frame ? ' @ ' + frame : ''}`
  if (level === 'P0') syncLog.error(line); else syncLog.warn(line)
  // 只提示 P0/P1；P2 与一切 NOISE/INFO 绝不弹
  if (level === 'P0' || level === 'P1') {
    const last = lastNotify.get(key) || 0
    if (!last || now - last >= USER_NOTIFY_MS) {
      lastNotify.set(key, now)
      try { alerter?.(evt) } catch { /* 提示失败不影响主流程 */ }
    }
  }
  return evt
}

/**
 * 【静默失效自检】关键 ffmpeg 参数断言：-sseof 必须为负数。
 * 参数写反时 ffmpeg 直接拒绝、抽检从未执行且日志无异常（本次 sseof bug 的根因）。
 */
export function assertProbeArg(name: string, args: string[]): boolean {
  const i = args.indexOf('-sseof')
  if (i >= 0) {
    const raw = args[i + 1]
    const v = Number(raw)
    if (!Number.isFinite(v) || v >= 0) {
      report('PROBE_ARG_REJECTED',
        `${name}: -sseof 值=${raw} 非法（必须为负数），尾部抽检从未执行`, { forceLevel: 'P0' })
      return false
    }
  }
  return true
}

/** 探针 degraded（无结论）累积上报：单次 P1，交去重节流。 */
export function noteProbeDegraded(name: string, reason: string): void {
  report('PROBE_DEGRADED', `${name}: 探针 degraded（${reason}）`)
}

/** 供 /health 暴露：近期 bug 数 + 最近 bug 摘要。 */
export function getBugWatchSummary() {
  const since = Date.now() - WINDOW_MS
  const recent = [...events.values()].filter(e => e.at >= since).sort((a, b) => b.at - a.at)
  const byLevel = { P0: 0, P1: 0, P2: 0 }
  for (const e of recent) byLevel[e.level]++
  return {
    recentBugCount: recent.length,
    byLevel,
    lastBugs: recent.slice(0, 5).map(e => ({
      level: e.level, signal: e.signal, message: e.message, count: e.count,
      at: new Date(e.at).toISOString(),
    })),
  }
}
