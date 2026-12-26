/**
 * 2026-11-25 交叉互审后 customSourceHandlers 修复回归测试（真实调用 handler + 临时 DATA_PATH）
 * 验证：
 *  1. 上传窄门禁：@name undefined（副本N）/ undefined 返回 400 INVALID_SOURCE_NAME；无 @name 的正常脚本可上传
 *  2. handleToggle 通用回滚：脚本加载抛普通错（非 timeout/REQUIRE_UNSAFE_VM）→ 200 success:false、enabled:false、disableReason 正确
 *  3. handleList 输出 autoDisabledSources（只含 states.json disabledSources 与 probe-status autoDisabled 的交集）
 *  4. handleDelete trashedBy='replace' → 回收站 reason 记录「同名替换删除」
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-hdl-fix-'))
const g = global as any
const prevLx = g.lx
const prevDataPath = process.env.DATA_PATH
process.env.DATA_PATH = tmp
g.lx = {
    dataPath: tmp,
    config: {
        'admin.password': 'admin123',
        'system.allowUnsafeVM': false,
        'customSource.probe.enabled': false,
    },
    event: { emit() {}, on() {}, off() {} },
}

import { handleUpload, handleToggle, handleList, handleDelete } from '../src/server/customSourceHandlers'

function mockReqRes(bodyObj: any, headers: Record<string, string> = {}) {
    const req: any = new PassThrough()
    req.headers = { 'content-type': 'application/json', ...headers }
    const chunks: Buffer[] = []
    const res: any = {
        statusCode: 200,
        headers: {} as Record<string, any>,
        writeHead(code: number, hdrs?: Record<string, any>) { this.statusCode = code; if (hdrs) Object.assign(this.headers, hdrs); return this },
        write(c: any) { chunks.push(Buffer.from(c)); return true },
        end(c?: any) { if (c) chunks.push(Buffer.from(c)) },
    }
    process.nextTick(() => { req.end(Buffer.from(JSON.stringify(bodyObj))) })
    return { req, res, read: () => JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
}

const mkLxScript = (name: string | null, bodyExtra: string) => `/*!
 * @name ${name || '占位'}
 * @version 1.0.0
 */
${name === null ? 'const __srcName = "无名脚本";\n' : ''}
const info = { name: ${name ? JSON.stringify(name) : '"无名脚本"'}, sources: { kw: { name: 'kw', type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } };
globalThis.lx = { EVENT_NAMES: { inited: 'inited' }, on() {}, send() {}, request() { return Promise.resolve({ body: {} }) }, utils: {} };
const send = (ev, data) => {};
${bodyExtra}
`
// lxserver loadUserApi 为脚本提供沙箱内 lx 全局；最小脚本用 inited 注册 sources 或调用 lx.send
const validNoNameScript = `
const lx = globalThis.lx || {};
` // 用 userApi 真实沙箱能接受的脚本格式：参考 userApi 注入的 lx 对象

// 直接探测 loadUserApi 期望的最小脚本：在其内部沙箱中提供 lx 全局
function makeScript(nameLine: string, throwInited: boolean) {
    return `/*!\n${nameLine} * @version 1.0.0\n */\nlx.send('inited', { status: true, sources: { kw: { name: '酷我', type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } });\n${throwInited ? "throw new Error('CONTRACT_ERROR test explode');\n" : ''}`
}

test('1. 上传窄门禁：undefined 脏名 400 拒绝，无 @name 正常脚本放行', async () => {
    const bad = makeScript(' * @name undefined（副本2）\n', false)
    const r1 = mockReqRes({ content: bad, filename: 'undefined（副本2）.js' }, { 'x-frontend-auth': 'admin123' })
    await handleUpload(r1.req, r1.res)
    const j1 = r1.read()
    assert.equal(r1.res.statusCode, 400, JSON.stringify(j1))
    assert.equal(j1.code, 'INVALID_SOURCE_NAME')

    // 无 @name 脚本：extractMetadata.name 为 undefined，走 filename 兜底生成 id
    const noName = `/*!\n * @version 1.0.0\n */\nlx.send('inited', { status: true, sources: { kw: { name: '酷我', type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } });\n`
    const r2 = mockReqRes({ content: noName, filename: '无标签正常源.js' }, { 'x-frontend-auth': 'admin123' })
    await handleUpload(r2.req, r2.res)
    const j2 = r2.read()
    assert.equal(r2.res.statusCode, 200, JSON.stringify(j2))
    assert.equal(j2.success, true)
    assert.equal(j2.id, '无标签正常源.js')
})

test('2. handleToggle 通用失败回滚：抛普通错的源启用失败回滚 enabled:false 且不报 requireUnsafe', async () => {
    const content = makeScript(' * @name 必挂测试源\n', true)
    const rUp = mockReqRes({ content, filename: '必挂测试源.js' }, { 'x-frontend-auth': 'admin123' })
    await handleUpload(rUp.req, rUp.res)
    const id = rUp.read().id
    assert.ok(id)

    const rT = mockReqRes({ id, enabled: true }, { 'x-frontend-auth': 'admin123' })
    await handleToggle(rT.req, rT.res)
    const jT = rT.read()
    assert.equal(rT.res.statusCode, 200)
    assert.equal(jT.success, false, '启用失败必须 success:false')
    assert.equal(jT.enabled, false)
    assert.ok(!jT.requireUnsafe, '普通错误不应弹 requireUnsafe: ' + JSON.stringify(jT))

    const sources = JSON.parse(fs.readFileSync(path.join(tmp, 'users', 'source', '_open', 'sources.json'), 'utf8'))
    const saved = sources.find((s: any) => s.id === id)
    assert.equal(saved.enabled, false)
    assert.equal(saved.disableReason, 'after-import', '原本 after-import 标签应保留')
})

test('3. handleList 输出 autoDisabledSources 交集', async () => {
    const dir = path.join(tmp, 'users', 'source', '_open')
    const srcPath = path.join(dir, 'sources.json')
    const sources = JSON.parse(fs.readFileSync(srcPath, 'utf8'))
    const target = sources[0]
    fs.writeFileSync(path.join(dir, 'states.json'), JSON.stringify({
        [target.id]: { disabledSources: ['kw', 'tx'] }
    }))
    fs.writeFileSync(path.join(dir, 'probe-status.json'), JSON.stringify({
        version: 1, updatedAt: Date.now(),
        sources: {
            [target.id]: {
                platforms: {
                    kw: { status: 'down', failCount: 3, autoDisabled: true },
                    tx: { status: 'down', failCount: 3, autoDisabled: false }
                }
            }
        }
    }))

    const rL = mockReqRes({}, { 'x-frontend-auth': 'admin123' })
    // handleList 用 req.url query 解析 username
    rL.req.url = '/api/custom-source/list?username=default'
    await (handleList as any)(rL.req, rL.res, 'default')
    const list = rL.read()
    assert.ok(Array.isArray(list), JSON.stringify(list))
    const item = list.find((s: any) => s.id === target.id)
    assert.deepEqual(item.autoDisabledSources, ['kw'], JSON.stringify(item))
    assert.deepEqual(item.disabledSources.sort(), ['kw', 'tx'])
})

test('4. handleDelete trashedBy=replace 写回收站 reason', async () => {
    const dir = path.join(tmp, 'users', 'source', '_open')
    const target = '无标签正常源.js'
    const rD = mockReqRes({ id: target, trashedBy: 'replace' }, { 'x-frontend-auth': 'admin123' })
    await handleDelete(rD.req, rD.res)
    assert.equal(rD.read().success, true)

    // 回收站元数据文件（sourceTrash.ts 的 index/trash.json）中能找到 reason
    const trashDir = path.join(dir, '.trash')
    const allFiles = fs.readdirSync(trashDir)
    const idxFile = allFiles.find(f => f.endsWith('.json'))
    assert.ok(idxFile, '应生成回收站元数据 json，实际文件：' + allFiles.join(','))
    const content = fs.readFileSync(path.join(trashDir, idxFile!), 'utf8')
    assert.ok(content.includes('同名替换删除'), '回收站元数据应包含替换删除原因：' + content)
})

test('5. handleToggle 源不存在返回 400 JSON，异常返回 200 JSON success:false（前端可直接展示中文原因）', async () => {
    const rMissing = mockReqRes({ id: 'not-exist-xyz-123', enabled: true }, { 'x-frontend-auth': 'admin123' })
    await handleToggle(rMissing.req, rMissing.res)
    assert.equal(rMissing.res.statusCode, 400)
    const jm = rMissing.read()
    assert.equal(jm.success, false)
    assert.ok(jm.message && jm.error)

    const rNoId = mockReqRes({ enabled: true }, { 'x-frontend-auth': 'admin123' })
    await handleToggle(rNoId.req, rNoId.res)
    assert.equal(rNoId.res.statusCode, 400)
    assert.equal(rNoId.read().success, false)
})

test.after(() => {
    process.env.DATA_PATH = prevDataPath
    g.lx = prevLx
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
})
