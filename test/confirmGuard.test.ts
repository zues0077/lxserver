import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startConfirm, type ConfirmDeps } from '../src/server/xiaoai/confirmGuard'

type TimerHandle = ReturnType<typeof setInterval>

// 手动时钟：不真的等待，收集 tick 后逐个触发
const fakeTimers = () => {
  const ticks: Array<() => void> = []
  let cleared = 0
  return {
    setInterval: ((fn: () => void) => { ticks.push(fn); return { id: ticks.length } as unknown as TimerHandle }) as typeof setInterval,
    clearInterval: (() => { cleared++ }) as typeof clearInterval,
    fire: async () => { for (const t of ticks.slice()) await t() },
    clearedCount: () => cleared,
  }
}

const base = (over: Partial<ConfirmDeps> = {}): ConfirmDeps => ({
  sid: 's1',
  deviceId: 'd1',
  getStatus: async () => ({ playing: false, positionMs: 0 }),
  isPulled: () => true,
  isFailed: () => false,
  isStale: () => false,
  markPlaying: () => true,
  markFailed: () => {},
  ...over,
})

test('确认在播：playing 且已拉流 → confirmed，只记一次 playing', async () => {
  const t = fakeTimers()
  let marked = ''
  const done: string[] = []
  startConfirm(base({
    getStatus: async () => ({ playing: true, positionMs: 5000 }),
    markPlaying: (detail) => { marked = detail; return true },
    timers: t,
  }), (r) => done.push(r))
  await t.fire()
  assert.equal(marked.includes('服务端确认'), true)
  assert.deepEqual(done, ['confirmed'])
})

test('未拉流不算确认：窗口内未确认走 timeout，不误记 failed', async () => {
  const t = fakeTimers()
  let failed = 0
  const done: string[] = []
  startConfirm(base({
    isPulled: () => false,
    getStatus: async () => ({ playing: true, positionMs: 0 }),
    markFailed: () => { failed++ },
    timers: t,
  }), (r) => done.push(r))
  for (let i = 0; i < 6; i++) await t.fire()
  assert.equal(failed, 0)
  assert.deepEqual(done, ['timeout'])
})

test('明确失败信号 → failed 且记一条 failed', async () => {
  const t = fakeTimers()
  let failed = ''
  const done: string[] = []
  startConfirm(base({
    isFailed: () => true,
    markFailed: (d) => { failed = d },
    timers: t,
  }), (r) => done.push(r))
  await t.fire()
  assert.ok(failed.includes('失败'))
  assert.deepEqual(done, ['failed'])
})

test('切歌（stale）→ 立即 stale，什么都不记', async () => {
  const t = fakeTimers()
  let marked = 0
  const done: string[] = []
  startConfirm(base({
    isStale: () => true,
    markPlaying: () => { marked++; return true },
    timers: t,
  }), (r) => done.push(r))
  await t.fire()
  assert.equal(marked, 0)
  assert.deepEqual(done, ['stale'])
})
