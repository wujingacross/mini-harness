import type { Context } from 'cordis'
import type { PtcBindingFunction, PtcRuntime } from '../ptc-runtime/index.js'
import {
  RUN_CODE_NAME,
  type ToolDefinition,
  type ToolExecution,
  type ToolExecutionResult,
  type ToolRootRegistry,
} from '../tools/index.js'
import { renderToolsSdk } from './ts-types.js'
import { resolvePtcConfig, type PtcRegistryConfig, type ResolvedPtcRegistryConfig } from './types.js'

const PTC_ONLY_INSTRUCTION =
  `\`${RUN_CODE_NAME}\` is the only tool you can call directly — calling any other tool directly will fail. Call all available tools inside \`run_code\` as \`await tools.<name>(args)\` per the TypeScript SDK below.`

function cloneJsonArgs(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('tool arguments must be a JSON object (e.g. `{}`)')
  }
  return structuredClone(value) as Record<string, unknown>
}

interface QueuedDispatch {
  start: () => Promise<void>
  commit: () => void
  settled: boolean
  mode?: 'parallel' | 'exclusive'
  classify: () => 'parallel' | 'exclusive'
  abandon: () => void
}

/**
 * PTC 根工具注册表 (`PtcToolRegistry`, 对标 `@deepseek-ai/dsh-tool-registry-ptc`)：
 * - 通过 `ctx.tools.setRoot(this)` 将模型可见视图切换为单一 `run_code` 工具；
 * - 向系统提示词注入 `tools:ptc-only` 规则与确定性生成的 `tools:sdk` TypeScript 声明；
 * - 将程序内部的 `await tools.foo(args)` 调用经受控并发/序屏障调度器桥接到 `ctx.tools.executeNative()`，
 *   完整经过 Plan / Approval / FS Freshness 守卫，并记录 log-only 审计事件 `tool/ptc-dispatch-*`。
 */
export class PtcToolRegistry implements ToolRootRegistry {
  private readonly config: ResolvedPtcRegistryConfig
  private readonly entry: ToolDefinition

  constructor(
    private readonly ctx: Context,
    config: PtcRegistryConfig = {},
  ) {
    this.config = resolvePtcConfig(config)
    this.entry = this.createRunCodeDefinition()
  }

  private getRuntime(): PtcRuntime {
    const runtime = this.ctx.get('ptcRuntime') as PtcRuntime | undefined
    if (!runtime) {
      throw new Error('PTC mode requires ctx.ptcRuntime to be registered (e.g. NodePtcRuntime)')
    }
    if (runtime.language !== 'typescript') {
      throw new Error(`Unsupported PTC runtime language "${runtime.language}"; expected "typescript"`)
    }
    return runtime
  }

  get(name: string): ToolDefinition | undefined {
    return name === this.entry.name ? this.entry : undefined
  }

  getAll(): readonly ToolDefinition[] {
    return [this.entry]
  }

  /** 获取程序内部可编程绑定的全部宿主能力工具（排除 `run_code` 自身） */
  bindings(): readonly ToolDefinition[] {
    return this.ctx.tools.nativeTools().filter((t) => t.name !== this.entry.name)
  }

  renderSdk(): string {
    return renderToolsSdk(
      this.bindings().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    )
  }

  /**
   * 将当前 PTC 注册表安装为 `ctx.tools` 根视图并挂载 `tools:ptc-only` / `tools:sdk` 提示词段落；
   * 返回清理函数，释放时无缝切回原生工具模式。
   */
  mountRoot(): () => void {
    const unregisterRoot = this.ctx.tools.setRoot(this)
    const unregisterOnlyPrompt = this.ctx.systemPrompt.section({
      name: 'tools:ptc-only',
      order: 20,
      text: () => (this.ctx.tools.get(RUN_CODE_NAME) === this.entry ? PTC_ONLY_INSTRUCTION : ''),
    })
    const unregisterSdkPrompt = this.ctx.systemPrompt.section({
      name: 'tools:sdk',
      order: 25,
      text: () => (this.ctx.tools.get(RUN_CODE_NAME) === this.entry ? this.renderSdk() : ''),
    })

    return () => {
      unregisterSdkPrompt()
      unregisterOnlyPrompt()
      unregisterRoot()
    }
  }

  private createRunCodeDefinition(): ToolDefinition<{
    code: string
    description: string
    timeoutMs?: number
  }> {
    return {
      name: RUN_CODE_NAME,
      description:
        'Execute a TypeScript async function body against the declared `tools` bindings. ' +
        'Call `await tools.name(args)` and use `inspect(...values)` to output only the selected text or data you want in context.',
      parameters: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description: 'The body of an async TypeScript function (erasable syntax; top-level await & return allowed).',
          },
          description: {
            type: 'string',
            description: 'Short 5-10 word active summary of what this program does.',
          },
          timeoutMs: {
            type: 'number',
            description: 'Optional positive execution budget in milliseconds (capped by host maximum).',
          },
        },
        required: ['code', 'description'],
      },
      execute: async (args, exec) => this.executeProgram(args, exec),
    }
  }

  private async executeProgram(
    args: { code: string; description: string; timeoutMs?: number },
    exec?: ToolExecution,
  ): Promise<string> {
    if (!args || typeof args.code !== 'string') {
      throw new Error('run_code requires a string `code` argument')
    }

    const runtime = this.getRuntime()
    const runController = new AbortController()
    const onOuterAbort = () => {
      runController.abort(exec?.signal?.reason ?? new Error('aborted'))
    }
    if (exec?.signal) {
      if (exec.signal.aborted) {
        throw new Error('Execution aborted before run_code started')
      }
      exec.signal.addEventListener('abort', onOuterAbort, { once: true })
    }

    let toolCallAttempts = 0
    let maxSubCalls = Infinity
    const maxParallel = this.config.maxParallelSubCalls

    // 批内受控并发与序屏障队列（对标 tool-registry-ptc `drive()`）
    const pendingQueue: QueuedDispatch[] = []
    const commitQueue: QueuedDispatch[] = []
    const inFlight = new Set<Promise<void>>()
    let exclusiveActive = false
    let driving = false
    let driverPromise: Promise<void> = Promise.resolve()
    let wake: (() => void) | undefined

    const wakeup = () => {
      const fn = wake
      wake = undefined
      fn?.()
    }

    const drive = (): Promise<void> => {
      if (driving) return driverPromise
      driving = true
      driverPromise = (async () => {
        try {
          for (;;) {
            const signal = new Promise<void>((resolve) => {
              wake = resolve
            })

            const commitHead = commitQueue[0]
            if (commitHead && commitHead.settled) {
              commitQueue.shift()
              commitHead.commit()
              if (commitHead.mode === 'exclusive') {
                exclusiveActive = false
              }
              continue
            }

            const nextPending = pendingQueue[0]
            if (nextPending) {
              if (runController.signal.aborted) {
                pendingQueue.shift()
                nextPending.abandon()
                continue
              }
              const mode = nextPending.classify()
              const hasSlot =
                !exclusiveActive &&
                (mode === 'exclusive' ? inFlight.size === 0 : inFlight.size < maxParallel)
              if (hasSlot) {
                if (mode === 'exclusive') exclusiveActive = true
                nextPending.mode = mode
                pendingQueue.shift()
                commitQueue.push(nextPending)
                const flight = nextPending.start().finally(() => {
                  inFlight.delete(flight)
                  wakeup()
                })
                inFlight.add(flight)
                continue
              }
            }

            if (pendingQueue.length === 0 && commitQueue.length === 0 && inFlight.size === 0) {
              return
            }
            await signal
          }
        } finally {
          driving = false
          wake = undefined
        }
      })()
      return driverPromise
    }

    const runBinding = (toolName: string): PtcBindingFunction => {
      return async (rawArgs: unknown, callSignal?: AbortSignal) => {
        if (runController.signal.aborted) {
          throw new Error(`${RUN_CODE_NAME} run already ended; ${toolName} not dispatched`)
        }
        const n = ++toolCallAttempts
        if (n > maxSubCalls) {
          const msg = `PTC sub-call limit exceeded (attempted ${n} > max ${maxSubCalls}, rate ${this.config.maxSubCallsPerMinute}/min)`
          runController.abort(new Error(msg))
          throw new Error(msg)
        }

        const parsedArgs = cloneJsonArgs(rawArgs)
        const parentCallId = exec?.callId ?? 'ptc'
        const rootCallId = exec?.rootCallId ?? parentCallId
        const subCallId = `${parentCallId}:ptc:${n}`

        const localController = new AbortController()
        const combinedSignal = callSignal
          ? AbortSignal.any([runController.signal, callSignal, localController.signal])
          : AbortSignal.any([runController.signal, localController.signal])

        const outcome = await new Promise<ToolExecutionResult>((resolve, reject) => {
          let resultBox: ToolExecutionResult | undefined
          const entry: QueuedDispatch = {
            settled: false,
            classify: () =>
              this.ctx.tools.executionMode({ name: toolName, arguments: parsedArgs }, true),
            abandon: () => {
              reject(new Error(`${RUN_CODE_NAME} aborted before dispatching ${toolName}`))
            },
            start: async () => {
              try {
                exec?.session?.append('tool/ptc-dispatch-start', {
                  rootCallId,
                  parentCallId,
                  subCallId,
                  name: toolName,
                  arguments: parsedArgs,
                })
                resultBox = await this.ctx.tools.executeNative({
                  callId: subCallId,
                  rootCallId,
                  name: toolName,
                  arguments: parsedArgs,
                  session: exec?.session,
                  agent: exec?.agent,
                  signal: combinedSignal,
                  deferContext: exec?.deferContext,
                  concludeTurn: exec?.concludeTurn,
                })
              } catch (err: any) {
                resultBox = {
                  content: err?.message || String(err),
                  isError: true,
                }
              } finally {
                entry.settled = true
              }
            },
            commit: () => {
              const settled = resultBox ?? { content: 'Internal error: missing result', isError: true }
              exec?.session?.append('tool/ptc-dispatch', {
                rootCallId,
                parentCallId,
                subCallId,
                name: toolName,
                arguments: parsedArgs,
                content: settled.content,
                isError: Boolean(settled.isError),
              })
              resolve(settled)
            },
          }
          pendingQueue.push(entry)
          wakeup()
          void drive()
        })

        if (runController.signal.aborted) {
          throw new Error(`${RUN_CODE_NAME} run is over; discarding ${toolName} result`)
        }
        if (outcome.isError) {
          throw new Error(outcome.content)
        }
        return outcome.content
      }
    }

    // Null-prototype 映射防原型链污染（如工具名碰撞 constructor / __proto__）
    const functions: Record<string, PtcBindingFunction> = Object.create(null)
    for (const def of this.bindings()) {
      Object.defineProperty(functions, def.name, {
        enumerable: true,
        value: runBinding(def.name),
      })
    }

    const cwd = exec?.session?.header?.cwd || process.cwd()
    const spec = runtime.resolve({
      program: args.code,
      discardCompletion: true,
      cwd,
      timeoutMs: args.timeoutMs,
      signal: runController.signal,
      bindings: [
        {
          global: 'tools',
          functions,
          errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
        },
      ],
    })

    maxSubCalls =
      spec.timeoutMs === null
        ? Infinity
        : Math.floor((spec.timeoutMs / 60_000) * this.config.maxSubCallsPerMinute)

    try {
      const result = await runtime.run(spec)
      const textOutput = result.output.map((b) => b.text).join('')
      if (result.error) {
        const parts = [`${result.error.kind}: ${result.error.message}`]
        if (textOutput.trim()) {
          parts.push(`Captured output:\n${textOutput.trimEnd()}`)
        }
        if (result.outputTruncated) {
          parts.push('(Output was truncated)')
        }
        throw new Error(parts.join('\n'))
      }

      const details: string[] = []
      if (textOutput.length > 0) details.push(textOutput.trimEnd())
      if (result.outputTruncated) {
        details.push('Program completed. Output was truncated; inspect narrower slices if needed.')
      }
      return details.length > 0 ? details.join('\n') : `(${RUN_CODE_NAME} completed with no output)`
    } finally {
      runController.abort(`${RUN_CODE_NAME} finished`)
      wakeup()
      await drive()
      exec?.signal?.removeEventListener('abort', onOuterAbort)
    }
  }
}
