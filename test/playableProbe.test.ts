/**
 * 可播性探测的状态码分档（回归，纯本地 HTTP 桩，不发外部请求）。
 *
 * 背景（2026-12 调研）：
 *  - 403/404 等 4xx 是「确定拉不动」（DEFINITE_BAD），该判死；
 *  - 567 是 B站部分 CDN（腾讯 EdgeOne 前置）按节点拦截的响应，412 是 B站接口风控的
 *    HTTP 状态码。两者都是**临时性拒绝**，链接本身没坏：以前它们不判死、被当 ok 返回，
 *    于是被拒的链照样下发给 <audio> → 播放失败 → 换源循环。现在单独归 rate-limited。
 *  - 5xx / 429 / 超时仍按「未知」放行（soft-*），不能误杀慢 CDN。
 */
import test from 'node:test'
import assert from 'node:assert'
import http from 'node:http'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { probePlayableUrl } from '../src/server/utils/playableProbe'

const withServer = async <T,>(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  fn: (base: string) => Promise<T>,
): Promise<T> => {
  const server = http.createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as any
  try {
    return await fn(`http://127.0.0.1:${addr.port}`)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

const statusProbe = (status: number, contentType = 'application/octet-stream', extraHeaders: Record<string, string> = {}) =>
  withServer((_req, res) => {
    res.writeHead(status, { 'content-type': contentType, ...extraHeaders })
    res.end('x')
  }, async base => {
    const r = await probePlayableUrl(`${base}/a.m4s`, 800)
    assert.equal(r.status, status)
    return r
  })

test('567：单列 rate-limited（不是判死、也不是 ok）', async () => {
  const r = await statusProbe(567, 'text/html')
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'rate-limited')
  assert.equal(r.status, 567)
})

test('412：同样归 rate-limited', async () => {
  const r = await statusProbe(412, 'text/html')
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'rate-limited')
})

test('403/404 仍是确定判死（reason 保留 http-4xx，不影响 isDefinitelyUnplayable）', async () => {
  const r403 = await statusProbe(403, 'text/html')
  assert.equal(r403.ok, false)
  assert.equal(r403.reason, 'http-403')
  const r404 = await statusProbe(404)
  assert.equal(r404.reason, 'http-404')
})

test('5xx / 429 仍按未知放行（soft-*，不误杀慢 CDN）', async () => {
  const r503 = await statusProbe(503)
  assert.equal(r503.ok, true)
  assert.equal(r503.reason, 'soft-503')
  const r429 = await statusProbe(429)
  assert.equal(r429.ok, true)
  assert.equal(r429.reason, 'soft-429')
})

test('206 + 二进制：正常可播', async () => {
  const r = await statusProbe(206)
  assert.equal(r.ok, true)
})

test('302 跟随后落地 567 → 按最后一跳定 rate-limited（B站 PCDN 调度常见）', async () => {
  let hop2 = ''
  await withServer((req, res) => {
    if (req.url === '/origin') {
      res.writeHead(302, { location: `${hop2}/edge` })
      res.end()
      return
    }
    res.writeHead(567, { 'content-type': 'text/html' })
    res.end('blocked')
  }, async base => {
    hop2 = base
    const r = await probePlayableUrl(`${base}/origin`, 800)
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'rate-limited')
    assert.equal(r.status, 567)
  })
})

test('bilibili 取链：backupUrl/backup_url/backupUrls 都被收为候选（契约）', () => {
  const src = fs.readFileSync(
    fileURLToPath(new URL('../src/server/extraSources/bilibili.ts', import.meta.url)),
    'utf8',
  )
  // playurl 实测 backupUrl 是数组（[base 镜像, 另一镜像]），必须同时兼容字符串与数组
  assert.match(src, /backupUrl\?: string \| string\[\]/)
  assert.match(src, /backup_url\?: string \| string\[\]/)
  assert.match(src, /backupUrls\?: string\[\]/)
  assert.match(src, /backup_urls\?: string\[\]/)
  assert.match(src, /Array\.isArray\(v\)/, '字段可能是数组，不能按字符串硬读')
  assert.match(src, /backupUrls\?: string\[\]/, 'BilibiliStream 必须带 backupUrls')
  // 主链 + 备份按 host 去重，限制条数
  assert.match(src, /seenHosts\.has\(host\)/)
  assert.match(src, /backupUrls\.length >= 3/)
})
