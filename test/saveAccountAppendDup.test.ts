import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as store from '../src/server/musicAccount/store'
import { saveAccount } from '../src/server/musicAccount'

// store 首次调用时才确定数据目录（与 miguIdentify.test.ts 同一套做法）
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-acc-append-dup-'))
process.env.DATA_PATH = tmpDir

/**
 * 2026-12-29 用户实测踩到：咪咕点「＋ 添加备号 → 粘贴 Cookie」，粘的其实是**库里已有的主号**
 * （平台 uid 同一串），保存成功但列表还是 1 条。根因是 store.addCookie 仍按 uid/指纹认领已有条目
 * （这是刻意保留的去重，重登同一个号不该多出冷备），真正缺的是「说清发生了什么」。
 *
 * 这里用不联网的 Cookie 形状钉住三件事（咪咕那条链要问平台接口，形状同 uid 认领，用酷我/网易代替）：
 *   1) 显式 append 存「同一个号」→ 不新增条目、action 必须是 updated、message 必须点出「已有账号」；
 *   2) 显式 append 存「没见过的号」→ 新增条目、action=created；
 *   3) 同一份 Cookie 再存一次（cookieHash 命中）→ 同样不新增，且 message 同样说清。
 */

const KW_A = 'userid=111; kw_token=T1'
const KW_B = 'userid=222; kw_token=T2'
const WY_A = 'MUSIC_U=AAA1; __csrf=c1'

test('显式 append 存同一个号（uid 命中）：不新增条目，action=updated，message 点出「已有账号」', async () => {
  store.removeCookie('kw')
  const first = await saveAccount('kw', KW_A)
  assert.equal(first.success, true)
  assert.equal(store.listAccountItems('kw').length, 1)

  const again = await saveAccount('kw', KW_A, { append: true })
  assert.equal(again.success, true)
  assert.equal(store.listAccountItems('kw').length, 1, '同号不该多出一条')
  assert.equal(again.action, 'updated')
  assert.equal(again.created, false)
  assert.equal(again.matchedBy, 'uid')
  assert.match(again.message || '', /属于已有账号/, `message 必须点出是已有账号，实际：${again.message}`)
  assert.match(again.message || '', /没有新建账号/)
  store.removeCookie('kw')
})

test('显式 append 存没见过的号：新增条目，action=created，且不抢主账号', async () => {
  store.removeCookie('kw')
  const first = await saveAccount('kw', KW_A)
  assert.equal(first.success, true)

  const second = await saveAccount('kw', KW_B, { append: true, label: '小号 B' })
  assert.equal(second.success, true)
  assert.equal(second.action, 'created')
  assert.equal(second.created, true)
  assert.equal(store.listAccountItems('kw').length, 2)
  assert.match(store.getCookie('kw'), /userid=111/, '主账号不能被新备号顶掉')
  assert.match(second.message || '', /追加为冷备/)
  store.removeCookie('kw')
})

test('同一份 Cookie 再存一次（指纹命中）：不新增，message 同样说清没有新建账号', async () => {
  store.removeCookie('wy')
  await saveAccount('wy', WY_A)
  const again = await saveAccount('wy', WY_A, { append: true })
  assert.equal(again.success, true)
  assert.equal(store.listAccountItems('wy').length, 1)
  assert.equal(again.action, 'updated')
  assert.equal(again.matchedBy, 'cookie')
  assert.match(again.message || '', /没有新建账号/)
  store.removeCookie('wy')
})
