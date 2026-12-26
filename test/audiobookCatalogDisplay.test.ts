/**
 * 有声书分类展示与空书单熔断契约测试（2026-12-26）。
 * 规则：只按分类 id 去重；同名不同 id 的真实分类全部保留；与组名同名也保留；
 * B站无 children 的平级标签归入 '' 组完整保留；空书单不触发负缓存熔断。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const readSrc = (rel: string): string =>
  fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

const mgrSrc = readSrc('../public/music/js/audiobook_manager.js')
const catalogSrc = readSrc('../src/server/audiobook/catalog.ts')
const htmlSrc = readSrc('../public/music/index.html')

function loadCatalogNodesOf(): (p: any) => { groups: string[]; byGroup: Map<string, any[]>; all: any[] } {
  const start = mgrSrc.indexOf('    function catalogNodesOf(platform) {')
  const end = mgrSrc.indexOf('    function shortCatalogRankName(', start)
  assert.ok(start !== -1 && end > start, '缺 catalogNodesOf 函数')
  const fnSrc = mgrSrc.slice(start, end)
  const factory = vm.runInNewContext(`(function(){ ${fnSrc}; return catalogNodesOf; })`)
  return factory()
}

test('分类卡片 DOM：组名与按钮分离的卡片容器，不再用 flex 下的 col-span-full', () => {
  assert.ok(htmlSrc.includes('id="ab-catalog-head"'), '缺分类卡片头部容器')
  assert.ok(htmlSrc.includes('id="ab-catalog-nodes"'), '缺分类节点容器')
  assert.ok(mgrSrc.includes('grid-template-columns:84px minmax(0,1fr)'), '分组行必须固定左栏 84px + 右按钮区')
  assert.ok(!mgrSrc.includes('text-[10px] font-semibold t-text-muted mt-2 mb-0.5'), '不得再渲染夹在按钮里的 10px 小角标组名')
})

test('去重契约：只按 id 去重；同名不同 id（如酷我两个国学经典）全部保留', () => {
  const fn = loadCatalogNodesOf()
  const r = fn({
    nodes: [
      { id: 'kw:p1', name: '儿童', children: [{ id: 'kw:2', name: '国学经典' }, { id: 'kw:4', name: '儿童教育' }] },
      { id: 'kw:p2', name: '历史人文', children: [{ id: 'kw:1304', name: '国学经典' }, { id: 'kw:2', name: '国学经典' }] },
    ],
  })
  assert.deepEqual(r.groups, ['儿童', '历史人文'])
  assert.equal(r.byGroup.get('儿童')!.length, 2)
  assert.equal(r.byGroup.get('历史人文')!.length, 1, '跨组重复 id 只保留首次出现')
  const names = r.all.filter((n) => n.name === '国学经典').map((n) => n.id).sort()
  assert.deepEqual(names, ['kw:1304', 'kw:2'], '两个不同 id 的国学经典必须都在')
})

test('与组名同名按钮保留（QQ 广播剧组下的 qq:135 不删）', () => {
  const fn = loadCatalogNodesOf()
  const r = fn({
    nodes: [
      { id: 'qq:135', name: '广播剧', group: '广播剧' },
      { id: 'qq:99', name: '有声小说', group: '有声小说' },
    ],
  })
  assert.ok(r.all.some((n) => n.id === 'qq:135' && n.name === '广播剧'), 'qq:135 真实分类不得删除')
  assert.ok(r.all.some((n) => n.id === 'qq:99'), '有声小说组下的真实分类保留')
})

test('方案 A：B站 5 组题材节点按 group 归组，不再走平级平铺分支', () => {
  const fn = loadCatalogNodesOf()
  const bili = [
    { id: 'bili:cat:radio-drama', name: '广播剧全集', group: '热门题材' },
    { id: 'bili:cat:suspense', name: '悬疑推理', group: '热门题材' },
    { id: 'bili:cat:xiangsheng-all', name: '相声全集', group: '相声曲艺' },
    { id: 'bili:cat:jingju', name: '京剧', group: '戏曲文艺' },
    { id: 'bili:cat:folk-story', name: '民间故事', group: '故事·民俗·助眠' },
    { id: 'bili:cat:sleep-story', name: '儿童睡前故事', group: '儿童·国学·名著' },
  ]
  const r = fn({ nodes: bili })
  assert.equal(r.all.length, 6)
  assert.deepEqual(r.groups, ['热门题材', '相声曲艺', '戏曲文艺', '故事·民俗·助眠', '儿童·国学·名著'])
  assert.ok(!mgrSrc.includes('B站无官方分类树'), '不再提示 B站无官方分类树')
  assert.ok(mgrSrc.includes('（B站按关键词与时长/分区筛选）'), '头部文案改为关键词与时长/分区筛选')
  assert.ok(!mgrSrc.includes('const items = groupObjs.length ? groupObjs[0].items : []'), '不得保留 B站专属平铺分支')
})

test('空书单熔断：catalog.ts 不再对「分类书单为空」调用 recordFailure', () => {
  assert.ok(!catalogSrc.includes("recordFailure('shelf', source, nodeId, '分类书单为空')"), '空书单不得触发负缓存封禁')
  assert.ok(catalogSrc.includes('分类下暂时没有书'), '需保留空书单不熔断注释/语义')
  assert.ok(mgrSrc.includes('分类下暂无书籍'), '前端空书架应展示友好提示而非报错')
})
