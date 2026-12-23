/**
 * 有声书「通用分类条」单测（2026-12-23）。
 * 分类=关键词搜索，不是 App 栏目接口；验证分类常量、词表覆盖、判定函数、路由与前端对齐。
 * 不打上游：只用源码静态断言 + 纯函数测试。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { AUDIOBOOK_CATEGORIES, isAudiobookCategory, getCategoryRecommend } from '../src/server/audiobook/index.ts'

const readSrc = (rel: string): string =>
  fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

const indexSrc = readSrc('../src/server/audiobook/index.ts')
const serverSrc = readSrc('../src/server/server.ts')
const mgrSrc = readSrc('../public/music/js/audiobook_manager.js')
const htmlSrc = readSrc('../public/music/index.html')

test('分类常量：4 个分类，全部/有声小说/评书/儿童/相声口径一致', () => {
  assert.deepEqual([...AUDIOBOOK_CATEGORIES], ['有声小说', '评书', '儿童', '相声'])
})

test('isAudiobookCategory：合法分类 true，空串/未知/注入串 false', () => {
  for (const c of AUDIOBOOK_CATEGORIES) assert.equal(isAudiobookCategory(c), true, c)
  assert.equal(isAudiobookCategory(''), false)
  assert.equal(isAudiobookCategory('全部'), false)
  assert.equal(isAudiobookCategory('儿童<script>'), false)
})

test('词表覆盖：每类都为 5 个公共基础源配了分类词（B 方案不含 tingreader；B站/网关严格单词）', () => {
  // 从源码提取 CATEGORY_SEARCH_WORDS 块，确保每类行都含 kw/bili/wy/mg/gateway 五个源
  const block = indexSrc.match(/const CATEGORY_SEARCH_WORDS[\s\S]*?\n}/)?.[0] || ''
  assert.ok(block, '缺 CATEGORY_SEARCH_WORDS 词表')
  for (const cat of AUDIOBOOK_CATEGORIES) {
    const line = block.split('\n').find((l) => l.trim().startsWith(cat + ':'))
    assert.ok(line, `${cat} 缺词表行`)
    for (const src of ['kw', 'bili', 'wy', 'mg', 'qq', 'gateway']) {
      assert.ok(line!.includes(src + ':'), `${cat} 缺 ${src} 分类词`)
    }
    assert.ok(!line!.includes('tingreader:'), `${cat} 不应含 tingreader 分类词（B 方案）`)
  }
})

test('缓存 key 带分类：分类推荐与全部推荐不串缓存', () => {
  assert.ok(indexSrc.includes('|cat:${category}'), '后端缓存 key 未带 category')
  assert.ok(mgrSrc.includes('ab_recommend_cat_'), '前端缓存 key 未带 category')
})

test('网关子源串行：分类推荐不得并发打网关（番茄并发≥2 回空）', () => {
  const fn = indexSrc.slice(indexSrc.indexOf('export async function getCategoryRecommend'), indexSrc.indexOf('// 网关子源推荐关键词之间的间隔'))
  assert.ok(fn.includes('gwEntries.push(await fetchOne'), '网关子源必须逐个 await')
  assert.ok(fn.includes('GATEWAY_RECOMMEND_GAP_MS'), '网关子源之间必须留串行间隔')
  assert.ok(!/\bPromise\.all\([^\n]*gwSources/.test(fn), '网关子源不得进 Promise.all 并发')
})

test('非法分类返回空 groups，不打上游', async () => {
  const r = await getCategoryRecommend('不存在' as any)
  assert.deepEqual(r, {})
})

test('后端路由：categories 与 category-recommend 已注册', () => {
  assert.ok(serverSrc.includes('/api/music/audiobook/categories'), '缺 categories 路由')
  assert.ok(serverSrc.includes('/api/music/audiobook/category-recommend'), '缺 category-recommend 路由')
  assert.ok(serverSrc.includes('isAudiobookCategory(category)'), '路由未校验 category 合法性')
})

test('前端对齐：分类 tab 与 DOM 容器、切换入口齐全', () => {
  assert.ok(htmlSrc.includes('id="ab-categories"'), '缺分类条 DOM')
  assert.ok(mgrSrc.includes("const CATEGORY_TABS = ['', '有声小说', '评书', '儿童', '相声', '@catalog']"), '前端分类 tab 与后端常量不一致')
  assert.ok(mgrSrc.includes("const label = c === '' ? '热门' : (c === '@catalog' ? '真实分类' : c)"), '首个标签应显示「热门」（热门推荐，非四分类并集）')
  assert.ok(!mgrSrc.slice(mgrSrc.indexOf('if (state.category) {'), mgrSrc.indexOf('// Ting Reader 单源视图')).includes('缓存秒显'), '分类切换不应做缓存秒显，否则切分类会闪旧内容')
  assert.ok(mgrSrc.includes('function renderCategories()'), '缺分类渲染')
  assert.ok(mgrSrc.includes('async function selectCategory('), '缺分类切换')
  assert.ok(mgrSrc.includes('selectCategory, renderCategories'), '未导出到 window.AudiobookManager')
  assert.ok(mgrSrc.includes('/category-recommend?category='), 'loadRecommend 未走分类接口')
})

test('B 方案：后端分类推荐不含 tingreader 分支与 nas 缓存，热门推荐保留 tingreader', () => {
  const fn = indexSrc.slice(indexSrc.indexOf('export async function getCategoryRecommend'), indexSrc.indexOf('export async function getRecommendBooks'))
  assert.ok(!fn.includes("s === 'tingreader'"), '分类推荐不应含 tingreader 分支')
  assert.ok(!fn.includes('|nas:'), '分类推荐不应有 nas 缓存 key')
  assert.ok(!fn.includes('reqNasId'), '分类推荐不应解析 nasId')
  assert.ok(fn.includes("s !== 'gateway' && s !== 'tingreader'"), '分类推荐基础源应排除 tingreader')
  const hot = indexSrc.slice(indexSrc.indexOf('export async function getRecommendBooks'), indexSrc.indexOf('export async function getRecommendAll'))
  assert.ok(hot.includes("if (source === 'tingreader')"), '热门推荐必须保留 tingreader 逻辑')
})

test('B 方案：前端 Ting Reader 隐藏分类条，切源时清空分类，回到其它源恢复', () => {
  const renderFn = mgrSrc.slice(mgrSrc.indexOf('function renderCategories()'), mgrSrc.indexOf('async function selectCategory('))
  assert.ok(renderFn.includes("currentSource() === 'tingreader'"), 'renderCategories 必须按当前源判断是否隐藏')
  assert.ok(renderFn.includes("box.classList.toggle('hidden', hide)"), '隐藏分类条必须作用于 #ab-categories 容器本身')
  const changeFn = mgrSrc.slice(mgrSrc.indexOf('async function changeSource()'), mgrSrc.indexOf('function changeNas()'))
  assert.ok(changeFn.includes("state.source === 'tingreader' && state.category"), '切到 tingreader 时应判定分类状态')
  assert.ok(changeFn.includes("state.category = ''"), '切到 tingreader 时必须清空分类')
  assert.ok(changeFn.includes('renderCategories()'), '切源后必须重新渲染分类条显隐/高亮')
  assert.ok(!mgrSrc.includes('/category-recommend?category=${encodeURIComponent(state.category)}${nasId'), '分类请求不应再带 nasId')
})

test('搜索与分类互斥：search() 会重置分类（并同步分类条显隐）', () => {
  const searchFn = mgrSrc.slice(mgrSrc.indexOf('async function search()'), mgrSrc.indexOf('async function search()') + 400)
  assert.ok(searchFn.includes("state.category = ''"), '搜索时未清空分类')
})
