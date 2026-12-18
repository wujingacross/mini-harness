import type { Context } from 'cordis'
import { RUN_CODE_NAME } from '../tools/index.js'
import { PtcToolRegistry } from './registry.js'
import { resolvePtcConfig, type PtcRegistryConfig } from './types.js'

export * from './types.js'
export * from './ts-types.js'
export * from './registry.js'
export { RUN_CODE_NAME }

export const name = 'ptc-tool-registry'
export const inject = ['tools', 'systemPrompt', 'ptcRuntime']

/**
 * 安装 PTC 工具根注册表插件：
 * 当同时装载 `NodePtcRuntime` 与本插件时，将模型的直接工具调用收敛为单一 `run_code`，
 * 并在提示词注入类型安全 TypeScript SDK (`tools:sdk`)。
 */
export function apply(ctx: Context, config: PtcRegistryConfig = {}): void {
  const resolved = resolvePtcConfig(config)
  const registry = new PtcToolRegistry(ctx, resolved)
  if (resolved.mountRoot) {
    ctx.effect(() => registry.mountRoot())
  }
}

export default {
  name,
  inject,
  apply,
}
