/**
 * 酷狗受限补充提示（旁路，只读，不进主链）
 *
 * 离线对拍（2026-12-29，9/9 逐字节命中）：
 *   - 概念版 appid=3116 / biz_sub_type=concept → 盐 LnT6xpN3khm36zse0QzvmgTZ3waWdRSA（5/5）
 *   - 标准版 appid=1005 / activity_name + mac + show_second_level_trial → 盐 OIlwieks28dk2k092lksi2UIkp（4/4）
 *   - 公式：signature = md5(SALT + 排序"k=v"无分隔拼接 + SALT)
 *   - URL：GET https://kugouitg.kugou.com/v1/sound_quality/trial/list_v2?...
 *
 * get_remain_quota 需 KG-THash / KG-RF 动态头，9 份样本均未复现 → 显式 throw 禁用，不接主链。
 */
import crypto from 'crypto'
import { request } from './http'

const GATEWAY = 'https://kugouitg.kugou.com'
const SALT_CONCEPT = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA'
const SALT_STD = 'OIlwieks28dk2k092lksi2UIkp'
const UA_CONCEPT = 'Android9-1070-11640-201-0-mediastore-wifi'
const UA_STD = 'Android9-AndroidPhone-22009-46-0-HistoryUploadProtocol-wifi'

function md5(s: string): string {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex')
}

function parseCookie(cookie: string): Record<string, string> {
  const raw: Record<string, string> = {}
  for (const part of String(cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const k = part.slice(0, i).trim()
    const v = part.slice(i + 1).trim()
    if (k) raw[k] = v
  }
  return raw
}

function signParams(params: Record<string, string | number>, salt: string): string {
  const digest = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('')
  return md5(`${salt}${digest}${salt}`)
}

/** 构造已对拍的 trial/list_v2 请求 URL；可选固定 clienttime 供单测逐字节对拍，缺必要凭据返回 null */
export function buildKugouTrialUrl(cookie: string, _timeoutMs = 3000, fixedClienttime?: number): { url: string; ua: string } | null {
  const raw = parseCookie(cookie)
  const token = String(raw.token || '').trim()
  const userid = String(raw.userid || raw.KugooID || '').trim()
  const mid = String(raw.mid || raw.KUGOU_API_MID || '').trim()
  const dfid = String(raw.dfid || '-').trim() || '-'
  if (!token || !userid || !mid) return null

  const base = {
    clienttime: fixedClienttime ?? Math.floor(Date.now() / 1000),
    source: 0,
    uuid: '-',
    userid,
    token,
    dfid,
    mid,
  }
  // 标准版样本带 mac / activity_name / show_second_level_trial；缺 mac 则不构造标准版参数
  const mac = String(raw.mac || '').trim()
  if (mac) {
    const params: Record<string, string | number> = {
      ...base,
      activity_name: 'sp1099x',
      mac,
      appid: 1005,
      clientver: 22009,
      show_second_level_trial: 1,
    }
    const signature = signParams(params, SALT_STD)
    const qs = Object.keys(params).map(k => `${k}=${params[k]}`).join('&') + `&signature=${signature}`
    return { url: `${GATEWAY}/v1/sound_quality/trial/list_v2?${qs}`, ua: UA_STD }
  }
  // 概念版参数集（5/5 对拍），仅当明确是概念版凭据时使用
  if (raw.appid === '3116' || raw.clientver === '11640' || raw.kglite === '1') {
    const params: Record<string, string | number> = {
      ...base,
      biz_sub_type: 'concept',
      appid: 3116,
      clientver: 11640,
    }
    const signature = signParams(params, SALT_CONCEPT)
    const qs = Object.keys(params).map(k => `${k}=${params[k]}`).join('&') + `&signature=${signature}`
    return { url: `${GATEWAY}/v1/sound_quality/trial/list_v2?${qs}`, ua: UA_CONCEPT }
  }
  return null
}

/** 只读查可试听权益，返回提示文案；任何异常静默，绝不阻塞取链 */
export async function fetchKugouTrialHint(cookie: string, timeoutMs = 3000): Promise<string> {
  const built = buildKugouTrialUrl(cookie, timeoutMs)
  if (!built) return ''
  try {
    const resp = await request(built.url, {
      headers: { 'User-Agent': built.ua, 'KG-Rec': '1', 'KG-RC': '1' },
      timeout: timeoutMs,
    })
    const b: any = resp.body || {}
    const list = Array.isArray(b?.data?.trial_list) ? b.data.trial_list : []
    if (!list.length) return ''
    const secs = list
      .map((x: any) => Number(x?.trial_valid_seconds) || 0)
      .filter((n: number) => n > 0)
    if (!secs.length) return ''
    const maxSec = Math.max(...secs)
    return `可用试听权益 ${Math.round(maxSec / 3600)}h（${list.length} 档）`
  } catch {
    return ''
  }
}

/** get_remain_quota 动态头 KG-THash / KG-RF 未逐字节对拍，显式禁用 */
export function fetchKugouRemainQuota(): never {
  throw new Error('未对拍通过的酷狗受限查询，禁用：get_remain_quota 需 KG-THash / KG-RF 动态头')
}
