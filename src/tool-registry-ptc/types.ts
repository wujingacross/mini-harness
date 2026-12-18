/**
 * @deepseek-ai/dsh-tool-registry-ptc 类型契约
 */

export interface PtcDispatchStartEventData {
  rootCallId: string
  parentCallId: string
  subCallId: string
  name: string
  arguments: Record<string, unknown>
}

export interface PtcDispatchEventData extends PtcDispatchStartEventData {
  content: string
  isError: boolean
}

export interface PtcRegistryConfig {
  /** 每分钟超时预算允许的嵌套子调用次数（包含失败尝试），默认 1024 */
  maxSubCallsPerMinute?: number
  /** 同一程序中并发安全子工具的最大并行度，默认 10 */
  maxParallelSubCalls?: number
  /** 是否在插件加载时自动通过 ctx.tools.setRoot() 切换为 PTC 模式（默认 true） */
  mountRoot?: boolean
}

export interface ResolvedPtcRegistryConfig {
  maxSubCallsPerMinute: number
  maxParallelSubCalls: number
  mountRoot: boolean
}

export function resolvePtcConfig(config: PtcRegistryConfig = {}): ResolvedPtcRegistryConfig {
  const maxSubCallsPerMinute = config.maxSubCallsPerMinute ?? 1024
  const maxParallelSubCalls = config.maxParallelSubCalls ?? 10
  if (!Number.isInteger(maxSubCallsPerMinute) || maxSubCallsPerMinute < 1) {
    throw new RangeError('maxSubCallsPerMinute must be a positive integer')
  }
  if (!Number.isInteger(maxParallelSubCalls) || maxParallelSubCalls < 1) {
    throw new RangeError('maxParallelSubCalls must be a positive integer')
  }
  return {
    maxSubCallsPerMinute,
    maxParallelSubCalls,
    mountRoot: config.mountRoot !== false,
  }
}
