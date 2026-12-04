/**
 * 小爱投播「服务端自主确认闭环」。
 *
 * 背景：docs/guide/xiaoai.md 明确「播放器页面必须保持打开，守望跑在浏览器里」；
 * 拉流守门（pullGuard）是一次性的，关页后就没有人再确认「到底在不在播」。
 *
 * 本模块在投播成功后由服务端自行定时采样 /status 的同一入口（xiaoAiService.getStatus），
 * 独立确认「已下发 → 已取流 → 已确认在播」。它只做观测与记录，不改任何播放行为：
 *  - 不重投、不静音抢断、不调音量（那些是 audible 行为变更，默认不做）；
 *  - 只在拿到明确的「在播」信号时记一条 playing（emitPlayingOnce 保证每 sid 一次）；
 *  - 只在拿到明确的失败信号时补记一条 failed；窗口内没确认不误判为失败（音箱起播可能慢）。
 *
 * 与前端 /status 轮询共用 emitPlayingOnce 的 sid 去重：谁先确认都行，不会重复记账。
 */

export interface ConfirmDeps {
  /** 本次投送的 stream sid（与流转事件关联） */
  sid: string
  /** 目标设备（空则服务端用默认设备） */
  deviceId: string
  /** 采样音箱状态（复用 xiaoAiService.getStatus） */
  getStatus: () => Promise<{ playing: boolean; positionMs?: number }>
  /** 本次是否已经拉到我们的流（复用 /status 的 streamPulled 判据） */
  isPulled: () => boolean
  /** 是否已经出现明确失败信号（复用 /status 的 streamFailed 判据） */
  isFailed: () => boolean
  /** 本次投送是否仍是最新（防止旧投送的确认污染新歌） */
  isStale: () => boolean
  /** 确认在播：记一条流转事件（emitPlayingOnce，返回是否真的记了） */
  markPlaying: (detail: string) => boolean
  /** 明确失败：补记一条流转事件 */
  markFailed: (detail: string) => void
  /** 可注入的定时器（测试用），默认 globalThis */
  timers?: {
    setInterval: typeof setInterval
    clearInterval: typeof clearInterval
  }
}

export type ConfirmResult = 'confirmed' | 'failed' | 'stale' | 'timeout'

const INTERVAL_MS = 3000
const MAX_SAMPLES = 6 // 18s 窗口，与守门的量级一致

/**
 * 启动服务端自主确认；返回一个 stop 函数供外部（新投送/停止）提前中止。
 * 结果通过 onDone 回调交回（不阻塞主流程）。
 */
export function startConfirm(
  deps: ConfirmDeps,
  onDone?: (result: ConfirmResult) => void,
): () => void {
  const timers = deps.timers || { setInterval, clearInterval }
  let samples = 0
  let done = false

  const finish = (result: ConfirmResult) => {
    if (done) return
    done = true
    timers.clearInterval(timer)
    onDone?.(result)
  }

  const tick = async () => {
    if (done) return
    if (deps.isStale()) {
      finish('stale')
      return
    }
    if (deps.isFailed()) {
      deps.markFailed('服务端确认：取流转码/播放失败')
      finish('failed')
      return
    }
    samples++
    try {
      const status = await deps.getStatus()
      if (done) return
      if (status?.playing && deps.isPulled()) {
        const sec = Math.round(Number(status.positionMs || 0) / 1000)
        deps.markPlaying(`服务端确认 · 进度 ${sec}s`)
        finish('confirmed')
        return
      }
    } catch {
      // 单次采样失败（设备离线/云接口抖动）不记失败，下一轮再看
    }
    if (samples >= MAX_SAMPLES) finish('timeout')
  }

  const timer = timers.setInterval(() => void tick(), INTERVAL_MS)
  return () => finish('stale')
}
