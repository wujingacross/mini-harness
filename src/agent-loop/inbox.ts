import type { Context } from 'cordis'
import type { Agent, Inbox } from '../agent/index.js'
import {
  foldInboxEvent,
  initInboxState,
  type InboxMessage,
  type InboxState,
  type InboxTarget,
  type Session,
  type SessionEventMap,
} from '../session/index.js'
import type { ProjectionDefinition, ProjectionHandle } from '../session-projection/index.js'

declare module '../session-projection/types.js' {
  interface SessionProjectionMap {
    inbox: InboxState
  }
}

export const inboxProjectionDefinition: ProjectionDefinition<'inbox', InboxState> = {
  key: 'inbox',
  stateVersion: 1,
  init: () => initInboxState(),
  apply: (state, event) => foldInboxEvent(state, event),
  wire: {
    view: (state) => state,
    summary: true,
  },
}

/**
 * ReactLoopInbox — 归属于智能体驱动器的持久化双队列 Inbox 门面
 * （对标 @deepseek-ai/dsh-agent-loop ReactLoopInbox）：
 * - 'next-turn': 等待独立新轮次的输入（followup / 空闲投递）
 * - 'next-step': 等待当前轮次下一步边界注入的输入（steer / inject / 子智能体即时协作与结算）
 * 所有变更均通过 `agent/inbox/spliced` 事件持久化到 Session 日志，支持冷恢复与严格序号一致性。
 */
export class ReactLoopInbox implements Inbox {
  constructor(
    private readonly ctx: Context,
    private readonly agent: Agent,
    private readonly session: Session,
    private readonly readProjectedState?: (session: Session) => InboxState,
  ) {}

  private readState(): InboxState {
    return this.readProjectedState ? this.readProjectedState(this.session) : this.session.inbox
  }

  get nextTurn(): readonly InboxMessage[] {
    return this.readState()['next-turn']
  }

  get nextStep(): readonly InboxMessage[] {
    return this.readState()['next-step']
  }

  get hasPending(): boolean {
    const state = this.readState()
    return state['next-turn'].length > 0 || state['next-step'].length > 0
  }

  /** 持久化取消全部挂起输入：先清空 next-step，再清空 next-turn */
  clear(): void {
    this.splice('next-step', 0, this.nextStep.length, [])
    this.splice('next-turn', 0, this.nextTurn.length, [])
  }

  /**
   * 在 Step 边界领取本步拟消费的消息批次：
   * - target === 'next-step': 仅清空并返回全部 next-step 输入（不消耗排队的 next-turn）
   * - target === 'next-turn': 清空并返回全部 next-step 输入，外加队列首部最多 1 条 next-turn 输入
   */
  claim(target: InboxTarget, turn: number): InboxMessage[] {
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false)
    if (target === 'next-turn') {
      claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    }
    for (const message of claimed) {
      this.ctx.emit('agent/inbox/claimed', this.agent, message, turn)
    }
    return claimed
  }

  append(target: InboxTarget, message: InboxMessage): void {
    this.splice(target, this.readState()[target].length, 0, [message])
  }

  prepend(target: InboxTarget, message: InboxMessage): void {
    this.splice(target, 0, 0, [message])
  }

  replace(messageId: string, newMessage: InboxMessage): boolean {
    const location = this.locate(messageId)
    if (location === undefined) return false
    this.splice(location.target, location.index, 1, [newMessage])
    return true
  }

  remove(messageId: string): boolean {
    const location = this.locate(messageId)
    if (location === undefined) return false
    this.splice(location.target, location.index, 1, [])
    return true
  }

  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: InboxMessage[],
  ): InboxMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  private locate(messageId: string): { target: InboxTarget; index: number } | undefined {
    const state = this.readState()
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = state[target].findIndex((message) => message.id === messageId)
      if (index >= 0) return { target, index }
    }
    return undefined
  }

  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: InboxMessage[],
    discardRemoved: boolean,
  ): InboxMessage[] {
    const state = this.readState()
    const inbox = state[target]
    const truncatedStart = Math.trunc(start)
    const offset = Number.isNaN(truncatedStart) ? 0 : truncatedStart
    const actualStart =
      offset < 0 ? Math.max(inbox.length + offset, 0) : Math.min(offset, inbox.length)
    const truncatedDeleteCount = Math.trunc(deleteCount)
    const actualDeleteCount = Math.min(
      Math.max(Number.isNaN(truncatedDeleteCount) ? 0 : truncatedDeleteCount, 0),
      inbox.length - actualStart,
    )

    if (actualDeleteCount === 0 && inserted.length === 0) return []

    const candidate = [
      ...inbox.slice(0, actualStart),
      ...inserted,
      ...inbox.slice(actualStart + actualDeleteCount),
    ]
    const ids = new Set<string>()
    const combined =
      target === 'next-turn'
        ? [...candidate, ...state['next-step']]
        : [...state['next-turn'], ...candidate]
    for (const message of combined) {
      if (ids.has(message.id)) {
        throw new Error(`message "${message.id}" is already pending`)
      }
      ids.add(message.id)
    }

    const outcome = discardRemoved && actualDeleteCount > 0 ? ('canceled' as const) : undefined
    const splice: SessionEventMap['agent/inbox/spliced'] = {
      target,
      start: actualStart,
      ...(actualDeleteCount === 0 ? {} : { removedCount: actualDeleteCount }),
      inserted,
      ...(outcome === undefined ? {} : { outcome }),
    }
    const removed = inbox.slice(actualStart, actualStart + actualDeleteCount)
    const event = this.session.append('agent/inbox/spliced', splice)

    if (discardRemoved) {
      for (const message of removed) {
        this.ctx.emit('agent/inbox/discarded', this.agent, message)
      }
    }
    for (const message of event.data.inserted) {
      this.ctx.emit('agent/inbox/inserted', this.agent, message)
      this.ctx.emit('agent/input-arrived', this.agent)
    }
    return removed
  }
}
