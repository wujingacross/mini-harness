import { Context, Service } from 'cordis'
import type { Session, SessionEvent, SessionHeader } from '../session/index.js'
import type {
  ClientProjectionKey,
  ProjectionChangeListener,
  ProjectionCheckpoint,
  ProjectionDefinition,
  ProjectionEventChangeListener,
  ProjectionHandle,
  ProjectionKeySelection,
  ProjectionSnapshot,
  SessionProjectionMap,
} from './types.js'

declare module 'cordis' {
  interface Context {
    sessionProjections: SessionProjectionRegistry
  }
}

interface ErasedDefinition {
  key: string
  validateState?: (raw: unknown) => unknown
  init(header: SessionHeader): unknown
  apply(state: unknown, event: SessionEvent): unknown
  wire?: {
    view(state: unknown): unknown
    validateView?: (raw: unknown) => unknown
    summary: boolean
  }
  stateVersion: number
}

interface UnitCell {
  state: unknown
  /** 已折叠到的最新事件序号；空日志为 -1 */
  observedSeq: number
  /** 已折叠到的事件数组长度（兼容历史日志存在重复或非连续 seq 的场景） */
  observedCount: number
  /** `[previousView, currentView]`：借助 `Object.is` 抑制未实际变化的视图推送 */
  readonly views: [unknown, unknown]
}

interface Registration {
  readonly def: ErasedDefinition
  readonly cells: WeakMap<Session, UnitCell>
  refs: number
}

function selectedKeys(keys: ProjectionKeySelection | undefined): ReadonlySet<string> | undefined {
  if (keys === undefined) return undefined
  return keys instanceof Set ? keys : new Set<string>(keys)
}

/**
 * SessionProjectionRegistry (`ctx.sessionProjections`)
 * 对标 @deepseek-ai/dsh-session-projection：
 * 1. 全局单一订阅 `session/created` 与 `session/event`，将已提交事件增量折叠进各注册单元的 Watermark Cell；
 * 2. 利用引用稳定性（Object.is）判断状态与视图变更，并通过 `onChanged` / `onEventChanged` 发布精准增量更新；
 * 3. 提供同步一致性快照 `snapshot(session, keys?)` 与持久化检查点 `checkpoint` / `restore` / `viewCheckpoint`。
 */
export class SessionProjectionRegistry extends Service {
  static inject = ['sessions']

  private readonly registrations = new Map<string, Registration>()
  private summaryKeySet: ReadonlySet<ClientProjectionKey> | undefined
  private readonly listeners = new Set<ProjectionChangeListener>()
  private readonly eventListeners = new Set<ProjectionEventChangeListener>()

  constructor(ctx: Context) {
    super(ctx, 'sessionProjections')

    ctx.on('session/created', (session: Session) => {
      if (session.seq !== 0) return
      for (const registration of this.registrations.values()) {
        if (registration.refs === 0) continue
        if (registration.cells.has(session)) continue
        registration.cells.set(session, {
          state: registration.def.init(session.header),
          observedSeq: -1,
          observedCount: 0,
          views: [undefined, undefined],
        })
      }
    })

    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      this.drive(session, event)
    })
  }

  /**
   * 注册一个状态投影单元，返回可跨作用域持有的同步读取句柄。
   */
  register<K extends string, S>(definition: ProjectionDefinition<K, S>): ProjectionHandle<S> {
    if (!Number.isSafeInteger(definition.stateVersion) || definition.stateVersion < 0) {
      throw new Error(
        `session projection "${definition.key}" stateVersion must be a non-negative integer, got ${String(definition.stateVersion)}`,
      )
    }

    const erased: ErasedDefinition = {
      key: definition.key,
      validateState: definition.validateState,
      init: (header) => definition.init(header),
      apply: (state, event) => definition.apply(state as S, event),
      wire: definition.wire
        ? {
            view: (state) => definition.wire!.view(state as S),
            validateView: definition.wire.validateView,
            summary: definition.wire.summary !== false,
          }
        : undefined,
      stateVersion: definition.stateVersion,
    }

    let registration!: Registration
    const dispose = this.ctx.effect(() => {
      const existing = this.registrations.get(erased.key)
      if (!existing || existing.refs === 0) {
        registration = { def: erased, cells: new WeakMap(), refs: 1 }
        this.registrations.set(erased.key, registration)
        this.summaryKeySet = undefined
      } else {
        if (existing.def.stateVersion !== erased.stateVersion) {
          throw new Error(
            `session projection key "${erased.key}" is already registered at stateVersion ${existing.def.stateVersion}; got ${erased.stateVersion}`,
          )
        }
        if (existing.def.wire?.summary !== erased.wire?.summary) {
          throw new Error(
            `session projection key "${erased.key}" summary flag mismatch with existing registration`,
          )
        }
        existing.refs += 1
        registration = existing
      }

      return () => {
        registration.refs -= 1
        if (registration.refs === 0) {
          this.summaryKeySet = undefined
        }
      }
    })

    const handle: ProjectionHandle<S> = {
      stateOf: (session) => this.cellFor(registration, session).state as S,
      readerFor: (session) => () => handle.stateOf(session),
      dispose: async () => {
        await dispose()
      },
    }
    return handle
  }

  onChanged(listener: ProjectionChangeListener): () => void {
    const dispose = this.ctx.effect(() => {
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    })
    return () => void dispose()
  }

  onEventChanged(listener: ProjectionEventChangeListener): () => void {
    const dispose = this.ctx.effect(() => {
      this.eventListeners.add(listener)
      return () => {
        this.eventListeners.delete(listener)
      }
    })
    return () => void dispose()
  }

  /**
   * 同步一致性读取指定会话上全部（或选定）客户端可见投影视图。
   */
  snapshot(session: Session, keys?: ProjectionKeySelection): ProjectionSnapshot {
    const values: Record<string, unknown> = {}
    const selected = selectedKeys(keys)
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      if (registration.def.wire === undefined) continue
      if (selected !== undefined && !selected.has(registration.def.key)) continue
      const cell = this.cellFor(registration, session)
      values[registration.def.key] = this.viewCell(registration, cell)
    }
    return {
      asOfSeq: session.seq - 1,
      values: values as Partial<SessionProjectionMap>,
    }
  }

  summaryKeys(): ReadonlySet<ClientProjectionKey> {
    if (!this.summaryKeySet) {
      const keys = new Set<ClientProjectionKey>()
      for (const registration of this.registrations.values()) {
        if (registration.refs === 0) continue
        if (!registration.def.wire || !registration.def.wire.summary) continue
        keys.add(registration.def.key as ClientProjectionKey)
      }
      this.summaryKeySet = keys
    }
    return this.summaryKeySet
  }

  checkpoint(session: Session): ProjectionCheckpoint {
    const rows: ProjectionCheckpoint = {}
    for (const registration of this.registrations.values()) {
      const cell =
        registration.refs === 0
          ? registration.cells.get(session)
          : this.cellFor(registration, session)
      if (!cell) continue
      rows[registration.def.key] = {
        ver: registration.def.stateVersion,
        seq: cell.observedSeq,
        val: structuredClone(cell.state),
      }
    }
    return rows
  }

  restoreFloor(checkpoint: ProjectionCheckpoint): number | undefined {
    let floor: number | undefined
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      const row = checkpoint[registration.def.key]
      const need =
        row && row.ver === registration.def.stateVersion ? Math.max(row.seq + 1, 0) : 0
      floor = floor === undefined ? need : Math.min(floor, need)
    }
    return floor === undefined ? undefined : Math.max(floor - 1, 0)
  }

  viewCheckpoint(
    checkpoint: ProjectionCheckpoint,
    keys?: ProjectionKeySelection,
  ): Partial<SessionProjectionMap> {
    const values: Record<string, unknown> = {}
    const selected = selectedKeys(keys)
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      const def = registration.def
      if (!def.wire) continue
      if (selected && !selected.has(def.key)) continue
      const row = checkpoint[def.key]
      if (!row || row.ver !== def.stateVersion) continue
      let state = row.val
      try {
        if (def.validateState) state = def.validateState(state)
      } catch {
        continue
      }
      const rawView = def.wire.view(state)
      values[def.key] = def.wire.validateView ? def.wire.validateView(rawView) : rawView
    }
    return values as Partial<SessionProjectionMap>
  }

  restore(
    checkpoint: ProjectionCheckpoint,
    events: readonly SessionEvent[],
    baseSeq: number,
    header: SessionHeader,
  ): { snapshot: ProjectionSnapshot; checkpoint: ProjectionCheckpoint } {
    const endSeq = events.at(-1)?.seq ?? baseSeq - 1
    const beforeBase = baseSeq - 1
    const values: Record<string, unknown> = {}
    const refreshed: ProjectionCheckpoint = {}

    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      const def = registration.def
      const row = checkpoint[def.key]
      const usable =
        row !== undefined &&
        row.ver === def.stateVersion &&
        row.seq >= beforeBase &&
        row.seq <= endSeq

      if (!usable && baseSeq > 0) {
        throw new Error(
          `session projection "${def.key}" cannot restore from seq ${baseSeq}: checkpoint missing/stale/ahead`,
        )
      }

      let state: unknown
      if (usable) {
        state = def.validateState ? def.validateState(structuredClone(row.val)) : structuredClone(row.val)
      } else {
        state = def.init(header)
      }

      const from = usable ? row.seq : beforeBase
      const startIndex = from - baseSeq + 1
      for (let i = startIndex; i < events.length; i++) {
        const evt = events[i]
        const expectedSeq = baseSeq + i
        if (!evt || evt.seq !== expectedSeq) {
          throw new Error(
            `session projection "${def.key}" cannot restore across missing seq ${expectedSeq}`,
          )
        }
        state = def.apply(state, evt)
      }

      if (def.wire) {
        const rawView = def.wire.view(state)
        values[def.key] = def.wire.validateView ? def.wire.validateView(rawView) : rawView
      }
      refreshed[def.key] = {
        ver: def.stateVersion,
        seq: endSeq,
        val: structuredClone(state),
      }
    }

    return {
      snapshot: { asOfSeq: endSeq, values: values as Partial<SessionProjectionMap> },
      checkpoint: refreshed,
    }
  }

  hydrate(
    session: Session,
    checkpoint: ProjectionCheckpoint,
    events: readonly SessionEvent[],
    baseSeq: number,
  ): ProjectionSnapshot {
    const endSeq = events.at(-1)?.seq ?? baseSeq - 1
    let complete = true
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      if (registration.cells.get(session)?.observedSeq !== endSeq) {
        complete = false
        break
      }
    }
    if (complete) {
      return this.snapshot(session)
    }

    const restored = this.restore(checkpoint, events, baseSeq, session.header)
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      const row = restored.checkpoint[registration.def.key]
      if (!row) continue
      const existing = registration.cells.get(session)
      if (existing && existing.observedSeq > row.seq) continue
      registration.cells.set(session, {
        state: structuredClone(row.val),
        observedSeq: row.seq,
        observedCount: row.seq === endSeq ? session.events.length : Math.max(row.seq + 1, 0),
        views: [undefined, undefined],
      })
    }
    return restored.snapshot
  }

  private buildCell(
    def: ErasedDefinition,
    header: SessionHeader,
    events: readonly SessionEvent[],
  ): UnitCell {
    let state = def.init(header)
    for (const event of events) {
      state = def.apply(state, event)
    }
    return {
      state,
      observedSeq: events.at(-1)?.seq ?? -1,
      observedCount: events.length,
      views: [undefined, undefined],
    }
  }

  private cellFor(registration: Registration, session: Session): UnitCell {
    let cell = registration.cells.get(session)
    if (!cell) {
      cell = this.buildCell(registration.def, session.header, session.events)
      registration.cells.set(session, cell)
    } else if (cell.observedCount < session.events.length) {
      this.advanceCell(registration.def, cell, session, session.events.length)
    }
    return cell
  }

  private advanceCell(
    def: ErasedDefinition,
    cell: UnitCell,
    session: Session,
    throughCount: number,
  ): void {
    if (cell.observedCount >= throughCount) return
    const events = session.events
    for (let idx = cell.observedCount; idx < throughCount; idx++) {
      const event = events[idx]
      if (!event) {
        throw new Error(
          `session projection "${def.key}" cannot advance across missing event at index ${idx}`,
        )
      }
      const next = def.apply(cell.state, event)
      if (!Object.is(next, cell.state)) {
        cell.views[0] = cell.views[1]
        cell.views[1] = undefined
      }
      cell.state = next
      cell.observedSeq = event.seq
      cell.observedCount = idx + 1
    }
  }

  private drive(session: Session, event: SessionEvent): void {
    const observed = this.listeners.size > 0 || this.eventListeners.size > 0
    const changes: { key: ClientProjectionKey; val: unknown }[] = []
    const eventIndex = session.events.lastIndexOf(event)

    try {
      for (const registration of this.registrations.values()) {
        if (registration.refs === 0) continue
        let cell = registration.cells.get(session)
        if (cell && eventIndex >= 0 && cell.observedCount > eventIndex) continue
        if (cell && eventIndex < 0 && cell.observedSeq >= event.seq) continue

        if (!cell) {
          const prefix = eventIndex >= 0 ? session.events.slice(0, eventIndex) : session.events.slice(0, event.seq)
          cell = this.buildCell(registration.def, session.header, prefix)
          registration.cells.set(session, cell)
        } else {
          const prefixCount = eventIndex >= 0 ? eventIndex : cell.observedCount
          this.advanceCell(registration.def, cell, session, prefixCount)
        }

        const prevState = cell.state
        const nextState = registration.def.apply(prevState, event)
        const changed = !Object.is(nextState, prevState)
        cell.state = nextState
        cell.observedSeq = event.seq
        cell.observedCount = eventIndex >= 0 ? eventIndex + 1 : cell.observedCount + 1

        const wire = registration.def.wire
        if (changed && wire) {
          cell.views[0] = cell.views[1]
          if (observed) {
            cell.views[1] = wire.view(nextState)
            if (!Object.is(cell.views[0], cell.views[1])) {
              const key = registration.def.key as ClientProjectionKey
              const val = wire.validateView ? wire.validateView(cell.views[1]) : cell.views[1]
              changes.push({ key, val })
              for (const listener of this.listeners) {
                listener(session, key, val, event.seq)
              }
            }
          } else {
            cell.views[1] = undefined
          }
        }
      }
    } finally {
      if (changes.length > 0) {
        for (const listener of this.eventListeners) {
          listener(session, changes, event.seq)
        }
      }
    }
  }

  private viewCell(registration: Registration, cell: UnitCell): unknown {
    const wire = registration.def.wire
    if (!wire) {
      throw new Error(`session projection "${registration.def.key}" has no wire view`)
    }
    const raw = wire.view(cell.state)
    return wire.validateView ? wire.validateView(raw) : raw
  }
}

export default SessionProjectionRegistry
