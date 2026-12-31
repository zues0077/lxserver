/**
 * 网易云音乐 —— 每日签到领奖任务
 *
 * 只做低风险、幂等的每日福利：云贝签到、连签奖励、黑胶乐签、VIP 成长值一键领、
 * 已完成的云贝任务领奖。用平台账号里已有的 wy Cookie（MUSIC_U），不碰账号密码。
 *
 * 设计原则（与概念版自动补领一致）：
 *   - 与「启用账号取链」开关解耦：那是「要不要用账号取链播放」，这是账号自身权益维护；
 *   - 默认开、可关；每天一次；账号之间随机错峰；失败静默，不打断别的账号；
 *   - 账本落盘防重复（按 账号+日期 记已完成任务），容器重启不会重复领；
 *   - cookie 明文绝不写日志。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { weapi } from '@/modules/utils/musicSdk/wy/utils/crypto.js'
import { request, withTimeout } from './http'
import * as store from './store'
import { getMusicAccountDataDir } from './store'

const REFERER = 'https://music.163.com/'
// 网易通道统一 UA（对齐 api-enhanced request.js 的 weapi.pc）：Mac Chrome 124
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const MUSIC_BASE = 'https://music.163.com'

function config(): any {
  return global.lx?.config || {}
}

function num(key: string, def: number, min: number, max: number): number {
  const v = Number(config()[key])
  if (!Number.isFinite(v)) return def
  return Math.min(max, Math.max(min, Math.floor(v)))
}

export interface NeteaseBenefitsConfig {
  enabled: boolean
  startHour: number
  startJitterMaxSeconds: number
  gapMinSeconds: number
  gapMaxSeconds: number
  /** 听歌得云贝（探索小众歌曲）：每首听满 30s，每日 10 首 */
  yunbeiListenEnabled: boolean
  yunbeiListenWaitSeconds: number
  /** 红心 3 首会员单曲（VIP 成长任务日任务；用完即取消红心，不污染账号） */
  vipHeartEnabled: boolean
}

export function getNeteaseBenefitsConfig(): NeteaseBenefitsConfig {
  const c = config()
  const enabled = c['musicAccount.netease.benefitsEnabled'] !== false
  let lo = num('musicAccount.netease.gapMinSeconds', 60, 5, 3600)
  let hi = num('musicAccount.netease.gapMaxSeconds', 600, 5, 3600)
  if (lo > hi) [lo, hi] = [hi, lo]
  return {
    enabled,
    startHour: num('musicAccount.netease.startHour', 8, 0, 23),
    startJitterMaxSeconds: num('musicAccount.netease.benefitsStartJitterMaxSeconds', 1200, 0, 3600),
    gapMinSeconds: lo,
    gapMaxSeconds: hi,
    yunbeiListenEnabled: c['musicAccount.netease.yunbeiListenEnabled'] !== false,
    // 官方 H5 用 Date.now()+30000 判断听满；多留 1 秒余量，下限 30
    yunbeiListenWaitSeconds: num('musicAccount.netease.yunbeiListenWaitSeconds', 31, 30, 180),
    vipHeartEnabled: c['musicAccount.netease.vipHeartEnabled'] !== false,
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 账号之间错峰：区间内随机整数秒（固定间隔会形成等差序列，更像脚本） */
function pickGapSeconds(min: number, max: number): number {
  if (max <= min) return min
  return min + Math.floor(Math.random() * (max - min + 1))
}

function dayKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// ---------------- 账本 ----------------
// 单独文件，不混进加密的账号库（每次领奖都改写整份账号文件太重）。
// 按 账号+日期 记今天已经跑过哪些任务，防止同日重入重复请求。
const LEDGER_FILE = 'netease-benefits-ledger.json'
const KEEP_DAYS = 14

export type BenefitsTaskStatus = 'ok' | 'done' | 'skip' | 'info' | 'warn' | 'fail'
export interface BenefitsTaskDetail {
  status: BenefitsTaskStatus
  summary: string
}

interface BenefitsAccountEntry {
  id: string
  label: string
  ranAt: number
  /** 每个任务的结果摘要（不含 cookie，保留给旧版悬停气泡与日志） */
  results: Record<string, string>
  /** 结构化任务状态：前端不再靠正则猜成败，且「签到日历」标 info 不进完成分母 */
  details?: Record<string, BenefitsTaskDetail>
  /** 单账号跳过原因（账号被单独停用 / 未跑成） */
  skipped?: boolean
  reason?: string
}
interface BenefitsLedgerFile {
  version: number
  days: Record<string, { date: string; accounts: BenefitsAccountEntry[]; updatedAt: number }>
}
const EMPTY: BenefitsLedgerFile = { version: 1, days: {} }

function ledgerPath(): string {
  return path.join(getMusicAccountDataDir(), LEDGER_FILE)
}
function readLedger(): BenefitsLedgerFile {
  const file = ledgerPath()
  if (!fs.existsSync(file)) return { ...EMPTY, days: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    if (!parsed || typeof parsed !== 'object' || !parsed.days) return { ...EMPTY, days: {} }
    return { version: 1, days: parsed.days }
  } catch {
    return { ...EMPTY, days: {} }
  }
}
function writeLedger(data: BenefitsLedgerFile): void {
  const file = ledgerPath()
  try {
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (e: any) {
    console.log(`[平台账号] 网易云福利账本写入失败（忽略）：${e?.message || e}`)
  }
}
function pruneLedger(data: BenefitsLedgerFile): void {
  const keys = Object.keys(data.days).sort()
  if (keys.length <= KEEP_DAYS) return
  for (const k of keys.slice(0, keys.length - KEEP_DAYS)) delete data.days[k]
}
/** 今天是否已为该账号跑过（幂等保护） */
function ranToday(id: string): boolean {
  try {
    const day = readLedger().days[dayKey()]
    return Boolean(day?.accounts?.find(a => a.id === id))
  } catch {
    return false
  }
}
function upsertDayEntry(entry: BenefitsAccountEntry): void {
  const data = readLedger()
  const key = dayKey()
  const day = data.days[key] || { date: key, accounts: [], updatedAt: 0 }
  const idx = day.accounts.findIndex(a => a.id === entry.id)
  if (idx >= 0) day.accounts[idx] = entry
  else day.accounts.push(entry)
  day.updatedAt = Date.now()
  data.days[key] = day
  pruneLedger(data)
  writeLedger(data)
}
function markRan(id: string, label: string, results: Record<string, string>, details?: Record<string, BenefitsTaskDetail>): void {
  upsertDayEntry({ id, label, ranAt: Date.now(), results, details })
}

/**
 * 兼容旧账本（没有 details）时的结构化分类。
 * 规则与任务函数本身的返回文案一一对应，只用于补齐旧记录；新记录一律由 classifyTaskResult 写入。
 */
export function classifyTaskResult(name: string, msg: string): BenefitsTaskDetail {
  const text = String(msg || '')
  if (name === '签到日历') return { status: 'info', summary: text }
  if (text === '已关闭') return { status: 'skip', summary: '该子任务已在设置中关闭' }
  if (/异常|失败|触发风控|查询失败|未找到|为空|没有会员单曲/.test(text)) {
    return { status: 'fail', summary: text }
  }
  if (/已签到|已乐签|今日已完成|今日已听满|无可领|无待领/.test(text)) {
    return { status: 'done', summary: text }
  }
  // VIP成长任务：正文含「未完成：…」表示还有需手机 App 手动做的项，单独标 warn 并摘出差多少项
  if (name === 'VIP成长任务') {
    const m = text.match(/VIP 任务 (\d+)\/(\d+) 完成/)
    if (m && Number(m[1]) < Number(m[2])) {
      return { status: 'warn', summary: `完成 ${m[1]}/${m[2]}，其余需 App 内操作` }
    }
    return { status: 'ok', summary: text }
  }
  return { status: 'ok', summary: text }
}

function entryDetails(a: { results?: Record<string, string>; details?: Record<string, BenefitsTaskDetail> }): Record<string, BenefitsTaskDetail> | undefined {
  if (a.details && typeof a.details === 'object') return a.details
  if (!a.results || typeof a.results !== 'object') return undefined
  const out: Record<string, BenefitsTaskDetail> = {}
  for (const [k, v] of Object.entries(a.results)) out[k] = classifyTaskResult(k, v)
  return out
}

/** 账号状态行 / 明细展开共用的福利账本视图（只读，不发请求、不写入） */
type BenefitsViewAccount = {
  id: string
  label: string
  ranAt: number
  results: Record<string, string>
  details?: Record<string, BenefitsTaskDetail>
  skipped?: boolean
  reason?: string
}
export interface NeteaseBenefitsReport {
  nextRunAt?: number
  today: { date: string; accounts: BenefitsViewAccount[] } | null
  yesterday: { date: string; accounts: BenefitsViewAccount[] } | null
}
export function getNeteaseBenefitsReport(): NeteaseBenefitsReport {
  const data = readLedger()
  const now = new Date()
  const todayK = dayKey(now)
  const yesterdayK = dayKey(new Date(now.getTime() - 24 * 60 * 60 * 1000))
  const view = (key: string) => {
    const d = data.days[key]
    if (!d) return null
    return {
      date: d.date,
      accounts: (d.accounts || []).map(a => ({
        id: a.id,
        label: a.label,
        ranAt: a.ranAt,
        results: a.results || {},
        details: entryDetails(a),
        skipped: a.skipped,
        reason: a.reason,
      })),
    }
  }
  return { nextRunAt: benefitsNextRunAt || undefined, today: view(todayK), yesterday: view(yesterdayK) }
}

// ---------------- 请求封装 ----------------
interface Resp { code?: number; [k: string]: any }

/** weapi（加密）POST：大多数 /weapi/... 任务接口走这条。baseUrl 用于 interface.music.163.com 这类接口 */
async function weapiPost(path: string, payload: any, cookie: string, baseUrl: string = MUSIC_BASE): Promise<Resp> {
  const { params, encSecKey } = weapi(payload)
  const form = new URLSearchParams({ params, encSecKey }).toString()
  const res = await withTimeout(request<Resp>(baseUrl + path, {
    method: 'post',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: REFERER,
      Cookie: cookie,
    },
    form,
  }), 12000, `网易云福利 ${path}`)
  return res.body || {}
}

/** 明文 /api/ POST：云贝签到等轻量接口只需 MUSIC_U，不必加密 */
async function apiPost(path: string, cookie: string): Promise<Resp> {
  const res = await withTimeout(request<Resp>(MUSIC_BASE + path, {
    method: 'post',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: REFERER,
      Cookie: cookie,
    },
    form: '',
  }), 12000, `网易云福利 ${path}`)
  return res.body || {}
}

function ok(r: Resp): boolean {
  return r?.code === 200
}

// ---------------- 6 个任务 ----------------

/** 1. 云贝签到（明文接口，只需 MUSIC_U；-2/已签到 视为幂等成功） */
async function taskYunbeiSign(cookie: string): Promise<string> {
  const r = await apiPost('/api/pointmall/user/sign', cookie)
  if (ok(r)) {
    const yunbei = r?.data?.yunbeiNum
    return `签到成功${typeof yunbei === 'number' ? `（云贝 ${yunbei}）` : ''}`
  }
  if (r?.code === -2 || r?.data?.sign === true) return '今日已签到'
  return `签到失败 code=${r?.code ?? '?'}`
}

/** 2. 连签奖励：查进度，遇到可领的 baseLotteryId 就领 */
async function taskContinuousSignReward(cookie: string): Promise<string> {
  // 路径按 chaunsin 2026-12 实现：进度用 /sign/config（老 /sign/progress 已 404）
  const progress = await weapiPost('/weapi/pointmall/user/sign/config', { csrf_token: '' }, cookie)
  if (!ok(progress)) return `连签进度查询失败 code=${progress?.code ?? '?'}`
  const cfgList = progress?.data?.lotteryConfig || progress?.lotteryConfig || []
  let claimed = 0
  for (const item of Array.isArray(cfgList) ? cfgList : []) {
    const id = item?.baseLotteryId
    if (!(id > 0) || item?.baseLotteryStatus !== 1) continue
    // 领奖走 interface 域名；返回 data 为 bool（true 领到 / false 已领过），code 也可能 200
    const r = await weapiPost(
      '/weapi/pointmall/user/sign/lottery/get',
      { userLotteryId: String(id), csrf_token: '' },
      cookie,
      'https://interface.music.163.com',
    )
    if (ok(r) || r?.data === true) claimed++
  }
  return claimed > 0 ? `连签奖励已领 ${claimed} 项` : '连签奖励无可领'
}

/** 3. 黑胶乐签 */
async function taskVipSign(cookie: string): Promise<string> {
  const r = await weapiPost('/weapi/vip-center-bff/task/sign', { csrf_token: '' }, cookie)
  if (ok(r)) return '黑胶乐签成功'
  if (r?.code === -2) return '今日已乐签'
  return `乐签失败 code=${r?.code ?? '?'}`
}

/** 4. VIP 成长值一键领 */
async function taskVipGrowth(cookie: string): Promise<string> {
  const r = await weapiPost('/weapi/vipnewcenter/app/level/task/reward/getall', { csrf_token: '' }, cookie)
  if (ok(r)) return '成长值一键领取成功'
  return `成长值领取失败 code=${r?.code ?? '?'}`
}

/** 5. 已完成的云贝任务领奖：查 todo，对 completed 的逐个领 */
async function taskYunbeiTodo(cookie: string): Promise<string> {
  const todo = await weapiPost('/weapi/usertool/task/todo/query', { csrf_token: '' }, cookie)
  if (!ok(todo)) return `任务清单查询失败 code=${todo?.code ?? '?'}`
  // 不同版本返回结构不一：data.list / data.tasks / tasks 都兼容
  const list = todo?.data?.list || todo?.data?.tasks || todo?.tasks || []
  let claimed = 0
  for (const t of Array.isArray(list) ? list : []) {
    if (!t?.completed || t?.received) continue
    const userTaskId = t?.userTaskId ?? t?.id
    if (!userTaskId) continue
    const payload: any = {
      period: t?.period ?? '',
      userTaskId,
      depositCode: t?.depositCode ?? '',
      csrf_token: '',
    }
    const r = await weapiPost('/weapi/usertool/task/point/receive', payload, cookie)
    if (ok(r)) claimed++
    await sleep(300) // 领奖接口别连打
  }
  return claimed > 0 ? `完成任务领奖 ${claimed} 项` : '无待领任务奖励'
}

/** 6. 签到日历（只读，写进结果摘要方便面板/日志核对，不产生写操作） */
async function taskSignCalendar(cookie: string): Promise<string> {
  const r = await apiPost('/api/pointmall/sign/calendar', cookie)
  if (!ok(r)) return `签到日历查询失败 code=${r?.code ?? '?'}`
  const signStr = r?.data?.signStr || ''
  const days = typeof signStr === 'string' ? (signStr.match(/1/g) || []).length : 0
  return `本月已签 ${days} 天`
}

/** 7. 听歌得云贝（探索小众歌曲 taskId 6718451）：取歌 → 等满 30s → 领取，每日最多 10 首 */
async function taskYunbeiListen(cookie: string): Promise<string> {
  const cfg = getNeteaseBenefitsConfig()
  if (!cfg.yunbeiListenEnabled) return '已关闭'
  const list = await weapiPost('/weapi/ad/power/yunbei/distribution/list', { csrf_token: '' }, cookie)
  if (!ok(list)) return `进度查询失败 code=${list?.code ?? '?'}`
  const dailyLimit = 10
  const single = Number(list?.data?.singleAmount) || 150
  let times = Number(list?.data?.times) || 0
  const startTimes = times
  if (times >= dailyLimit) return `今日已听满 ${times}/${dailyLimit} 首`
  while (times < dailyLimit) {
    const rec = await weapiPost('/weapi/ad/power/yunbei/distribution/recommend/song', { offset: 0, limit: 1, csrf_token: '' }, cookie)
    const song = Array.isArray(rec?.data) ? rec.data[0] : (rec?.data?.songs?.[0] || rec?.data?.list?.[0])
    if (!ok(rec) || !song) return `取歌失败 code=${rec?.code ?? '?'}（已听 ${times}/${dailyLimit}）`
    // 听满 30s 才算一次（官方 H5 用 Date.now()+30000 倒计时，配置默认多留 1 秒余量）
    await sleep(cfg.yunbeiListenWaitSeconds * 1000)
    let r = await weapiPost('/weapi/ad/power/yunbei/distribution/create', { yunbeiAmount: single, csrf_token: '' }, cookie)
    if (!ok(r)) {
      await sleep(3000)
      r = await weapiPost('/weapi/ad/power/yunbei/distribution/create', { yunbeiAmount: single, csrf_token: '' }, cookie)
    }
    if (!ok(r)) return `领取失败 code=${r?.code ?? '?'}（已听 ${times}/${dailyLimit}）`
    await sleep(800)
    const after = await weapiPost('/weapi/ad/power/yunbei/distribution/list', { csrf_token: '' }, cookie)
    const t = Number(after?.data?.times)
    times = Number.isFinite(t) && t > times ? t : times + 1
    await sleep(pickGapSeconds(2, 5) * 1000)
  }
  return `听歌得云贝 ${times}/${dailyLimit} 首（+${(times - startTimes) * single} 云贝）`
}

/** 8. 红心 3 首会员单曲（VIP 成长任务 5045011）：红心完立刻取消，任务进度只增不减 */
async function taskVipHeart(cookie: string): Promise<string> {
  const cfg = getNeteaseBenefitsConfig()
  if (!cfg.vipHeartEnabled) return '已关闭'
  const qual = await probeVipMissionList(cookie)
  if (!qual.hasMissions || !qual.uid) return '当前账号无 VIP 成长任务资格（跳过红心任务）'
  const uid = qual.uid
  const readMission = async (): Promise<{ status: number; done: number; target: number } | null> => {
    const r = await weapiPost('/weapi/middle/vip/mission/user/progress/list', { taskType: 'app_vip_task_center', userId: uid, csrf_token: '' }, cookie)
    const hit = Array.isArray(r?.data) ? r.data.find((m: any) => String(m?.basicMissionDTO?.missionId) === '5045011') : null
    if (!hit) return null
    return { status: Number(hit.missionStatus) || 0, done: Number(hit.progressRate) || 0, target: Number(hit.totalCompleteNum) || 3 }
  }
  const st0 = await readMission()
  if (!st0) return 'VIP 任务 5045011 未找到'
  if (st0.status === 100 || st0.done >= st0.target) return `今日已完成 ${st0.done}/${st0.target}`
  const need = st0.target - st0.done
  // 候选：每日推荐里的会员单曲（fee=1）
  const daily = await weapiPost('/weapi/v1/discovery/recommend/songs', { limit: 40, total: true, csrf_token: '' }, cookie)
  const songs = (daily?.data?.dailySongs || []).filter((s: any) => s?.fee === 1 && s?.id)
  if (!songs.length) return `每日推荐里没有会员单曲（code=${daily?.code ?? '?'}）`
  let liked = 0
  for (const s of songs) {
    if (liked >= need) break
    // 用 /weapi/song/like：/api/song/like 会吃 -460 网络环境风险
    const r = await weapiPost('/weapi/song/like', { trackId: String(s.id), userid: uid, like: true, csrf_token: '' }, cookie)
    if (!ok(r)) {
      // -460 走风控：立刻停手不重试
      return liked > 0 ? `红心 ${liked} 首后触发风控 code=${r?.code ?? '?'}` : `红心失败 code=${r?.code ?? '?'}`
    }
    liked++
    await sleep(pickGapSeconds(2, 4) * 1000)
    // 取消红心：已实测任务进度不回退，也不污染账号红心列表
    await weapiPost('/weapi/song/like', { trackId: String(s.id), userid: uid, like: false, csrf_token: '' }, cookie)
    await sleep(pickGapSeconds(2, 4) * 1000)
  }
  await sleep(1500)
  const st1 = await readMission()
  if (!st1) return `红心 ${liked} 首，进度查询失败`
  return `红心 ${liked} 首，任务进度 ${st1.done}/${st1.target}${st1.status === 100 ? '（已完成，成长值随一键领发放）' : ''}`
}

/**
 * VIP 成长任务资格探测（只读、按账号 cookie hash + 日期缓存当天结果）：
 * 若接口连任务列表都不下发（progress/list 为空或报错），说明该账号未开通成长任务页，
 * 不发 handle 假提交、不做红心取消操作，避免无意义的协议特征。
 * 实测部分「App 找不到入口」的新开通会员账号服务端其实下发了 9 条任务且红心 3/3 有效，不能仅凭 App 观感跳过。
 */
const vipQualCache = new Map<string, { day: string; hasMissions: boolean; list?: any[]; uid?: number }>()
function vipQualKey(cookie: string): string {
  return crypto.createHash('sha256').update(String(cookie || '')).digest('hex').slice(0, 16)
}
async function probeVipMissionList(cookie: string): Promise<{ hasMissions: boolean; list: any[]; uid?: number }> {
  const k = vipQualKey(cookie)
  const today = dayKey()
  const hit = vipQualCache.get(k)
  if (hit && hit.day === today && hit.hasMissions && Array.isArray(hit.list)) {
    return { hasMissions: true, list: hit.list, uid: hit.uid }
  }
  const acct = await weapiPost('/weapi/w/nuser/account/get', { csrf_token: '' }, cookie)
  const uid = Number(acct?.account?.id || acct?.profile?.userId || 0) || undefined
  if (!uid) return { hasMissions: false, list: [] }
  const prog = await weapiPost('/weapi/middle/vip/mission/user/progress/list', { taskType: 'app_vip_task_center', userId: uid, csrf_token: '' }, cookie)
  const list = Array.isArray(prog?.data) ? prog.data : []
  const hasMissions = prog?.code === 200 && list.length > 0
  vipQualCache.set(k, { day: today, hasMissions, list: hasMissions ? list : undefined, uid })
  if (vipQualCache.size > 50) vipQualCache.clear()
  return { hasMissions, list, uid }
}

/** 9. VIP 成长任务：回读 9 条任务进度，仅对真实存在的「页面浏览类」任务提交 handle（不再发无效的 external 导流假上报） */
async function taskVipMissions(cookie: string): Promise<string> {
  const qual = await probeVipMissionList(cookie)
  if (!qual.hasMissions) return '当前账号无 VIP 成长任务列表（已跳过任务提交，仅做签到与云贝）'
  // 进度列表每次实时拉取：handle 只在列表里真有 vip_growth_page_view 任务时才发；external 已彻底停用。
  const prog = await weapiPost('/weapi/middle/vip/mission/user/progress/list', { taskType: 'app_vip_task_center', userId: qual.uid, csrf_token: '' }, cookie)
  const list = Array.isArray(prog?.data) ? prog.data : []
  const hasPageViewTask = list.some((m: any) => String(m?.basicMissionDTO?.actionType || '') === 'vip_growth_page_view')
  let handleNote = '无需 handle（列表无页面浏览任务）'
  if (hasPageViewTask) {
    const handle = await weapiPost('/weapi/vipnewcenter/app/level/task/handle', { actionType: 'vip_growth_page_view', csrf_token: '' }, cookie)
    handleNote = `handle=${ok(handle)}`
    await sleep(1200)
  }
  if (!list.length) return `任务进度查询失败 code=${prog?.code ?? '?'}`
  const done = list.filter((m: any) => Number(m?.missionStatus) === 100).length
  const pending = list
    .filter((m: any) => Number(m?.missionStatus) !== 100)
    .map((m: any) => `${m?.basicMissionDTO?.name || '?'}(${Number(m?.progressRate) || 0}/${Number(m?.totalCompleteNum) || 1})`)
  return `成长任务进度已回读（${handleNote}，external 已停用）；VIP 任务 ${done}/${list.length} 完成`
    + (pending.length ? `；未完成：${pending.join('、')}` : '')
}

// ---------------- 单账号执行 ----------------

export interface NeteaseBenefitsAccountResult {
  id: string
  label: string
  skipped?: boolean
  reason?: string
  results?: Record<string, string>
  details?: Record<string, BenefitsTaskDetail>
}

/**
 * 跑一个 wy 账号的全部签到领奖任务。
 * 单个任务失败不影响后续任务；整个账号的异常由调用方捕获。
 */
const BENEFITS_TASKS: Array<[string, (cookie: string) => Promise<string>]> = [
  ['红心会员单曲', taskVipHeart],
  ['听歌得云贝', taskYunbeiListen],
  ['云贝签到', taskYunbeiSign],
  ['签到日历', taskSignCalendar],
  ['连签奖励', taskContinuousSignReward],
  ['黑胶乐签', taskVipSign],
  ['VIP成长任务', taskVipMissions],
  ['成长值', taskVipGrowth],
  ['任务领奖', taskYunbeiTodo],
]

async function runAccountBenefits(acct: { id: string; label: string; cookie: string }): Promise<{ results: Record<string, string>; details: Record<string, BenefitsTaskDetail> }> {
  const tasks = BENEFITS_TASKS
  const results: Record<string, string> = {}
  const details: Record<string, BenefitsTaskDetail> = {}
  for (const [name, fn] of tasks) {
    try {
      results[name] = await fn(acct.cookie)
    } catch (e: any) {
      results[name] = `异常：${e?.message || e}`
    }
    details[name] = classifyTaskResult(name, results[name])
    console.log(`[平台账号] 网易云福利｜${acct.label}｜${name}：${results[name]}`)
  }
  return { results, details }
}

/** 遍历所有 wy 账号跑一轮每日签到领奖 */
export async function runNeteaseBenefits(opts: { force?: boolean } = {}): Promise<{
  startedAt: number
  halted?: string
  accounts: NeteaseBenefitsAccountResult[]
}> {
  const startedAt = Date.now()
  const cfg = getNeteaseBenefitsConfig()
  if (!cfg.enabled && !opts.force) {
    return { startedAt, halted: '网易云福利任务已关闭', accounts: [] }
  }
  const list = store.getCookies('wy').sort((a, b) => Number(b.primary) - Number(a.primary))
  if (!list.length) {
    return { startedAt, halted: '未配置网易云账号', accounts: [] }
  }

  const accounts: NeteaseBenefitsAccountResult[] = []
  for (let i = 0; i < list.length; i++) {
    const acct = list[i]
    const overrides = config()['musicAccount.netease.accountOverrides']
    const ov = overrides && typeof overrides === 'object' ? (overrides as Record<string, any>)[acct.id] : null
    if (ov && ov.benefitsEnabled === false) {
      console.log(`[平台账号] 网易云福利｜${acct.label}：该账号已单独停用签到，本轮跳过`)
      accounts.push({ id: acct.id, label: acct.label, skipped: true, reason: '该账号已单独停用' })
      continue
    }
    if (i > 0 && cfg.gapMaxSeconds > 0) {
      const gap = pickGapSeconds(cfg.gapMinSeconds, cfg.gapMaxSeconds)
      console.log(`[平台账号] 网易云福利｜下一个账号等 ${gap} 秒（${cfg.gapMinSeconds}~${cfg.gapMaxSeconds} 秒随机）`)
      await sleep(gap * 1000)
    }
    // 幂等：手动 force 尊重用户意图照跑；定时任务当天已跑过就跳过
    if (!opts.force && ranToday(acct.id)) {
      console.log(`[平台账号] 网易云福利｜${acct.label}：今日已执行，本轮跳过`)
      accounts.push({ id: acct.id, label: acct.label, skipped: true, reason: '今日已执行' })
      continue
    }
    console.log(`[平台账号] 网易云福利｜${acct.label}：开始每日签到领奖（${BENEFITS_TASKS.map(([n]) => n).join(' / ')}）`)
    try {
      const { results, details } = await runAccountBenefits(acct)
      const summary = BENEFITS_TASKS.map(([n]) => {
        const d = details[n]
        return `${n}=${d ? d.summary : results[n] || '-'}[${d ? d.status : 'info'}]`
      }).join('；')
      console.log(`[平台账号] 网易云福利｜${acct.label}｜本账号汇总：${summary}`)
      // 只有真正执行过才落账本（force 也落，避免后续定时轮次重复）
      markRan(acct.id, acct.label, results, details)
      accounts.push({ id: acct.id, label: acct.label, results, details })
    } catch (e: any) {
      const reason = `执行异常：${e?.message || e}`
      console.log(`[平台账号] 网易云福利｜${acct.label}：${reason}`)
      accounts.push({ id: acct.id, label: acct.label, skipped: true, reason })
    }
  }
  console.log(`[平台账号] 网易云福利本轮结束：${accounts.filter(a => !a.skipped).length}/${accounts.length} 个账号执行；明细：${accounts.map(a => `${a.label}=${a.skipped ? (a.reason || '跳过') : Object.entries(a.details || {}).filter(([, d]) => d.status !== 'info' && d.status !== 'skip').map(([k, d]) => `${k}:${d.summary}`).join('/') || '已执行'}`).join(' ｜ ')}`)
  return { startedAt, accounts }
}

// ---------------- 调度（与概念版同一套 setTimeout 自调度模式） ----------------
let benefitsTimer: NodeJS.Timeout | null = null
let benefitsNextRunAt = 0

function nextDailyAt(startHour: number, now = Date.now()): number {
  const d = new Date(now)
  const at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), startHour, 0, 0, 0).getTime()
  // 已过今天的点就排明天（同一时刻严格排明天，避免 .finally 重排时立刻再跑）
  return at > now ? at : at + 24 * 60 * 60 * 1000
}

function scheduleNeteaseBenefits(): void {
  if (benefitsTimer) return
  const cfg = getNeteaseBenefitsConfig()
  if (!cfg.enabled) {
    benefitsNextRunAt = 0
    console.log('[平台账号] 网易云福利任务处于关闭状态（后台开启后会自动排程，无需重启）')
    return
  }
  const at = nextDailyAt(cfg.startHour) + Math.floor(Math.random() * cfg.startJitterMaxSeconds) * 1000
  benefitsNextRunAt = at
  const delay = Math.max(1000, at - Date.now())
  const timer = setTimeout(() => {
    benefitsTimer = null
    benefitsNextRunAt = 0
    void runNeteaseBenefits()
      .catch(e => console.log(`[平台账号] 网易云福利出错（忽略）：${e?.message || e}`))
      .finally(() => scheduleNeteaseBenefits())
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()
  benefitsTimer = timer

  const when = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  console.log(
    `[任务][网易云][benefits] ${JSON.stringify({ event: 'scheduled', startHour: cfg.startHour, jitterMaxSeconds: cfg.startJitterMaxSeconds, nextRun: when.toLocaleString('zh-CN', { hour12: false }), gap: `${cfg.gapMinSeconds}~${cfg.gapMaxSeconds}s` })}`,
  )
}

/** 启动网易云每日签到领奖 */
export function startNeteaseBenefits(): void {
  scheduleNeteaseBenefits()
}

/** 配置改动后重排定时器，不必重启进程 */
export function rescheduleNeteaseBenefits(): void {
  if (benefitsTimer) {
    clearTimeout(benefitsTimer)
    benefitsTimer = null
  }
  benefitsNextRunAt = 0
  scheduleNeteaseBenefits()
}

// ---------------- 手动「立即跑一次福利」（后台执行 + 前端轮询状态） ----------------
let manualBenefitsRunning = false
let manualBenefitsStartedAt = 0
let manualBenefitsFinishedAt = 0
let manualBenefitsCurrent = ''
let manualBenefitsHalted = ''
let manualBenefitsLastSummary = ''

export function getNeteaseBenefitsManualState() {
  return {
    running: manualBenefitsRunning,
    startedAt: manualBenefitsStartedAt,
    finishedAt: manualBenefitsFinishedAt,
    current: manualBenefitsCurrent,
    halted: manualBenefitsHalted || undefined,
    lastSummary: manualBenefitsLastSummary || undefined,
  }
}

/**
 * 手动跑一轮福利（忽略总开关与「今日已执行」去重，但仍尊重单账号「参与福利任务」开关）。
 * 后台跑：听歌得云贝每首等 30s，多账号最长十几分钟，不能挂在 HTTP 请求上等。
 */
export function startNeteaseBenefitsManual(): { started: boolean; running: boolean; message: string } {
  if (manualBenefitsRunning) {
    return { started: false, running: true, message: '上一轮福利任务还在进行中，完成后再点' }
  }
  manualBenefitsRunning = true
  manualBenefitsStartedAt = Date.now()
  manualBenefitsFinishedAt = 0
  manualBenefitsHalted = ''
  manualBenefitsCurrent = '准备执行…'
  manualBenefitsLastSummary = ''
  // 用账本 ranAt 标记本轮已处理的账号，逐个驱动以便界面能看到「当前正在跑哪个号」
  void (async () => {
    const cfg = getNeteaseBenefitsConfig()
    const list = store.getCookies('wy').sort((a, b) => Number(b.primary) - Number(a.primary))
    if (!list.length) {
      manualBenefitsHalted = '未配置网易云账号'
      return
    }
    const overrides = config()['musicAccount.netease.accountOverrides']
    let doneCount = 0
    const summaryParts: string[] = []
    for (let i = 0; i < list.length; i++) {
      const acct = list[i]
      manualBenefitsCurrent = `${acct.label}（${i + 1}/${list.length}）`
      const ov = overrides && typeof overrides === 'object' ? (overrides as Record<string, any>)[acct.id] : null
      if (ov && ov.benefitsEnabled === false) {
        summaryParts.push(`${acct.label}：已单独停用（跳过）`)
        continue
      }
      if (i > 0 && cfg.gapMaxSeconds > 0) {
        const gap = pickGapSeconds(cfg.gapMinSeconds, cfg.gapMaxSeconds)
        manualBenefitsCurrent = `等待 ${gap} 秒后执行 ${acct.label}`
        await sleep(gap * 1000)
      }
      manualBenefitsCurrent = `${acct.label}：签到/任务执行中…`
      try {
        const { results, details } = await runAccountBenefits(acct)
        markRan(acct.id, acct.label, results, details)
        doneCount++
        const failed = Object.values(details).filter(d => d.status === 'fail').length
        summaryParts.push(`${acct.label}${failed ? `（${failed} 项失败）` : '（已完成）'}`)
      } catch (e: any) {
        summaryParts.push(`${acct.label}（异常：${e?.message || e}）`)
      }
    }
    manualBenefitsLastSummary = summaryParts.join('；') || `本轮执行 ${doneCount} 个账号`
  })()
    .catch((e: any) => {
      manualBenefitsHalted = `出错：${e?.message || e}`
    })
    .finally(() => {
      manualBenefitsCurrent = ''
      manualBenefitsRunning = false
      manualBenefitsFinishedAt = Date.now()
      // 手动跑完也确保自动排程与当前开关一致
      rescheduleNeteaseBenefits()
    })

  return { started: true, running: true, message: '已在后台执行福利任务（账号错峰执行），进度与结果会直接更新在卡片上' }
}
