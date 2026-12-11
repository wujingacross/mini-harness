import type { Session, SessionEvent, SessionHeader } from '../session/index.js'

/**
 * 可由各个领域插件通过 TypeScript Module Augmentation 合并扩展的客户端可见投影表。
 * 对标 @deepseek-ai/dsh-session-projection `SessionProjectionMap`。
 */
export interface SessionProjectionMap {}

export type ClientProjectionKey = Extract<keyof SessionProjectionMap, string>

/**
 * 领域的纯同步状态折叠单元（对标 dsh-session-projection `ProjectionDefinition`）：
 * - 框架层统一订阅 `session/event` 并将每个已提交事件按 `seq` 增量推进到各个 cell；
 * - 领域插件不持有事件订阅，仅声明 `init`、`apply` 与可选的 `wire` 客户端视图转换；
 * - 引用稳定性契约：若某事件不改变本单元状态，`apply` 必须原样返回同一 `state` 引用（Object.is）。
 */
export interface ProjectionDefinition<K extends string, S> {
  readonly key: K
  /** 验证持久化 Checkpoint 中还原的状态（可选，失败时自动触发整日志重算） */
  validateState?(raw: unknown): S
  /** 空日志起始状态 */
  init(header: SessionHeader): S
  /** 纯函数状态转移：仅处理关心事件，无关事件原样返回 `state` */
  apply(state: S, event: SessionEvent): S
  /** 客户端可见视图投影。省略则视为仅限宿主服务端使用的内部投影（如 `messages`）。 */
  wire?: {
    view(state: S): K extends keyof SessionProjectionMap ? SessionProjectionMap[K] : unknown
    validateView?(raw: unknown): K extends keyof SessionProjectionMap ? SessionProjectionMap[K] : unknown
    /** 是否包含在 Session 列表摘要读取 (`summaryKeys()`) 中，默认 true */
    summary?: boolean
  }
  /** 持久化缓存版本号（状态结构或折叠语义不兼容变更时递增） */
  readonly stateVersion: number
}

/**
 * 域插件持有的响应式读取句柄；即便注册注销，依然可用原定单元同步向前推进独立读取。
 */
export interface ProjectionHandle<S> {
  stateOf(session: Session): S
  readerFor(session: Session): () => S
  dispose(): Promise<void>
}

export interface ProjectionSnapshot {
  asOfSeq: number
  values: Partial<SessionProjectionMap>
}

export interface ProjectionCheckpointRow {
  ver: number
  seq: number
  val: unknown
}

export type ProjectionCheckpoint = Record<string, ProjectionCheckpointRow>

export type ProjectionKeySelection =
  | readonly ClientProjectionKey[]
  | ReadonlySet<ClientProjectionKey>

export interface ProjectionChangeItem {
  readonly key: ClientProjectionKey
  readonly val: unknown
}

export type ProjectionChangeListener = (
  session: Session,
  key: ClientProjectionKey,
  value: unknown,
  seq: number,
) => void

export type ProjectionEventChangeListener = (
  session: Session,
  changes: readonly ProjectionChangeItem[],
  seq: number,
) => void
