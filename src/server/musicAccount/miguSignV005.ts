/**
 * 咪咕 V005 签名（调用已 18/18 命中的 libmgsign.so native 真值器）。
 *
 * 算法本体由 E:\AI\Deva\lxserver\_migu_apk\_unicorn_final.py 单次整段 emu_start
 * 执行 libmgsign.so 的 mg_sign_start / mg_sign_append / mg_sign_end，
 * 已对全部 18/18 真机抓包样本命中（自检 mg_sign_native(b'abc', b'KEY'*32)
 * = 462DFAB0BAE54808C6ACCE3D6F8608BE）。
 * mg_sign_end 依赖 native 栈上残留字节，故必须走同一套 native 实现，不能用简化 MD5 代替。
 *
 * 每次签名只起一次子进程、单次 emu_start（非逐指令模拟），毫秒级完成。
 */
import { execFileSync } from 'child_process'
import * as fs from 'fs'

export const MIGU_V005_KEY =
  '308202333082019ca00302010202044d1d7f9c300d06092a864886f70d0101050500305e310b300906035504061302636e3110300e060355040813077369636875616e3110300e060355040713076368656e676475310d300b060355040a1304636d6363310d300b060355040b1304636d6363310d300b06035504031304636d6363301e170d3130313233313037303034345a170d3338303531383037303034345a305e310b300906035504061302636e3110300e060355040813077369636875616e3110300e060355040713076368656e676475310d300b060355040a1304636d6363310d300b060355040b1304636d6363310d300b06035504031304636d636330819f300d06092a864886f70d010101050003818d0030818902818100a56ec2c54275126dc995e63c0d2998c33cb476df96c3c7f5035df73aab12d51084d20107375f1a90bc07ea651e74b6f804b872649741221879c10aa3eaa684baeb6c7a8b86301f6ca000990b81aa2ec05fafbf26f7eb2d73f68d38e085d217eb3adf072e958954f38ac8606014a47feaf2b7ef13d3b7de45fe5cc811e2ecd1750203010001300d06092a864886f70d01010505000381810028db68e9444a0fcf105b62185f2d8376566cef607c037a568ec280071e95d38ad8302973fa498a0842af9b5341e1106ddf69b1f86ab5cb5b636182faa5707d27906013633d2db5a90a1c47d391a5cbba8099695fa40b47e44d5cab44973db85a42fbc1318ef42e257c97359a9b34be90dc6a1c3c085761c364d2ca9a8c275f1f'

const CLI_CANDIDATES = [
  '/server/server/musicAccount/_migu/v005_native_cli.py',
  'E:\\AI\\Deva\\lxserver\\_migu_apk\\_v005_native_cli.py',
]
const NATIVE_CLI = CLI_CANDIDATES.find(p => fs.existsSync(p))
const PYTHON_BIN = fs.existsSync('/server/server/musicAccount/_migu/v005_native_cli.py') ? 'python3' : 'python'

/** 对任意 signAppend 字节拼接 data 与证书小写 hex key 生成 V005 签名 */
export function mgSignRaw(data: Uint8Array, key: string = MIGU_V005_KEY): string {
  // 未对拍通过的签名路径显式禁用：必须走已 18/18 命中的 native 真值器，不做任何纯 JS 兜底
  if (!NATIVE_CLI) throw new Error('咪咕 V005 native 签名器缺失，未对拍通过的签名路径已禁用')
  const payload = JSON.stringify({ data_hex: Buffer.from(data).toString('hex'), key_hex: Buffer.from(key, 'utf8').toString('hex') })
  const out = execFileSync(PYTHON_BIN, [NATIVE_CLI], { input: payload, encoding: 'utf8', timeout: 5000 })
  const sign = JSON.parse(out).sign
  if (typeof sign !== 'string' || !/^[0-9A-F]{32}$/.test(sign)) {
    throw new Error('咪咕 V005 native 签名输出异常，未对拍通过的签名结果已禁用')
  }
  return sign
}

/** 组合 V005 请求签名：signUrl + ce + timestamp + body */
export function mgSignV005(signUrl: string, ce: string, timestamp: string, body: string): string {
  return mgSignRaw(Buffer.concat([Buffer.from(signUrl + ce + timestamp, 'utf8'), Buffer.from(body, 'utf8')]), MIGU_V005_KEY)
}
