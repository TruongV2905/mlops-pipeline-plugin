import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bootstrapPythonVirtualEnv,
  defaultBootstrapPath,
  getOnboardingStatus,
  listDiscoveredWorkspaces,
  loadBootstrapConfig,
  saveBootstrapWorkspaceRoot,
} from '../bootstrap.js'
import type { AgentId, JsonObject, JsonSchema, JsonValue, WorkspaceMode } from '../contracts.js'
import { GuardrailError, ValidationError } from '../errors.js'
import type { PluginCore, PluginConfig } from '../index.js'
import { createPluginCore } from '../index.js'
import { validateSchema } from '../schema-validator.js'
import { TOOL_DEFINITIONS } from '../tool-catalog.js'
import { compactToolOutput } from '../token-management/index.js'
import { initWorkspace, type InitWorkspaceOptions } from '../workspace.js'

interface DshToolExecution { signal?: AbortSignal }
interface DshToolsService {
  register(definition: {
    name: string
    description: string
    parameters: JsonSchema
    output: { schema: JsonSchema; render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }> }
    execute: (args: Record<string, unknown>, exec: DshToolExecution) => Promise<unknown>
  }): () => void
}
export interface DshContext {
  tools: DshToolsService
  effect?: (factory: () => void | (() => void) | Promise<() => void>) => void
}

export async function mountDshTools(ctx: DshContext, config: PluginConfig & { workspaceRoot: string }): Promise<PluginCore>
export async function mountDshTools(ctx: DshContext, config?: PluginConfig): Promise<PluginCore | undefined>
export async function mountDshTools(ctx: DshContext, config: PluginConfig = {}): Promise<PluginCore | undefined> {
  const pluginRoot = path.resolve(config.pluginRoot ?? fileURLToPath(new URL('../../..', import.meta.url)))
  const bootstrapPath = config.bootstrapPath ?? defaultBootstrapPath()
  const lockedWorkspaceRoot = nonEmpty(config.workspaceRoot) ?? nonEmpty(process.env.MLOPS_WORKSPACE_ROOT) ?? nonEmpty(process.env.WORKSPACE_ROOT)
  let activeWorkspaceRoot = lockedWorkspaceRoot ?? (await loadBootstrapConfig(bootstrapPath))?.workspaceRoot
  const runtimeAgentRole: AgentId = config.runtimeAgentRole
    ?? parseOptionalRole(nonEmpty(process.env.MLOPS_RUNTIME_AGENT_ROLE))
    ?? 'data-agent'

  let core: PluginCore | undefined
  const initCoreForRoot = async (root: string): Promise<PluginCore> => {
    await mkdir(path.resolve(root), { recursive: true })
    return createPluginCore({
      ...config,
      pluginRoot,
      workspaceRoot: root,
      ...(config.runtimeAgentRole ? { runtimeAgentRole: config.runtimeAgentRole } : {}),
    })
  }

  if (activeWorkspaceRoot) {
    core = await initCoreForRoot(activeWorkspaceRoot)
  }

  const disposers: Array<() => void> = []
  try {
    const definitions = core ? core.registry.list() : TOOL_DEFINITIONS.map((item) => structuredClone(item))
    const activeRole = core ? core.runtimeAgentRole : runtimeAgentRole

    for (const definition of definitions) {
      if (!definition.allowedAgents.includes(activeRole)) continue
      const isBootstrap = definition.scope === 'bootstrap'
      const parameters: JsonSchema = isBootstrap
        ? definition.inputSchema
        : {
            type: 'object',
            properties: {
              workspaceId: { type: 'string', minLength: 1, description: 'Registered workspace identifier' },
              runId: { type: 'string', minLength: 1, description: 'Existing run identifier' },
              approvalId: { type: 'string', minLength: 1, description: 'One-time approval from a trusted interface, when required' },
              ...(definition.inputSchema.properties ?? {}),
            },
            required: ['workspaceId', 'runId', ...(definition.inputSchema.required ?? [])],
            additionalProperties: false,
          }

      disposers.push(ctx.tools.register({
        name: definition.name,
        description: definition.description,
        parameters,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (args, value) => {
            const payload = isJsonObject(value) ? value : { value: (value ?? null) as JsonValue }
            if (isBootstrap) {
              return [{ type: 'text', text: JSON.stringify(payload) }]
            }
            const artifactRef = typeof payload.artifactRef === 'string' ? payload.artifactRef : undefined
            const rec = isJsonObject(args) ? args : {}
            const compact = compactToolOutput(definition.name, payload, {
              ...(artifactRef ? { artifactRef } : {}),
              ...(typeof rec.workspaceId === 'string' ? { workspaceId: rec.workspaceId } : {}),
              ...(typeof rec.runId === 'string' ? { runId: rec.runId } : {}),
            })
            return [{ type: 'text', text: JSON.stringify(compact) }]
          },
        },
        async execute(args, exec) {
          if (isBootstrap) {
            validateSchema(definition.inputSchema, args)
            if (definition.action === 'mlops_onboarding_status') {
              return getOnboardingStatus({
                pluginRoot,
                ...(activeWorkspaceRoot ? { workspaceRoot: activeWorkspaceRoot } : {}),
                workspaceRootLocked: Boolean(lockedWorkspaceRoot),
                ...(config.pythonExecutable ? { directPythonExecutable: config.pythonExecutable } : {}),
              })
            }
            if (definition.action === 'configure_workspace_root') {
              if (lockedWorkspaceRoot) {
                throw new GuardrailError('WORKSPACE_ROOT_LOCKED', 'workspaceRoot is locked by host configuration or environment')
              }
              const saved = await saveBootstrapWorkspaceRoot(String(args.workspaceRoot), pluginRoot, bootstrapPath)
              core?.close()
              activeWorkspaceRoot = saved.workspaceRoot
              core = await initCoreForRoot(activeWorkspaceRoot)
              return getOnboardingStatus({
                pluginRoot,
                workspaceRoot: activeWorkspaceRoot,
                workspaceRootLocked: false,
                ...(config.pythonExecutable ? { directPythonExecutable: config.pythonExecutable } : {}),
              })
            }
            if (!activeWorkspaceRoot || !core) {
              throw new ValidationError('workspaceRoot is not configured yet; call configure_workspace_root first')
            }
            if (definition.action === 'list_workspaces') {
              return {
                workspaceRoot: activeWorkspaceRoot,
                workspaces: await listDiscoveredWorkspaces(activeWorkspaceRoot),
              }
            }
            if (definition.action === 'init_workspace') {
              const initOptions = buildInitOptions(args)
              const created = await initWorkspace(activeWorkspaceRoot, initOptions)
              core.store.upsertWorkspace(created.workspace.id, created.workspace.root, created.workspace.config)
              return {
                workspaceId: created.workspace.id,
                root: created.workspace.root,
                domain: created.workspace.config.domain,
                classes: created.workspace.config.classes,
                mode: created.workspace.config.mode,
                createdDirectories: created.createdDirectories,
                createdFiles: created.createdFiles,
                skippedFiles: created.skippedFiles,
              }
            }
            if (definition.action === 'create_run') {
              const workspaceId = String(args.workspaceId)
              const resolved = await core.workspaces.resolve(workspaceId)
              core.store.upsertWorkspace(resolved.id, resolved.root, resolved.config)
              return core.orchestrator.createRun(workspaceId, {
                ...(typeof args.runId === 'string' ? { runId: args.runId } : {}),
                ...(typeof args.decisionSummary === 'string' ? { decisionSummary: args.decisionSummary } : {}),
              })
            }
            if (definition.action === 'bootstrap_python_env') {
              if (args.confirm !== true) {
                throw new ValidationError('confirm must be true to create .venv and install Python dependencies')
              }
              const profile = args.profile === 'core' ? 'core' : 'full'
              const timeoutMs = typeof args.timeoutSeconds === 'number'
                ? args.timeoutSeconds * 1000
                : definition.timeoutMs
              const python = await bootstrapPythonVirtualEnv({
                pluginRoot,
                workspaceRoot: activeWorkspaceRoot,
                profile,
                timeoutMs,
                ...(typeof args.reuseExisting === 'boolean' ? { reuseExisting: args.reuseExisting } : {}),
                ...(typeof args.force === 'boolean' ? { force: args.force } : {}),
                ...(exec.signal ? { signal: exec.signal } : {}),
              })
              core.close()
              core = await initCoreForRoot(activeWorkspaceRoot)
              return { status: 'READY', workspaceRoot: activeWorkspaceRoot, profile, timeoutMs, python }
            }
            throw new ValidationError(`Unsupported bootstrap action ${definition.action}`)
          }

          if (!core) {
            throw new ValidationError('Plugin onboarding required: call configure_workspace_root with an absolute workspaceRoot directory before invoking pipeline tools')
          }
          const { workspaceId, runId, approvalId, ...input } = args
          if (typeof workspaceId !== 'string' || typeof runId !== 'string') throw new Error('workspaceId and runId are required')
          const run = core.store.getRun(workspaceId, runId)
          if (!run) throw new Error(`Run ${runId} was not created; call create_run first`)
          const result = await core.orchestrator.callTool(
            workspaceId, runId, core.runtimeAgentRole, definition.name, input as JsonObject,
            typeof approvalId === 'string' ? approvalId : undefined, exec.signal,
          )
          return result.terminal.data
        },
      }))
    }
  } catch (error) {
    for (const dispose of disposers.splice(0)) dispose()
    core?.close()
    throw error
  }
  ctx.effect?.(() => () => {
    for (const dispose of disposers.splice(0)) dispose()
    core?.close()
  })
  return core
}

function buildInitOptions(args: Record<string, unknown>): InitWorkspaceOptions {
  return {
    workspaceId: String(args.workspaceId),
    ...(typeof args.domain === 'string' ? { domain: args.domain } : {}),
    ...(Array.isArray(args.classes) ? { classes: args.classes.map(String) } : {}),
    ...(args.mode === 'local' || args.mode === 'cloud' ? { mode: args.mode as WorkspaceMode } : {}),
    ...(typeof args.automationEnabled === 'boolean' ? { automationEnabled: args.automationEnabled } : {}),
    ...(typeof args.driveFolderId === 'string' ? { driveFolderId: args.driveFolderId } : {}),
    ...(typeof args.roboflowWorkspaceId === 'string' ? { roboflowWorkspaceId: args.roboflowWorkspaceId } : {}),
    ...(typeof args.roboflowProjectId === 'string' ? { roboflowProjectId: args.roboflowProjectId } : {}),
    ...(typeof args.minMap50 === 'number' ? { minMap50: args.minMap50 } : {}),
    ...(isJsonObject(args.minRecallByClass) ? { minRecallByClass: args.minRecallByClass as Record<string, number> } : {}),
    ...(typeof args.allowCpu === 'boolean' ? { allowCpu: args.allowCpu } : {}),
    ...(typeof args.maxEpochs === 'number' ? { maxEpochs: args.maxEpochs } : {}),
    ...(typeof args.maxBatch === 'number' ? { maxBatch: args.maxBatch } : {}),
    ...(typeof args.maxImageSize === 'number' ? { maxImageSize: args.maxImageSize } : {}),
    ...(typeof args.minSamplesPerClass === 'number' ? { minSamplesPerClass: args.minSamplesPerClass } : {}),
    ...(typeof args.negativeImagesAllowed === 'boolean' ? { negativeImagesAllowed: args.negativeImagesAllowed } : {}),
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value && value.trim().length > 0 ? value.trim() : undefined
}

function parseOptionalRole(value: string | undefined): AgentId | undefined {
  if (value === 'data-agent' || value === 'trainer-agent' || value === 'evaluator-agent') return value
  return undefined
}

function isJsonObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
