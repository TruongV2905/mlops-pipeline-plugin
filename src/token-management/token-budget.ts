import { randomUUID } from 'node:crypto'
import { ApprovalGate, hashApprovalConfig } from '../../guardrails/approval_gate.js'
import type { AgentId, TokenManagementConfig } from '../contracts.js'
import { PluginError } from '../errors.js'
import { EventBus } from '../events.js'
import { StateStore } from '../state-store.js'
import type { BudgetCheckResult } from './types.js'
import { UsageTracker } from './usage-tracker.js'

export interface BudgetRequest {
  workspaceId: string
  runId: string
  traceId: string
  agentRole: AgentId | 'orchestrator'
  estimatedInputTokens: number
  estimatedOutputTokens?: number
  iteration?: number
}

export class TokenBudgetManager {
  constructor(
    private readonly store: StateStore,
    private readonly events: EventBus,
    private readonly approvals: ApprovalGate,
    private readonly usage: UsageTracker,
  ) {}

  reserve(request: BudgetRequest, config: TokenManagementConfig): BudgetCheckResult {
    const requestedOutput = Math.min(
      request.estimatedOutputTokens ?? config.execution.maxOutputTokensPerCall,
      config.execution.maxOutputTokensPerCall,
    )
    const estimatedTokens = Math.max(0, Math.trunc(request.estimatedInputTokens)) + Math.max(0, Math.trunc(requestedOutput))

    const outcome = this.store.runInTransaction(() => {
      const summary = this.usage.summarize(request.workspaceId, request.runId)
      const consumedTokens = summary.actualTotalTokens + summary.estimatedTotalTokens
      const reservedTokens = this.store.sumActiveBudgetReservations(request.workspaceId, request.runId)
      const extraGrants = this.store.sumBudgetGrants(request.workspaceId, request.runId)
      const effectiveRunLimit = config.run.hardLimit + extraGrants
      const projectedTotal = consumedTokens + reservedTokens + estimatedTokens

      const agentLimit = config.agents[request.agentRole] ?? null
      const agentSummary = summary.byAgent[request.agentRole]
      const agentConsumed = (agentSummary?.actualTokens ?? 0) + (agentSummary?.estimatedTokens ?? 0)
      const agentReserved = this.store.sumActiveBudgetReservations(request.workspaceId, request.runId, request.agentRole)
      const projectedAgent = agentConsumed + agentReserved + estimatedTokens

      const llmCallsUsed = summary.totalRequests
      const maxLlmCalls = config.execution.maxLlmCalls

      if (!config.enabled) {
        return {
          decision: 'ALLOW' as const,
          reason: 'Token budget management is disabled',
          consumedTokens,
          reservedTokens,
          effectiveRunLimit,
          remainingRunBudget: Math.max(0, effectiveRunLimit - consumedTokens - reservedTokens),
          remainingAgentBudget: agentLimit === null ? null : Math.max(0, agentLimit - agentConsumed - agentReserved),
          llmCallsUsed,
          maxLlmCalls,
        }
      }

      const hardExceeded = projectedTotal > effectiveRunLimit
      const agentExceeded = agentLimit !== null && projectedAgent > agentLimit
      const callsExceeded = llmCallsUsed >= maxLlmCalls
      const iterationsExceeded = request.iteration !== undefined && request.iteration > config.execution.maxAgentIterations

      if (hardExceeded || agentExceeded || callsExceeded || iterationsExceeded) {
        const reason = hardExceeded
          ? `Run token budget exceeded (${projectedTotal} > ${effectiveRunLimit})`
          : agentExceeded
            ? `Agent ${request.agentRole} token budget exceeded (${projectedAgent} > ${agentLimit})`
            : callsExceeded
              ? `Max LLM calls reached (${llmCallsUsed}/${maxLlmCalls})`
              : `Max agent iterations reached (${request.iteration}/${config.execution.maxAgentIterations})`

        if (config.mode === 'enforce' && config.overflow.pauseOnHardLimit) {
          return {
            decision: 'PAUSE' as const,
            reason,
            consumedTokens,
            reservedTokens,
            effectiveRunLimit,
            remainingRunBudget: Math.max(0, effectiveRunLimit - consumedTokens - reservedTokens),
            remainingAgentBudget: agentLimit === null ? null : Math.max(0, agentLimit - agentConsumed - agentReserved),
            llmCallsUsed,
            maxLlmCalls,
            pauseEvent: true,
          }
        }
        return {
          decision: 'ALLOW' as const,
          reason: `[observe] ${reason}`,
          consumedTokens,
          reservedTokens,
          effectiveRunLimit,
          remainingRunBudget: Math.max(0, effectiveRunLimit - consumedTokens - reservedTokens),
          remainingAgentBudget: agentLimit === null ? null : Math.max(0, agentLimit - agentConsumed - agentReserved),
          llmCallsUsed,
          maxLlmCalls,
          warningEvent: true,
        }
      }

      const reservationId = randomUUID()
      this.store.insertBudgetReservation(reservationId, request.workspaceId, request.runId, request.agentRole, estimatedTokens)
      const softExceeded = projectedTotal > config.run.softLimit
      const shouldCompact = request.estimatedInputTokens > config.context.compactAtTokens
      return {
        decision: shouldCompact ? ('COMPACT' as const) : ('ALLOW' as const),
        reason: shouldCompact
          ? `Context estimate (${request.estimatedInputTokens}) exceeds compact threshold (${config.context.compactAtTokens})`
          : softExceeded
            ? `Soft token budget warning (${projectedTotal} > ${config.run.softLimit})`
            : 'Within configured token budget',
        reservationId,
        consumedTokens,
        reservedTokens: reservedTokens + estimatedTokens,
        effectiveRunLimit,
        remainingRunBudget: Math.max(0, effectiveRunLimit - projectedTotal),
        remainingAgentBudget: agentLimit === null ? null : Math.max(0, agentLimit - projectedAgent),
        llmCallsUsed,
        maxLlmCalls,
        ...(softExceeded ? { warningEvent: true } : {}),
      }
    })

    const identity = { workspaceId: request.workspaceId, runId: request.runId, traceId: request.traceId }
    if ('pauseEvent' in outcome && outcome.pauseEvent) {
      this.events.emit('TOKEN_BUDGET_PAUSED', identity, {
        agentRole: request.agentRole,
        reason: outcome.reason,
        consumedTokens: outcome.consumedTokens,
        effectiveRunLimit: outcome.effectiveRunLimit,
        requireApprovalForIncrease: config.overflow.requireApprovalForIncrease,
      })
    } else if ('warningEvent' in outcome && outcome.warningEvent) {
      this.events.emit('TOKEN_BUDGET_WARNING', identity, {
        agentRole: request.agentRole,
        reason: outcome.reason,
        consumedTokens: outcome.consumedTokens,
        effectiveRunLimit: outcome.effectiveRunLimit,
      })
    }

    const { pauseEvent: _p, warningEvent: _w, ...publicResult } = outcome
    return publicResult
  }

  settle(reservationId: string | undefined, actualTokens: number | null): void {
    if (!reservationId) return
    this.store.settleBudgetReservation(reservationId, actualTokens)
  }

  release(reservationId: string | undefined): void {
    if (!reservationId) return
    this.store.releaseBudgetReservation(reservationId)
  }

  approveBudgetIncrease(
    workspaceId: string,
    runId: string,
    traceId: string,
    approvalId: string | undefined,
    extraTokens: number,
  ): { grantId: string; extraTokens: number; effectiveRunLimitAdded: number } {
    if (!Number.isInteger(extraTokens) || extraTokens <= 0) {
      throw new PluginError('INVALID_BUDGET_INCREASE', 'extraTokens must be a positive integer')
    }
    this.approvals.consume(approvalId, {
      workspaceId,
      runId,
      action: 'budget-increase',
      configHash: hashApprovalConfig({ extraTokens }),
    })
    const grantId = randomUUID()
    this.store.recordBudgetGrant(grantId, workspaceId, runId, approvalId!, extraTokens)
    this.events.emit('SESSION_LOG', { workspaceId, runId, traceId }, {
      action: 'budget-increase',
      grantId,
      extraTokens,
      decisionSummary: `Approved extra token budget +${extraTokens}`,
    })
    return { grantId, extraTokens, effectiveRunLimitAdded: extraTokens }
  }
}
