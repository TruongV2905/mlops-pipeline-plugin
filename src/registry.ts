import path from 'node:path'
import { SCHEMA_VERSION, type JsonObject, type ToolDefinition, type ToolExecutionResult, type ToolInvocation } from './contracts.js'
import { ApprovalGate, hashApprovalConfig } from '../guardrails/approval_gate.js'
import { filterNonEmptyEnv, loadEnvFile, resolveEnvPaths } from './env-file.js'
import { GuardrailError, PluginError } from './errors.js'
import { validateSchema } from './schema-validator.js'
import { PythonRunner, type PythonToolRequest } from './python-runner.js'
import { WorkspaceRegistry } from './workspace.js'
import { EventBus } from './events.js'
import { StateStore } from './state-store.js'
import { TOOL_DEFINITIONS } from './tool-catalog.js'
import { redactText } from './redaction.js'

export class ToolRegistry {
  private readonly definitions = new Map<string, ToolDefinition>()

  constructor(
    private readonly workspaces: WorkspaceRegistry,
    private readonly runner: PythonRunner,
    private readonly approvals: ApprovalGate,
    private readonly events: EventBus,
    private readonly store: StateStore,
    definitions: readonly ToolDefinition[] = TOOL_DEFINITIONS,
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

      if (definition.script === '@core') return this.executeCore(definition, invocation, identity)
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
      const envPath = await this.workspaces.guard(invocation.workspaceId, '.env', 'read')
      const workspaceEnv = resolveEnvPaths(filterNonEmptyEnv(await loadEnvFile(envPath.absolutePath)), workspace.root)
      const executableOverride = workspaceEnv.PYTHON_EXECUTABLE
      const streamedEvents: ToolExecutionResult['events'] = []
      const result = await this.runner.run(
        definition.script,
        request,
        definition.timeoutMs,
        invocation.signal,
        (event) => {
          if (event.type !== 'TOOL_RESULT' && event.type !== 'TOOL_ERROR') streamedEvents.push(this.events.ingest(event))
        },
        {
          environment: workspaceEnv,
          ...(executableOverride ? { executable: executableOverride } : {}),
        },
      )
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
    if (definition.name === 'eval_golden_set' && typeof terminal.data.modelRole === 'string' && typeof terminal.data.goldenChecksum === 'string' && isJsonObject(terminal.data.metrics)) {
      this.store.saveEvaluation(invocation.workspaceId, invocation.runId, terminal.data.modelRole, terminal.data.goldenChecksum, terminal.data.metrics)
    }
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
      const operation = definition.mutation && /destination|dir/i.test(field) ? 'write' : 'read'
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
  ): ToolExecutionResult {
    if (definition.action !== 'query_run_stats') throw new PluginError('UNKNOWN_CORE_ACTION', definition.action)
    const started = Date.now()
    const limit = typeof invocation.input.limit === 'number' ? invocation.input.limit : 100
    const includeEvents = invocation.input.includeEvents === true
    const data: JsonObject = {
      tool: definition.name,
      source: 'sqlite-readonly',
      runs: this.store.listRuns(invocation.workspaceId, limit) as unknown as JsonObject['runs'],
      ...(includeEvents ? { events: this.store.listEvents(invocation.workspaceId, invocation.runId) as unknown as JsonObject['events'] } : {}),
    }
    const terminal = this.events.emit('TOOL_RESULT', identity, { ...data, durationMs: Date.now() - started })
    return { terminal, events: [terminal], stderr: '', durationMs: Date.now() - started, exitCode: 0 }
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
