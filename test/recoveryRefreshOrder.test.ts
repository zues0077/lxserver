import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

/**
 * 换源恢复顺序的重排逻辑是纯函数式的（public/music/app.js，没有构建步骤）：
 * 按「切片 + vm」拉出来跑，确认播放中失败时「先原地重取链」排在「降音质」之前。
 */
const root = path.resolve(import.meta.dirname, '..')
const src = fs.readFileSync(path.join(root, 'public/music/app.js'), 'utf8')

const start = src.indexOf('if (!state.stageAdjusted && Array.isArray(state.steps))')
const end = src.indexOf('const currentPlatform = state.currentSong', start)
assert.ok(start >= 0 && end > start, '恢复顺序切片没找到')

const sandbox: any = { console: { log: () => { } } }
vm.createContext(sandbox)
vm.runInContext(`function reorder(state) {\n${src.slice(start, end)}\n}`, sandbox)
const { reorder } = sandbox

const baseState = (over: any = {}) => ({
  stageAdjusted: false,
  failureStage: 'resolve',
  steps: ['degrade', 'switch_platform', 'skip_next'],
  ...over,
})

test('播放中失败：刷新链排在最前，原有「先降音质」的相对顺序不变', () => {
  const st = baseState({ failureStage: 'playback' })
  reorder(st)
  assert.deepEqual(st.steps, ['refresh', 'degrade', 'switch_platform', 'skip_next'])
})

test('播放中失败：即便用户把降音质关掉（steps 无 degrade），仍会先重取一次链', () => {
  const st = baseState({ failureStage: 'playback', steps: ['switch_platform', 'skip_next'] })
  reorder(st)
  assert.deepEqual(st.steps, ['refresh', 'switch_platform', 'skip_next'])
})

test('取链阶段失败：不插 refresh（降音质/换源对它无意义，重取链也白搭）', () => {
  const st = baseState()
  reorder(st)
  assert.deepEqual(st.steps, ['degrade', 'switch_platform', 'skip_next'])
})

test('只重排一次：第二轮进恢复流程不会再把 refresh 顶到前面', () => {
  const st = baseState({ failureStage: 'playback' })
  reorder(st)
  st.steps = ['degrade', 'switch_platform']
  reorder(st)
  assert.deepEqual(st.steps, ['degrade', 'switch_platform'])
})
