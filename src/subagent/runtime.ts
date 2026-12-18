import { Context, Service } from 'cordis'
import type { Agent, AgentOptions } from '../agent/index.js'
import { createInboxMessage, ReactLoopAgent } from '../agent-loop/index.js'
import type { Session, SessionEvent } from '../session/index.js'
import type {
  ProjectionDefinition,
  ProjectionHandle,
  SessionProjectionRegistry,
} from '../session-projection/index.js'
import type { ContentBlock } from '../types/blocks.js'
import {
  CHILD_NAME_REGEX,
  ROOT_AGENT_NAME,
  SubagentError,
  type ContinuableCreateRequest,
  type ContinuableCreateSpec,
  type SubagentActivation,
  type SubagentActivationSpec,
  type SubagentCapabilities,
  type SubagentCapacity,
  type SubagentConfig,
  type SubagentDescendantEntry,
  type SubagentInterruptAuthority,
  type SubagentMemberNames,
  type SubagentProvider,
  type SubagentResult,
  type SubagentRunEndInfo,
  type SubagentRunInfo,
  type SubagentStopReason,
} from './types.js'

declare module 'cordis' {
  interface Context {
    subagents: SubagentRuntime
  }

  interface Events {
    'subagent/start'(info: SubagentRunInfo): void
    'subagent/end'(info: SubagentRunEndInfo): void
    'subagent/provider-added'(provider: SubagentProvider): void
    'subagent/provider-removed'(name: string): void
  }
}

export class SpawnInProcessProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = {
    agentOptions: true,
    depthLimit: true,
  }
  readonly inheritsParentContext = false

  constructor(readonly name = 'spawn') {}

  async prepareContinuable(): Promise<ContinuableCreateSpec> {
    return {}
  }
}

export class ForkInProcessProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = {
    agentOptions: true,
    depthLimit: true,
  }
  readonly inheritsParentContext = true

  constructor(readonly name = 'fork') {}

  async prepareContinuable(request: ContinuableCreateRequest): Promise<ContinuableCreateSpec> {
    const events = request.parent.session.events
    let lastTurnEndIdx = -1
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]!.type === 'turn/end') {
        lastTurnEndIdx = i
        break
      }
    }
    if (lastTurnEndIdx < 0) {
      return {}
    }
    const seed = events.slice(0, lastTurnEndIdx + 1) as SessionEvent[]
    return { seed }
  }
}

export interface CatalogRow {
  childId: string
  name: string
  label: string
  provider: 'spawn' | 'fork'
}

declare module '../session-projection/types.js' {
  interface SessionProjectionMap {
    subagentCatalog: readonly CatalogRow[]
  }
}

export const subagentCatalogProjectionDefinition: ProjectionDefinition<'subagentCatalog', readonly CatalogRow[]> = {
  key: 'subagentCatalog',
  stateVersion: 1,
  init: () => [],
  apply(state, event) {
    if (event.type !== 'subagent/catalog') return state
    return [
      ...state,
      {
        childId: event.data.childId,
        name: event.data.name,
        label: event.data.label,
        provider: event.data.provider,
      },
    ]
  },
  wire: {
    view: (state) => state,
    summary: true,
  },
}

function scanCatalogRows(session: Session): CatalogRow[] {
  const rows: CatalogRow[] = []
  for (const evt of session.events) {
    if (evt.type === 'subagent/catalog') {
      rows.push({
        childId: evt.data.childId,
        name: evt.data.name,
        label: evt.data.label,
        provider: evt.data.provider,
      })
    }
  }
  return rows
}

function extractAssistantOutput(session: Session, baselineSeq = 0): {
  output: ContentBlock[]
  summary: string
  stopReason: SubagentStopReason
  sentRelayInLastTurn: boolean
} {
  const events = session.events
  let stopReason: SubagentStopReason = 'completed'
  let errorMsg: string | undefined

  for (let i = events.length - 1; i >= baselineSeq; i--) {
    const evt = events[i]!
    if (evt.type === 'turn/end') {
      if (evt.data.reason.kind === 'aborted') stopReason = 'aborted'
      else if (evt.data.reason.kind === 'error') {
        stopReason = 'error'
        errorMsg = evt.data.reason.message
      }
      break
    }
  }

  // 检查最后一个 Turn 中子 Agent 是否已主动调用 send_message 给父 Agent 汇报
  let lastTurnStartIdx = baselineSeq
  for (let i = events.length - 1; i >= baselineSeq; i--) {
    if (events[i]!.type === 'turn/start') {
      lastTurnStartIdx = i
      break
    }
  }
  let sentRelayInLastTurn = false
  for (let i = lastTurnStartIdx; i < events.length; i++) {
    const evt = events[i]!
    if (evt.type === 'tool/call' && evt.data.name === 'send_message') {
      sentRelayInLastTurn = true
      break
    }
  }

  for (let i = events.length - 1; i >= baselineSeq; i--) {
    const evt = events[i]!
    if (evt.type === 'assistant/message' && evt.data.content.length > 0) {
      const output = structuredClone(evt.data.content) as ContentBlock[]
      const textParts = output
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text.trim())
        .filter(Boolean)
      const summary = textParts.join('\n\n') || errorMsg || `Subagent finished with status: ${stopReason}`
      return { output, summary, stopReason, sentRelayInLastTurn }
    }
  }

  return {
    output: [],
    summary: errorMsg || `Subagent finished with status: ${stopReason}`,
    stopReason,
    sentRelayInLastTurn,
  }
}

/**
 * SubagentRuntime (ctx.subagents) — 对标最新版 @deepseek-ai/dsh-subagent
 * 特性：
 * - 同进程激活（Spawn / Fork），直接共享 ctx.sessions 与 Cordis 微内核服务
 * - 树状谱系与持久化 subagent/catalog 目录（支持跨分支路由与递归遍历）
 * - 非阻塞启动 + 完成通知投递 + 级联中断清理
 */
export class SubagentRuntime extends Service {
  static inject = ['sessions', 'agents', 'systemPrompt', 'tools', 'llm']

  private readonly providers = new Map<string, SubagentProvider>()
  private readonly activations = new Map<string, SubagentActivation>()
  private readonly rootPools = new Map<string, Set<string>>()
  private readonly defaultMaxDepth: number
  private readonly defaultMaxActive: number
  private readonly defaultAgentOptions?: AgentOptions
  private catalogHandle?: ProjectionHandle<readonly CatalogRow[]>
  private messageCounter = 0

  constructor(ctx: Context, config: SubagentConfig = {}) {
    super(ctx, 'subagents')
    this.defaultMaxDepth = config.maxDepth ?? 2
    this.defaultMaxActive = config.maxActiveSubagents ?? 16
    this.defaultAgentOptions = config.defaultAgentOptions

    const bind = (registry: SessionProjectionRegistry) => {
      if (!this.catalogHandle) {
        this.catalogHandle = registry.register(subagentCatalogProjectionDefinition)
      }
    }
    const existing = this.ctx.get('sessionProjections') as SessionProjectionRegistry | undefined
    if (existing) bind(existing)
    this.ctx.inject(['sessionProjections'], (subCtx) => bind(subCtx.sessionProjections))
  }

  private readCatalog(session: Session): readonly CatalogRow[] {
    return this.catalogHandle ? this.catalogHandle.stateOf(session) : scanCatalogRows(session)
  }

  registerProvider(provider: SubagentProvider): () => void {
    this.providers.set(provider.name, provider)
    this.ctx.emit('subagent/provider-added', provider)
    return () => {
      if (this.providers.get(provider.name) === provider) {
        this.providers.delete(provider.name)
        this.ctx.emit('subagent/provider-removed', provider.name)
      }
    }
  }

  getProvider(name: string): SubagentProvider | undefined {
    return this.providers.get(name)
  }

  resolveMaxDepth(configured?: number): number {
    return configured ?? this.defaultMaxDepth
  }

  private rootPool(rootSessionId: string): Set<string> {
    let pool = this.rootPools.get(rootSessionId)
    if (!pool) {
      pool = new Set<string>()
      this.rootPools.set(rootSessionId, pool)
    }
    return pool
  }

  /**
   * 观测指定 Agent 所属协作树的并发子智能体容量（对标 @deepseek-ai/dsh-subagent `capacityOf`）
   */
  capacityOf(caller: Agent): SubagentCapacity {
    const rootId = this.rootSessionIdOf(caller.session)
    return {
      running: this.rootPools.get(rootId)?.size ?? 0,
      limit: this.defaultMaxActive,
    }
  }

  depthOf(session: Session): number {
    if (session.header.subagent) {
      return session.header.subagent.depth
    }
    let depth = 0
    let current: Session | undefined = session
    const seen = new Set<string>([session.id])
    while (current?.header.parentSession) {
      const parentId = current.header.parentSession
      if (seen.has(parentId)) break
      seen.add(parentId)
      depth += 1
      current = this.ctx.sessions.get(parentId)
    }
    return depth
  }

  rootSessionIdOf(session: Session): string {
    if (session.header.subagent?.rootSessionId) {
      return session.header.subagent.rootSessionId
    }
    let current = session
    const seen = new Set<string>([current.id])
    while (current.header.parentSession) {
      const parent = this.ctx.sessions.get(current.header.parentSession)
      if (!parent || seen.has(parent.id)) {
        return current.header.parentSession
      }
      seen.add(parent.id)
      current = parent
    }
    return current.id
  }

  rootOf(caller: Agent): Agent {
    const rootId = this.rootSessionIdOf(caller.session)
    const root = this.ctx.agents.get(rootId)
    if (!root) {
      // 如果通过 sessionId 查找不到，尝试按 agent.session.id 匹配
      const bySession = this.ctx.agents.list().find((a) => a.session.id === rootId)
      if (bySession) return bySession
      throw new SubagentError(`Subagent tree root "${rootId}" is unavailable`, 'UNAUTHORIZED')
    }
    return root
  }

  namesOf(agent: Agent): SubagentMemberNames {
    const session = agent.session
    const meta = session.header.subagent
    if (!meta && !session.header.parentSession) {
      return { self: ROOT_AGENT_NAME }
    }

    const parts: string[] = []
    let cur: Session | undefined = session
    const seen = new Set<string>()
    while (cur && cur.header.parentSession) {
      if (seen.has(cur.id)) break
      seen.add(cur.id)
      parts.unshift(cur.header.subagent?.name || cur.id)
      cur = this.ctx.sessions.get(cur.header.parentSession)
    }
    const self = parts.join('/') || session.id
    const parentParts = parts.slice(0, -1)
    const parentName = parentParts.length > 0 ? parentParts.join('/') : ROOT_AGENT_NAME
    return { self, parent: parentName }
  }

  /**
   * 递归从父级持久化 `subagent/catalog` 枚举子树内全部后代成员
   */
  listDescendants(rootSessionId: string): SubagentDescendantEntry[] {
    const rootSession = this.ctx.sessions.get(rootSessionId)
    if (!rootSession) return []

    const entries: SubagentDescendantEntry[] = []
    const visited = new Set<string>([rootSessionId])

    const walk = (parentSession: Session, prefix: string, depth: number) => {
      for (const row of this.readCatalog(parentSession)) {
        if (visited.has(row.childId)) continue
        visited.add(row.childId)

        const path = prefix ? `${prefix}/${row.name}` : row.name
        const liveAgent = this.findAgentBySessionId(row.childId)
        entries.push({
          id: row.childId,
          name: row.name,
          path,
          label: row.label,
          provider: row.provider,
          parentId: parentSession.id,
          depth,
          status: liveAgent?.status === 'running' ? 'running' : 'inactive',
        })

        const childSession = this.ctx.sessions.get(row.childId)
        if (childSession) {
          walk(childSession, path, depth + 1)
        }
      }
    }

    walk(rootSession, '', 1)
    return entries
  }

  /**
   * 在调用者所属协作树中解析目标 Agent（支持 'lead'、完整路径 'a/b'、唯一短名或 sessionId）
   */
  resolveName(caller: Agent, nameOrPath: string): string {
    const trimmed = nameOrPath.trim()
    const rootId = this.rootSessionIdOf(caller.session)

    if (trimmed === ROOT_AGENT_NAME) {
      return rootId
    }

    const descendants = this.listDescendants(rootId)
    if (trimmed.includes('/')) {
      const match = descendants.find((d) => d.path === trimmed)
      if (!match) {
        throw new SubagentError(`No agent named "${trimmed}" exists in this subagent tree`, 'AGENT_NAME_NOT_FOUND')
      }
      return match.id
    }

    // 1. 先查直接子 Agent 短名，再查整棵树的 path / name / id
    const directChild = descendants.find((d) => d.parentId === caller.session.id && d.name === trimmed)
    if (directChild) return directChild.id

    const byPathOrUniqueName = descendants.filter((d) => d.path === trimmed || d.name === trimmed || d.id === trimmed)
    if (byPathOrUniqueName.length === 1) {
      return byPathOrUniqueName[0]!.id
    }
    if (byPathOrUniqueName.length > 1) {
      throw new SubagentError(
        `Agent name "${trimmed}" is ambiguous (${byPathOrUniqueName.map((m) => m.path).join(', ')}); use full slash path`,
        'AGENT_NAME_NOT_FOUND',
      )
    }

    if (trimmed === caller.session.id) return trimmed
    throw new SubagentError(`No agent named "${trimmed}" exists in this subagent tree`, 'AGENT_NAME_NOT_FOUND')
  }

  private findAgentBySessionId(sessionId: string): Agent | undefined {
    const direct = this.ctx.agents.get(sessionId)
    if (direct) return direct
    return this.ctx.agents.list().find((a) => a.session.id === sessionId)
  }

  private allocateChildName(parentSession: Session, requestedName?: string): string {
    const existing = new Set(this.readCatalog(parentSession).map((r) => r.name))
    if (requestedName !== undefined) {
      const trimmed = requestedName.trim()
      if (trimmed === ROOT_AGENT_NAME || !CHILD_NAME_REGEX.test(trimmed)) {
        throw new SubagentError(
          `Invalid subagent name "${requestedName}": must be lowercase alphanumeric/hyphen (1-32 chars, starting with a-z) and not "${ROOT_AGENT_NAME}"`,
          'INVALID_NAME',
        )
      }
      if (existing.has(trimmed)) {
        throw new SubagentError(`Subagent name "${trimmed}" is already used under parent "${parentSession.id}"`, 'DUPLICATE_NAME')
      }
      return trimmed
    }

    let n = 1
    while (existing.has(`agent-${n}`)) n++
    return `agent-${n}`
  }

  /**
   * 在同一进程中异步派生并启动子 Agent，立即返回非阻塞句柄
   */
  async startActivation(spec: SubagentActivationSpec): Promise<SubagentActivation> {
    const provider = this.providers.get(spec.provider)
    if (!provider) {
      throw new SubagentError(`Subagent provider "${spec.provider}" is not registered`, 'PROVIDER_NOT_FOUND')
    }

    const parent = spec.parent
    const parentDepth = this.depthOf(parent.session)
    const maxDepth = this.resolveMaxDepth(spec.maxDepth)
    if (parentDepth + 1 > maxDepth) {
      throw new SubagentError(
        `Subagent delegation depth limit exceeded (depth ${parentDepth + 1} > maxDepth ${maxDepth})`,
        'DEPTH_LIMIT_EXCEEDED',
      )
    }

    const shortName = this.allocateChildName(parent.session, spec.name)
    const rootSessionId = this.rootSessionIdOf(parent.session)
    const pool = this.rootPool(rootSessionId)
    if (pool.size >= this.defaultMaxActive) {
      throw new SubagentError(
        `Subagent active capacity exceeded (running ${pool.size} >= limit ${this.defaultMaxActive})`,
        'CAPACITY_EXCEEDED',
      )
    }

    const childId = `sub_${Date.now()}_${shortName}_${++this.messageCounter}`
    pool.add(childId)

    let createSpec: ContinuableCreateSpec
    try {
      createSpec = await provider.prepareContinuable({
        cwd: parent.session.header.cwd,
        sessionId: childId,
        parent,
        signal: spec.signal,
      })
    } catch (err) {
      pool.delete(childId)
      throw err
    }

    const baselineSeq = createSpec.seed ? createSpec.seed.length : 0
    const childSession = this.ctx.sessions.create(childId, createSpec.seed ? [...createSpec.seed] : undefined, {
      cwd: parent.session.header.cwd,
      parentSession: parent.session.id,
      subagent: {
        provider: (provider.name === 'fork' ? 'fork' : 'spawn'),
        name: shortName,
        label: spec.label,
        rootSessionId,
        depth: parentDepth + 1,
      },
    })

    parent.session.append('subagent/catalog', {
      childId,
      name: shortName,
      label: spec.label,
      provider: provider.name === 'fork' ? 'fork' : 'spawn',
      mode: 'continuable',
    })

    const childOptions: AgentOptions = {
      ...this.defaultAgentOptions,
      ...parent.options,
      ...spec.agentOptions,
    }
    // 子 Agent 若无显式覆盖，不重复继承父 Agent 定制 systemPrompt 中的特定角色声明（section 已由 systemPrompt 注入）
    if (!spec.agentOptions?.systemPrompt && parent.options.systemPrompt) {
      childOptions.systemPrompt = parent.options.systemPrompt
    }

    const childAgent = new ReactLoopAgent(this.ctx, childId, childSession, childOptions)
    // 若通过 fork 从父会话历史中携带了尚未消费的 inbox 状态，子智能体以干净空收件箱起步
    if (childAgent.inbox.hasPending) {
      childAgent.inbox.clear()
    }
    const disposeReg = this.ctx.agents.register(childAgent)

    const parentNames = this.namesOf(parent)
    const fullName = parentNames.self === ROOT_AGENT_NAME ? shortName : `${parentNames.self}/${shortName}`

    const onParentSignalAbort = () => {
      childAgent.cancel('Parent activation signal aborted')
    }
    spec.signal?.addEventListener('abort', onParentSignalAbort, { once: true })

    // 先订阅启动后发起首轮任务
    this.ctx.emit('subagent/start', {
      provider: provider.name,
      childId,
      name: fullName,
      label: spec.label,
      parentSessionId: parent.session.id,
    })

    childAgent.send(spec.prompt)

    const resultPromise = (async (): Promise<SubagentResult> => {
      try {
        await childAgent.whenIdle()
        const extracted = extractAssistantOutput(childSession, baselineSeq)
        const result: SubagentResult = {
          output: extracted.output,
          summary: extracted.summary,
          stopReason: extracted.stopReason,
        }

        this.ctx.emit('subagent/end', {
          childId,
          name: fullName,
          parentSessionId: parent.session.id,
          result,
        })

        // 通知直属父 Agent（通过持久化双队列 Inbox：空闲时入 next-turn 唤醒，运行中入 next-step 插话）
        if ((spec.delivery ?? 'parent') === 'parent' && !spec.signal?.aborted) {
          const liveParent = this.findAgentBySessionId(parent.session.id)
          if (liveParent) {
            const summaryText = extracted.sentRelayInLastTurn
              ? `Subagent "${fullName}" completed (${result.stopReason}). Note: it already sent you a message via send_message.`
              : result.summary
            const msg = createInboxMessage(
              [{ type: 'text', text: summaryText }],
              {
                kind: 'subagent-settled',
                childId,
                name: fullName,
                stopReason: result.stopReason,
                summary: summaryText,
                isError: result.stopReason === 'error',
              },
            )
            if (liveParent.status === 'idle') {
              liveParent.followup(msg)
            } else {
              liveParent.steer(msg)
            }
          }
        }

        return result
      } finally {
        pool.delete(childId)
        spec.signal?.removeEventListener('abort', onParentSignalAbort)
      }
    })()

    const activation: SubagentActivation = {
      childId,
      name: fullName,
      result: resultPromise,
      dispose: async () => {
        childAgent.cancel('Activation disposed')
        await this.drainDescendants(childAgent)
        await resultPromise.catch(() => {})
        this.activations.delete(childId)
        disposeReg()
      },
    }

    this.activations.set(childId, activation)
    return activation
  }

  /**
   * 协作树内跨分支点对点收发消息（运行中转为即时插话，空闲则冷唤醒开启新 Turn）
   */
  sendMessage(sender: Agent, targetSessionId: string, content: ContentBlock[]): string {
    const senderRoot = this.rootSessionIdOf(sender.session)
    const targetSession = this.ctx.sessions.get(targetSessionId)
    if (!targetSession) {
      throw new SubagentError(`Target agent session "${targetSessionId}" not found`, 'AGENT_NAME_NOT_FOUND')
    }
    const targetRoot = this.rootSessionIdOf(targetSession)
    if (senderRoot !== targetRoot) {
      throw new SubagentError(
        `Agent "${sender.id}" cannot message target "${targetSessionId}" outside its subagent tree`,
        'UNAUTHORIZED',
      )
    }

    let targetAgent = this.findAgentBySessionId(targetSessionId)
    if (!targetAgent) {
      // Cold resume into same tree root
      targetAgent = new ReactLoopAgent(this.ctx, targetSession.id, targetSession, {
        ...this.defaultAgentOptions,
        ...sender.options,
      })
      this.ctx.agents.register(targetAgent)
    }

    const senderName = this.namesOf(sender).self
    const messageId = `msg_${Date.now()}_${++this.messageCounter}`
    const msg = createInboxMessage(
      content,
      {
        kind: 'agent-relay',
        senderSessionId: sender.session.id,
        senderName,
      },
      messageId,
    )
    if (targetAgent.status === 'idle') {
      targetAgent.followup(msg)
    } else {
      targetAgent.steer(msg)
    }
    return messageId
  }

  /**
   * 按权限中断目标子智能体当前执行（保留待处理队列与历史事件，不销毁激活）
   */
  interrupt(targetSessionId: string, authority: SubagentInterruptAuthority): void {
    const targetSession = this.ctx.sessions.get(targetSessionId)
    if (!targetSession) return

    if (authority.kind === 'ancestor') {
      const descendants = this.listDescendants(authority.agent.session.id)
      const isDescendant = descendants.some((d) => d.id === targetSessionId)
      if (!isDescendant) {
        throw new SubagentError(
          `Agent "${authority.agent.id}" is not an ancestor of "${targetSessionId}"`,
          'UNAUTHORIZED',
        )
      }
    }

    const liveTarget = this.findAgentBySessionId(targetSessionId)
    if (liveTarget) {
      liveTarget.cancel('Interrupted by ancestor or user', { keepInbox: true })
    }
  }

  /**
   * 级联中止并等待某父 Agent 下全部活跃子分支退出
   */
  async drainDescendants(parent: Agent): Promise<void> {
    const descendants = this.listDescendants(parent.session.id)
    for (const entry of descendants) {
      const live = this.findAgentBySessionId(entry.id)
      if (live && live.status === 'running') {
        live.cancel('Parent tree draining')
      }
      const act = this.activations.get(entry.id)
      if (act) {
        await act.result.catch(() => {})
      }
    }
  }
}

export default SubagentRuntime
