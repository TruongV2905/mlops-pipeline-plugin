import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bootstrapPythonVirtualEnv,
  createWorkspaceWithReadiness,
  defaultBootstrapPath,
  getOnboardingStatus,
  listDiscoveredWorkspaces,
  loadBootstrapConfig,
  saveBootstrapRuntimeRole,
  saveBootstrapWorkspaceRoot,
  type PythonBootstrapProfile,
} from '../bootstrap.js'
import type { AgentId, JsonObject, JsonSchema, JsonValue, RunStage, RuntimeRoleMode, WorkspaceMode } from '../contracts.js'
import { filterNonEmptyEnv, loadEnvFile } from '../env-file.js'
import { GuardrailError, ValidationError } from '../errors.js'
import type { PluginCore, PluginConfig } from '../index.js'
import { createPluginCore } from '../index.js'
import { validateSchema } from '../schema-validator.js'
import { TOOL_DEFINITIONS } from '../tool-catalog.js'
import { compactToolOutput, renderContextBundlePrompt } from '../token-management/index.js'
import { resolveTokenManagementConfig, type InitWorkspaceOptions } from '../workspace.js'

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
export interface DshCommandResult {
  kind: 'success' | 'error'
  text: string
}
interface DshCommandsService {
  register(definition: {
    name: string
    description: string
    input?: { hint?: string }
    handler: (invocation: { rawInput?: string }) => DshCommandResult | Promise<DshCommandResult>
  }): () => void
}
interface DshSystemPromptService {
  section(definition: {
    name: string
    order: number
    text: string
    interpolate?: boolean
  }): () => void
}
export type DshInjectHandle = (() => void) | { dispose?: () => void } | void
export type DshPreToolDecision = { kind: 'allow' | 'deny'; reason?: string } | undefined

export interface DshContext {
  tools: DshToolsService
  commands?: DshCommandsService
  systemPrompt?: DshSystemPromptService
  inject?: (services: string[], callback: (ctx: DshContext) => void) => DshInjectHandle
  on?: (event: string, listener: (...args: unknown[]) => unknown) => () => void
  effect?: (factory: () => void | (() => void) | Promise<() => void>) => void
}

export async function mountDshTools(ctx: DshContext, config: PluginConfig & { workspaceRoot: string }): Promise<PluginCore>
export async function mountDshTools(ctx: DshContext, config?: PluginConfig): Promise<PluginCore | undefined>
export async function mountDshTools(ctx: DshContext, config: PluginConfig = {}): Promise<PluginCore | undefined> {
  const pluginRoot = path.resolve(config.pluginRoot ?? fileURLToPath(new URL('../../..', import.meta.url)))
  const bootstrapPath = config.bootstrapPath ?? defaultBootstrapPath()
  const lockedWorkspaceRoot = nonEmpty(config.workspaceRoot) ?? nonEmpty(process.env.MLOPS_WORKSPACE_ROOT) ?? nonEmpty(process.env.WORKSPACE_ROOT)
  const roleLocked = config.lockAgentRole === true || nonEmpty(process.env.MLOPS_LOCK_AGENT_ROLE) === 'true'
  const explicitRoleMode = parseOptionalRoleMode(nonEmpty(config.runtimeAgentRole))
    ?? parseOptionalRoleMode(nonEmpty(process.env.MLOPS_RUNTIME_AGENT_ROLE))

  let bootstrapRecord: Awaited<ReturnType<typeof loadBootstrapConfig>>
  if (!lockedWorkspaceRoot || !explicitRoleMode) {
    try {
      bootstrapRecord = await loadBootstrapConfig(bootstrapPath)
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      if (!lockedWorkspaceRoot || (code !== 'EPERM' && code !== 'EACCES')) throw error
    }
  }
  let activeWorkspaceRoot = lockedWorkspaceRoot ?? bootstrapRecord?.workspaceRoot

  let core: PluginCore | undefined
  const initCoreForRoot = async (root: string, roleOverride?: RuntimeRoleMode): Promise<PluginCore> => {
    await mkdir(path.resolve(root), { recursive: true })
    const effectiveConfigRole = roleOverride ?? config.runtimeAgentRole
    return createPluginCore({
      ...config,
      pluginRoot,
      workspaceRoot: root,
      ...(effectiveConfigRole ? { runtimeAgentRole: effectiveConfigRole } : {}),
    })
  }

  let rootEnvRoleMode: RuntimeRoleMode | undefined
  if (activeWorkspaceRoot) {
    try {
      const rootEnv = filterNonEmptyEnv(await loadEnvFile(path.join(path.resolve(activeWorkspaceRoot), '.env')))
      rootEnvRoleMode = parseOptionalRoleMode(nonEmpty(rootEnv.MLOPS_RUNTIME_AGENT_ROLE))
    } catch {
      rootEnvRoleMode = undefined
    }
  }

  let activeRoleMode: RuntimeRoleMode =
    explicitRoleMode
    ?? rootEnvRoleMode
    ?? bootstrapRecord?.runtimeAgentRole
    ?? 'data-agent'

  if (activeWorkspaceRoot) {
    core = await initCoreForRoot(activeWorkspaceRoot, activeRoleMode)
  }

  const toolDisposers = new Map<string, () => void>()
  const auxDisposers: Array<() => void> = []
  let activeSystemPromptService: DshSystemPromptService | undefined
  let systemPromptSectionDisposer: (() => void) | undefined
  let activeContextWorkspaceId: string | undefined
  let activeContextRunId: string | undefined

  const buildOnboardingPayload = (status: Awaited<ReturnType<typeof getOnboardingStatus>>) => ({
    ...status,
    activeRole: activeRoleMode,
    roleLocked,
    docs: {
      flow: path.join(pluginRoot, 'docs', 'harness-flow.md'),
      guide: path.join(pluginRoot, 'docs', 'documentation.md'),
      architecture: path.join(pluginRoot, 'docs', 'architecture.md'),
      tokenOptimization: path.join(pluginRoot, 'docs', 'token-optimization', 'checklist.md'),
    },
  })

  const refreshRuntimeSystemPrompt = async () => {
    if (!activeSystemPromptService?.section) return
    let content = buildFallbackRuntimePrompt(pluginRoot, activeWorkspaceRoot, activeRoleMode, roleLocked)
    if (core && activeContextWorkspaceId) {
      try {
        const ws = await core.workspaces.resolve(activeContextWorkspaceId)
        const run = activeContextRunId ? core.store.getRun(activeContextWorkspaceId, activeContextRunId) : undefined
        const stage: RunStage = run?.stage ?? 'DISCOVERED'
        const effectiveRole: AgentId = activeRoleMode === 'all' ? roleForStage(stage) : activeRoleMode
        const tmConfig = resolveTokenManagementConfig(ws.config)
        const bundle = await core.tokenManagement.context.buildContext(
          ws,
          effectiveRole,
          stage,
          tmConfig.context.maxContextTokens,
        )
        content = `${renderContextBundlePrompt(bundle)}\n\n${buildGuardrailNotice(pluginRoot, activeRoleMode, roleLocked, run?.runId)}`
      } catch {
        // Keep compact fallback prompt when workspace/run context is not initialized yet.
      }
    }
    systemPromptSectionDisposer?.()
    systemPromptSectionDisposer = activeSystemPromptService.section({
      name: 'mlops-pipeline-context',
      order: 90,
      text: content,
      interpolate: false,
    })
  }

  const disposeRoleTools = () => {
    for (const dispose of toolDisposers.values()) dispose()
    toolDisposers.clear()
  }

  const switchRoleMode = async (nextRole: RuntimeRoleMode) => {
    if (roleLocked) {
      throw new GuardrailError('ROLE_SWITCH_LOCKED', 'runtimeAgentRole is locked by host configuration or environment')
    }
    const previousRole = activeRoleMode
    activeRoleMode = nextRole
    await saveBootstrapRuntimeRole(nextRole, bootstrapPath)
    if (activeWorkspaceRoot) {
      core?.close()
      core = await initCoreForRoot(activeWorkspaceRoot, nextRole)
    }
    const registeredTools = registerToolsForMode(activeRoleMode)
    await refreshRuntimeSystemPrompt()
    return {
      previousRole,
      activeRole: activeRoleMode,
      restartRequired: false,
      registeredTools,
    }
  }

  const registerToolsForMode = (mode: RuntimeRoleMode): string[] => {
    const definitions = core ? core.registry.list() : TOOL_DEFINITIONS.map((item) => structuredClone(item))
    const desired = new Set(definitions.filter((definition) => mode === 'all' || definition.allowedAgents.includes(mode)).map((definition) => definition.name))
    for (const [name, dispose] of toolDisposers) {
      if (desired.has(name)) continue
      dispose()
      toolDisposers.delete(name)
    }
    const registeredNames: string[] = []

    for (const definition of definitions) {
      if (mode !== 'all' && !definition.allowedAgents.includes(mode)) continue
      registeredNames.push(definition.name)
      if (toolDisposers.has(definition.name)) continue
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

      const effectiveAgent: AgentId = mode === 'all' ? definition.allowedAgents[0]! : mode

      toolDisposers.set(definition.name, ctx.tools.register({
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
              return buildOnboardingPayload(await getOnboardingStatus({
                pluginRoot,
                ...(activeWorkspaceRoot ? { workspaceRoot: activeWorkspaceRoot } : {}),
                workspaceRootLocked: Boolean(lockedWorkspaceRoot),
                ...(config.pythonExecutable ? { directPythonExecutable: config.pythonExecutable } : {}),
              }))
            }
            if (definition.action === 'configure_workspace_root') {
              if (lockedWorkspaceRoot) {
                throw new GuardrailError('WORKSPACE_ROOT_LOCKED', 'workspaceRoot is locked by host configuration or environment')
              }
              const saved = await saveBootstrapWorkspaceRoot(String(args.workspaceRoot), pluginRoot, bootstrapPath)
              core?.close()
              activeWorkspaceRoot = saved.workspaceRoot
              core = await initCoreForRoot(activeWorkspaceRoot, activeRoleMode)
              await refreshRuntimeSystemPrompt()
              return buildOnboardingPayload(await getOnboardingStatus({
                pluginRoot,
                workspaceRoot: activeWorkspaceRoot,
                workspaceRootLocked: false,
                ...(config.pythonExecutable ? { directPythonExecutable: config.pythonExecutable } : {}),
              }))
            }
            if (definition.action === 'switch_agent_role') {
              const requested = parseOptionalRoleMode(String(args.role))
              if (!requested) {
                throw new ValidationError('role must be data-agent, trainer-agent, evaluator-agent, or all')
              }
              return switchRoleMode(requested)
            }
            if (definition.action === 'init_workspace') {
              const requestedRoot = typeof args.workspaceRoot === 'string' && args.workspaceRoot.trim()
                ? path.resolve(args.workspaceRoot.trim())
                : undefined
              if (requestedRoot) {
                if (lockedWorkspaceRoot && normalizeSlashLower(requestedRoot) !== normalizeSlashLower(path.resolve(lockedWorkspaceRoot))) {
                  throw new GuardrailError('WORKSPACE_ROOT_LOCKED', 'workspaceRoot is locked by host configuration or environment')
                }
                if (!lockedWorkspaceRoot && (!activeWorkspaceRoot || normalizeSlashLower(requestedRoot) !== normalizeSlashLower(path.resolve(activeWorkspaceRoot)))) {
                  const saved = await saveBootstrapWorkspaceRoot(requestedRoot, pluginRoot, bootstrapPath)
                  core?.close()
                  activeWorkspaceRoot = saved.workspaceRoot
                  core = await initCoreForRoot(activeWorkspaceRoot, activeRoleMode)
                }
              }
              if (!activeWorkspaceRoot || !core) {
                throw new ValidationError('workspaceRoot is not configured yet; call configure_workspace_root first or provide workspaceRoot')
              }
              const initOptions = buildInitOptions(args)
              const pythonProfile: PythonBootstrapProfile = args.pythonProfile === 'core' || args.pythonProfile === 'gpu' ? args.pythonProfile : 'full'
              const flow = await createWorkspaceWithReadiness({
                pluginRoot,
                workspaceRoot: activeWorkspaceRoot,
                workspaceRootLocked: Boolean(lockedWorkspaceRoot),
                initOptions,
                ...(config.pythonExecutable ? { directPythonExecutable: config.pythonExecutable } : {}),
                confirmPythonBootstrap: args.confirmPythonBootstrap === true,
                pythonProfile,
                ...(typeof args.pythonTimeoutSeconds === 'number' ? { pythonTimeoutMs: args.pythonTimeoutSeconds * 1000 } : {}),
                ...(exec.signal ? { signal: exec.signal } : {}),
              })
              if (flow.pythonEnv.bootstrapExecuted) {
                core.close()
                core = await initCoreForRoot(activeWorkspaceRoot, activeRoleMode)
              }
              core.store.upsertWorkspace(flow.workspace.id, flow.workspace.root, flow.workspace.config)
              activeContextWorkspaceId = flow.workspace.id
              activeContextRunId = undefined
              await refreshRuntimeSystemPrompt()
              return {
                workspaceId: flow.workspace.id,
                root: flow.workspace.root,
                domain: flow.workspace.config.domain,
                classes: flow.workspace.config.classes,
                mode: flow.workspace.config.mode,
                createdDirectories: flow.createdDirectories,
                createdFiles: flow.createdFiles,
                skippedFiles: flow.skippedFiles,
                ready: flow.ready,
                status: flow.status,
                rootCheck: flow.rootCheck,
                pythonEnv: flow.pythonEnv,
                dependencies: flow.dependencies,
                hardware: flow.hardware,
                nextSteps: flow.nextSteps,
              }
            }
            if (!activeWorkspaceRoot || !core) {
              throw new ValidationError('workspaceRoot is not configured yet; call configure_workspace_root first')
            }
            if (definition.action === 'transition_run_stage') {
              const workspaceId = String(args.workspaceId)
              const runId = String(args.runId)
              const stage = String(args.stage) as RunStage
              const summary = String(args.summary)
              const handoffTo = parseOptionalAgentId(typeof args.handoffTo === 'string' ? args.handoffTo : undefined)
              const updated = core.orchestrator.transition(workspaceId, runId, stage, summary)
              activeContextWorkspaceId = workspaceId
              activeContextRunId = runId
              let handoff: Awaited<ReturnType<typeof core.orchestrator.handoff>> | undefined
              if (handoffTo) {
                const fromRole: AgentId = activeRoleMode === 'all' ? defaultFromRoleForHandoff(handoffTo) : activeRoleMode
                handoff = await core.orchestrator.handoff(workspaceId, runId, fromRole, handoffTo, summary)
              }
              await refreshRuntimeSystemPrompt()
              return { run: updated, ...(handoff ? { handoff } : {}) }
            }
            if (definition.action === 'list_workspaces') {
              return {
                workspaceRoot: activeWorkspaceRoot,
                workspaces: await listDiscoveredWorkspaces(activeWorkspaceRoot),
              }
            }
            if (definition.action === 'create_run') {
              const workspaceId = String(args.workspaceId)
              const resolved = await core.workspaces.resolve(workspaceId)
              core.store.upsertWorkspace(resolved.id, resolved.root, resolved.config)
              const createdRun = core.orchestrator.createRun(workspaceId, {
                ...(typeof args.runId === 'string' ? { runId: args.runId } : {}),
                ...(typeof args.decisionSummary === 'string' ? { decisionSummary: args.decisionSummary } : {}),
              })
              activeContextWorkspaceId = workspaceId
              activeContextRunId = createdRun.runId
              await refreshRuntimeSystemPrompt()
              return createdRun
            }
            if (definition.action === 'bootstrap_python_env') {
              if (args.confirm !== true) {
                throw new ValidationError('confirm must be true to create .venv and install Python dependencies')
              }
              const profile = args.profile === 'core' ? 'core' : args.profile === 'gpu' ? 'gpu' : 'full'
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
              core = await initCoreForRoot(activeWorkspaceRoot, activeRoleMode)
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
            workspaceId, runId, effectiveAgent, definition.name, input as JsonObject,
            typeof approvalId === 'string' ? approvalId : undefined, exec.signal,
          )
          activeContextWorkspaceId = workspaceId
          activeContextRunId = runId
          await refreshRuntimeSystemPrompt()
          return result.terminal.data
        },
      }))
    }

    return registeredNames
  }

  const registerSlashCommands = (cmdCtx: DshContext) => {
    if (!cmdCtx.commands?.register) return
    auxDisposers.push(cmdCtx.commands.register({
      name: 'mlops-role',
      description: 'Show or switch active MLOps role (data-agent, trainer-agent, evaluator-agent, all) without restarting DSH',
      input: { hint: '<data-agent|trainer-agent|evaluator-agent|all>' },
      handler: async ({ rawInput }) => {
        const arg = rawInput?.trim()
        if (!arg) {
          return {
            kind: 'success',
            text: `Active MLOps role: ${activeRoleMode}${roleLocked ? ' (locked)' : ''}. Switch with /mlops-role <data-agent|trainer-agent|evaluator-agent|all>.`,
          }
        }
        const parsed = parseOptionalRoleMode(arg)
        if (!parsed) {
          return {
            kind: 'error',
            text: `Invalid role "${arg}". Expected one of: data-agent, trainer-agent, evaluator-agent, all.`,
          }
        }
        try {
          const switched = await switchRoleMode(parsed)
          return {
            kind: 'success',
            text: `Switched MLOps role: ${switched.previousRole} -> ${switched.activeRole} (${switched.registeredTools.length} tools active, no DSH restart needed).`,
          }
        } catch (error) {
          return {
            kind: 'error',
            text: error instanceof Error ? error.message : String(error),
          }
        }
      },
    }))
  }

  const attachOptionalService = (
    serviceName: string,
    onReady: (scopedCtx: DshContext) => void,
    fallbackDirect: () => void,
  ) => {
    // Check ctx.inject before touching optional service getters: Cordis throws
    // "cannot get property \"<name>\" without inject" if accessed directly without inject.
    if (typeof ctx.inject === 'function') {
      const fork = ctx.inject([serviceName], onReady)
      if (typeof fork === 'function') {
        auxDisposers.push(fork)
      } else if (fork && typeof fork === 'object' && typeof fork.dispose === 'function') {
        auxDisposers.push(() => fork.dispose!())
      }
    } else {
      fallbackDirect()
    }
  }

  const pluginToolNames = new Set(TOOL_DEFINITIONS.map((item) => item.name))

  try {
    registerToolsForMode(activeRoleMode)
    attachOptionalService(
      'commands',
      (injectedCtx) => registerSlashCommands(injectedCtx),
      () => { if (ctx.commands?.register) registerSlashCommands(ctx) },
    )
    attachOptionalService(
      'systemPrompt',
      (injectedCtx) => {
        activeSystemPromptService = injectedCtx.systemPrompt
        void refreshRuntimeSystemPrompt()
      },
      () => {
        if (ctx.systemPrompt?.section) {
          activeSystemPromptService = ctx.systemPrompt
          void refreshRuntimeSystemPrompt()
        }
      },
    )
    if (typeof ctx.on === 'function') {
      const unhook = ctx.on('tools/pre-execute', async (execArg: unknown, nextArg: unknown) => {
        const decision = evaluateExternalToolGuardrail(execArg, pluginToolNames, activeWorkspaceRoot)
        if (decision) return decision
        if (typeof nextArg === 'function') {
          return (nextArg as () => unknown)()
        }
        return undefined
      })
      if (typeof unhook === 'function') auxDisposers.push(unhook)
    }
  } catch (error) {
    disposeRoleTools()
    systemPromptSectionDisposer?.()
    for (const dispose of auxDisposers.splice(0)) dispose()
    core?.close()
    throw error
  }
  ctx.effect?.(() => () => {
    disposeRoleTools()
    systemPromptSectionDisposer?.()
    for (const dispose of auxDisposers.splice(0)) dispose()
    core?.close()
  })
  return core
}

export function evaluateExternalToolGuardrail(
  execArg: unknown,
  pluginToolNames: ReadonlySet<string>,
  workspaceRoot?: string,
): DshPreToolDecision {
  if (!isJsonObject(execArg)) return undefined
  const rawName = execArg.toolName ?? execArg.tool ?? execArg.name
  const toolName = typeof rawName === 'string' ? rawName.trim() : ''
  if (!toolName || pluginToolNames.has(toolName)) return undefined

  const loweredTool = toolName.toLowerCase()
  const readonlyTools = new Set(['read_file', 'view_file', 'list_dir', 'find_by_name', 'grep_search', 'glob', 'ls', 'cat'])
  if (readonlyTools.has(loweredTool)) return undefined

  const rawArgs = execArg.input ?? execArg.args ?? execArg.arguments ?? execArg.params ?? {}
  const argsObj = isJsonObject(rawArgs) ? rawArgs : {}

  const isShellTool = /(bash|shell|exec|command|powershell|pwsh|cmd|terminal)/.test(loweredTool)
  if (isShellTool) {
    const commandParts = collectStringValues(argsObj, ['command', 'cmd', 'commandline', 'script', 'code', 'args'])
    const commandText = commandParts.join(' ')
    if (commandTouchesProtectedTarget(commandText, workspaceRoot)) {
      return {
        kind: 'deny',
        reason: 'Blocked by mlops-pipeline guardrail: shell commands cannot mutate golden_test_set, models/production/best.pt, or .mlops/state.sqlite directly.',
      }
    }
    return undefined
  }

  const isMutatingFileTool = /(write|edit|replace|delete|remove|unlink|move|rename|create|patch|append|mkdir|rmdir|copy|cp|mv)/.test(loweredTool)
  if (isMutatingFileTool) {
    const pathValues = collectStringValues(argsObj, ['path', 'filepath', 'targetfile', 'file', 'destination', 'dest', 'target', 'source', 'absolutepath'])
    for (const candidate of pathValues) {
      if (pathTargetsProtectedResource(candidate, workspaceRoot)) {
        return {
          kind: 'deny',
          reason: `Blocked by mlops-pipeline guardrail: ${toolName} cannot mutate protected path (${candidate}). Use mlops-pipeline tools instead.`,
        }
      }
    }
  }
  return undefined
}

function collectStringValues(obj: Record<string, unknown>, preferredKeys: readonly string[]): string[] {
  const results: string[] = []
  const keySet = new Set(preferredKeys.map((item) => item.toLowerCase()))
  for (const [key, value] of Object.entries(obj)) {
    if (keySet.has(key.toLowerCase())) {
      if (typeof value === 'string') results.push(value)
      else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === 'string') results.push(item)
        }
      }
    }
  }
  return results
}

function normalizeSlashLower(value: string): string {
  return value.replace(/\\/g, '/').toLowerCase()
}

function pathTargetsProtectedResource(candidate: string, workspaceRoot?: string): boolean {
  const norm = normalizeSlashLower(candidate)
  if (
    /(^|\/)golden_test_set(\/|$)/.test(norm)
    || /(^|\/)models\/production(\/|$)/.test(norm)
    || /(^|\/)\.mlops\/state\.sqlite(-(wal|shm))?$/.test(norm)
  ) {
    if (!workspaceRoot) return true
    const resolvedRoot = normalizeSlashLower(path.resolve(workspaceRoot))
    const resolvedCandidate = normalizeSlashLower(path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(workspaceRoot, candidate))
    return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}/`) || !path.isAbsolute(candidate)
  }
  return false
}

function commandTouchesProtectedTarget(commandText: string, workspaceRoot?: string): boolean {
  if (!commandText) return false
  const norm = normalizeSlashLower(commandText)
  const touchesStateDb = /\.mlops\/state\.sqlite/.test(norm)
  const touchesGoldenOrProd = /(^|[\s"'`=/\\])(golden_test_set|models\/production)(\/|[\s"'`]|$)/.test(norm)
  if (!touchesStateDb && !touchesGoldenOrProd) return false
  if (workspaceRoot) {
    const driveMatch = /([a-z]):\//i.exec(norm)
    const rootNorm = normalizeSlashLower(path.resolve(workspaceRoot))
    if (driveMatch && norm.includes(':/') && !norm.includes(rootNorm)) {
      return false
    }
  }
  const hasMutationIntent = /(\b(rm|rmdir|del|erase|rd|mv|move|cp|copy|touch|truncate|tee|chmod|chown|icacls|takeown|sqlite3|remove-item|move-item|copy-item|set-content|add-content|out-file|new-item|rename-item|clear-content)\b|>>?|writealltext|unlink|rmtree)/.test(norm)
  return hasMutationIntent || touchesStateDb
}

function roleForStage(stage: RunStage): AgentId {
  if (stage === 'WAITING_TRAIN_APPROVAL' || stage === 'TRAINING' || stage === 'WAITING_RETRY_APPROVAL') return 'trainer-agent'
  if (stage === 'EVALUATING' || stage === 'COMPLETED') return 'evaluator-agent'
  return 'data-agent'
}

function defaultFromRoleForHandoff(to: AgentId): AgentId {
  if (to === 'trainer-agent') return 'data-agent'
  if (to === 'evaluator-agent') return 'trainer-agent'
  return 'evaluator-agent'
}

function buildFallbackRuntimePrompt(
  pluginRoot: string,
  workspaceRoot: string | undefined,
  roleMode: RuntimeRoleMode,
  roleLocked: boolean,
): string {
  return [
    `# MLOps Pipeline Active Context (role=${roleMode}, roleLocked=${roleLocked}, workspaceRoot=${workspaceRoot ?? 'unconfigured'})`,
    'Flow: mlops_onboarding_status -> configure_workspace_root -> init_workspace -> bootstrap_python_env -> create_run -> data tools (roboflow_upload; user creates version on Roboflow) -> probe_hardware -> export_yolo(latest) -> audit_dataset -> transition_run_stage(WAITING_TRAIN_APPROVAL) -> approve(start-training) -> start_training -> transition_run_stage(EVALUATING) -> eval_golden_set(baseline + candidate) -> compare_models -> generate_report.',
    buildGuardrailNotice(pluginRoot, roleMode, roleLocked),
  ].join('\n')
}

function buildGuardrailNotice(
  pluginRoot: string,
  roleMode: RuntimeRoleMode,
  roleLocked: boolean,
  runId?: string,
): string {
  const switchHint = roleLocked
    ? 'Role switching is locked by host policy.'
    : `Current role=${roleMode}. To switch without restarting DSH, call switch_agent_role or use /mlops-role (supports data-agent, trainer-agent, evaluator-agent, all).`
  return [
    `[MLOps Guardrails]${runId ? ` runId=${runId}.` : ''} ${switchHint}`,
    'Never use shell or generic file tools to mutate golden_test_set/, models/production/best.pt, or .mlops/state.sqlite.',
    `Docs map: ${path.join(pluginRoot, 'docs', 'harness-flow.md')}`,
  ].join(' ')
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

function parseOptionalAgentId(value: string | undefined): AgentId | undefined {
  if (value === 'data-agent' || value === 'trainer-agent' || value === 'evaluator-agent') return value
  return undefined
}

function parseOptionalRoleMode(value: string | undefined): RuntimeRoleMode | undefined {
  if (value === 'data-agent' || value === 'trainer-agent' || value === 'evaluator-agent' || value === 'all') return value
  return undefined
}

function isJsonObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
