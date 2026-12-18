import { Context, Service } from 'cordis'
import type { ToolSchema } from '../system-prompt/index.js'
import type { InboxMessage, Session } from '../session/index.js'
import type { Agent } from '../agent/index.js'

export * from './bash.js'
export * from './file.js'
export * from './search.js'

export const RUN_CODE_NAME = 'run_code'
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10

export interface ToolRootRegistry {
  get(name: string): ToolDefinition | undefined
  getAll(): readonly ToolDefinition[]
}

export interface ToolDefinition<TArgs = any> {
  name: string
  description: string
  parameters: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
  }
  /**
   * 对标 @deepseek-ai/dsh-tools ToolDefinition.isConcurrencySafe：
   * 仅显式返回 true 允许与兄弟并发安全工具并行执行；省略/返回非 true/抛错一律作为 exclusive 屏障串行。
   */
  isConcurrencySafe?(args: TArgs): boolean
  execute(args: TArgs, exec?: ToolExecution): Promise<string> | string
}

export interface ToolExecution {
  callId: string
  rootCallId?: string
  name: string
  arguments: Record<string, unknown>
  session?: Session
  agent?: Agent
  signal?: AbortSignal
  /** 将上下文消息延后并在本批工具结束后推入 next-step inbox */
  deferContext?(message: InboxMessage): void
  /** 标记当前轮次在本批工具及已排队的 next-step 处理完成后结束 */
  concludeTurn?(): void
}

export interface ToolExecutionResult {
  content: string
  isError?: boolean
  additionalContexts?: InboxMessage[]
  concludesTurn?: boolean
}

export type PreToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'ask'; reason: string; argumentsSummary?: string }
  | { kind: 'cancel' }

export type PostToolDecision =
  | { kind: 'accept' }
  | { kind: 'replace'; content: string; isError?: boolean }
  | { kind: 'deny'; reason: string }

export interface ToolBatchCallInput {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface ToolBatchInput {
  calls: readonly ToolBatchCallInput[]
  session?: Session
  agent?: Agent
  signal?: AbortSignal
  maxParallelToolCalls?: number
  log?: { turn: number; step: number }
}

export interface ToolBatchCallOutcome {
  callId: string
  result: ToolExecutionResult
}

export interface ToolBatchResult {
  results: ToolBatchCallOutcome[]
  additionalContexts: InboxMessage[]
  concluded: boolean
}

declare module 'cordis' {
  interface Context {
    tools: ToolRegistry
  }

  interface Events {
    'tools/pre-execute'(
      this: ToolRegistry,
      exec: ToolExecution,
      next: () => Promise<PreToolDecision>,
    ): Promise<PreToolDecision>
    'tools/execute'(
      this: ToolRegistry,
      exec: ToolExecution,
      next: () => Promise<ToolExecutionResult>,
    ): Promise<ToolExecutionResult>
    'tools/post-execute'(
      this: ToolRegistry,
      exec: ToolExecution,
      result: Readonly<ToolExecutionResult>,
      next: () => Promise<PostToolDecision>,
    ): Promise<PostToolDecision>
    'tools/result'(this: ToolRegistry, exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): void
    'tools/change'(): void
  }
}

export class NativeToolRegistry implements ToolRootRegistry {
  constructor(private readonly tools: ReadonlyMap<string, ToolDefinition>) {}

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  getAll(): readonly ToolDefinition[] {
    return Array.from(this.tools.values())
  }
}

export class ToolRegistry extends Service {
  static inject = ['systemPrompt']
  private tools = new Map<string, ToolDefinition>()
  private activeRoot: ToolRootRegistry | undefined

  constructor(ctx: Context) {
    super(ctx, 'tools')

    // Automatically feed tool schemas into system prompt assembly
    this.ctx.systemPrompt.registerTools(() => this.schemas())
  }

  /**
   * 切换模型可见工具根注册表（对标 @deepseek-ai/dsh-tools `setRoot`）：
   * - 未切换时使用原生注册表（模型直接可见全部已注册工具）；
   * - 切换为 PtcToolRegistry 时，模型仅可见 `run_code`，底层能力通过 `nativeTools()` 绑定到沙箱 SDK；
   * - 返回清理函数，卸载时恢复原生工具根。
   */
  setRoot(root: ToolRootRegistry): () => void {
    if (this.activeRoot !== undefined) {
      throw new Error('ToolRegistry already has an active root registry; dispose the current root first.')
    }
    this.activeRoot = root
    this.ctx.emit('tools/change')
    return () => {
      if (this.activeRoot === root) {
        this.activeRoot = undefined
        this.ctx.emit('tools/change')
      }
    }
  }

  hasCustomRoot(): boolean {
    return this.activeRoot !== undefined
  }

  register(tool: ToolDefinition): () => void {
    this.tools.set(tool.name, tool)
    this.ctx.emit('tools/change')
    return () => {
      if (this.tools.get(tool.name) === tool) {
        this.tools.delete(tool.name)
        this.ctx.emit('tools/change')
      }
    }
  }

  /** 获取当前宿主已注册的底层工具定义（不受 Root 视图屏蔽影响，供 PTC SDK 绑定消费） */
  nativeTools(): readonly ToolDefinition[] {
    return Array.from(this.tools.values())
  }

  nativeGet(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  get(name: string): ToolDefinition | undefined {
    return this.activeRoot ? this.activeRoot.get(name) : this.tools.get(name)
  }

  schemas(): ToolSchema[] {
    const visible = this.activeRoot ? this.activeRoot.getAll() : Array.from(this.tools.values())
    return visible.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }))
  }

  /**
   * 判断单次工具调用的调度模式（fail-closed：非明确 true 均为 exclusive）
   */
  executionMode(call: { name: string; arguments: Record<string, unknown> }, useNative = false): 'parallel' | 'exclusive' {
    try {
      const tool = useNative ? this.tools.get(call.name) : this.get(call.name)
      if (!tool?.isConcurrencySafe) return 'exclusive'
      return tool.isConcurrencySafe(call.arguments) === true ? 'parallel' : 'exclusive'
    } catch {
      return 'exclusive'
    }
  }

  private async runPreExecute(exec: ToolExecution): Promise<ToolExecutionResult | null> {
    if (exec.signal?.aborted) {
      return { content: 'Error: tool call aborted before dispatch', isError: true }
    }

    const decision = await this.ctx.waterfall(
      this,
      'tools/pre-execute',
      exec,
      () => Promise.resolve<PreToolDecision>({ kind: 'allow' }),
    )

    if (decision.kind === 'cancel' || (exec.signal?.aborted && decision.kind === 'ask')) {
      return { content: 'Error: tool call aborted before dispatch', isError: true }
    }

    if (decision.kind === 'deny') {
      return { content: `Error: ${decision.reason}`, isError: true }
    }

    if (decision.kind === 'ask') {
      const approval = this.ctx.get('approval')
      if (!approval || !exec.session) {
        return {
          content: `Tool "${exec.name}" requires user approval, but no approval channel is currently available (fail-closed).`,
          isError: true,
        }
      }
      const outcome = await approval.request({
        session: exec.session,
        toolName: exec.name,
        callId: exec.callId,
        reason: decision.reason,
        argumentsSummary: decision.argumentsSummary,
        signal: exec.signal,
      })
      if (outcome !== 'allowed-once') {
        const messageByOutcome: Record<Exclude<typeof outcome, 'allowed-once'>, string> = {
          rejected: `Tool "${exec.name}" was rejected by user or session approval policy. Do not retry the same destructive action without explicit user instruction.`,
          cancelled: `Approval request for tool "${exec.name}" was cancelled.`,
          unavailable: `Tool "${exec.name}" requires user approval, but no approval channel is currently available (fail-closed).`,
        }
        return { content: messageByOutcome[outcome], isError: true }
      }
    }

    return null
  }

  private async runPostExecute(
    exec: ToolExecution,
    rawResult: ToolExecutionResult,
  ): Promise<ToolExecutionResult> {
    const decision = await this.ctx.waterfall(
      this,
      'tools/post-execute',
      exec,
      rawResult,
      () => Promise.resolve<PostToolDecision>({ kind: 'accept' }),
    )

    if (decision.kind === 'replace') {
      return {
        ...rawResult,
        content: decision.content,
        isError: decision.isError ?? rawResult.isError,
      }
    }
    if (decision.kind === 'deny') {
      return {
        ...rawResult,
        content: `Error: ${decision.reason}`,
        isError: true,
      }
    }
    return rawResult
  }

  private emitResultSafely(exec: ToolExecution, finalResult: ToolExecutionResult): void {
    try {
      this.ctx.emit('tools/result', exec, finalResult)
    } catch {
      // observers never break committed tool settlement
    }
  }

  async execute(input: ToolExecution): Promise<ToolExecutionResult> {
    return this.runThroughPipeline(input, (name) => this.get(name))
  }

  /**
   * 供 PTC 嵌套绑定等宿主机内部调度使用：绕过面向模型的 Root 屏蔽，但严格穿过完整 pre/execute/post/result 管线
   */
  async executeNative(input: ToolExecution): Promise<ToolExecutionResult> {
    return this.runThroughPipeline(input, (name) => this.nativeGet(name))
  }

  private async runThroughPipeline(
    input: ToolExecution,
    resolveTool: (name: string) => ToolDefinition | undefined,
  ): Promise<ToolExecutionResult> {
    const contexts: InboxMessage[] = []
    let concluded = false

    const exec: ToolExecution = {
      ...input,
      rootCallId: input.rootCallId ?? input.callId,
      deferContext:
        input.deferContext ??
        ((message: InboxMessage) => {
          contexts.push(message)
        }),
      concludeTurn:
        input.concludeTurn ??
        (() => {
          concluded = true
        }),
    }

    const preDenied = await this.runPreExecute(exec)
    if (preDenied) {
      const settled = await this.runPostExecute(exec, preDenied)
      this.emitResultSafely(exec, settled)
      return settled
    }

    const defaultRunner = async (): Promise<ToolExecutionResult> => {
      const tool = resolveTool(exec.name)
      if (!tool) {
        return {
          content: `Error: Tool "${exec.name}" is not registered.`,
          isError: true,
        }
      }
      try {
        const res = await tool.execute(exec.arguments, exec)
        return { content: res, isError: false }
      } catch (err: any) {
        return { content: err?.message || String(err), isError: true }
      }
    }

    const executed = await this.ctx.waterfall(this, 'tools/execute', exec, defaultRunner)
    const normalized: ToolExecutionResult = {
      ...executed,
      ...(contexts.length > 0 || (executed.additionalContexts?.length ?? 0) > 0
        ? { additionalContexts: [...(executed.additionalContexts ?? []), ...contexts] }
        : {}),
      ...(concluded || executed.concludesTurn ? { concludesTurn: true } : {}),
    }

    const finalResult = await this.runPostExecute(exec, normalized)
    this.emitResultSafely(exec, finalResult)
    return finalResult
  }

  /**
   * 批量并发调度器（对标 @deepseek-ai/dsh-tools `executeToolBatch`）：
   * 1. 连续并发安全 (`isConcurrencySafe === true`) 的调用进入受控并发池 (`maxParallelToolCalls`)；
   * 2. 遇到 `exclusive` 调用形成序屏障；
   * 3. `tool/call`、`tool/result`、`additionalContexts` 与 `concludesTurn` 严格按模型产出顺序提交；
   * 4. 若中止，排空已启动调用并为未启动调用填充确定性 `aborted before dispatch` 结果。
   */
  async executeBatch(input: ToolBatchInput): Promise<ToolBatchResult> {
    const maxParallel = input.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS
    if (!Number.isInteger(maxParallel) || maxParallel < 1) {
      throw new RangeError('maxParallelToolCalls must be a positive integer')
    }

    const calls = input.calls
    const outcomes: ToolBatchCallOutcome[] = []
    const allContexts: InboxMessage[] = []
    let concluded = false

    const recordStart = (call: ToolBatchCallInput) => {
      if (input.log && input.session) {
        input.session.append('tool/call', {
          turn: input.log.turn,
          step: input.log.step,
          callId: call.id,
          name: call.name,
          arguments: call.arguments,
        })
      }
      if (input.agent) {
        this.ctx.emit('agent/tool-call', input.agent, {
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        })
      }
    }

    const commitOutcome = (call: ToolBatchCallInput, res: ToolExecutionResult) => {
      if (input.log && input.session) {
        input.session.append('tool/result', {
          turn: input.log.turn,
          step: input.log.step,
          callId: call.id,
          content: res.content,
          isError: res.isError,
        })
      }
      if (input.agent) {
        this.ctx.emit('agent/tool-result', input.agent, {
          callId: call.id,
          content: res.content,
          isError: res.isError,
        })
      }
      outcomes.push({ callId: call.id, result: res })
      if (res.additionalContexts?.length) {
        allContexts.push(...res.additionalContexts)
      }
      if (res.concludesTurn) {
        concluded = true
      }
    }

    const skipCall = (call: ToolBatchCallInput) => {
      recordStart(call)
      commitOutcome(call, {
        content: 'Error: tool call aborted before dispatch',
        isError: true,
      })
    }

    let next = 0
    while (next < calls.length) {
      if (input.signal?.aborted) {
        for (const rest of calls.slice(next)) {
          skipCall(rest)
        }
        break
      }

      const first = calls[next]!
      const mode = this.executionMode({ name: first.name, arguments: first.arguments })

      if (mode === 'exclusive') {
        recordStart(first)
        const res = await this.execute({
          callId: first.id,
          name: first.name,
          arguments: first.arguments,
          session: input.session,
          agent: input.agent,
          signal: input.signal,
        })
        commitOutcome(first, res)
        next += 1
        continue
      }

      // 收集连续 parallel 工具并在受限并发池中重叠调度（按序 commit）
      const group: ToolBatchCallInput[] = []
      while (next + group.length < calls.length) {
        const candidate = calls[next + group.length]!
        if (this.executionMode({ name: candidate.name, arguments: candidate.arguments }) !== 'parallel') {
          break
        }
        group.push(candidate)
      }

      const slotResults: Array<ToolExecutionResult | undefined> = group.map(() => undefined)
      let startedInGroup = 0
      let committedInGroup = 0
      const inFlight = new Map<number, Promise<number>>()

      const commitReady = () => {
        while (committedInGroup < group.length) {
          const settled = slotResults[committedInGroup]
          if (settled === undefined) break
          commitOutcome(group[committedInGroup]!, settled)
          committedInGroup += 1
        }
      }

      const launchNext = () => {
        while (
          !input.signal?.aborted &&
          startedInGroup < group.length &&
          inFlight.size < maxParallel
        ) {
          const idx = startedInGroup
          const call = group[idx]!
          startedInGroup += 1
          recordStart(call)

          const promise = this.execute({
            callId: call.id,
            name: call.name,
            arguments: call.arguments,
            session: input.session,
            agent: input.agent,
            signal: input.signal,
          }).then((res) => {
            slotResults[idx] = res
            return idx
          })
          inFlight.set(idx, promise)
        }
      }

      launchNext()
      while (inFlight.size > 0) {
        const doneIdx = await Promise.race(inFlight.values())
        inFlight.delete(doneIdx)
        commitReady()
        launchNext()
      }
      commitReady()

      for (let i = startedInGroup; i < group.length; i++) {
        skipCall(group[i]!)
      }
      next += group.length
    }

    return {
      results: outcomes,
      additionalContexts: allContexts,
      concluded,
    }
  }
}

export default ToolRegistry
