import type { Session } from '../session/index.js'

/**
 * 封闭的审批结果枚举（严格 fail-closed：仅 'allowed-once' 放行）
 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

export const APPROVAL_OUTCOMES: readonly ApprovalOutcome[] = [
  'allowed-once',
  'rejected',
  'cancelled',
  'unavailable',
] as const

/**
 * 会话级审批策略：
 * - 'ask'：派发给 approval/request waterfall（无回答器时 fail-closed 返回 'unavailable'）
 * - 'never'：确定性直接拒绝（'rejected'），不派发任何交互回答器（适配 CI / 无头自动模式）
 */
export type ApprovalPolicy = 'ask' | 'never'

export interface ApprovalRequest {
  readonly session: Session
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly argumentsSummary?: string
  readonly signal?: AbortSignal
}

export interface ApprovalRequestEvent extends ApprovalRequest {
  readonly requestId: string
}

export interface ApprovalConfig {
  defaultPolicy?: ApprovalPolicy
  /** 是否自动挂载高危工具审批守卫中间件（默认 true） */
  enableToolGuard?: boolean
  /** 始终需要审批的工具名列表（可选） */
  guardedTools?: string[]
  /** 额外的高危 Bash 命令正则匹配规则（可选） */
  highRiskBashPatterns?: RegExp[]
}

export interface PendingApproval {
  requestId: string
  sessionId: string
  toolName: string
  callId?: string
  reason?: string
  argumentsSummary?: string
  createdAt: number
}
