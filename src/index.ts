import type { Context } from '@deepseek-ai/cordis'
import { resolveConfig, type Config as PluginConfig } from './config.js'
import { ensureMlxRuntime, type RuntimeHandle } from './runtime.js'
import { onceDispose } from './dispose.js'
import { startCcSwitchCompatibilityProxy } from './cc-switch-proxy.js'

export { Config, resolveConfig } from './config.js'
export type { Config as PluginConfig, ResolvedConfig } from './config.js'
export { buildServerArgs, endpointFor, ensureMlxRuntime, healthUrlFor, isHealthyPayload } from './runtime.js'
export type { ModelIdentityStatus, RuntimeDependencies, RuntimeHandle, RuntimeLogger } from './runtime.js'
export {
  normalizeCcSwitchOpenAiChunk,
  normalizeCcSwitchSseBlock,
  sanitizeCcSwitchChatRequest,
  startCcSwitchCompatibilityProxy,
} from './cc-switch-proxy.js'
export type { CcSwitchProxyHandle, CcSwitchProxyLogger, CcSwitchProxyOptions } from './cc-switch-proxy.js'
export type { CcSwitchProxyLimits } from './proxy-budgets.js'

export const name = 'llm-mlx-runtime'

/** Mount the optional server owner; the provider route itself comes from the bundle patch. */
export function apply(ctx: Context, config: PluginConfig): void {
  const resolved = resolveConfig(config)
  const owner = new AbortController()
  const alreadyDisposed = () => {}
  const logger = {
    info: (message: string) => ctx.logger.info(message),
    warn: (message: string) => ctx.logger.warn(message),
  }
  ctx.effect(async () => {
    let runtime: RuntimeHandle
    try {
      runtime = await ensureMlxRuntime(resolved, logger, undefined, owner.signal)
    } catch (error) {
      if (owner.signal.aborted && error === owner.signal.reason) return alreadyDisposed
      throw error
    }
    if (owner.signal.aborted) {
      await runtime.dispose()
      return alreadyDisposed
    }

    let proxy
    try {
      proxy = resolved.ccSwitchProxyPort === undefined
        ? undefined
        : await startCcSwitchCompatibilityProxy(runtime.endpoint, resolved.ccSwitchProxyPort, logger,
            { chatOnly: resolved.ccSwitchChatOnly, limits: resolved.ccSwitchProxyLimits })
    } catch (error) {
      await runtime.dispose()
      throw error
    }
    const stop = onceDispose(async () => {
      try { await proxy?.dispose() }
      finally { await runtime.dispose() }
    })
    if (owner.signal.aborted) {
      await stop()
      return alreadyDisposed
    }
    return stop
  }, 'dsh-llm-mlx: local MLX runtime')
  // Cordis waits for async setup before invoking its returned cleanup.
  // A sibling effect can interrupt setup while ownership is still pending.
  ctx.effect(() => () => owner.abort(), 'dsh-llm-mlx: cancel pending startup')
}
