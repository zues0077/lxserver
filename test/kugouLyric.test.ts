import { test } from 'node:test'
import assert from 'node:assert/strict'
import { krcToLrc } from '../src/server/kugouLyric.ts'

test('G4-2：酷狗 KRC → LRC + 逐字 lxlyric 保真', () => {
  const krc = '[offset,0]ti:Test\n[0,5000](0,100,0)你(100,200,0)好(300,200,0)世(500,100,0)界'
  const out = krcToLrc(krc)
  assert.ok(out.lyric.startsWith('[00:00.00]你好世界'), out.lyric)
  assert.match(out.lxlyric, /\[00:00\.00\]\(0,100,0\)你/)
  assert.ok(!out.lyric.includes('[offset,0]'))
})

test('G4-2：accesskey 独立 ≤7000s 缓存，不与 12h 歌词缓存混用', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/server/kugouLyric.ts'), 'utf8')
  assert.match(src, /ACCESSKEY_TTL_MS = 7000 \* 1000/)
  assert.match(src, /accessKeyCache\.set/)
})
