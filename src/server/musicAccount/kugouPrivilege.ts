/**
 * 酷狗权益 / 取链失败归因统一映射（G2-2）
 *
 * 依据：`tracker/v5/url` 的 `priv_status`/`fail_process`/`tracker_through` 与
 * `get_res_privilege/lite` 的 `privilege`/`pay_type`/`status`/`fail_process` 属于同一套
 * 酷狗权益语义。前端/服务端共用这一张表，避免两套解析漂移。
 *
 * 结构化错误码（与 /api/music/url 的 audiobookReason 对齐）：
 *   - HQ_VIP_ONLY：请求高码率但账号权益不足，降档到 128k 可播
 *   - PREVIEW_ONLY：仅试听片段
 *   - VIP_REQUIRED：需会员/购买
 *   - UNAVAILABLE：版权/下架/无资源
 *   - BAD_PARAMS：参数或签名错误（服务端问题，不标账号）
 *   - CDN_SWITCH：有地址但需换 CDN 重试（可恢复）
 */

export type KugouReasonCode =
  | 'HQ_VIP_ONLY'
  | 'PREVIEW_ONLY'
  | 'VIP_REQUIRED'
  | 'UNAVAILABLE'
  | 'BAD_PARAMS'
  | 'CDN_SWITCH'

const FAIL_PROCESS_RANK: Record<string, number> = {
  buy: 3,
  pkg: 3,
  vip: 2,
  preview: 1,
  auth: 1,
}

/**
 * 从酷狗权益响应行提取结构化原因（只读纯函数，不发上游请求）。
 * @param row `get_res_privilege/lite` 的 data[] 单项，或 `tracker/v5/url` 的原样 body
 * @param quality 请求的档位（如 '320'/'flac'/'128'），用于区分 HQ_VIP_ONLY 与 VIP_REQUIRED
 */
export function classifyKugouPrivilege(row: any, quality?: string | number): KugouReasonCode | null {
  if (!row || typeof row !== 'object') return null
  const fail = Array.isArray(row.fail_process)
    ? row.fail_process.map((x: any) => String(x || '').toLowerCase())
    : []
  const priv = Number(row.priv_status ?? row.privilege)
  const payType = Number(row.pay_type)
  const status = Number(row.status ?? row.error_code ?? row.errcode)
  const wantsHq = !quality || !/^(128|128k)$/i.test(String(quality))

  // 明确试听态优先
  if (fail.includes('preview') || row.preview === 1 || row.is_preview === 1) return 'PREVIEW_ONLY'
  // 参数/签名错误先于权限问题，避免把服务端错误误报成账号失效
  if (status === 20006 || status === 20010 || status === 20017 || status === 20028) return 'BAD_PARAMS'
  // 付费/会员档
  if (fail.includes('buy') || fail.includes('pkg') || fail.includes('vip') || payType > 0 || priv === 0) {
    return wantsHq ? 'HQ_VIP_ONLY' : 'VIP_REQUIRED'
  }
  // 显式权限失败且无更具体信息
  if (status === 2 || fail.length) return wantsHq ? 'HQ_VIP_ONLY' : 'VIP_REQUIRED'
  // tracker 返回多组 CDN URL 时无需报错；由调用方在取链失败时按 CDN_SWITCH 重试
  if (Array.isArray(row.url) && row.url.length > 1) return 'CDN_SWITCH'
  return null
}

/** 按 fail_process 严重度排序，供日志/提示挑主因 */
export function primaryFailProcess(row: any): string {
  const fail = Array.isArray(row?.fail_process)
    ? row.fail_process.map((x: any) => String(x || '').toLowerCase())
    : []
  return fail.sort((a: string, b: string) => (FAIL_PROCESS_RANK[b] || 0) - (FAIL_PROCESS_RANK[a] || 0))[0] || ''
}

/** 把酷狗原因码映射为项目统一结构化错误码 */
export function toAudiobookReason(code: KugouReasonCode | null): 'VIP_REQUIRED' | 'UNAVAILABLE' | '' {
  if (code === 'HQ_VIP_ONLY' || code === 'VIP_REQUIRED' || code === 'PREVIEW_ONLY') return 'VIP_REQUIRED'
  if (code === 'UNAVAILABLE' || code === 'BAD_PARAMS') return 'UNAVAILABLE'
  return ''
}

/** 从 tracker/v5/url 响应里挑出可用的 CDN URL 列表（供故障切换） */
export function pickKugouCdnUrls(body: any): string[] {
  const raw = body?.url || body?.data?.url
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  return list.filter((u: any): u is string => typeof u === 'string' && /^https?:\/\//i.test(u))
}
