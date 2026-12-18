import { stripTypeScriptTypes } from 'node:module'
import { isAbsolute } from 'node:path'
import vm from 'node:vm'
import { inspect as utilInspect } from 'node:util'
import { Context, Service } from 'cordis'
import {
  PtcInspectableValue,
  PtcRuntimeError,
  RESERVED_BINDING_GLOBALS,
  RESERVED_BINDING_WORDS,
  RESERVED_ERROR_MEMBERS,
  type PtcBindingErrorClass,
  type PtcBindingNamespace,
  type PtcJsonValue,
  type PtcOutput,
  type PtcProgramFormat,
  type PtcRunFailure,
  type PtcRunRequest,
  type PtcRunResult,
  type PtcRunSpec,
} from './types.js'

declare module 'cordis' {
  interface Context {
    ptcRuntime: PtcRuntime
  }

  interface Events {
    'ptc-runtime/state-lost'(loss: { runtime: PtcRuntime; owner: object }): void
  }
}

const IDENTIFIER_REGEX = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/**
 * Abstract PTC Execution Seam (`ctx.ptcRuntime`) — 对标 @deepseek-ai/dsh-ptc-runtime
 */
export abstract class PtcRuntime extends Service {
  abstract readonly language: string
  abstract readonly isolation: string

  get programFormat(): PtcProgramFormat {
    return 'function-body'
  }

  get retainsState(): boolean {
    return false
  }

  get executionInstructions(): string {
    return ''
  }

  get timeout(): { defaultMs: number; maxMs: number } | undefined {
    return undefined
  }

  constructor(ctx: Context) {
    super(ctx, 'ptcRuntime')
  }

  release(_owner: object): Promise<void> {
    return Promise.resolve()
  }

  abstract resolve(request: PtcRunRequest): PtcRunSpec
  abstract run(spec: PtcRunSpec): Promise<PtcRunResult>
}

export interface NodePtcRuntimeConfig {
  cwd?: string
  defaultTimeoutMs?: number
  maxTimeoutMs?: number
  maxOutputBytes?: number
}

function validateNamespaces(bindings: PtcBindingNamespace[]): void {
  const globals = new Set<string>()
  for (const ns of bindings) {
    if (!IDENTIFIER_REGEX.test(ns.global) || RESERVED_BINDING_WORDS.has(ns.global)) {
      throw new PtcRuntimeError(
        `ptc-runtime: binding global "${ns.global}" is not a usable identifier`,
        'PTC_RUNTIME_INVALID_ARGUMENT',
      )
    }
    if (RESERVED_BINDING_GLOBALS.has(ns.global)) {
      throw new PtcRuntimeError(
        `ptc-runtime: binding global "${ns.global}" conflicts with reserved output global`,
        'PTC_RUNTIME_INVALID_ARGUMENT',
      )
    }
    if (globals.has(ns.global)) {
      throw new PtcRuntimeError(
        `ptc-runtime: duplicate binding global "${ns.global}"`,
        'PTC_RUNTIME_INVALID_ARGUMENT',
      )
    }
    globals.add(ns.global)
  }

  for (const ns of bindings) {
    const errCls = ns.errorClass
    if (!errCls) continue
    if (!IDENTIFIER_REGEX.test(errCls.name) || RESERVED_BINDING_WORDS.has(errCls.name)) {
      throw new PtcRuntimeError(
        `ptc-runtime: error class "${errCls.name}" is not a usable identifier`,
        'PTC_RUNTIME_INVALID_ARGUMENT',
      )
    }
    if (RESERVED_BINDING_GLOBALS.has(errCls.name) || globals.has(errCls.name)) {
      throw new PtcRuntimeError(
        `ptc-runtime: error class "${errCls.name}" collides with declared global`,
        'PTC_RUNTIME_INVALID_ARGUMENT',
      )
    }
    if (!errCls.memberNameProperty || RESERVED_ERROR_MEMBERS.has(errCls.memberNameProperty)) {
      throw new PtcRuntimeError(
        `ptc-runtime: error member property "${errCls.memberNameProperty}" is invalid`,
        'PTC_RUNTIME_INVALID_ARGUMENT',
      )
    }
    globals.add(errCls.name)
  }
}

function toLosslessJson(value: unknown): { ok: true; value: PtcJsonValue } | { ok: false; reason: string } {
  if (value === undefined) {
    return { ok: false, reason: 'value is undefined' }
  }
  try {
    const seen = new WeakSet<object>()
    const validate = (v: unknown): PtcJsonValue => {
      if (v === null || typeof v === 'boolean' || typeof v === 'string') return v
      if (typeof v === 'number') {
        if (!Number.isFinite(v)) {
          throw new Error('non-finite number (NaN/Infinity) is not lossless JSON')
        }
        return v
      }
      if (typeof v === 'bigint' || typeof v === 'function' || typeof v === 'symbol') {
        throw new Error(`type "${typeof v}" is not lossless JSON`)
      }
      if (typeof v === 'object') {
        if (seen.has(v)) throw new Error('circular reference is not lossless JSON')
        seen.add(v)
        if (Array.isArray(v)) {
          const out = v.map((item) => (item === undefined ? null : validate(item)))
          seen.delete(v)
          return out
        }
        const out: Record<string, PtcJsonValue> = {}
        for (const key of Object.keys(v)) {
          const val = (v as Record<string, unknown>)[key]
          if (val !== undefined) {
            out[key] = validate(val)
          }
        }
        seen.delete(v)
        return out
      }
      return null
    }
    return { ok: true, value: validate(value) }
  } catch (err: any) {
    return { ok: false, reason: err?.message || String(err) }
  }
}

function formatInspectArg(arg: unknown, inspectableMap: WeakMap<object, string>): string {
  if (typeof arg === 'string') return arg
  if (arg !== null && typeof arg === 'object') {
    const authored = inspectableMap.get(arg)
    if (authored !== undefined) {
      return authored
    }
  }
  if (arg === null || typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'undefined') {
    return String(arg)
  }
  try {
    return JSON.stringify(arg, null, 2)
  } catch {
    return utilInspect(arg, { depth: 4, breakLength: 100 })
  }
}

class BoundedOutputCollector {
  private usedBytes = 0
  truncated = false
  readonly entries: PtcOutput[] = []

  constructor(private readonly maxBytes: number) {}

  pushText(raw: string): void {
    if (this.truncated || raw.length === 0) return
    const byteLen = Buffer.byteLength(raw, 'utf-8')
    if (this.usedBytes + byteLen <= this.maxBytes) {
      this.usedBytes += byteLen
      this.entries.push({ type: 'text', text: raw })
      return
    }
    const remaining = Math.max(0, this.maxBytes - this.usedBytes)
    if (remaining > 0) {
      // 按 UTF-8 安全截取前缀避免截断多字节字符产生乱码
      let slice = raw
      while (slice.length > 0 && Buffer.byteLength(slice, 'utf-8') > remaining) {
        slice = slice.slice(0, Math.max(0, slice.length - Math.ceil((Buffer.byteLength(slice, 'utf-8') - remaining) / 3) - 1))
      }
      if (slice.length > 0) {
        this.usedBytes += Buffer.byteLength(slice, 'utf-8')
        this.entries.push({ type: 'text', text: slice })
      }
    }
    this.truncated = true
  }
}

function makeBindingErrorConstructor(
  desc: PtcBindingErrorClass,
): { ctor: new (message: string, memberName: string) => Error } {
  const Cls = class extends Error {
    constructor(message: string, memberName: string) {
      super(message)
      this.name = desc.name
      Object.defineProperty(this, desc.memberNameProperty, {
        value: memberName,
        enumerable: true,
        configurable: true,
      })
    }
  }
  Object.defineProperty(Cls, 'name', { value: desc.name })
  return { ctor: Cls as any }
}

/**
 * Node VM + 类型擦除 TypeScript PTC 运行时实现（对标 `@deepseek-ai/dsh-ptc-runtime-node`）：
 * - 利用 Node 24 原生 `stripTypeScriptTypes` 零外部依赖剥离 TypeScript 类型注解；
 * - 每次执行创建独立 `node:vm` 上下文（禁用代码字符串求值 `strings: false` 与 `wasm: false`），
 *   防止访问宿主 `process`、`fs` 或 `eval`/`Function` 逃逸；
 * - 支持 `inspect(...values)`、`console.*`、Null-prototype 命名空间、自定义 `ToolCallError` 以及精确超时与外部 `AbortSignal` 控制。
 */
export class NodePtcRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'vm'

  private readonly defaultCwd: string
  private readonly defaultTimeoutMs: number
  private readonly maxTimeoutMs: number
  private readonly maxOutputBytes: number
  private readonly activeControllers = new Set<AbortController>()
  private disposed = false

  constructor(ctx: Context, config: NodePtcRuntimeConfig = {}) {
    super(ctx)
    this.defaultCwd = config.cwd ?? process.cwd()
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? 30_000
    this.maxTimeoutMs = config.maxTimeoutMs ?? 120_000
    this.maxOutputBytes = config.maxOutputBytes ?? 64 * 1024

    this.ctx.effect(() => () => {
      this.disposed = true
      for (const ac of this.activeControllers) {
        ac.abort(new Error('PtcRuntime disposed'))
      }
      this.activeControllers.clear()
    })
  }

  override get timeout(): { defaultMs: number; maxMs: number } {
    return { defaultMs: this.defaultTimeoutMs, maxMs: this.maxTimeoutMs }
  }

  resolve(request: PtcRunRequest): PtcRunSpec {
    if (this.disposed) {
      throw new PtcRuntimeError('PTC runtime has been disposed', 'PTC_RUNTIME_UNAVAILABLE')
    }
    if (typeof request.program !== 'string') {
      throw new PtcRuntimeError('program must be a string', 'PTC_RUNTIME_INVALID_ARGUMENT')
    }

    const cwd = request.cwd ?? this.defaultCwd
    if (!isAbsolute(cwd)) {
      throw new PtcRuntimeError(`cwd must be an absolute path, got "${cwd}"`, 'PTC_RUNTIME_INVALID_ARGUMENT')
    }

    validateNamespaces(request.bindings)

    let timeoutMs: number | null
    if (request.timeoutMs === undefined) {
      timeoutMs = this.defaultTimeoutMs
    } else if (request.timeoutMs === null) {
      timeoutMs = null
    } else {
      if (!Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0) {
        throw new PtcRuntimeError(
          `timeoutMs must be a positive finite number or null, got ${String(request.timeoutMs)}`,
          'PTC_RUNTIME_INVALID_ARGUMENT',
        )
      }
      timeoutMs = Math.min(request.timeoutMs, this.maxTimeoutMs)
    }

    return {
      ...request,
      cwd,
      timeoutMs,
    }
  }

  async run(spec: PtcRunSpec): Promise<PtcRunResult> {
    if (this.disposed) {
      throw new PtcRuntimeError('PTC runtime has been disposed', 'PTC_RUNTIME_UNAVAILABLE')
    }
    if (!spec || typeof spec.cwd !== 'string' || !isAbsolute(spec.cwd) || spec.timeoutMs === undefined) {
      throw new PtcRuntimeError('spec must come from resolve()', 'PTC_RUNTIME_INVALID_ARGUMENT')
    }

    const collector = new BoundedOutputCollector(this.maxOutputBytes)
    const inspectableMap = new WeakMap<object, string>()
    const internalAbort = new AbortController()
    this.activeControllers.add(internalAbort)

    const onOuterAbort = () => {
      internalAbort.abort(spec.signal?.reason ?? new Error('aborted'))
    }
    if (spec.signal) {
      if (spec.signal.aborted) {
        this.activeControllers.delete(internalAbort)
        return {
          output: [],
          error: {
            kind: 'abort',
            message: String(spec.signal.reason || 'aborted'),
          },
        }
      }
      spec.signal.addEventListener('abort', onOuterAbort, { once: true })
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    const userTimers = new Set<ReturnType<typeof setTimeout>>()
    let timedOut = false
    const evalSignal = internalAbort.signal

    try {
      // 1. 构建参数签名与沙箱全局对象（Null-prototype 隔离宿主能力）
      const paramNames: string[] = ['inspect', 'console']
      const paramValues: unknown[] = []

      const inspectFn = (...values: unknown[]): void => {
        if (values.length === 0) return
        const formatted = values.map((v) => formatInspectArg(v, inspectableMap)).join(' ')
        collector.pushText(`${formatted}\n`)
      }

      const sandboxConsole = Object.freeze({
        log: (...args: unknown[]) => inspectFn(...args),
        info: (...args: unknown[]) => inspectFn(...args),
        warn: (...args: unknown[]) => inspectFn(...args),
        error: (...args: unknown[]) => inspectFn(...args),
      })

      paramValues.push(inspectFn, sandboxConsole)

      const sandboxGlobals: Record<string, unknown> = Object.create(null)
      sandboxGlobals.setTimeout = (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (evalSignal.aborted) return 0
        const handle = setTimeout(() => {
          userTimers.delete(handle)
          if (!evalSignal.aborted) fn(...args)
        }, ms)
        userTimers.add(handle)
        return handle
      }
      sandboxGlobals.clearTimeout = (handle: ReturnType<typeof setTimeout>) => {
        userTimers.delete(handle)
        clearTimeout(handle)
      }

      for (const ns of spec.bindings) {
        const errorInfo = ns.errorClass ? makeBindingErrorConstructor(ns.errorClass) : undefined
        if (errorInfo && ns.errorClass) {
          sandboxGlobals[ns.errorClass.name] = errorInfo.ctor
        }

        const nsObj: Record<string, unknown> = Object.create(null)
        for (const fnName of Object.keys(ns.functions)) {
          const hostFn = ns.functions[fnName]!
          Object.defineProperty(nsObj, fnName, {
            enumerable: true,
            value: async (args: unknown = {}) => {
              if (evalSignal.aborted) {
                throw new Error('Program execution was stopped')
              }
              try {
                const resolved = await hostFn(args, evalSignal)
                if (resolved instanceof PtcInspectableValue) {
                  const cloned = structuredClone(resolved.value)
                  if (cloned !== null && typeof cloned === 'object') {
                    inspectableMap.set(cloned, resolved.text)
                  }
                  return cloned
                }
                return resolved
              } catch (err: any) {
                const message = err?.message || String(err)
                if (errorInfo) {
                  throw new errorInfo.ctor(message, fnName)
                }
                throw new Error(message)
              }
            },
          })
        }

        paramNames.push(ns.global)
        paramValues.push(nsObj)
      }

      // 2. 使用 Node 24 stripTypeScriptTypes 剥离 TypeScript 类型注解
      const wrappedSource = `(async function __ptc_main__(${paramNames.join(', ')}) { "use strict";\n${spec.program}\n})`
      let strippedSource: string
      try {
        strippedSource = stripTypeScriptTypes(wrappedSource, { mode: 'strip' })
      } catch (err: any) {
        return {
          output: [],
          error: {
            kind: 'exception',
            message: `TypeScript syntax error: ${err?.message || String(err)}`,
          },
        }
      }

      // 3. 在禁用动态 codegen 的隔离 VM Context 中编译与运行
      const vmContext = vm.createContext(sandboxGlobals, {
        codeGeneration: { strings: false, wasm: false },
      })

      let fn: (...args: unknown[]) => Promise<unknown>
      try {
        fn = vm.runInContext(strippedSource, vmContext, {
          filename: 'ptc-program.ts',
          ...(spec.timeoutMs !== null ? { timeout: spec.timeoutMs } : {}),
        })
      } catch (err: any) {
        const isVmTimeout = String(err?.code) === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
        return {
          output: [],
          error: {
            kind: isVmTimeout ? 'timeout' : 'exception',
            message: err?.message || String(err),
          },
        }
      }

      // 4. 异步运行并竞争 timeout / abort 结算
      let resolveStop!: (failure: PtcRunFailure) => void
      const stopPromise = new Promise<PtcRunFailure>((resolve) => {
        resolveStop = resolve
      })

      if (spec.timeoutMs !== null) {
        timeoutHandle = setTimeout(() => {
          timedOut = true
          const msg = `PTC execution timed out after ${spec.timeoutMs}ms`
          internalAbort.abort(new Error(msg))
          resolveStop({ kind: 'timeout', message: msg })
        }, spec.timeoutMs)
      }

      internalAbort.signal.addEventListener(
        'abort',
        () => {
          if (!timedOut) {
            resolveStop({
              kind: 'abort',
              message: String(internalAbort.signal.reason || 'aborted'),
            })
          }
        },
        { once: true },
      )

      const runPromise = (async (): Promise<PtcRunResult> => {
        try {
          // 为同步死循环预留短暂 VM 执行超时上限
          let execPromise: Promise<unknown>
          if (spec.timeoutMs !== null) {
            Object.defineProperty(vmContext, '__ptc_invoke__', {
              configurable: true,
              enumerable: false,
              value: () => fn(...paramValues),
            })
            execPromise = vm.runInContext('__ptc_invoke__()', vmContext, {
              timeout: spec.timeoutMs,
            })
          } else {
            execPromise = fn(...paramValues)
          }

          const rawValue = await execPromise
          if (evalSignal.aborted) {
            return {
              output: collector.entries,
              ...(collector.truncated ? { outputTruncated: true } : {}),
              error: {
                kind: timedOut ? 'timeout' : 'abort',
                message: String(evalSignal.reason || (timedOut ? 'timeout' : 'aborted')),
              },
            }
          }

          if (spec.discardCompletion || rawValue === undefined) {
            return {
              output: collector.entries,
              ...(collector.truncated ? { outputTruncated: true } : {}),
            }
          }

          const checked = toLosslessJson(rawValue)
          if (!checked.ok) {
            return {
              output: collector.entries,
              ...(collector.truncated ? { outputTruncated: true } : {}),
              error: {
                kind: 'invalid-output',
                message: `Program return value is not lossless JSON: ${checked.reason}`,
              },
            }
          }

          const resultBytes = Buffer.byteLength(JSON.stringify(checked.value), 'utf-8')
          if (resultBytes > this.maxOutputBytes) {
            return {
              output: collector.entries,
              ...(collector.truncated ? { outputTruncated: true } : {}),
              error: {
                kind: 'output-limit',
                message: `Program return value exceeded maxOutputBytes (${this.maxOutputBytes})`,
              },
            }
          }

          return {
            value: checked.value,
            output: collector.entries,
            ...(collector.truncated ? { outputTruncated: true } : {}),
          }
        } catch (err: any) {
          if (String(err?.code) === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
            return {
              output: collector.entries,
              ...(collector.truncated ? { outputTruncated: true } : {}),
              error: {
                kind: 'timeout',
                message: `PTC execution timed out after ${spec.timeoutMs}ms`,
              },
            }
          }
          if (evalSignal.aborted) {
            return {
              output: collector.entries,
              ...(collector.truncated ? { outputTruncated: true } : {}),
              error: {
                kind: timedOut ? 'timeout' : 'abort',
                message: String(evalSignal.reason || (timedOut ? 'timeout' : 'aborted')),
              },
            }
          }
          return {
            output: collector.entries,
            ...(collector.truncated ? { outputTruncated: true } : {}),
            error: {
              kind: 'exception',
              message: err?.message || String(err),
            },
          }
        }
      })()

      const settled = await Promise.race([
        runPromise,
        stopPromise.then(
          (failure): PtcRunResult => ({
            output: collector.entries,
            ...(collector.truncated ? { outputTruncated: true } : {}),
            error: failure,
          }),
        ),
      ])

      return settled
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
      for (const timer of userTimers) clearTimeout(timer)
      userTimers.clear()
      spec.signal?.removeEventListener('abort', onOuterAbort)
      this.activeControllers.delete(internalAbort)
    }
  }
}

export default NodePtcRuntime
