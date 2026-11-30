/**
 * pendingAborts 登记泄漏回归（P1-1）
 *
 * 现象：/health 的 trackedSourceResources（= 各源 timers.size + pendingAborts.size）
 * 随开机时间单调上涨（1→472，源数稳定 42~44）。根因：abortFn 登记进 pendingAborts 后，
 * 只有 handleResponse 的正常响应路径会注销；timeout/guard/同步抛错/护栏拦截/cancelled 早退
 * 等「needle 不回调」路径只走 settle()，漏删 → 集合只增不减。
 *
 * 修法：把注销收敛进幂等的 settle()，保证所有终态都覆盖。
 * 本测试用源码文本断言锁住这条不变量，防止回退（createLxRequest 依赖 needle/沙箱，
 * 直接单测成本高，故与 sseof 回归测试同风格做静态锁定）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))

test('settle() 内必须注销 abortFn（pendingAborts 泄漏回归）', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'server', 'userApi.ts'), 'utf8')
  const start = src.indexOf('const settle = (): boolean => {')
  assert.ok(start >= 0, 'settle 定位失败')
  // 截取 settle 函数体（到下一个顶层 const/箭头定义前）
  const body = src.slice(start, start + 900)
  assert.match(body, /pendingAborts\?\.delete\(abortHolder\.fn\)/, 'settle() 必须从 pendingAborts 注销 abortFn')
  // 先 delete 再置 null 的幂等顺序
  const del = body.indexOf('pendingAborts?.delete(abortHolder.fn)')
  const nullAt = body.indexOf('abortHolder.fn = null')
  assert.ok(del >= 0 && nullAt > del, '必须先 delete 再置 null，保证幂等且不误删跳转重发的新 fn')
})

test('createLxRequest 的所有终态都必经 settle（泄漏覆盖面守卫）', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'server', 'userApi.ts'), 'utf8')
  // failOnce（timeout/guard/同步抛错/护栏拦截）
  assert.match(src, /const failOnce = \(err: any\) => \{\s*if \(!settle\(\)\) return/, 'failOnce 必须经 settle')
  // cancelled/disposed 早退
  assert.match(src, /if \(cancelled \|\| isDisposed\?\.\(\)\) \{ settle\(\); closeInflightOnce\(\); releaseSlotOnce\(\); return \}/, 'cancelled/disposed 早退必须经 settle')
  // 脚本主动 abort 也 settle
  assert.match(src, /return \(\) => \{\s*cancelled = true[\s\S]{0,400}settle\(\)/, '脚本 abort 返回函数必须经 settle')
})
