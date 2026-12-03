import type { JsonObject, JsonValue } from '../contracts.js'
import { redact } from '../redaction.js'
import type { CompactToolOutput } from './types.js'

const MAX_SAMPLE_ITEMS = 5
const MAX_STDERR_LINES = 25
const MAX_STRING_CHARS = 300

export function compactToolOutput(
  tool: string,
  rawOutput: JsonObject,
  options: { artifactRef?: string; workspaceId?: string; runId?: string } = {},
): CompactToolOutput {
  const safe = redact(rawOutput) as JsonObject
  const status = resolveStatus(safe)
  let truncated = false
  const summary: JsonObject = {}

  const preserveKeys = ['source', 'passed', 'verified', 'complete', 'supported', 'recommendation', 'reason', 'code', 'message', 'approvalRequired', 'nextAttempt', 'requiredAction', 'bootstrapProfile', 'runtimeRecovery', 'modelRole', 'goldenChecksum', 'versionId', 'exportPath', 'dataYaml', 'candidatePath', 'jsonPath', 'markdownPath', 'processedPath', 'routedPath', 'routedAction', 'nextPageToken', 'confirmedStopped', 'productionChanged', 'cacheHit', 'decision', 'confidence', 'traceId'] as const
  for (const key of preserveKeys) {
    if (safe[key] !== undefined) summary[key] = safe[key]!
  }
  if (safe.details !== undefined) {
    const compactedDetails = compactValue(safe.details)
    summary.details = compactedDetails.value
    if (compactedDetails.truncated) truncated = true
  }

  if (tool === 'scan_images') {
    const images = asArray(safe.images)
    const hasNewImages = Array.isArray(safe.newImages)
    const newImages = asArray(safe.newImages)
    const duplicateSha256 = asArray(safe.duplicateSha256)
    const skipped = asArray(safe.skipped)
    summary.total = typeof safe.count === 'number' ? safe.count : images.length
    summary.newCount = newImages.length
    summary.duplicateCount = duplicateSha256.length
    summary.skippedCount = skipped.length
    if (images.length > MAX_SAMPLE_ITEMS || newImages.length > MAX_SAMPLE_ITEMS || skipped.length > MAX_SAMPLE_ITEMS) {
      truncated = true
    }
    const sampleSource = hasNewImages ? newImages : images
    summary.samplePaths = sampleSource.slice(0, MAX_SAMPLE_ITEMS).map((item) => {
      if (isObject(item) && typeof item.path === 'string') return item.path
      return String(item)
    })
  } else if (tool === 'drive_list') {
    const files = asArray(safe.files)
    summary.fileCount = files.length
    truncated = files.length > MAX_SAMPLE_ITEMS
    summary.sampleFiles = files.slice(0, MAX_SAMPLE_ITEMS).map((item) => {
      if (!isObject(item)) return item
      return { fileId: item.fileId ?? null, name: item.name ?? null }
    })
  } else if (tool === 'drive_download' || tool === 'drive_upload') {
    for (const key of ['mode', 'operation', 'totalCount', 'succeededCount', 'failureCount', 'concurrency', 'durationMs'] as const) {
      if (safe[key] !== undefined) summary[key] = safe[key]!
    }
    const results = asArray(safe.results)
    const failures = asArray(safe.failures)
    if (results.length > 0) summary.sampleResults = results.filter((item) => item !== null).slice(0, MAX_SAMPLE_ITEMS)
    if (failures.length > 0) summary.sampleFailures = failures.slice(0, MAX_SAMPLE_ITEMS)
    truncated = results.length > MAX_SAMPLE_ITEMS || failures.length > MAX_SAMPLE_ITEMS
  } else if (tool === 'audit_dataset') {
    if (safe.splitCounts !== undefined) summary.splitCounts = safe.splitCounts
    if (safe.classDistribution !== undefined) summary.classDistribution = safe.classDistribution
    const missing = asArray(safe.missingLabels)
    const corrupt = asArray(safe.corruptImages)
    const invalid = asArray(safe.invalidLabels)
    const leakage = asArray(safe.leakage)
    const goldenLeakage = asArray(safe.goldenLeakage)
    const findings = asArray(safe.findings)
    summary.counts = {
      missingLabels: missing.length,
      corruptImages: corrupt.length,
      invalidLabels: invalid.length,
      splitLeakage: leakage.length,
      goldenLeakage: goldenLeakage.length,
      findings: findings.length,
    }
    if (findings.length > MAX_SAMPLE_ITEMS || missing.length > MAX_SAMPLE_ITEMS || invalid.length > MAX_SAMPLE_ITEMS) {
      truncated = true
    }
    if (findings.length > 0) summary.sampleFindings = findings.slice(0, MAX_SAMPLE_ITEMS)
    const rawWarnings = asArray(safe.warnings)
    if (rawWarnings.length > 0) {
      summary.warnings = rawWarnings.slice(0, MAX_SAMPLE_ITEMS).map(formatAuditWarning)
    }
  } else if (tool === 'read_stderr') {
    const lines = asArray(safe.lines).map((item) => clipString(String(item), MAX_STRING_CHARS))
    summary.totalLines = lines.length
    if (lines.length > MAX_STDERR_LINES) truncated = true
    summary.tailLines = lines.slice(-MAX_STDERR_LINES)
  } else if (tool === 'roboflow_upload') {
    const mapping = asArray(safe.mapping)
    const failures = asArray(safe.failures)
    const remoteIds = asArray(safe.remoteIds)
    summary.uploadedCount = typeof safe.uploadedCount === 'number' ? safe.uploadedCount : mapping.length
    if (safe.skippedDuplicateCount !== undefined) summary.skippedDuplicateCount = safe.skippedDuplicateCount
    summary.failureCount = failures.length
    if (remoteIds.length > 0) summary.sampleRemoteIds = remoteIds.slice(0, MAX_SAMPLE_ITEMS)
    truncated = mapping.length > MAX_SAMPLE_ITEMS || failures.length > MAX_SAMPLE_ITEMS || remoteIds.length > MAX_SAMPLE_ITEMS
    if (failures.length > 0) summary.sampleFailures = failures.slice(0, MAX_SAMPLE_ITEMS)
  } else if (tool === 'process_images' && safe.mode === 'batch') {
    for (const key of ['mode', 'totalCount', 'uniqueCount', 'succeededCount', 'reusedCount', 'deduplicatedCount', 'failureCount', 'concurrency', 'durationMs'] as const) {
      if (safe[key] !== undefined) summary[key] = safe[key]!
    }
    const processedPaths = asArray(safe.processedPaths)
    const failures = asArray(safe.failures)
    if (processedPaths.length > MAX_SAMPLE_ITEMS || failures.length > MAX_SAMPLE_ITEMS || asArray(safe.results).length > MAX_SAMPLE_ITEMS) {
      truncated = true
    }
    if (processedPaths.length > 0) summary.sampleProcessedPaths = processedPaths.slice(0, MAX_SAMPLE_ITEMS)
    if (failures.length > 0) summary.sampleFailures = failures.slice(0, MAX_SAMPLE_ITEMS)
  } else if (tool === 'vision_triage' && safe.mode === 'batch') {
    for (const key of ['mode', 'totalCount', 'keptCount', 'rejectedCount', 'borderlineCount', 'errorCount', 'cacheHitCount', 'llmSkippedCount', 'concurrency', 'durationMs'] as const) {
      if (safe[key] !== undefined) summary[key] = safe[key]!
    }
    const keptPaths = asArray(safe.keptPaths)
    const rejectedPaths = asArray(safe.rejectedPaths)
    const borderlinePaths = asArray(safe.borderlinePaths)
    const failures = asArray(safe.failures)
    if (
      keptPaths.length > MAX_SAMPLE_ITEMS
      || rejectedPaths.length > MAX_SAMPLE_ITEMS
      || borderlinePaths.length > MAX_SAMPLE_ITEMS
      || failures.length > MAX_SAMPLE_ITEMS
      || asArray(safe.results).length > MAX_SAMPLE_ITEMS
    ) {
      truncated = true
    }
    if (keptPaths.length > 0) summary.sampleKeptPaths = keptPaths.slice(0, MAX_SAMPLE_ITEMS)
    if (rejectedPaths.length > 0) summary.sampleRejectedPaths = rejectedPaths.slice(0, MAX_SAMPLE_ITEMS)
    if (borderlinePaths.length > 0) summary.sampleBorderlinePaths = borderlinePaths.slice(0, MAX_SAMPLE_ITEMS)
    if (failures.length > 0) summary.sampleFailures = failures.slice(0, MAX_SAMPLE_ITEMS)
  } else if (tool === 'verify_batch') {
    for (const key of ['batchId', 'annotated', 'unannotated', 'evidenceSha256'] as const) {
      if (safe[key] !== undefined) summary[key] = safe[key]!
    }
    const missingIds = asArray(safe.missingIds)
    summary.missingCount = missingIds.length
    if (missingIds.length > MAX_SAMPLE_ITEMS) truncated = true
    if (missingIds.length > 0) summary.sampleMissingIds = missingIds.slice(0, MAX_SAMPLE_ITEMS)
  } else if (tool === 'eval_golden_set' || tool === 'compare_models' || tool === 'start_training') {
    if (safe.metrics !== undefined) summary.metrics = compactMetrics(safe.metrics)
    if (safe.delta !== undefined) summary.delta = safe.delta
    if (safe.checkedClasses !== undefined) summary.checkedClasses = safe.checkedClasses
    if (safe.attempt !== undefined) summary.attempt = safe.attempt
    if (safe.ignoredConfigKeys !== undefined) summary.ignoredConfigKeys = safe.ignoredConfigKeys
  } else if (tool === 'query_run_stats') {
    const runs = asArray(safe.runs)
    const events = asArray(safe.events)
    summary.runCount = runs.length
    if (safe.events !== undefined) summary.eventCount = events.length
    truncated = runs.length > MAX_SAMPLE_ITEMS || events.length > MAX_SAMPLE_ITEMS
    summary.runs = runs.slice(0, MAX_SAMPLE_ITEMS).map((item) => {
      if (!isObject(item)) return item
      return { runId: item.runId ?? null, stage: item.stage ?? null, status: item.status ?? null, attempts: item.attempts ?? 0 }
    })
  } else {
    for (const [key, value] of Object.entries(safe)) {
      if (summary[key] !== undefined) continue
      if (Array.isArray(value)) {
        summary[`${key}Count`] = value.length
        summary[key] = value.slice(0, MAX_SAMPLE_ITEMS)
        if (value.length > MAX_SAMPLE_ITEMS) truncated = true
      } else if (typeof value === 'string' && value.length > MAX_STRING_CHARS) {
        summary[key] = clipString(value, MAX_STRING_CHARS)
        truncated = true
      } else {
        summary[key] = value
      }
    }
  }

  return {
    status,
    tool,
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(options.runId ? { runId: options.runId } : {}),
    summary,
    ...(options.artifactRef ? { artifactRef: options.artifactRef } : {}),
    truncated,
  }
}

export function paginateArtifactPayload(
  payload: JsonObject,
  offset = 0,
  limit = 20,
): { offset: number; limit: number; totalItems: number | null; page: JsonValue; hasMore: boolean } {
  const safeOffset = Math.max(0, offset)
  const safeLimit = Math.min(50, Math.max(1, limit))
  const listKey = ['images', 'newImages', 'files', 'lines', 'findings', 'missingLabels', 'invalidLabels', 'mapping', 'results', 'processedPaths', 'keptPaths', 'rejectedPaths', 'borderlinePaths', 'remoteIds', 'runs', 'events']
    .find((key) => Array.isArray(payload[key]))
  if (listKey) {
    const items = payload[listKey] as JsonValue[]
    const slice = items.slice(safeOffset, safeOffset + safeLimit)
    return {
      offset: safeOffset,
      limit: safeLimit,
      totalItems: items.length,
      page: { field: listKey, items: slice },
      hasMore: safeOffset + safeLimit < items.length,
    }
  }
  const entries = Object.entries(payload)
  const slice = entries.slice(safeOffset, safeOffset + safeLimit)
  return {
    offset: safeOffset,
    limit: safeLimit,
    totalItems: entries.length,
    page: { fields: Object.fromEntries(slice) },
    hasMore: safeOffset + safeLimit < entries.length,
  }
}

function compactMetrics(metrics: JsonValue): JsonValue {
  if (!isObject(metrics)) return metrics
  const out: JsonObject = {}
  for (const [key, value] of Object.entries(metrics)) {
    if (key === 'confusionMatrix') continue
    out[key] = value
  }
  return out
}

function resolveStatus(output: JsonObject): string {
  if (typeof output.status === 'string') return output.status
  if (typeof output.code === 'string' && output.code.length > 0) return 'ERROR'
  if (output.passed === false) return 'FAILED'
  return 'SUCCESS'
}

function asArray(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? value : []
}

function isObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function clipString(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars)}...` : value
}

function formatAuditWarning(item: JsonValue): string {
  if (typeof item === 'string') return clipString(item, MAX_STRING_CHARS)
  if (isObject(item)) {
    const code = typeof item.code === 'string' ? item.code : 'WARNING'
    const message = typeof item.message === 'string' ? item.message : JSON.stringify(item)
    return clipString(`[${code}] ${message}`, MAX_STRING_CHARS)
  }
  return clipString(String(item), MAX_STRING_CHARS)
}

function compactValue(value: JsonValue, depth = 0): { value: JsonValue; truncated: boolean } {
  if (typeof value === 'string') {
    const clipped = clipString(value, MAX_STRING_CHARS)
    return { value: clipped, truncated: clipped !== value }
  }
  if (Array.isArray(value)) {
    let truncated = value.length > MAX_SAMPLE_ITEMS
    const items = value.slice(0, MAX_SAMPLE_ITEMS).map((item) => {
      const next = depth >= 2 ? { value: item, truncated: false } : compactValue(item, depth + 1)
      if (next.truncated) truncated = true
      return next.value
    })
    return { value: items, truncated }
  }
  if (isObject(value)) {
    if (depth >= 2) return { value, truncated: false }
    let truncated = false
    const out: JsonObject = {}
    for (const [key, item] of Object.entries(value)) {
      const next = compactValue(item, depth + 1)
      out[key] = next.value
      if (next.truncated) truncated = true
    }
    return { value: out, truncated }
  }
  return { value, truncated: false }
}
