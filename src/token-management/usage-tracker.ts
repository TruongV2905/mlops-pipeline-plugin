import type { JsonObject } from '../contracts.js'
import { EventBus } from '../events.js'
import { StateStore } from '../state-store.js'
import type { TokenUsageInput, TokenUsageRecord, TokenUsageSummary } from './types.js'

export class UsageTracker {
  constructor(
    private readonly store: StateStore,
    private readonly events: EventBus,
  ) {}

  record(entry: TokenUsageInput): { inserted: boolean; record: TokenUsageRecord } {
    const normalized: TokenUsageInput = {
      ...entry,
      inputTokens: sanitizeCount(entry.inputTokens),
      outputTokens: sanitizeCount(entry.outputTokens),
      cachedInputTokens: sanitizeCount(entry.cachedInputTokens ?? null),
      reasoningTokens: sanitizeCount(entry.reasoningTokens ?? null),
      totalTokens: sanitizeCount(entry.totalTokens),
    }
    const result = this.store.recordTokenUsage(normalized)
    if (result.inserted) {
      const payload: JsonObject = {
        requestId: result.record.requestId,
        attempt: result.record.attempt,
        agentRole: result.record.agentRole,
        provider: result.record.provider,
        model: result.record.model,
        inputTokens: result.record.inputTokens,
        outputTokens: result.record.outputTokens,
        cachedInputTokens: result.record.cachedInputTokens,
        reasoningTokens: result.record.reasoningTokens,
        totalTokens: result.record.totalTokens,
        usageSource: result.record.usageSource,
        durationMs: result.record.durationMs,
        estimatedCostUsd: result.record.estimatedCostUsd,
      }
      this.events.emit('TOKEN_USAGE_RECORDED', {
        workspaceId: result.record.workspaceId,
        runId: result.record.runId,
        traceId: result.record.traceId,
      }, payload)
    }
    return result
  }

  summarize(workspaceId: string, runId?: string): TokenUsageSummary {
    const records = this.store.listTokenUsage(workspaceId, runId)
    let actualRequests = 0
    let estimatedRequests = 0
    let unknownRequests = 0
    let actualInputTokens = 0
    let actualOutputTokens = 0
    let actualCachedInputTokens = 0
    let actualReasoningTokens = 0
    let actualTotalTokens = 0
    let estimatedTotalTokens = 0

    const byAgent: TokenUsageSummary['byAgent'] = {}
    const byProvider: TokenUsageSummary['byProvider'] = {}
    const byModel: TokenUsageSummary['byModel'] = {}

    const addBucket = (
      map: TokenUsageSummary['byAgent'],
      key: string,
      rec: TokenUsageRecord,
    ) => {
      const bucket = map[key] ?? { requests: 0, actualTokens: 0, estimatedTokens: 0, unknownRequests: 0 }
      bucket.requests += 1
      if (rec.usageSource === 'provider' && rec.totalTokens !== null) bucket.actualTokens += rec.totalTokens
      else if (rec.usageSource === 'estimated' && rec.totalTokens !== null) bucket.estimatedTokens += rec.totalTokens
      else bucket.unknownRequests += 1
      map[key] = bucket
    }

    for (const rec of records) {
      if (rec.usageSource === 'provider' && rec.totalTokens !== null) {
        actualRequests += 1
        actualInputTokens += rec.inputTokens ?? 0
        actualOutputTokens += rec.outputTokens ?? 0
        actualCachedInputTokens += rec.cachedInputTokens ?? 0
        actualReasoningTokens += rec.reasoningTokens ?? 0
        actualTotalTokens += rec.totalTokens
      } else if (rec.usageSource === 'estimated' && rec.totalTokens !== null) {
        estimatedRequests += 1
        estimatedTotalTokens += rec.totalTokens
      } else {
        unknownRequests += 1
      }
      addBucket(byAgent, rec.agentRole, rec)
      addBucket(byProvider, rec.provider, rec)
      addBucket(byModel, rec.model, rec)
    }

    const totalRequests = records.length
    const coveragePct = totalRequests === 0 ? 100 : Math.round((actualRequests / totalRequests) * 10000) / 100
    return {
      workspaceId,
      ...(runId ? { runId } : {}),
      totalRequests,
      actualRequests,
      estimatedRequests,
      unknownRequests,
      coveragePct,
      actualInputTokens,
      actualOutputTokens,
      actualCachedInputTokens,
      actualReasoningTokens,
      actualTotalTokens,
      estimatedTotalTokens,
      byAgent,
      byProvider,
      byModel,
    }
  }
}

function sanitizeCount(value: number | null): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return null
  return Math.trunc(value)
}
