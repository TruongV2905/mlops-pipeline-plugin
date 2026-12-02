import type { TokenManagementConfig } from '../contracts.js'
import type { ModelRouteDecision } from './types.js'

export interface ModelCapabilities {
  provider: string
  supportedModels: readonly string[]
  supportsPromptCaching: boolean
}

export function routeModel(
  complexity: 'deterministic' | 'lightweight' | 'complex',
  config: TokenManagementConfig['routing'],
  capabilities: ModelCapabilities,
  fallbackModel?: string,
): ModelRouteDecision {
  if (complexity === 'deterministic') {
    return {
      taskComplexity: complexity,
      requiresLLM: false,
      provider: null,
      model: null,
      fallbackUsed: false,
      promptCachingEnabled: false,
      supported: true,
      reason: 'Deterministic logic handles this step with zero LLM tokens',
    }
  }

  if (!config.enabled) {
    const model = fallbackModel ?? config.primaryModel ?? null
    const supported = model !== null && (capabilities.supportedModels.length === 0 || capabilities.supportedModels.includes(model))
    return {
      taskComplexity: complexity,
      requiresLLM: true,
      provider: capabilities.provider,
      model,
      fallbackUsed: false,
      promptCachingEnabled: false,
      supported,
      reason: supported ? 'Model routing disabled; using configured workspace model' : 'Configured model is not in supported capability list',
    }
  }

  const preferred = complexity === 'lightweight'
    ? (config.lightweightModel ?? config.primaryModel ?? fallbackModel ?? null)
    : (config.primaryModel ?? config.lightweightModel ?? fallbackModel ?? null)

  let chosen = preferred
  let fallbackUsed = false
  let supported = chosen !== null && (capabilities.supportedModels.length === 0 || capabilities.supportedModels.includes(chosen))

  if (!supported && fallbackModel && (capabilities.supportedModels.length === 0 || capabilities.supportedModels.includes(fallbackModel))) {
    chosen = fallbackModel
    fallbackUsed = true
    supported = true
  }

  const promptCachingEnabled = config.providerPromptCaching && capabilities.supportsPromptCaching && supported
  const reason = !supported
    ? `Requested model ${String(preferred)} is unsupported by ${capabilities.provider}`
    : config.providerPromptCaching && !capabilities.supportsPromptCaching
      ? `Routed to ${chosen}; provider prompt caching unsupported by ${capabilities.provider}`
      : `Routed ${complexity} task to ${chosen}`

  return {
    taskComplexity: complexity,
    requiresLLM: true,
    provider: capabilities.provider,
    model: chosen,
    fallbackUsed,
    promptCachingEnabled,
    supported,
    reason,
  }
}
