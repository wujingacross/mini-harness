import { Context, Service } from 'cordis'
import type { ContentBlock } from '../types/blocks.js'
import type { StreamChunk } from '../types/stream.js'
import type {
  InboxMessage,
  InboxTarget,
  Session,
  TurnEndReason,
} from '../session/index.js'

export type AgentStatus = 'idle' | 'running' | 'disposed'

export interface AgentOptions {
  model?: string
  systemPrompt?: string
  maxSteps?: number
  maxParallelToolCalls?: number
}

export type RequestErrorAction = { kind: 'retry' } | undefined

export interface CancelOptions {
  /** 保留持久化 inbox 中尚未开始处理的排队输入，供后续恢复或下一轮继续 */
  keepInbox?: boolean
}

export interface Inbox {
  readonly nextTurn: readonly InboxMessage[]
  readonly nextStep: readonly InboxMessage[]
  readonly hasPending: boolean

  clear(): void
  append(target: InboxTarget, message: InboxMessage): void
  prepend(target: InboxTarget, message: InboxMessage): void
  replace(messageId: string, newMessage: InboxMessage): boolean
  remove(messageId: string): boolean
  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: InboxMessage[],
  ): InboxMessage[]
}

export interface Agent {
  readonly id: string
  readonly options: AgentOptions
  readonly session: Session
  readonly status: AgentStatus
  readonly inbox: Inbox

  send(input: ContentBlock[] | string | InboxMessage, target?: InboxTarget, wakeup?: boolean): void
  followup(input: ContentBlock[] | string | InboxMessage): void
  steer(input: ContentBlock[] | string | InboxMessage): void
  inject(input: ContentBlock[] | string | InboxMessage): void
  cancel(reason?: string, options?: CancelOptions): void
  whenIdle(): Promise<void>
}

declare module 'cordis' {
  interface Context {
    agents: AgentRegistry
  }

  interface Events {
    'agent/created'(agent: Agent): void
    'agent/status'(agent: Agent, status: AgentStatus): void
    'agent/turn-start'(agent: Agent, turn: number): void
    'agent/turn-end'(agent: Agent, turn: number, reason: TurnEndReason): void
    'agent/step-start'(agent: Agent, turn: number, step: number): void
    'agent/pre-step'(agent: Agent, turn: number, step: number, signal?: AbortSignal): Promise<void> | void
    'agent/step-end'(agent: Agent, turn: number, step: number): void
    'agent/turn-stopping'(agent: Agent, turn: number, signal?: AbortSignal): Promise<void> | void
    'agent/request-error'(
      agent: Agent,
      info: { turn: number; step: number; error: unknown; signal?: AbortSignal },
      next: () => Promise<RequestErrorAction>,
    ): Promise<RequestErrorAction>
    'agent/chunk'(agent: Agent, chunk: StreamChunk): void
    'agent/tool-call'(agent: Agent, call: { id: string; name: string; arguments: Record<string, unknown> }): void
    'agent/tool-result'(agent: Agent, result: { callId: string; content: string; isError?: boolean }): void
    'agent/inbox/inserted'(agent: Agent, message: InboxMessage): void
    'agent/inbox/claimed'(agent: Agent, message: InboxMessage, turn: number): void
    'agent/inbox/discarded'(agent: Agent, message: InboxMessage): void
    'agent/input-arrived'(agent: Agent): void
    'agent/disposed'(agent: Agent): void
  }
}

export class AgentRegistry extends Service {
  private agents = new Map<string, Agent>()

  constructor(ctx: Context) {
    super(ctx, 'agents')
  }

  register(agent: Agent): () => void {
    this.agents.set(agent.id, agent)
    this.ctx.emit('agent/created', agent)
    return () => {
      if (this.agents.get(agent.id) === agent) {
        this.agents.delete(agent.id)
        this.ctx.emit('agent/disposed', agent)
      }
    }
  }

  get(id: string): Agent | undefined {
    return this.agents.get(id)
  }

  list(): Agent[] {
    return Array.from(this.agents.values())
  }
}

export default AgentRegistry
