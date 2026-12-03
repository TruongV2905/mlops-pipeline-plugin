import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { SCHEMA_VERSION, type JsonObject, type ToolDefinition, type ToolExecutionResult, type ToolInvocation } from './contracts.js'
import { ApprovalGate, hashApprovalConfig } from '../guardrails/approval_gate.js'
import { filterNonEmptyEnv, loadEnvFile, resolveEnvPaths } from './env-file.js'
import { GuardrailError, PluginError } from './errors.js'
import { validateSchema } from './schema-validator.js'
import { PythonRunner, type PythonToolRequest } from './python-runner.js'
import { resolveTokenManagementConfig, WorkspaceRegistry } from './workspace.js'
import { EventBus } from './events.js'
import { StateStore } from './state-store.js'
import { TOOL_DEFINITIONS } from './tool-catalog.js'
import { redact, redactText } from './redaction.js'
import { estimateImageTokens, estimateJsonTokens, paginateArtifactPayload, type TokenManagementServices } from './token-management/index.js'

const VISION_PROMPT_VERSION = 'vision-triage-v2'

export class ToolRegistry {
  private readonly definitions = new Map<string, ToolDefinition>()

  constructor(
    private readonly workspaces: WorkspaceRegistry,
    private readonly runner: PythonRunner,
    private readonly approvals: ApprovalGate,
    private readonly events: EventBus,
    private readonly store: StateStore,
    definitions: readonly ToolDefinition[] = TOOL_DEFINITIONS,
    private readonly tokenManagement?: TokenManagementServices,
  ) {
    for (const definition of definitions) {
      if (this.definitions.has(definition.name)) throw new PluginError('DUPLICATE_TOOL', `Duplicate tool ${definition.name}`)
      this.definitions.set(definition.name, definition)
    }
  }

  list(): ToolDefinition[] { return [...this.definitions.values()].map((item) => structuredClone(item)) }
  get(name: string): ToolDefinition | undefined {
    const found = this.definitions.get(name)
    return found ? structuredClone(found) : undefined
  }

  async execute(invocation: ToolInvocation, hooks: { onAuthorized?: () => void } = {}): Promise<ToolExecutionResult> {
    const identity = { workspaceId: invocation.workspaceId, runId: invocation.runId, traceId: invocation.traceId }
    try {
      const definition = this.definitions.get(invocation.tool)
      if (!definition) throw new GuardrailError('UNKNOWN_TOOL', `Tool ${invocation.tool} is not registered`)
      if (!definition.allowedAgents.includes(invocation.agent)) {
        throw new GuardrailError('AGENT_PERMISSION_DENIED', `${invocation.agent} cannot call ${definition.name}`)
      }
      validateSchema(definition.inputSchema, invocation.input)
      const workspace = await this.workspaces.resolve(invocation.workspaceId)
      this.store.upsertWorkspace(workspace.id, workspace.root, workspace.config)
      const input = structuredClone(invocation.input)
      const approvalInput = structuredClone(input)
      await this.guardInputPaths(definition, invocation.workspaceId, input)
      await this.enforceToolPreconditions(definition, invocation, workspace, input)

      const approvalAction = definition.name === 'start_training' && Number(input.attempt) > 0
        ? 'retry-training'
        : definition.approvalPolicy
      if (approvalAction !== 'never') {
        this.approvals.consume(invocation.approvalId, {
          workspaceId: invocation.workspaceId,
          runId: invocation.runId,
          action: approvalAction,
          configHash: hashApprovalConfig(approvalInput),
        })
      }
      hooks.onAuthorized?.()

      if (definition.script === '@core') return this.executeCore(definition, invocation, identity, workspace)
      const envPath = await this.workspaces.guard(invocation.workspaceId, '.env', 'read')
      const workspaceEnv = resolveEnvPaths(filterNonEmptyEnv(await loadEnvFile(envPath.absolutePath)), workspace.root)
      const runtimeEnvironment = await preparePythonRuntimeEnvironment(workspace.root, workspaceEnv)
      const executableOverride = workspaceEnv.PYTHON_EXECUTABLE
      const tmConfig = resolveTokenManagementConfig(workspace.config)

      let visionReservationId: string | undefined
      let visionCacheKeyInput: {
        workspaceId: string
        imageSha256: string
        model: string
        promptVersion: string
        policyHash: string
        preprocessingVersion: string
      } | undefined
      let visionBatchContext: {
        orderedPaths: string[]
        cachedByIndex: Map<number, JsonObject>
        uncachedIndices: number[]
        policyHash: string
        preprocessingVersion: string
      } | undefined
      let visionModel = workspaceEnv.GEMINI_MODEL || process.env.GEMINI_MODEL || tmConfig.routing.lightweightModel || tmConfig.routing.primaryModel || 'unconfigured'

      if (definition.name === 'vision_triage') {
        const isSingleMode = typeof input.imagePath === 'string' && input.imagePath.length > 0
        if (!isSingleMode && !Array.isArray(input.imagePaths) && typeof input.sourceDir !== 'string') {
          throw new PluginError('INVALID_INPUT', 'vision_triage requires imagePath, imagePaths, or sourceDir')
        }
        const provider = String(input.provider ?? 'manual')
        const policyHash = createHash('sha256').update(JSON.stringify({
          domain: workspace.config.domain,
          classes: workspace.config.classes,
          vision: tmConfig.vision,
        })).digest('hex')
        const preprocessingVersion = `dim=${tmConfig.vision.maxInferenceDim}:q=${tmConfig.vision.inferenceJpegQuality}:gate=${tmConfig.vision.localQualityGate}`

        if (isSingleMode && this.tokenManagement && (provider === 'gemini' || provider === 'auto')) {
          const started = Date.now()
          const imageSha256 = await sha256FileIfPresent(String(input.imagePath))
          if (imageSha256) {
            visionCacheKeyInput = {
              workspaceId: workspace.id,
              imageSha256,
              model: visionModel,
              promptVersion: VISION_PROMPT_VERSION,
              policyHash,
              preprocessingVersion,
            }
            if (tmConfig.vision.cacheEnabled) {
              const hit = this.tokenManagement.cache.lookup(visionCacheKeyInput, identity)
              if (hit) {
                this.events.emit('LLM_SKIPPED', identity, {
                  tool: definition.name,
                  reason: 'Exact version-aware vision cache hit',
                  imageSha256,
                })
                const cachedRouting = await this.routeCachedVisionImage(workspace, String(input.imagePath), hit.decision)
                const cachedData: JsonObject = {
                  tool: definition.name,
                  decision: hit.decision,
                  reason: hit.reason,
                  confidence: hit.confidence,
                  source: hit.source,
                  ...(hit.model ? { model: hit.model } : {}),
                  ...cachedRouting,
                  cacheHit: true,
                  durationMs: Date.now() - started,
                }
                const terminal = this.events.emit('TOOL_RESULT', identity, cachedData)
                return { terminal, events: [terminal], stderr: '', durationMs: Date.now() - started, exitCode: 0 }
              }
            }
          }

          const estimatedInputTokens = estimateJsonTokens(input.context) + estimateImageTokens(undefined, undefined, tmConfig.vision.maxInferenceDim) + 120
          const budget = this.tokenManagement.budget.reserve({
            workspaceId: workspace.id,
            runId: invocation.runId,
            traceId: invocation.traceId,
            agentRole: invocation.agent,
            estimatedInputTokens,
            estimatedOutputTokens: tmConfig.execution.maxOutputTokensPerCall,
          }, tmConfig)
          if (budget.decision === 'PAUSE') {
            throw new PluginError('TOKEN_BUDGET_PAUSED', budget.reason)
          }
          visionReservationId = budget.reservationId
          input.visionPolicy = buildVisionPolicyPayload(tmConfig, preprocessingVersion)
        } else if (!isSingleMode && this.tokenManagement && (provider === 'gemini' || provider === 'auto')) {
          const started = Date.now()
          const orderedPaths = await resolveVisionBatchPaths(input)
          const cachedByIndex = new Map<number, JsonObject>()
          const uncachedIndices: number[] = []
          const uncachedPaths: string[] = []

          for (let index = 0; index < orderedPaths.length; index += 1) {
            const filePath = orderedPaths[index]!
            const imageSha256 = await sha256FileIfPresent(filePath)
            if (imageSha256 && tmConfig.vision.cacheEnabled) {
              const hit = this.tokenManagement.cache.lookup({
                workspaceId: workspace.id,
                imageSha256,
                model: visionModel,
                promptVersion: VISION_PROMPT_VERSION,
                policyHash,
                preprocessingVersion,
              }, identity)
              if (hit) {
                this.events.emit('LLM_SKIPPED', identity, {
                  tool: definition.name,
                  reason: 'Exact version-aware vision cache hit',
                  imageSha256,
                })
                const cachedRouting = await this.routeCachedVisionImage(workspace, filePath, hit.decision)
                cachedByIndex.set(index, {
                  decision: hit.decision,
                  reason: hit.reason,
                  confidence: hit.confidence,
                  source: hit.source,
                  ...(hit.model ? { model: hit.model } : {}),
                  ...cachedRouting,
                  cacheHit: true,
                  imagePath: filePath,
                  imageSha256,
                })
                continue
              }
            }
            uncachedIndices.push(index)
            uncachedPaths.push(filePath)
          }

          if (uncachedPaths.length === 0) {
            const batchPayload = buildMergedVisionBatchPayload(orderedPaths, cachedByIndex, [], [], Date.now() - started, 0)
            const syntheticResult: ToolExecutionResult = {
              terminal: {
                schemaVersion: SCHEMA_VERSION,
                type: 'TOOL_RESULT',
                ...identity,
                timestamp: new Date().toISOString(),
                data: batchPayload,
              },
              events: [],
              stderr: '',
              durationMs: Date.now() - started,
              exitCode: 0,
            }
            this.persistToolOutcome(definition, invocation, syntheticResult)
            const terminal = this.events.ingest(syntheticResult.terminal)
            return { ...syntheticResult, events: [terminal], terminal }
          }

          const perImageInput = estimateJsonTokens(input.context) + estimateImageTokens(undefined, undefined, tmConfig.vision.maxInferenceDim) + 120
          const budget = this.tokenManagement.budget.reserve({
            workspaceId: workspace.id,
            runId: invocation.runId,
            traceId: invocation.traceId,
            agentRole: invocation.agent,
            estimatedInputTokens: perImageInput * uncachedPaths.length,
            estimatedOutputTokens: tmConfig.execution.maxOutputTokensPerCall * uncachedPaths.length,
          }, tmConfig)
          if (budget.decision === 'PAUSE') {
            throw new PluginError('TOKEN_BUDGET_PAUSED', budget.reason)
          }
          visionReservationId = budget.reservationId
          visionBatchContext = {
            orderedPaths,
            cachedByIndex,
            uncachedIndices,
            policyHash,
            preprocessingVersion,
          }
          input.imagePaths = uncachedPaths
          delete input.sourceDir
          input.visionPolicy = buildVisionPolicyPayload(tmConfig, preprocessingVersion)
        }
      }

      const request: PythonToolRequest = {
        schemaVersion: SCHEMA_VERSION,
        type: 'TOOL_REQUEST',
        tool: definition.name,
        ...identity,
        timestamp: new Date().toISOString(),
        data: {
          action: definition.action,
          workspaceRoot: workspace.root,
          workspaceConfig: workspace.config as unknown as JsonObject,
          ...input,
        },
      }
      const streamedEvents: ToolExecutionResult['events'] = []
      let result: ToolExecutionResult
      try {
        result = await this.runner.run(
          definition.script,
          request,
          definition.timeoutMs,
          invocation.signal,
          (event) => {
            if (event.type !== 'TOOL_RESULT' && event.type !== 'TOOL_ERROR') streamedEvents.push(this.events.ingest(event))
          },
          {
            environment: runtimeEnvironment,
            ...(executableOverride ? { executable: executableOverride } : {}),
          },
        )
      } catch (error) {
        this.tokenManagement?.budget.release(visionReservationId)
        throw error
      }

      if (definition.name === 'vision_triage' && this.tokenManagement) {
        if (visionBatchContext) {
          this.reconcileVisionBatchResult(
            invocation,
            result,
            visionReservationId,
            visionModel,
            visionBatchContext,
            tmConfig.vision.cacheEnabled,
            tmConfig.vision.cacheTtlSeconds,
          )
        } else {
          this.reconcileVisionResult(invocation, result, visionReservationId, visionModel, visionCacheKeyInput, tmConfig.vision.cacheEnabled, tmConfig.vision.cacheTtlSeconds)
        }
      }
      this.persistToolOutcome(definition, invocation, result)
      const terminal = this.events.ingest(result.terminal)
      return { ...result, events: [...streamedEvents, terminal], terminal }
    } catch (error) {
      const normalized = error instanceof PluginError ? error : new PluginError('TOOL_EXECUTION_FAILED', error instanceof Error ? error.message : String(error))
      const type = normalized.code.startsWith('APPROVAL_') ? 'APPROVAL_REQUIRED' : 'GUARDRAIL_BLOCKED'
      this.events.emit(type, identity, { tool: invocation.tool, code: normalized.code, message: redactText(normalized.message) })
      throw normalized
    }
  }

  private async routeCachedVisionImage(
    workspace: Awaited<ReturnType<WorkspaceRegistry['resolve']>>,
    imagePath: string,
    decision: 'KEPT' | 'REJECTED',
  ): Promise<JsonObject> {
    if (decision !== 'REJECTED') return {}
    try {
      const info = await stat(imagePath)
      if (!info.isFile()) return {}
    } catch {
      return {}
    }
    const resolvedImage = path.resolve(imagePath)
    const imagesRoot = workspace.config.paths.images
    const processedDir = (await this.workspaces.guard(workspace.id, path.join(imagesRoot, 'processed'), 'read')).absolutePath
    const rejectedDir = (await this.workspaces.guard(workspace.id, path.join(imagesRoot, 'rejected'), 'write')).absolutePath
    const borderlineDir = (await this.workspaces.guard(workspace.id, path.join(imagesRoot, 'borderline'), 'read')).absolutePath
    if (isWithinDir(resolvedImage, rejectedDir)) {
      return { routedPath: resolvedImage, routedAction: 'already_in_rejected' }
    }
    await mkdir(rejectedDir, { recursive: true })
    const target = (await this.workspaces.guard(workspace.id, path.join(imagesRoot, 'rejected', path.basename(resolvedImage)), 'write')).absolutePath
    if (isWithinDir(resolvedImage, processedDir) || isWithinDir(resolvedImage, borderlineDir)) {
      try {
        await rename(resolvedImage, target)
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'EXDEV') throw error
        await copyFile(resolvedImage, target)
        await unlink(resolvedImage)
      }
      return { routedPath: target, routedAction: 'moved' }
    }
    await copyFile(resolvedImage, target)
    return { routedPath: target, routedAction: 'copied' }
  }

  private async enforceToolPreconditions(
    definition: ToolDefinition,
    invocation: ToolInvocation,
    workspace: Awaited<ReturnType<WorkspaceRegistry['resolve']>>,
    input: JsonObject,
  ): Promise<void> {
    if (definition.name === 'start_training') {
      const datasetPath = input.datasetPath
      if (typeof datasetPath !== 'string') throw new GuardrailError('DATASET_PATH_INVALID', 'Training dataset path is invalid')
      const golden = (await this.workspaces.guard(invocation.workspaceId, workspace.config.paths.goldenTestSet, 'read')).absolutePath
      const relativeToGolden = path.relative(golden, datasetPath)
      if (relativeToGolden === '' || (!relativeToGolden.startsWith('..') && !path.isAbsolute(relativeToGolden))) {
        throw new GuardrailError('GOLDEN_SET_TRAINING_FORBIDDEN', 'Golden Test Set cannot be used as a training dataset')
      }
      const audit = this.store.listEvents(invocation.workspaceId, invocation.runId)
        .filter((event) => event.type === 'TOOL_RESULT' && event.data.tool === 'audit_dataset' && event.data.passed === true)
        .at(-1)
      if (!audit || typeof audit.data.dataYaml !== 'string') throw new GuardrailError('AUDIT_EVIDENCE_REQUIRED', 'A passing audit for this run is required before training')
      const auditedRoot = path.dirname(audit.data.dataYaml)
      if (path.resolve(datasetPath) !== path.resolve(audit.data.dataYaml) && path.resolve(datasetPath) !== path.resolve(auditedRoot)) {
        throw new GuardrailError('AUDIT_DATASET_MISMATCH', 'Training dataset does not match the passing audit artifact')
      }
    }
    if (definition.name === 'compare_models') {
      const baseline = this.store.getEvaluation(invocation.workspaceId, invocation.runId, 'baseline')
      const candidate = this.store.getEvaluation(invocation.workspaceId, invocation.runId, 'candidate')
      if (!baseline) throw new GuardrailError('BASELINE_MISSING', 'Persisted baseline evaluation is required')
      if (!candidate) throw new GuardrailError('CANDIDATE_MISSING', 'Persisted candidate evaluation is required')
      input.baseline = baseline
      input.candidate = candidate
    }
    if (definition.name === 'generate_report') {
      const comparison = this.store.listEvents(invocation.workspaceId, invocation.runId)
        .filter((event) => event.type === 'TOOL_RESULT' && event.data.tool === 'compare_models').at(-1)
      const candidate = this.store.getEvaluation(invocation.workspaceId, invocation.runId, 'candidate')
      if (!comparison || !candidate) throw new GuardrailError('REPORT_EVIDENCE_REQUIRED', 'Persisted comparison and candidate evaluation are required')
      input.comparison = comparison.data
      input.evaluation = candidate
    }
  }

  private persistToolOutcome(definition: ToolDefinition, invocation: ToolInvocation, result: ToolExecutionResult): void {
    const terminal = result.terminal
    terminal.data.tool = definition.name
    terminal.data.durationMs = result.durationMs
    if (terminal.type !== 'TOOL_RESULT') return
    if (definition.name === 'scan_images' && Array.isArray(terminal.data.images)) {
      const newImages: JsonObject[] = []
      const duplicates: string[] = []
      for (const value of terminal.data.images) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        const item = value as JsonObject
        if (typeof item.sha256 !== 'string' || typeof item.path !== 'string') continue
        const inserted = this.store.insertManifest(invocation.workspaceId, 'local', typeof item.sourceId === 'string' ? item.sourceId : '', item.sha256, item.path)
        if (inserted) newImages.push(item)
        else duplicates.push(item.sha256)
      }
      terminal.data.newImages = newImages
      terminal.data.duplicateSha256 = duplicates
    }
    if (definition.name === 'eval_golden_set' && typeof terminal.data.goldenChecksum === 'string') {
      if (terminal.data.modelRole === 'both') {
        const baseline = isJsonObject(terminal.data.baseline) ? terminal.data.baseline : undefined
        const candidate = isJsonObject(terminal.data.candidate) ? terminal.data.candidate : undefined
        if (baseline && isJsonObject(baseline.metrics)) {
          this.store.saveEvaluation(invocation.workspaceId, invocation.runId, 'baseline', terminal.data.goldenChecksum, baseline.metrics)
        }
        if (candidate && isJsonObject(candidate.metrics)) {
          this.store.saveEvaluation(invocation.workspaceId, invocation.runId, 'candidate', terminal.data.goldenChecksum, candidate.metrics)
        }
      } else if (typeof terminal.data.modelRole === 'string' && isJsonObject(terminal.data.metrics)) {
        this.store.saveEvaluation(invocation.workspaceId, invocation.runId, terminal.data.modelRole, terminal.data.goldenChecksum, terminal.data.metrics)
      }
    }
    const artifactRef = `art_${randomUUID()}`
    this.store.saveToolArtifact(artifactRef, invocation.workspaceId, invocation.runId, definition.name, redact(terminal.data) as JsonObject)
    terminal.data.artifactRef = artifactRef
    const run = this.store.getRun(invocation.workspaceId, invocation.runId)
    if (!run) return
    const artifactFields = ['processedPath', 'exportPath', 'dataYaml', 'candidatePath', 'jsonPath', 'markdownPath'] as const
    for (const field of artifactFields) {
      const artifactPath = terminal.data[field]
      if (typeof artifactPath !== 'string' || run.artifacts.some((item) => item.path === artifactPath)) continue
      run.artifacts.push({ kind: `${definition.name}:${field}`, path: artifactPath })
    }
    run.updatedAt = new Date().toISOString()
    this.store.saveRun(run)
  }

  private async guardInputPaths(definition: ToolDefinition, workspaceId: string, input: JsonObject): Promise<void> {
    for (const field of definition.pathFields ?? []) {
      const value = input[field]
      if (value === undefined) continue
      const operation = definition.mutation && /destination/i.test(field) ? 'write' : 'read'
      if (typeof value === 'string') {
        input[field] = (await this.workspaces.guard(workspaceId, value, operation)).absolutePath
      } else if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
        input[field] = await Promise.all(value.map(async (item) => (await this.workspaces.guard(workspaceId, item, operation)).absolutePath))
      } else {
        throw new GuardrailError('INVALID_PATH', `${field} must contain a path or path array`)
      }
    }
  }

  private executeCore(
    definition: ToolDefinition,
    invocation: ToolInvocation,
    identity: { workspaceId: string; runId: string; traceId: string },
    workspace: Awaited<ReturnType<WorkspaceRegistry['resolve']>>,
  ): ToolExecutionResult {
    const started = Date.now()
    if (definition.action === 'query_run_stats') {
      const limit = typeof invocation.input.limit === 'number' ? invocation.input.limit : 100
      const includeEvents = invocation.input.includeEvents === true
      const scope = invocation.input.scope === 'workspace' ? 'workspace' : 'run'
      const runEvents = this.store.listEvents(invocation.workspaceId, invocation.runId)
      const tmConfig = resolveTokenManagementConfig(workspace.config)
      const usage = this.tokenManagement
        ? this.tokenManagement.usage.summarize(invocation.workspaceId, scope === 'run' ? invocation.runId : undefined)
        : {
            workspaceId: invocation.workspaceId,
            ...(scope === 'run' ? { runId: invocation.runId } : {}),
            totalRequests: 0,
            actualRequests: 0,
            estimatedRequests: 0,
            unknownRequests: 0,
            coveragePct: 100,
            actualInputTokens: 0,
            actualOutputTokens: 0,
            actualCachedInputTokens: 0,
            actualReasoningTokens: 0,
            actualTotalTokens: 0,
            estimatedTotalTokens: 0,
            byAgent: {},
            byProvider: {},
            byModel: {},
          }
      const extraBudgetGrants = this.store.sumBudgetGrants(invocation.workspaceId, invocation.runId)
      const activeReservations = this.store.sumActiveBudgetReservations(invocation.workspaceId, invocation.runId)
      const effectiveHardLimit = tmConfig.run.hardLimit + extraBudgetGrants
      const usedTokens = usage.actualTotalTokens + usage.estimatedTotalTokens
      const remainingTokens = Math.max(0, effectiveHardLimit - usedTokens)
      const utilizationPct = effectiveHardLimit > 0
        ? Math.min(100, Math.round((usedTokens / effectiveHardLimit) * 10000) / 100)
        : 0
      const budgetStatus = usedTokens >= effectiveHardLimit
        ? 'EXCEEDED'
        : usedTokens >= tmConfig.run.softLimit
          ? 'WARNING'
          : 'OK'
      const skippedEvents = runEvents.filter((event) => event.type === 'LLM_SKIPPED')
      let visionCacheHits = 0
      let localGateSkips = 0
      for (const event of skippedEvents) {
        const reason = typeof event.data.reason === 'string' ? event.data.reason : ''
        if (event.data.tool === 'vision_triage' && /cache/i.test(reason)) {
          visionCacheHits += 1
        } else if (event.data.tool === 'vision_triage' && /(local_rule|manual)/i.test(reason)) {
          localGateSkips += 1
        }
      }
      const deterministicSkips = Math.max(0, skippedEvents.length - visionCacheHits - localGateSkips)
      const totalDecisionUnits = skippedEvents.length + usage.totalRequests
      const llmAvoidanceRatePct = totalDecisionUnits > 0
        ? Math.round((skippedEvents.length / totalDecisionUnits) * 10000) / 100
        : 0

      const data: JsonObject = {
        tool: definition.name,
        source: 'sqlite-readonly',
        scope,
        runs: this.store.listRuns(invocation.workspaceId, limit) as unknown as JsonObject['runs'],
        tokenUsage: usage as unknown as JsonObject,
        budget: {
          mode: tmConfig.mode,
          softLimit: tmConfig.run.softLimit,
          hardLimit: tmConfig.run.hardLimit,
          extraBudgetGrants,
          effectiveHardLimit,
          activeReservations,
          usedTokens,
          remainingTokens,
          utilizationPct,
          status: budgetStatus,
        },
        optimization: {
          llmSkippedCount: skippedEvents.length,
          visionCacheHits,
          localGateSkips,
          deterministicSkips,
          cachedInputTokens: usage.actualCachedInputTokens,
          llmAvoidanceRatePct,
        },
        ...(includeEvents ? { events: runEvents as unknown as JsonObject['events'] } : {}),
      }
      const artifactRef = `art_${randomUUID()}`
      this.store.saveToolArtifact(artifactRef, invocation.workspaceId, invocation.runId, definition.name, redact(data) as JsonObject)
      const terminal = this.events.emit('TOOL_RESULT', identity, { ...data, artifactRef, durationMs: Date.now() - started })
      return { terminal, events: [terminal], stderr: '', durationMs: Date.now() - started, exitCode: 0 }
    }
    if (definition.action === 'read_tool_artifact') {
      const artifactRef = String(invocation.input.artifactRef)
      const artifact = this.store.getToolArtifact(invocation.workspaceId, artifactRef)
      if (!artifact) throw new GuardrailError('ARTIFACT_NOT_FOUND', `Artifact ${artifactRef} was not found in workspace ${invocation.workspaceId}`)
      const offset = typeof invocation.input.offset === 'number' ? invocation.input.offset : 0
      const limit = typeof invocation.input.limit === 'number' ? invocation.input.limit : 20
      const page = paginateArtifactPayload(artifact.payload, offset, limit)
      const terminal = this.events.emit('TOOL_RESULT', identity, {
        tool: definition.name,
        source: 'sqlite-readonly',
        artifactRef: artifact.artifactRef,
        originTool: artifact.tool,
        originRunId: artifact.runId,
        ...page,
        durationMs: Date.now() - started,
      })
      return { terminal, events: [terminal], stderr: '', durationMs: Date.now() - started, exitCode: 0 }
    }
    throw new PluginError('UNKNOWN_CORE_ACTION', definition.action)
  }

  private reconcileVisionResult(
    invocation: ToolInvocation,
    result: ToolExecutionResult,
    reservationId: string | undefined,
    fallbackModel: string,
    cacheKeyInput: {
      workspaceId: string
      imageSha256: string
      model: string
      promptVersion: string
      policyHash: string
      preprocessingVersion: string
    } | undefined,
    cacheEnabled: boolean,
    cacheTtlSeconds: number,
  ): void {
    if (!this.tokenManagement) return
    const data = result.terminal.data
    const source = typeof data.source === 'string' ? data.source : 'unknown'
    if (result.terminal.type === 'TOOL_ERROR') {
      this.tokenManagement.budget.release(reservationId)
      return
    }
    if (source === 'local_rule' || source === 'manual') {
      this.tokenManagement.budget.release(reservationId)
      this.events.emit('LLM_SKIPPED', {
        workspaceId: invocation.workspaceId,
        runId: invocation.runId,
        traceId: invocation.traceId,
      }, {
        tool: 'vision_triage',
        reason: `Resolved via ${source} without calling Gemini`,
      })
    } else if (source === 'gemini') {
      const usageObj = isJsonObject(data.usage) ? data.usage : undefined
      const inputTokens = typeof usageObj?.inputTokens === 'number' ? usageObj.inputTokens : null
      const outputTokens = typeof usageObj?.outputTokens === 'number' ? usageObj.outputTokens : null
      const cachedInputTokens = typeof usageObj?.cachedInputTokens === 'number' ? usageObj.cachedInputTokens : null
      const reasoningTokens = typeof usageObj?.reasoningTokens === 'number' ? usageObj.reasoningTokens : null
      const totalTokens = typeof usageObj?.totalTokens === 'number'
        ? usageObj.totalTokens
        : (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null)
      const usageSource = totalTokens !== null ? 'provider' : 'unknown'
      this.tokenManagement.usage.record({
        requestId: typeof data.requestId === 'string' ? data.requestId : `${invocation.traceId}_${randomUUID()}`,
        workspaceId: invocation.workspaceId,
        runId: invocation.runId,
        traceId: invocation.traceId,
        agentRole: invocation.agent,
        provider: 'gemini',
        model: typeof data.model === 'string' ? data.model : fallbackModel,
        inputTokens,
        outputTokens,
        cachedInputTokens,
        reasoningTokens,
        totalTokens,
        usageSource,
        durationMs: result.durationMs,
      })
      this.tokenManagement.budget.settle(reservationId, totalTokens)
    } else {
      this.tokenManagement.budget.release(reservationId)
    }

    if (cacheEnabled && cacheKeyInput && (source === 'gemini' || source === 'local_rule') && typeof data.decision === 'string') {
      this.tokenManagement.cache.storeDecision(cacheKeyInput, {
        decision: data.decision,
        reason: typeof data.reason === 'string' ? data.reason : '',
        confidence: typeof data.confidence === 'number' ? data.confidence : null,
        source,
        ttlSeconds: cacheTtlSeconds,
      })
    }
  }

  private reconcileVisionBatchResult(
    invocation: ToolInvocation,
    result: ToolExecutionResult,
    reservationId: string | undefined,
    fallbackModel: string,
    batchContext: {
      orderedPaths: string[]
      cachedByIndex: Map<number, JsonObject>
      uncachedIndices: number[]
      policyHash: string
      preprocessingVersion: string
    },
    cacheEnabled: boolean,
    cacheTtlSeconds: number,
  ): void {
    if (!this.tokenManagement) return
    if (result.terminal.type === 'TOOL_ERROR') {
      this.tokenManagement.budget.release(reservationId)
      return
    }
    const data = result.terminal.data
    const rawResults = Array.isArray(data.results) ? data.results : []
    const rawFailures = Array.isArray(data.failures) ? data.failures : []
    let geminiCalls = 0
    let geminiKnownTotal = 0
    let anyUnknownGeminiUsage = false
    let localSkipped = 0

    for (const entry of rawResults) {
      if (!isJsonObject(entry)) continue
      const source = typeof entry.source === 'string' ? entry.source : 'unknown'
      if (source === 'local_rule' || source === 'manual') {
        localSkipped += 1
      } else if (source === 'gemini') {
        geminiCalls += 1
        const usageObj = isJsonObject(entry.usage) ? entry.usage : undefined
        const inputTokens = typeof usageObj?.inputTokens === 'number' ? usageObj.inputTokens : null
        const outputTokens = typeof usageObj?.outputTokens === 'number' ? usageObj.outputTokens : null
        const cachedInputTokens = typeof usageObj?.cachedInputTokens === 'number' ? usageObj.cachedInputTokens : null
        const reasoningTokens = typeof usageObj?.reasoningTokens === 'number' ? usageObj.reasoningTokens : null
        const totalTokens = typeof usageObj?.totalTokens === 'number'
          ? usageObj.totalTokens
          : (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null)
        const usageSource = totalTokens !== null ? 'provider' : 'unknown'
        if (totalTokens === null) anyUnknownGeminiUsage = true
        else geminiKnownTotal += totalTokens
        this.tokenManagement.usage.record({
          requestId: typeof entry.requestId === 'string' ? entry.requestId : `${invocation.traceId}_${randomUUID()}`,
          workspaceId: invocation.workspaceId,
          runId: invocation.runId,
          traceId: invocation.traceId,
          agentRole: invocation.agent,
          provider: 'gemini',
          model: typeof entry.model === 'string' ? entry.model : fallbackModel,
          inputTokens,
          outputTokens,
          cachedInputTokens,
          reasoningTokens,
          totalTokens,
          usageSource,
          durationMs: result.durationMs,
        })
      }

      if (cacheEnabled && typeof entry.imageSha256 === 'string' && (source === 'gemini' || source === 'local_rule') && typeof entry.decision === 'string') {
        this.tokenManagement.cache.storeDecision({
          workspaceId: invocation.workspaceId,
          imageSha256: entry.imageSha256,
          model: fallbackModel,
          promptVersion: VISION_PROMPT_VERSION,
          policyHash: batchContext.policyHash,
          preprocessingVersion: batchContext.preprocessingVersion,
        }, {
          decision: entry.decision,
          reason: typeof entry.reason === 'string' ? entry.reason : '',
          confidence: typeof entry.confidence === 'number' ? entry.confidence : null,
          source,
          ttlSeconds: cacheTtlSeconds,
        })
      }
    }

    if (localSkipped > 0) {
      this.events.emit('LLM_SKIPPED', {
        workspaceId: invocation.workspaceId,
        runId: invocation.runId,
        traceId: invocation.traceId,
      }, {
        tool: 'vision_triage',
        reason: `Resolved ${localSkipped} batch images locally without calling Gemini`,
      })
    }

    if (geminiCalls === 0) {
      this.tokenManagement.budget.release(reservationId)
    } else {
      this.tokenManagement.budget.settle(reservationId, anyUnknownGeminiUsage ? null : geminiKnownTotal)
    }

    const mappedFailures: JsonObject[] = rawFailures.map((item) => {
      if (!isJsonObject(item)) return { message: String(item) }
      const localIndex = typeof item.index === 'number' ? item.index : undefined
      const originalIndex = localIndex !== undefined ? batchContext.uncachedIndices[localIndex] : undefined
      return originalIndex !== undefined ? { ...item, index: originalIndex } : item
    })
    result.terminal.data = buildMergedVisionBatchPayload(
      batchContext.orderedPaths,
      batchContext.cachedByIndex,
      batchContext.uncachedIndices.map((originalIndex, pos) => ({
        originalIndex,
        value: isJsonObject(rawResults[pos]) ? (rawResults[pos] as JsonObject) : null,
      })),
      mappedFailures,
      result.durationMs,
      typeof data.concurrency === 'number' ? data.concurrency : 0,
    )
  }
}

async function preparePythonRuntimeEnvironment(workspaceRoot: string, workspaceEnv: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const tempDir = path.join(workspaceRoot, '.runtime', 'tmp')
  const matplotlibDir = path.join(workspaceRoot, '.runtime', 'matplotlib')
  const ultralyticsDir = path.join(workspaceRoot, '.runtime', 'ultralytics')
  await Promise.all([
    mkdir(tempDir, { recursive: true }),
    mkdir(matplotlibDir, { recursive: true }),
    mkdir(ultralyticsDir, { recursive: true }),
  ])
  return {
    ...workspaceEnv,
    TEMP: tempDir,
    TMP: tempDir,
    TMPDIR: tempDir,
    MPLCONFIGDIR: matplotlibDir,
    YOLO_CONFIG_DIR: ultralyticsDir,
    MLOPS_SERIAL_DATASET_SCAN: '1',
  }
}

function buildVisionPolicyPayload(
  tmConfig: ReturnType<typeof resolveTokenManagementConfig>,
  preprocessingVersion: string,
): JsonObject {
  return {
    localQualityGate: tmConfig.vision.localQualityGate,
    maxInferenceDim: tmConfig.vision.maxInferenceDim,
    inferenceJpegQuality: tmConfig.vision.inferenceJpegQuality,
    blurRejectThreshold: tmConfig.vision.blurRejectThreshold,
    blurUncertainThreshold: tmConfig.vision.blurUncertainThreshold,
    nearDuplicateHammingThreshold: tmConfig.vision.nearDuplicateHammingThreshold,
    uncertainAction: tmConfig.vision.uncertainAction,
    maxOutputTokens: tmConfig.execution.maxOutputTokensPerCall,
    promptVersion: VISION_PROMPT_VERSION,
    preprocessingVersion,
  }
}

const VISION_BATCH_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.heic', '.heif'])

async function resolveVisionBatchPaths(input: JsonObject): Promise<string[]> {
  if (Array.isArray(input.imagePaths)) {
    return input.imagePaths.map((item) => String(item))
  }
  if (typeof input.sourceDir === 'string' && input.sourceDir.length > 0) {
    const collected: string[] = []
    const walk = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) await walk(full)
        else if (entry.isFile() && VISION_BATCH_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          collected.push(full)
        }
      }
    }
    await walk(input.sourceDir)
    return collected.sort((left, right) => left.localeCompare(right))
  }
  return []
}

function buildMergedVisionBatchPayload(
  orderedPaths: string[],
  cachedByIndex: Map<number, JsonObject>,
  uncachedResults: Array<{ originalIndex: number; value: JsonObject | null }>,
  failures: JsonObject[],
  durationMs: number,
  concurrency: number,
): JsonObject {
  const merged: Array<JsonObject | null> = new Array(orderedPaths.length).fill(null)
  for (const [idx, value] of cachedByIndex) merged[idx] = value
  for (const item of uncachedResults) merged[item.originalIndex] = item.value

  const keptPaths: string[] = []
  const rejectedPaths: string[] = []
  const borderlinePaths: string[] = []
  let cacheHitCount = 0
  let llmSkippedCount = 0

  for (const item of merged) {
    if (!item) continue
    const decision = typeof item.decision === 'string' ? item.decision : undefined
    const targetPath = typeof item.routedPath === 'string'
      ? item.routedPath
      : (typeof item.imagePath === 'string' ? item.imagePath : undefined)
    if (decision === 'KEPT' && targetPath) keptPaths.push(targetPath)
    else if (decision === 'REJECTED' && targetPath) rejectedPaths.push(targetPath)
    else if (decision === 'BORDERLINE' && targetPath) borderlinePaths.push(targetPath)
    if (item.cacheHit === true) cacheHitCount += 1
    if (item.cacheHit === true || item.source === 'local_rule' || item.source === 'manual') llmSkippedCount += 1
  }

  return {
    mode: 'batch',
    totalCount: orderedPaths.length,
    keptCount: keptPaths.length,
    rejectedCount: rejectedPaths.length,
    borderlineCount: borderlinePaths.length,
    errorCount: failures.length,
    cacheHitCount,
    llmSkippedCount,
    complete: failures.length === 0,
    concurrency,
    durationMs,
    keptPaths,
    rejectedPaths,
    borderlinePaths,
    results: merged,
    failures,
  }
}

function isWithinDir(candidate: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

async function sha256FileIfPresent(filePath: string): Promise<string | undefined> {
  try {
    const content = await readFile(filePath)
    return createHash('sha256').update(content).digest('hex')
  } catch {
    return undefined
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
