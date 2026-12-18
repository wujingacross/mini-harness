import { promises as fs, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { Context, Service } from 'cordis'
import {
  FsError,
  type FsEditOutcome,
  type FsEditRequest,
  type FsInfo,
  type FsObservation,
  type FsTarget,
  type FsWriteIntent,
  type FsWriteOutcome,
} from './types.js'

declare module 'cordis' {
  interface Context {
    fs: FileSystem
  }

  interface Events {
    'fs/write-intent'(
      target: FsTarget,
      actor: object | undefined,
      next: () => FsWriteIntent | undefined | Promise<FsWriteIntent | undefined>,
    ): Promise<FsWriteIntent | undefined>
    'fs/edit-intent'(
      target: FsTarget,
      actor: object | undefined,
      next: () => { version: string } | undefined | Promise<{ version: string } | undefined>,
    ): Promise<{ version: string } | undefined>
    'fs/delete-intent'(
      target: FsTarget,
      actor: object | undefined,
      next: () => { version: string } | undefined | Promise<{ version: string } | undefined>,
    ): Promise<{ version: string } | undefined>
    'fs/observed'(target: FsTarget, observation: FsObservation, actor: object | undefined): void
  }
}

export abstract class FileSystem extends Service {
  constructor(ctx: Context) {
    super(ctx, 'fs')
  }

  abstract resolve(filePath: string, cwd?: string): Promise<FsTarget>
  abstract stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined>
  abstract readText(target: FsTarget, signal?: AbortSignal): Promise<{ text: string; info: FsInfo }>
  abstract writeText(
    target: FsTarget,
    content: string,
    intent?: FsWriteIntent,
    signal?: AbortSignal,
  ): Promise<FsWriteOutcome>
  abstract editText(
    target: FsTarget,
    request: FsEditRequest,
    expected?: { version: string },
    signal?: AbortSignal,
  ): Promise<FsEditOutcome>
}

export interface LocalFileSystemConfig {
  cwd?: string
}

function versionFromStats(st: Stats): string {
  return `${st.dev}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs * 1e6)}`
}

async function resolveCanonicalKey(absPath: string): Promise<string> {
  const missingSegments: string[] = []
  let current = absPath

  while (true) {
    try {
      const real = await fs.realpath(current)
      return missingSegments.length === 0 ? real : join(real, ...missingSegments)
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        return absPath
      }
      const parent = dirname(current)
      if (parent === current) {
        return absPath
      }
      missingSegments.unshift(basename(current))
      current = parent
    }
  }
}

/**
 * 本地主机文件系统 Service (`ctx.fs` — 对标 @deepseek-ai/dsh-fs-local)：
 * 1. 基于 `realpath` 的权威 `targetKey`，使别名与相对路径共享同一把锁与版本观察态；
 * 2. 单文件尾部锁序列化变更窗口，杜绝并发覆盖竞态；
 * 3. 原生支持 `createIfAbsent` / `replaceIfVersion` CAS 版本守卫，外部变更触发 `FS_STALE_VERSION`。
 */
export class LocalFileSystem extends FileSystem {
  private readonly defaultCwd: string
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(ctx: Context, config: LocalFileSystemConfig = {}) {
    super(ctx)
    this.defaultCwd = config.cwd || process.cwd()
  }

  private withLock<T>(targetKey: string, op: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(targetKey) ?? Promise.resolve()
    const run = prev.then(op, op)
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    this.locks.set(targetKey, settled)
    void settled.then(() => {
      if (this.locks.get(targetKey) === settled) {
        this.locks.delete(targetKey)
      }
    })
    return run
  }

  async resolve(filePath: string, cwd?: string): Promise<FsTarget> {
    if (!filePath || !filePath.trim()) {
      throw new FsError('file path must be a non-empty string', 'FS_INVALID_PATH')
    }
    const base = cwd || this.defaultCwd
    const absPath = isAbsolute(filePath) ? resolve(filePath) : resolve(base, filePath)
    const targetKey = await resolveCanonicalKey(absPath)
    return { targetKey, displayPath: filePath }
  }

  async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    signal?.throwIfAborted()
    try {
      const st = await fs.stat(target.targetKey)
      return {
        version: versionFromStats(st),
        type: st.isFile() ? 'file' : st.isDirectory() ? 'directory' : 'other',
        size: st.size,
      }
    } catch (err: any) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return undefined
      }
      throw new FsError(err?.message || String(err), 'FS_IO_ERROR', { cause: err })
    }
  }

  async readText(target: FsTarget, signal?: AbortSignal): Promise<{ text: string; info: FsInfo }> {
    signal?.throwIfAborted()
    const info = await this.stat(target, signal)
    if (!info) {
      throw new FsError(`File "${target.displayPath}" does not exist`, 'FS_NOT_FOUND')
    }
    if (info.type !== 'file') {
      throw new FsError(`"${target.displayPath}" is not a regular file`, 'FS_NOT_FILE')
    }
    const text = await fs.readFile(target.targetKey, 'utf-8')
    signal?.throwIfAborted()
    const postStat = await this.stat(target, signal)
    return { text, info: postStat ?? info }
  }

  async writeText(
    target: FsTarget,
    content: string,
    intent?: FsWriteIntent,
    signal?: AbortSignal,
  ): Promise<FsWriteOutcome> {
    return this.withLock(target.targetKey, async () => {
      signal?.throwIfAborted()
      const current = await this.stat(target, signal)

      if (intent?.kind === 'createIfAbsent' && current !== undefined) {
        throw new FsError(
          `File "${target.displayPath}" already exists on disk (not read/observed in this session). Read it first before overwriting.`,
          'FS_STALE_VERSION',
        )
      }
      if (intent?.kind === 'replaceIfVersion') {
        if (current === undefined) {
          throw new FsError(
            `File "${target.displayPath}" disappeared before write; re-check before retrying.`,
            'FS_NOT_FOUND',
          )
        }
        if (current.version !== intent.version) {
          throw new FsError(
            `File "${target.displayPath}" changed externally since last read (stale version); read it again before writing.`,
            'FS_STALE_VERSION',
          )
        }
      }

      if (current && current.type !== 'file') {
        throw new FsError(`"${target.displayPath}" is not a regular file`, 'FS_NOT_FILE')
      }

      await fs.mkdir(dirname(target.targetKey), { recursive: true })
      await fs.writeFile(target.targetKey, content, 'utf-8')
      const after = await this.stat(target, signal)
      return {
        operation: current ? 'update' : 'create',
        path: target.targetKey,
        version: after?.version ?? versionFromStats(await fs.stat(target.targetKey)),
        bytesWritten: Buffer.byteLength(content, 'utf-8'),
      }
    })
  }

  async editText(
    target: FsTarget,
    request: FsEditRequest,
    expected?: { version: string },
    signal?: AbortSignal,
  ): Promise<FsEditOutcome> {
    return this.withLock(target.targetKey, async () => {
      signal?.throwIfAborted()
      const current = await this.stat(target, signal)
      if (!current) {
        throw new FsError(`File "${target.displayPath}" does not exist`, 'FS_NOT_FOUND')
      }
      if (current.type !== 'file') {
        throw new FsError(`"${target.displayPath}" is not a regular file`, 'FS_NOT_FILE')
      }
      if (expected !== undefined && current.version !== expected.version) {
        throw new FsError(
          `File "${target.displayPath}" changed externally since last read (stale version); call view_file again before editing.`,
          'FS_STALE_VERSION',
        )
      }

      const before = await fs.readFile(target.targetKey, 'utf-8')
      const { oldString, newString, replaceAll } = request
      if (!oldString) {
        throw new FsError('targetContent cannot be empty.', 'FS_TEXT_CONFLICT')
      }

      const occurrences = before.split(oldString).length - 1
      if (occurrences === 0) {
        throw new FsError(
          `targetContent was not found in "${target.displayPath}". Please use view_file to confirm the exact lines and whitespace.`,
          'FS_TEXT_CONFLICT',
        )
      }
      if (occurrences > 1 && !replaceAll) {
        throw new FsError(
          `targetContent matched ${occurrences} occurrences in "${target.displayPath}". Please include more surrounding context lines in targetContent to ensure unique match, or set allowMultiple: true.`,
          'FS_TEXT_CONFLICT',
        )
      }

      const after = replaceAll
        ? before.replaceAll(oldString, newString)
        : before.replace(oldString, newString)

      await fs.writeFile(target.targetKey, after, 'utf-8')
      const afterStat = await this.stat(target, signal)
      return {
        path: target.targetKey,
        version: afterStat?.version ?? versionFromStats(await fs.stat(target.targetKey)),
        before,
        after,
        occurrences,
      }
    })
  }
}
