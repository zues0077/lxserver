import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const readSrc = (rel: string): string =>
  fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

const catalogSrc = readSrc('../src/server/audiobook/catalog.ts')
const mgrSrc = readSrc('../public/music/js/audiobook_manager.js')
const indexSrc = readSrc('../src/server/audiobook/index.ts')

function loadCleanText(): (raw: any, maxLen?: number) => string {
  const start = indexSrc.indexOf('export function cleanText(')
  const end = indexSrc.indexOf('function normalizeDuration(', start)
  assert.ok(start !== -1 && end > start, '缺 cleanText 函数')
  const factory = vm.runInNewContext(`(function(){ ${indexSrc.slice(start, end).replace('export function', 'function').replace('raw: any, maxLen = 200): string', 'raw, maxLen = 200)').replace('(t: string) =>', '(t) =>').replace('const map: Record<string, string> =', 'const map =')}; return cleanText; })`)
  return factory()
}

test('cleanText 统一折叠换行、解实体、trim 与限长', () => {
  const cleanText = loadCleanText()
  assert.equal(cleanText('  \\u0026nbsp;多播\r\n\t剧&AMP;全本  '), '多播 剧&全本')
  assert.equal(cleanText('甲'.repeat(300), 80).length, 80)
  assert.equal(cleanText('  标题  ', 60), '标题')
})

test('分类树与书单出口统一清洗，前端不做实体解码', () => {
  assert.ok(catalogSrc.includes('function sanitizeCatalogPlatforms('), '分类树出口需统一清洗')
  assert.ok(catalogSrc.includes('function sanitizeShelves('), '书单出口需统一清洗')
  assert.ok(catalogSrc.includes('return clean'), '出口应返回清洗结果')
  assert.ok(!mgrSrc.includes('decodeEntities'), '前端不得做实体解码')
  assert.ok(catalogSrc.includes("author: cleanEntity(it.creatorName || '')"), '网易云分类书单作者须取 creatorName')
})

test('分类胶囊单行横滚、组名左栏对齐、头部按钮防掉行', () => {
  assert.ok(mgrSrc.includes('flex items-center gap-2 overflow-x-auto hide-scrollbar py-1.5'), '一级胶囊行改单行横滚')
  assert.ok(mgrSrc.includes('flex-shrink-0 whitespace-nowrap px-3.5 py-1 rounded-full'), '胶囊按钮不收缩')
  assert.ok(mgrSrc.includes('class="flex-shrink-0 whitespace-nowrap px-2.5 py-1 rounded-md text-xs border'), '头部展开按钮防掉行')
  assert.ok(mgrSrc.includes('grid-template-columns:84px minmax(0,1fr)'), '组名左栏 84px + 按钮区')
  assert.ok(mgrSrc.includes('class="flex flex-wrap gap-2 min-w-0"'), '按钮区允许收缩')
})
