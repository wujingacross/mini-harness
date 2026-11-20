import { Context, Service } from 'cordis'
import {
  UserQuestionError,
  type AskUserQuestionAnswer,
  type AskUserQuestionItem,
  type AskUserQuestionRequest,
  type AskUserQuestionRequestEvent,
} from './types.js'

declare module 'cordis' {
  interface Context {
    userQuestions: UserQuestionService
  }

  interface Events {
    'user-questions/request'(
      this: UserQuestionService,
      request: AskUserQuestionRequestEvent,
      next: () => Promise<AskUserQuestionAnswer>,
    ): Promise<AskUserQuestionAnswer>
  }
}

function validateQuestions(questions: AskUserQuestionItem[]): void {
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new UserQuestionError('questions must be a non-empty array', 'EMPTY_QUESTIONS')
  }

  const seenIds = new Set<string>()
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]
    if (!q || typeof q.id !== 'string' || q.id.trim() === '') {
      throw new UserQuestionError(`question at index ${i} requires a non-empty string id`, 'EMPTY_QUESTIONS')
    }
    if (seenIds.has(q.id)) {
      throw new UserQuestionError(`duplicate question id "${q.id}"`, 'EMPTY_QUESTIONS')
    }
    seenIds.add(q.id)

    if (typeof q.question !== 'string' || q.question.trim() === '') {
      throw new UserQuestionError(`question "${q.id}" requires non-empty question text`, 'EMPTY_QUESTIONS')
    }

    if (q.intent?.kind === 'plan-review') {
      if (typeof q.detail !== 'string' || q.detail.trim() === '') {
        throw new UserQuestionError('plan-review intent requires non-empty markdown detail', 'BAD_INTENT')
      }
      const optionLabels = (q.options ?? []).map((o) => o.label)
      if (!optionLabels.includes(q.intent.approve)) {
        throw new UserQuestionError(
          `plan-review approve label "${q.intent.approve}" must match one of the question options`,
          'BAD_INTENT',
        )
      }
    }
  }
}

/**
 * UserQuestionService (ctx.userQuestions) — 对标官方 @deepseek-ai/dsh-user-questions
 *
 * 职责：
 * 1. 校验结构化提问与 Presentation Intent（如 plan-review / approval）；
 * 2. 通过 'user-questions/request' waterfall 路由到 UI 渠道（Web / CLI / 测试桩）；
 * 3. 记录 'user-questions/asked' 与 'user-questions/answered' 审计事件供前端同步状态；
 * 4. 支持 AbortSignal 取消与规范化 UserQuestionError 错误码。
 */
export class UserQuestionService extends Service {
  static inject = ['sessions']

  private seqCounter = 0

  constructor(ctx: Context) {
    super(ctx, 'userQuestions')
  }

  async ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
    validateQuestions(request.questions)

    if (request.signal?.aborted) {
      throw new UserQuestionError('Question request aborted before dispatch', 'ASK_ABORTED')
    }

    const requestId = `qst_${Date.now()}_${++this.seqCounter}`
    request.session.append('user-questions/asked', {
      requestId,
      callId: request.callId,
      questions: request.questions,
    })

    const event: AskUserQuestionRequestEvent = {
      ...request,
      requestId,
    }

    try {
      const answer = await this.dispatchWithAbort(event, request.signal)
      request.session.append('user-questions/answered', {
        requestId,
        callId: request.callId,
        status: 'answered',
        answers: answer.answers,
      })
      return answer
    } catch (cause: unknown) {
      request.session.append('user-questions/answered', {
        requestId,
        callId: request.callId,
        status: 'cancelled',
      })
      if (cause instanceof UserQuestionError) {
        throw cause
      }
      const msg = cause instanceof Error ? cause.message : String(cause)
      throw new UserQuestionError(msg, 'PROVIDER_ERROR', { cause })
    }
  }

  private async dispatchWithAbort(
    event: AskUserQuestionRequestEvent,
    signal?: AbortSignal,
  ): Promise<AskUserQuestionAnswer> {
    const defaultNoProvider = async (): Promise<AskUserQuestionAnswer> => {
      throw new UserQuestionError('No user-questions provider is available to answer this request', 'NO_PROVIDER')
    }

    const waterfallPromise = this.ctx.waterfall(this, 'user-questions/request', event, defaultNoProvider)

    if (!signal) {
      return await waterfallPromise
    }

    return await new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      let settled = false
      const finishResolve = (val: AskUserQuestionAnswer) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      }
      const finishReject = (err: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
      const onAbort = () => {
        finishReject(new UserQuestionError('Question request was aborted', 'ASK_ABORTED'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      waterfallPromise.then(finishResolve, finishReject)
    })
  }
}

export default UserQuestionService
