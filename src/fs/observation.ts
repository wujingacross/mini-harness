import type { Context } from 'cordis'
import type { Session } from '../session/index.js'
import {
  FsError,
  type FsObservation,
  type FsTarget,
  type FsWriteIntent,
} from './types.js'

interface ObservationActorLike {
  session?: Session
  agent?: { session?: Session }
}

class ObservedStateGate {
  private observed = new WeakMap<object, Map<string, FsObservation>>()

  private owner(actor: object | undefined): object | undefined {
    const candidate = actor as ObservationActorLike | undefined
    return candidate?.agent?.session ?? candidate?.session
  }

  private get(owner: object, targetKey: string): FsObservation | undefined {
    return this.observed.get(owner)?.get(targetKey)
  }

  private set(owner: object, targetKey: string, observation: FsObservation): void {
    let byTarget = this.observed.get(owner)
    if (!byTarget) {
      byTarget = new Map()
      this.observed.set(owner, byTarget)
    }
    byTarget.set(targetKey, observation)
  }

  clear(): void {
    this.observed = new WeakMap()
  }

  writeIntent(target: FsTarget, actor: object | undefined): FsWriteIntent {
    const owner = this.owner(actor)
    const prior = owner ? this.get(owner, target.targetKey) : undefined
    return prior?.kind === 'present'
      ? { kind: 'replaceIfVersion', version: prior.version }
      : { kind: 'createIfAbsent' }
  }

  editIntent(target: FsTarget, actor: object | undefined): { version: string } {
    return this.requirePresent(target, actor, 'edit')
  }

  deleteIntent(target: FsTarget, actor: object | undefined): { version: string } {
    return this.requirePresent(target, actor, 'delete')
  }

  private requirePresent(
    target: FsTarget,
    actor: object | undefined,
    verb: 'edit' | 'delete',
  ): { version: string } {
    const owner = this.owner(actor)
    const prior = owner ? this.get(owner, target.targetKey) : undefined
    if (!owner || prior === undefined) {
      throw new FsError(
        `${verb} requires reading "${target.displayPath}" with view_file first`,
        'FS_NOT_OBSERVED',
      )
    }
    if (prior.kind === 'absent') {
      throw new FsError(`cannot ${verb} "${target.displayPath}": not found`, 'FS_NOT_FOUND')
    }
    return { version: prior.version }
  }

  observe(target: FsTarget, observation: FsObservation, actor: object | undefined): void {
    const owner = this.owner(actor)
    if (owner) {
      this.set(owner, target.targetKey, observation)
    }
  }
}

export const name = 'fs-observation-policy'

/**
 * 纯事件驱动的文件观察策略插件（对标 @deepseek-ai/dsh-fs-observation-policy）：
 * - 按 Session 记录已读取/创建/编辑文件的新鲜度版本号；
 * - 未经读取直接编辑抛出 `FS_NOT_OBSERVED`，外部篡改后编辑或覆盖抛出 `FS_STALE_VERSION`；
 * - 不注册额外 Service，卸载自动清理状态。
 */
export function fsObservationPolicy(ctx: Context): void {
  const gate = new ObservedStateGate()

  ctx.effect(() => () => {
    gate.clear()
  })

  ctx.on('fs/write-intent', (target, actor) =>
    Promise.resolve().then(() => gate.writeIntent(target, actor)),
  )

  ctx.on('fs/edit-intent', (target, actor) =>
    Promise.resolve().then(() => gate.editIntent(target, actor)),
  )

  ctx.on('fs/delete-intent', (target, actor) =>
    Promise.resolve().then(() => gate.deleteIntent(target, actor)),
  )

  ctx.on('fs/observed', (target, observation, actor) => {
    gate.observe(target, observation, actor)
  })
}
