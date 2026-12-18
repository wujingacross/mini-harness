/**
 * PTC 运行时 Capability Seam 类型契约：
 * 对标 @deepseek-ai/dsh-ptc-runtime。
 * 运行时自身不感知 ToolRegistry / Session 细节，仅负责在受限沙箱中按绑定执行程序。
 */

export type PtcJsonValue =
  | null
  | boolean
  | number
  | string
  | PtcJsonValue[]
  | { [key: string]: PtcJsonValue }

export type PtcOutput = { type: 'text'; text: string }

export type PtcProgramFormat = 'function-body'

/**
 * 带宿主预设可读文本的可检查值：
 * 程序可按普通 JSON 对象/数组字段编程访问；当不改写并直接传给 `inspect(val)` 时，
 * 输出语义化的 `text`（如带行号文件内容或 Diff 预览）。
 */
export class PtcInspectableValue {
  readonly value: PtcJsonValue[] | { [key: string]: PtcJsonValue }
  readonly text: string

  constructor(value: PtcJsonValue[] | { [key: string]: PtcJsonValue }, text: string) {
    this.value = value
    this.text = text
    Object.freeze(this)
  }
}

export type PtcBindingFunction = (
  args: unknown,
  signal?: AbortSignal,
) => Promise<PtcJsonValue | PtcInspectableValue>

export interface PtcBindingErrorClass {
  name: string
  memberNameProperty: string
}

export interface PtcBindingNamespace {
  /** 注入给程序全局变量的标识符，如 `'tools'` */
  global: string
  /** 绑定函数映射表（建议使用 Object.create(null) 以免 __proto__ 等冲突） */
  functions: Record<string, PtcBindingFunction>
  /** 可选类型化错误构造器契约，例如 ToolCallError(toolName) */
  errorClass?: PtcBindingErrorClass
}

export interface PtcRunRequest {
  /** TypeScript 异步函数体源码（支持顶层 await 与 return，运行时自动类型擦除） */
  program: string
  /** 若为 true，忽略返回值完成态的 JSON 校验与回传 */
  discardCompletion?: boolean
  /** 可选状态所属对象（保留接口一致性，Stateless VM provider 忽略） */
  stateOwner?: object
  /** 注入到程序作用域内的宿主绑定命名空间 */
  bindings: PtcBindingNamespace[]
  /** 宿主机当前工作目录（绝对路径） */
  cwd?: string
  /** 毫秒级总预算（含嵌套异步调用）；null 表示无超时限制；省略使用默认配置 */
  timeoutMs?: number | null
  /** 外部中止信号 */
  signal?: AbortSignal
}

export interface PtcRunSpec extends PtcRunRequest {
  cwd: string
  timeoutMs: number | null
}

export interface PtcRunFailure {
  kind: 'exception' | 'timeout' | 'abort' | 'invalid-output' | 'output-limit'
  message: string
}

export interface PtcRunResult {
  value?: PtcJsonValue
  output: PtcOutput[]
  outputTruncated?: boolean
  error?: PtcRunFailure
}

export const PTC_RUNTIME_ERROR_CODES = [
  'PTC_RUNTIME_UNAVAILABLE',
  'PTC_RUNTIME_CONFLICT',
  'PTC_RUNTIME_INVALID_ARGUMENT',
] as const

export type PtcRuntimeErrorCode = (typeof PTC_RUNTIME_ERROR_CODES)[number]

export class PtcRuntimeError extends Error {
  readonly code: PtcRuntimeErrorCode

  constructor(message: string, code: PtcRuntimeErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'PtcRuntimeError'
    this.code = code
  }
}

export const RESERVED_BINDING_GLOBALS: ReadonlySet<string> = new Set([
  'console',
  'inspect',
  'Image',
])

export const RESERVED_ERROR_MEMBERS: ReadonlySet<string> = new Set([
  'name',
  'message',
  'stack',
])

export const RESERVED_BINDING_WORDS: ReadonlySet<string> = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in',
  'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
  'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'implements', 'interface', 'package',
  'private', 'protected', 'public', 'arguments', 'eval',
])
