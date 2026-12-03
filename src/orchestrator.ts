import { randomUUID } from 'node:crypto'
import type { AgentId, JsonObject, RunRecord, RunStage, RunStatus, ToolInvocation } from './contracts.js'
import { PluginError } from './errors.js'
import { EventBus } from './events.js'
import { ToolRegistry } from './registry.js'
import { StateStore } from './state-store.js'
import { buildStructuredHandoff, evaluateStageRouting, type RoutingContext, type RoutingDecision, type StructuredHandoff } from './token-management/index.js'
import { WorkspaceRegistry } from './workspace.js'

const TRANSITIONS: Readonly<Record<RunStage, readonly RunStage[]>> = {
  DISCOVERED: ['PREPROCESSING', 'FAILED', 'CANCELLED'],
  PREPROCESSING: ['TRIAGING', 'FAILED', 'CANCELLED'],
  TRIAGING: ['WAITING_ANNOTATION', 'FAILED', 'CANCELLED'],
  WAITING_ANNOTATION: ['EXPORTING', 'WAITING_DATASET_APPROVAL', 'AUDITING', 'FAILED', 'CANCELLED'],
  WAITING_DATASET_APPROVAL: ['EXPORTING', 'FAILED', 'CANCELLED'],
  EXPORTING: ['AUDITING', 'FAILED', 'CANCELLED'],
  AUDITING: ['WAITING_TRAIN_APPROVAL', 'FAILED', 'CANCELLED'],
  WAITING_TRAIN_APPROVAL: ['TRAINING', 'FAILED', 'CANCELLED'],
  TRAINING: ['EVALUATING', 'WAITING_TRAIN_APPROVAL', 'WAITING_RETRY_APPROVAL', 'FAILED', 'CANCELLED'],
  WAITING_RETRY_APPROVAL: ['TRAINING', 'FAILED', 'CANCELLED'],
  EVALUATING: ['COMPLETED', 'FAILED', 'CANCELLED'],
  COMPLETED: [], FAILED: [], CANCELLED: [],
}

const STAGE_STATUS: Record<RunStage, RunStatus> = {
  DISCOVERED: 'ACTIVE', PREPROCESSING: 'ACTIVE', TRIAGING: 'ACTIVE', WAITING_ANNOTATION: 'WAITING',
  WAITING_DATASET_APPROVAL: 'WAITING', EXPORTING: 'ACTIVE', AUDITING: 'ACTIVE', WAITING_TRAIN_APPROVAL: 'WAITING',
  TRAINING: 'ACTIVE', WAITING_RETRY_APPROVAL: 'WAITING', EVALUATING: 'ACTIVE', COMPLETED: 'SUCCEEDED',
  FAILED: 'FAILED', CANCELLED: 'CANCELLED',
}

export class Orchestrator {
  constructor(
    private readonly store: StateStore,
    private readonly events: EventBus,
    private readonly registry: ToolRegistry,
    private readonly workspaces: WorkspaceRegistry,
  ) {}

  createRun(workspaceId: string, options: { runId?: string; traceId?: string; decisionSummary?: string } = {}): RunRecord {
    const now = new Date().toISOString()
    const run: RunRecord = {
      workspaceId,
      runId: options.runId ?? `r_${randomUUID()}`,
      traceId: options.traceId ?? `t_${randomUUID()}`,
      stage: 'DISCOVERED', status: 'ACTIVE', attempts: 0, artifacts: [], createdAt: now, updatedAt: now,
      ...(options.decisionSummary ? { decisionSummary: options.decisionSummary } : {}),
    }
    this.store.saveRun(run)
    this.events.emit('RUN_STATUS', run, { stage: run.stage, status: run.status, decisionSummary: options.decisionSummary ?? 'Run discovered' })
    return run
  }

  transition(workspaceId: string, runId: string, next: RunStage, decisionSummary: string): RunRecord {
    const run = this.requireRun(workspaceId, runId)
    if (!TRANSITIONS[run.stage].includes(next)) throw new PluginError('INVALID_STAGE_TRANSITION', `${run.stage} cannot transition to ${next}`)
    this.requireTransitionEvidence(run, next)
    if (next === 'TRAINING') {
      const active = this.store.activeTrainingRun(workspaceId)
      if (active && active.runId !== runId) throw new PluginError('TRAINING_CONCURRENCY_LIMIT', `Workspace already has active training run ${active.runId}`)
      if (run.stage === 'WAITING_RETRY_APPROVAL' && run.attempts >= 2) throw new PluginError('RETRY_LIMIT_REACHED', 'At most two training retries are allowed')
    }
    const updated: RunRecord = { ...run, stage: next, status: STAGE_STATUS[next], updatedAt: new Date().toISOString(), decisionSummary }
    if (run.stage === 'WAITING_RETRY_APPROVAL' && next === 'TRAINING') updated.attempts += 1
    this.store.saveRun(updated)
    this.events.emit('RUN_STATUS', updated, { stage: next, status: updated.status, attempts: updated.attempts, decisionSummary })
    return updated
  }

  private requireTransitionEvidence(run: RunRecord, next: RunStage): void {
    const results = this.store.listEvents(run.workspaceId, run.runId).filter((event) => event.type === 'TOOL_RESULT')
    const latest = (tool: string) => [...results].reverse().find((event) => event.data.tool === tool)
    if (run.stage === 'AUDITING' && next === 'WAITING_TRAIN_APPROVAL') {
      const audit = latest('audit_dataset')
      if (!audit || audit.data.passed !== true) throw new PluginError('AUDIT_EVIDENCE_REQUIRED', 'A passing audit_dataset result is required before training approval')
    }
    if (run.stage === 'TRAINING' && next === 'EVALUATING') {
      const training = latest('start_training')
      if (!training || training.data.status !== 'COMPLETED' || typeof training.data.candidatePath !== 'string') {
        throw new PluginError('TRAINING_EVIDENCE_REQUIRED', 'A completed training result with candidate checkpoint is required before evaluation')
      }
    }
    if (run.stage === 'EVALUATING' && next === 'COMPLETED') {
      const report = latest('generate_report')
      if (!report || typeof report.data.jsonPath !== 'string') throw new PluginError('REPORT_EVIDENCE_REQUIRED', 'A generated report artifact is required before completion')
    }
  }

  async handoff(
    workspaceId: string,
    runId: string,
    from: AgentId,
    to: AgentId,
    reason: string,
    nextAction = 'CONTINUE_PIPELINE',
  ): Promise<StructuredHandoff> {
    const run = this.requireRun(workspaceId, runId)
    const structured = await buildStructuredHandoff(this.store, this.workspaces, run, from, to, nextAction, reason)
    this.events.emit('HANDOFF', run, structured as unknown as JsonObject)
    return structured
  }

  evaluateRouting(workspaceId: string, runId: string, context: RoutingContext = {}, recordSkipped = true): RoutingDecision {
    const run = this.requireRun(workspaceId, runId)
    const decision = evaluateStageRouting(run, context)
    if (!decision.requiresLLM && recordSkipped) {
      this.events.emit('LLM_SKIPPED', run, {
        stage: decision.stage,
        nextStage: decision.nextStage,
        action: decision.action,
        reason: decision.reason,
      })
    }
    return decision
  }

  async callTool(workspaceId: string, runId: string, agent: AgentId, tool: string, input: JsonObject, approvalId?: string, signal?: AbortSignal) {
    const run = this.requireRun(workspaceId, runId)
    if (tool === 'start_training' && run.stage !== 'WAITING_TRAIN_APPROVAL' && run.stage !== 'WAITING_RETRY_APPROVAL') {
      throw new PluginError('INVALID_TRAINING_STAGE', `start_training is not allowed from ${run.stage}`)
    }
    const invocation: ToolInvocation = { tool, agent, workspaceId, runId, traceId: run.traceId, input, ...(approvalId ? { approvalId } : {}), ...(signal ? { signal } : {}) }
    this.events.emit('SESSION_LOG', run, { agent, tool, decisionSummary: `Calling registered tool ${tool}` })
    let authorizedTraining = false
    try {
      const result = await this.registry.execute(invocation, {
        ...(tool === 'start_training' ? { onAuthorized: () => {
          authorizedTraining = true
          this.transition(workspaceId, runId, 'TRAINING', 'Training approval consumed; subprocess authorized')
        } } : {}),
      })
      if (tool === 'start_training' && result.terminal.type === 'TOOL_ERROR') {
        const current = this.requireRun(workspaceId, runId)
        const code = String(result.terminal.data.code ?? 'UNKNOWN')
        if (code === 'CUDA_OOM' && current.attempts < 2) this.transition(workspaceId, runId, 'WAITING_RETRY_APPROVAL', 'CUDA OOM supports a bounded approved retry')
        else if (RECOVERABLE_TRAINING_ERRORS.has(code)) this.transition(workspaceId, runId, 'WAITING_TRAIN_APPROVAL', `Recoverable training environment error: ${code}; a fresh approval is required`)
        else this.transition(workspaceId, runId, 'FAILED', `Training failed: ${code}`)
      }
      if (tool === 'stop_training' && result.terminal.type === 'TOOL_RESULT' && result.terminal.data.confirmedStopped === true) {
        const current = this.requireRun(workspaceId, runId)
        if (current.status === 'ACTIVE' || current.status === 'WAITING') this.transition(workspaceId, runId, 'CANCELLED', 'Training process tree was confirmed stopped')
      }
      return result
    } catch (error) {
      if (tool === 'start_training' && authorizedTraining) {
        const current = this.requireRun(workspaceId, runId)
        if (current.stage === 'TRAINING') {
          const code = error instanceof PluginError ? error.code : 'UNKNOWN'
          if (RECOVERABLE_TRAINING_ERRORS.has(code)) this.transition(workspaceId, runId, 'WAITING_TRAIN_APPROVAL', `Recoverable training subprocess error: ${code}; a fresh approval is required`)
          else this.transition(workspaceId, runId, 'FAILED', `Training subprocess failed before a valid terminal result: ${code}`)
        }
      }
      throw error
    }
  }

  async recoverWorkspace(workspaceId: string): Promise<RunRecord[]> {
    await this.workspaces.resolve(workspaceId)
    return this.store.listRuns(workspaceId).map((run) => {
      if (run.stage === 'TRAINING' && run.status === 'ACTIVE') {
        const recovered: RunRecord = { ...run, status: 'RECOVERY_REQUIRED', updatedAt: new Date().toISOString(), decisionSummary: 'Host restarted during training; reconcile process/checkpoint before continuing' }
        this.store.saveRun(recovered)
        this.events.emit('RUN_STATUS', recovered, { stage: recovered.stage, status: recovered.status, decisionSummary: recovered.decisionSummary! })
        return recovered
      }
      return run
    })
  }

  private requireRun(workspaceId: string, runId: string): RunRecord {
    const run = this.store.getRun(workspaceId, runId)
    if (!run) throw new PluginError('RUN_NOT_FOUND', `Run ${runId} does not exist in workspace ${workspaceId}`)
    return run
  }
}

const RECOVERABLE_TRAINING_ERRORS = new Set([
  'DEPENDENCY_MISSING',
  'TEMP_DIR_MISSING',
  'NMS_CUDA_MISMATCH',
  'SANDBOX_DATASET_SCAN_FAILED',
  'UNEXPECTED_TOOL_ERROR',
  'SUBPROCESS_SPAWN_FAILED',
  'SUBPROCESS_FAILED',
  'TOOL_TIMEOUT',
  'OUTPUT_LIMIT_EXCEEDED',
  'TRAIN_CONFIG_INVALID',
  'TRAIN_LIMIT_EXCEEDED',
  'MODEL_WEIGHTS_MISSING',
  'GOLDEN_SET_TRAINING_FORBIDDEN',
  'CPU_TRAINING_DISALLOWED',
])
