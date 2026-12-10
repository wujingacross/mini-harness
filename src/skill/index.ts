import type { Context } from 'cordis'
import { SkillRegistry } from './registry.js'
import { registerFilesystemSkillProvider, type FilesystemSkillConfig } from './filesystem.js'
import { createSkillTool, registerSkillPreStepHook, type SkillToolConfig } from './tool.js'
import type { SkillRegistryConfig } from './types.js'

export * from './types.js'
export * from './registry.js'
export * from './filesystem.js'
export * from './tool.js'

export interface SkillPluginConfig extends SkillRegistryConfig, FilesystemSkillConfig, SkillToolConfig {
  /** 是否挂载本地文件系统技能发现提供器（默认 true） */
  enableFilesystem?: boolean
  /** 是否注册模型可见 `skill` 工具与 pre-step 目录（默认 true） */
  enableTool?: boolean
}

export const name = 'skill'
export const inject = ['tools', 'sessions']

export async function apply(ctx: Context, config: SkillPluginConfig = {}): Promise<void> {
  await ctx.plugin(SkillRegistry, {
    collectCacheMaxEntries: config.collectCacheMaxEntries,
  })

  if (config.enableFilesystem !== false) {
    ctx.inject(['skills'], (skillCtx) => {
      skillCtx.effect(() => registerFilesystemSkillProvider(skillCtx, config))
    })
  }

  if (config.enableTool !== false) {
    ctx.inject(['skills'], (skillCtx) => {
      const tool = createSkillTool(skillCtx, config)
      skillCtx.effect(() => skillCtx.tools.register(tool))
      skillCtx.effect(() => registerSkillPreStepHook(skillCtx, config))
    })
  }
}

export default {
  name,
  inject,
  apply,
}
