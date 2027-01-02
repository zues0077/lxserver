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
import { riskAccountGate, riskLineGate, riskObserve, riskRunProbe, extractRiskCode } from './riskGuard'

const TASK_REPORT_URL = 'https://app.c.nf.migu.cn/act-task/task-report'
const COMMENT_BASE = 'https://app.u.nf.migu.cn'
const COMMENT_PATH = '/user/api/comment/add/v2.0'
const COMMENT_RESOURCE_ID = '600931000000050316'
const COMMENT_FK_TOKEN = '880a9b6a18d3009f4c56596c5d8e5eb7'
const GF_QUERY_PATH = '/act-jbzx/query-tasks'
const GF_CLAIM_PATH = '/act-jbzx/inner-task-report'
// 国风 H5 SDK 的 taskId 数字档位（guofengTask 表，_gf_api_out.txt 存档）
const GF_TASK_NUM: Record<string, string> = { 'gfdd-song': '94298207', 'gfdd-video': '94297869' }
const NATIVE_FILE = 'migu-dailytask-native.json'
const LEDGER_FILE = 'migu-dailytask-ledger.json'
const TIMEOUT = 10000
const UA_NATIVE = 'Mozilla/5.0 (Linux; U; Android 9; zh-cn; sp1099x Build/PPR1.180610.011) AppleWebKit/533.1 (KHTML, like Gecko) Version/5.0 Mobile Safari/533.1'
const UA_H5 = 'Mozilla/5.0 (Linux; U; Android 14; zh-cn) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Mobile Safari/537.36'
const LOCATION_DATA = '30.6698676660,104.1229614820'

export type DailyTaskKind = 'qsq' | 'comment' | 'noon-check' | 'night-check' | 'gfdd-song' | 'gfdd-video'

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

interface TaskResult { ok: boolean; code?: string; detail?: string; commentId?: string; protocolRejected?: boolean; respHeaders?: Record<string, any> }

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

// ───────────────────────── 国风任务（gfdd-song/gfdd-video 领奖） ─────────────────────────

interface GfTaskState { time: number; completeTime: number; needTime: number; rceiveTime: number; claimId?: string }

/** 读国风两任务进度（query-tasks 返回 data 数组） */
async function gfQuery(cookie: string): Promise<Record<string, GfTaskState>> {
  const res = await withTimeout(request('https://app.c.nf.migu.cn' + GF_QUERY_PATH, {
    method: 'get',
    timeout: TIMEOUT,
    headers: h5Headers(cookie),
  }), TIMEOUT, '咪咕国风 query-tasks')
  const body: any = res?.body || {}
  if (res?.statusCode !== 200 || String(body.code ?? '') !== '000000') {
    throw new Error(`query-tasks status=${res?.statusCode} code=${body.code} info=${body.info}`)
  }
  const out: Record<string, GfTaskState> = {}
  const discovered: string[] = []
  for (const t of (Array.isArray(body.data) ? body.data : [])) {
    const id = String(t?.taskId || t?.id || '')
    const time = Number(t?.time || 0)
    const completeTime = Number(t?.completeTime || 0)
    const rceiveTime = Number(t?.rceiveTime || 0)
    if (id in GF_TASK_NUM) {
      // 平台直接返回字符串 id（2026-01-02 实测；此前一段时间返回过数字档位）
      out[id] = { time, completeTime, needTime: Number(t?.needTime || 1200000), rceiveTime, claimId: id }
    } else if (Object.values(GF_TASK_NUM).includes(id)) {
      const name = Object.keys(GF_TASK_NUM).find(k => GF_TASK_NUM[k] === id) as string
      out[name] = { time, completeTime, needTime: Number(t?.needTime || 1200000), rceiveTime, claimId: id }
    } else if (id) {
      discovered.push(`taskId=${id} name=${String(t?.name || t?.taskName || '-')} time=${time}/${Number(t?.needTime || 0)} rceiveTime=${rceiveTime}`)
    }
  }
  // 发现未收录的国风任务只打日志不落实现，供后续补接对齐（如 gfdd-live）
  if (discovered.length) {
    console.log(`[任务][咪咕][daily/gf_discover] ${JSON.stringify({ event: 'untracked_tasks', count: discovered.length, tasks: discovered })}`)
  }
  return out
}

/** 领国风奖励：time 满额（1200000）且 rceiveTime=0 才打 inner-task-report（fkToken 固定 draw 键，实测不校验真伪） */
async function gfClaim(cookie: string, kind: 'gfdd-song' | 'gfdd-video', itemId?: string): Promise<TaskResult> {
  const endpoint = 'inner-task-report'
  const who = itemId || cookie.slice(-24)
  // 风控线级闸：仅当账号/端点被真实风控码封禁时拦截；200011 已降级为协议端点拒绝码，不在此列
  const gate = riskLineGate('mg', who, endpoint)
  if (gate.blocked) return { ok: false, code: 'risk_blocked', detail: gate.reason || '领奖通道当日已被风控标记，跳过' }
  const st = (await gfQuery(cookie))[kind]
  if (!st) return { ok: false, code: 'not_found', detail: 'query-tasks 未返回该任务' }
  if (st.time < 1200000) return { ok: true, code: 'not_full', detail: `time=${st.time}/1200000 未满额，跳过领取` }
  if (st.rceiveTime > 0) return { ok: true, code: 'already', detail: `rceiveTime=${st.rceiveTime} 今日已领` }
  // 领奖 taskId 以 query-tasks 返回的原样 id 为准（2026-01-02 平台已换回字符串 id，
  // 仍按旧映射打数字 94298207 会报 299999「任务id不存在」——任务未下架，是 id 轮换）
  const taskId = st.claimId || GF_TASK_NUM[kind]
  const res = await withTimeout(request('https://app.c.nf.migu.cn' + GF_CLAIM_PATH, {
    method: 'post',
    timeout: TIMEOUT,
    headers: { ...h5Headers(cookie), Origin: 'https://h5.nf.migu.cn' },
    body: JSON.stringify({ taskId, fkToken: COMMENT_FK_TOKEN }),
  }), TIMEOUT, `咪咕国风 ${kind} 领奖`)
  const body: any = res?.body || {}
  const code = String(body.code ?? '')
  // 299999「任务id不存在」= 平台已下架该任务：当日记 already 档，不再每轮空打
  if (code === '299999') {
    return { ok: true, code: 'already', detail: `taskId=${taskId} 已下架（299999），当日跳过` }
  }
  // 200011 是国风协议领奖端点的统一拒绝码（非风控，native+V005+activityId 实测同样返回），
  // 中性文案记录，不透传平台「账户异常已被封禁」误导日志/告警；是否重试由上层冷却/待领标记决定。
  if (code === '200011') {
    return {
      ok: false,
      code,
      protocolRejected: true,
      respHeaders: (res as any)?.headers || {},
      detail: `taskId=${taskId} 国风协议领奖端点拒绝（非风控，需 App 手动领取） code=200011`,
    }
  }
  // 其余非 0 码如实记录平台原始 info（及必要 data 摘要），是否重试交给下一次查询的 time/rceiveTime 判断。
  return {
    ok: res?.statusCode === 200 && code === '000000',
    code,
    respHeaders: (res as any)?.headers || {},
    detail: `taskId=${taskId} status=${res?.statusCode} code=${code} info=${body.info ?? '-'}${body.data !== undefined ? ' data=' + JSON.stringify(body.data).slice(0, 200) : ''}`,
  }
}

// ───────────────────────── 一轮编排 ─────────────────────────

/** 某触发点该做哪些 kind：幂等闸过滤当日已成功的 */
function pendingKinds(trigger: 'noon' | 'night', itemId: string): DailyTaskKind[] {
  return pendingKindsFor(trigger, itemId)
}

export async function runDailyTaskRound(opts: {
  source: 'schedule' | 'manual'
  trigger: DailyTrigger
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
    const kinds = pendingKindsFor(opts.trigger, item.id)
    if (!kinds.length) {
      results.push({ kind: opts.trigger === 'noon' ? 'noon-check' : opts.trigger === 'night' ? 'night-check' : 'qsq', ok: true, skipped: 'already_done' })
      taskLog(opts.trigger, 'account_summary', { itemId: item.id, skipped: 'already_done', done: 0, failed: 0 })
      out.push({ itemId: item.id, results })
      continue
    }
    if (!cookie) {
      for (const k of kinds) results.push({ kind: k, ok: false, skipped: 'no_account' })
      taskLog(opts.trigger, 'account_summary', { itemId: item.id, skipped: 'no_account', done: 0, failed: kinds.length })
      out.push({ itemId: item.id, results })
      continue
    }
    const uid = await resolveMiguReportUid(cookie, String((item as any).uid || ''))
    // 账号级风控闸：熔断生效中 → 写操作全跳（只读类不受影响）
    const acctGate = riskAccountGate('mg', item.id)
    if (acctGate.blocked) {
      console.log(`[平台账号][咪咕][日常] ${item.label || item.id} 跳过整轮：${acctGate.reason}`)
      for (const k of kinds) results.push({ kind: k, ok: false, skipped: 'risk_blocked', detail: acctGate.reason })
      out.push({ itemId: item.id, results })
      continue
    }
    // 熔断到期未探测：本轮先只读探测，通过才继续写
    if (acctGate.probePending) {
      const probeOk = await riskRunProbe('mg', item.id, async () => {
        try {
          await gfQuery(cookie)
          return { ok: true }
        } catch (e: any) {
          const c = extractRiskCode(e?.message)
          return { ok: false, code: c }
        }
      })
      if (!probeOk) {
        for (const k of kinds) results.push({ kind: k, ok: false, skipped: 'risk_probe_failed', detail: '恢复探测未通过，本轮跳过写操作' })
        out.push({ itemId: item.id, results })
        continue
      }
    }
    const t0 = Date.now()
    for (const kind of kinds) {
      try {
        // 线级风控闸：gfdd 两 kind 共享领奖端点，都查 inner-task-report 线
        const ep = kind.startsWith('gfdd') ? 'inner-task-report' : kind
        const gate = riskLineGate('mg', item.id, ep)
        if (gate.blocked) {
          results.push({ kind, ok: false, skipped: 'risk_blocked', detail: gate.reason })
          continue
        }
        let r: TaskResult
        if (kind === 'comment') r = await postComment(item.id, cookie, uid)
        else if (kind === 'gfdd-song' || kind === 'gfdd-video') r = await gfClaim(cookie, kind, item.id)
        else r = await reportTask(cookie, kind)
        renewCookie(item.id, cookie, r.respHeaders || {})
        // 幂等记账：not_full 不算完成（后续轮重试，刷满后能接住）；already 才算当日已办
        const ledgerOk = r.ok && r.code !== 'not_full'
        // 风控观察：200011 已不在 hard 名单，此处上报仅记录单次结果，不会封线/熔断（防再次误伤）
        if (kind.startsWith('gfdd')) {
          riskObserve('mg', item.id, kind, r.ok ? undefined : r.code, r.detail, 'inner-task-report')
        }
        appendEntry({
          at: Date.now(), source: opts.source, ok: ledgerOk, kind,
          itemId: item.id, code: r.code, reason: r.detail, commentId: r.commentId,
        })
        taskLog(opts.trigger, 'task_result', {
          itemId: item.id, kind, ok: ledgerOk, code: r.code ?? '-', skipped: r.ok && !ledgerOk ? 'not_full' : '-',
          detail: r.detail || '-', elapsedMs: Date.now() - t0,
        })
        results.push({ kind, ok: ledgerOk, detail: r.detail })
      } catch (e: any) {
        const msg = e?.message || String(e)
        appendEntry({ at: Date.now(), source: opts.source, ok: false, kind, itemId: item.id, reason: msg })
        taskLog(opts.trigger, 'task_error', { itemId: item.id, kind, error: msg, elapsedMs: Date.now() - t0 })
        results.push({ kind, ok: false, detail: msg })
      }
      // 账号间/任务间随机错峰（30~180s）：任务间无硬约束，纯破指纹；打卡窗口余量大
      await new Promise(rr => setTimeout(rr, 30_000 + Math.floor(Math.random() * 150_000)))
    }
    taskLog(opts.trigger, 'account_summary', {
      itemId: item.id, done: results.filter(x => x.ok && !x.skipped).length,
      failed: results.filter(x => !x.ok).length, elapsedMs: Date.now() - t0,
    })
    out.push({ itemId: item.id, results })
  }
  return out
}

// ───────────────────────── 调度（用户可配随机窗口 + 不跨天保险丝） ─────────────────────────

/** 窗口类（打卡）：平台硬窗 12:00-13:00 / 22:00-23:00 内的随机单点 */
const CHECKIN_WINDOWS = {
  noon: { start: '12:00', end: '13:00', defaultStart: '12:10', defaultEnd: '12:50', kind: 'noon-check' as DailyTaskKind },
  night: { start: '22:00', end: '23:00', defaultStart: '22:10', defaultEnd: '22:50', kind: 'night-check' as DailyTaskKind },
}
type DailyTrigger = 'noon' | 'night' | 'free' | 'catchup'
const FREE_KINDS: DailyTaskKind[] = ['qsq', 'comment', 'gfdd-song', 'gfdd-video']
const SAFE_LATEST_HHMM = '23:30' // 任何补试/兜底绝不越过此时刻，避免跨天作废

let dailyTimers: Partial<Record<DailyTrigger, ReturnType<typeof setTimeout>>> = {}
let retryTimers: ReturnType<typeof setTimeout>[] = []

function cfgStr(key: string, def: string): string {
  const v = config()[key]
  return typeof v === 'string' && /^\d{1,2}:\d{2}$/.test(v.trim()) ? v.trim() : def
}

/** "HH:MM" → 北京时间当日毫秒偏移 */
function hhmmMin(s: string): number {
  const [h, m] = s.split(':').map(Number)
  return (h * 60 + m) * 60_000
}

/** 北京时间当天 00:00 的绝对毫秒 */
function bjMidnight(now: number = Date.now()): number {
  return Math.floor((now + 8 * 3600_000) / 86400_000) * 86400_000 - 8 * 3600_000
}

/** 在 [start,end] 北京时间窗口内随机取一个时刻（已过则排次日同一窗口），并输出窗口日志 */
function nextWindowAt(start: string, end: string, tag: string, now: number = Date.now()): { at: number; chosen: string; clamped: boolean } {
  let a = hhmmMin(start), b = hhmmMin(end)
  let clamped = false
  if (b < a) { b = a; clamped = true }
  const mid = bjMidnight(now)
  let at = mid + a + Math.floor(Math.random() * (b - a + 1))
  if (at <= now + 60_000) at += 24 * 3600_000 // 过窗则排明天，防重排立即触发的死循环
  const fmt = (t: number) => {
    const d = new Date(t + 8 * 3600_000)
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`
  }
  if (clamped) console.warn(`[任务][咪咕][日常][${tag}] 窗口结束早于开始，已钳制为单点 ${start}`)
  return { at, chosen: fmt(at), clamped }
}

/** 窗口钳制：打卡配置必须落在平台硬窗内，越界钳制并告警 */
function clampCheckinWindow(trigger: 'noon' | 'night'): { start: string; end: string } {
  const w = CHECKIN_WINDOWS[trigger]
  const keyS = trigger === 'noon' ? 'musicAccount.mg.dailyTask.noonWindowStart' : 'musicAccount.mg.dailyTask.nightWindowStart'
  const keyE = trigger === 'noon' ? 'musicAccount.mg.dailyTask.noonWindowEnd' : 'musicAccount.mg.dailyTask.nightWindowEnd'
  let s = cfgStr(keyS, w.defaultStart)
  let e = cfgStr(keyE, w.defaultEnd)
  const sMin = hhmmMin(s), eMin = hhmmMin(e)
  const lo = hhmmMin(w.start), hi = hhmmMin(w.end)
  if (sMin < lo || sMin > hi) { s = w.defaultStart; console.warn(`[任务][咪咕][日常][${trigger}] 窗口起点越出平台硬窗 ${w.start}-${w.end}，已钳制为 ${s}`) }
  if (eMin < lo || eMin > hi || eMin < hhmmMin(s)) { e = w.defaultEnd; console.warn(`[任务][咪咕][日常][${trigger}] 窗口终点越出平台硬窗 ${w.start}-${w.end}，已钳制为 ${e}`) }
  return { start: s, end: e }
}

/** 结构化任务日志（单行 JSON，敏感信息不落盘） */
function taskLog(trigger: DailyTrigger, event: string, fields: Record<string, unknown> = {}): void {
  console.log(`[任务][咪咕][daily/${trigger}] ${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}`)
}

function pendingKindsFor(trigger: DailyTrigger, itemId: string): DailyTaskKind[] {
  const done = doneKindsToday(itemId)
  if (trigger === 'noon') return (['noon-check'] as DailyTaskKind[]).filter(k => !done.has(k))
  if (trigger === 'night') return (['night-check'] as DailyTaskKind[]).filter(k => !done.has(k))
  // 新版流水线（miguDailyPipeline）接管 qsq/comment/gfdd 的排程与独立开关；
  // 这里 free/catchup 仅在流水线未启用时保留旧行为，避免两边重复触发评论/浏览。
  const pipeEnabled = config()['musicAccount.mg.pipe.enabled'] !== false
  if (pipeEnabled) return []
  if (trigger === 'catchup') return FREE_KINDS.filter(k => !done.has(k))
  return FREE_KINDS.filter(k => !done.has(k))
}

/**
 * 供咪咕流水线（miguDailyPipeline）调用的单项日常协议任务（qsq 浏览社区 / comment 评论歌曲）。
 * 上报即入账（无独立领奖接口）；复用风控闸、账本幂等与 V005 签名。
 * respectLedger=false 供手动测试强制再跑一次；schedule 源受当日账本幂等保护（防重复发评论）。
 */
export async function runMgProtocolDailyKind(
  kind: 'qsq' | 'comment',
  itemId: string,
  opts: { source?: 'schedule' | 'manual'; respectLedger?: boolean } = {},
): Promise<{ kind: string; ok: boolean; code?: string; detail?: string; skipped?: string }> {
  const source = opts.source || 'schedule'
  const respectLedger = opts.respectLedger !== false
  if (respectLedger && source === 'schedule' && doneKindsToday(itemId).has(kind)) {
    return { kind, ok: true, skipped: 'already_done', detail: '当日账本已完成，幂等跳过' }
  }
  const cookie = store.getCookieOf('mg', itemId)
  if (!cookie) return { kind, ok: false, skipped: 'no_account', detail: '未配置咪咕账号 Cookie' }
  const acctGate = riskAccountGate('mg', itemId)
  if (acctGate.blocked) return { kind, ok: false, skipped: 'risk_blocked', detail: acctGate.reason }
  const gate = riskLineGate('mg', itemId, kind)
  if (gate.blocked) return { kind, ok: false, skipped: 'risk_blocked', detail: gate.reason }
  const item = store.getCookies('mg').find(i => i.id === itemId)
  const uid = await resolveMiguReportUid(cookie, String((item as any)?.uid || ''))
  try {
    const r = kind === 'comment' ? await postComment(itemId, cookie, uid) : await reportTask(cookie, kind)
    renewCookie(itemId, cookie, r.respHeaders || {})
    appendEntry({ at: Date.now(), source, ok: r.ok, kind, itemId, code: r.code, reason: r.detail, commentId: r.commentId })
    riskObserve('mg', itemId, kind, r.ok ? undefined : r.code, r.detail, kind)
    return { kind, ok: r.ok, code: r.code, detail: r.detail }
  } catch (e: any) {
    const msg = e?.message || String(e)
    appendEntry({ at: Date.now(), source, ok: false, kind, itemId, reason: msg })
    return { kind, ok: false, detail: msg }
  }
}

/** 供咪咕流水线读取国风任务完整状态（含 needTime / claimId，供全领与缺口计算） */
export async function queryMiguGfTasks(cookie: string): Promise<Record<string, GfTaskState>> {
  return gfQuery(cookie)
}

/** 供咪咕流水线触发单个国风任务领奖（复用 riskGuard 的 inner-task-report 线级闸与账本） */
export async function claimMiguGfTask(
  kind: 'gfdd-song' | 'gfdd-video',
  itemId: string,
  source: 'schedule' | 'manual' = 'schedule',
): Promise<{ kind: string; ok: boolean; code?: string; detail?: string; skipped?: string }> {
  // 不查本地账本拦截：平台 rceiveTime>0 本身就是天然幂等闸，以实时 query-tasks 为准防漏领
  const cookie = store.getCookieOf('mg', itemId)
  if (!cookie) return { kind, ok: false, skipped: 'no_account', detail: '未配置咪咕账号 Cookie' }
  const acctGate = riskAccountGate('mg', itemId)
  if (acctGate.blocked) return { kind, ok: false, skipped: 'risk_blocked', detail: acctGate.reason }
  try {
    const r = await gfClaim(cookie, kind, itemId)
    const ledgerOk = r.ok && r.code !== 'not_full'
    if (ledgerOk) appendEntry({ at: Date.now(), source, ok: true, kind, itemId, code: r.code, reason: r.detail })
    riskObserve('mg', itemId, kind, r.ok ? undefined : r.code, r.detail, 'inner-task-report')
    return { kind, ok: ledgerOk, code: r.code, detail: r.detail, skipped: r.ok && !ledgerOk ? 'not_full' : undefined }
  } catch (e: any) {
    const msg = e?.message || String(e)
    appendEntry({ at: Date.now(), source, ok: false, kind, itemId, reason: msg })
    riskObserve('mg', itemId, kind, extractRiskCode(msg), msg, 'inner-task-report')
    return { kind, ok: false, detail: msg }
  }
}

function fire(trigger: DailyTrigger, windowInfo?: { start: string; end: string; chosen: string }): void {
  const t0 = Date.now()
  taskLog(trigger, 'start', { window: windowInfo, bjDay: bjDayKey(t0) })
  void runDailyTaskRound({ source: 'schedule', trigger })
    .then(r => {
      const all = r.flatMap(a => a.results)
      const okCnt = all.filter(x => x.ok && !x.skipped).length
      const failCnt = all.filter(x => !x.ok).length
      taskLog(trigger, 'summary', {
        done: okCnt, failed: failCnt, elapsedMs: Date.now() - t0,
        results: all.map(x => ({ kind: x.kind, ok: x.ok, skipped: x.skipped || '-', detail: x.detail || '-' })),
      })
      // 打卡报 200013（不在时间范围）：+30~45 分钟补一次，但硬钳到当日 23:30 前，绝不跨天
      const retry = r.filter(a => a.results.some(x => !x.ok && x.detail?.includes('200013')))
      for (const a of retry) scheduleCheckInRetry(trigger === 'free' || trigger === 'catchup' ? 'night' : trigger, a.itemId)
    })
    .catch(e => taskLog(trigger, 'error', { error: e?.message || String(e) }))
    .finally(() => scheduleNextDailyTask())
}

/** 打卡时段外（200013）时 +30~45 分钟单补一次，最晚不越当日 23:30 */
function scheduleCheckInRetry(trigger: 'noon' | 'night', itemId?: string): void {
  const now = Date.now()
  const delay = (30 + Math.floor(Math.random() * 16)) * 60_000
  const cap = bjMidnight(now) + hhmmMin(SAFE_LATEST_HHMM)
  if (now + delay > cap) {
    console.warn(`[任务][咪咕][daily/${trigger}] 打卡补试将越过 ${SAFE_LATEST_HHMM}，放弃补试防跨天`)
    return
  }
  const t = setTimeout(() => {
    taskLog(trigger, 'retry_start', { itemId: itemId || 'all', delayMin: Math.round(delay / 60000) })
    void runDailyTaskRound({ source: 'schedule', trigger, itemId })
      .catch(e => console.log(`[平台账号][咪咕][日常] 打卡补试出错（忽略）：${e?.message || e}`))
  }, delay)
  retryTimers.push(t)
  if (typeof t.unref === 'function') t.unref()
}

export function scheduleNextDailyTask(): void {
  if (!getDailyTaskConfig().enabled) {
    console.log('[平台账号][咪咕][日常] 自动任务已关闭')
    return
  }
  for (const k of Object.keys(dailyTimers)) {
    const t = dailyTimers[k as DailyTrigger]
    if (t) { clearTimeout(t); delete dailyTimers[k as DailyTrigger] }
  }
  for (const t of retryTimers) clearTimeout(t)
  retryTimers = []
  const now = Date.now()
  const noonW = clampCheckinWindow('noon')
  const nightW = clampCheckinWindow('night')
  const freeW = { start: cfgStr('musicAccount.mg.dailyTask.freeWindowStart', '09:00'), end: cfgStr('musicAccount.mg.dailyTask.freeWindowEnd', '20:00') }
  const catchupW = { start: cfgStr('musicAccount.mg.dailyTask.catchupWindowStart', '21:00'), end: cfgStr('musicAccount.mg.dailyTask.catchupWindowEnd', '21:30') }
  const plans: Array<{ trigger: DailyTrigger; start: string; end: string }> = [
    { trigger: 'noon', ...noonW },
    { trigger: 'night', ...nightW },
    { trigger: 'free', ...freeW },
    { trigger: 'catchup', ...catchupW },
  ]
  for (const p of plans) {
    const w = nextWindowAt(p.start, p.end, p.trigger, now)
    const delay = Math.max(1000, w.at - now)
    dailyTimers[p.trigger] = setTimeout(() => {
      delete dailyTimers[p.trigger]
      fire(p.trigger, { start: p.start, end: p.end, chosen: w.chosen })
    }, delay)
    if (typeof dailyTimers[p.trigger]?.unref === 'function') dailyTimers[p.trigger]!.unref()
    taskLog(p.trigger, 'scheduled', { window: `${p.start}~${p.end}`, chosen: w.chosen, delayMin: Math.round(delay / 60000), clamped: w.clamped })
  }
  console.log(`[平台账号][咪咕][日常] 已排程（北京时间随机窗口，绝不跨天）：noon=${noonW.start}~${noonW.end} night=${nightW.start}~${nightW.end} free=${freeW.start}~${freeW.end} catchup=${catchupW.start}~${catchupW.end}（账号 ${store.getCookies('mg').length} 个）`)
}

export function rescheduleDailyTask(): void { scheduleNextDailyTask() }

// ───────────────────────── 国风 200011 协议拒绝登记（供面板气泡显示「待 App 手领」） ─────────────────────────
/** 当日国风领奖被 200011 拒绝的登记（内存态，跨天/领取成功即失效；pipeline 领取时登记，气泡读） */
const gfProtocolReject: Record<string, { kind: string; code: string; at: number }> = {}
/** pipeline 领取遇 200011 时登记（非风控拒绝码，协议端点打不进，需 App 手领） */
export function markGfProtocolReject(itemId: string, kind: string, code: string): void {
  gfProtocolReject[`${bjDayKey()}|${itemId}|${kind}`] = { kind, code, at: Date.now() }
}
export function getGfProtocolRejectToday(itemId: string): Record<string, { code: string; at: number }> {
  const day = bjDayKey()
  const out: Record<string, { code: string; at: number }> = {}
  for (const key of Object.keys(gfProtocolReject)) {
    if (!key.startsWith(`${day}|${itemId}|`)) continue
    const v = gfProtocolReject[key]
    out[v.kind] = { code: v.code, at: v.at }
  }
  return out
}

/** 供 miguAiBeanSchedule detail 读国风只读快照（query-tasks 本就只读） */
export async function gfQueryForState(cookie: string): Promise<Record<string, GfTaskState>> {
  return gfQuery(cookie)
}
