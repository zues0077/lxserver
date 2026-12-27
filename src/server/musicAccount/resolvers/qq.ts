/**
 * QQ音乐 —— 带账号 Cookie 取链
 *
 * 走 `music.vkey.GetVkey` 的 `UrlGetVkey`（经公用 `musicuPost` 纯 JSON POST），用 filename 指定音质档位，
 * 成功后把返回的 purl 拼到 `https://ws.stream.qqmusic.qq.com/` 前面。
 *
 * ⚠️ 必须记住的实测事实（2026-10-24 取链，2026-12-27 修正鉴权注释）：
 *
 * 1) **payload 里不能带真实 uin，鉴权完全靠 Cookie。**
 *    微信登录的 Cookie 里 uin 是 1152921504822229000 这种超出 JS 安全整数的数，
 *    一转 Number 就精度失真，整个请求被拒 `code=104009`（连免费歌都全灭）。
 *    实测 `comm.uin=0` + `param.uin=''` + Cookie 里带 qm_keyst：免费歌正常出链（HTTP 206），
 *    服务端还会把 filename 自动改写成歌曲真实的 media_mid。
 *
 * 2) **付费歌（pay_play=1）没有绿钻就是拿不到 purl**——midurlinfo 里 purl 为空串，
 *    这是权限问题不是代码问题，错误信息里要说清楚，让用户知道该换歌而不是去修 bug。
 *
 * 3) **「模块是否免 m1 签名」与「Cookie 是网页级还是 App 级」是两个独立维度**（旧注释把两者混为一谈，已更正）：
 *    - 免 m1 模块：UrlGetVkey（取链）、搜索、PlayRecentlyRead/Write（最近播放读写）、
 *      ListeningMusicReport（听歌行为上报）。这些模块走不带 s 的 `musicu.fcg` 纯 JSON 都不验 m1。
 *    - 仍需 m1 的模块：GetUserInfo 等用户信息/资产查询模块。网页 Cookie 报 500003；
 *      即便持有效 App `Q_H_L_` musickey，纯 JSON 不带 m1 也同样报 500003/860100001，并非网页 Cookie 专属现象。
 *    - Cookie 权限域：网页 `qm_keyst`（约 95 字符）调 UrlGetVkey 正常，调 App 资产类接口报 `code=1000`（无权限）；
 *      App `musickey`（`Q_H_L_` 前缀、约 159 字符）可读最近播放与上报。两类 Cookie 判定见 `../qqCookieKind.ts`。
 */

import { parseCookie, withTimeout, extFromUrl, withCookieRotation } from '../http'
import { musicuPost, QQ_WEB_UA } from '../qqMusicu'
import { classifyQqCookie } from '../qqCookieKind'
import type { AccountResolveResult, AccountInfo } from '../types'

const STREAM_PREFIX = 'https://ws.stream.qqmusic.qq.com/'

/** 音质档位：前缀 + 扩展名 + 对应 LX 音质标识 */
const QUALITY_TABLE: Array<{ prefix: string; ext: string; quality: string; vip: boolean }> = [
  { prefix: 'AI00', ext: 'flac', quality: 'master', vip: true },     // 臻品母带
  { prefix: 'Q001', ext: 'flac', quality: 'atmos_plus', vip: true }, // 臻品全景声
  { prefix: 'Q000', ext: 'flac', quality: 'atmos', vip: true },      // 臻品音质
  { prefix: 'F000', ext: 'flac', quality: 'flac', vip: true },       // SQ 无损
  { prefix: 'O801', ext: 'ogg', quality: '320k', vip: true },        // 640k ogg
  { prefix: 'M800', ext: 'mp3', quality: '320k', vip: false },       // 320k
  { prefix: 'M500', ext: 'mp3', quality: '128k', vip: false },       // 128k
]

function randomGuid(): string {
  return String(Math.floor(Math.random() * 9_000_000_000) + 1_000_000_000)
}

/** 从 Cookie 提取登录 uin；取不到按游客 0 处理 */
function uinOf(cookie: string): string {
  const map = parseCookie(cookie)
  // 浏览器里的 QQ uin 常带前缀 o（如 uin=o0123456789），接口只认纯数字，先剥掉再校验
  const raw = String(map['uin'] || map['musicuin'] || map['wxuin'] || '').trim().replace(/^[oO]/, '')
  if (/^\d+$/.test(raw)) return raw.replace(/^0+(?=\d)/, '') || '0'
  // 部分登录态只带 qm_keyst 等鉴权字段（无明文 uin）：按「有登录态」处理，
  // 实际权限由上游 vkey 判定；否则会把带 Cookie 的账号误判为游客。
  if (String(cookie || '').includes('qm_keyst')) return 'logged-in'
  return '0'
}

/**
 * 批量查询 vkey。filenames 与 songmids 一一对应，
 * 返回与 filenames 同序的 purl 数组（拿不到则为空串）。
 *
 * uin 一律传 0 / ''：鉴权只认 Cookie（见文件头说明），
 * 真实 uin（尤其微信登录的超长数字）放进去反而触发 104009 全灭。
 */
async function getVkey(songmids: string[], filenames: string[], cookie: string): Promise<string[]> {
  const resp = await musicuPost<any>('music.vkey.GetVkey', 'UrlGetVkey', {
    guid: randomGuid(),
    songmid: songmids,
    songtype: songmids.map(() => 0),
    uin: '',
    loginflag: 1,
    platform: '20',
    filename: filenames,
  }, { cookie, ua: QQ_WEB_UA, timeoutMs: 15000 })
  if (!resp.ok) {
    throw new Error(resp.message || `UrlGetVkey 返回异常（code=${resp.code} reqCode=${resp.reqCode}）`)
  }

  const list: any[] = resp.data?.midurlinfo || []
  // 按 filename 建索引，避免平台返回顺序与请求顺序不一致导致错配
  const byName = new Map<string, string>()
  for (const item of list) {
    if (item?.filename) byName.set(String(item.filename), String(item.purl || ''))
  }
  return filenames.map(f => byName.get(f) || '')
}

/**
 * VIP 探针：对一首确定收费的歌试取 vkey，拿到 purl 即账号有会员权益。
 *
 * 为什么不用 music.vipuser.vipUserInfo / GetUserInfo：这类用户信息模块要求 m1 签名，
 * 纯 JSON 不带 m1 时无论网页 qm_keyst 还是 App Q_H_L_ key 都回 code=500003 subcode=860100001
 * （并非「换 App Cookie 就能免签名」）。而 UrlGetVkey 免 m1，App 与网页 key 都能调。
 * 所以照咪咕 probeVip 的思路：不问「我的会员状态」，直接验证「权益本身」。
 *
 * 选曲：周杰伦《晴天》songmid=0039MnYb0qxYhV（多年稳定收费），
 * mediaMid=003Qui1q2u1Zho（2026-10-30 从聚合源返回的真实文件名 C400003Qui1q2u1Zho.m4a 反查）。
 * 返回：true=有会员权益；false=探针正常返回但拿不到（大概率非会员）；
 *       null=探针自身失败（网络/超时），不能下结论。
 */
const VIP_PROBE_SONGMID = '0039MnYb0qxYhV'
const VIP_PROBE_MEDIA_MID = '003Qui1q2u1Zho'

/**
 * 真实探测网页取链票是否被 QQ 认可（替代只看 Cookie 字段的「结构校验」）。
 *
 * 为什么必须看 reqCode / msg，不能只看有没有 purl：
 *   - 有效网页 Cookie：UrlGetVkey 返回 reqCode=0（即使非绿钻付费曲 purl 为空，midurlinfo 里也是版权 result 码）；
 *   - 失效网页 Cookie：返回 reqCode=1000、retcode=104009、msg 含 `invalidq`（和不带 Cookie 的游客一模一样）。
 * 之前只看「有 qm_keyst + 付费曲探针没出链接」就报 online，导致 Cookie 失效后面板依然显示「正常」。
 */
async function probeWebLogin(cookie: string): Promise<{
  state: 'online' | 'expired' | 'unknown'
  cookie: string
  changed: string[]
}> {
  try {
    const rot = await withCookieRotation(cookie, 'y.qq.com', async () => {
      return musicuPost<any>('music.vkey.GetVkey', 'UrlGetVkey', {
        guid: randomGuid(),
        songmid: [VIP_PROBE_SONGMID],
        songtype: [0],
        uin: '',
        loginflag: 1,
        platform: '20',
        filename: [`M500${VIP_PROBE_MEDIA_MID}.mp3`],
      }, { cookie, ua: QQ_WEB_UA, timeoutMs: 12000, comm: { ct: 24, cv: 0, platform: 'yqq' } })
    })
    const r = rot.result
    if (!r || !r.statusCode) return { state: 'unknown', cookie, changed: [] }
    const msg = String(r.data?.msg || r.message || '')
    if (r.reqCode === 0) {
      return { state: 'online', cookie: rot.cookie, changed: rot.changed }
    }
    if (/invalidq/i.test(msg) || r.reqCode === 1000 || Number(r.data?.retcode) === 104009) {
      return { state: 'expired', cookie, changed: [] }
    }
    // 其他非 0（如音质权限码 104009 出现在外层）结合是否有 invalidq 已判完；无 invalidq 的保守记未知不误杀
    return { state: 'unknown', cookie, changed: [] }
  } catch {
    return { state: 'unknown', cookie, changed: [] }
  }
}

async function probeVipByVkey(cookie: string): Promise<boolean | null> {
  const m = VIP_PROBE_MEDIA_MID
  const filenames = [`F000${m}${m}.flac`, `M800${m}${m}.mp3`, `M500${m}${m}.mp3`]
  const mids = filenames.map(() => VIP_PROBE_SONGMID)
  try {
    const purls = await withTimeout(getVkey(mids, filenames, cookie), 15000, 'QQ VIP 探针')
    return purls.some(p => !!p)
  } catch (e: any) {
    console.warn('[QQ] VIP 探针失败（不下结论）:', e?.message || e)
    return null
  }
}

export async function getAccountInfo(cookie: string): Promise<AccountInfo> {
  const map = parseCookie(cookie)
  const cls = classifyQqCookie(cookie)
  const uin = uinOf(cookie)
  const hasKey = !!(map['qm_keyst'] || map['musickey'] || map['wxrefresh_token'])
  if (cls.kind === 'unknown') {
    return { ok: false, message: 'Cookie 中未找到有效的 qm_keyst 或 musickey，无法确认是网页级还是 App 级凭证' }
  }
  if (uin === '0') {
    // App 级 Cookie 可能只有 musickey/authst，uin 字段名是 musicuin 或 wxuin；uinOf 已读 uin/wxuin
    const mu = String(map['musicuin'] || '').trim().replace(/^o/, '')
    if (!mu) return { ok: false, message: `Cookie（${cls.label}）中未找到 uin/musicuin，无法确认登录态` }
  }
  if (!hasKey) {
    return { ok: false, message: 'Cookie 缺少 qm_keyst / musickey，QQ音乐会按游客处理，付费与无损将取不到' }
  }
  const effectiveUin = uin !== '0' ? uin : String(map['musicuin'] || '')
  if (cls.kind === 'app') {
    return {
      ok: true,
      verified: 'structural',
      nickname: `QQ账号 ${effectiveUin}（App 票）`,
      message: `识别为${cls.label}（key ${cls.keyLength} 位，${cls.keyPrefix}…）：可用于 App 行为；取链请优先用网页 qm_keyst Cookie（本次只做结构校验）`,
    }
  }
  // 先验真实登录态（修「qm_keyst 已失效但面板仍显示正常」的误报）
  const login = await probeWebLogin(cookie)
  if (login.state === 'expired') {
    return {
      ok: false,
      verified: 'online',
      nickname: `QQ账号 ${effectiveUin}`,
      message: 'Cookie 已被平台拒绝（UrlGetVkey 返回 invalidq），登录态已失效，请重新扫码或更新 Cookie',
    }
  }
  if (login.state === 'unknown') {
    return {
      ok: true,
      verified: 'structural',
      nickname: `QQ账号 ${effectiveUin}`,
      message: `已识别为${cls.label}，但实时登录态探针未返回明确结果（可能网络抖动），会员状态以实际取链为准`,
    }
  }
  const ckForVip = login.cookie || cookie
  const probe = await probeVipByVkey(ckForVip)
  if (probe !== null) {
    return {
      ok: true,
      verified: 'online',
      isVip: probe,
      nickname: `QQ账号 ${effectiveUin}`,
      ...(ckForVip !== cookie ? { refreshedCookie: ckForVip } : {}),
      message: probe
        ? '已登录，会员权益有效（付费曲探针命中，可取 SQ/无损）'
        : '已登录，当前无会员权益（付费曲探针未命中）；以实际取链音质为准',
    }
  }
  return {
    ok: true,
    verified: 'structural',
    nickname: `QQ账号 ${effectiveUin}`,
    message: `已识别为${cls.label}，结构校验通过（uin + qm_keyst 均存在）；会员探针网络异常，会员状态以实际取链音质为准`,
  }
}

/**
 * QQ 网页取链票轻量保活（默认 48 小时一次、可在卡片手动设置，由 index.ts KEEPALIVE_PLAN 统一调度）：
 * 只发一个最轻量的网页 vkey 请求维持会话活跃并接住 Set-Cookie（若有），
 * 绝不调 QQLogin / OAuth 换票接口（不顶号、不触发 OAuth 风控）。
 */
export async function keepalive(cookie: string): Promise<{ renewed: boolean; cookie: string; online?: boolean }> {
  const cls = classifyQqCookie(cookie)
  if (cls.kind !== 'web') return { renewed: false, cookie }
  try {
    // 用普通网页搜索做轻量活跃心跳（不打 UrlGetVkey 取链模块，不碰任何登录/换票接口），并接住可能下发的 Set-Cookie
    const rot = await withCookieRotation(cookie, 'y.qq.com', () =>
      musicuPost('music.search.SearchCgiService', 'DoSearchForQQMusicDesktop', {
        num: 1, page: 1, query: 'a', search_type: 0,
      }, { cookie, ua: QQ_WEB_UA, timeoutMs: 10000, comm: { ct: 24, cv: 0, platform: 'yqq' } }),
    )
    const r = rot.result
    if (r.statusCode !== 200) return { renewed: false, cookie }
    if (r.reqCode === 0) return { renewed: rot.cookie !== cookie, cookie: rot.cookie, online: true }
    if (/invalidq|未登录|请先登录/i.test(String(r.message || '')) || r.reqCode === 1000) {
      return { renewed: false, cookie, online: false }
    }
    return { renewed: false, cookie }
  } catch {
    return { renewed: false, cookie }
  }
}

export async function resolve(songInfo: any, quality: string, cookie: string): Promise<AccountResolveResult> {
  const mid = String(songInfo?.songmid ?? songInfo?.meta?.songId ?? songInfo?.strMediaMid ?? '')
  if (!mid) return { ok: false, error: '歌曲缺少 QQ songmid，无法用账号取链' }
  // filename 要用 strMediaMid（文件资源的 media_mid），songmid 只是歌曲 id；
  // 没有 strMediaMid 时先拿 songmid 顶着，服务端会对免费歌自动改写成真实 media_mid
  const mediaMid = String(songInfo?.strMediaMid ?? songInfo?.meta?.mediaMid ?? mid) || mid

  // uin 只用作「是否带登录态」的判断，不再参与请求（见文件头说明）
  const uin = uinOf(cookie)
  if (uin === '0') {
    return { ok: false, error: 'Cookie 未包含登录 uin，请先重新抓取登录后的 Cookie' }
  }

  // 组装候选：从请求音质往下退，直到 128k
  const wanted = QUALITY_TABLE.findIndex(q => q.quality === quality)
  const chain = wanted >= 0 ? QUALITY_TABLE.slice(wanted) : QUALITY_TABLE.slice(5)
  if (!chain.length) return { ok: false, error: `不支持的音质：${quality}` }

  // 有声书章节的 strMediaMid 就是 songmid（不是音乐文件的 media_mid）；
  // M500<songmid>.mp3 是实测可用的档位，不能拼成 <mid><mid> 或 C400*.m4a
  const isAudiobook = !!songInfo?._qqAudiobookAlbumId
  const filenames = isAudiobook
    ? [`M500${mid}.mp3`]
    : chain.map(q => `${q.prefix}${mediaMid}${mediaMid}.${q.ext}`)
  const songmids = isAudiobook ? [mid] : chain.map(() => mid)

  let purls: string[] = []
  try {
    purls = await withTimeout(getVkey(songmids, filenames, cookie), 15000, 'QQ vkey 取链')
  } catch (e: any) {
    return { ok: false, error: `QQ 取链失败：${e.message}` }
  }

  for (let i = 0; i < filenames.length; i++) {
    if (!purls[i]) continue
    const url = STREAM_PREFIX + purls[i]
    const q = isAudiobook ? { quality: '128k', vip: false, prefix: 'M500' } : chain[i]
    return {
      ok: true,
      url,
      quality: q.quality,
      isVip: q.vip,
      via: `vkey:${q.prefix}`,
      ext: extFromUrl(url) || (isAudiobook ? 'mp3' : chain[i].ext),
    }
  }

  return { ok: false, error: 'QQ 未返回可用链接：该曲多为付费/版权受限曲目（当前账号无绿钻权益拿不到），或 Cookie 已过期' }
}
