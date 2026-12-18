import { Context, Service } from 'cordis'
import type {
  Agent,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  RequestErrorAction,
} from '../agent/index.js'
import type {
  InboxMessage,
  InboxMessageSource,
  InboxState,
  InboxTarget,
  Session,
  TurnEndReason,
  TurnTrigger,
} from '../session/index.js'
import type { ContentBlock, ToolCallBlock } from '../types/blocks.js'
import { BlockAssembler } from '../types/stream.js'
import { renderPrompt } from '../system-prompt/index.js'
import type { SessionPersistence } from '../session-persistence/index.js'
import type { CompactionEngine } from '../compaction/index.js'
import type { PlanModeController } from '../plan/index.js'
import {
  messagesProjectionDefinition,
  selectProjectedMessages,
  type MessagesProjectionState,
  type ProjectionHandle,
  type SessionProjectionRegistry,
} from '../session-projection/index.js'
import { inboxProjectionDefinition, ReactLoopInbox } from './inbox.js'

export * from './inbox.js'

declare module 'cordis' {
  interface Context {
    agentLoop: AgentLoop
  }
}

let inboxMessageSeq = 0

export function createInboxMessage(
  content: ContentBlock[] | string,
  source: InboxMessageSource = { kind: 'user' },
  id?: string,
): InboxMessage {
  const blocks: ContentBlock[] =
    typeof content === 'string' ? [{ type: 'text', text: content }] : content
  return {
    id: id ?? `msg_${Date.now()}_${++inboxMessageSeq}`,
    content: blocks,
    source,
    createdAt: Date.now(),
  }
}

function isInboxMessage(value: unknown): value is InboxMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'id' in value &&
    'content' in value &&
    'source' in value
  )
}

export class ReactLoopAgent implements Agent {
  readonly id: string
  readonly options: AgentOptions
  readonly session: Session
  readonly inbox: ReactLoopInbox
  status: AgentStatus = 'idle'

  private idleWaiters: (() => void)[] = []
  private turnCounter = 0
  private abortController?: AbortController
  private wakeRequested = false
  private inMaintenance = false
  private kicking = false

  private get compaction(): CompactionEngine | undefined {
    return this.ctx.get('compaction') as CompactionEngine | undefined
  }

  private get planMode(): PlanModeController | undefined {
    return this.ctx.get('planMode') as PlanModeController | undefined
  }

  constructor(
    private ctx: Context,
    id: string,
    session: Session,
    options: AgentOptions = {},
    private readonly readInbox?: (session: Session) => InboxState,
    private readonly readMessages?: (session: Session) => MessagesProjectionState,
  ) {
    this.id = id
    this.session = session
    this.options = options
    this.inbox = new ReactLoopInbox(ctx, this, session, readInbox)

    // 计算已有历史日志中的最大 turn
    for (const e of session.events) {
      if (e.type === 'turn/start' && e.data.turn > this.turnCounter) {
        this.turnCounter = e.data.turn
      }
    }
  }

  send(
    input: ContentBlock[] | string | InboxMessage,
    target: InboxTarget = 'next-turn',
    wakeup = true,
  ): void {
    const defaultSource: InboxMessageSource =
      target === 'next-step' ? { kind: 'steering', source: 'user' } : { kind: 'user' }
    let msg: InboxMessage = isInboxMessage(input)
      ? input
      : createInboxMessage(input, defaultSource)

    // 处理内置斜杠控制指令（/compact, /plan, /plan off, /plan <instruction>）
    if (
      (msg.source.kind === 'user' || msg.source.kind === 'steering') &&
      msg.content.length === 1 &&
      msg.content[0]?.type === 'text'
    ) {
      const text = msg.content[0].text.trim()
      if (text === '/compact') {
        void this.executeManualCompaction()
        return
      }
      if (text === '/plan off') {
        const outcome = this.planMode?.set(this.session, false, 'plan_off')
        if (this.planMode && target === 'next-turn' && this.status === 'idle') {
          const notice =
            outcome === 'committed'
              ? 'Plan mode off.'
              : 'Leaving plan mode (applies from the next step).'
          this.session.append('context/message', {
            content: [{ type: 'text', text: notice }],
            source: 'system',
          })
        }
        return
      }
      if (text === '/plan') {
        const outcome = this.planMode?.set(this.session, true, 'user_command')
        if (this.planMode && target === 'next-turn' && this.status === 'idle') {
          const notice =
            outcome === 'committed'
              ? 'Plan mode on. Use /plan off to leave.'
              : 'Entering plan mode (applies from the next step). Use /plan off to leave.'
          this.session.append('context/message', {
            content: [{ type: 'text', text: notice }],
            source: 'system',
          })
        }
        return
      }
      if (text.startsWith('/plan ')) {
        this.planMode?.set(this.session, true, 'user_command')
        const instruction = text.slice(6).trim()
        if (!instruction) return
        msg = {
          ...msg,
          content: [{ type: 'text', text: instruction }],
        }
      }
    }

    // 若当前活跃执行已中止，则唤醒消息不能加入即将退出的轮次，改投 'next-turn' 并锁存重放唤醒
    const wakingAfterAbort =
      wakeup && this.kicking && Boolean(this.abortController?.signal.aborted)
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target

    this.inbox.splice(resolvedTarget, Infinity, 0, [msg])
    if (wakeup) {
      this.wakeDriver(wakingAfterAbort)
    }
  }

  followup(input: ContentBlock[] | string | InboxMessage): void {
    this.send(input, 'next-turn', true)
  }

  steer(input: ContentBlock[] | string | InboxMessage): void {
    this.send(input, 'next-step', true)
  }

  inject(input: ContentBlock[] | string | InboxMessage): void {
    this.send(input, 'next-step', false)
  }

  cancel(reason?: string, options: CancelOptions = {}): void {
    try {
      if (!options.keepInbox) {
        this.inbox.clear()
      }
    } finally {
      if (!options.keepInbox) {
        this.wakeRequested = false
      }
      if (this.abortController) {
        this.abortController.abort(reason ?? 'cancelled')
      }
    }
  }

  whenIdle(): Promise<void> {
    if (this.status === 'idle' && !this.kicking && !this.inMaintenance && !this.wakeRequested) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve)
    })
  }

  private notifyIdle(): void {
    if (this.status !== 'idle' || this.kicking || this.inMaintenance || this.wakeRequested) return
    const waiters = [...this.idleWaiters]
    this.idleWaiters = []
    for (const w of waiters) w()
  }

  private wakeDriver(wakeAfterAbort = false): void {
    if (this.status === 'disposed') return
    if (this.kicking || this.inMaintenance) {
      if (this.inMaintenance || wakeAfterAbort) {
        this.wakeRequested = true
      }
      return
    }
    this.kicking = true
    this.status = 'running'
    this.ctx.emit('agent/status', this, 'running')
    void this.kick()
  }

  /**
   * 手动触发会话压缩 (/compact)
   */
  async executeManualCompaction(): Promise<void> {
    if (this.kicking || this.inMaintenance) {
      this.session.append('context/message', {
        content: [{ type: 'text', text: '当前智能体正在执行任务，请等待本轮任务完成后再执行 /compact。' }],
        source: 'system',
      })
      return
    }

    this.inMaintenance = true
    this.status = 'running'
    this.ctx.emit('agent/status', this, 'running')
    try {
      if (this.compaction) {
        const res = await this.compaction.compactNow(this)
        if (res) {
          this.session.append('assistant/message', {
            turn: this.turnCounter,
            step: 1,
            content: [
              {
                type: 'text',
                text: `✅ **会话历史已成功压缩** (Compaction ID: \`${res.compactionId}\`)\n- 被折叠历史事件：${res.shadowedSeqs.length} 条 (Seq ${res.shadowedRange.start} ~ ${res.shadowedRange.end})\n- 估算释放 Token：约 ${res.shadowedTokenCount} tokens\n- 关键上下文已转录为结构化摘要，后续轮次将无缝继承该摘要。`,
              },
            ],
          })
        } else {
          this.session.append('assistant/message', {
            turn: this.turnCounter,
            step: 1,
            content: [{ type: 'text', text: '当前会话历史较短或处于保留区间内，无需进行压缩。' }],
          })
        }
      } else {
        this.session.append('assistant/message', {
          turn: this.turnCounter,
          step: 1,
          content: [{ type: 'text', text: '系统未装载压缩插件 (CompactionEngine)。' }],
        })
      }
    } catch (err: any) {
      this.session.append('assistant/message', {
        turn: this.turnCounter,
        step: 1,
        content: [{ type: 'text', text: `❌ 压缩执行失败: ${err?.message || String(err)}` }],
      })
    } finally {
      this.inMaintenance = false
      this.status = 'idle'
      this.ctx.emit('agent/status', this, 'idle')
      await this.ctx.parallel('session/flush', this.session)
      const replayWake = this.wakeRequested
      this.wakeRequested = false
      if (replayWake && this.inbox.hasPending) {
        this.wakeDriver()
      } else {
        this.notifyIdle()
      }
    }
  }

  private inferTurnTrigger(): TurnTrigger {
    const first = this.inbox.nextStep[0] ?? this.inbox.nextTurn[0]
    if (!first) return { kind: 'message', source: 'user' }
    if (
      first.source.kind === 'agent-relay' ||
      first.source.kind === 'subagent-settled' ||
      first.source.kind === 'system'
    ) {
      return { kind: 'injection', source: first.source.kind }
    }
    return { kind: 'message', source: 'user' }
  }

  /**
   * 将从持久化 Inbox 中领取的消息批次物化为对应语义的会话日志事件
   */
  private materializeClaimedMessage(turn: number, msg: InboxMessage): void {
    switch (msg.source.kind) {
      case 'user':
        this.session.append('user/message', { content: msg.content, source: 'user' })
        break
      case 'steering':
        this.session.append('steering/message', {
          turn,
          content: msg.content,
          source: msg.source.source ?? 'user',
        })
        break
      case 'agent-relay':
        this.session.append('agent/relay', {
          senderSessionId: msg.source.senderSessionId,
          senderName: msg.source.senderName,
          content: msg.content,
        })
        break
      case 'subagent-settled':
        this.session.append('subagent/settled', {
          childId: msg.source.childId,
          name: msg.source.name,
          stopReason: msg.source.stopReason,
          summary: msg.source.summary,
          isError: msg.source.isError,
        })
        break
      case 'system':
        this.session.append('context/message', { content: msg.content, source: 'system' })
        break
    }
  }

  private async kick(): Promise<void> {
    let shouldContinue = true
    try {
      while (shouldContinue) {
        const turn = ++this.turnCounter
        const trigger = this.inferTurnTrigger()
        try {
          shouldContinue = await this.runTurn(turn, trigger)
        } catch (err: any) {
          this.session.append('turn/end', {
            turn,
            reason: { kind: 'error', step: 1, message: err?.message || String(err) },
          })
          this.ctx.emit('agent/turn-end', this, turn, {
            kind: 'error',
            step: 1,
            message: err?.message || String(err),
          })
          shouldContinue = false
        }
      }
    } finally {
      this.kicking = false
      this.status = 'idle'
      this.ctx.emit('agent/status', this, 'idle')
      await this.ctx.parallel('session/flush', this.session)
      const replayWake = this.wakeRequested
      this.wakeRequested = false
      if (replayWake && this.inbox.hasPending) {
        this.wakeDriver()
      } else {
        this.notifyIdle()
      }
    }
  }

  private async runTurn(
    turn: number,
    trigger: TurnTrigger = { kind: 'message', source: 'user' },
  ): Promise<boolean> {
    this.abortController = new AbortController()
    const signal = this.abortController.signal

    this.session.append('turn/start', { turn, trigger })
    this.ctx.emit('agent/turn-start', this, turn)

    let step = 0
    let hasAttemptedStep = false
    const maxSteps = this.options.maxSteps ?? 30
    let endReason: TurnEndReason = { kind: 'completed' }
    let target: InboxTarget = 'next-turn'

    while (step < maxSteps) {
      if (signal.aborted) {
        endReason = { kind: 'aborted', reason: signal.reason }
        break
      }

      // 在 Step 边界从持久化双队列中按目标策略领取输入批次（首步额外取走 1 条 next-turn，后续仅消耗 next-step）
      const claimed = this.inbox.claim(target, turn)
      if (!hasAttemptedStep && claimed.length === 0) {
        endReason = { kind: 'completed' }
        break
      }
      hasAttemptedStep = true

      for (const msg of claimed) {
        this.materializeClaimedMessage(turn, msg)
      }

      step++
      this.session.append('step/start', { turn, step })
      this.ctx.emit('agent/step-start', this, turn, step)

      // Pre-step: 自动压力压缩探测 (Compaction Pressure Check)
      if (this.compaction && this.compaction.config.auto && !signal.aborted) {
        try {
          await this.compaction.compactIfNeeded(this, 'pressure', signal)
        } catch (err: any) {
          this.ctx.logger?.warn?.(`[Compaction] 步进自动压缩异常: ${err?.message || err}`)
        }
      }

      // Async Pre-step 钩子（如动态技能目录发布与 /skill-name 指令解析）
      if (!signal.aborted) {
        await this.ctx.parallel('agent/pre-step', this, turn, step, signal)
      }

      // 1. 装配提示词
      const assembly = await this.ctx.systemPrompt.assemble(this.session)
      const systemText = [renderPrompt(assembly, this.session), this.options.systemPrompt].filter(Boolean).join('\n\n')

      // 2. 从事件流或增量消息投影派生当前消息历史
      const messages = this.readMessages
        ? selectProjectedMessages(this.readMessages(this.session))
        : this.session.deriveMessages()

      // 3. 调用大模型流式生成
      const assembler = new BlockAssembler()
      const model = this.options.model ?? 'default'

      try {
        const stream = this.ctx.llm.stream({
          model,
          systemPrompt: systemText,
          messages,
          tools: assembly.tools,
          signal,
        })

        for await (const chunk of stream) {
          this.session.append('assistant/chunk', { turn, step, chunk })
          this.ctx.emit('agent/chunk', this, chunk)
          assembler.push(chunk)
        }
      } catch (err: any) {
        if (signal.aborted) {
          const partial = assembler.blocks()
          if (partial.length > 0) {
            this.session.append('assistant/message', {
              turn,
              step,
              content: partial,
              usage: assembler.usage,
              interrupted: true,
            })
          } else {
            this.session.append('assistant/attempt', { turn, step, interrupted: true })
          }
          this.session.append('step/end', { turn, step })
          this.ctx.emit('agent/step-end', this, turn, step)
          endReason = { kind: 'aborted', reason: signal.reason }
          break
        }
        const msg = String(err?.message || err)
        this.session.append('assistant/attempt', { turn, step, error: msg })
        if (
          (msg.includes('context_length_exceeded') ||
            msg.includes('maximum context length') ||
            msg.includes('too long') ||
            msg.includes('tokens exceeds')) &&
          this.compaction &&
          !signal.aborted
        ) {
          const res = await this.compaction.compactIfNeeded(this, 'context-overflow', signal)
          if (res) {
            this.session.append('step/end', { turn, step })
            this.ctx.emit('agent/step-end', this, turn, step)
            step--
            target = 'next-step'
            continue
          }
        }
        const recovery = await this.ctx.waterfall(
          'agent/request-error',
          this,
          { turn, step, error: err, signal },
          () => Promise.resolve<RequestErrorAction>(undefined),
        )
        if (recovery?.kind === 'retry' && !signal.aborted) {
          this.session.append('step/end', { turn, step })
          this.ctx.emit('agent/step-end', this, turn, step)
          step--
          target = 'next-step'
          continue
        }
        this.session.append('step/end', { turn, step })
        this.ctx.emit('agent/step-end', this, turn, step)
        throw err
      }

      const assistantBlocks = assembler.blocks()
      this.session.append('assistant/message', {
        turn,
        step,
        content: assistantBlocks,
        usage: assembler.usage,
      })

      // 4. 检查是否有需要执行的工具调用
      const toolCalls = assistantBlocks.filter(
        (b): b is ToolCallBlock => b.type === 'tool-call',
      )

      if (toolCalls.length === 0) {
        this.session.append('step/end', { turn, step })
        this.ctx.emit('agent/step-end', this, turn, step)
        if (this.inbox.nextStep.length === 0 && !signal.aborted) {
          await this.ctx.serial('agent/turn-stopping', this, turn, signal)
        }
        if (this.inbox.nextStep.length > 0 && !signal.aborted) {
          target = 'next-step'
          continue
        }
        endReason = { kind: 'completed' }
        break
      }

      // 通过 ToolRegistry.executeBatch 执行有序/并行混合批次调度，并在完成后把 additionalContexts 注入 next-step
      const batchResult = await this.ctx.tools.executeBatch({
        calls: toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
        session: this.session,
        agent: this,
        signal,
        maxParallelToolCalls: this.options.maxParallelToolCalls,
        log: { turn, step },
      })
      for (const extra of batchResult.additionalContexts) {
        this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [extra])
      }

      this.session.append('step/end', { turn, step })
      this.ctx.emit('agent/step-end', this, turn, step)

      if (batchResult.concluded && !signal.aborted) {
        if (this.inbox.nextStep.length === 0) {
          await this.ctx.serial('agent/turn-stopping', this, turn, signal)
        }
        if (this.inbox.nextStep.length === 0) {
          endReason = { kind: 'completed' }
          break
        }
      }

      target = 'next-step'
    }

    if (step >= maxSteps && endReason.kind === 'completed') {
      this.session.append('context/message', {
        content: [{ type: 'text', text: `⚠️ 已达到单轮执行步数上限 (${maxSteps} 步)。若任务尚未完成，请发送“继续”让智能体承接后续步骤。` }],
        source: 'system',
      })
    }

    this.session.append('turn/end', { turn, reason: endReason })
    this.ctx.emit('agent/turn-end', this, turn, endReason)

    if (endReason.kind !== 'completed') {
      return false
    }
    return this.inbox.hasPending
  }
}

export class AgentLoop extends Service {
  static inject = ['llm', 'sessions', 'systemPrompt', 'tools', 'agents']

  private inboxHandle?: ProjectionHandle<InboxState>
  private messagesHandle?: ProjectionHandle<MessagesProjectionState>

  constructor(ctx: Context) {
    super(ctx, 'agentLoop')
    const bind = (registry: SessionProjectionRegistry) => {
      if (!this.inboxHandle) {
        this.inboxHandle = registry.register(inboxProjectionDefinition)
      }
      if (!this.messagesHandle) {
        this.messagesHandle = registry.register(messagesProjectionDefinition)
      }
    }
    const existing = this.ctx.get('sessionProjections') as SessionProjectionRegistry | undefined
    if (existing) {
      bind(existing)
    }
    this.ctx.inject(['sessionProjections'], (subCtx) => {
      bind(subCtx.sessionProjections)
    })
  }

  private readonly readInboxState = (session: Session): InboxState =>
    this.inboxHandle ? this.inboxHandle.stateOf(session) : session.inbox

  private readonly readMessagesState = (session: Session): MessagesProjectionState => {
    if (this.messagesHandle) {
      return this.messagesHandle.stateOf(session)
    }
    let state = messagesProjectionDefinition.init(session.header)
    for (const evt of session.events) {
      state = messagesProjectionDefinition.apply(state, evt)
    }
    return state
  }

  createAgent(id: string, options: AgentOptions = {}): Agent {
    const session = this.ctx.sessions.get(id) || this.ctx.sessions.create(id)
    const agent = new ReactLoopAgent(
      this.ctx,
      id,
      session,
      options,
      this.readInboxState,
      this.readMessagesState,
    )
    this.ctx.agents.register(agent)
    return agent
  }

  /**
   * 从持久化存储中恢复指定会话，并无缝挂载为活跃的 Agent 实例
   */
  async resumeAgent(sessionId: string, agentId?: string, options: AgentOptions = {}): Promise<Agent> {
    const persistence = this.ctx.get('sessionPersistence') as SessionPersistence | undefined
    if (!persistence) {
      throw new Error('SessionPersistence service (ctx.sessionPersistence) is not registered')
    }

    const { header, events } = await persistence.load(sessionId)
    const session = this.ctx.sessions.create(header.id, events, header)

    const projections = this.ctx.get('sessionProjections') as SessionProjectionRegistry | undefined
    if (projections && typeof persistence.loadCheckpoint === 'function') {
      const checkpoint = await persistence.loadCheckpoint(sessionId)
      if (checkpoint) {
        try {
          const floor = projections.restoreFloor(checkpoint) ?? 0
          projections.hydrate(session, checkpoint, events.slice(floor), floor)
        } catch {
          // stale/incompatible checkpoint falls back cleanly to full fold
        }
      }
    }

    const targetAgentId = agentId || `resumed-${sessionId}`
    const agent = new ReactLoopAgent(
      this.ctx,
      targetAgentId,
      session,
      options,
      this.readInboxState,
      this.readMessagesState,
    )
    this.ctx.agents.register(agent)
    return agent
  }
}

export default AgentLoop
