import type { Session } from '../session/index.js'

export interface AskUserQuestionOption {
  label: string
  description?: string
}

export type AskUserQuestionIntent =
  | {
      kind: 'plan-review'
      approve: string
      callId?: string
    }
  | {
      kind: 'approval'
      approve: string
      reject: string
      always?: string
    }

export interface AskUserQuestionItem {
  id: string
  question: string
  header?: string
  detail?: string
  options?: AskUserQuestionOption[]
  multiSelect?: boolean
  intent?: AskUserQuestionIntent
}

export interface AskUserQuestionAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

export interface AskUserQuestionAnswer {
  answers: AskUserQuestionAnswerItem[]
}

export interface AskUserQuestionRequest {
  session: Session
  callId?: string
  questions: AskUserQuestionItem[]
  signal?: AbortSignal
}

export interface AskUserQuestionRequestEvent extends AskUserQuestionRequest {
  requestId: string
}

export interface PendingUserQuestion {
  requestId: string
  sessionId: string
  callId?: string
  questions: AskUserQuestionItem[]
  createdAt: number
}

export type UserQuestionErrorCode =
  | 'EMPTY_QUESTIONS'
  | 'BAD_INTENT'
  | 'NO_PROVIDER'
  | 'ASK_ABORTED'
  | 'ASK_CANCELLED'
  | 'PROVIDER_ERROR'

export class UserQuestionError extends Error {
  readonly code: UserQuestionErrorCode

  constructor(message: string, code: UserQuestionErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'UserQuestionError'
    this.code = code
  }
}
