import type { ContentBlock } from './blocks.js'
import type { StreamChunk, TokenUsage } from './stream.js'

export const SESSION_FORMAT_VERSION = 1

/** 会话头部元数据：不可变的会话级别信息（独立于事件流存储） */
export interface SessionHeader {
  id: string
  version: number
  createdAt: number
  cwd?: string
  parentSession?: string
  subagent?: {
    provider: 'spawn' | 'fork'
    name: string
    label?: string
    rootSessionId: string
    depth: number
  }
}

/** 对话轮次（Turn）的触发来源 */
export type TurnTrigger =
  | { kind: 'message'; source: string }   // 用户输入新消息
  | { kind: 'continuation' }              // 未完成任务自动续接
  | { kind: 'injection'; source: string } // 外部环境/系统事件主动注入

/** 对话轮次（Turn）的结束原因 */
export type TurnEndReason =
  | { kind: 'completed' }                         // 正常完成（无需继续调用工具）
  | { kind: 'aborted'; reason?: string }          // 被外部打断/取消/崩溃中断
  | { kind: 'error'; step: number; message: string } // 异常报错终止
  | { kind: 'max-tokens' }                        // Token 达到上限

/** Agent 持久化收件箱目标队列：'next-turn' 排队等待新轮次，'next-step' 在当前轮次下一步边界注入 */
export type InboxTarget = 'next-turn' | 'next-step'

export type InboxMessageSource =
  | { kind: 'user' }
  | { kind: 'steering'; source?: string }
  | { kind: 'agent-relay'; senderSessionId: string; senderName: string }
  | {
      kind: 'subagent-settled'
      childId: string
      name: string
      stopReason: 'completed' | 'aborted' | 'error'
      summary: string
      isError?: boolean
    }
  | { kind: 'system' }

export interface InboxMessage {
  id: string
  content: ContentBlock[]
  source: InboxMessageSource
  createdAt?: number
}

export interface InboxState {
  readonly 'next-turn': readonly InboxMessage[]
  readonly 'next-step': readonly InboxMessage[]
}

/** 核心事件溯源契约：定义系统运行时发生的全部不可变事件类型与 Payload */
export interface SessionEventMap {
  // 生命周期元事件
  'turn/start': { turn: number; trigger: TurnTrigger }
  'turn/end': { turn: number; reason: TurnEndReason }
  'step/start': { turn: number; step: number }
  'step/end': { turn: number; step: number }

  // 消息与内容事件
  'user/message': { content: ContentBlock[]; source?: string }
  'context/message': { content: ContentBlock[]; source?: string }
  'assistant/chunk': { turn: number; step: number; chunk: StreamChunk }
  'assistant/attempt': { turn: number; step: number; error?: string; interrupted?: boolean }
  'assistant/message': {
    turn: number
    step: number
    content: ContentBlock[]
    usage?: TokenUsage
    interrupted?: boolean
  }

  // 工具交互闭环事件
  'tool/call': { turn: number; step: number; callId: string; name: string; arguments: Record<string, unknown> }
  'tool/result': { turn: number; step: number; callId: string; content: string; isError?: boolean }

  // 高级干预：用户中途插话纠偏
  'steering/message': { turn: number; content: ContentBlock[]; source?: string }

  // 上下文压缩能力家族 (Compaction)
  'compaction/start': { compactionId: string; turn: number | null }
  'compaction/summary': {
    compactionId: string
    summary: ContentBlock[]
    shadowedRange: { start: number; end: number }
    shadowedSeqs: number[]
    shadowedTokenCount: number
    provider?: string
    model?: string
  }
  'compaction/end': { compactionId: string; turn: number | null; error?: string }

  // 规划模式与协作状态 (Plan Mode)
  'plan/mode': { active: boolean; reason?: 'user_command' | 'plan_approved' | 'plan_off' | 'initial' }

  // 结构化任务待办列表 (Todo Tracking)
  'todo/write': { todos: Array<{ id?: string; content: string; status: 'pending' | 'in_progress' | 'completed' }> }

  // 权限审批审计事件 (Approval Seam — log-only，不进入模型上下文)
  'approval/policy': { policy: 'ask' | 'never' }
  'approval/asked': {
    requestId: string
    toolName: string
    callId?: string
    reason?: string
    argumentsSummary?: string
  }
  'approval/decided': {
    requestId: string
    toolName: string
    callId?: string
    outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
  }

  // 人机问答与计划审查交互事件 (User Questions Seam — log-only，结果通过 tool/result 进入模型上下文)
  'user-questions/asked': {
    requestId: string
    callId?: string
    questions: Array<{
      id: string
      question: string
      header?: string
      detail?: string
      options?: Array<{ label: string; description?: string }>
      multiSelect?: boolean
      intent?: {
        kind: 'plan-review'
        approve: string
        callId?: string
      } | {
        kind: 'approval'
        approve: string
        reject: string
        always?: string
      }
    }>
  }
  'user-questions/answered': {
    requestId: string
    callId?: string
    status: 'answered' | 'cancelled'
    answers?: Array<{ id: string; selected: string[]; custom?: string }>
  }

  // 动态技能系统 (Skill Seam — 渐进式目录发现与用户显式 /skill-name 激活)
  'skill/catalog': {
    digest: string
    update?: true
    incomplete?: true
    entries: Array<{ name: string; description: string }>
    content: string
  }
  'skill/invoked': {
    name: string
    content: string
    source: 'user-command'
    messageSeq?: number
  }

  // 持久化双队列收件箱 (Durable Dual-Queue Inbox)
  'agent/inbox/spliced': {
    target: InboxTarget
    start: number
    removedCount?: number
    inserted: InboxMessage[]
    outcome?: 'canceled'
  }

  // 多智能体树状委派与协同 (Subagent Seam)
  'subagent/catalog': {
    childId: string
    name: string
    label: string
    provider: 'spawn' | 'fork'
    mode: 'continuable'
  }
  'subagent/settled': {
    childId: string
    name: string
    stopReason: 'completed' | 'aborted' | 'error'
    summary: string
    isError?: boolean
  }
  'agent/relay': {
    senderSessionId: string
    senderName: string
    content: ContentBlock[]
  }

  // Programmatic Tool Calling (PTC) 嵌套工具审计事件（log-only，不进入 deriveMessages 模型上下文）
  'tool/ptc-dispatch-start': {
    rootCallId: string
    parentCallId: string
    subCallId: string
    name: string
    arguments: Record<string, unknown>
  }
  'tool/ptc-dispatch': {
    rootCallId: string
    parentCallId: string
    subCallId: string
    name: string
    arguments: Record<string, unknown>
    content: string
    isError: boolean
  }
}

export type SessionEventType = keyof SessionEventMap

/** 具备单调自增序号 (seq) 和时间戳的强类型不可变日志条目 */
export type SessionEvent<K extends SessionEventType = SessionEventType> = {
  [T in SessionEventType]: {
    type: T
    seq: number   // 单调自增序号 0, 1, 2...
    time: number  // 时间戳 (ms)
    data: SessionEventMap[T]
  }
}[K]
