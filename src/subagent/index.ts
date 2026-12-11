import type { Context } from 'cordis'
import { ForkInProcessProvider, SpawnInProcessProvider, SubagentRuntime } from './runtime.js'
import { registerSubagentToolsAndPrompt } from './tools.js'
import type { SubagentConfig } from './types.js'

export * from './types.js'
export * from './runtime.js'
export * from './tools.js'

export const name = 'subagent'
export const inject = ['sessions', 'agents', 'systemPrompt', 'tools', 'llm']

export async function apply(ctx: Context, config: SubagentConfig = {}): Promise<void> {
  await ctx.plugin(SubagentRuntime, config)

  if (config.enableInProcessProviders !== false) {
    ctx.inject(['subagents'], (subCtx) => {
      subCtx.effect(() => subCtx.subagents.registerProvider(new SpawnInProcessProvider()))
      subCtx.effect(() => subCtx.subagents.registerProvider(new ForkInProcessProvider()))
    })
  }

  if (config.enableTools !== false) {
    ctx.inject(['subagents'], (subCtx) => {
      subCtx.effect(() => registerSubagentToolsAndPrompt(subCtx))
    })
  }
}

export default {
  name,
  inject,
  apply,
}
