/**
 * QQ 音乐 musicu.fcg 纯 JSON POST 公用工具（A2）
 *
 * 走不带 s 的 https://u.y.qq.com/cgi-bin/musicu.fcg（带 s 的 musics.fcg 强制 m1 签名，纯 JSON 回 code:2000）。
 * 统一 UA、comm、超时与返回码解析，供取链（resolvers/qq.ts）与听歌上报（qqListeningReport.ts）复用。
 *
 * 注意：
 *   - `module/method` 的「是否免 m1」由上游模块决定，与 Cookie 是网页级还是 App 级无关（见 qqCookieKind.ts）。
 *   - 业务上还要防「假成功」：例如 DoSearchForQQMusicDesktop 纯 JSON 回 code:0 但歌曲列表为空；
 *     ReportPlayRecentlyInfo 参数不对时回 ret:0 但 timeList 为空。调用方必须检查 data 内容，不能只看 code:0。
 *   - 本工具只做通用传输层解析（HTTP 状态码 + 外层 code + req_0.code / ret），不替业务判断列表是否为空。
 */

import { request, withTimeout } from './http'

export const QQ_MUSICU_URL = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
export const QQ_WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
export const QQ_APP_UA = 'QQMusic 21.0.7.8(Android 9) 7898'

export interface MusicuPostOptions {
  /** comm 覆盖字段（默认 comm.uin=0、platform=yqq.json，与取链口径一致；App 调用可传 { ct:11, cv:21000708 }） */
  comm?: Record<string, unknown>
  /** 请求头 Cookie（App 级请带 musickey/authst/musicuin，网页级带 qm_keyst 等） */
  cookie?: string
  /** 自定义 User-Agent，默认 QQ_WEB_UA（网页取链）；App 行为调用传 QQ_APP_UA */
  ua?: string
  referer?: string
  timeoutMs?: number
}

export interface MusicuPostResult<T = any> {
  /** HTTP 200、外层 code===0 且 req_0 业务 code/ret 为 0（或缺省） */
  ok: boolean
  /** HTTP 状态码 */
  statusCode: number
  /** musicu 外层 code（如 500001、2000） */
  code: number
  /** req_0.code（如 1000、405、500003、104400） */
  reqCode: number
  /** req_0.data.ret（部分资产写入接口用 ret 而非 code，如 ReportPlayRecentlyInfo） */
  ret?: number
  /** req_0.data */
  data?: T
  /** 错误信息（req_0.message / req_0.errmsg / req_0.data.errmsg） */
  message?: string
  /** 原始 body（调试/特殊解析用） */
  raw?: any
}

const DEFAULT_COMM: Record<string, unknown> = {
  cv: 4747474,
  ct: 24,
  format: 'json',
  inCharset: 'utf-8',
  outCharset: 'utf-8',
  notice: 0,
  platform: 'yqq.json',
  needNewCode: 1,
  uin: 0,
}

export async function musicuPost<T = any>(
  module: string,
  method: string,
  param: Record<string, any>,
  opts: MusicuPostOptions = {},
): Promise<MusicuPostResult<T>> {
  const timeoutMs = opts.timeoutMs ?? 12000
  const payload = {
    comm: { ...DEFAULT_COMM, ...(opts.comm || {}) },
    req_0: { module, method, param },
  }
  const headers: Record<string, string> = {
    'User-Agent': opts.ua || QQ_WEB_UA,
    Referer: opts.referer || 'https://y.qq.com/',
    'Content-Type': 'application/json',
  }
  if (opts.cookie) headers.Cookie = opts.cookie

  try {
    const resp = await withTimeout(
      request(QQ_MUSICU_URL, { method: 'post', headers, json: payload, timeout: timeoutMs }),
      timeoutMs,
      `QQ musicu ${module}.${method}`,
    )
    const body: any = resp.body
    const req0: any = body?.req_0 || {}
    const code = Number(body?.code ?? -1)
    const reqCode = Number(req0?.code ?? 0)
    const ret = req0?.data?.ret !== undefined ? Number(req0.data.ret) : undefined
    const msg = req0?.message || req0?.errmsg || req0?.data?.errmsg || (body?.message as string) || ''
    // 资产类接口（如 ReportPlayRecentlyInfo）req_0.code 恒 0，真正成败看 data.ret
    const ok = resp.statusCode === 200 && code === 0 && reqCode === 0 && (ret === undefined || ret === 0)
    return {
      ok,
      statusCode: resp.statusCode,
      code,
      reqCode,
      ...(ret !== undefined ? { ret } : {}),
      data: req0?.data as T,
      ...(ok ? {} : { message: msg || `HTTP ${resp.statusCode} code=${code} reqCode=${reqCode}${ret !== undefined ? ` ret=${ret}` : ''}` }),
      raw: body,
    }
  } catch (e: any) {
    return { ok: false, statusCode: 0, code: -1, reqCode: -1, message: e?.message || String(e) }
  }
}
