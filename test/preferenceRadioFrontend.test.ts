/**
 * 喜好电台前端契约回归（静态断言）
 *
 * preference_radio.js 用动态 DOM 注入向导与侧栏入口，index.html 只加一个 script 标签。
 * 这里守住几个易漂移的契约：
 *   1) script 必须在 app.js 之后引入（依赖 window.updatePlaylist / setPlayMode）；
 *   2) showToast 调用签名与 app.js 一致 (type, message[, duration])；
 *   3) 首启标志 / 喜好存储 key 稳定；
 *   4) 接入播放器用的是 window.updatePlaylist 且 shouldAddToDefault=false（不污染默认列表）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const html = fs.readFileSync(path.join(ROOT, 'public/music/index.html'), 'utf8')
const js = fs.readFileSync(path.join(ROOT, 'public/music/js/preference_radio.js'), 'utf8')

test('index.html：preference_radio.js 在 app.js 之后引入', () => {
  const appPos = html.indexOf('<script src="app.js"></script>')
  const prefPos = html.indexOf('<script src="js/preference_radio.js"></script>')
  assert.ok(appPos >= 0, '找不到 app.js script 标签')
  assert.ok(prefPos >= 0, '找不到 preference_radio.js script 标签')
  assert.ok(prefPos > appPos, 'preference_radio.js 必须在 app.js 之后（依赖其播放器函数）')
})

test('preference_radio.js：首启标志与喜好存储 key 稳定', () => {
  assert.ok(js.includes("'lx_radio_onboarded'"), '首启标志 key 应为 lx_radio_onboarded')
  assert.ok(js.includes("'lx_radio_tags'"), '喜好存储 key 应为 lx_radio_tags')
  assert.ok(js.includes("localStorage.getItem(ONBOARDED_KEY) === '1'"), '首启判定应读 onboarded 标志')
})

test('preference_radio.js：showToast 调用带 type 参数（与 app.js 签名一致）', () => {
  const calls = js.match(/showToast\([^)]*\)/g) || []
  assert.ok(calls.length >= 1, '应至少有一处 showToast')
  for (const c of calls) {
    // 第一个参数必须是字符串字面量 type：'info' | 'success' | 'error' | 'warning'
    assert.match(c, /showToast\(\s*'(info|success|error|warning)'\s*,/, `showToast 调用缺少 type 参数: ${c}`)
  }
})

test('preference_radio.js：用 window.updatePlaylist 接入且不应加入默认列表', () => {
  assert.ok(js.includes('window.updatePlaylist'), '应调用 window.updatePlaylist')
  assert.ok(js.includes("'preference_radio'"), 'scope 应为 preference_radio')
  assert.ok(/updatePlaylist\(list, 0, 'preference_radio', false\)/.test(js), 'shouldAddToDefault 应为 false，不污染默认列表')
  assert.ok(js.includes("window.setPlayMode('random')"), '应为电台切换到随机播放')
})

test('preference_radio.js：跳过与重设入口齐全', () => {
  assert.ok(js.includes('pref-radio-skip'), '缺少跳过按钮')
  assert.ok(js.includes('pref-radio-save'), '缺少开始播放按钮')
  assert.ok(js.includes('tab-pref-radio'), '缺少侧栏喜好电台入口')
})
