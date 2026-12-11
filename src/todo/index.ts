import { Context } from 'cordis'
import type { SessionProjectionRegistry } from '../session-projection/index.js'
import { createTodoWriteTool, todoProjectionDefinition } from './tool.js'
import type { TodoConfig } from './types.js'

export * from './types.js'
export * from './tool.js'

export const name = 'tool-todo'
export const inject = ['tools']

export function apply(ctx: Context, config: TodoConfig = {}): void {
  ctx.tools.register(createTodoWriteTool(config))

  let registered = false
  const bind = (registry: SessionProjectionRegistry) => {
    if (registered) return
    registered = true
    registry.register(todoProjectionDefinition)
  }
  const existing = ctx.get('sessionProjections') as SessionProjectionRegistry | undefined
  if (existing) bind(existing)
  ctx.inject(['sessionProjections'], (subCtx) => bind(subCtx.sessionProjections))
}

export default {
  name,
  inject,
  apply,
}
