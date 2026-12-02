import { ApprovalGate } from '../../guardrails/approval_gate.js'
import { EventBus } from '../events.js'
import { StateStore } from '../state-store.js'
import { VisionCacheManager } from './cache-manager.js'
import { ContextManager } from './context-manager.js'
import { evaluateStageRouting, type RoutingContext } from './deterministic-router.js'
import { buildStructuredHandoff } from './handoff-builder.js'
import { routeModel, type ModelCapabilities } from './model-router.js'
import { compactToolOutput, paginateArtifactPayload } from './output-compactor.js'
import { SessionCompactor } from './session-compactor.js'
import { TokenBudgetManager } from './token-budget.js'
import { selectToolsForStage } from './tool-selector.js'
import { UsageTracker } from './usage-tracker.js'

export interface TokenManagementServices {
  context: ContextManager
  usage: UsageTracker
  budget: TokenBudgetManager
  cache: VisionCacheManager
  sessionCompactor: SessionCompactor
  evaluateRouting: typeof evaluateStageRouting
  selectTools: typeof selectToolsForStage
  compactOutput: typeof compactToolOutput
  paginateArtifact: typeof paginateArtifactPayload
  buildHandoff: typeof buildStructuredHandoff
  routeModel: (complexity: 'deterministic' | 'lightweight' | 'complex', config: Parameters<typeof routeModel>[1], capabilities: ModelCapabilities, fallbackModel?: string) => ReturnType<typeof routeModel>
}

export function createTokenManagementServices(deps: {
  pluginRoot: string
  store: StateStore
  events: EventBus
  approvals: ApprovalGate
}): TokenManagementServices {
  const context = new ContextManager(deps.pluginRoot)
  const usage = new UsageTracker(deps.store, deps.events)
  const budget = new TokenBudgetManager(deps.store, deps.events, deps.approvals, usage)
  const cache = new VisionCacheManager(deps.store, deps.events)
  const sessionCompactor = new SessionCompactor(deps.store, deps.events, usage)

  return {
    context,
    usage,
    budget,
    cache,
    sessionCompactor,
    evaluateRouting: (run, ctx?: RoutingContext) => evaluateStageRouting(run, ctx),
    selectTools: selectToolsForStage,
    compactOutput: compactToolOutput,
    paginateArtifact: paginateArtifactPayload,
    buildHandoff: buildStructuredHandoff,
    routeModel,
  }
}

export * from './types.js'
export * from './estimation.js'
export { ContextManager, renderContextBundlePrompt, sanitizeUntrustedText } from './context-manager.js'
export { evaluateStageRouting, type RoutingContext } from './deterministic-router.js'
export { selectToolsForStage } from './tool-selector.js'
export { compactToolOutput, paginateArtifactPayload } from './output-compactor.js'
export { buildStructuredHandoff } from './handoff-builder.js'
export { UsageTracker } from './usage-tracker.js'
export { TokenBudgetManager, type BudgetRequest } from './token-budget.js'
export { VisionCacheManager, type VisionCacheKeyInput } from './cache-manager.js'
export { SessionCompactor, type SessionSummarizer, type SummarizerOutcome } from './session-compactor.js'
export { routeModel, type ModelCapabilities } from './model-router.js'
