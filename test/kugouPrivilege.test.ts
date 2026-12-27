import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyKugouPrivilege, primaryFailProcess, pickKugouCdnUrls, toAudiobookReason } from '../src/server/musicAccount/kugouPrivilege.ts'

test('酷狗权益归因：tracker 与 get_res_privilege/lite 共用一套语义', () => {
  assert.equal(classifyKugouPrivilege({ status: 2, priv_status: 0, fail_process: ['pkg', 'buy'] }, 128), 'VIP_REQUIRED')
  assert.equal(classifyKugouPrivilege({ status: 2, priv_status: 0, fail_process: ['pkg', 'buy'] }, 320), 'HQ_VIP_ONLY')
  assert.equal(classifyKugouPrivilege({ fail_process: ['preview'] }, 128), 'PREVIEW_ONLY')
  assert.equal(classifyKugouPrivilege({ error_code: 20028 }, 128), 'BAD_PARAMS')
  assert.equal(classifyKugouPrivilege({ status: 1, pay_type: 1 }, 128), 'VIP_REQUIRED')
  assert.equal(primaryFailProcess({ fail_process: ['auth', 'buy', 'vip'] }), 'buy')
  assert.equal(toAudiobookReason('HQ_VIP_ONLY'), 'VIP_REQUIRED')
  assert.equal(toAudiobookReason('BAD_PARAMS'), 'UNAVAILABLE')
  assert.equal(toAudiobookReason(null), '')
})

test('酷狗 CDN URL 列表提取', () => {
  const urls = pickKugouCdnUrls({ url: ['https://fs.youthandroid2.kugou.com/a.mgg', 'http://webfs.kugou.com/b.mgg', 'bad'] })
  assert.equal(urls.length, 2)
  assert.equal(pickKugouCdnUrls({ url: 'https://webfs.kugou.com/x' }).length, 1)
})
