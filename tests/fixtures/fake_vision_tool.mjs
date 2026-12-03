import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

let raw = ''
for await (const chunk of process.stdin) raw += chunk
const request = JSON.parse(raw)
const envelope = (type, data) => ({
  schemaVersion: '1.0',
  type,
  workspaceId: request.workspaceId,
  runId: request.runId,
  traceId: request.traceId,
  timestamp: new Date().toISOString(),
  data,
})

const mode = request.data.context?.fixtureMode ?? 'gemini-kept'
if (Array.isArray(request.data.imagePaths)) {
  const results = []
  for (let i = 0; i < request.data.imagePaths.length; i += 1) {
    const imgPath = request.data.imagePaths[i]
    const sha = createHash('sha256').update(await readFile(imgPath)).digest('hex')
    results.push({
      decision: 'KEPT',
      gateOutcome: 'ACCEPT',
      reason: 'Clear target in batch fixture',
      confidence: 0.94,
      source: 'gemini',
      model: 'fixture-vision-model',
      requestId: `req_${request.traceId}_${i}`,
      usage: { inputTokens: 500, outputTokens: 40, cachedInputTokens: 0, reasoningTokens: null, totalTokens: 540, usageSource: 'provider' },
      imagePath: imgPath,
      imageSha256: sha,
      simulated: true,
    })
  }
  process.stdout.write(`${JSON.stringify(envelope('TOOL_RESULT', {
    mode: 'batch',
    totalCount: results.length,
    keptCount: results.length,
    rejectedCount: 0,
    borderlineCount: 0,
    errorCount: 0,
    llmSkippedCount: 0,
    complete: true,
    concurrency: request.data.concurrency ?? 4,
    keptPaths: results.map((r) => r.imagePath),
    rejectedPaths: [],
    borderlinePaths: [],
    results,
    failures: [],
  }))}\n`)
  process.exit(0)
}
if (mode === 'provider-error') {
  process.stdout.write(`${JSON.stringify(envelope('TOOL_ERROR', { code: 'GEMINI_API_ERROR', message: 'Simulated provider outage', simulated: true }))}\n`)
  process.exitCode = 2
} else if (mode === 'local-kept') {
  process.stdout.write(`${JSON.stringify(envelope('TOOL_RESULT', {
    decision: 'KEPT',
    gateOutcome: 'ACCEPT',
    reason: 'Sharp foreground in local gate fixture',
    confidence: 0.91,
    source: 'local_rule',
    simulated: true,
  }))}\n`)
} else if (mode === 'gemini-borderline') {
  process.stdout.write(`${JSON.stringify(envelope('TOOL_RESULT', {
    decision: 'BORDERLINE',
    gateOutcome: 'UNCERTAIN',
    reason: 'Ambiguous lighting in fixture',
    confidence: 0.52,
    source: 'gemini',
    model: 'fixture-vision-model',
    requestId: `req_${request.traceId}`,
    usage: { inputTokens: 800, outputTokens: 60, cachedInputTokens: null, reasoningTokens: null, totalTokens: 860, usageSource: 'provider' },
    simulated: true,
  }))}\n`)
} else if (mode === 'gemini-unknown-usage') {
  process.stdout.write(`${JSON.stringify(envelope('TOOL_RESULT', {
    decision: 'KEPT',
    gateOutcome: 'ACCEPT',
    reason: 'Fixture without usage metadata',
    confidence: 0.88,
    source: 'gemini',
    model: 'fixture-vision-model',
    requestId: `req_${request.traceId}`,
    usage: { inputTokens: null, outputTokens: null, cachedInputTokens: null, reasoningTokens: null, totalTokens: null, usageSource: 'unknown' },
    simulated: true,
  }))}\n`)
} else {
  process.stdout.write(`${JSON.stringify(envelope('TOOL_RESULT', {
    decision: 'KEPT',
    gateOutcome: 'ACCEPT',
    reason: 'Clear target in fixture',
    confidence: 0.94,
    source: 'gemini',
    model: 'fixture-vision-model',
    requestId: `req_${request.traceId}`,
    usage: { inputTokens: 900, outputTokens: 80, cachedInputTokens: 200, reasoningTokens: null, totalTokens: 980, usageSource: 'provider' },
    simulated: true,
  }))}\n`)
}
