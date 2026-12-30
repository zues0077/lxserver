/**
 * 咪咕日常任务定时轮（2026-12-30 接入）：浏览社区(qsq 8豆) + 歌曲评论(5豆) + 饭点/晚安打卡。
 *
 * 协议口径（当日真机/探针逐项实测，详见 migu_daily_rules.md 与长期记忆 r_c5b7f585）：
 *   qsq        POST https://app.c.nf.migu.cn/act-task/task-report  body {"taskId":"qsq"}
 *              纯 H5 头（pacmtoken + activityId/channel），上报即自动入账，无独立领取。
 *   评论       POST https://app.u.nf.migu.cn/user/api/comment/add/v2.0
 *              V005 签名（signUrl+ce+timestamp+body），POST 必须 content-type: application/json; charset=utf-8
 *              （缺它报 199999「系统繁忙」）。fkToken 不校验真伪（假 token 实测 000000），
 *              用固定 draw 键即可，无需浏览器现取。评论内容走随机模板库，不重复连发。
 *   打卡       task-report body {"taskId":"noon-check"|"night-check"}，时段 12:00-13:00 / 22:00-23:00，
 *              时段外报 200013「不在任务时间范围内」（探针实测）→ 12:05/22:05 首发，200013 则 +35 分钟补一次。
 *
 * 调度：北京时间 12:05 / 22:05 各一轮（自算 UTC+8，不依赖容器 TZ —— 容器 date 显示 UTC）。
 *   noon 轮：qsq + 评论 + 饭点打卡；night 轮：晚安打卡 + 当日还没做成的 qsq/评论补跑。
 *   幂等：schedule 源当日已成功的 kind 直接跳过（账本 migu-dailytask-ledger.json）。
 *   默认开（对齐 startNeteaseBenefits 的「默认开、幂等」先例），账本可查。
 *
 * native 头：评论走 app.u 域要 token+ce 的 native 口径（抓包库存档，长期有效），
 *   按 itemId 存 /server/data/migu-dailytask-native.json；缺失时降级 pacmtoken 兜底（可能 870001，仅日志）。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as store from './store'
import { getMusicAccountDataDir } from './store'
import { request, withTimeout, parseCookie } from './http'
import { mgSignV005 } from './miguSignV005'
import { resolveMiguReportUid } from './miguListenFreelyReport'
import { buildMiguAiBeanCe } from './miguAiBean'
import { pickPacmTokenFromHeaders, mergePacmToken } from './resolvers/migu'

const TASK_REPORT_URL = 'https://app.c.nf.migu.cn/act-task/task-report'
const COMMENT_BASE = 'https://app.u.nf.migu.cn'
const COMMENT_PATH = '/user/api/comment/add/v2.0'
const COMMENT_RESOURCE_ID = '600931000000050316'
const COMMENT_FK_TOKEN = '880a9b6a18d3009f4c56596c5d8e5eb7'
const NATIVE_FILE = 'migu-dailytask-native.json'
const LEDGER_FILE = 'migu-dailytask-ledger.json'
const TIMEOUT = 10000
const UA_NATIVE = 'Mozilla/5.0 (Linux; U; Android 9; zh-cn; sp1099x Build/PPR1.180610.011) AppleWebKit/533.1 (KHTML, like Gecko) Version/5.0 Mobile Safari/533.1'
const UA_H5 = 'Mozilla/5.0 (Linux; U; Android 14; zh-cn) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Mobile Safari/537.36'
const LOCATION_DATA = '30.6698676660,104.1229614820'

export type DailyTaskKind = 'qsq' | 'comment' | 'noon-check' | 'night-check'

function config(): any { return (global as any).lx?.config || {} }

/** 默认开：纯收益任务、幂等闸在账本上，用户 2026-12-30 明确要求接入 */
export function getDailyTaskConfig(): { enabled: boolean } {
  const v = config()['musicAccount.mg.dailyTask.enabled']
  return { enabled: v === undefined ? true : v === true }
}

// ───────────────────────── 北京时间工具（容器 TZ 不可靠，自算 UTC+8） ─────────────────────────

/** 当前北京时间的 yyyy-MM-dd */
function bjDayKey(now: number = Date.now()): string {
  const d = new Date(now + 8 * 3600_000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/** 下一个「北京时间 h:m」的时刻（已过则排到明天），返回绝对毫秒 */
function nextBjOccur(h: number, m: number, now: number = Date.now()): number {
  const d = new Date(now + 8 * 3600_000)
  const target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m, 0) - 8 * 3600_000
  return target > now ? target : target + 86400_000
}

// ───────────────────────── 账本（幂等闸 + 排查） ─────────────────────────

export interface DailyTaskLedgerEntry {
  at: number
  source: 'schedule' | 'manual'
  ok: boolean
  kind: DailyTaskKind
  itemId: string
  code?: string
  reason?: string
  commentId?: string
}

interface LedgerFile { version: number; days: Record<string, DailyTaskLedgerEntry[]> }

function ledgerPath(): string { return path.join(getMusicAccountDataDir(), LEDGER_FILE) }

function loadLedger(): LedgerFile {
  try {
    const raw = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'))
    if (raw && raw.days) return raw
  } catch { /* 首次无文件 */ }
  return { version: 1, days: {} }
}

function appendEntry(entry: DailyTaskLedgerEntry): void {
  try {
    const f = loadLedger()
    const day = bjDayKey(entry.at)
    f.days[day] = (f.days[day] || []).filter(e => !(e.kind === entry.kind && e.itemId === entry.itemId && e.ok))
    f.days[day].push(entry)
    // 只留 14 天，与 AI豆账本同口径
    const cutoff = bjDayKey(Date.now() - 14 * 86400_000)
    for (const k of Object.keys(f.days)) {
      if (k < cutoff) delete f.days[k]
    }
    fs.writeFileSync(ledgerPath(), JSON.stringify(f, null, 2))
  } catch (e: any) {
    console.log(`[平台账号][咪咕][日常] 账本写入失败（不影响任务）：${e?.message || e}`)
  }
}

function doneKindsToday(itemId: string): Set<DailyTaskKind> {
  const f = loadLedger()
  const out = new Set<DailyTaskKind>()
  for (const e of f.days[bjDayKey()] || []) {
    if (e.ok && e.itemId === itemId) out.add(e.kind)
  }
  return out
}

// ───────────────────────── 请求头 ─────────────────────────

function h5Headers(cookie: string): Record<string, string> {
  return {
    'User-Agent': UA_H5,
    Cookie: cookie,
    activityId: 'MAC_KF_CBH_JBZX',
    channel: '0146921',
    'location-data': LOCATION_DATA,
    Referer: 'https://h5.nf.migu.cn/',
    'Content-Type': 'application/json',
  }
}

/** native 口径头（评论用）：抓包存档 token/ce + V005 签名族 */
function nativeHeaders(ce: string, timestamp: string, sign: string, token: string): Record<string, string> {
  return {
    'User-Agent': UA_NATIVE,
    'mgm-user-agent': 'sp1099x',
    channel: '0147151',
    language: 'Chinese',
    ua: 'Android_migu',
    mode: 'android',
    appId: 'music',
    brand: 'sp1099x',
    version: '8.11.2',
    pkgName: 'cmccwm.mobilemusic',
    verify: 'verify',
    logId: timestamp,
    os: 'Android',
    ce,
    signversion: 'V005',
    timestamp,
    sign,
    token,
    'Content-Type': 'application/json; charset=utf-8',
  }
}

interface NativeHead { token: string; ce: string }

function loadNativeHeads(): Record<string, NativeHead> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(getMusicAccountDataDir(), NATIVE_FILE), 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch { return {} }
}

// ───────────────────────── 随机评论模板库（用户 2026-12-30 要求：勿千篇一律） ─────────────────────────

const COMMENT_TEMPLATES: string[] = [
  '好听，循环一下午了', '这个旋律太抓人了', '副歌一进来就起鸡皮疙瘩', '单曲循环预定',
  '深夜听这个太对味了', '前奏一响就知道是宝藏', '编曲层次感真丰富', '歌声很有画面感',
  '通勤路上就靠这首歌续命', '副歌那段处理得真细腻', '这嗓音也太治愈了', '节奏感绝了，忍不住跟着晃',
  '歌词写到心坎里了', '采样和鼓点配得妙', '听完整张专，这首最戳我', '安静下来听很有味道',
  '旋律一直在脑子里转', '这段 bridge 转调太妙了', '耳机党狂喜，细节拉满', '越听越上头',
  '睡前循环曲目+1', '这个尾奏舍不得跳过', '人声和伴奏平衡得刚好', '氛围感直接拉满',
  '开口跪，第一句就抓住我', '鼓点干净利落，舒服', '旋律流畅一点不腻', '单曲收藏了，期待现场版',
  '这种曲风真的百听不厌', '和声部分太美了', '整首歌情绪递进很自然', '跑步就听这个，节奏刚好',
  '老歌新听，依然感动', '这版翻唱有自己的味道', '电吉他那段太炸了', '钢琴前奏一响就静下来了',
  '钢琴+弦乐的组合永远滴神', '这首歌适合下雨天听', '第一次听就被击中了', '强推给身边的朋友了',
]

/** 每账号最近用过的评论，避免短窗口内重复 */
const recentComments = new Map<string, string[]>()
const RECENT_KEEP = 10

function pickComment(itemId: string): string {
  const used = recentComments.get(itemId) || []
  const pool = COMMENT_TEMPLATES.filter(t => !used.includes(t))
  const list = pool.length ? pool : COMMENT_TEMPLATES
  const pick = list[Math.floor(Math.random() * list.length)]
  used.push(pick)
  while (used.length > RECENT_KEEP) used.shift()
  recentComments.set(itemId, used)
  return pick
}

// ───────────────────────── 单项任务 ─────────────────────────

interface TaskResult { ok: boolean; code?: string; detail?: string; commentId?: string; respHeaders?: Record<string, any> }

// task-report / comment 响应都可能 Set-Cookie 下发新 pacmtoken，统一在编排层续票
function renewCookie(itemId: string, cookie: string, headers: Record<string, any>): void {
  const newToken = pickPacmTokenFromHeaders(headers)
  if (!newToken) return
  try {
    const next = mergePacmToken(cookie, newToken)
    if (next !== cookie) store.refreshCookie('mg', next, itemId)
  } catch { /* 续票写回失败不阻断 */ }
}

/** qsq 浏览社区 / 打卡：task-report 上报即入账 */
async function reportTask(cookie: string, taskId: string): Promise<TaskResult> {
  const res = await withTimeout(request(TASK_REPORT_URL, {
    method: 'post',
    timeout: TIMEOUT,
    headers: h5Headers(cookie),
    body: JSON.stringify({ taskId }),
  }), TIMEOUT, `咪咕日常 ${taskId}`)
  const body: any = res?.body || {}
  const code = String(body.code ?? '')
  const drawNum = body?.data?.drawNum
  return {
    ok: res?.statusCode === 200 && code === '000000',
    code,
    respHeaders: (res as any)?.headers || {},
    detail: `status=${res?.statusCode} code=${code} info=${body.info ?? '-'} drawNum=${drawNum ?? '-'}`,
  }
}

/** 评论：V005 签名直发 comment/add/v2.0（native 头优先，缺档降级 pacmtoken 兜底） */
async function postComment(itemId: string, cookie: string, uid: string): Promise<TaskResult> {
  const native = loadNativeHeads()[itemId]
  const ce = native?.ce || buildMiguAiBeanCe(cookie, uid)
  const token = native?.token || parseCookie(cookie).pacmtoken || ''
  const ts = String(Date.now())
  const body = JSON.stringify({
    commentInfo: pickComment(itemId),
    fkToken: COMMENT_FK_TOKEN,
    resourceId: COMMENT_RESOURCE_ID,
    source: 'app',
    resourceType: '2',
  })
  const sign = mgSignV005(COMMENT_PATH, ce, ts, body)
  const res = await withTimeout(request(COMMENT_BASE + COMMENT_PATH, {
    method: 'post',
    timeout: TIMEOUT,
    headers: { ...nativeHeaders(ce, ts, sign, token), Cookie: cookie },
    body,
  }), TIMEOUT, '咪咕日常 评论')
  const rbody: any = res?.body || {}
  const code = String(rbody.code ?? '')
  const commentId = String(rbody?.data?.reportId || '')
  return {
    ok: res?.statusCode === 200 && code === '000000',
    code,
    commentId: commentId || undefined,
    respHeaders: (res as any)?.headers || {},
    detail: `status=${res?.statusCode} code=${code} info=${rbody.info ?? '-'} native=${!!native}`,
  }
}

// ───────────────────────── 一轮编排 ─────────────────────────

/** 某触发点该做哪些 kind：幂等闸过滤当日已成功的 */
function pendingKinds(trigger: 'noon' | 'night', itemId: string): DailyTaskKind[] {
  const done = doneKindsToday(itemId)
  if (trigger === 'noon') return (['qsq', 'comment', 'noon-check'] as DailyTaskKind[]).filter(k => !done.has(k))
  // night 轮：晚安打卡 + 白天没做成的 qsq/评论补跑
  return (['night-check', 'qsq', 'comment'] as DailyTaskKind[]).filter(k => !done.has(k))
}

export async function runDailyTaskRound(opts: {
  source: 'schedule' | 'manual'
  trigger: 'noon' | 'night'
  itemId?: string
}): Promise<Array<{ itemId: string; results: Array<{ kind: DailyTaskKind; ok: boolean; detail?: string; skipped?: string }> }>> {
  const items = store.getCookies('mg').filter(i => !opts.itemId || i.id === opts.itemId)
  if (!items.length) {
    console.log('[平台账号][咪咕][日常] 跳过：未配置咪咕账号')
    return []
  }
  const out: Array<{ itemId: string; results: Array<{ kind: DailyTaskKind; ok: boolean; detail?: string; skipped?: string }> }> = []
  for (const item of items) {
    const cookie = store.getCookieOf('mg', item.id)
    const results: Array<{ kind: DailyTaskKind; ok: boolean; detail?: string; skipped?: string }> = []
    const kinds = pendingKinds(opts.trigger, item.id)
    if (!kinds.length) {
      results.push({ kind: opts.trigger === 'noon' ? 'noon-check' : 'night-check', ok: true, skipped: 'already_done' })
      out.push({ itemId: item.id, results })
      continue
    }
    if (!cookie) {
      for (const k of kinds) results.push({ kind: k, ok: false, skipped: 'no_account' })
      out.push({ itemId: item.id, results })
      continue
    }
    const uid = await resolveMiguReportUid(cookie, String((item as any).uid || ''))
    for (const kind of kinds) {
      try {
        let r: TaskResult
        if (kind === 'comment') r = await postComment(item.id, cookie, uid)
        else r = await reportTask(cookie, kind)
        renewCookie(item.id, cookie, r.respHeaders || {})
        appendEntry({
          at: Date.now(), source: opts.source, ok: r.ok, kind,
          itemId: item.id, code: r.code, reason: r.detail, commentId: r.commentId,
        })
        console.log(`[平台账号][咪咕][日常] ${item.label || item.id} ${kind} ok=${r.ok} code=${r.code ?? '-'} ${r.detail || ''}`)
        results.push({ kind, ok: r.ok, detail: r.detail })
      } catch (e: any) {
        const msg = e?.message || String(e)
        appendEntry({ at: Date.now(), source: opts.source, ok: false, kind, itemId: item.id, reason: msg })
        console.log(`[平台账号][咪咕][日常] ${item.label || item.id} ${kind} 异常：${msg}`)
        results.push({ kind, ok: false, detail: msg })
      }
      // 账号间/任务间小错峰，降低同出口连坐风险
      await new Promise(rr => setTimeout(rr, 2000 + Math.floor(Math.random() * 5000)))
    }
    out.push({ itemId: item.id, results })
  }
  return out
}

// ───────────────────────── 调度（北京时间 12:05 / 22:05） ─────────────────────────

const NOON = { h: 12, m: 5 }
const NIGHT = { h: 22, m: 5 }
let noonTimer: ReturnType<typeof setTimeout> | null = null
let nightTimer: ReturnType<typeof setTimeout> | null = null

function fire(trigger: 'noon' | 'night'): void {
  void runDailyTaskRound({ source: 'schedule', trigger })
    .then(r => {
      const okCnt = r.flatMap(a => a.results).filter(x => x.ok && !x.skipped).length
      if (okCnt) console.log(`[平台账号][咪咕][日常] ${trigger} 轮完成 成功 ${okCnt} 项`)
      // 打卡报 200013（不在时间范围，理论不该发生但防时钟漂移）：+35 分钟仍在 1 小时窗口内补试
      const retry = r.filter(a => a.results.some(x => !x.ok && x.detail?.includes('200013')))
      for (const a of retry) scheduleCheckInRetry(trigger, a.itemId)
    })
    .catch(e => console.log(`[平台账号][咪咕][日常] ${trigger} 轮出错（忽略）：${e?.message || e}`))
    .finally(() => scheduleNextDailyTask())
}

/** 打卡时段外（200013）时 +35 分钟单补一次（仍在 1 小时窗口内） */
function scheduleCheckInRetry(trigger: 'noon' | 'night', itemId?: string): void {
  const t = setTimeout(() => {
    void runDailyTaskRound({ source: 'schedule', trigger, itemId })
      .catch(e => console.log(`[平台账号][咪咕][日常] 打卡补试出错（忽略）：${e?.message || e}`))
  }, 35 * 60_000)
  if (typeof t.unref === 'function') t.unref()
}

export function scheduleNextDailyTask(): void {
  if (!getDailyTaskConfig().enabled) {
    console.log('[平台账号][咪咕][日常] 自动任务已关闭')
    return
  }
  if (noonTimer) { clearTimeout(noonTimer); noonTimer = null }
  if (nightTimer) { clearTimeout(nightTimer); nightTimer = null }
  const now = Date.now()
  const noonAt = nextBjOccur(NOON.h, NOON.m, now)
  const nightAt = nextBjOccur(NIGHT.h, NIGHT.m, now)
  noonTimer = setTimeout(() => { noonTimer = null; fire('noon') }, noonAt - now)
  nightTimer = setTimeout(() => { nightTimer = null; fire('night') }, nightAt - now)
  if (typeof noonTimer.unref === 'function') noonTimer.unref()
  if (typeof nightTimer.unref === 'function') nightTimer.unref()
  const fmt = (t: number) => {
    const d = new Date(t + 8 * 3600_000)
    return `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
  }
  console.log(`[平台账号][咪咕][日常] 已排程：noon=${fmt(noonAt)} night=${fmt(nightAt)}（北京时间，账号 ${store.getCookies('mg').length} 个）`)
}

export function rescheduleDailyTask(): void { scheduleNextDailyTask() }
