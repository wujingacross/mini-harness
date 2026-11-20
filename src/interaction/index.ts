import { Context } from 'cordis'
import { UserQuestionService } from './service.js'
import { createAskUserQuestionTool } from './tool.js'

export * from './types.js'
export * from './service.js'
export * from './tool.js'

export const name = 'user-questions'
export const inject = ['sessions', 'tools']

export function apply(ctx: Context): void {
  ctx.plugin(UserQuestionService)
  ctx.tools.register(createAskUserQuestionTool(ctx))
}

export default {
  name,
  inject,
  apply,
}
