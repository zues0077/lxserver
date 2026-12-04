/**
 * 小爱投播「流转可视化」事件流。
 *
 * 只做观测，不参与任何播放决策：把一次投播从「已下发 → 音箱已取流 →
 * 已确认在播 / 失败」的关键节点记成事件，供管理页实时展示（SSE）或按
 * since 增量拉取。全部保存在内存，按用户隔离，带容量与 TTL 上限，避免
 * 长期运行后无界增长；不写盘、不新增数据文件。
 *
 * 事件只在 server.ts 已有的日志/状态节点上 emit，无额外网络请求。
 */

export type FlowStage = 'pushed' | 'pulled' | 'playing' | 'failed'

export interface FlowEvent {
  id: number
  sid: string
  stage: FlowStage
  song: string
  at: number
  deviceId?: string
  detail?: string
}

interface UserFlow {
  events: FlowEvent[]
  seq: number
  subscribers: Set<(event: FlowEvent) => void>
}

const CAPACITY = 200
const TTL_MS = 30 * 60 * 1000
const flows = new Map<string, UserFlow>()

/** sid → 投播上下文，供 stream 端点在「首次取流」时反查归属用户与歌名。 */
interface SidContext {
  username: string
  song: string
  deviceId?: string
}
const sidContexts = new Map<string, SidContext>()
/** 已经 emit 过 playing 的 sid，避免 /status 每次轮询都重复记一条。 */
const playingEmitted = new Set<string>()

/** 登记一次投播的 sid 上下文（在 emit pushed 前调用）。 */
export function rememberSid(sid: string, ctx: SidContext): void {
  if (!sid) return
  sidContexts.set(sid, ctx)
  if (sidContexts.size > CAPACITY) {
    const first = sidContexts.keys().next()
    if (!first.done) sidContexts.delete(first.value)
  }
}

/** 取 sid 上下文（取到后不删除：一次投播可能被多次读取）。 */
export function getSidContext(sid: string): SidContext | undefined {
  return sid ? sidContexts.get(sid) : undefined
}

/**
 * 设备确认在播时记一条 playing，每个 sid 只记一次。
 * 返回是否真的 emit 了。playingEmitted 与 sidContexts 一起做容量裁剪。
 */
export function emitPlayingOnce(sid: string, detail?: string): boolean {
  if (!sid || playingEmitted.has(sid)) return false
  const ctx = sidContexts.get(sid)
  if (!ctx) return false
  playingEmitted.add(sid)
  if (playingEmitted.size > CAPACITY) {
    const first = playingEmitted.values().next()
    if (!first.done) playingEmitted.delete(first.value)
  }
  emitFlow(ctx.username, { sid, stage: 'playing', song: ctx.song, deviceId: ctx.deviceId, detail })
  return true
}

function getUser(username: string): UserFlow {
  let flow = flows.get(username)
  if (!flow) {
    flow = { events: [], seq: 0, subscribers: new Set() }
    flows.set(username, flow)
  }
  return flow
}

function prune(flow: UserFlow, now: number): void {
  const cutoff = now - TTL_MS
  let i = 0
  while (i < flow.events.length && flow.events[i].at < cutoff) i++
  if (i > 0) flow.events.splice(0, i)
}

/** 记录一个流转事件，返回该事件（含自增 id）。 */
export function emitFlow(username: string, event: Omit<FlowEvent, 'id' | 'at'> & { at?: number }): FlowEvent {
  const flow = getUser(username)
  const now = event.at ?? Date.now()
  prune(flow, now)
  const full: FlowEvent = { ...event, id: ++flow.seq, at: now }
  flow.events.push(full)
  if (flow.events.length > CAPACITY) flow.events.splice(0, flow.events.length - CAPACITY)
  for (const cb of flow.subscribers) {
    try {
      cb(full)
    } catch {
      /* 单个订阅者异常不影响其他订阅者 */
    }
  }
  return full
}

/** 拉取事件：不传 since 返回当前缓冲全量；传 since 只返回 id 更大的增量。 */
export function listFlow(username: string, since = 0): FlowEvent[] {
  const flow = flows.get(username)
  if (!flow) return []
  prune(flow, Date.now())
  if (!since || since <= 0) return flow.events.slice()
  return flow.events.filter((e) => e.id > since)
}

/** 订阅实时事件，返回取消订阅函数。 */
export function subscribeFlow(username: string, cb: (event: FlowEvent) => void): () => void {
  const flow = getUser(username)
  flow.subscribers.add(cb)
  return () => {
    flow.subscribers.delete(cb)
  }
}

/** 仅供测试/清理：清空某用户事件（不动订阅）。 */
export function clearFlow(username: string): void {
  const flow = flows.get(username)
  if (flow) flow.events = []
}
