import type { Agent, AgentOptions } from '../agent/index.js'
import type { SessionEvent } from '../session/index.js'
import type { ContentBlock } from '../types/blocks.js'

export const ROOT_AGENT_NAME = 'lead'
export const CHILD_NAME_REGEX = /^[a-z][a-z0-9-]{0,31}$/

export type SubagentErrorCode =
  | 'INVALID_NAME'
  | 'DUPLICATE_NAME'
  | 'DEPTH_LIMIT_EXCEEDED'
  | 'CAPACITY_EXCEEDED'
  | 'PROVIDER_NOT_FOUND'
  | 'AGENT_NAME_NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'NOT_RESUMABLE'

export interface SubagentCapacity {
  readonly running: number
  readonly limit: number
}

export class SubagentError extends Error {
  readonly code: SubagentErrorCode

  constructor(message: string, code: SubagentErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SubagentError'
    this.code = code
  }
}

export interface SubagentCapabilities {
  readonly agentOptions: boolean
  readonly depthLimit: boolean
}

export interface ContinuableCreateRequest {
  readonly cwd?: string
  readonly sessionId: string
  readonly parent: Agent
  readonly signal?: AbortSignal
}

export interface ContinuableCreateSpec {
  readonly seed?: readonly SessionEvent[]
}

export interface SubagentProvider {
  readonly name: string
  readonly capabilities: SubagentCapabilities
  readonly inheritsParentContext: boolean
  prepareContinuable(request: ContinuableCreateRequest): Promise<ContinuableCreateSpec>
}

export type SubagentStopReason = 'completed' | 'aborted' | 'error'

export interface SubagentResult {
  readonly output: readonly ContentBlock[]
  readonly summary: string
  readonly stopReason: SubagentStopReason
  readonly error?: string
}

export interface SubagentActivationSpec {
  readonly provider: string
  readonly label: string
  readonly name?: string
  readonly prompt: ContentBlock[]
  readonly parent: Agent
  readonly agentOptions?: AgentOptions
  readonly maxDepth?: number
  readonly delivery?: 'parent' | 'caller'
  readonly signal?: AbortSignal
}

export interface SubagentActivation {
  readonly childId: string
  readonly name: string
  readonly result: Promise<SubagentResult>
  dispose(): Promise<void>
}

export interface SubagentMemberNames {
  readonly self: string
  readonly parent?: string
}

export interface SubagentDescendantEntry {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly label: string
  readonly provider: 'spawn' | 'fork'
  readonly parentId: string
  readonly depth: number
  readonly status: 'running' | 'inactive'
}

export interface SubagentRunInfo {
  readonly provider: string
  readonly childId: string
  readonly name: string
  readonly label: string
  readonly parentSessionId: string
}

export interface SubagentRunEndInfo {
  readonly childId: string
  readonly name: string
  readonly parentSessionId: string
  readonly result: SubagentResult
}

export type SubagentInterruptAuthority =
  | { readonly kind: 'user' }
  | { readonly kind: 'ancestor'; readonly agent: Agent }

export interface SubagentConfig {
  /** 允许的最大委派嵌套深度（根 Agent 深度为 0，默认 2） */
  maxDepth?: number
  /** 同一棵 Subagent 协作树内允许同时活跃的最多子智能体数（默认 16） */
  maxActiveSubagents?: number
  /** 默认子 Agent options */
  defaultAgentOptions?: AgentOptions
  /** 是否注册内置同进程 spawn / fork provider（默认 true） */
  enableInProcessProviders?: boolean
  /** 是否注册模型工具 subagent / subagent_fork / list_agents / send_message / wait_agent / interrupt_agent（默认 true） */
  enableTools?: boolean
}
