import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ApprovalGate } from '../dist/guardrails/approval_gate.js'
import { EventBus } from '../dist/src/events.js'
import { StateStore } from '../dist/src/state-store.js'
import { TOOL_DEFINITIONS } from '../dist/src/tool-catalog.js'
import {
  compactToolOutput,
  createTokenManagementServices,
  estimateImageTokens,
  estimateJsonTokens,
  selectToolsForStage,
} from '../dist/src/token-management/index.js'
import { initWorkspace } from '../dist/src/workspace.js'

const pluginRoot = process.cwd()
const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'mlops-bench-'))

try {
  const ws = (await initWorkspace(tempRoot, {
    workspaceId: 'ganoderma-v1',
    domain: 'ganoderma-growth-stage',
    classes: ['primordium', 'fruiting', 'maturing', 'harvest_ready'],
    minRecallByClass: { harvest_ready: 0.85 },
  })).workspace

  const store = new StateStore(':memory:')
  const events = new EventBus(store)
  const approvals = new ApprovalGate(store)
  const tm = createTokenManagementServices({ pluginRoot, store, events, approvals })

  // Measure real context + tool schema savings across all 3 roles
  const ctxData = await tm.context.buildContext(ws, 'data-agent', 'TRIAGING')
  const ctxTrain = await tm.context.buildContext(ws, 'trainer-agent', 'TRAINING')
  const ctxEval = await tm.context.buildContext(ws, 'evaluator-agent', 'EVALUATING')

  const toolsData = selectToolsForStage('data-agent', 'TRIAGING', TOOL_DEFINITIONS)
  const toolsTrain = selectToolsForStage('trainer-agent', 'TRAINING', TOOL_DEFINITIONS)
  const toolsEval = selectToolsForStage('evaluator-agent', 'EVALUATING', TOOL_DEFINITIONS)

  const measureBatch = async (count, { duplicates, localAutoResolved, warmCache }) => {
    const scanImages = Array.from({ length: count }, (_, i) => ({
      path: `images/incoming/img_${i}.jpg`,
      sha256: i < duplicates ? `sha_${i % 5}` : `sha_${i}`,
      size: 245_000,
      sourceId: null,
    }))
    const rawScan = { source: 'local-filesystem', images: scanImages, newImages: scanImages, duplicateSha256: [], skipped: [], count }
    const compactScan = compactToolOutput('scan_images', rawScan, { artifactRef: `art_scan_${count}`, workspaceId: ws.id, runId: `bench_${count}` })

    const rawAudit = {
      source: 'local-dataset-audit',
      passed: false,
      dataYaml: `${ws.root}/datasets/v1/data.yaml`,
      splitCounts: { train: Math.floor(count * 0.8), val: Math.floor(count * 0.2) },
      missingLabels: Array.from({ length: Math.min(count, 40) }, (_, i) => `labels/img_${i}.txt`),
      corruptImages: [],
      invalidLabels: Array.from({ length: Math.min(count, 25) }, (_, i) => ({ path: `labels/img_${i}.txt`, line: 1, reason: 'BBOX_NOT_NORMALIZED' })),
      leakage: [],
      goldenLeakage: [],
      findings: Array.from({ length: 12 }, (_, i) => ({ code: 'ISSUE', message: `Finding #${i} details` })),
    }
    const compactAudit = compactToolOutput('audit_dataset', rawAudit, { artifactRef: `art_audit_${count}`, workspaceId: ws.id, runId: `bench_${count}` })

    const rawStderr = { source: 'local-redacted-log', lines: Array.from({ length: 200 }, (_, i) => `Epoch ${i}: box_loss=0.45 cls_loss=0.31 mem=3.8G`) }
    const compactStderr = compactToolOutput('read_stderr', rawStderr, { artifactRef: `art_stderr_${count}`, workspaceId: ws.id, runId: `bench_${count}` })

    const baseVisionInputPerImage = estimateImageTokens(3024, 4032, 4096) + 90
    const optVisionInputPerImage = estimateImageTokens(3024, 4032, 1024) + 90
    const visionOutPerImage = 35

    const uniqueCount = count - duplicates
    const callsAfterGate = warmCache ? 0 : Math.max(0, uniqueCount - localAutoResolved)

    const baselineInput =
      ctxData.rawFullTokens + ctxTrain.rawFullTokens + ctxEval.rawFullTokens
      + toolsData.fullSchemaTokens + toolsTrain.fullSchemaTokens + toolsEval.fullSchemaTokens
      + estimateJsonTokens(rawScan) + estimateJsonTokens(rawAudit) + estimateJsonTokens(rawStderr)
      + count * baseVisionInputPerImage
    const baselineOutput = count * visionOutPerImage + 3 * 120

    const candidateInput =
      ctxData.estimatedTokens + ctxTrain.estimatedTokens + ctxEval.estimatedTokens
      + toolsData.selectedSchemaTokens + toolsTrain.selectedSchemaTokens + toolsEval.selectedSchemaTokens
      + estimateJsonTokens(compactScan) + estimateJsonTokens(compactAudit) + estimateJsonTokens(compactStderr)
      + callsAfterGate * optVisionInputPerImage
    const candidateOutput = callsAfterGate * visionOutPerImage + 3 * 120

    const baselineTotal = baselineInput + baselineOutput
    const candidateTotal = candidateInput + candidateOutput
    const savingsPct = Math.round(((baselineTotal - candidateTotal) / baselineTotal) * 10000) / 100

    return {
      images: count,
      duplicates,
      localAutoResolved,
      warmCache,
      baseline: {
        inputTokens: baselineInput,
        outputTokens: baselineOutput,
        totalTokens: baselineTotal,
        llmAndVisionRequests: count + 3,
        imagesSentToVision: count,
        rawToolOutputTokens: estimateJsonTokens(rawScan) + estimateJsonTokens(rawAudit) + estimateJsonTokens(rawStderr),
      },
      candidate: {
        inputTokens: candidateInput,
        outputTokens: candidateOutput,
        totalTokens: candidateTotal,
        llmAndVisionRequests: callsAfterGate + 1,
        imagesSentToVision: callsAfterGate,
        compactedToolOutputTokens: estimateJsonTokens(compactScan) + estimateJsonTokens(compactAudit) + estimateJsonTokens(compactStderr),
      },
      savingsPct,
    }
  }

  // Long session compaction measurement
  const longHistory = [
    { id: 'sys', role: 'system', content: 'Mandatory safety rules' },
    ...Array.from({ length: 30 }, (_, i) => ({
      id: `m_${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Turn ${i}: processed batch inspection details with diagnostic notes and artifact paths ${'x'.repeat(240)}`,
    })),
  ]
  const sessionCompaction = await tm.sessionCompactor.compact(ws.id, 'bench_session', 'tr_sess', 'data-agent', longHistory, {
    maxContextTokens: 12000,
    compactAtTokens: 500,
    preserveRecentMessages: 6,
    summaryMaxTokens: 500,
  })

  const report = {
    schemaVersion: '1.0',
    generatedAt: new Date().toISOString(),
    provenance: 'SIMULATED_DETERMINISTIC_BENCHMARK',
    note: 'Context, tool schema, output compaction, and session compaction sizes are measured directly from repository modules. Vision model tokens are deterministic fixture estimates (chars/4 and tile estimate), NOT live Gemini billed usage.',
    liveProviderCoveragePct: 0,
    staticMeasurements: {
      context: {
        'data-agent': { rawFullTokens: ctxData.rawFullTokens, selectedTokens: ctxData.estimatedTokens, selectedSkills: ctxData.selectedSkills, omittedCount: ctxData.omittedSections.length },
        'trainer-agent': { rawFullTokens: ctxTrain.rawFullTokens, selectedTokens: ctxTrain.estimatedTokens, selectedSkills: ctxTrain.selectedSkills, omittedCount: ctxTrain.omittedSections.length },
        'evaluator-agent': { rawFullTokens: ctxEval.rawFullTokens, selectedTokens: ctxEval.estimatedTokens, selectedSkills: ctxEval.selectedSkills, omittedCount: ctxEval.omittedSections.length },
      },
      toolSchemas: {
        'data-agent': { fullTokens: toolsData.fullSchemaTokens, selectedTokens: toolsData.selectedSchemaTokens, fullCount: 12, selectedCount: toolsData.tools.length },
        'trainer-agent': { fullTokens: toolsTrain.fullSchemaTokens, selectedTokens: toolsTrain.selectedSchemaTokens, fullCount: 6, selectedCount: toolsTrain.tools.length },
        'evaluator-agent': { fullTokens: toolsEval.fullSchemaTokens, selectedTokens: toolsEval.selectedSchemaTokens, fullCount: 5, selectedCount: toolsEval.tools.length },
      },
      sessionCompaction: {
        beforeEstimatedTokens: sessionCompaction.beforeEstimatedTokens,
        afterEstimatedTokens: sessionCompaction.afterEstimatedTokens,
        droppedTurnCount: sessionCompaction.droppedTurnCount,
        retainedTurnCount: sessionCompaction.retainedTurnCount,
      },
    },
    scenarios: {
      batch_20_cold: await measureBatch(20, { duplicates: 2, localAutoResolved: 12, warmCache: false }),
      batch_100_cold: await measureBatch(100, { duplicates: 15, localAutoResolved: 60, warmCache: false }),
      batch_100_warm: await measureBatch(100, { duplicates: 15, localAutoResolved: 60, warmCache: true }),
      stress_820_cold: await measureBatch(820, { duplicates: 120, localAutoResolved: 500, warmCache: false }),
    },
  }

  await writeFile(path.join(pluginRoot, 'docs', 'token-optimization', 'benchmark.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(JSON.stringify(report, null, 2))
  store.close()
} finally {
  await rm(tempRoot, { recursive: true, force: true })
}
