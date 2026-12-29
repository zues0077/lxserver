/**
 * 前端播放上报 + 概念版气泡 —— 静态断言（纯读文件，不跑浏览器）
 *
 * 这些点是最容易在后续重构里被改坏的：
 *   1. index.html 的脚本顺序：listen_report.js 必须在 app.js 之后（依赖其全局 audio 等）
 *   2. listen_report.js 不写死阈值（读服务端 playbackReport.minSeconds）、不认 extra:* 通道
 *   3. listen_report.js 不给未登录（无 token）时发请求
 *   4. 服务端路由 + 配置键存在；默认开
 *   5. 概念版气泡：renderKugouLiteClaimGains 不再因 gainedHours=0 就删 data-gain-tip
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'

const ROOT = path.resolve(__dirname, '..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf-8')

test('index.html：listen_report.js 在 app.js 之后加载', () => {
  const html = read('public/music/index.html')
  const appIdx = html.indexOf('src="app.js"')
  const listenerIdx = html.indexOf('src="js/listen_report.js"')
  assert.ok(appIdx > 0 && listenerIdx > 0, '两个 script 标签都必须存在')
  assert.ok(listenerIdx > appIdx, 'listen_report.js 必须在 app.js 之后')
})

test('listen_report.js：阈值来自服务端配置，不硬编码 30 当唯一门槛', () => {
  const js = read('public/music/js/listen_report.js')
  assert.match(js, /\/api\/music\/config/, '必须从 /api/music/config 读配置')
  assert.match(js, /playbackReport\.minSeconds/, '必须读服务端下发的阈值')
  assert.match(js, /\/api\/music\/playback\/report/, '上报路径必须与新接口一致')
})

test('listen_report.js：只认账号取链，且无 token 不发请求', () => {
  const js = read('public/music/js/listen_report.js')
  assert.match(js, /account:' ?\+/, '必须按 account:<source> 判定账号链路')
  // 注释里会提到这些名字，断言只看可执行代码：去掉注释行再查
  const codeOnly = js.split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n')
  assert.ok(!/['"]extra:/.test(codeOnly), '不应出现任何 extra: 通道的认可分支')
  assert.match(codeOnly, /x-user-token/, '未带 token 时不能发请求（避免 401 弹登录失效）')
  assert.ok(!/localStorage/.test(codeOnly), '不做前端 localStorage 去重账本（服务端去重）')
})

test('服务端：路由、配置键、默认开', () => {
  const server = read('src/server/server.ts')
  assert.match(server, /pathname === '\/api\/music\/playback\/report' && req\.method === 'POST'/, '缺少路由')
  assert.match(server, /'playbackReport\.enabled':\s*global\.lx\.config\['musicAccount\.playbackReport\.enabled'\] !== false/, '/api/music/config 必须下发 playbackReport.enabled')
  const def = read('src/defaultConfig.ts')
  assert.match(def, /'musicAccount\.playbackReport\.enabled':\s*true/, 'playbackReport.enabled 默认必须为 true')
  assert.match(def, /'musicAccount\.playbackReport\.sources':\s*\{\s*wy:\s*true,\s*kglite:\s*false\s*\}/, 'wy 默认开、kglite 默认关（用户 2026-12-23 拍板）')
  const types = read('src/types/config.d.ts')
  assert.match(types, /'musicAccount\.playbackReport\.enabled'\?: boolean/)
})

test('listen_report.js：kglite 通道（mxid 透传 + 32 位 hex 校验）', () => {
  const js = read('public/music/js/listen_report.js')
  assert.match(js, /snap\.source !== 'wy' && snap\.source !== 'kglite' && snap\.source !== 'mg' && snap\.source !== 'tx' && snap\.source !== 'kg' && snap\.source !== 'kw'/, '白名单必须含 kglite、mg、tx、kg 与 kw')
  assert.match(js, /albumAudioId/, '上报 body 必须带 albumAudioId（服务端 upload_songs 的 mxid）')
  assert.match(js, /\[0-9a-f\]\{32\}/, 'kglite 的 songId 必须是 32 位 hex（hash）')
})

test('listen_report.js：咪咕畅听上报只在畅听模式内触发并带 sceneId', () => {
  const js = read('public/music/js/listen_report.js')
  assert.match(js, /getActiveMiguModelId/, '必须读取咪咕畅听当前场景 modelId')
  assert.match(js, /if \(!snap\.sceneId\) return false/, '非畅听模式（sceneId 为空）不上报咪咕')
  assert.match(js, /sceneId: snap\.sceneId \|\| ''/, '上报 body 必须透传 sceneId')
})

test('账号面板：听歌上报有分平台开关（网易云 + 酷狗概念版 + 咪咕）', () => {
  const js = read('public/app.js')
  assert.match(js, /id="wy-playback-source-wy"/, '缺少网易云分平台开关')
  assert.match(js, /id="wy-playback-source-kglite"/, '缺少酷狗概念版分平台开关')
  assert.match(js, /id="wy-playback-source-mg"/, '缺少咪咕分平台开关')
  assert.match(js, /srcPatch\.kglite = !!liteEl\.checked/, 'kglite 开关必须进保存 patch')
  assert.match(js, /srcPatch\.mg = !!mgEl\.checked/, 'mg 开关必须进保存 patch')
  assert.match(js, /kglite: '酷狗概念版'/, '摘要文案要认得 kglite')
  assert.match(js, /mg: '咪咕'/, '摘要文案要认得 mg')
  assert.match(js, /kg: '酷狗标准版'/, '摘要文案要认得 kg')
  assert.match(js, /kw: '酷我'/, '摘要文案要认得 kw')
  assert.match(js, /srcPatch\.kg = !!kgEl\.checked/, 'kg 开关必须进保存 patch')
  assert.match(js, /srcPatch\.kw = !!kwEl\.checked/, 'kw 开关必须进保存 patch')
})

test('listen_report.js：酷我 kw 时长上报通道（数字 rid + 账号取链）', () => {
  const js = read('public/music/js/listen_report.js')
  assert.match(js, /source === 'kw'/, '必须处理 kw 的 songId 提取')
  assert.match(js, /snap\.source === 'kw' && !\/\^\\d\+\$\/\.test/, 'kw 的 songId 必须是数字 rid')
})

test('meta 透传：kglite 搜索/归一化都要带上 albumAudioId', () => {
  const musicApp = read('public/music/app.js')
  assert.match(musicApp, /song\.source === 'kglite'/, 'cleanSongData 必须处理 kglite')
  assert.match(musicApp, /case 'kglite'/, 'formatSongToLxMusicStandard 必须处理 kglite')
  // 「已格式化」快路径提前 return，必须在那之前补 mxid，否则 kg/kgLite 会丢 albumAudioId
  const early = musicApp.indexOf("if (s.meta && s.meta.songId && s.id && (String(s.id).includes('_') || s.source === 'mg'))")
  const backfill = musicApp.indexOf('if (!s.meta.albumAudioId && (s.source === \'kg\' || s.source === \'kglite\'))')
  assert.ok(early > 0 && backfill > early, '快路径里要在 return 前补 albumAudioId')
  const agg = read('src/server/utils/aggregateSearch.ts')
  assert.match(agg, /MixSongID/, 'kglite 搜索结果必须映射 MixSongID')
  const userApi = read('src/server/userApi.ts')
  assert.match(userApi, /albumAudioId/, 'userApi 要把 albumAudioId 提到顶层')
  const server = read('src/server/server.ts')
  assert.match(server, /if \(!songInfo\.albumAudioId && meta\.albumAudioId\) songInfo\.albumAudioId = meta\.albumAudioId/, 'normalizeSongInfo 要给 kg/kgLite 回填 albumAudioId')
})

test('概念版气泡：gainedHours=0 不再删气泡，而是给出「今日未补领」说明', () => {
  const js = read('public/app.js')
  const start = js.indexOf('renderKugouLiteClaimGains(report, accounts) {')
  assert.ok(start > 0, '找不到 renderKugouLiteClaimGains')
  const body = js.slice(start, start + 6000)
  assert.match(body, /今日未补领/, '无新增时必须给出「今日未补领」提示')
  assert.match(body, /阈值/, '必须说明阈值')
  assert.match(body, /remainMap/, '必须用账号剩余时长解释原因')
  assert.match(js, /this\.renderKugouLiteClaimGains\(d\.claimReport, d\.accounts\)/, '调用处必须传入 accounts')
})

test('概念版账本气泡不得串到其它平台账号行（Bilibili / 汽水）', () => {
  const js = read('public/app.js')
  const start = js.indexOf('renderKugouLiteClaimGains(report, accounts) {')
  assert.ok(start > 0, '找不到 renderKugouLiteClaimGains')
  const body = js.slice(start, start + 6000)
  assert.match(body, /querySelectorAll\(['"]\.music-acc-item\[data-platform="kglite"\] \.music-acc-acct['"]\)/,
    '必须限定 kglite 卡片内的账号行，否则写 data-gain-tip 会串到 Bilibili / 汽水等平台')
  assert.doesNotMatch(body, /querySelectorAll\(['"]\.music-acc-acct['"]\)/,
    '不得再使用全局 .music-acc-acct 选择器')
})

test('网易云 / QQ / 酷我各有独立悬停气泡，Bilibili / 汽水保持无气泡', () => {
  const js = read('public/app.js')
  const css = read('public/style.css')
  assert.match(js, /renderNeteaseAccountGains[\s\S]*?row\.dataset\.wyTip\s*=/, '网易云必须写 data-wy-tip')
  assert.match(js, /renderTxAccountTips\(\)[\s\S]*?row\.dataset\.txTip\s*=/, 'QQ 必须写 data-tx-tip')
  assert.match(js, /renderKwAccountTips\(\)[\s\S]*?row\.dataset\.kwTip\s*=/, '酷我必须写 data-kw-tip')
  assert.match(js, /this\.renderTxAccountTips\(\)/, 'QQ 气泡必须接入渲染链路')
  assert.match(js, /this\.renderKwAccountTips\(\)/, '酷我气泡必须接入渲染链路')
  for (const attr of ['wy', 'tx', 'kw', 'kg', 'mg']) {
    assert.match(css, new RegExp(`\\[data-${attr}-tip\\]:hover::after`), `CSS 必须定义 data-${attr}-tip 气泡`)
  }
  assert.doesNotMatch(js, /data-(bili|soda)-tip/, 'Bilibili / 汽水不应有任务气泡')
})
