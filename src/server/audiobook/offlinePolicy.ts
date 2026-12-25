/**
 * 按源有声书离线缓存策略表（阶段 1 默认仅 B站小批量实测开启）。
 * 差异收敛在此：取链器、并发/间隔、权限判据、批量上限；不写死在下载队列。
 */
export interface AudiobookCachePolicy {
  enabled: boolean
  /** 取链方式：bili/kw/mg/wy/qq 直调专用取链器，避免 9 源换源探测与跨书污染 */
  resolverKind: 'bili' | 'kw' | 'mg' | 'wy' | 'qq' | 'gateway' | 'disabled'
  minGapMs: number
  /** 单用户同书单次入队上限 */
  maxChaptersPerEnqueue: number
  /** 是否允许单集手动缓存（批量上限为 0 时只支持单集） */
  allowSingle: boolean
  /** 风控连续失败阈值与冷却 */
  riskFailThreshold: number
  cooldownMs: number
}

export const AUDIOBOOK_CACHE_POLICY: Record<string, AudiobookCachePolicy> = {
  bili: {
    enabled: true,
    resolverKind: 'bili',
    minGapMs: 1800,
    maxChaptersPerEnqueue: 20,
    allowSingle: true,
    riskFailThreshold: 2,
    cooldownMs: 5 * 60 * 1000,
  },
  kw: {
    enabled: true,
    resolverKind: 'kw',
    minGapMs: 600,
    maxChaptersPerEnqueue: 20,
    allowSingle: true,
    riskFailThreshold: 2,
    cooldownMs: 2 * 60 * 1000,
  },
  mg: {
    enabled: true,
    resolverKind: 'mg',
    minGapMs: 300,
    maxChaptersPerEnqueue: 10,
    allowSingle: true,
    riskFailThreshold: 2,
    cooldownMs: 60 * 1000,
  },
  wy: {
    enabled: true,
    resolverKind: 'wy',
    minGapMs: 1200,
    maxChaptersPerEnqueue: 0, // 单集手动模式，不开批量
    allowSingle: true,
    riskFailThreshold: 2,
    cooldownMs: 5 * 60 * 1000,
  },
  qq: {
    enabled: true,
    resolverKind: 'qq',
    minGapMs: 1200,
    maxChaptersPerEnqueue: 0, // 单集手动模式，不开批量（66% 收费/单购）
    allowSingle: true,
    riskFailThreshold: 2,
    cooldownMs: 5 * 60 * 1000,
  },
  tx: { enabled: false, resolverKind: 'disabled', minGapMs: 0, maxChaptersPerEnqueue: 0, allowSingle: false, riskFailThreshold: 0, cooldownMs: 0 },
  tingreader: { enabled: false, resolverKind: 'disabled', minGapMs: 0, maxChaptersPerEnqueue: 0, allowSingle: false, riskFailThreshold: 0, cooldownMs: 0 },
}

/** 网关插件白名单：仅通过权限/试听归一实测的插件才开放小批量；ximalaya/legado 等有试听冒充免费实证的禁止 */
export const GATEWAY_OFFLINE_WHITELIST = new Set(['fanqie', 'qtfm', 'bookan', 'lizhi'])
export function gatewayPluginOf(source: string): string {
  const s = String(source || '')
  return s.startsWith('gateway:') ? s.slice(8) : ''
}
export function isGatewayOfflineAllowed(source: string): boolean {
  return GATEWAY_OFFLINE_WHITELIST.has(gatewayPluginOf(source))
}

export function cachePolicyOf(source: string): AudiobookCachePolicy {
  const found = AUDIOBOOK_CACHE_POLICY[String(source || '')]
  if (found) return found
  if (isGatewayOfflineAllowed(source)) {
    return {
      enabled: true,
      resolverKind: 'gateway',
      minGapMs: 400,
      maxChaptersPerEnqueue: 10,
      allowSingle: true,
      riskFailThreshold: 2,
      cooldownMs: 60 * 1000,
    }
  }
  return { enabled: false, resolverKind: 'disabled', minGapMs: 0, maxChaptersPerEnqueue: 0, allowSingle: false, riskFailThreshold: 0, cooldownMs: 0 }
}

/** 章节是否允许离线缓存：只收免费整集，拒 VIP/单购/试听/不可用 */
export function isOfflineEligible(chapter: any): boolean {
  if (!chapter || chapter.needPay === true || chapter._abNeedPay === true || chapter._abIsPreview === true) return false
  if (chapter.permission && chapter.permission !== 'free') return false
  if (chapter._abSampleDuration || chapter.sampleDuration) return false
  return true
}
