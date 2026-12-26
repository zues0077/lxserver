import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(__dirname, '..')
const serverSrc = fs.readFileSync(path.join(root, 'src/server/server.ts'), 'utf8')
const musicHtml = fs.readFileSync(path.join(root, 'public/music/index.html'), 'utf8')

describe('120 交叉互验安全与路由回归守卫', () => {
  it('有声书离线缓存接口未登录必须 401，不能回退到公共 _open 用户', () => {
    const block = serverSrc.slice(
      serverSrc.indexOf("if (pathname.startsWith('/api/music/audiobook/offline/'))"),
      serverSrc.indexOf("if (pathname === '/api/music/audiobook/stats'")
    )
    assert.ok(block.includes('const username = verifyUserAuth(req)'))
    assert.ok(!block.includes('getCacheRequestUsername(req)'))
  })

  it('播放器导航 switchTab 链接阻止 href="#" 默认跳转（防 base 拼出 /music/# 404）', () => {
    const navMatches = musicHtml.match(/onclick="switchTab\('[^']+'\)"/g) || []
    assert.equal(navMatches.length, 0)
    for (const tab of ['search', 'songlist', 'leaderboard', 'audiobook', 'radio', 'localmusic', 'settings', 'about']) {
      assert.ok(musicHtml.includes(`onclick="event.preventDefault(); switchTab('${tab}')"`))
    }
  })

  it('播放器根路径模式下 /music 与 /music/ 兼容映射到播放器首页', () => {
    assert.ok(serverSrc.includes("const isLegacyPlayerRoot = (activePrefix === '/' || activePrefix === '') && (pathname === '/music' || pathname === '/music/')"))
    assert.ok(serverSrc.includes("res.writeHead(301, { 'Location': '/music/' })"))
  })

  it('酷我分类不伪造父 categoryId 的「全部」按钮，书单不走单专辑分集接口 dataListByTab', () => {
    const catSrc = fs.readFileSync(path.join(root, 'src/server/audiobook/catalog.ts'), 'utf8')
    assert.ok(!catSrc.includes("name: '全部', nativeId: String(p.categoryId)"))
    const kwFn = catSrc.slice(catSrc.indexOf('export async function kwShelf('), catSrc.indexOf('// ---------------- 咪咕'))
    assert.ok(!kwFn.includes('dataListByTab?id=') || catSrc.includes("!== 'album'"))
    assert.ok(kwFn.includes('kwShelfByCategory(') || kwFn.includes("searchAudiobooks('kw', keyword, 1)"))
  })

  it('网关契约允许 legado URL 型不透明 id（不误报 SEARCH_BAD_ID），仍拦截换行与超长', async () => {
    const { validateSearchBody } = await import('../src/server/audiobook/gatewayContract.ts')
    const ok = validateSearchBody({ books: [{ id: 'legado:4b37dcd8:http://example.com/a/1/2', title: '测试' }] })
    assert.equal(ok.issues.length, 0)
    assert.equal(ok.items.length, 1)
    const bad = validateSearchBody({ books: [{ id: 'bad\nid', title: 'x' }, { id: 'a'.repeat(600), title: 'y' }] })
    assert.equal(bad.issues.length, 2)
  })

  it('非法分类 source 直接 400，不计入上游失败统计', () => {
    const shelfBlock = serverSrc.slice(
      serverSrc.indexOf("if (pathname === '/api/music/audiobook/catalog/shelf'"),
      serverSrc.indexOf("if (pathname === '/api/music/audiobook/categories'")
    )
    assert.ok(shelfBlock.includes("if (!['kw', 'bili', 'mg', 'qq', 'wy'].includes(source))"))
    assert.ok(shelfBlock.indexOf("sendJson(req, res, 400") < shelfBlock.indexOf('getAudiobookShelf(source, nodeId)'))
  })

  it('保存后台配置时路径冲突校验必须先于内存配置修改，且目录校验失败/异常回滚内存', () => {
    const start = serverSrc.indexOf("if (pathname === '/api/config')")
    const block = serverSrc.slice(start, serverSrc.indexOf("if (pathname === '/api/config/backups'", start))
    const firstMutation = block.indexOf("global.lx.config.serverName = newConfig.serverName")
    assert.ok(firstMutation > 0)
    assert.ok(block.indexOf('failPath(\'后台管理路径与播放器路径不能相同\')') < firstMutation, '路径冲突校验应在修改内存配置之前')
    assert.ok(block.includes('configBeforeUpdate'))
    assert.ok(block.includes('restoreConfigSnapshot?.()\n                  res.writeHead(422'))
    assert.ok(block.includes('try { restoreConfigSnapshot?.() } catch'))
  })
})
