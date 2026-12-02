import { randomUUID } from 'node:crypto'
import type { AgentId, TokenManagementConfig } from '../contracts.js'
import { EventBus } from '../events.js'
import { StateStore } from '../state-store.js'
import { estimateTextTokens } from './estimation.js'
import type { ChatTurn, SessionCompactionResult } from './types.js'
import { UsageTracker } from './usage-tracker.js'

export interface SummarizerOutcome {
  summaryText: string
  provider: string
  model: string
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  usageSource: 'provider' | 'estimated' | 'unknown'
  durationMs: number
}

export type SessionSummarizer = (olderTurns: readonly ChatTurn[], maxTokens: number) => Promise<SummarizerOutcome>

export class SessionCompactor {
  constructor(
    private readonly store: StateStore,
    private readonly events: EventBus,
    private readonly usage: UsageTracker,
  ) {}

  async compact(
    workspaceId: string,
    runId: string,
    traceId: string,
    agentRole: AgentId | 'orchestrator',
    messages: readonly ChatTurn[],
    config: TokenManagementConfig['context'],
    summarizer?: SessionSummarizer,
  ): Promise<SessionCompactionResult> {
    const beforeEstimatedTokens = messages.reduce((sum, turn) => sum + estimateTextTokens(turn.content), 0)
    if (beforeEstimatedTokens <= config.compactAtTokens || messages.length <= config.preserveRecentMessages) {
      return {
        compacted: false,
        messages: [...messages],
        summaryText: null,
        retainedTurnCount: messages.length,
        droppedTurnCount: 0,
        beforeEstimatedTokens,
        afterEstimatedTokens: beforeEstimatedTokens,
        authoritativeRefs: [],
      }
    }

    const systemTurns = messages.filter((turn) => turn.role === 'system')
    const nonSystem = messages.filter((turn) => turn.role !== 'system')

    let splitIndex = Math.max(0, nonSystem.length - config.preserveRecentMessages)
    // Preserve valid tool_call/tool_result pairs at the split boundary.
    while (splitIndex > 0 && nonSystem[splitIndex]?.role === 'tool') {
      splitIndex -= 1
    }

    const olderTurns = nonSystem.slice(0, splitIndex)
    const recentTurns = nonSystem.slice(splitIndex)
    if (olderTurns.length === 0) {
      return {
        compacted: false,
        messages: [...messages],
        summaryText: null,
        retainedTurnCount: messages.length,
        droppedTurnCount: 0,
        beforeEstimatedTokens,
        afterEstimatedTokens: beforeEstimatedTokens,
        authoritativeRefs: [],
      }
    }

    const run = this.store.getRun(workspaceId, runId)
    const events = this.store.listEvents(workspaceId, runId)
    const pendingApprovals = events
      .filter((event) => event.type === 'APPROVAL_REQUIRED')
      .slice(-3)
      .map((event) => `${String(event.data.tool ?? 'action')}:${String(event.data.code ?? 'APPROVAL_REQUIRED')}`)
    const latestErrors = events
      .filter((event) => event.type === 'TOOL_ERROR' || event.type === 'ERROR_DIAGNOSTIC')
      .slice(-3)
      .map((event) => `${String(event.data.code ?? 'ERROR')}:${String(event.data.message ?? '')}`)
    const authoritativeRefs = (run?.artifacts ?? []).map((item) => item.path)

    let summaryText: string
    if (summarizer) {
      const outcome = await summarizer(olderTurns, config.summaryMaxTokens)
      this.usage.record({
        requestId: `compact_${randomUUID()}`,
        workspaceId,
        runId,
        traceId,
        agentRole,
        provider: outcome.provider,
        model: outcome.model,
        inputTokens: outcome.inputTokens,
        outputTokens: outcome.outputTokens,
        totalTokens: outcome.totalTokens,
        usageSource: outcome.usageSource,
        durationMs: outcome.durationMs,
      })
      summaryText = outcome.summaryText
    } else {
      const stateParts = [
        `[COMPACTED_HISTORY turns=${olderTurns.length}]`,
        run ? `run=${run.runId} stage=${run.stage} status=${run.status} attempts=${run.attempts}` : `run=${runId}`,
        authoritativeRefs.length > 0 ? `artifacts=${authoritativeRefs.slice(-5).join(',')}` : '',
        pendingApprovals.length > 0 ? `pendingApprovals=${pendingApprovals.join(';')}` : '',
        latestErrors.length > 0 ? `recentErrors=${latestErrors.join(';')}` : '',
      ].filter(Boolean)
      summaryText = stateParts.join(' | ')
    }

    const summaryTurn: ChatTurn = {
      id: `compacted_${randomUUID()}`,
      role: 'system',
      content: summaryText,
    }
    const compactedMessages = [...systemTurns, summaryTurn, ...recentTurns]
    const afterEstimatedTokens = compactedMessages.reduce((sum, turn) => sum + estimateTextTokens(turn.content), 0)

    this.events.emit('CONTEXT_COMPACTED', { workspaceId, runId, traceId }, {
      agentRole,
      droppedTurnCount: olderTurns.length,
      retainedTurnCount: compactedMessages.length,
      beforeEstimatedTokens,
      afterEstimatedTokens,
      usedLlmSummarizer: Boolean(summarizer),
      authoritativeRefCount: authoritativeRefs.length,
    })

    return {
      compacted: true,
      messages: compactedMessages,
      summaryText,
      retainedTurnCount: compactedMessages.length,
      droppedTurnCount: olderTurns.length,
      beforeEstimatedTokens,
      afterEstimatedTokens,
      authoritativeRefs,
    }
  }
}
