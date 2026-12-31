/**
 * 酷狗标准版 h5_act_claim：从 h5_act_list 快照里挑「现在就能领」的档位。
 *
 * 独立成零依赖小文件（只 import type），方便单测直接跑纯逻辑，不用起 http/store 钩子。
 */
import type { KugouH5ActList } from './resolvers/kugouStdH5Act'

/**
 * 只挑 receive_status=0 且 have_points ≥ 该档 level_config.point 的档位，按档位升序。
 * 缺 level_config 时宁可不领也不猜（宁可少领，不能白打写接口）。
 */
export function pickClaimableLevels(list: KugouH5ActList): number[] {
  const points = Number(list.havePoints || 0)
  const cfgPoints = new Map<number, number>((list.levelConfig || []).map(c => [c.level, c.point]))
  const out: number[] = []
  for (const box of list.commonBox || []) {
    if (box.receiveStatus !== 0) continue
    const need = cfgPoints.get(box.level)
    if (need === undefined || points < need) continue
    out.push(box.level)
  }
  return out.sort((a, b) => a - b)
}
