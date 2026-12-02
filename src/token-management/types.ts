import type { AgentId, JsonObject, JsonSchema, RunStage } from '../contracts.js'

export interface RoutingDecision {
  stage: RunStage
  nextStage: RunStage | null
  requiresLLM: boolean
  targetAgent: AgentId | null
  reason: string
  action: string
}

export interface ContextSection {
  id: string
  source: string
  heading: string
  mandatory: boolean
  content: string
  estimatedTokens: number
}

export interface ContextBundle {
  workspaceId: string
  role: AgentId
  stage: RunStage
  policyHash: string
  selectedSkills: string[]
  systemRules: ContextSection[]
  workspaceContext: ContextSection[]
  skillSections: ContextSection[]
  omittedSections: string[]
  estimatedTokens: number
  rawFullTokens: number
}

export interface SelectedToolDescriptor {
  name: string
  description: string
  parameters: JsonSchema
  requiredFields: string[]
}

export interface ToolSelectionResult {
  role: AgentId
  stage: RunStage
  tools: SelectedToolDescriptor[]
  omittedTools: string[]
  selectionReason: string
  fullSchemaTokens: number
  selectedSchemaTokens: number
}

export interface CompactToolOutput {
  status: string
  tool: string
  workspaceId?: string
  runId?: string
  summary: JsonObject
  artifactRef?: string
  truncated: boolean
}

export interface StructuredHandoff {
  schemaVersion: '1.0'
  from: AgentId
  to: AgentId
  workspaceId: string
  runId: string
  traceId: string
  nextAction: string
  decisionSummary: string
  datasetVersion?: string
  datasetRef?: string
  auditStatus?: 'PASSED'
  candidatePath?: string
  goldenChecksum?: string
  artifactRefs: string[]
}

export type UsageSource = 'provider' | 'estimated' | 'unknown'

export interface TokenUsageInput {
  requestId: string
  attempt?: number
  workspaceId: string
  runId: string
  traceId: string
  agentRole: AgentId | 'orchestrator'
  provider: string
  model: string
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens?: number | null
  reasoningTokens?: number | null
  totalTokens: number | null
  usageSource: UsageSource
  durationMs: number
  estimatedCostUsd?: number | null
}

export interface TokenUsageRecord extends TokenUsageInput {
  id: number
  attempt: number
  cachedInputTokens: number | null
  reasoningTokens: number | null
  estimatedCostUsd: number | null
  createdAt: string
}

export interface TokenUsageSummary {
  workspaceId: string
  runId?: string
  totalRequests: number
  actualRequests: number
  estimatedRequests: number
  unknownRequests: number
  coveragePct: number
  actualInputTokens: number
  actualOutputTokens: number
  actualCachedInputTokens: number
  actualReasoningTokens: number
  actualTotalTokens: number
  estimatedTotalTokens: number
  byAgent: Record<string, { requests: number; actualTokens: number; estimatedTokens: number; unknownRequests: number }>
  byProvider: Record<string, { requests: number; actualTokens: number; estimatedTokens: number; unknownRequests: number }>
  byModel: Record<string, { requests: number; actualTokens: number; estimatedTokens: number; unknownRequests: number }>
}

export interface BudgetCheckResult {
  decision: 'ALLOW' | 'COMPACT' | 'PAUSE'
  reason: string
  reservationId?: string
  consumedTokens: number
  reservedTokens: number
  effectiveRunLimit: number
  remainingRunBudget: number
  remainingAgentBudget: number | null
  llmCallsUsed: number
  maxLlmCalls: number
}

export interface VisionCacheEntry {
  cacheKey: string
  workspaceId: string
  imageSha256: string
  decision: 'KEPT' | 'REJECTED'
  reason: string
  confidence: number | null
  source: string
  model: string | null
  policyHash: string
  promptVersion: string
  preprocessingVersion: string
  expiresAt: string | null
  createdAt: string
}

export interface ChatTurn {
  id: string
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  toolCallId?: string
  toolName?: string
}

export interface SessionCompactionResult {
  compacted: boolean
  messages: ChatTurn[]
  summaryText: string | null
  retainedTurnCount: number
  droppedTurnCount: number
  beforeEstimatedTokens: number
  afterEstimatedTokens: number
  authoritativeRefs: string[]
}

export interface ModelRouteDecision {
  taskComplexity: 'deterministic' | 'lightweight' | 'complex'
  requiresLLM: boolean
  provider: string | null
  model: string | null
  fallbackUsed: boolean
  promptCachingEnabled: boolean
  supported: boolean
  reason: string
}
