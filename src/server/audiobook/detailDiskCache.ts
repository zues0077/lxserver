/**
 * zues-ting 网关章节详情（一本书的整本目录）磁盘缓存。
 *
 * 为什么不只用内存：目录清单几乎不变（一次拉到 4000 集要 52s），但内存那份 30 分钟过期、
 * 进程重启就丢——NAS 重启/换版本/容器自愈之后，用户再点开同一本书就又得等 9~50 秒。
 * 写到磁盘后重启不丢，24 小时内打开过的书都能秒开。
 *
 * 设计：
 *  - 文件：`<dataPath>/audiobook-detail-cache/<source>__<bookId>.json`（文件名只留
 *    [A-Za-z0-9_.-]，防路径穿越），内容 { at, data }；写入走临时文件 + rename（防半截文件）。
 *  - TTL 24 小时；启动后第一次访问某本书命中磁盘且未过期，就直接复用（不记日志，静默加速）。
 *  - **只存成功结果**；读/写失败一律当没有（不让磁盘问题影响看书）。
 *  - 淘汰：每次写完扫一次目录，超过 48 小时或超过 300 条就删最旧，避免永久堆积。
 *    （不是定时任务：只在真正写盘的那次顺带清理，空闲时零 IO。）
 */
import fs from 'node:fs'
import path from 'node:path'

export const DETAIL_DISK_TTL = 24 * 60 * 60 * 1000
const DETAIL_DISK_MAX_FILES = 300
const DETAIL_DISK_MAX_AGE = 48 * 60 * 60 * 1000

let cacheDir: string | null = null

function dataDir(): string {
  if (cacheDir) return cacheDir
  const base = process.env.DATA_PATH || (global.lx?.dataPath) || path.join(process.cwd(), 'data')
  const dir = path.join(base, 'audiobook-detail-cache')
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* 没有写权限也继续，读时会失败当没有 */ }
  cacheDir = dir
  return dir
}

export function detailCacheFile(source: string, bookId: string): string {
  // 白名单只留字母数字下划线和短横（不含 `.`），彻底杜绝 `..` 与路径分隔符
  let safe = `${source}__${bookId}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 180)
  if (!safe) safe = 'unknown'
  return path.join(dataDir(), `${safe}.json`)
}

/** 读磁盘缓存：命中未过期返回 data，否则 null（任何异常都当没有） */
export function readDetailDiskCache<T>(source: string, bookId: string, ttlMs = DETAIL_DISK_TTL): T | null {
  try {
    const file = detailCacheFile(source, bookId)
    if (!fs.existsSync(file)) return null
    const raw = fs.readFileSync(file, 'utf-8')
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed.at !== 'number' || !parsed.data) return null
    if (Date.now() - parsed.at >= ttlMs) return null
    return parsed.data as T
  } catch { return null }
}

/** 写磁盘缓存（临时文件 + rename；随后按年龄/数量淘汰旧文件） */
export function writeDetailDiskCache<T>(source: string, bookId: string, data: T): void {
  let file = ''
  try {
    file = detailCacheFile(source, bookId)
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), data }), 'utf-8')
    fs.renameSync(tmp, file)
  } catch { /* 磁盘写失败不影响返回数据 */ return }
  pruneDetailDiskCache(file)
}

/** 淘汰：超过 48 小时，或文件数超过 300 时按 mtime 删最旧的 */
export function pruneDetailDiskCache(keepFile = ''): void {
  try {
    const dir = dataDir()
    const names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'))
    const now = Date.now()
    const entries: { name: string; mtime: number }[] = []
    for (const name of names) {
      try {
        const st = fs.statSync(path.join(dir, name))
        if (now - st.mtimeMs > DETAIL_DISK_MAX_AGE) {
          try { fs.unlinkSync(path.join(dir, name)) } catch { /* 被别的进程删了 */ }
          continue
        }
        entries.push({ name, mtime: st.mtimeMs })
      } catch { /* 单个文件 stat 失败忽略 */ }
    }
    if (entries.length <= DETAIL_DISK_MAX_FILES) return
    entries.sort((a, b) => a.mtime - b.mtime)
    const toDelete = entries.slice(0, entries.length - DETAIL_DISK_MAX_FILES)
    for (const e of toDelete) {
      if (path.join(dir, e.name) === keepFile) continue
      try { fs.unlinkSync(path.join(dir, e.name)) } catch { /* 忽略 */ }
    }
  } catch { /* 淘汰失败不影响服务 */ }
}
