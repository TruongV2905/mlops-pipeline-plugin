export const SCHEMA_VERSION = '1.0' as const

export const EVENT_TYPES = [
  'TRIAGE_RESULT',
  'STAGE_PROGRESS',
  'ERROR_DIAGNOSTIC',
  'EVAL_SUMMARY',
  'GUARDRAIL_BLOCKED',
  'APPROVAL_REQUIRED',
  'SESSION_LOG',
  'TOOL_RESULT',
  'TOOL_ERROR',
  'RUN_STATUS',
  'HANDOFF',
  'TOKEN_USAGE_RECORDED',
  'TOKEN_BUDGET_WARNING',
  'TOKEN_BUDGET_PAUSED',
  'CONTEXT_COMPACTED',
  'VISION_CACHE_HIT',
  'LLM_SKIPPED',
] as const

export type EventType = (typeof EVENT_TYPES)[number]
export type AgentId = 'data-agent' | 'trainer-agent' | 'evaluator-agent'
export type RuntimeRoleMode = AgentId | 'all'
export type ApprovalPolicy = 'never' | 'dataset-version' | 'start-training' | 'retry-training' | 'budget-increase'
export type WorkspaceMode = 'local' | 'cloud'

export interface JsonObject {
  [key: string]: JsonValue
}
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject

export interface EventEnvelope<T extends JsonObject = JsonObject> {
  schemaVersion: typeof SCHEMA_VERSION
  eventId?: number
  sequence?: number
  type: EventType
  workspaceId: string
  runId: string
  traceId: string
  timestamp: string
  data: T
}

export interface ToolInvocation {
  tool: string
  agent: AgentId
  workspaceId: string
  runId: string
  traceId: string
  input: JsonObject
  approvalId?: string
  signal?: AbortSignal
}

export interface ToolExecutionResult {
  terminal: EventEnvelope
  events: EventEnvelope[]
  stderr: string
  durationMs: number
  exitCode: number | null
}

export interface ArtifactRef {
  kind: string
  path: string
  checksum?: string
}

export const RUN_STAGES = [
  'DISCOVERED',
  'PREPROCESSING',
  'TRIAGING',
  'WAITING_ANNOTATION',
  'WAITING_DATASET_APPROVAL',
  'EXPORTING',
  'AUDITING',
  'WAITING_TRAIN_APPROVAL',
  'TRAINING',
  'WAITING_RETRY_APPROVAL',
  'EVALUATING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const

export type RunStage = (typeof RUN_STAGES)[number]
export type RunStatus = 'ACTIVE' | 'WAITING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'RECOVERY_REQUIRED'

export interface RunRecord {
  workspaceId: string
  runId: string
  traceId: string
  stage: RunStage
  status: RunStatus
  attempts: number
  artifacts: ArtifactRef[]
  createdAt: string
  updatedAt: string
  decisionSummary?: string
}

export interface TrainingLimits {
  allowCpu: boolean
  maxEpochs: number
  maxBatch: number
  maxImageSize: number
  maxRetries: number
}

export interface EvaluationThresholds {
  minMap50: number
  minRecallByClass: Record<string, number>
}

export interface TokenManagementConfig {
  enabled: boolean
  mode: 'observe' | 'enforce'
  run: {
    softLimit: number
    hardLimit: number
  }
  agents: Partial<Record<AgentId | 'orchestrator', number>>
  execution: {
    maxLlmCalls: number
    maxAgentIterations: number
    maxOutputTokensPerCall: number
  }
  context: {
    maxContextTokens: number
    compactAtTokens: number
    preserveRecentMessages: number
    summaryMaxTokens: number
  }
  vision: {
    localQualityGate: 'shadow' | 'enabled' | 'disabled'
    cacheEnabled: boolean
    uncertainAction: 'vision_or_manual_review' | 'manual_review'
    maxInferenceDim: number
    inferenceJpegQuality: number
    blurRejectThreshold: number
    blurUncertainThreshold: number
    nearDuplicateHammingThreshold: number
    cacheTtlSeconds: number
  }
  overflow: {
    pauseOnHardLimit: boolean
    requireApprovalForIncrease: boolean
  }
  routing: {
    enabled: boolean
    lightweightModel?: string
    primaryModel?: string
    providerPromptCaching: boolean
  }
}

export interface WorkspaceConfig {
  workspaceId: string
  domain: string
  classes: string[]
  mode: WorkspaceMode
  automation: { enabled: boolean }
  drive?: { folderId?: string }
  roboflow?: { workspaceId?: string; projectId?: string }
  paths: {
    images: string
    datasets: string
    models: string
    goldenTestSet: string
    runs: string
    artifacts: string
  }
  training: TrainingLimits
  evaluation: EvaluationThresholds
  pollingIntervalSeconds: number
  negativeImagesAllowed: boolean
  minSamplesPerClass: number
  tokenManagement?: TokenManagementConfig
}

export interface JsonSchema {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null'
  properties?: Record<string, JsonSchema>
  required?: string[]
  additionalProperties?: boolean
  items?: JsonSchema
  enum?: JsonValue[]
  minimum?: number
  maximum?: number
  minLength?: number
  pattern?: string
  description?: string
}

export interface ToolDefinition {
  name: string
  description: string
  script: string
  action: string
  inputSchema: JsonSchema
  allowedAgents: AgentId[]
  approvalPolicy: ApprovalPolicy
  timeoutMs: number
  scope?: 'run' | 'bootstrap'
  pathFields?: string[]
  mutation?: boolean
}

export interface ApprovalBinding {
  workspaceId: string
  runId: string
  action: string
  configHash: string
}

export interface ApprovalRecord extends ApprovalBinding {
  approvalId: string
  grantedBy: string
  createdAt: string
  expiresAt: string
  consumedAt?: string
  deniedAt?: string
}
