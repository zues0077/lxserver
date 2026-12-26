/**
 * 网易云 / 酷狗概念版「做任务提示」展示契约测试：
 *   - 后端 classifyTaskResult：签到日历标 info（不进分母），VIP成长任务部分完成标 warn（不被「未」字误判失败）
 *   - 后端账本写入 details 并随 getNeteaseBenefitsReport 返回；手动福利状态可读取
 *   - 概念版最近一次领取明细 saveKugouLiteLastRound/getKugouLiteLastRound：整轮写入、单号合并覆盖、重启后可读
 *   - 前端静态契约：不再用「未|异常」正则统计成功项；概念版听歌上报文案明确「不会领会员」
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-task-status-test-'))
process.env.DATA_PATH = tmpDir

const fakeStore = {
  getCookies: () => [],
  getMusicAccountDataDir: () => tmpDir,
}
const fakeCrypto = { weapi: () => ({ params: 'p', encSecKey: 'k' }), eapi: () => ({ params: 'p' }) }
const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  if (parent?.filename?.includes('musicAccount') && request === './store') return fakeStore
  if (request.includes('wy/utils/crypto')) return fakeCrypto
  return origLoad.call(this, request, parent, isMain)
}

const benefits = require('../src/server/musicAccount/neteaseBenefits')
const kgliteLedger = require('../src/server/musicAccount/kgliteLedger')

test('网易云任务分类：签到日历不计入完成分母，成长任务含「未完成」标 warn 而非 fail', () => {
  assert.equal(benefits.classifyTaskResult('签到日历', '本月已签 18 天').status, 'info')
  assert.equal(benefits.classifyTaskResult('VIP成长任务', '页面任务已提交（handle=true external=true）；VIP 任务 5/9 完成；未完成：每日分享(0/1)').status, 'warn')
  assert.equal(benefits.classifyTaskResult('云贝签到', '签到失败 code=-1').status, 'fail')
  assert.equal(benefits.classifyTaskResult('听歌得云贝', '今日已听满 10/10 首').status, 'done')
  assert.equal(benefits.classifyTaskResult('红心会员单曲', '已关闭').status, 'skip')
  assert.equal(benefits.classifyTaskResult('成长值', '成长值一键领取成功').status, 'ok')
})

test('网易云福利报告返回结构化 details（含旧账本自动归类）', () => {
  for (const f of fs.readdirSync(tmpDir)) {
    try { fs.unlinkSync(path.join(tmpDir, f)) } catch { /* 忽略 */ }
  }
  // 写一个旧格式账本（只有 results，无 details）验证兼容归类
  const now = new Date()
  const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  fs.writeFileSync(path.join(tmpDir, 'netease-benefits-ledger.json'), JSON.stringify({
    version: 1,
    days: {
      [key]: {
        date: key,
        updatedAt: Date.now(),
        accounts: [{
          id: 'acc1', label: '主号', ranAt: Date.now(),
          results: { '签到日历': '本月已签 9 天', '云贝签到': '今日已签到', 'VIP成长任务': 'VIP 任务 5/9 完成；未完成：分享(0/1)' },
        }],
      },
    },
  }), 'utf-8')
  const rep = benefits.getNeteaseBenefitsReport()
  const acc = rep.today.accounts.find((a: any) => a.id === 'acc1')
  assert.ok(acc, 'today 里应能找到刚写入的账号')
  assert.equal(acc.details['签到日历'].status, 'info')
  assert.equal(acc.details['VIP成长任务'].status, 'warn')
  assert.equal(acc.details['云贝签到'].status, 'done')
  const st = benefits.getNeteaseBenefitsManualState()
  assert.equal(st.running, false)
})

test('概念版最近一次领取明细：整轮覆盖写入、单号合并置顶', () => {
  kgliteLedger.saveKugouLiteLastRound({
    mode: 'auto',
    items: [
      { id: 'a', label: '主号', gainedHours: 12 },
      { id: 'b', label: '小号', skipped: true, reason: '剩余 31 小时，暂不需要补领' },
    ],
  })
  let lr = kgliteLedger.getKugouLiteLastRound()
  assert.equal(lr.mode, 'auto')
  assert.equal(lr.items.length, 2)

  kgliteLedger.saveKugouLiteLastRound({
    mode: 'single',
    item: { id: 'b', label: '小号', gainedHours: 3, steps: [{ name: '听歌领 VIP', ok: true, message: '+3 小时' }] },
  })
  lr = kgliteLedger.getKugouLiteLastRound()
  assert.equal(lr.mode, 'single')
  assert.equal(lr.items[0].id, 'b')
  assert.equal(lr.items[0].steps[0].message, '+3 小时')
  assert.ok(lr.items.some((i: any) => i.id === 'a'), '其它号最近一次结果保留')
})

test('前端源码契约：不再用正则猜签到成功数；概念版上报与领会员文案解耦', () => {
  const root = path.resolve(import.meta.dirname, '..')
  const appJs = fs.readFileSync(path.join(root, 'public/app.js'), 'utf-8')
  assert.ok(!appJs.includes("!/异常|失败|未|无权限|已过期/.test(String(results[n]))"), '不得再用正则误伤含「未」字的成功项')
  assert.ok(appJs.includes('renderKugouLiteTaskLines'), '概念版必须有行内常驻任务状态渲染')
  assert.ok(appJs.includes('不会领会员、也不增加每天 8 次的领取额度'), '概念版听歌上报须明确不影响领会员')
  assert.ok(appJs.includes('music-acc-task-line'), '账号行须包含常驻任务状态容器')
})
