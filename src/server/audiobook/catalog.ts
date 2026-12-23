/**
 * 有声书真实分类树 / 书单（2026-12-23 平板登录态抓包 + 匿名复测落盘）。
 *
 * 与旧的「分类=关键词搜索」不同，这里直接对接各平台 App 的分类/榜单接口，
 * 只收匿名实测 200 的接口（依据 E:/AI/Deva/lxserver/平板已登录App接口资料库-有声书分类.md）：
 *   - 酷我：GET https://www.kuwo.cn/openapi/v1/radio/classify/getRadioInfo?type=tiaopinE...
 *     → 7 大类 87 子类，带 classifyId/categoryId；书单走 /openapi/v1/tingshu/feedData/dataListByTab?id=<classifyId>&tabId=all
 *   - 咪咕：无独立九宫格，GET /bmw/page-info/v2.0?pageId=6a4b387ffda9f1204bf8e1fb
 *     + POST /bmw/page-datasource/v3.0 → 榜单/频道运营位书单（真实书籍）
 *   - QQ：从 M-Encoding:m1 请求体解出 module/method 后改投明文通道
 *     POST https://t.y.qq.com/cgi-bin/musicu.fcg，music.recommend.SearchClassHubSrv.GetClassDetail
 *     → Shelfs[]/v_card[]，type=400,jumptype=10025 为有声书专辑
 *   - 网易云：分类树 /api/voice/category/tag/navigation?fromRN=1 需平板真机头/cookie（裸请求 code:301），
 *     服务端长期接入需凭据，暂不纳入。
 */
import type { Audiobook } from './index'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36'
const KW_API = 'https://www.kuwo.cn'
const MG_API = 'https://app.c.nf.migu.cn'
const QQ_API = 'https://t.y.qq.com/cgi-bin/musicu.fcg'
const MG_PAGE_ID = '6a4b387ffda9f1204bf8e1fb'
const QQ_COMM = {
  cv: 4747474, ct: 24, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8',
  notice: 0, platform: 'yqq.json', needNewCode: 1, uin: 0,
}

export interface CatalogNode {
  id: string
  name: string
  /** 平台原生分类 ID，便于下钻 */
  nativeId?: string
  children?: CatalogNode[]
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
  return roots.map((g: any) => {
    const p = g?.route?.params?.url?.params || {}
    return {
      id: `kw:${p.categoryId || ''}`,
      name: String(g.name || g.lable || ''),
      nativeId: p.categoryId ? String(p.categoryId) : undefined,
      children: [
        { id: `kw:${p.categoryId || ''}`, name: '全部', nativeId: p.categoryId ? String(p.categoryId) : undefined },
        ...(g.child || []).map((c: any) => {
          const cp = c?.route?.params?.url?.params || {}
          return {
            id: `kw:${cp.classifyId || ''}`,
            name: String(c.name || c.lable || ''),
            nativeId: cp.classifyId ? String(c.classifyId) : undefined,
          }
        }).filter((n: CatalogNode) => n.name && n.nativeId),
      ],
    }
  }).filter((n: CatalogNode) => n.name && n.children?.length)
}

export async function kwShelf(classifyId: string): Promise<CatalogShelf[]> {
  const url = `${KW_API}/openapi/v1/tingshu/feedData/dataListByTab?id=${encodeURIComponent(classifyId)}&tabId=all&pn=1&rn=20`
  const data = await getJson(url, { headers: KW_HEADERS })
  const list: any[] = data?.data?.data || []
  const books: Audiobook[] = list
    .filter((it) => Number(it.urlType) === 2 || it.songNum > 0)
    .map((it) => ({
      // urlType=2 的 url 是酷我专辑 ID（已核对 /r.s?stype=albuminfo&albumid=<url> 返回同名专辑）
      id: String(it.url || it.id || ''),
      title: String(it.name || ''),
      author: '',
      cover: String(it.imgUrl || ''),
      chaptersCount: Number(it.songNum) || 0,
      source: 'kw' as const,
      description: it.desc ? String(it.desc) : undefined,
    }))
    .filter((b) => b.id)
  return [{ title: '分类书单', books }]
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
      const title = String(c.title || `(榜单 ${channels.length + 1})`).trim()
      if (title) channels.push({ id: `mg:${ds.id}`, name: title, nativeId: String(ds.id) })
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
      chaptersCount: 0,
      source: 'mg',
      description: it.txt2 ? String(it.txt2) : undefined,
    }))
  return [{ title: '榜单书单', books }]
}

// ---------------- QQ ----------------
// 全部分类词表（8 大组，App「全部分类」页实测）；ClassID 是运营专题 ID，需从配置反查，
// 这里先提供可匿名实测的 ClassID=218（精神食粮 / Literature）作为一个真实书单入口。
export const QQ_CATEGORY_GROUPS: { name: string; items: string[] }[] = [
  { name: '有声小说', items: ['全部', '玄幻奇幻', '悬疑推理', '都市传说', '恐怖灵异', '武侠仙侠', '古代言情', '现代言情', '穿越架空', '官场商战', '游戏竞技', '科幻科技', '历史军事', '青春校园'] },
  { name: '人文历史', items: ['全部', '历史通识', '法律讲堂', '生活札记', '心理百科', '生活哲学', '悬案秘闻', '人物传记', '读书思考', '公开课', '红色教育', '军事战争', '艺术美学', '档案纪实'] },
  { name: '出版文学', items: ['全部', '文学小说', '国学经典', '诗歌散文', '外国文字', '影视原著'] },
  { name: '知识充电', items: ['全部', '自我提升', '语言学习', '职场晋升', '商业财经', '健康养生', '考试培训', '自然科学'] },
  { name: '相声曲艺', items: ['全部', '相声', '评书', '小品', '戏曲'] },
  { name: '儿童', items: ['全部', '儿歌童话', '儿童故事', '卡通动画', '安抚哄睡', '国学诗词', '英语启蒙', '科普益智', '童话寓言', '儿童文学', '历史神话', '艺术美育', '教辅教材', '宝宝胎教', '父母课堂'] },
  { name: '助眠解压', items: ['全部', '功能音乐', '白噪音', '助眠故事', '情绪疗愈'] },
  { name: '广播剧', items: ['全部', '言情', '古风', '现代'] },
]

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
  const books: Audiobook[] = cards
    .filter((c) => Number(c.type) === 400 && Number(c.jumptype) === 10025 && c.id)
    .map((c) => ({
      id: String(c.id),
      title: String(c.title || ''),
      author: '',
      cover: String(c.cover || ''),
      chaptersCount: 0,
      source: 'qq' as const,
    }))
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
    const bs = sc.filter((c) => Number(c.type) === 400 && Number(c.jumptype) === 10025 && c.id)
      .map((c) => ({ id: String(c.id), title: String(c.title || ''), author: '', cover: String(c.cover || ''), chaptersCount: 0, source: 'qq' as const }))
    if (bs.length) shelves.push({ title, books: bs })
  }
  return shelves.length ? shelves : [{ title: String(d.ClassHeadInfo?.Title || '分类书单'), books }]
}

// ---------------- 统一出口 ----------------
let catalogCache: { at: number; data: CatalogPlatform[] } | null = null
const CATALOG_TTL = 30 * 60 * 1000

export async function getAudiobookCatalog(): Promise<CatalogPlatform[]> {
  if (catalogCache && Date.now() - catalogCache.at < CATALOG_TTL) return catalogCache.data
  const [kw, mg] = await Promise.all([
    kwCatalog().catch(() => [] as CatalogNode[]),
    mgCatalog().catch(() => [] as CatalogNode[]),
  ])
  const platforms: CatalogPlatform[] = [
    { source: 'kw', name: '酷我', nodes: kw },
    { source: 'mg', name: '咪咕', nodes: mg },
    { source: 'qq', name: 'QQ音乐', nodes: [
      { id: 'qq:218', name: '精神食粮（Literature）', nativeId: '218' },
    ] },
  ]
  catalogCache = { at: Date.now(), data: platforms }
  return platforms
}

const shelfCache = new Map<string, { at: number; shelves: CatalogShelf[] }>()
const SHELF_TTL = 30 * 60 * 1000

export async function getAudiobookShelf(source: string, nodeId: string): Promise<CatalogShelf[]> {
  const key = `${source}:${nodeId}`
  const hit = shelfCache.get(key)
  if (hit && Date.now() - hit.at < SHELF_TTL) return hit.shelves
  let shelves: CatalogShelf[]
  if (source === 'kw') shelves = await kwShelf(nodeId.replace(/^kw:/, ''))
  else if (source === 'mg') shelves = await mgShelf(nodeId.replace(/^mg:/, ''))
  else if (source === 'qq') shelves = await qqShelf(nodeId.replace(/^qq:/, ''))
  else throw new Error(`不支持的分类来源: ${source}`)
  shelfCache.set(key, { at: Date.now(), shelves })
  return shelves
}
