/**
 * 酷狗标准版免听积分档位领奖（h5_act_claim）：签名算法与档位挑选 —— 纯逻辑单测。
 *
 * 测试向量直接取自归档的两笔真机 h5_act_claim 抓包：
 *   D:\Deva\Deva\Agents\xiaomajiang\平板摸排五平台资料存档\02_酷狗音乐\
 *     freemode_key_hits_20270101.json
 * 两笔的 auth_sign 与 URL signature 已对拍 100% 命中（2027-01-01）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { kgH5AuthSign, kgH5UrlSignature } from '../src/server/musicAccount/resolvers/kugouStdH5Act.ts'
import { pickClaimableLevels } from '../src/server/musicAccount/kugouStdH5ActPick.ts'

test('h5_act_claim auth_sign：两笔真机抓包逐字命中', () => {
  // 抓包 1
  assert.equal(kgH5AuthSign(12903047, '3deec0f4-a2c1-4e24-92eb-fc0535d6e4dc'), 'da5807670f45751eaf71801735679a25')
  // 抓包 2
  assert.equal(kgH5AuthSign(12903047, '213d19d9-1b53-43d0-adb9-c6bf1d0a7461'), '9e20c854ad70692294f06c83d1a25adc')
})

test('h5_act_claim URL signature：双盐公式稳（固定向量，乱序参数同值、改 body/salt 必变）', () => {
  const params: Record<string, string | number> = {
    dfid: '-',
    q36: '3ab66fbe83f07cf3a8dadef110001821ac1d',
    appid: 1005,
    mid: 'mid_fixture',
    clientver: 20949,
    clienttime: 1798678290,
    uuid: '-',
    token: 'token_fixture',
  }
  const body = '{"kugouid":12903047,"mod":"battle_pass_level","para":{"receive_level":1,"receive_type":1}}'
  const expected = '6a6c5037af5fe84ff33b2b35fcbe9bc4'
  assert.equal(kgH5UrlSignature(params, body), expected)
  // 参数对象键序不应影响结果（公式里按 key 排序拼接）
  const reordered: Record<string, string | number> = {}
  for (const k of Object.keys(params).reverse()) reordered[k] = params[k]
  assert.equal(kgH5UrlSignature(reordered, body), expected)
  // 换 salt / 改 body 一个字节都必须换签名
  assert.notEqual(kgH5UrlSignature(params, body, 'otherSalt'), expected)
  assert.notEqual(kgH5UrlSignature(params, `${body} `), expected)
})

test('档位挑选：只挑 receive_status=0 且积分已达标的档', () => {
  const list: any = {
    ok: true,
    areaId: '02',
    havePoints: 22,
    levelConfig: [
      { level: 1, point: 2 },
      { level: 2, point: 20 },
      { level: 3, point: 40 },
      { level: 4, point: 100 },
    ],
    commonBox: [
      { level: 1, rewardType: 6, rewardId: 10, count: 1, receiveStatus: 1 }, // 已领
      { level: 2, rewardType: 6, rewardId: 5, count: 1, receiveStatus: 1 }, // 已领
      { level: 3, rewardType: 12, rewardId: 10, count: 1, receiveStatus: 0 }, // 未领但 40>22 不够
      { level: 4, rewardType: 6, rewardId: 6, count: 1, receiveStatus: 0 }, // 未领但 100>22 不够
    ],
  }
  assert.deepEqual(pickClaimableLevels(list), [])

  // 积分涨到 45：3 档可领（4 档仍不够）
  list.havePoints = 45
  assert.deepEqual(pickClaimableLevels(list), [3])

  // 积分涨到 200：3、4 档按档位升序都可领
  list.havePoints = 200
  assert.deepEqual(pickClaimableLevels(list), [3, 4])

  // 已领的档即使积分够也不会重复挑
  list.commonBox[2].receiveStatus = 1
  assert.deepEqual(pickClaimableLevels(list), [4])
})

test('档位挑选：缺少 level_config 时宁可不领也不猜', () => {
  const list: any = {
    ok: true,
    havePoints: 999,
    commonBox: [{ level: 1, rewardType: 6, rewardId: 10, count: 1, receiveStatus: 0 }],
  }
  assert.deepEqual(pickClaimableLevels(list), [])
})
