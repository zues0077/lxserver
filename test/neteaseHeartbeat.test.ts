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

test('normalizeHeartbeatSong: 输出必须带 songmid 与 types/_types（取链/小爱投送依赖）', () => {
  const raw = {
    id: 1899829757,
    songInfo: {
      id: 1899829757,
      name: 'Raindrops',
      ar: [{ name: 'Katja' }],
      al: { name: 'X', picUrl: 'http://x/y.jpg' },
      dt: 140600,
    },
  }
  const out = normalizeHeartbeatSong(raw)
  assert.ok(out)
  assert.equal(out.songmid, '1899829757')
  assert.equal(out.meta.songmid, '1899829757')
  assert.ok(Array.isArray(out.types) && out.types.length > 0, 'types 至少要有 128k 兜底')
  assert.ok(out._types && typeof out._types === 'object', '_types 必须有')
  // songInfo 不带 privilege 时必须兜底出 128k/320k 两档
  assert.ok(out.types.some((t: any) => t.type === '128k'))
  assert.ok(out.types.some((t: any) => t.type === '320k'))
})

test('源码契约：跨源种子——非 wy 当前歌按 hint 歌名/歌手搜网易同名曲当种子', () => {
  // resolveHeartsSeed：云搜索找同名曲，优先去括号后缀的同名；失败返回 0 落纯画像流
  assert.ok(src.includes('export async function resolveHeartsSeed'), '必须有 resolveHeartsSeed')
  const seedFn = src.slice(src.indexOf('export async function resolveHeartsSeed'), src.indexOf('export async function fetchNeteaseHeartbeat'))
  assert.ok(seedFn.includes('/weapi/cloudsearch/get/web'), '用网易云搜索接口找种子')
  assert.ok(seedFn.includes('replace(/[（(].*?[)）]/g'), '同名比较要去掉 (Live) 之类括号后缀')
  assert.ok(/return 0\s*\n}/.test(seedFn), '搜不到时返回 0（落到纯红心画像流）')

  // fetchNeteaseHeartbeat：id 为空且有 hint 时先搜种子；仍为 0 也要能继续（songId:0）
  const fn = src.slice(src.indexOf('export async function fetchNeteaseHeartbeat'))
  assert.ok(fn.includes('hint?: { name?: string; singer?: string }'), 'fetchNeteaseHeartbeat 接受 hint')
  assert.ok(/if \(!id && \(hint\?\.name \|\| hint\?\.singer\)\)/.test(fn), 'id 为空且有 hint 时走去搜种子')
  assert.ok(fn.includes('resolveHeartsSeed(hint.name || \'\', hint.singer || \'\', cookie)'), '用歌名/歌手搜种子')
  assert.ok(/songId: id/.test(fn) && /startMusicId: id/.test(fn), '搜不到（id=0）仍要走 songId:0 纯画像流')
})

test('源码契约：路由透传 name/singer 给 fetchNeteaseHeartbeat', () => {
  const srv = fs.readFileSync(path.join(ROOT, 'src/server/server.ts'), 'utf8')
  const i = srv.indexOf('/api/music/modes/netease/heartbeat')
  const seg = srv.slice(i, i + 1600)
  assert.ok(seg.includes("searchParams.get('name')"), '路由要读 name')
  assert.ok(seg.includes("searchParams.get('singer')"), '路由要读 singer')
  assert.ok(seg.includes('fetchNeteaseHeartbeat(id, count, { name: seedName, singer: seedSinger })'), '把 name/singer 传给后端')
})

test('源码契约：上游会一次回 130+ 条，必须按请求 count 截断（避免整池塞给前端/音箱）', () => {
  const tail = src.slice(src.indexOf('const rawList'))
  assert.ok(/\.slice\(0,\s*safeCount\)/.test(tail), '归一化后必须 slice(0, safeCount)')
})

test('源码契约：前端不再要求当前歌必须是网易云（跨源可开）', () => {
  const js = fs.readFileSync(path.join(ROOT, 'public/music/js/platform_modes.js'), 'utf8')
  assert.ok(js.includes('function currentSongForSeed'), '必须有 currentSongForSeed')
  assert.ok(js.includes("if (s.source === 'wy')"), 'wy 源直接取 id')
  assert.ok(js.includes("return { id: 0, name, singer: String(s.singer || '').trim() }"), '非 wy 源退化为歌名+歌手')
  assert.ok(js.includes("'kw:' + seed.name + '\\t' + seed.singer"), 'option 形态 kw:<歌名>\\t<歌手>')
  assert.ok(js.includes("'kw:\\t'"), '无在播歌曲时 option 仍非空（纯画像流）')
  assert.ok(!js.includes("当前播放歌曲必须是网易云歌曲"), '旧的「必须是 wy」守卫必须已移除')
})
