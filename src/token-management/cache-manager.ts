import { createHash } from 'node:crypto'
import { EventBus } from '../events.js'
import { StateStore } from '../state-store.js'
import type { VisionCacheEntry } from './types.js'

export interface VisionCacheKeyInput {
  workspaceId: string
  imageSha256: string
  model: string
  promptVersion: string
  policyHash: string
  preprocessingVersion: string
}

export class VisionCacheManager {
  constructor(
    private readonly store: StateStore,
    private readonly events: EventBus,
  ) {}

  buildKey(input: VisionCacheKeyInput): string {
    const canonical = JSON.stringify([
      input.workspaceId,
      input.imageSha256,
      input.model,
      input.promptVersion,
      input.policyHash,
      input.preprocessingVersion,
    ])
    return createHash('sha256').update(canonical).digest('hex')
  }

  lookup(
    keyInput: VisionCacheKeyInput,
    identity: { workspaceId: string; runId: string; traceId: string },
  ): VisionCacheEntry | undefined {
    const cacheKey = this.buildKey(keyInput)
    const entry = this.store.getVisionCache(cacheKey)
    if (!entry) return undefined
    if (entry.workspaceId !== keyInput.workspaceId) return undefined
    if (entry.decision !== 'KEPT' && entry.decision !== 'REJECTED') return undefined

    this.events.emit('VISION_CACHE_HIT', identity, {
      imageSha256: keyInput.imageSha256,
      decision: entry.decision,
      model: entry.model,
      promptVersion: entry.promptVersion,
      policyHash: entry.policyHash,
    })
    return entry
  }

  storeDecision(
    keyInput: VisionCacheKeyInput,
    result: {
      decision: string
      reason: string
      confidence: number | null
      source: string
      ttlSeconds?: number
    },
  ): boolean {
    if (result.decision !== 'KEPT' && result.decision !== 'REJECTED') return false
    if (result.source === 'manual') return false
    const cacheKey = this.buildKey(keyInput)
    const expiresAt = result.ttlSeconds && result.ttlSeconds > 0
      ? new Date(Date.now() + result.ttlSeconds * 1000).toISOString()
      : null
    this.store.putVisionCache({
      cacheKey,
      workspaceId: keyInput.workspaceId,
      imageSha256: keyInput.imageSha256,
      decision: result.decision,
      reason: result.reason,
      confidence: result.confidence,
      source: result.source,
      model: keyInput.model,
      policyHash: keyInput.policyHash,
      promptVersion: keyInput.promptVersion,
      preprocessingVersion: keyInput.preprocessingVersion,
      expiresAt,
    })
    return true
  }
}
