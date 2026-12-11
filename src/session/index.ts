import { Context, Service } from 'cordis'
import type { ContentBlock, Message } from '../types/blocks.js'
import {
  SESSION_FORMAT_VERSION,
  type InboxState,
  type SessionEvent,
  type SessionEventMap,
  type SessionEventType,
  type SessionHeader,
} from '../types/session.js'

export * from '../types/session.js'
export * from './repair.js'

declare module 'cordis' {
  interface Context {
    sessions: SessionStore
  }

  interface Events {
    'session/created'(session: Session): void
    'session/event'(session: Session, event: SessionEvent): void
    'session/flush'(session: Session): Promise<void> | void
  }
}

function renderTagged(tag: string, content: ContentBlock[], source?: string): ContentBlock[] {
  const open = `<${tag} source="${source ?? 'unknown'}">`
  const close = `</${tag}>`
  return [
    { type: 'text', text: open },
    ...content,
    { type: 'text', text: close },
  ]
}

export function initInboxState(): InboxState {
  return { 'next-turn': [], 'next-step': [] }
}

/**
 * 持久化双队列 Inbox 状态折叠函数（对标 dsh-agent-loop inboxProjectionDefinition）：
 * 校验 splice 坐标越界以及跨 'next-turn' / 'next-step' 的重复 message.id
 */
export function foldInboxEvent(state: InboxState, event: SessionEvent): InboxState {
  if (event.type !== 'agent/inbox/spliced') return state
  const splice = event.data
  const inbox = state[splice.target]
  const removedCount = splice.removedCount ?? 0

  if (
    !Number.isSafeInteger(splice.start) ||
    splice.start < 0 ||
    splice.start > inbox.length ||
    !Number.isSafeInteger(removedCount) ||
    removedCount < 0 ||
    splice.start + removedCount > inbox.length
  ) {
    throw new Error(`Invalid persisted inbox splice at session seq ${event.seq}`)
  }

  const next = [
    ...inbox.slice(0, splice.start),
    ...splice.inserted,
    ...inbox.slice(splice.start + removedCount),
  ]
  const ids = new Set<string>()
  const combined =
    splice.target === 'next-turn'
      ? [...next, ...state['next-step']]
      : [...state['next-turn'], ...next]

  for (const message of combined) {
    if (ids.has(message.id)) {
      throw new Error(`Invalid persisted inbox splice at session seq ${event.seq}: duplicate message "${message.id}"`)
    }
    ids.add(message.id)
  }

  return splice.target === 'next-turn'
    ? { 'next-turn': next, 'next-step': state['next-step'] }
    : { 'next-turn': state['next-turn'], 'next-step': next }
}

export function deriveInbox(events: readonly SessionEvent[]): InboxState {
  let state = initInboxState()
  for (const event of events) {
    state = foldInboxEvent(state, event)
  }
  return state
}

export class Session {
  private log: SessionEvent[] = []
  private _inbox: InboxState = initInboxState()
  readonly header: SessionHeader
  onAppend?: (event: SessionEvent) => void

  constructor(id: string, seed?: SessionEvent[], header?: Partial<SessionHeader>) {
    this.header = {
      id,
      version: header?.version ?? SESSION_FORMAT_VERSION,
      createdAt: header?.createdAt ?? Date.now(),
      cwd: header?.cwd,
      parentSession: header?.parentSession,
      subagent: header?.subagent ? structuredClone(header.subagent) : undefined,
    }

    if (seed) {
      this.log = seed.map((event) => structuredClone(event))
      this._inbox = deriveInbox(this.log)
    }
  }

  get id(): string {
    return this.header.id
  }

  get events(): readonly SessionEvent[] {
    return this.log
  }

  get seq(): number {
    return this.log.length
  }

  get inbox(): InboxState {
    return this._inbox
  }

  append<T extends SessionEventType>(type: T, data: SessionEventMap[T]): SessionEvent<T> {
    const event = {
      type,
      seq: this.log.length,
      time: Date.now(),
      data: structuredClone(data),
    } as SessionEvent<T>

    const nextInbox =
      event.type === 'agent/inbox/spliced' ? foldInboxEvent(this._inbox, event) : this._inbox

    this.log.push(event)
    this._inbox = nextInbox
    this.onAppend?.(event)
    return event
  }

  deriveMessages(): Message[] {
    const messages: Message[] = []
    const pendingToolCallIds = new Set<string>()
    const deferredUserMessages: Message[] = []

    const flushDeferredUserMessages = () => {
      while (deferredUserMessages.length > 0) {
        messages.push(deferredUserMessages.shift()!)
      }
    }

    const pushUserMessage = (msg: Message) => {
      if (pendingToolCallIds.size > 0) {
        deferredUserMessages.push(msg)
      } else {
        messages.push(msg)
      }
    }

    // 收集所有被压缩操作遮蔽的历史事件序号 (seq) 与起始替换位置映射
    const shadowedSeqs = new Set<number>()
    const summaryAtStartSeq = new Map<number, ContentBlock[]>()

    for (const event of this.log) {
      if (event.type === 'compaction/summary') {
        const data = event.data as SessionEventMap['compaction/summary']
        if (Array.isArray(data.shadowedSeqs)) {
          for (const s of data.shadowedSeqs) {
            shadowedSeqs.add(s)
          }
        }
        if (data.shadowedRange && data.summary) {
          summaryAtStartSeq.set(data.shadowedRange.start, data.summary)
        }
      }
    }

    for (const event of this.log) {
      // 1. 若该序号是压缩区间的起始位置，在此处前置注入压缩摘要！
      if (summaryAtStartSeq.has(event.seq)) {
        const summary = summaryAtStartSeq.get(event.seq)!
        if (summary.length > 0) {
          pushUserMessage({
            role: 'user',
            content: renderTagged('context', structuredClone(summary), 'compaction'),
          })
        }
      }

      // 2. 若该事件已被压缩遮蔽，或者其本身是日志末尾存证的 compaction/summary，则在模型视界中跳过
      if (shadowedSeqs.has(event.seq) || event.type === 'compaction/summary') {
        continue
      }

      switch (event.type) {
        case 'user/message': {
          pushUserMessage({ role: 'user', content: structuredClone(event.data.content) })
          break
        }
        case 'assistant/message': {
          if (event.data.content.length === 0) break
          if (pendingToolCallIds.size > 0) {
            pendingToolCallIds.clear()
            flushDeferredUserMessages()
          }
          const cloned = structuredClone(event.data.content)
          messages.push({ role: 'assistant', content: cloned })
          for (const block of cloned) {
            if (block.type === 'tool-call') {
              pendingToolCallIds.add(block.id)
            }
          }
          break
        }
        case 'tool/result': {
          const { callId, content, isError } = event.data
          messages.push({
            role: 'user',
            content: [{ type: 'tool-result', toolCallId: callId, content, isError }],
          })
          pendingToolCallIds.delete(callId)
          if (pendingToolCallIds.size === 0) {
            flushDeferredUserMessages()
          }
          break
        }
        case 'context/message': {
          const { content, source } = event.data
          pushUserMessage({ role: 'user', content: renderTagged('context', structuredClone(content), source) })
          break
        }
        case 'steering/message': {
          const { content, source } = event.data
          pushUserMessage({ role: 'user', content: renderTagged('steering', structuredClone(content), source) })
          break
        }
        case 'skill/catalog': {
          if (event.data.content) {
            pushUserMessage({
              role: 'user',
              content: [{ type: 'text', text: event.data.content }],
            })
          }
          break
        }
        case 'skill/invoked': {
          if (event.data.content) {
            pushUserMessage({
              role: 'user',
              content: [{ type: 'text', text: event.data.content }],
            })
          }
          break
        }
        case 'agent/relay': {
          const { senderName, content } = event.data
          pushUserMessage({
            role: 'user',
            content: renderTagged('agent-message', structuredClone(content), senderName),
          })
          break
        }
        case 'subagent/settled': {
          const { name, stopReason, summary } = event.data
          pushUserMessage({
            role: 'user',
            content: [
              {
                type: 'text',
                text: `<subagent_settled name="${name}" status="${stopReason}">\n${summary}\n</subagent_settled>`,
              },
            ],
          })
          break
        }
      }
    }

    flushDeferredUserMessages()
    return messages
  }
}

export class SessionStore extends Service {
  private store = new Map<string, Session>()
  private counter = 0

  constructor(ctx: Context) {
    super(ctx, 'sessions')
  }

  create(id?: string, seed?: SessionEvent[], header?: Partial<SessionHeader>): Session {
    const sessionId = id ?? `ses_${Date.now()}_${++this.counter}`
    const session = new Session(sessionId, seed, header)
    this.store.set(sessionId, session)

    session.onAppend = (event) => {
      this.ctx.emit('session/event', session, event)
    }

    this.ctx.emit('session/created', session)
    return session
  }

  get(id: string): Session | undefined {
    return this.store.get(id)
  }

  delete(id: string): boolean {
    return this.store.delete(id)
  }

  list(): string[] {
    return Array.from(this.store.keys())
  }
}

export default SessionStore
