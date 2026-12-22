/**
 * C 组降噪回归：巡检静默期内的「HTML 错误页」告警改走 recordSuppressed，不再刷 WARN。
 *
 * 生产 4 天 [WARN] 475 条中 411 条来自 userApi HTML 预判断（PATCH-A），几乎全在
 * 巡检静默期里由探针失败触发。改法只替换打日志动作：
 *   - 静默期 + HTML 错误页 → recordSuppressed（并入轮末按源摘要），不打 WARN
 *   - 非静默期            → 照旧 console.warn + syncLog.warn
 *   - 体积超限分支不压     → 保留 WARN
 * 控制流不动：releaseSlotOnce() 仍在回调前执行（用并发上限=1 连发两次来实测不泄漏）。
 */
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

// 必须在动态 import userApi 之前准备最小全局配置（userApi 依赖会在加载/执行期读它）
const tmpDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-html-quiet-'))
;(globalThis as any).lx = {
    config: {
        'system.allowUnsafeVM': false,
        'debug.enabled': false,
        'customSource.blockPrivateNetwork': false, // 测试用本机 HTTP 服务
        'proxy.enabled': false,
        users: [],
    },
    dataPath: tmpDataPath,
}
// 避免本机代理环境变量把请求带偏
delete process.env.HTTPS_PROXY
delete process.env.https_proxy

let userApi: any
let probeQuiet: any
let sourceActivity: any
let server: http.Server
let port = 0

const FIXTURE_SCRIPT = (target: string) => `/*!
 * @name quiet-fixture
 * @version 1.0.0
 */
lx.on('request', function (info) {
  return new Promise(function (resolve) {
    lx.request(${JSON.stringify(target)}, { timeout: 5000 }, function (err, resp, body) {
      resolve({
        err: err ? String(err.message || err) : '',
        code: err && err.code ? String(err.code) : '',
        body: typeof body === 'string' ? body.slice(0, 20) : '',
      })
    })
  })
})
lx.send('inited', { sources: { kw: { name: 'quiet-fixture', qualitys: ['128k'] } } })
`

async function loadFixture(owner: string, id: string, name: string, targetPath = '/err.html') {
    const res = await userApi.loadUserApi({
        id,
        name,
        script: FIXTURE_SCRIPT(`http://localhost:${port}${targetPath}`),
        enabled: true,
        allowUnsafeVM: false,
        owner,
    } as any)
    assert.equal(res.success, true, `fixture 应能正常加载: ${res.error}`)
    return res.apiInstance
}

/** 简单单源请求：让 fixture 脚本去拉一次 HTML 错误页，把脚本收到的回调结果带回来 */
function requestOnce(apiInstance: any) {
    return apiInstance.callRequest('url', 'kw', { type: 'musicUrl', musicInfo: { songmid: '1' } })
}

before(async () => {
    server = http.createServer((req, res) => {
        if (req.url === '/big.json') {
            // 用 text/plain 避免 needle 自动 JSON.parse（那样 body 会是对象而非字符串，量不到字节数）
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
            // 超过默认 8MB 上限的合法文本（非 HTML）→ 走体积超限分支，不该被静默
            res.end('{"pad":"' + 'x'.repeat(9 * 1024 * 1024) + '"}')
            return
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body>404 Not Found</body></html>')
    })
    await new Promise<void>(resolve => server.listen(0, resolve))
    port = (server.address() as any).port

    userApi = await import('../src/server/userApi')
    probeQuiet = await import('../src/server/probeQuiet')
    sourceActivity = await import('../src/server/sourceActivity')
})

after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
})

test('巡检静默期 + HTML 错误页：走 recordSuppressed 并入摘要，不打 WARN；并发槽正常归还', async () => {
    const owner = 'quiet-owner'
    const id = 'quiet-html.js'
    const api = await loadFixture(owner, id, '静默HTML源')

    // 并发上限=1：如果 releaseSlotOnce 没被调用，第二次请求将永远排队
    sourceActivity.setRequestLimit(owner, id, 1)

    const warns: any[][] = []
    const origWarn = console.warn
    console.warn = (...args: any[]) => { warns.push(args) }
    try {
        probeQuiet.beginProbeQuiet()
        const first = await requestOnce(api)
        assert.equal(first.code, 'EHTMLRESPONSE', 'HTML 错误页应仍按失败回调脚本')
        assert.match(first.err, /HTML 网页/)
        const summary = probeQuiet.endProbeQuiet()

        const htmlWarns = warns.filter(args => String(args[0] || '').includes('PATCH-A 预判断'))
        assert.equal(htmlWarns.length, 0, '静默期内 HTML 错误页不得再打 WARN')
        assert.equal(summary.total, 1, '应恰好记录 1 条被抑制的 HTML 告警')
        assert.match(summary.lines.join('\n'), /^quiet-fixture × 1/, '摘要应按源聚合（scope = 脚本 @name）')
        assert.match(summary.lines.join('\n'), /PATCH-A 预判断/, '摘要样本应保留线索')

        // 同源第二次（60s 节流窗口内不会再记日志，但仍须归还槽位、正常回调）
        const second = await Promise.race([
            requestOnce(api),
            new Promise<any>((_, reject) => setTimeout(() => reject(new Error('并发槽泄漏：第二次请求未完成')), 3000)),
        ])
        assert.equal(second.code, 'EHTMLRESPONSE')
    } finally {
        console.warn = origWarn
        probeQuiet.endProbeQuiet() // 兜底复位（若非静默则幂等）
        api.dispose()
    }
})

test('巡检静默期 + 体积超限（EBODYTOOLARGE）：WARN 保留，不被压', async () => {
    const owner = 'big-owner'
    const id = 'big-body.js'
    const api = await loadFixture(owner, id, '超限源', '/big.json')

    const warns: any[][] = []
    const origWarn = console.warn
    console.warn = (...args: any[]) => { warns.push(args) }
    try {
        probeQuiet.beginProbeQuiet()
        const res = await requestOnce(api)
        const summary = probeQuiet.endProbeQuiet()
        assert.equal(res.code, 'EBODYTOOLARGE', `超限应仍按失败回调脚本（实际 ${JSON.stringify(res)}）`)
        const bigWarns = warns.filter(args => String(args[0] || '').includes('超过上限'))
        assert.equal(bigWarns.length, 1, '体积超限分支在静默期也必须保留 WARN')
        assert.equal(summary.total, 0, '体积超限告警不得被 recordSuppressed 吞掉')
    } finally {
        console.warn = origWarn
        probeQuiet.endProbeQuiet()
        api.dispose()
    }
})

test('非静默期 + HTML 错误页：照旧打 WARN（console.warn + syncLog）', async () => {
    const owner = 'normal-owner'
    const id = 'normal-html.js'
    const api = await loadFixture(owner, id, '非静默HTML源')

    const warns: any[][] = []
    const origWarn = console.warn
    console.warn = (...args: any[]) => { warns.push(args) }
    try {
        assert.equal(probeQuiet.isProbeQuiet(), false)
        const res = await requestOnce(api)
        assert.equal(res.code, 'EHTMLRESPONSE')

        const htmlWarns = warns.filter(args => String(args[0] || '').includes('响应为 HTML 网页'))
        assert.equal(htmlWarns.length, 1, '非静默期 HTML 错误页必须照旧打一次 WARN')
        assert.match(String(htmlWarns[0][0]), /PATCH-A 预判断/)
    } finally {
        console.warn = origWarn
        api.dispose()
    }
})
