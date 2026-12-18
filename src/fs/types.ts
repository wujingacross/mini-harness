export const FS_ERROR_CODES = [
  'FS_NOT_OBSERVED',
  'FS_STALE_VERSION',
  'FS_NOT_FOUND',
  'FS_NOT_FILE',
  'FS_NOT_DIRECTORY',
  'FS_TEXT_CONFLICT',
  'FS_INVALID_PATH',
  'FS_IO_ERROR',
] as const

export type FsErrorCode = (typeof FS_ERROR_CODES)[number]

export class FsError extends Error {
  constructor(
    message: string,
    readonly code: FsErrorCode,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'FsError'
  }
}

export interface FsTarget {
  readonly targetKey: string
  readonly displayPath: string
}

export interface FsInfo {
  readonly version: string
  readonly type: 'file' | 'directory' | 'other'
  readonly size?: number
}

export type FsObservation =
  | { readonly kind: 'present'; readonly version: string }
  | { readonly kind: 'absent' }

export type FsWriteIntent =
  | { readonly kind: 'createIfAbsent' }
  | { readonly kind: 'replaceIfVersion'; readonly version: string }

export interface FsEditRequest {
  readonly oldString: string
  readonly newString: string
  readonly replaceAll?: boolean
}

export interface FsWriteOutcome {
  readonly operation: 'create' | 'update'
  readonly path: string
  readonly version: string
  readonly bytesWritten: number
}

export interface FsEditOutcome {
  readonly path: string
  readonly version: string
  readonly before: string
  readonly after: string
  readonly occurrences: number
}
