import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.join(os.tmpdir(), 'lx-missing-track-test-' + Date.now())
const USER_PATH = path.join(ROOT, 'users')
fs.mkdirSync(USER_PATH, { recursive: true })
;(global as any).lx = {
  dataPath: ROOT,
  userPath: USER_PATH,
  config: {},
}

const ledger = import('../src/server/xiaoai/missingTrackLedger')

const song = { source: 'wy', songmid: 'abc123', name: '晴天', singer: '周杰伦' }
const song2 = { source: 'kg', songmid: 'xyz', name: '海阔天空', singer: 'Beyond' }

test('稳定键：平台+ID+歌手', async () => {
  const { missingKey } = await ledger
  assert.equal(missingKey(song), 'wy:abc123:周杰伦')
  assert.equal(missingKey({ name: '无名' }), ':name:无名:')
  assert.equal(missingKey({}), '')
})

test('记 3 次 → count=3；flush 落盘后重新载入仍在', async () => {
  const { noteMissing, listMissing, flushMissing, missingKey } = await ledger
  const u = 'u-missing-1'
  noteMissing(u, song, '没有可用音源（已自动换源）')
  noteMissing(u, song, '没有可用音源（已自动换源）')
  noteMissing(u, song, '没有可用音源（已自动换源）')
  assert.equal(listMissing(u).length, 1)
  assert.equal(listMissing(u)[0].count, 3)
  flushMissing(u)
  // 找到刚写的 data.json（用户目录名由 getUserDirname 决定，遍历找即可）
  const dataFiles: string[] = []
  for (const d of fs.readdirSync(USER_PATH)) {
    const p = path.join(USER_PATH, d, 'data.json')
    if (fs.existsSync(p)) dataFiles.push(p)
  }
  const hit = dataFiles.map(p => JSON.parse(fs.readFileSync(p, 'utf-8')))
    .find(j => Array.isArray(j.missingTracks) && j.missingTracks.some((e: any) => e.key === missingKey(song)))
  assert.ok(hit, 'missingTracks 应落盘')
  assert.equal(hit.missingTracks.find((e: any) => e.key === missingKey(song)).count, 3)
})

test('成功清账 / 手动忽略', async () => {
  const { noteMissing, clearMissing, listMissing, removeMissing, missingKey } = await ledger
  const u = 'u-missing-2'
  noteMissing(u, song2, '没有可用音源')
  assert.equal(listMissing(u).length, 1)
  clearMissing(u, song2)
  assert.equal(listMissing(u).length, 0)
  noteMissing(u, song2, '没有可用音源')
  removeMissing(u, missingKey(song2))
  assert.equal(listMissing(u).length, 0)
})
