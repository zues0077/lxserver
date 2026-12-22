/**
 * A 组复核建议级小改的回归（巡检建 job / aborted / reportManualFailure 防御）。
 *
 * 这里守三件事：
 *   1. 建 job 阶段账本已标 removedAt 的源整源不再检索曲目、不再补写 states.json；
 *   2. 外层 catch 置 aborted 后，在途 probePlatform 返回成功也不能把平台「恢复」（不写 states.json）；
 *   3. reportManualFailure 遇到缺 platforms 的脏账本条目返回未计数，不抛错。
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
    startSourceProbe,
    runSourceProbe,
    removeProbeStatus,
    reportManualFailure,
    type ProbeTarget,
} from '../src/server/sourceProbe'

test('巡检建 job 阶段：账本已标 removedAt 的源不再检索曲目、不再补写 states.json', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-probe-rmvjob-'))
    const g = global as any
    const prev = g.lx

    const statusDir = path.join(tmp, 'users', 'source', '_open')
    fs.mkdirSync(statusDir, { recursive: true })
    // 残留 removedAt 的旧条目 + 幽灵禁用（autoDisabled=true 但 states.json 里没关）：
    // 没有建 job 阶段的 removedAt 检查，就会走旧禁用态补齐分支去写 states.json，并调 searchTestSong
    fs.writeFileSync(path.join(statusDir, 'probe-status.json'), JSON.stringify({
        version: 1,
        updatedAt: 0,
        sources: {
            'srcB.js': {
                name: '已删源',
                removedAt: Date.now() - 1000,
                removedReason: '删除接口删除（进回收站）',
                platforms: {
                    tx: { status: 'down', failCount: 0, lastCheckAt: 1, lastOkAt: 0, lastError: '', autoDisabled: true },
                    wy: { status: 'unknown', failCount: 0, lastCheckAt: 1, lastOkAt: 0, lastError: '', autoDisabled: false },
                },
            },
        },
    }, null, 2), 'utf-8')

    g.lx = {
        dataPath: tmp,
        config: {
            'customSource.probe.enabled': true,
            'customSource.probe.concurrency': 1,
            'customSource.probe.suspectBackoff': false,
            'customSource.probe.preferPlayRank': false,
            'customSource.probe.timeoutMs': 500,
        },
    }

    let searchCalls = 0
    let requestCalls = 0
    const target: ProbeTarget = {
        owner: 'open',
        id: 'srcB.js',
        name: '已删源',
        platforms: ['tx', 'wy'],
        callRequest: async () => { requestCalls++; return '' },
    }
    startSourceProbe({
        listTargets: () => [target],
        unload: () => {},
        getCachedSongs: () => [],
        searchTestSong: async () => { searchCalls++; return [] },
    })

    try {
        // 传 only 跳过轮首账本自愈（自愈会把「文件仍在+有 removedAt」当 C1 清标记，走另一条路径）
        const result = await runSourceProbe({ only: [{ owner: 'open', id: 'srcB.js' }] })
        assert.ok(!result.message.startsWith('巡检异常'), `巡检不能异常退出: ${result.message}`)
        assert.strictEqual(searchCalls, 0, '已标移除的源不应再调 searchTestSong')
        assert.strictEqual(requestCalls, 0, '已标移除的源不应再发起取链探测')
        assert.strictEqual(result.platformsChecked, 0, '已标移除的源不计 platformsChecked')
        assert.strictEqual(fs.existsSync(path.join(statusDir, 'states.json')), false, '不应为已删源补写 states.json')
        const after = JSON.parse(fs.readFileSync(path.join(statusDir, 'probe-status.json'), 'utf-8'))
        assert.ok(after.sources['srcB.js'].removedAt, 'removedAt 标记应保留（由下一轮自愈剪除）')
    } finally {
        if (prev === undefined) delete g.lx
        else g.lx = prev
        fs.rmSync(tmp, { recursive: true, force: true })
    }
})

test('外层 catch 置 aborted 后，在途探测成功也不能把平台恢复（不写 states.json）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-probe-abort-'))
    const g = global as any
    const prev = g.lx

    const statusDir = path.join(tmp, 'users', 'source', '_open')
    fs.mkdirSync(statusDir, { recursive: true })
    fs.writeFileSync(path.join(statusDir, 'probe-status.json'), JSON.stringify({
        version: 1,
        updatedAt: 0,
        sources: {
            'okA.js': {
                name: '在途源A',
                platforms: {
                    tx: { status: 'unknown', failCount: 1, lastCheckAt: 1, lastOkAt: 0, lastError: '', autoDisabled: true },
                },
            },
            'boomB.js': {
                name: '抛错源B',
                platforms: {
                    wy: { status: 'unknown', failCount: 0, lastCheckAt: 1, lastOkAt: 0, lastError: '', autoDisabled: false },
                },
            },
        },
    }, null, 2), 'utf-8')
    // states.json 里 tx 已关（手动+自动同源）：不存在幽灵禁用补齐，建 job 阶段不会写盘
    const statesPath = path.join(statusDir, 'states.json')
    fs.writeFileSync(statesPath, JSON.stringify({ 'okA.js': { disabledSources: ['tx'] } }, null, 2), 'utf-8')

    g.lx = {
        dataPath: tmp,
        config: {
            'customSource.probe.enabled': true,
            'customSource.probe.concurrency': 2,
            'customSource.probe.verifyLink': false,
            'customSource.probe.suspectBackoff': false,
            'customSource.probe.preferPlayRank': false,
            'customSource.probe.throttleMs': 0,
            'customSource.probe.timeoutMs': 2000,
            'customSource.probe.testSongs': {
                tx: { songmid: 'tx-song' },
                wy: { songmid: 'wy-song' },
            },
        },
    }

    // 目标 A：探测 60ms 后成功返回（在途）
    const targetA: ProbeTarget = {
        owner: 'open',
        id: 'okA.js',
        name: '在途源A',
        platforms: ['tx'],
        callRequest: async () => {
            await new Promise(r => setTimeout(r, 60))
            return 'https://example.com/okA.mp3'
        },
    }
    // 目标 B：probePlatform 读 qualities 时抛错（在 try 之外）→ 该 worker reject → 外层 catch 置 aborted
    const targetB: any = {
        owner: 'open',
        id: 'boomB.js',
        name: '抛错源B',
        platforms: ['wy'],
        callRequest: async () => '',
    }
    Object.defineProperty(targetB, 'qualities', {
        get() { throw new Error('boom-qualities') },
    })

    startSourceProbe({
        listTargets: () => [targetA, targetB],
        unload: () => {},
        getCachedSongs: () => [],
    })

    try {
        const result = await runSourceProbe({ firstProbe: true })
        assert.ok(result.message.startsWith('巡检异常'), `本轮应因抛错异常退出: ${result.message}`)
        // 等在途 worker 的 probePlatform 返回并走到 if (aborted) return
        await new Promise(r => setTimeout(r, 300))
        const states = JSON.parse(fs.readFileSync(statesPath, 'utf-8'))
        assert.deepEqual(states['okA.js'].disabledSources, ['tx'], 'aborted 后不应把在途成功的平台重新开启')
    } finally {
        if (prev === undefined) delete g.lx
        else g.lx = prev
        fs.rmSync(tmp, { recursive: true, force: true })
    }
})

test('reportManualFailure：账本条目缺 platforms（脏数据）时不抛错、返回未计数', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-probe-man-'))
    const g = global as any
    const prev = g.lx

    const statusDir = path.join(tmp, 'users', 'source', '_open')
    fs.mkdirSync(statusDir, { recursive: true })
    fs.writeFileSync(path.join(statusDir, 'probe-status.json'), JSON.stringify({
        version: 1,
        updatedAt: 0,
        sources: { 'srcC.js': { name: '缺 platforms 的脏条目' } },
    }, null, 2), 'utf-8')

    g.lx = {
        dataPath: tmp,
        config: { 'customSource.probe.enabled': true },
    }

    try {
        const r = reportManualFailure({
            owner: 'open', sourceId: 'srcC.js', sourceName: '缺 platforms 的脏条目',
            platform: 'tx', error: 'getaddrinfo ENOTFOUND', hasControlGroup: true,
        })
        assert.deepEqual(r, { counted: false, disabled: false, failCount: 0 })
    } finally {
        if (prev === undefined) delete g.lx
        else g.lx = prev
        fs.rmSync(tmp, { recursive: true, force: true })
    }
})
