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
  assert.match(def, /'musicAccount\.playbackReport\.sources':\s*\{\s*wy:\s*true\s*\}/, '一期只开 wy')
  const types = read('src/types/config.d.ts')
  assert.match(types, /'musicAccount\.playbackReport\.enabled'\?: boolean/)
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
