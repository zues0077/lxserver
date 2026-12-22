/**
 * 网易云「心动模式」（智能播放）后端适配测试
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeHeartbeatSong } from '../src/server/discover/neteaseHeartbeat'

const ROOT = path.resolve(import.meta.dirname, '..')
const src = fs.readFileSync(path.join(ROOT, 'src/server/discover/neteaseHeartbeat.ts'), 'utf8')

test('normalizeHeartbeatSong: 从 songInfo 结构（真实返回）解析歌曲', () => {
  const raw = {
    id: 1899829757,
    alg: 'Alg_AI_One_1905403429:1899829757_simArtist-RH',
    songInfo: {
      id: 1899829757,
      name: 'Raindrops (Intl. Version)',
      ar: [{ name: 'Katja Krasavice', id: 1 }, { name: 'Leony', id: 2 }],
      al: { name: 'Raindrops', picUrl: 'http://p3.music.126.net/x.jpg' },
      dt: 140600,
    },
  }
  const out = normalizeHeartbeatSong(raw)
  assert.ok(out)
  assert.equal(out.id, 1899829757)
  assert.equal(out.name, 'Raindrops (Intl. Version)')
  assert.equal(out.singer, 'Katja Krasavice、Leony')
  assert.equal(out.albumName, 'Raindrops')
  assert.equal(out.interval, '2:20')
  assert.equal(out.img, 'http://p3.music.126.net/x.jpg')
  assert.equal(out.source, 'wy')
})

test('normalizeHeartbeatSong: 顶层平铺字段（兜底）也能解析', () => {
  const raw = { id: 123, name: 'Test', artists: [{ name: 'A' }, { name: 'B' }], album: { name: 'Al', picUrl: 'http://x/y.jpg' }, duration: 200000 }
  const out = normalizeHeartbeatSong(raw)
  assert.ok(out)
  assert.equal(out.singer, 'A、B')
  assert.equal(out.interval, '3:20')
  assert.equal(out.albumName, 'Al')
})

test('normalizeHeartbeatSong: 缺 id 或缺歌名返回 null（data 里混有空壳项）', () => {
  assert.equal(normalizeHeartbeatSong({ name: 'only name' }), null)
  assert.equal(normalizeHeartbeatSong({ id: 1 }), null)
  assert.equal(normalizeHeartbeatSong({ alg: 'x', songInfo: { alg: 'y' } }), null)
  assert.equal(normalizeHeartbeatSong(null), null)
})

test('源码契约：请求参数名必须是 songId / playlistId / startMusicId（旧名 id/pid/sid 会 code=500）', () => {
  const call = src.slice(src.indexOf('/weapi/playmode/intelligence/list'))
  assert.ok(call.includes('songId: id'), 'songId 必须是请求参数名')
  assert.ok(call.includes('playlistId: pid'), 'playlistId 必须是请求参数名')
  assert.ok(call.includes('startMusicId: id'), 'startMusicId 必须是请求参数名')
  assert.ok(/type:\s*'fromPlayOne'/.test(call), 'type 固定 fromPlayOne')
  assert.ok(!/\bpid:\s*pid/.test(call), '不得再发送旧名 pid')
  assert.ok(!/\bsid:\s*id/.test(call), '不得再发送旧名 sid')
})

test('源码契约：响应 data[] 解析 songInfo 里的 ar/al/dt（不是旧平铺 artists/album/duration）', () => {
  assert.ok(src.includes('raw?.songInfo'), '必须优先读 songInfo')
  assert.ok(src.includes('src?.ar'), '歌手字段是 ar')
  assert.ok(src.includes('src?.al?.name'), '专辑名在 al.name')
  assert.ok(src.includes('src?.al?.picUrl'), '封面在 al.picUrl')
  assert.ok(src.includes('src?.dt'), '时长在 dt（毫秒）')
})

test('源码契约：上游会一次回 130+ 条，必须按请求 count 截断（避免整池塞给前端/音箱）', () => {
  const tail = src.slice(src.indexOf('const rawList'))
  assert.ok(/\.slice\(0,\s*safeCount\)/.test(tail), '归一化后必须 slice(0, safeCount)')
})
