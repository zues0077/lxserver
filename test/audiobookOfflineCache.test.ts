import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
;(globalThis as any).lx = { dataPath: 'E:/AI/lx-music/repo-au-rebase/_test_data' }
import { safeSegment, safeBookTitle, compareByOrder, estimateSpaceBytes, bookDirPath, chapterFilePath, quotaBytes, checkQuota } from '../src/server/audiobook/offlineIndex.ts'
import { cachePolicyOf, isOfflineEligible } from '../src/server/audiobook/offlinePolicy.ts'
import { sanitizeAudioHeaders, validateSearchBody, validateChaptersBody, validateAudioBody, normalizeGwPermission } from '../src/server/audiobook/gatewayContract.ts'

describe('有声书离线缓存索引与策略', () => {
  it('书名/路径安全化：防路径穿越且可读', () => {
    assert.equal(safeBookTitle('../../etc/passwd'), 'etc passwd')
    assert.equal(safeBookTitle('单田芳：白眉大侠（全本）'), '单田芳：白眉大侠（全本）')
    assert.equal(safeSegment('bili-mp|BV1xx'), `h_${safeSegment('bili-mp|BV1xx').slice(2)}`)
    assert.ok(bookDirPath('admin', 'bili', 'BV1UBUrzMEVu', '鬼吹灯').includes('鬼吹灯_'))
    assert.ok(chapterFilePath('admin', {
      source: 'bili', bookId: 'BV1UBUrzMEVu', bookTitle: '鬼吹灯', author: '', cover: '',
      chapterId: 'cid1', chapterTitle: '第1集', order: 3, durationSec: 100,
    }).split(/[\\/]/).pop()!.startsWith('003_'))
  })

  it('按原始章节顺序排序与空间估算', () => {
    const arr = [{ order: 3, chapterId: 'c' }, { order: 1, chapterId: 'a' }, { order: 2, chapterId: 'b' }]
    assert.deepEqual(arr.sort(compareByOrder).map(x => x.chapterId), ['a', 'b', 'c'])
    assert.ok(estimateSpaceBytes([3600, 3600], 2) > 100 * 1024 * 1024)
  })

  it('独立目录容量统计与配额护栏', () => {
    assert.ok(quotaBytes() > 0)
    const q = checkQuota('quota_test_user', quotaBytes() + 1)
    assert.equal(q.ok, false)
    assert.equal(q.limitBytes, quotaBytes())
  })

  it('阶段1仅 B站开放，且只收免费整集', () => {
    assert.equal(cachePolicyOf('bili').enabled, true)
    assert.equal(cachePolicyOf('bili').maxChaptersPerEnqueue, 20)
    assert.equal(cachePolicyOf('kw').enabled, true)
    assert.equal(cachePolicyOf('kw').resolverKind, 'kw')
    assert.equal(cachePolicyOf('mg').enabled, true)
    assert.equal(cachePolicyOf('mg').resolverKind, 'mg')
    assert.equal(cachePolicyOf('wy').enabled, true)
    assert.equal(cachePolicyOf('wy').maxChaptersPerEnqueue, 0)
    assert.equal(cachePolicyOf('wy').allowSingle, true)
    assert.equal(cachePolicyOf('qq').enabled, true)
    assert.equal(cachePolicyOf('qq').maxChaptersPerEnqueue, 0)
    assert.equal(cachePolicyOf('qq').allowSingle, true)
    assert.equal(cachePolicyOf('gateway:legado').enabled, false)
    assert.equal(cachePolicyOf('gateway:fanqie').enabled, true)
    assert.equal(cachePolicyOf('gateway:fanqie').maxChaptersPerEnqueue, 10)
    assert.equal(cachePolicyOf('gateway:qtfm').enabled, true)
    assert.equal(cachePolicyOf('gateway:bookan').enabled, true)
    assert.equal(cachePolicyOf('gateway:lizhi').enabled, true)
    assert.equal(cachePolicyOf('gateway:ximalaya').enabled, false)
    assert.equal(isOfflineEligible({ permission: 'free' }), true)
    assert.equal(isOfflineEligible({ permission: 'vip' }), false)
    assert.equal(isOfflineEligible({ permission: 'preview' }), false)
    assert.equal(isOfflineEligible({ needPay: true }), false)
    assert.equal(isOfflineEligible({ _abIsPreview: true }), false)
  })
})

describe('网关契约（向后兼容 + 最小必检）', () => {
  it('搜索兼容 books[]/items[] 与 title/bookTitle 别名', () => {
    const r = validateSearchBody({ books: [{ id: 'a', title: '书1' }, { id: 'b', bookTitle: '书2' }, { title: '缺id' }] })
    assert.equal(r.items.length, 2)
    assert.equal(r.issues.length, 1)
  })

  it('章节兼容 chapters[]/items[] 与分页游标', () => {
    const r = validateChaptersBody({ items: [{ chapter_id: 'c1', name: '第1集', duration: 120 }, { id: 'c2', title: '第2集' }], nextCursor: 'next' })
    assert.equal(r.chapters.length, 2)
    assert.equal(r.nextCursor, 'next')
  })

  it('取链 URL 白名单与 headers 清洗（CRLF/禁用头）', () => {
    assert.equal(validateAudioBody({ url: '/audio/stream?u=x', headers: { 'User-Agent': 'ok', 'X-Token': 't', Cookie: 'a=1', Host: 'evil', 'X-Bad': 'a\r\nb' } }).headers['Host'], undefined)
    assert.equal(sanitizeAudioHeaders({ Cookie: 'a=1', 'X-Bad': 'a\r\nb', Referer: 'javascript:alert(1)' })['X-Bad'], undefined)
    assert.equal(sanitizeAudioHeaders({ Cookie: 'a=1', Referer: 'javascript:alert(1)' }).Referer, undefined)
    assert.throws(() => validateAudioBody({ url: 'file:///etc/passwd' }))
  })

  it('网关权限归一识别试听/付费信号（F2）与 access 字段（D10）', () => {
    assert.equal(normalizeGwPermission({ free: true, title: '第1集_片段' }).permission, 'preview')
    assert.equal(normalizeGwPermission({ free: true, id: 'https://vod.xmcdn.com/audiopay/x.m4a?buy_key=abc' }).permission, 'vip')
    assert.equal(normalizeGwPermission({ free: false, isPreview: true }).permission, 'vip')
    assert.equal(normalizeGwPermission({ free: true, title: '第1集' }).permission, 'free')
    assert.equal(normalizeGwPermission({ access: 'paid', free: true }).permission, 'vip')
    assert.equal(normalizeGwPermission({ access: 'preview', free: true }).permission, 'preview')
    assert.equal(normalizeGwPermission({ access: 'unknown', free: true }).accessUnknown, true)
  })
})
