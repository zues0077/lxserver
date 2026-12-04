import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  emitFlow,
  listFlow,
  subscribeFlow,
  clearFlow,
  rememberSid,
  getSidContext,
  emitPlayingOnce,
} from '../src/server/xiaoai/flowTrace'

test('emit + list：按用户隔离，id 自增，since 增量', () => {
  clearFlow('u1')
  clearFlow('u2')
  const a = emitFlow('u1', { sid: 's1', stage: 'pushed', song: 'A' })
  const b = emitFlow('u1', { sid: 's1', stage: 'pulled', song: 'A' })
  const c = emitFlow('u2', { sid: 's2', stage: 'pushed', song: 'B' })
  assert.equal(a.id + 1, b.id)
  assert.equal(listFlow('u1').length, 2)
  assert.equal(listFlow('u2').length, 1)
  assert.deepEqual(listFlow('u1', a.id).map((e) => e.id), [b.id])
  assert.ok(c.id >= 1)
})

test('subscribe 实时收到事件，退订后不再收到', () => {
  clearFlow('sub')
  const got: string[] = []
  const off = subscribeFlow('sub', (e) => got.push(e.stage))
  emitFlow('sub', { sid: 'x', stage: 'pushed', song: 'X' })
  off()
  emitFlow('sub', { sid: 'x', stage: 'failed', song: 'X' })
  assert.deepEqual(got, ['pushed'])
})

test('sid 上下文 + playing 每 sid 只记一次', () => {
  clearFlow('play')
  rememberSid('sid-1', { username: 'play', song: '歌', deviceId: 'dev' })
  assert.equal(getSidContext('sid-1')?.song, '歌')
  assert.equal(emitPlayingOnce('sid-1'), true)
  assert.equal(emitPlayingOnce('sid-1'), false)
  const evs = listFlow('play')
  assert.equal(evs.length, 1)
  assert.equal(evs[0].stage, 'playing')
  assert.equal(evs[0].deviceId, 'dev')
})

test('容量上限：超过 200 条只保留最近 200', () => {
  clearFlow('cap')
  for (let i = 0; i < 250; i++) emitFlow('cap', { sid: 's', stage: 'pushed', song: 'n' + i })
  const evs = listFlow('cap')
  assert.equal(evs.length, 200)
  assert.equal(evs[0].song, 'n50')
  assert.equal(evs[evs.length - 1].song, 'n249')
})
