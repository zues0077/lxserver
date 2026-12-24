/**
 * A2/A3 独立安全复核后的回归契约（2026-12-24）：
 *  - A2 needle 路径必须自己逐跳 resolveGuard、follow_max: -1，禁止把 302 交给 needle 自动跟
 *  - A2 显式关闭 app 代理时不得被 HTTPS_PROXY 环境变量暗中拉回
 *  - A3 本地路径先解码再校验，卷内 lxserver 自身数据目录不放行
 */
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { checkTingCoverPath } from '../src/server/audiobook/tingreader'

const readSrc = (rel: string): string => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

test('A2: needle 路径禁用自动跟跳，每跳手工过 resolveGuard', () => {
  const src = readSrc('../src/server/coverProxy.ts')
  assert.match(src, /follow_max: -1/, '必须关掉 needle 的 follow_max（0 仍会跟一跳）')
  assert.match(src, /const hopGuard = await resolveGuard\(currentUrl\)/, '每跳先过 resolveGuard')
  assert.match(src, /currentUrl = new URL\(location, currentUrl\)\.toString\(\)/, '手工解析相对 Location')
  assert.doesNotMatch(src, /follow_max: COVER_MAX_REDIRECTS/, '不能再把重定向交给 needle 自动跟')
})

test('A2: 显式关闭 app 代理时不被环境变量兜底覆盖', () => {
  const src = readSrc('../src/modules/utils/proxy.js')
  assert.match(src, /explicitlyConfigured/, '按类别显式配置过就直接用其决定')
  assert.match(src, /if \(explicitlyConfigured\) return address \? buildAgent\(url, address\) : undefined/, 'enabled=false 时直接返回 undefined')
})

test('A3: 本地路径先解码再校验，编码穿越/lxserver 数据目录被拒', () => {
  const ok = [
    '/vol1/1000/audiobooks/cover/a.jpg',
    '/volume1/books/cover/b.png',
    '/vol1/1000/media/%E5%B0%81%E9%9D%A2.jpg',
  ]
  for (const p of ok) assert.equal(checkTingCoverPath(p).ok, true, `应放行: ${p}`)
  const bad: Array<[string, number]> = [
    ['/vol1/%2e%2e/%2e%2e/etc/passwd', 400],
    ['/vol1/%2e%2e/docker/lxserver/data/config.json', 400],
    ['/vol1/1000/media%2F..%2F..%2Fetc/passwd', 400],
    ['/vol1/1000/media%5c..%5c..%5cetc/passwd', 400],
    ['/vol1/1000/media/%00.jpg', 400],
    ['/vol1/%ZZ', 400],
    ['/vol1/1000/docker/lxserver/data/config.json', 403],
    ['/vol1/1000/docker/lxserver-verify/data/config.json', 403],
    ['/vol1/1000/docker/lxserver/cache/a.jpg', 403],
    ['/etc/passwd', 403],
  ]
  for (const [p, status] of bad) {
    const r = checkTingCoverPath(p)
    assert.equal(r.ok, false, `应拒绝: ${p}`)
    if (!r.ok) assert.equal(r.status, status, `状态码不符: ${p}`)
  }
})
