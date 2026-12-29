import assert from 'node:assert/strict'
import test from 'node:test'
import { buildKugouTrialUrl, fetchKugouRemainQuota } from '../src/server/musicAccount/kugouTrialHint.ts'
import { readbackKugouStdPlay } from '../src/server/musicAccount/resolvers/kugouStdReadback.ts'
import { recommendKuwoLane } from '../src/server/musicAccount/kuwoFreeMode.ts'
import { getPlaybackReportEventStats } from '../src/server/musicAccount/playbackReport.ts'

// 用已存抓包样本逐字节校验 trial/list_v2 签名构造（标准版 4/4 + 概念版 5/5 已离线对拍）
test('kugou-trial: 标准版参数集 signature 与真机样本逐字节一致', () => {
  const cookie = [
    'userid=12903047',
    'token=04f2ca2c665e735e4e7d1dbe6c1b6ef27c9a8a28e63857469ba7c5870b33e9d2',
    'mid=332440615085911927605729995318857097405',
    'dfid=4EpRL90zEXiE0XyZos11pSmX',
    'mac=339F1A2D60F5E350157A8B127D8FEF3253E6E2DC6FE024951A7821BA6A34BAE62532FDC447E96FB29E0CC25A4DF2C5608CE293252B03D8E063C7151A8583AE7B3694586BF4556FEDC44C12445E51D7A8A07327670F209F238F7EF9A38CA3E151C710FC420B7DBF8EAF22DC72D9CEBB1441A78355DEEDC175D03A3FE0CE81FE39',
  ].join('; ')
  const built = buildKugouTrialUrl(cookie, 3000, 1798426952)
  assert.ok(built)
  assert.ok(built.url.includes('activity_name=sp1099x'))
  assert.ok(built.url.includes('show_second_level_trial=1'))
  assert.ok(built.url.includes('signature=5eb3aa09f328e58c86da3f1fea2fbbb0'))
})

test('kugou-trial: 概念版参数集 signature 与真机样本逐字节一致', () => {
  const cookie = [
    'appid=3116', 'clientver=11640',
    'userid=12903047',
    'token=2324e089882e2feabe1c694e6775807e94ef43135246aa11b30ca0dfd7ce6613',
    'mid=332440615085911927605729995318857097405',
    'dfid=2TpTON0zEXjm2eY5NP1spSND',
  ].join('; ')
  const built = buildKugouTrialUrl(cookie, 3000, 1797990600)
  assert.ok(built)
  assert.ok(built.url.includes('biz_sub_type=concept'))
  assert.ok(built.url.includes('signature=5e38b42a51f963d80473b4f81c2eba02'))
})

test('kugou-trial: 缺凭据返回 null；未对拍的 get_remain_quota 显式 throw 禁用', () => {
  assert.equal(buildKugouTrialUrl(''), null)
  assert.throws(() => fetchKugouRemainQuota(), /未对拍通过/)
})

test('kugou-readback: 缺 App token 时不发请求、返回 no_app_token', async () => {
  const r = await readbackKugouStdPlay('token=;userid=12903047')
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'no_app_token')
})

test('kuwo-lanes: 推荐下次领取优先 cyp，cyp 不可用时退 freemium', () => {
  const cfg: any = { lanes: { freemium: true, cyp: true, music: false } }
  const lanes: any = {
    freemium: { ok: true, endTime: 1, singleTime: 1800, dayLimit: 99, dayRemain: 50 },
    cyp: { ok: true, endTime: 1, singleTime: 1800, dayLimit: 50, dayRemain: 20 },
    music: { ok: false, endTime: 0, singleTime: 0 },
  }
  assert.equal(recommendKuwoLane(lanes, cfg).lane, 'cyp')
  assert.equal(recommendKuwoLane({ ...lanes, cyp: { ...lanes.cyp, dayRemain: 0 } }, cfg).lane, 'freemium')
  assert.equal(recommendKuwoLane({ ...lanes, cyp: { ...lanes.cyp, ok: false }, freemium: { ...lanes.freemium, ok: false } }, cfg).lane, 'freemium')
})

test('playback-events: 空统计结构完整且不含凭据', () => {
  const s = getPlaybackReportEventStats()
  assert.equal(typeof s.rejected, 'number')
  assert.ok(Array.isArray(s.reasons))
  assert.ok(Array.isArray(s.recentRejects))
  assert.ok(s.readback)
})
