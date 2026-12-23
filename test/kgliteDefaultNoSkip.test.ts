/**
 * 概念版自动补领：默认不再「剩余够多就跳过」
 *
 * 背景（2026-12-23 用户定）：120 测试容器上 5 个号剩余 88~185 天，因为
 * musicAccount.kglite.minRemainHours 默认 24，每轮全跳过，账本 gainedHours 永远为 0，
 * 悬停气泡也被顺带删掉。用户要求默认不跳过（0 = 不限，每轮都补），
 * 与 17950 生产容器保持一致。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'

const SRC = path.resolve(__dirname, '..', 'src')

test('defaultConfig：minRemainHours 默认 0（不跳过）', () => {
  const text = fs.readFileSync(path.join(SRC, 'defaultConfig.ts'), 'utf-8')
  const m = /'musicAccount\.kglite\.minRemainHours'\s*:\s*([^,\n]+)/.exec(text)
  assert.ok(m, 'defaultConfig 必须定义 musicAccount.kglite.minRemainHours')
  assert.equal(m![1].trim().replace(/\/\/.*$/, '').trim(), '0')
})

test('getKugouLiteAutoClaimConfig：未配置时回落 0，显式 24 仍保留', async () => {
  const mod = require('../src/server/musicAccount')
  const saved = (global as any).lx
  try {
    ;(global as any).lx = { config: {} }
    assert.equal(mod.getKugouLiteAutoClaimConfig().minRemainHours, 0, '未配置时必须默认 0（每轮都补）')
    ;(global as any).lx = { config: { 'musicAccount.kglite.minRemainHours': 24 } }
    assert.equal(mod.getKugouLiteAutoClaimConfig().minRemainHours, 24, '显式配置的旧策略仍生效')
    ;(global as any).lx = { config: { 'musicAccount.kglite.minRemainHours': 'abc' } }
    assert.equal(mod.getKugouLiteAutoClaimConfig().minRemainHours, 0, '非法值回落 0')
  } finally {
    ;(global as any).lx = saved
  }
})

test('server.ts：minRemainHours 的三处回落值都是 0', () => {
  const text = fs.readFileSync(path.join(SRC, 'server', 'server.ts'), 'utf-8')
  const hits = text.match(/'musicAccount\.kglite\.minRemainHours'\]\s*\?\?\s*\d+|Number\.isFinite\(m\) \? Math\.min\(720, Math\.max\(0, Math\.floor\(m\)\)\) : \d+/g) || []
  assert.ok(hits.length >= 3, `期望至少 3 处回落，实际 ${hits.length}`)
  for (const h of hits) {
    assert.ok(/\?\?\s*0$|:\s*0$/.test(h), `回落值必须为 0：${h}`)
  }
})
