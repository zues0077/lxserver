/**
 * 酷狗标准版（kg）—— 免听积分档位领奖（freemode H5 battle_pass_level）。
 *
 * 归档资料：D:\Deva\Deva\Agents\xiaomajiang\平板摸排五平台资料存档\02_酷狗音乐\
 *   - 免听抓包报告_20270101.md / freemode_key_hits_20270101.json
 *   - 免听h5_act_claim签名还原与协议摸排_20270101.md
 *
 * 签名三件套（两笔 h5_act_claim 抓包 100% 对拍，真账号重放已验）：
 *   1. URL signature = md5(SALT + sorted(k=v) + body原文 + SALT)，SALT=OIlwieks28dk2k092lksi2UIkp
 *   2. body auth_sign = md5(kugouid + req_id + "@Tp4eVroZBRU")（H5 JS chunk1-64db：F() / Ue()）
 *   3. req_id = UUID v4，与 auth_sign 强绑定
 *
 * 端点（经 gateway.kugou.com 代理 freemode.kugou.com）：
 *   - /freemode/major/frm/v1/h5_act_list         只读：积分/等级/可领档位
 *   - /freemode/major/frm/v1/battle_pass_revenue 只读：积分与领奖流水
 *   - /freemode/major/frm/v2/h5_act_claim        写：按 receive_level 领免费听时长
 */

import crypto from 'crypto'
import { request } from '../http'

const SIGN_SALT = 'OIlwieks28dk2k092lksi2UIkp'
const AUTH_SIGN_SALT = '@Tp4eVroZBRU'
const Q36 = '3ab66fbe83f07cf3a8dadef110001821ac1d'
const APP_ID = 1005
const CLIENT_VER = 20949
const GATEWAY = 'https://gateway.kugou.com'
const H5_UA = 'Android14-AndroidPhone-20949-18-0-KGFelxoWebFragment#128747719/958959317/574976954/661004247/939954335-freemode-wifi'
const LIST_UA = 'Android14-AndroidPhone-20949-18-0-VIPInfoIndependFragment#128747719/958959317/661004247/574976954-mobileCallProtocol-wifi'
const LIST_CONTENT_TYPE = 'text/plain;charset=UTF-8'
const THASH_CLAIM = '1d2a12e'
const THASH_LIST = '5568744'
const RF_CLAIM = 'FE8B7097D7C5A712F9A3DF679A652782'
const RF_LIST = 'FED50A149325A6F7F9A3DF679A652782'

function md5(s: string): string {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex')
}

function uuidV4(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = 16 * Math.random() | 0
    return (c === 'x' ? r : (3 & r | 8)).toString(16)
  })
}

export function kgH5AuthSign(kugouid: number | string, reqId: string): string {
  return md5(`${kugouid}${reqId}${AUTH_SIGN_SALT}`)
}

export function kgH5UrlSignature(params: Record<string, string | number>, bodyStr: string, salt: string = SIGN_SALT): string {
  const digest = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('')
  return md5(`${salt}${digest}${bodyStr}${salt}`)
}

interface Creds { token: string; userid: string; mid: string; dfid: string }

function extractCreds(cookie: string): Creds {
  const raw: Record<string, string> = {}
  for (const part of String(cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const k = part.slice(0, i).trim()
    const v = part.slice(i + 1).trim()
    if (k) raw[k] = v
  }
  return {
    token: String(raw.token || '').trim(),
    userid: String(raw.userid || raw.KugooID || '').trim(),
    mid: String(raw.mid || raw.KUGOU_API_MID || '').trim(),
    dfid: String(raw.dfid || '-').trim() || '-',
  }
}

/** 与抓包一致的 H5 设备指纹骨架；设备字段不参与签名，但保留真机形态 */
function h5DeviceBody(creds: Creds, reqId: string, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    kugouid: Number(creds.userid) || 0,
    plat: 0,
    operator: 7,
    networktype: 2,
    tags: {},
    vip_type: 0,
    m_type: 0,
    vip_user_type: 0,
    device: {
      phonebrand: 'Android',
      sysmodel: 'FriendlyELEC%20RK3568',
      osversion: '14',
      width: 1920,
      height: 990,
      screen: 'pad',
    },
    req_id: reqId,
    is_login: 1,
    area_id: '01',
    ...extra,
  }
}

async function h5Post(
  path: string,
  creds: Creds,
  bodyObj: Record<string, unknown>,
  opts: { ua: string; thash: string; rf: string; clienttime?: number; uuid?: string; withSign?: boolean; contentType?: string },
): Promise<any> {
  const bodyStr = JSON.stringify(bodyObj)
  const clienttime = opts.clienttime ?? Math.floor(Date.now() / 1000)
  const params: Record<string, string | number> = {
    dfid: creds.dfid,
    q36: Q36,
    appid: APP_ID,
    mid: creds.mid,
    clientver: CLIENT_VER,
    clienttime,
    uuid: opts.uuid || '-',
    token: creds.token,
  }
  if (opts.withSign) params.signature = kgH5UrlSignature(params, bodyStr)
  const qs = Object.keys(params).map(k => `${k}=${params[k]}`).join('&')
  const headers: Record<string, string> = {
    'User-Agent': opts.ua,
    'Content-Type': opts.contentType || 'application/json; charset=utf-8',
    'KG-THash': opts.thash,
    'KG-RC': '1',
    'KG-FAKE': creds.userid,
    'KG-FAKE-TYPE': '0,0',
    'KG-FAKE-SUBTYPE': '0,0,0',
    'KG-RF': opts.rf,
    'KG-RFB': '0',
  }
  const resp = await request(`${GATEWAY}${path}?${qs}`, { method: 'post', headers, body: bodyStr, timeout: 15000 })
  return resp.body || {}
}

export interface KugouH5LevelBox {
  level: number
  rewardType: number
  rewardId: number
  count: number
  receiveStatus: number
}

export interface KugouH5ActList {
  ok: boolean
  areaId?: string
  havePoints?: number
  levelConfig?: Array<{ level: number; point: number }>
  commonBox?: KugouH5LevelBox[]
  adVipBox?: KugouH5LevelBox[]
  /** battle_pass_task 明细（供执行器回读听歌计次；2026-12-31 补） */
  tasks?: Array<{ taskType: number; points: number; totalCount: number; doneCount: number }>
  errorCode?: number
  message?: string
}

/** 只读：h5_act_list 取积分/等级/可领档位 */
export async function fetchKugouH5ActList(cookie: string): Promise<KugouH5ActList> {
  const c = extractCreds(cookie)
  if (!c.token || !c.userid || !c.mid) return { ok: false, message: '未配置酷狗标准版 App token' }
  const reqId = uuidV4()
  const body = {
    kugouid: Number(c.userid) || 0,
    plat: 0,
    vip_type: 0,
    m_type: 0,
    req_id: reqId,
    area_id: '01',
    mods: ['battle_pass_level', 'battle_pass_task'],
  }
  const res = await h5Post('/freemode/major/frm/v1/h5_act_list', c, body, {
    ua: LIST_UA, thash: THASH_LIST, rf: RF_LIST, withSign: true, contentType: LIST_CONTENT_TYPE,
  })
  const errcode = Number(res?.errcode ?? res?.error_code ?? 0)
  const d = res?.data || {}
  const bpl = d.battle_pass_level || {}
  const bpt = d.battle_pass_task || {}
  const tasks = Array.isArray(bpt.task_list)
    ? bpt.task_list.map((x: any) => ({
        taskType: Number(x.task_type) || 0,
        points: Number(x.points) || 0,
        totalCount: Number(x.total_count) || 0,
        doneCount: Number(x.done_count) || 0,
      }))
    : undefined
  const mapBox = (arr: any[]): KugouH5LevelBox[] => (Array.isArray(arr) ? arr : []).map((x: any) => ({
    level: Number(x.level) || 0,
    rewardType: Number(x.reward_type) || 0,
    rewardId: Number(x.reward_id) || 0,
    count: Number(x.count) || 0,
    receiveStatus: Number(x.receive_status) || 0,
  }))
  return {
    ok: errcode === 0 && Number(res?.status) === 1,
    areaId: d.area_id,
    havePoints: bpl.level_info ? Number(bpl.level_info.have_points) : undefined,
    levelConfig: Array.isArray(bpl.level_info?.level_config)
      ? bpl.level_info.level_config.map((x: any) => ({ level: Number(x.level) || 0, point: Number(x.point) || 0 }))
      : undefined,
    commonBox: mapBox(bpl.common_box),
    adVipBox: mapBox(bpl.ad_vip_box),
    tasks,
    errorCode: errcode,
    message: String(res?.errmsg || ''),
  }
}

export interface KugouH5ClaimResult {
  ok: boolean
  level?: number
  rewardId?: number
  orderId?: string
  errorCode?: number
  message?: string
}

/**
 * 写：按 receive_level 领取 battle_pass_level 档位奖励。
 * 调用方必须先通过 fetchKugouH5ActList 确认 receive_status=0 且积分已达标。
 * receive_level=1 → reward_id=10（10分钟）；receive_level=2 → reward_id=5（1小时）。
 */
export async function claimKugouH5ActLevel(cookie: string, level: number): Promise<KugouH5ClaimResult> {
  const c = extractCreds(cookie)
  if (!c.token || !c.userid || !c.mid) return { ok: false, message: '未配置酷狗标准版 App token' }
  const reqId = uuidV4()
  const body = h5DeviceBody(c, reqId, {
    mod: 'battle_pass_level',
    uni_token: '',
    para: { receive_level: level, receive_type: 1 },
  })
  body.auth_sign = kgH5AuthSign(c.userid, reqId)
  console.log(`[平台账号][酷狗标准版][h5_act_claim] level=${level} kugouid=${c.userid} req_id=${reqId} auth_sign=${body.auth_sign}`)
  const res = await h5Post('/freemode/major/frm/v2/h5_act_claim', c, body, { ua: H5_UA, thash: THASH_CLAIM, rf: RF_CLAIM, withSign: true })
  const errcode = Number(res?.errcode ?? res?.error_code ?? 0)
  const box = res?.data?.battle_pass_level?.box_result?.[0]
  const ok = errcode === 0 && Number(res?.status) === 1
  console.log(`[平台账号][酷狗标准版][h5_act_claim] 响应 errcode=${errcode} status=${res?.status} order_id=${res?.data?.order_id || '-'} reward_id=${box?.reward_id ?? '-'} message=${res?.errmsg || '-'}`)
  return {
    ok,
    level,
    rewardId: box ? Number(box.reward_id) : undefined,
    orderId: res?.data?.order_id ? String(res.data.order_id) : undefined,
    errorCode: errcode,
    message: String(res?.errmsg || ''),
  }
}
