import { Context } from 'cordis'
import { ApprovalService } from './service.js'
import { registerApprovalToolGuard } from './guard.js'
import type { ApprovalConfig } from './types.js'

export * from './types.js'
export * from './service.js'
export * from './guard.js'

export const name = 'user-approval'
export const inject = ['sessions', 'tools']

export function apply(ctx: Context, config: ApprovalConfig = {}): void {
  ctx.plugin(ApprovalService, config)
  if (config.enableToolGuard !== false) {
    ctx.effect(() => registerApprovalToolGuard(ctx, config))
  }
}

export default {
  name,
  inject,
  apply,
}
