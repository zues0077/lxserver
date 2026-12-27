/**
 * 有声书真实分类树 / 书单（2026-12-23 平板登录态抓包 + 匿名复测落盘）。
 *
 * 与旧的「分类=关键词搜索」不同，这里直接对接各平台 App 的分类/榜单接口，
 * 只收匿名实测 200 的接口（依据 E:/AI/Deva/lxserver/平板已登录App接口资料库-有声书分类.md）：
 *   - 酷我：GET https://www.kuwo.cn/openapi/v1/radio/classify/getRadioInfo?type=tiaopinE...
 *     → 7 大类 87 子类，带 classifyId/categoryId；书单以多页关键词搜索（过滤 startype='专辑'）为主、
 *     原生精选 /openapi/v1/tingshu/feedData/dataListByTab?id=<classifyId>&tabId=all 中 route.type='album' 项兜底。
 *     2026-12-26 平板抓包：热门分类「播客」(id=41) 与音乐娱乐下「播客」(id=197) 是同一个 H5 聚合页
 *     （vip1.kuwo.cn/vip_html/digitalArea/02/22/60222.html），无 classifyId；参照网易云做法在酷我树
 *     末尾补「播客」分类节点，用匿名 r.s 关键词搜索聚合真实播客专辑（不进有声书题材分类）。
 *   - 咪咕：无独立九宫格，GET /bmw/page-info/v2.0?pageId=6a4b387ffda9f1204bf8e1fb
 *     + POST /bmw/page-datasource/v3.0 → 榜单/频道运营位书单（真实书籍）
 *   - QQ：从 M-Encoding:m1 请求体解出 module/method 后改投明文通道
 *     POST https://t.y.qq.com/cgi-bin/musicu.fcg，music.recommend.SearchClassHubSrv.GetClassDetail
 *     → Shelfs[]/v_card[]，type=400,jumptype=10025 为有声书专辑
 *   - 网易云：/api/voice/category/tag/navigation?fromRN=1 与分类书单接口；
 *     分类树唯一必需头是 x-music-u（=cookie MUSIC_U），书单匿名可用。
 *     从平台账号 wy Cookie 提取，无账号时降级不显示，不写日志、不缓存凭据。
 *     注意：本接口是平板 RN 分类接口，与「网易云自动听歌/刷等级」是两套链路——
 *     听歌 weblog 上报另需 UA/os=osx + 13 字段设备指纹（见 neteaseListening.ts），不可混用。
 */
import type { Audiobook } from './index'
import { biliCatalog, biliShelf, cleanText } from './index'
import * as audiobookStats from './stats'
import * as abThrottle from './throttle'
// musicAccount 在 server 运行时由全局注入，动态 require 避免 ESM 初始化顺序问题
// eslint-disable-next-line @typescript-eslint/no-var-requires
const musicAccount = require('../musicAccount')
function wyParseCookie(cookie: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of String(cookie || '').split(/[;,]/)) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    if (k) out[k] = part.slice(idx + 1).trim()
  }
  return out
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36'
const KW_API = 'https://www.kuwo.cn'
const MG_API = 'https://app.c.nf.migu.cn'
const QQ_API = 'https://t.y.qq.com/cgi-bin/musicu.fcg'
const WY_API = 'https://interface3.music.163.com'
const WY_PODCAST_CATEGORY_API = `${WY_API}/api/dj/radio/category/list?fromRN=1`
const MG_PAGE_ID = '6a4b387ffda9f1204bf8e1fb'
const QQ_COMM = {
  cv: 4747474, ct: 24, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8',
  notice: 0, platform: 'yqq.json', needNewCode: 1, uin: 0,
}

export type ContentKind = 'audiobook' | 'xiangsheng' | 'opera' | 'radio-drama' | 'podcast' | 'music-news' | 'unknown'

export interface CatalogNode {
  id: string
  name: string
  /** 平台原生分类 ID，便于下钻 */
  nativeId?: string
  /** 按题材归入的分组（QQ 35 节点；非官方「全部分类」映射） */
  group?: string
  /** D5/D6：产品内容边界元数据（非上游权威字段，用于展示与黑白名单） */
  contentKind?: ContentKind
  /** D5/D6：节点被排除的内容边界原因（审计用） */
  blockReason?: string
  /** 网易云双树分支：听书真实分类 / 播客分类（前端二级切换） */
  branch?: 'book' | 'podcast'
  children?: CatalogNode[]
}

/**
 * D5/D6 内容边界策略（产品口径，推荐拍板）：
 * - 白名单：有声书 / 相声 / 戏曲 / 广播剧；
 * - 排除：播客（归 #view-radio，不进有声书）、音乐榜单解读；
 * - 已确认错配/薄节点：下线或改名，原因码可审计；
 * - unknown 默认允许（不误杀酷我/咪咕新运营位）但打日志、不承诺内容类型。
 */
export const ALLOW_KINDS: ContentKind[] = ['audiobook', 'xiangsheng', 'opera', 'radio-drama', 'unknown']
export const EXCLUDE_KINDS: ContentKind[] = ['podcast', 'music-news']
export const NODE_POLICY: Record<string, { contentKind?: ContentKind; blockReason?: string; rename?: string }> = {
  // 注：kw:1217(相声)/kw:1219(评书) 早年因旧接口误用被误标 zero-chapters，2026-12-26 实测均为上百集真实专辑，已解封
  // kw:1548(玄幻奇幻)：2026-12-26 平板真机 /v2/api/search/filter/kw/albums?classifyId=1548&categoryId=2 返回 total=37764 真实有声书；
  //   旧 thin-or-misnamed 是关键词搜索路径的产物，解除屏蔽。kw:42 同步解除，避免误杀真实分类。
  'kw:1548': { contentKind: 'audiobook' },
  'kw:42': { contentKind: 'audiobook', rename: '听书焦点' },
  'qq:168': { contentKind: 'podcast', blockReason: 'podcast-not-in-audiobook' },
  'qq:70': { contentKind: 'podcast', blockReason: 'podcast-not-in-audiobook' },
  'qq:51': { contentKind: 'music-news', blockReason: 'music-news' },
  'qq:166': { contentKind: 'opera' },
  'qq:135': { contentKind: 'radio-drama' },
  'qq:109': { contentKind: 'xiangsheng' },
  'qq:188': { contentKind: 'xiangsheng' },
  'qq:192': { contentKind: 'audiobook' },
}
function applyNodePolicy(node: CatalogNode): CatalogNode {
  const pol = NODE_POLICY[node.id]
  if (!pol) return node
  return {
    ...node,
    name: pol.rename || node.name,
    contentKind: pol.contentKind || node.contentKind,
    blockReason: pol.blockReason,
  }
}
// G5-1：contentKind 在代码层执行内容边界（有声书 ≠ 播客/音乐专辑/歌单）；
// EXCLUDE_KINDS 只作用于 QQ 节点，独立播客树（wy:podcast/wypod:、kw:podcast）按 branch 放行。
function isNodeAllowed(node: CatalogNode): boolean {
  if (node.blockReason) return false
  if (node.branch === 'podcast') return true
  const kind = NODE_POLICY[node.id]?.contentKind || node.contentKind
  if (kind && EXCLUDE_KINDS.includes(kind) && node.id.startsWith('qq:')) return false
  return true
}
export interface CatalogPlatform { source: string; name: string; nodes: CatalogNode[] }
export interface CatalogShelf { title: string; books: Audiobook[] }

async function getJson(url: string, init?: RequestInit, timeoutMs = 12000): Promise<any> {
  const resp = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
  return resp.json()
}

// ---------------- 酷我 ----------------
const KW_HEADERS = { 'User-Agent': UA, Referer: 'https://www.kuwo.cn/' }

export async function kwCatalog(): Promise<CatalogNode[]> {
  const url = `${KW_API}/openapi/v1/radio/classify/getRadioInfo?kweexVersion=1.3.4&feiyan=1&apiv=3&type=tiaopinE&f=web`
  const data = await getJson(url, { headers: KW_HEADERS })
  const roots = (data?.data?.child || []).find((x: any) => x.type === 'all_radio_classify')?.child || []
  // 内容边界黑名单（维持 D5/D6 策略节点过滤；2026-12-26 平板实测解封 1548 玄幻奇幻 / 42 都市传说）
  const BLOCKED_KW: string[] = []
  const blocked = (n: CatalogNode): boolean => BLOCKED_KW.includes(n.nativeId || '') || !!NODE_POLICY[n.id]?.blockReason
  const list = roots.map((g: any) => {
    const p = g?.route?.params?.url?.params || {}
    return applyNodePolicy({
      id: `kw:${p.categoryId || ''}`,
      name: String(g.name || g.lable || ''),
      nativeId: p.categoryId ? String(p.categoryId) : undefined,
      children: [
        // 注意：父分组 categoryId（如 2）不是书单分类 classifyId，塞「全部」会导致点进去 0 本；只展示真实子分类
        ...(g.child || []).map((c: any) => {
          const cp = c?.route?.params?.url?.params || {}
          return {
            id: `kw:${cp.classifyId || cp.categoryId || ''}`,
            name: String(c.name || c.lable || ''),
            nativeId: cp.classifyId || cp.categoryId ? String(cp.classifyId || cp.categoryId) : '',
          }
        }).filter((n: CatalogNode) => n.name && n.nativeId && n.nativeId !== 'undefined' && !blocked(n)),
      ],
    })
  }).filter((n: CatalogNode) => n.name && n.children?.length && !blocked(n))
  rememberKwNodeNames(list)
  // 2026-12-26 平板抓包：酷我 App 热门分类与「音乐娱乐」下都有「播客」入口（id=41/197），
  // route 指向同一个 H5 聚合页、无 classifyId；参照网易云「听书/播客」双树做法，把播客作为酷我树
  // 独立分类节点（branch='podcast'），与真实题材分类并列，不占 7 大类位置，也不塞进有声书分组。
  const hot = (data?.data?.child || []).find((x: any) => x.type === 'hot_radio_classify')?.child || []
  const pod = hot.find((c: any) => String(c.name || '') === '播客')
  if (pod) {
    list.push(applyNodePolicy({ id: 'kw:podcast', name: '播客', nativeId: 'podcast', branch: 'podcast', group: '播客', contentKind: 'podcast' }))
  }
  return list
}

function rememberKwNodeNames(nodes: CatalogNode[]): void {
  for (const n of nodes) {
    if (n.children?.length) {
      for (const c of n.children) {
        kwNodeNames.set(c.id, c.name)
        kwNodeMeta.set(c.id, { name: c.name, groupName: n.name })
      }
    }
    kwNodeNames.set(n.id, n.name)
    kwNodeMeta.set(n.id, { name: n.name })
  }
}

export async function kwShelf(nodeId: string): Promise<CatalogShelf[]> {
  // kwShelf 策略（2026-12-26 实测修正）：
  // 1. dataListByTab?id=<classifyId>&tabId=all 返回的是分类页「精选 feed 卡片」（如 1546 都市传说只有 1 本），不是全量列表，不能单独用；
  // 2. 关键词搜索 r.s?ft=album 前 20 条常被音乐专辑（startype='专辑'）占满，只搜第 1 页会被过滤成「假空」（都市传说第 1 页 20 条全为音乐，第 2~3 页才有 31 本有声小说）；
  // 3. 因此采用「多页拉取（最多 3 页，串行）+ 剔除 startype='专辑' + 按 startype/所属组优先级排序」为主，
  //    不足 10 本时用 dataListByTab 中 route.type==='album' 的原生精选专辑兜底合并。
  const raw = String(nodeId || '').replace(/^kw:/, '')
  if (raw === 'podcast') return [await kwPodcastShelf()]
  const meta = kwNodeMeta.get(`kw:${raw}`)
  const label = meta?.name || kwNodeNames.get(`kw:${raw}`) || KW_CLASSIFY_NAMES[raw] || ''
  if (!label) return []
  const list = await kwShelfByCategory(raw, label, meta?.groupName || '')
  return [{ title: label, books: list }]
}

const kwNodeNames = new Map<string, string>()
const kwNodeMeta = new Map<string, { name: string; groupName?: string }>()
const KW_CLASSIFY_NAMES: Record<string, string> = {
  '1546': '都市传说', '1547': '文学名著', '1549': '武侠仙侠',
  '4': '儿童故事', '12': '英语启蒙', '20': '儿歌童谣',
  '1223': '小品', '1224': '戏曲综艺',
}

const KW_NON_MUSIC_KINDS = new Set(['有声小说', '历史人文', '儿童', '相声曲艺', '听书', '广播剧', '脱口秀', '助眠解压', '二次元', '戏曲', '评书', '播客'])

/**
 * 酷我播客分类书单：App 内「播客」是 H5 聚合页、无 classifyId，参照网易云做法放进酷我分类树。
 * 匿名 r.s 搜索在多页里按 startype='播客' 过滤真实播客专辑，并剔除纯音乐专辑；
 * 与有声书题材分类一样串行限流，避免上游风控。
 */
async function kwPodcastShelf(): Promise<CatalogShelf> {
  const candidates: Array<{ id: string | number; title: string; author?: string; cover?: string; chaptersCount?: number; startype?: string }> = []
  await kwSearchPages('播客', 3, candidates)
  const scored = candidates
    .map((it, idx) => ({ it, idx, score: kwPodcastItemScore(it) }))
    .filter((x) => x.score >= 0 && x.it.id != null && x.it.title)
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
  const seen = new Set<string>()
  const books: Audiobook[] = []
  for (const { it } of scored) {
    const id = String(it.id)
    if (seen.has(id)) continue
    seen.add(id)
    books.push({
      id,
      title: it.title,
      author: it.author || '',
      cover: it.cover || '',
      chaptersCount: Number(it.chaptersCount) || 0,
      source: 'kw',
    })
  }
  return { title: '播客', books: books.slice(0, 40) }
}

/** 播客条目打分：startype='播客' 优先，标题含播客/电台/FM 次之，纯音乐专辑淘汰 */
export function kwPodcastItemScore(item: { startype?: string; title?: string }): number {
  const st = String(item.startype || '').trim()
  if (!st || st === '专辑') return -1
  if (st === '播客') return 80
  const title = String(item.title || '')
  if (/(播客|电台|FM|广播)/i.test(title)) return 40
  return KW_NON_MUSIC_KINDS.has(st) ? 10 : -1
}

/**
 * 玄幻奇幻（kw:1548）匿名书单种子：来自 2026-12-26 平板真机
 * `/v2/api/search/filter/kw/albums?classifyId=1548&categoryId=2&sortType=tsScore` 的真实 Top10。
 * 官方原生分类详情接口匿名 404（需 App 登录态），但下列 albumId 全部可用匿名
 * `search.kuwo.cn/r.s?stype=albuminfo&albumid=<id>` 拉到真实章节（9/10 首条完全同名，
 * 14593455 上游返回等价名）。作为匿名服务的优质书单前置种子，关键词搜索结果续后补充。
 */
const KW_1548_SEED_ALBUMS: Audiobook[] = ([
  { id: '16150041', title: '剑来|多播剧|第一二季|完结放心听|全站最热|烽火戏诸侯原著', cover: 'http://img4.kuwo.cn/star/albumcover/500/s4s7/97/814958133.png', chaptersCount: 100, author: '剑来&声娱文化', source: 'kw' },
  { id: '8641760', title: '修罗武神|单播|稳定更新|全站最热', chaptersCount: 3332, source: 'kw' },
  { id: '14593455', title: '雪中悍刀行|多播剧|无删减完整版|热播剧原著|完结放心听|全站最热', chaptersCount: 388, source: 'kw' },
  { id: '45527564', title: '剑来广播剧第三四季|会员版|声娱文化', chaptersCount: 240, source: 'kw' },
  { id: '16283719', title: '斗罗大陆|1-5部|全站最热|合集|多播剧|完结放心听|唐三|唐家三少', chaptersCount: 2847, source: 'kw' },
  { id: '7193152', title: '九星霸体诀|单播|高品质|爆款玄幻', chaptersCount: 4141, source: 'kw' },
  { id: '26391884', title: '吞噬星空|双播|流逝演播|完结放心听|全站最热|我吃西红柿著', chaptersCount: 2138, source: 'kw' },
  { id: '29951147', title: '斗破苍穹', chaptersCount: 1662, source: 'kw' },
  { id: '21855476', title: '完美世界|单播|遮天圣墟前传|辰东|完结放心听|全站最热', chaptersCount: 2015, source: 'kw' },
  { id: '37768124', title: '剑来|多人有声剧|烽火戏诸侯|完结', chaptersCount: 6264, source: 'kw' },
] as Array<Omit<Audiobook, 'author' | 'cover'> & { author?: string; cover?: string }>).map((b) => ({ ...b, author: b.author || '', cover: b.cover || '' }))

/**
 * 酷我搜索候选项优先级打分（纯函数，便于单测）：
 * 音乐专辑 startype='专辑' 或空标签直接淘汰；其余按与分类名/所属大类的贴合度排序。
 */
export function kwItemScore(item: { startype?: string }, label: string, groupName: string): number {
  const st = String(item.startype || '').trim()
  if (!st || st === '专辑') return -1
  let score = KW_NON_MUSIC_KINDS.has(st) ? 20 : 10
  if (label && st.includes(label)) score += 60
  if (groupName && st === groupName) score += 50
  // 有声小说大类下优先有声小说；历史人文大类下的国学经典也允许历史人文高分
  if (groupName === '有声小说' && st === '有声小说') score += 40
  return score
}

export function rankKwShelfItems(
  items: Array<{ id: string | number; title: string; author?: string; cover?: string; chaptersCount?: number; startype?: string }>,
  label: string,
  groupName: string,
): Audiobook[] {
  const scored = items
    .map((it, idx) => ({ it, idx, score: kwItemScore(it, label, groupName) }))
    .filter((x) => x.score >= 0 && x.it.id != null && x.it.title)
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
  const seen = new Set<string>()
  const out: Audiobook[] = []
  for (const { it } of scored) {
    const id = String(it.id)
    if (seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      title: it.title,
      author: it.author || '',
      cover: it.cover || '',
      chaptersCount: Number(it.chaptersCount) || 0,
      source: 'kw',
    })
  }
  return out
}

/** 从原生 dataListByTab 返回结构中提取 route.type === 'album' 的真实听书专辑（纯函数） */
export function pickKwNativeAlbums(dataList: any[]): Audiobook[] {
  const out: Audiobook[] = []
  for (const x of Array.isArray(dataList) ? dataList : []) {
    if ((x?.route?.type || x?.type) !== 'album') continue
    const id = x?.route?.params?.albumId || x?.url || ''
    if (!id || !x?.name) continue
    out.push({
      id: String(id),
      title: String(x.name),
      author: String(x.subtitle || ''),
      cover: String(x.imgUrl || ''),
      chaptersCount: Number(x.songNum) || 0,
      source: 'kw',
    })
  }
  return out
}

// 薄分类补搜词（实测「现代言情」「儿歌童谣」原词前 90 条几乎全是音乐，加后缀词后第 1 页就有 12~28 本有声书）
const KW_FALLBACK_KEYWORDS: Record<string, string[]> = {
  '1554': ['校园言情小说'],
  '1561': ['现代言情小说'],
  '20': ['儿歌'],
  '1639': ['黄梅戏经典'],
  '1661': ['佛经'],
}

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function kwSearchPages(kw: string, pages: number, candidates: Array<{ id: string | number; title: string; author?: string; cover?: string; chaptersCount?: number; startype?: string }>): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const kwSdk = require('../../modules/utils/musicSdk/kw').default || require('../../modules/utils/musicSdk/kw')
  for (let page = 1; page <= pages; page++) {
    if (page > 1) await sleepMs(300)
    try {
      const data = await kwSdk.extendSearch.searchAlbum(kw, page, 30)
      const rawList: any[] = data?.list || []
      for (const it of rawList) {
        candidates.push({
          id: it.id,
          title: String(it.name || '').replace(/&nbsp;/g, ' ').replace(/\s{2,}/g, ' ').trim(),
          author: String(it.artistName || ''),
          cover: String(it.picUrl || ''),
          chaptersCount: Number(it.size) || 0,
          startype: String(it.startype || ''),
        })
      }
      if (!rawList.length || page >= (Number(data.allPage) || 1)) break
    } catch {
      break
    }
  }
}

async function kwShelfByCategory(classifyId: string, label: string, groupName: string): Promise<Audiobook[]> {
  const candidates: Array<{ id: string | number; title: string; author?: string; cover?: string; chaptersCount?: number; startype?: string }> = []
  // 最多拉 3 页（每页 30 条），串行且页间 300ms 间隔，避免上游限流
  await kwSearchPages(label, 3, candidates)
  let ranked = rankKwShelfItems(candidates, label, groupName)
  // 仍不足 8 本时，串行补搜更精准的非音乐关键词（过滤音乐后合并去重）
  const extraKws = KW_FALLBACK_KEYWORDS[classifyId] || []
  for (const kw of extraKws) {
    if (ranked.length >= 8) break
    await sleepMs(300)
    await kwSearchPages(kw, 2, candidates)
    ranked = rankKwShelfItems(candidates, label, groupName)
  }
  // 不足 10 本时用原生分类精选 feed 的真实专辑兜底补充
  if (ranked.length < 10 && classifyId) {
    try {
      const fd = await getJson(`${KW_API}/openapi/v1/tingshu/feedData/dataListByTab?id=${encodeURIComponent(classifyId)}&tabId=all&pn=1&rn=20`, { headers: KW_HEADERS })
      const nativeList = pickKwNativeAlbums(fd?.data?.data)
      const seen = new Set(ranked.map((x) => x.id))
      for (const b of nativeList) {
        if (seen.has(b.id)) continue
        seen.add(b.id)
        ranked.push(b)
      }
    } catch {
      // 精选 feed 失败不影响已搜到的真实听书书单
    }
  }
  // 2026-12-26 实测：kw:1548 真机原生分类 Top10 与匿名 r.s 前 90 条 0 重合，
  // 且这 10 个 albumId 全部可用匿名 albuminfo 拉到真实章节；把真机 Top10 作为书单前置，搜索结果续后。
  if (classifyId === '1548') {
    const seen = new Set(ranked.map((x) => x.id))
    ranked = [...KW_1548_SEED_ALBUMS.filter((b) => !seen.has(b.id)), ...ranked]
  }
  return ranked.slice(0, 40)
}

// ---------------- 咪咕 ----------------
const MG_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 9) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
  channel: '0146931', version: '8.8.0',
}

export async function mgCatalog(): Promise<CatalogNode[]> {
  const data = await getJson(`${MG_API}/bmw/page-info/v2.0?pageId=${MG_PAGE_ID}`, { headers: MG_HEADERS })
  const containers: any[] = data?.data?.containers || []
  const channels: CatalogNode[] = []
  for (const c of containers) {
    for (const comp of c.components || []) {
      const ds = comp.dataSource || {}
      if (!ds.id || !String(ds.type).match(/^(8|9)$/)) continue
      const rawTitle = String(c.title || '').trim()
      const compTitle = String(comp.title || '').trim()
      // 上游前 3 个运营位没有 container.title，但 comp.title 就是真实榜单名
      //（推荐榜 / 免费男频热榜 / 免费女频热榜）；其余「推荐大组件（1*3）」等
      // 组件占位名无区分度，回退到 container.title，最后才用 nativeId 后缀兜底
      const candidate = (rawTitle && !/^推荐大组件|^单列瀑布流组件|^$/.test(compTitle))
        ? compTitle
        : (rawTitle || compTitle || `(榜单 ${ds.id})`)
      const name = candidate.trim()
      // D5/D6：无法从上游拿到真实榜名的占位项直接跳过，不展示「(榜单 N)」
      if (!name || /^\(榜单\s*\d+\)$/.test(name)) continue
      channels.push(applyNodePolicy({ id: `mg:${ds.id}`, name, nativeId: String(ds.id), contentKind: 'audiobook' }))
    }
  }
  return channels
}

export async function mgShelf(dataId: string): Promise<CatalogShelf[]> {
  const body = [{ dataId, pageId: MG_PAGE_ID, styleCode: 'com_l_masonry_1col_style_v1', limit: 20 }]
  const data = await getJson(`${MG_API}/bmw/page-datasource/v3.0`, {
    method: 'POST', headers: { ...MG_HEADERS, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const contents: any[] = data?.data?.[dataId]?.contents || []
  const books: Audiobook[] = contents
    .filter((it) => Number(it.itemType) === 14 && String(it.resType) === '2013' && it.resId)
    .map((it) => ({
      id: String(it.resId),
      title: String(it.txt || ''),
      author: String(it.singer || ''),
      cover: String(it.img || ''),
      chaptersCount: Number(it.chapterCount || it.songNum || it.episodeCount || it.totalEpisode || 0) || 0,
      source: 'mg',
      description: it.txt2 ? String(it.txt2) : undefined,
    }))
  return [{ title: '榜单书单', books: uniqBooks(books) }]
}

// ---------------- QQ ----------------
// D8：冻结方案 A 的 35 节点为生产基线（按题材近似归 8 大组，非官方精确映射）。
// 官方 rdelivery 密文未解、平板点抓已证伪，后续若取得明文映射再离线替换本表。
// 已剔除播客（qq:168 小宇宙 / qq:70）、音乐榜单解读（qq:51）等越界内容。
export const QQ_GROUPS = ['有声小说', '人文历史', '出版文学', '知识充电', '相声曲艺', '儿童', '助眠解压', '广播剧']
const QQ_CLASS_NODES: CatalogNode[] = ([
  ['103', '玄幻奇幻', '有声小说'], ['101', '悬疑推理', '有声小说'], ['100', '女频甜宠', '有声小说'],
  ['122', '盗墓笔记', '有声小说'], ['126', '剑来', '有声小说'], ['97', '影视原著', '有声小说'],
  ['99', '畅销书', '有声小说'], ['208', '趣听历史', '人文历史'], ['31', '国学', '人文历史'],
  ['218', '精神食粮', '出版文学'], ['32', '文学', '出版文学'], ['210', '成长疗愈', '知识充电'],
  ['102', '学生充电站', '知识充电'], ['34', '专注', '知识充电'], ['109', '相声评书', '相声曲艺'],
  ['188', '德云社', '相声曲艺'], ['166', '戏曲专区', '相声曲艺'], ['96', '英语启蒙', '儿童'],
  ['91', '绘本故事', '儿童'], ['28', '儿歌', '儿童'], ['29', '故事', '儿童'], ['30', '动画', '儿童'],
  ['105', '幼儿园', '儿童'], ['81', '宝宝哄睡', '儿童'], ['84', '贝乐虎', '儿童'], ['86', '奇喵宇宙', '儿童'],
  ['88', '宝宝巴士', '儿童'], ['89', '儿歌多多', '儿童'], ['94', '碰碰狐', '儿童'], ['193', '西游记儿童故事', '儿童'],
  ['194', '护芽专区', '儿童'], ['46', '助眠', '助眠解压'], ['15', '疗愈', '助眠解压'],
  ['135', '广播剧', '广播剧'], ['192', '喜马拉雅有声书精选', '有声小说'],
] as [string, string, string][]).map(([nativeId, name, group]) => applyNodePolicy({ id: `qq:${nativeId}`, name, nativeId, group }))

function uniqBooks(books: Audiobook[]): Audiobook[] {
  const seen = new Set<string>()
  return books.filter((b) => (seen.has(b.id) ? false : (seen.add(b.id), true)))
}

export async function qqShelf(classId = '218'): Promise<CatalogShelf[]> {
  const payload = {
    comm: QQ_COMM,
    req: {
      module: 'music.recommend.SearchClassHubSrv', method: 'GetClassDetail',
      param: { Cmd: 0, ClassID: Number(classId) || 218, SubClassID: 0, Page: 1, UniqIds: [] },
    },
  }
  const data = await getJson(QQ_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA, Referer: 'https://y.qq.com/' },
    body: JSON.stringify(payload),
  }, 15000)
  const d = data?.req?.data || {}
  const cards: any[] = []
  const walk = (x: any) => {
    if (Array.isArray(x)) return x.forEach(walk)
    if (!x || typeof x !== 'object') return
    if (Array.isArray(x.v_card)) cards.push(...x.v_card)
    for (const v of Object.values(x)) walk(v)
  }
  walk(d.Shelfs || [])
  const books: Audiobook[] = uniqBooks(cards
    .filter((c) => Number(c.type) === 400 && Number(c.jumptype) === 10025 && c.id)
    .map((c) => ({
      id: String(c.id),
      title: String(c.title || ''),
      author: '',
      cover: String(c.cover || ''),
      chaptersCount: Number(c.chapterCount || c.songNum || c.totalTrack || c.trackNum || 0) || 0,
      source: 'qq' as const,
    })))
  const shelves: CatalogShelf[] = []
  for (const s of d.Shelfs || []) {
    const title = String(s.title_template || '').trim()
    if (!title) continue
    const sc: any[] = []
    const walk2 = (x: any) => {
      if (Array.isArray(x)) return x.forEach(walk2)
      if (!x || typeof x !== 'object') return
      if (Array.isArray(x.v_card)) sc.push(...x.v_card)
      for (const v of Object.values(x)) walk2(v)
    }
    walk2(s)
    const bs = uniqBooks(sc.filter((c) => Number(c.type) === 400 && Number(c.jumptype) === 10025 && c.id)
      .map((c) => ({
        id: String(c.id), title: String(c.title || ''), author: '', cover: String(c.cover || ''),
        chaptersCount: Number(c.chapterCount || c.songNum || c.totalTrack || c.trackNum || 0) || 0, source: 'qq' as const,
      })))
    if (bs.length) shelves.push({ title, books: bs })
  }
  return shelves.length ? shelves : [{ title: String(d.ClassHeadInfo?.Title || '分类书单'), books: uniqBooks(books) }]
}

// ---------------- 网易云 ----------------
// 实测（网易云分类头集实测结论.md）：分类树接口唯一必需头是 x-music-u（=cookie MUSIC_U），
// 完整 Cookie / UA / x-deviceid / x-appver 均为多余；无 wy 账号或 Cookie 非分号分隔时降级不显示，
// 凭据不入缓存/日志；wyParseCookie 兼容 ; / , 两类分隔符，避免正则只认分号导致 MUSIC_U 丢失。
function wyHeaders(): Record<string, string> | null {
  const cookie = musicAccount.getCookie('wy') || ''
  const musicU = wyParseCookie(cookie).MUSIC_U
  if (!musicU) return null
  try {
    return { 'x-music-u': decodeURIComponent(musicU) }
  } catch {
    return { 'x-music-u': musicU }
  }
}

/** 供测试读取 wy 分类树单头构造逻辑（不打印凭据值） */
export const wyHeadersForTest = wyHeaders

export async function wyCatalog(): Promise<CatalogNode[]> {
  const headers = wyHeaders()
  if (!headers) return []
  const data = await getJson(`${WY_API}/api/voice/category/tag/navigation?fromRN=1`, { headers })
  const roots: any[] = Array.isArray(data?.data) ? data.data : (data?.data?.categories || [])
  return roots.map((g: any) => {
    const tag = g.categoryTag || {}
    const children: CatalogNode[] = (g.subCategoryTagList || [])
      .map((c: any) => {
        const t = c.categoryTag || c
        const id = String(t.resourceId || '')
        // 2026-12-26 实测真机抓包（APM /xeapi/dj/radio/category/indep/radio/list）：
        // 上游 firstQueryType 接收字符串 'tag' / 'secCategory'；旧代码传 '1'/'2' 被上游忽略，返回全站随机推荐池（200条）。
        const queryType = t.resourceType === 'secCategory' ? 'secCategory' : 'tag'
        return id ? { id: `wy:${id}|${queryType}`, name: String(t.resourceName || '') } : null
      })
      .filter((n: CatalogNode | null): n is CatalogNode => !!n && !!n.name)
    return {
      id: `wy:${tag.resourceId || ''}`,
      name: String(tag.resourceName || ''),
      nativeId: tag.resourceId ? String(tag.resourceId) : undefined,
      children,
    }
  }).filter((n: CatalogNode) => n.name && (n.children?.length || 0))
}

/**
 * 网易云精品播客分类树（与听书分类树并列，App 内播客/听书并列入口）。
 * 实测 GET /api/dj/radio/category/list?fromRN=1 用最小头 x-music-u 返回 200 明文，
 * 16 个父分类 + 各自 subCategoryVO；节点 id 用 wypod: 前缀与听书树 wy: 区分
 * （两棵树存在同 id，如 3074097 古代言情 / 3 情感）。
 */
export async function wyPodcastCatalog(): Promise<CatalogNode[]> {
  const headers = wyHeaders()
  if (!headers) return []
  const data = await getJson(WY_PODCAST_CATEGORY_API, { headers })
  const parents: any[] = Array.isArray(data?.data?.parentCategoryVoList) ? data.data.parentCategoryVoList : []
  const out: CatalogNode[] = []
  for (const p of parents) {
    const pid = String(p.id || '')
    if (!pid) continue
    const parentIds = new Set(parents.map((x: any) => String(x.id || '')))
    const children: CatalogNode[] = (p.subCategoryVO || [])
      .map((c: any) => {
        const id = String(c.id || '')
        // 「000」= 全部，不作为独立分类节点（父大类本身在下方补一个「全部」入口）
        if (!id || id === '000') return null
        // 若子项 ID 本身就是播客大类 ID（如「精品播客」下的 情感3/知识11 等快捷跳转），用 category 枚举才出数据；
        // 特例：id=6「生活」在精品播客快捷位实测为 tag 标签，secCategory/category 均为空。
        const qType = parentIds.has(id) ? 'category' : (id === '6' && pid === '0020141111' ? 'tag' : 'secCategory')
        return { id: `wypod:${id}|${qType}`, name: String(c.name || ''), group: String(p.name || '') }
      })
      .filter((n: CatalogNode | null): n is CatalogNode => !!n && !!n.name)
    // 父大类入口（firstQueryType=category）：如「精品播客」0020141111 是纯虚拟聚合父类（实测返回 0 本），不生成；
    // 普通大类（如 情感 id=3、知识 id=11）以「<大类名>·全部」形式提供大类全集入口
    const parentEntries: CatalogNode[] = pid && pid !== '0020141111'
      ? [{ id: `wypod:${pid}|category`, name: `${p.name || ''}·全部`, group: String(p.name || '') }]
      : []
    if (children.length || parentEntries.length) {
      out.push({ id: `wypod:${pid}`, name: String(p.name || ''), group: String(p.name || ''), children: [...parentEntries, ...children] })
    }
  }
  return out
}

export async function wyShelf(nodeId: string): Promise<CatalogShelf[]> {
  const headers = wyHeaders()
  if (!headers) return []
  const isPodcast = nodeId.startsWith('wypod:')
  const raw = isPodcast ? nodeId.slice(6) : (nodeId.startsWith('wy:') ? nodeId.slice(3) : nodeId)
  const tag = raw.split('|')
  const firstQueryId = tag[0]
  // firstQueryType 枚举实测：听书 tag='tag'、二级分类 'secCategory'；播客大类='category'、播客二级标签='secCategory'
  // 兼容旧格式数字 '1'/'2'：旧链接/缓存里的 |1 一律按 'tag' 处理、|2 按 'secCategory' 处理（不可再传给上游 '1'/'2'）
  let firstQueryType = tag[1] || 'tag'
  if (firstQueryType === '1') firstQueryType = 'tag'
  else if (firstQueryType === '2') firstQueryType = 'secCategory'
  if (!['tag', 'secCategory', 'category'].includes(firstQueryType)) firstQueryType = isPodcast ? 'secCategory' : 'tag'
  if (!firstQueryId) return []
  // 播客大类全集官方参数（2026-12-26 实测）：firstQueryType=category 需配 secQueryId=000，否则上游退化为推荐流
  const secQueryId = firstQueryType === 'category' ? '&secQueryId=000&secQueryType=tag' : '&secQueryId=&secQueryType='
  const url = `${WY_API}/api/dj/radio/category/indep/radio/list?limit=20&sortType=rcmd&firstQueryId=${encodeURIComponent(firstQueryId)}&firstQueryType=${encodeURIComponent(firstQueryType)}${secQueryId}&fromRN=1`
  const data = await getJson(url, { headers })
  const cleanEntity = (s: string): string => cleanText(s, 80)
  const books: Audiobook[] = uniqBooks((data?.data?.radioList || [])
    .map((it: any): Audiobook => ({
      id: String(it.id || ''),
      title: cleanEntity(it.name),
      // 上游 radioList 的 desc 是宣传语，不是演播者；creatorName 才是主播/机构（如「奇想剧场」「云音乐有声书」）
      author: cleanEntity(it.creatorName || ''),
      cover: String(it.picUrl || ''),
      chaptersCount: Number(it.programCount || 0) || 0,
      source: 'wy' as const,
    }))
    .filter((b: Audiobook) => b.id && b.title)
  )
  return books.length ? [{ title: '分类书单', books }] : []
}

// ---------------- 统一出口 ----------------
let catalogCache: { at: number; data: CatalogPlatform[] } | null = null
const CATALOG_TTL = 6 * 60 * 60 * 1000
const shelfInflight = new Map<string, Promise<CatalogShelf[]>>()
function setBoundedCache(map: Map<string, { at: number; shelves: CatalogShelf[] }>, key: string, value: { at: number; shelves: CatalogShelf[] }, limit = 200) {
  if (map.size >= limit) {
    const cutoff = Date.now() - 30 * 60 * 1000
    for (const [k, v] of map) if (v.at <= cutoff) map.delete(k)
    if (map.size >= limit) map.delete(map.keys().next().value!)
  }
  map.set(key, value)
}

/** 出口统一清洗：分类树 / 书单所有展示文本折叠换行、解实体、trim 并限长，前端不做实体解码 */
function sanitizeCatalogNodes(nodes: CatalogNode[]): CatalogNode[] {
  return nodes.map((n) => ({
    ...n,
    name: cleanText(n.name, 60),
    group: n.group ? cleanText(n.group, 60) : undefined,
    children: n.children ? sanitizeCatalogNodes(n.children) : undefined,
  }))
}

function sanitizeCatalogPlatforms(platforms: CatalogPlatform[]): CatalogPlatform[] {
  return platforms.map((p) => ({
    ...p,
    name: cleanText(p.name, 60),
    nodes: sanitizeCatalogNodes(p.nodes || []),
  }))
}

function sanitizeShelves(shelves: CatalogShelf[]): CatalogShelf[] {
  return shelves.map((s) => ({
    title: cleanText(s.title, 120),
    books: (s.books || []).map((b) => ({
      ...b,
      title: cleanText(b.title),
      author: cleanText(b.author, 80),
      description: b.description ? cleanText(b.description, 500) : undefined,
    })),
  }))
}

export async function getAudiobookCatalog(): Promise<CatalogPlatform[]> {
  if (catalogCache && Date.now() - catalogCache.at < CATALOG_TTL) {
    audiobookStats.recordCache(true)
    return catalogCache.data
  }
  audiobookStats.recordCache(false)
  const neg = abThrottle.checkNegative('catalog', 'all')
  if (neg.blocked) throw new Error(`分类树上游暂不可用（${Math.ceil(neg.retryAfterMs / 1000)}s 后重试）: ${neg.message}`)
  try {
    return await abThrottle.dedupe('catalog:all', async () => {
      // G5-2：分类树 5 个上游按 400ms 串行闸门依次拉取（不再 Promise.all 并发打风控）
      const tasks: Array<() => Promise<CatalogNode[]>> = [
        () => kwCatalog().catch(() => [] as CatalogNode[]),
        () => mgCatalog().catch(() => [] as CatalogNode[]),
        () => wyCatalog().catch(() => [] as CatalogNode[]),
        () => wyPodcastCatalog().catch(() => [] as CatalogNode[]),
        () => biliCatalog().catch(() => [] as CatalogNode[]),
      ]
      const results: CatalogNode[][] = []
      for (let i = 0; i < tasks.length; i++) {
        if (i > 0) await abThrottle.throttle('catalog', 400)
        results.push(await tasks[i]())
      }
      const [kw, mg, wy, wyPod, bili] = results
      const platforms: CatalogPlatform[] = [
        { source: 'kw', name: '酷我', nodes: kw.filter(isNodeAllowed).map((n) => ({ ...n, branch: n.branch || 'book' })) },
        { source: 'bili', name: 'B站', nodes: bili.filter(isNodeAllowed) },
        { source: 'mg', name: '咪咕', nodes: mg.filter(isNodeAllowed) },
        { source: 'qq', name: 'QQ音乐', nodes: QQ_CLASS_NODES.filter(isNodeAllowed) },
      ]
      if (wy.length || wyPod.length) {
        const wyNodes: CatalogNode[] = [
          ...wy.filter(isNodeAllowed).map((n) => ({ ...n, branch: 'book' as const })),
          ...wyPod.filter(isNodeAllowed).map((n) => ({ ...n, branch: 'podcast' as const })),
        ]
        platforms.push({ source: 'wy', name: '网易云', nodes: wyNodes })
      }
      const clean = sanitizeCatalogPlatforms(platforms)
      if (kw.length || mg.length || wy.length || wyPod.length || bili.length) {
        abThrottle.clearFailure('catalog', 'all')
        catalogCache = { at: Date.now(), data: clean }
      } else {
        abThrottle.recordFailure('catalog', 'all', '', '所有平台分类树为空')
      }
      return clean
    })
  } catch (e) {
    abThrottle.recordFailure('catalog', 'all', '', String((e as any)?.message || e))
    throw e
  }
}

const shelfCache = new Map<string, { at: number; shelves: CatalogShelf[] }>()
const SHELF_TTL = 30 * 60 * 1000

/** 供 detailWy 按 bookId 反查分类书单缓存中的书目元数据（只读快照） */
export function shelfCacheEntries(): IterableIterator<[string, { at: number; shelves: CatalogShelf[] }]> {
  return shelfCache.entries()
}

export async function getAudiobookShelf(source: string, nodeId: string): Promise<CatalogShelf[]> {
  const key = `${source}:${nodeId}`
  const hit = shelfCache.get(key)
  if (hit && Date.now() - hit.at < SHELF_TTL) {
    audiobookStats.recordCache(true)
    return hit.shelves
  }
  audiobookStats.recordCache(false)
  const running = shelfInflight.get(key)
  if (running) return running
  const neg = abThrottle.checkNegative('shelf', source, nodeId)
  if (neg.blocked) throw new Error(`分类书单上游暂不可用（${Math.ceil(neg.retryAfterMs / 1000)}s 后重试）: ${neg.message}`)
  await abThrottle.throttle(source)
  const task = (async () => {
    let shelves: CatalogShelf[]
    let clean: CatalogShelf[] = []
    try {
      if (source === 'kw') shelves = await kwShelf(nodeId.replace(/^kw:/, ''))
      else if (source === 'bili') shelves = await biliShelf(nodeId)
      else if (source === 'mg') shelves = await mgShelf(nodeId.replace(/^mg:/, ''))
      else if (source === 'qq') shelves = await qqShelf(nodeId.replace(/^qq:/, ''))
      else if (source === 'wy') shelves = await wyShelf(nodeId)
      else throw new Error(`不支持的分类来源: ${source}`)
      if (shelves.some((x) => x.books && x.books.length)) {
        abThrottle.clearFailure('shelf', source, nodeId)
        clean = sanitizeShelves(shelves)
        setBoundedCache(shelfCache, key, { at: Date.now(), shelves: clean })
      } else {
        // 「分类下暂时没有书」是正常业务结果，不是上游故障：不记负缓存，避免点一次空分类被封 45s
        // 只返回空书架给前端展示「该分类暂无书籍」；有短 TTL 缓存需求时也仅存空数组防穿透
        abThrottle.clearFailure('shelf', source, nodeId)
        clean = sanitizeShelves(shelves)
      }
      return clean
    } catch (e) {
      abThrottle.recordFailure('shelf', source, nodeId, String((e as any)?.message || e))
      throw e
    }
  })().finally(() => { shelfInflight.delete(key) })
  shelfInflight.set(key, task)
  return task
}
