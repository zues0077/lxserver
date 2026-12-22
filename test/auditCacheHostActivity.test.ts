/**
 * 缓存体检（auditCache）未登记宿主活动 → 检查护栏复检误隔离（2026-12-21 / 2026-12-22 两次实测）。
 *
 * 复现：生产 12-21 17:52:54 隔离「多平台聚合音源」（体检窗口 17:50:30~17:56:42）、
 *      12-22 07:27:38 隔离「Hei Music B2」（D 组手动调 /api/music/cache/audit 做 1246 条全量扫描）。
 *      两次尖峰快照都是「慢回调：无」、无活跃音源——真凶是宿主自己在跑体检。
 * 根因：auditCache 没调 beginHostActivity，护栏复检门禁（sourceGuard 的 runProbe）只认 sourceProbe。
 *
 * 这组测试钉三件事：
 *   1. 体检运行期间 getActiveHostActivities() 含 fileCacheAudit，正常结束 / 中途抛异常都会摘掉；
 *   2. 护栏复检门禁对任意活跃宿主活动都跳过（含 fileCacheAudit），无活动时照旧返回 undefined；
 *   3. B1 skipSave 契约：体检循环里的 update 不落盘，整轮结束只 save 一次。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.join(os.tmpdir(), 'lx-audit-host-activity-test')
fs.rmSync(ROOT, { recursive: true, force: true })
fs.mkdirSync(path.join(ROOT, 'users'), { recursive: true })
;(global as any).lx = {
    dataPath: ROOT,
    userPath: path.join(ROOT, 'users'),
    config: { serverCacheLocation: 'data' },
}

/** 合成一段 31s / 8kHz 8bit 单声道 wav：MusicTagger 能解出时长，本地两条判据不拦 → 判 clean */
const writeWav = (p: string, seconds = 31, sampleRate = 8000) => {
    const n = sampleRate * seconds
    const buf = Buffer.alloc(44 + n)
    buf.write('RIFF', 0); buf.writeUInt32LE(36 + n, 4); buf.write('WAVE', 8)
    buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20)
    buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate, 28)
    buf.writeUInt16LE(1, 32); buf.writeUInt16LE(8, 34)
    buf.write('data', 36); buf.writeUInt32LE(n, 40); buf.fill(128, 44)
    fs.writeFileSync(p, buf)
}

const load = async () => {
    const fileCache = await import('../src/server/fileCache.js')
    const activity = await import('../src/server/sourceActivity.js')
    const guard = await import('../src/server/sourceGuard.js')
    return { fileCache, activity, guard }
}

const seedCache = async (fileCache: any, count: number) => {
    const dir = path.join(ROOT, 'cache', '_open')
    fs.mkdirSync(dir, { recursive: true })
    fileCache.indexManager.discard('_open', 'cache')
    for (let i = 0; i < count; i++) {
        writeWav(path.join(dir, `song${i}.wav`))
        fileCache.indexManager.update('_open', {
            id: `wy_${i}`, quality: '128k', filename: `song${i}.wav`,
            name: `测试歌${i}`, singer: '测试歌手', source: '', interval: '00:31', bitrate: 64,
        }, 'cache')
    }
}

test('体检进行中会登记 fileCacheAudit 宿主活动，正常结束自动摘掉', async () => {
    const { fileCache, activity } = await load()
    await seedCache(fileCache, 2)

    const seen: string[][] = []
    const report = await fileCache.auditCache({
        username: '_open', intervalMs: 1,
        onProgress: () => { seen.push(activity.getActiveHostActivities().map((h: any) => h.kind)) },
    })
    assert.equal(report.checked, 2, '两条都应被体检到')
    assert.ok(seen.length > 0, 'onProgress 应在循环里被调用')
    for (const kinds of seen) {
        assert.ok(kinds.includes('fileCacheAudit'), `体检进行中应含 fileCacheAudit，实际 ${JSON.stringify(kinds)}`)
    }
    const after = activity.getActiveHostActivities().map((h: any) => h.kind)
    assert.ok(!after.includes('fileCacheAudit'), '体检结束后宿主活动应已摘掉')
})

test('体检中途抛异常也必须摘掉 fileCacheAudit（finally 必达）', async () => {
    const { fileCache, activity } = await load()
    await seedCache(fileCache, 2)

    let during: string[] = []
    await assert.rejects(
        () => fileCache.auditCache({
            username: '_open', intervalMs: 1,
            onProgress: () => {
                during = activity.getActiveHostActivities().map((h: any) => h.kind)
                throw new Error('模拟中途异常')
            },
        }),
        /模拟中途异常/,
    )
    assert.ok(during.includes('fileCacheAudit'), '抛异常前循环内应含 fileCacheAudit')
    assert.ok(!activity.getActiveHostActivities().some((h: any) => h.kind === 'fileCacheAudit'),
        '抛异常后宿主活动仍必须被摘掉，否则护栏会永久跳过 CPU 复检')
})

test('B1 skipSave 契约：体检循环内不落盘，整轮结束只 save 一次', async () => {
    const { fileCache } = await load()
    await seedCache(fileCache, 3)

    let saves = 0
    const origSave = fileCache.indexManager.save.bind(fileCache.indexManager)
    fileCache.indexManager.save = (...args: any[]) => { saves++; return (origSave as any)(...args) }
    try {
        const report = await fileCache.auditCache({ username: '_open', intervalMs: 1 })
        assert.equal(report.checked, 3)
        assert.equal(saves, 1, `3 条 clean 走 skipSave 应只在结束时 save 1 次，实际 ${saves}`)
    } finally {
        fileCache.indexManager.save = origSave
    }
})

test('护栏复检门禁：任意活跃宿主活动都跳过，无活动时返回 undefined', async () => {
    const { activity, guard } = await load()
    // 无活动 → 照旧进入复检候选
    assert.equal(guard.pickBlockingHostActivity(activity.getActiveHostActivities()), undefined)

    // 体检进行中 → 跳过
    activity.beginHostActivity('fileCacheAudit', '缓存体检中（只读，共 1246 条）')
    const busy = guard.pickBlockingHostActivity(activity.getActiveHostActivities())
    assert.equal(busy?.kind, 'fileCacheAudit', '体检进行中必须拦下 CPU 复检')
    activity.endHostActivity('fileCacheAudit')

    // 巡检进行中 → 照旧跳过（原有行为不变）
    activity.beginHostActivity('sourceProbe', '巡检中（周期）')
    assert.equal(guard.pickBlockingHostActivity(activity.getActiveHostActivities())?.kind, 'sourceProbe')
    activity.endHostActivity('sourceProbe')

    // 停用源复检 → 也跳过（原来只认 sourceProbe 时会漏）
    activity.beginHostActivity('sourceDisabledProbe', '停用源复检中')
    assert.equal(guard.pickBlockingHostActivity(activity.getActiveHostActivities())?.kind, 'sourceDisabledProbe')
    activity.endHostActivity('sourceDisabledProbe')

    assert.equal(guard.pickBlockingHostActivity(activity.getActiveHostActivities()), undefined)
})
